import groovy.json.JsonSlurper
import java.security.MessageDigest

plugins {
  alias(libs.plugins.android.application)
  alias(libs.plugins.compose.compiler)
  alias(libs.plugins.kotlin.serialization)
}

@Suppress("UNCHECKED_CAST")
val appVersionMeta = JsonSlurper().parse(rootProject.file("../app-version.json")) as Map<String, Any>
val appVersionCode = (appVersionMeta["versionCode"] as Number).toInt()
val appVersionName = appVersionMeta["versionName"].toString()

fun computeWebBundleHash(publicDir: File): String {
  val files = listOf(
    "index.html",
    "styles.css",
    "app.js",
    "offline-db.js",
    "manifest.json",
    "icon.svg"
  )
  val digest = MessageDigest.getInstance("SHA-256")
  for (rel in files) {
    digest.update("$rel\n".toByteArray(Charsets.UTF_8))
    val f = File(publicDir, rel)
    if (f.exists()) {
      val normalized = f.readText(Charsets.UTF_8).replace("\r\n", "\n")
      digest.update(normalized.toByteArray(Charsets.UTF_8))
    } else {
      digest.update("MISSING".toByteArray(Charsets.UTF_8))
    }
    digest.update("\n".toByteArray(Charsets.UTF_8))
  }
  return digest.digest().joinToString("") { "%02x".format(it) }.take(16)
}

val webBundleHash = computeWebBundleHash(rootProject.file("../public"))

val releaseStoreFile = System.getenv("ANDROID_KEYSTORE_PATH")
  ?.takeIf { it.isNotBlank() }
  ?.let { file(it) }
  ?: rootProject.file("keystore/kashish-release.jks")

val hasReleaseKeystore = releaseStoreFile.exists()

android {
  namespace = "com.kashish.shopledger"
  compileSdk = 36
  defaultConfig {
    applicationId = "com.kashish.shopledger"
    minSdk = 24
    targetSdk = 35
    versionCode = appVersionCode
    versionName = appVersionName
    buildConfigField("String", "WEB_BUNDLE_HASH", "\"$webBundleHash\"")
  }

  signingConfigs {
    if (hasReleaseKeystore) {
      create("release") {
        storeFile = releaseStoreFile
        storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD") ?: "KashishLedger2026!"
        keyAlias = System.getenv("ANDROID_KEY_ALIAS") ?: "kashish"
        keyPassword = System.getenv("ANDROID_KEY_PASSWORD") ?: "KashishLedger2026!"
      }
    }
  }

  buildTypes {
    release {
      isMinifyEnabled = false
      if (hasReleaseKeystore) {
        signingConfig = signingConfigs.getByName("release")
      }
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
    }
  }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
  buildFeatures {
    compose = true
    aidl = false
    buildConfig = true
    shaders = false
  }

  packaging {
    resources {
      excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
  }
}

kotlin {
  jvmToolchain(17)
}

val copyWebAssets by tasks.registering(Copy::class) {
  from(rootProject.file("../public"))
  into(layout.projectDirectory.dir("src/main/assets/web"))
}

tasks.named("preBuild") {
  dependsOn(copyWebAssets)
}

dependencies {
  val composeBom = platform(libs.androidx.compose.bom)
  implementation(composeBom)
  androidTestImplementation(composeBom)

  // Core Android dependencies
  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.lifecycle.runtime.ktx)
  implementation(libs.androidx.activity.compose)

  // Arch Components
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.androidx.lifecycle.viewmodel.compose)

  // Compose
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.ui.tooling.preview)
  implementation(libs.androidx.compose.material3)
  // Tooling
  debugImplementation(libs.androidx.compose.ui.tooling)
  // Instrumented tests
  androidTestImplementation(libs.androidx.compose.ui.test.junit4)
  debugImplementation(libs.androidx.compose.ui.test.manifest)

  // Local tests: jUnit, coroutines, Android runner
  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)

  // Instrumented tests: jUnit rules and runners
  androidTestImplementation(libs.androidx.test.core)
  androidTestImplementation(libs.androidx.test.ext.junit)
  androidTestImplementation(libs.androidx.test.runner)
  androidTestImplementation(libs.androidx.test.espresso.core)

  // Navigation
  implementation(libs.androidx.navigation3.ui)
  implementation(libs.androidx.navigation3.runtime)
  implementation(libs.androidx.lifecycle.viewmodel.navigation3)
}
