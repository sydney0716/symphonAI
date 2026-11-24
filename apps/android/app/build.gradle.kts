plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

val appVersion = "0.1.0"
val signingFile = providers.environmentVariable("SYMPHONAI_ANDROID_KEYSTORE")
val signingPassword = providers.environmentVariable("SYMPHONAI_ANDROID_KEY_PASSWORD")

android {
    namespace = "app.symphonai.android"
    compileSdk = 37
    defaultConfig {
        applicationId = "app.symphonai.android"
        minSdk = 29
        targetSdk = 37
        versionCode = 1
        versionName = appVersion
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures { compose = true; buildConfig = true }
    if (signingFile.isPresent && signingPassword.isPresent) {
        val localRelease = signingConfigs.create("localRelease") {
            storeFile = file(signingFile.get())
            storePassword = signingPassword.get()
            keyAlias = "symphonai-android"
            keyPassword = signingPassword.get()
        }
        buildTypes.getByName("release") { signingConfig = localRelease }
    }
}

dependencyLocking { lockAllConfigurations() }

dependencies {
    implementation(libs.activity.compose)
    implementation(libs.compose.ui)
    implementation(libs.compose.foundation)
    implementation(libs.material3)
    implementation(libs.okhttp)
    implementation(libs.serialization)
    implementation(libs.coroutines)
    implementation(libs.markdown)
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
}
