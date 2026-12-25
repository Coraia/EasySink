import java.io.ByteArrayOutputStream

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("com.chaquo.python")
}

fun gitRevision(): String {
    return try {
        val out = ByteArrayOutputStream()
        exec {
            commandLine("git", "rev-parse", "--short=12", "HEAD")
            workingDir = rootProject.projectDir.parentFile
            standardOutput = out
            isIgnoreExitValue = true
        }
        val sha = out.toString().trim().ifEmpty { "unknown" }
        val statusOut = ByteArrayOutputStream()
        exec {
            commandLine("git", "status", "--porcelain")
            workingDir = rootProject.projectDir.parentFile
            standardOutput = statusOut
            isIgnoreExitValue = true
        }
        if (statusOut.toString().trim().isNotEmpty()) "$sha-dirty" else sha
    } catch (_: Exception) {
        "unknown"
    }
}

val repoRoot = rootProject.projectDir.parentFile
val generatedWebAssetsRoot = layout.buildDirectory.dir("generated/easysinkAssets")
val appVersionCode = 1554

val syncSharedWebAssets by tasks.registering(Sync::class) {
    from(File(repoRoot, "web")) {
        into("web")
    }
    into(generatedWebAssetsRoot)
    exclude("**/.DS_Store")
    // Stamp the APK's versionCode into the web tree: overlay updates compare
    // their build number against it on the same monotonic integer line, so a
    // newer APK always supersedes older overlays when it re-extracts assets.
    doLast {
        File(generatedWebAssetsRoot.get().asFile, "web/build-number.txt").writeText("$appVersionCode\n")
    }
}

android {
    namespace = "com.coraia.easysink"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.coraia.easysink"
        minSdk = 26
        targetSdk = 35
        versionCode = appVersionCode
        versionName = "1.5.3"

        ndk {
            abiFilters += listOf("arm64-v8a")
        }

        buildConfigField("String", "BUILD_REVISION", "\"${gitRevision()}\"")
    }

    flavorDimensions += "channel"
    productFlavors {
        create("preview") {
            dimension = "channel"
            applicationIdSuffix = ".preview"
            versionNameSuffix = "-preview"
            resValue("string", "app_name", "EasySink Preview")
            buildConfigField("String", "FLAVOR_CHANNEL", "\"preview\"")
        }
        create("production") {
            dimension = "channel"
            resValue("string", "app_name", "EasySink")
            buildConfigField("String", "FLAVOR_CHANNEL", "\"production\"")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    signingConfigs {
        val ksPath = (findProperty("EASYSINK_KEYSTORE_PATH") as String?) ?: System.getenv("EASYSINK_KEYSTORE_PATH")
        if (!ksPath.isNullOrBlank() && File(ksPath).exists()) {
            create("release") {
                storeFile = File(ksPath)
                storePassword = (findProperty("EASYSINK_KEYSTORE_PASS") as String?) ?: System.getenv("EASYSINK_KEYSTORE_PASS") ?: ""
                keyAlias = (findProperty("EASYSINK_KEY_ALIAS") as String?) ?: System.getenv("EASYSINK_KEY_ALIAS") ?: "easysink"
                keyPassword = (findProperty("EASYSINK_KEY_PASS") as String?) ?: System.getenv("EASYSINK_KEY_PASS") ?: ""
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            val releaseSigning = signingConfigs.findByName("release")
            if (releaseSigning != null) {
                signingConfig = releaseSigning
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    sourceSets {
        getByName("main") {
            assets.srcDir(generatedWebAssetsRoot)
        }
    }

    androidResources {
        noCompress += listOf("bin", "db")
    }
}

// The shared web assets must be re-synced from the repo before every asset merge;
// passing the Sync task itself to srcDir only forwards the path and never runs it.
tasks.withType<com.android.build.gradle.tasks.MergeSourceSetFolders>().configureEach {
    dependsOn(syncSharedWebAssets)
}

chaquopy {
    defaultConfig {
        version = "3.13"
        buildPython("/opt/homebrew/bin/python3.13")
        pip {
            install("https://github.com/Kohaku-Lab/android-dep-collection/releases/download/v2026.05.26/pydantic_core-2.41.1-cp313-cp313-android_24_arm64_v8a.whl")
            install("pydantic==2.12.0")
            install("pydantic-settings==2.11.0")
            install("fastapi==0.121.0")
            install("uvicorn==0.38.0")
            install("httpx==0.28.1")
            install("python-multipart==0.0.20")
            install("markdown-it-py==4.0.0")
            install("pillow==11.0.0")
            install("cryptography==42.0.8")
            install("pdfminer.six==20250506")
            install("pdfplumber==0.11.7")
            install("pypdfium2==5.15.2")
            install("certifi==2026.7.22")
            install("python-dotenv==1.2.1")
        }
    }
    sourceSets {
        getByName("main") {
            srcDir(File(repoRoot, "src"))
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.13.0")
}
