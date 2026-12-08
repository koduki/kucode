pluginManagement {
    repositories { google(); mavenCentral(); gradlePluginPortal() }
    plugins {
        id("com.android.application") version (providers.gradleProperty("probeAgpVersion").orElse("8.9.1").get())
    }
}
dependencyResolutionManagement { repositories { google(); mavenCentral() } }
rootProject.name = "KuCodeArm64Probe"
include(":app")
