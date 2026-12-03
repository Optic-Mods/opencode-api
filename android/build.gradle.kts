// Root build file. Versions live in gradle/libs.versions.toml — never hardcode them here.
plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.kotlin.android) apply false
}
