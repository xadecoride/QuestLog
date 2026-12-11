// App module (atom 6.3.02 scaffold). The Rust library is built by the
// Tauri CLI (`cargo tauri android build`) and linked as a jniLib; ABI
// filters match mobile.rs (arm64 primary, x86_64 for the CI emulator).
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "app.questlog.client"
    compileSdk = 35

    defaultConfig {
        applicationId = "app.questlog.client"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"

    }
    flavorDimensions += "abi"
    productFlavors {
        create("universal") {
            dimension = "abi"
            ndk { abiFilters += listOf("arm64-v8a", "x86_64") }
        }
        create("arm64-v8a") {
            dimension = "abi"
            ndk { abiFilters += listOf("arm64-v8a") }
        }
        create("x86_64") {
            dimension = "abi"
            ndk { abiFilters += listOf("x86_64") }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-ktx:1.9.3")
    // Tauri mobile runtime is provided by the generated project's Rust
    // build (tauri-cli injects it during `tauri android build` in CI).
}
