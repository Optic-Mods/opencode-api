import java.net.URI
import java.util.Properties
import java.util.zip.ZipInputStream

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
}

// ---------------------------------------------------------------------------
// nodejs-mobile (Node 18.20.4) — there is NO Maven artifact for it, so it is
// fetched from GitHub Releases and wired up natively (CMake + JNI).
// Node 18.20.4 is enough for src/: it ships undici 5.28 (global fetch) and the
// OpenSSL 3.0.13 build backs the TLS cipher ordering the JA4 gate depends on.
// ---------------------------------------------------------------------------
val libnodeVersion = "v${libs.versions.nodejsMobile.get()}"
val libnodeAssetName = "nodejs-mobile-$libnodeVersion-android.zip"
val libnodeDownloadUrl =
    "https://github.com/nodejs-mobile/nodejs-mobile/releases/download/$libnodeVersion/$libnodeAssetName"

/** ABIs shipped by the upstream release. Narrow with -Popapi.abis=arm64-v8a. */
val targetAbis: List<String> = (findProperty("opapi.abis") as String?)
    ?.split(",")?.map(String::trim)?.filter(String::isNotEmpty)
    ?.takeIf { it.isNotEmpty() }
    ?: libs.versions.nodejsMobileAbis.get().split(",").map(String::trim).filter(String::isNotEmpty)

val repoRoot: File = rootDir.parentFile
val libnodeDir: File = layout.buildDirectory.dir("libnode").get().asFile
val assetsNodeProjectDir: File = layout.projectDirectory.dir("src/main/assets/nodejs-project").asFile

// ---------------------------------------------------------------------------
// Signing — one uploaded keystore signs BOTH debug and release.
//
// The keystore is deliberately NOT committed (this repository is public: anyone
// holding it could publish APKs that Android accepts as an update of this app).
// Resolution order, first hit wins:
//   1. signing.properties + the .jks at the repo root            (local builds)
//   2. KEYSTORE_* environment variables                           (CI, from secrets)
//   3. nothing -> AGP defaults, so a bare clone still builds.
// ---------------------------------------------------------------------------
val signingProps = Properties().apply {
    val file = File(repoRoot, "signing.properties")
    if (file.isFile) file.inputStream().use { load(it) }
}

fun signingValue(envName: String, propName: String): String? =
    (System.getenv(envName) ?: signingProps.getProperty(propName))
        ?.trim()
        ?.takeIf(String::isNotEmpty)

val uploadedKeystore: File? = signingValue("KEYSTORE_PATH", "storeFile")?.let { raw ->
    val direct = File(raw)
    listOf(direct, File(repoRoot, raw), File(rootDir, raw))
        .firstOrNull { it.isFile }
}

val keystoreStorePassword = signingValue("KEYSTORE_STORE_PASSWORD", "storePassword")
val keystoreKeyPassword = signingValue("KEYSTORE_KEY_PASSWORD", "keyPassword")
val keystoreKeyAlias = signingValue("KEYSTORE_KEY_ALIAS", "keyAlias")

val hasUploadedSigning: Boolean = uploadedKeystore != null &&
    keystoreStorePassword != null &&
    keystoreKeyPassword != null &&
    keystoreKeyAlias != null

logger.lifecycle(
    if (hasUploadedSigning) {
        "[signing] debug + release signed with ${uploadedKeystore?.name} (alias $keystoreKeyAlias)"
    } else {
        "[signing] no uploaded keystore/credentials found -> AGP default signing"
    }
)

/** Downloads the prebuilt libnode.so (all ABIs) plus the Node headers, once per build dir. */
val fetchLibnode by tasks.registering {
    group = "nodejs-mobile"
    description = "Fetches + extracts the nodejs-mobile prebuilt libnode.so and Node headers."
    outputs.dir(libnodeDir)

    doLast {
        val marker = File(libnodeDir, ".libnode-$libnodeVersion")
        if (marker.isFile) {
            logger.lifecycle("[nodejs-mobile] libnode $libnodeVersion already extracted, skipping download")
            return@doLast
        }

        val cacheDir = File(layout.buildDirectory.get().asFile, "libnode-cache").apply { mkdirs() }
        val zipFile = File(cacheDir, libnodeAssetName)
        if (!zipFile.isFile || zipFile.length() == 0L) {
            logger.lifecycle("[nodejs-mobile] downloading $libnodeAssetName (~55 MB, first build only)")
            val connection = URI(libnodeDownloadUrl).toURL().openConnection().apply {
                connectTimeout = 30_000
                readTimeout = 180_000
                setRequestProperty("User-Agent", "opapi-router-gradle")
            }
            connection.getInputStream().use { input ->
                zipFile.outputStream().use { output -> input.copyTo(output) }
            }
        }

        val foundAbis = mutableListOf<String>()
        var headerCount = 0
        ZipInputStream(zipFile.inputStream().buffered()).use { zip ->
            var entry = zip.nextEntry
            while (entry != null) {
                val name = entry.name
                if (!entry.isDirectory) {
                    if (name.endsWith("libnode.so")) {
                        val abi = targetAbis.firstOrNull { name.contains("/$it/") }
                        if (abi != null) {
                            val dest = File(libnodeDir, "jniLibs/$abi/libnode.so")
                            dest.parentFile.mkdirs()
                            dest.outputStream().use { zip.copyTo(it) }
                            foundAbis += abi
                        }
                    } else {
                        // Headers live at <something>/include/node/*.h — keep the include/ prefix.
                        val includeIndex = name.indexOf("include/")
                        if (includeIndex >= 0 && name.endsWith(".h")) {
                            val dest = File(libnodeDir, name.substring(includeIndex))
                            dest.parentFile.mkdirs()
                            dest.outputStream().use { zip.copyTo(it) }
                            headerCount++
                        }
                    }
                }
                zip.closeEntry()
                entry = zip.nextEntry
            }
        }

        val missing = targetAbis - foundAbis.toSet()
        if (missing.isNotEmpty()) {
            throw GradleException(
                "[nodejs-mobile] no libnode.so for $missing inside $libnodeAssetName " +
                    "(found: $foundAbis). Adjust -Popapi.abis= to the ABIs the release provides."
            )
        }
        if (headerCount == 0) {
            throw GradleException("[nodejs-mobile] no Node headers extracted from $libnodeAssetName")
        }

        marker.writeText("libnode $libnodeVersion; abis=${foundAbis.joinToString(",")}; headers=$headerCount\n")
        logger.lifecycle("[nodejs-mobile] extracted libnode.so for ${foundAbis.joinToString(", ")} + $headerCount headers")
    }
}

/**
 * Repackages this repo's src/ into the app assets, so the APK always embeds the
 * current implementation instead of a stale copy. Also drops the bootstrap in
 * place. Generated output — do not edit by hand.
 */
val syncNodeProject by tasks.registering(Sync::class) {
    group = "nodejs-mobile"
    description = "Copies the repo's src/ and the embed bootstrap into app assets."
    into(assetsNodeProjectDir)
    from(File(repoRoot, "src")) { into("src") }
    from(File(repoRoot, "android/nodejs-bootstrap/main.js"))

    doLast {
        // Root package.json stays CommonJS so main.js is CJS; src/ is marked ESM so the
        // existing ESM sources keep working unchanged (nearest package.json wins).
        File(assetsNodeProjectDir, "package.json").writeText(
            """
            {
              "name": "opapi-embedded",
              "private": true,
              "type": "commonjs"
            }
            """.trimIndent() + "\n"
        )
        File(assetsNodeProjectDir, "src/package.json").writeText("{\n  \"type\": \"module\"\n}\n")
    }
}

tasks.named("preBuild") { dependsOn(syncNodeProject, fetchLibnode) }
tasks.matching { it.name.startsWith("configureCMake") || it.name.startsWith("buildCMake") }
    .configureEach { dependsOn(fetchLibnode) }
tasks.matching { it.name.startsWith("merge") && it.name.contains("JniLibFolders") }
    .configureEach { dependsOn(fetchLibnode) }

android {
    namespace = "dev.opapi.router"
    compileSdk = libs.versions.compileSdk.get().toInt()
    // Pinned so CI and local builds agree; install with:
    //   sdkmanager "ndk;27.0.12077973" "cmake;3.22.1"
    ndkVersion = "27.0.12077973"

    defaultConfig {
        applicationId = "dev.opapi.router"
        minSdk = libs.versions.minSdk.get().toInt()          // 26 — TYPE_APPLICATION_OVERLAY
        targetSdk = libs.versions.targetSdk.get().toInt()
        // Version lives in gradle/libs.versions.toml (appVersionName / appVersionCode) —
        // bump it there; no workflow input or -P flag is needed.
        versionCode = libs.versions.appVersionCode.get().toInt()
        versionName = libs.versions.appVersionName.get()

        // NOTE: no `ndk { abiFilters }` here. AGP rejects abiFilters combined with
        // splits.abi ("Conflicting configuration ... cannot be present when splits abi
        // filters are set"). The `splits` block below is the single place that decides
        // which ABIs are built, so keep ABI selection there only.

        externalNativeBuild {
            cmake {
                arguments += listOf(
                    "-DLIBNODE_DIR=${libnodeDir.absolutePath}",
                    // libnode.so links the shared C++ runtime, so ship libc++_shared.so too.
                    "-DANDROID_STL=c++_shared",
                )
                cppFlags += listOf("-std=c++17", "-fexceptions")
            }
        }
    }

    externalNativeBuild {
        cmake {
            path = file("src/main/cpp/CMakeLists.txt")
            version = "3.22.1"
        }
    }

    // libnode.so is staged here by fetchLibnode, then packaged into the APK.
    sourceSets["main"].jniLibs.srcDir(File(libnodeDir, "jniLibs"))

    buildFeatures { buildConfig = true }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    signingConfigs {
        // Only declared when the uploaded keystore is actually available.
        if (hasUploadedSigning) {
            create("opapi") {
                storeFile = uploadedKeystore
                storePassword = keystoreStorePassword
                keyAlias = keystoreKeyAlias
                keyPassword = keystoreKeyPassword
                enableV1Signing = true
                enableV2Signing = true
            }
        }
    }

    buildTypes {
        debug {
            // Same key as release: debug APKs install as an upgrade of a release build
            // on device instead of failing with INSTALL_FAILED_UPDATE_INCOMPATIBLE.
            if (hasUploadedSigning) signingConfig = signingConfigs.getByName("opapi")
        }
        release {
            // R8: shrink + obfuscate Kotlin/Java and strip unused resources.
            // The bulk of each APK is libnode.so (~19 MB per ABI, native) and R8 cannot
            // shrink that — the savings here are in the code + resource layers. The native
            // library is compressed separately (see `packaging` below).
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            if (hasUploadedSigning) {
                signingConfig = signingConfigs.getByName("opapi")
            } else {
                // Fallback so a clone without the key still yields an installable APK.
                signingConfig = signingConfigs.getByName("debug")
            }
        }
    }

    // Lint is its own CI job (`gradle lintDebug -Popapi.lintStrict=true`), never part of
    // assembling APKs: pulling lint's toolchain makes the build depend on Maven Central
    // staying responsive (a 429 failed CI once), and release APKs don't need it.
    // Compilation still fails the build on real errors either way.
    lint {
        checkReleaseBuilds = false
        abortOnError = (findProperty("opapi.lintStrict") as String?)?.toBoolean() == true
    }

    // Every build type ships one APK per ABI. Each APK bundles its own ~19 MB libnode.so,
    // so a universal APK would be ~200 MB — far too much to sideload just to test debug.
    // Install the split matching the device (arm64-v8a covers almost every phone).
    splits {
        abi {
            isEnable = true
            reset()
            include(*targetAbis.toTypedArray())
            isUniversalApk = false
        }
    }

    packaging {
        resources.excludes += setOf("META-INF/*.kotlin_module")

        // Compress the native libraries inside the APK.
        // AGP's default (extractNativeLibs=false) stores libnode.so *uncompressed* so it can
        // be mmap'd straight from the archive — that is why a release APK measured the same
        // ~19 MB as debug. Compressed, the download drops substantially; the tradeoff is that
        // Android unpacks the .so at install time instead of mapping it in place, so the
        // on-device footprint grows slightly and first start is marginally slower.
        jniLibs.useLegacyPackaging = true
    }
}

kotlin {
    jvmToolchain(17)
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.activity)
    implementation(libs.androidx.lifecycle.runtime)
    implementation(libs.androidx.lifecycle.service)
    implementation(libs.material)
    implementation(libs.kotlinx.coroutines.android)
}
