# R8 / ProGuard rules for opapi Router (release builds only).
#
# Keep this file MINIMAL: every `-keep` you add gives back the shrinking you just enabled.
# There is no reflection and no getIdentifier()-style resource lookup in this app, so the
# only hard requirements are the JNI bridge and the manifest components.

# --- JNI bridge (the one thing R8 will silently break) ------------------------------
# android/app/src/main/cpp/node_jni.cpp exports:
#     Java_dev_opapi_router_NodeRuntime_nativeStart
# JNI resolves that symbol by the *literal* class + method name at runtime, so renaming
# either one throws UnsatisfiedLinkError only on device (never at build time).
-keep class dev.opapi.router.NodeRuntime { *; }
-keepclasseswithmembernames,includedescriptorclasses class * { native <methods>; }

# --- Manifest-declared components ---------------------------------------------------
# AGP already keeps these via the generated aapt rules; the constructors are pinned
# explicitly so a future manifest change can't produce a "no empty constructor" crash.
-keep class dev.opapi.router.MainActivity { <init>(...); }
-keep class dev.opapi.router.ProxyService { <init>(...); }

# --- Debuggable crash reports, at no real size cost --------------------------------
# Keeps line numbers in stack traces and hides the obfuscated source file names.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# --- Warnings from optional/desktop-only classes pulled in by AndroidX -------------
-dontwarn org.jetbrains.annotations.**
-dontwarn javax.annotation.**
