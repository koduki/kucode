plugins { id("com.android.application") }
android {
    namespace = "dev.koduki.kucode.probe"
    compileSdk = (findProperty("probeCompileSdk")?.toString()?.toIntOrNull()) ?: 36
    buildToolsVersion = (findProperty("probeBuildTools")?.toString()) ?: "35.0.0"
    defaultConfig {
        applicationId = "dev.koduki.kucode.probe"
        minSdk = 34
        targetSdk = 35
        versionCode = 1
        versionName = "1"
    }
}
dependencies { testImplementation("junit:junit:4.13.2") }
