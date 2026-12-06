package dev.koduki.kucode

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class AndroidInstallPolicyTest {
    @Test
    fun stableAndRunningHostAreNeverInstallTargets() {
        val stableInstallErr = assertThrows(IllegalArgumentException::class.java) {
            AndroidInstallPolicy.checkTarget("dev.koduki.kucode", "dev.koduki.kucode.debug")
        }
        assertTrue(stableInstallErr.message!!.contains("changed"))

        val stableLaunchErr = assertThrows(IllegalArgumentException::class.java) {
            AndroidInstallPolicy.checkTarget("dev.koduki.kucode", "dev.koduki.kucode.debug", allowDevSelf = true, forLaunch = true)
        }
        assertTrue(stableLaunchErr.message!!.contains("launched"))

        assertThrows(IllegalArgumentException::class.java) {
            AndroidInstallPolicy.checkTarget("dev.koduki.kucode.debug", "dev.koduki.kucode.debug")
        }
        assertThrows(IllegalArgumentException::class.java) {
            AndroidInstallPolicy.checkTarget("invalid", "dev.koduki.kucode")
        }
        AndroidInstallPolicy.checkTarget("dev.koduki.kucode.debug", "dev.koduki.kucode")
        AndroidInstallPolicy.checkTarget("dev.koduki.kucode.debug", "dev.koduki.kucode.debug", allowDevSelf = true, forLaunch = true)
        AndroidInstallPolicy.checkTarget("com.example.test", "dev.koduki.kucode")
    }

    @Test
    fun onlyWorkspaceOrHomeRegularApksAreAccepted() {
        val base = Files.createTempDirectory("apk-policy").toFile()
        try {
            val wsApk = File(base, "workspace/app.apk").apply { parentFile!!.mkdirs(); writeText("fixture") }
            val homeApk = File(base, "home/builds/app.apk").apply { parentFile!!.mkdirs(); writeText("fixture") }
            val outsideApk = File(base, "outside/secret.apk").apply { parentFile!!.mkdirs(); writeText("outside") }
            val linkApk = File(base, "workspace/link.apk")
            Files.createSymbolicLink(linkApk.toPath(), wsApk.toPath())
            val dirLink = File(base, "workspace/escape")
            Files.createSymbolicLink(dirLink.toPath(), outsideApk.parentFile!!.toPath())

            assertEquals(wsApk.canonicalFile, AndroidInstallPolicy.resolveApk("/workspace/app.apk", base))
            assertEquals(homeApk.canonicalFile, AndroidInstallPolicy.resolveApk("/root/builds/app.apk", base))

            for (badPath in listOf(
                "/tmp/app.apk",
                "/workspace/missing.apk",
                "/workspace/link.apk",
                "/workspace/escape/secret.apk",
                "/workspace/../outside/secret.apk",
                "/workspace/app.txt",
                "/workspace/app\u0000.apk",
            )) {
                assertThrows("Should reject $badPath", IllegalArgumentException::class.java) {
                    AndroidInstallPolicy.resolveApk(badPath, base)
                }
            }
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun bridgeCoreHandlesFilesAppDelegationLimitsAndLaunchPolicy() {
        val base = Files.createTempDirectory("bridge-core-test").toFile()
        try {
            File(base, "workspace/app-debug.apk").apply { parentFile!!.mkdirs(); writeText("fake-apk-bytes") }
            File(base, "home/builds/demo.apk").apply { parentFile!!.mkdirs(); writeText("home-apk-bytes") }
            val fake = FakeAndroidBridgePlatform(base)
            val core = AndroidHostBridgeCore(fake, maxApkBytes = 32L)

            // 1. Capabilities reflects Files-app delegation (canInstall=false) and notifications status
            val (capCode, capBody) = core.handle("GET", "/api/v1/android/capabilities", "") { false }
            assertEquals(200, capCode)
            val capJson = JSONObject(capBody)
            assertEquals(1, capJson.getInt("version"))
            assertFalse(capJson.getBoolean("canInstall"))
            assertEquals("files_app", capJson.getString("installMode"))
            assertTrue(capJson.getBoolean("notifications"))
            assertEquals("dev.koduki.kucode", capJson.getString("packageName"))

            fake.notificationsEnabled = false
            assertFalse(JSONObject(core.handle("GET", "/api/v1/android/capabilities", "") { false }.second).getBoolean("notifications"))
            fake.notificationsEnabled = true

            // 2. /workspace APK returns manual_install_required and opens Files app
            val (wsCode, wsBody) = core.handle(
                "POST",
                "/api/v1/android/install",
                """{"path":"/workspace/app-debug.apk","packageName":"dev.koduki.kucode.debug"}""",
            ) { false }
            assertEquals(200, wsCode)
            val wsJson = JSONObject(wsBody)
            assertEquals(1, wsJson.getInt("version"))
            assertEquals("manual_install_required", wsJson.getString("state"))
            assertEquals("files_app", wsJson.getString("installMode"))
            assertEquals("KuCode/app-debug.apk", wsJson.getString("filesAppPath"))
            assertEquals("/workspace/app-debug.apk", wsJson.getString("workspacePath"))
            assertTrue(wsJson.getBoolean("filesAppOpened"))
            assertTrue(wsJson.getString("message").contains("KuCode/app-debug.apk"))
            assertEquals(1, fake.openFilesCalls)

            // Best-effort Files app open failure still returns 200 with filesAppOpened=false
            fake.openFilesResult = false
            val (wsFailOpenCode, wsFailOpenBody) = core.handle(
                "POST",
                "/api/v1/android/install",
                """{"path":"/workspace/app-debug.apk"}""",
            ) { false }
            assertEquals(200, wsFailOpenCode)
            assertFalse(JSONObject(wsFailOpenBody).getBoolean("filesAppOpened"))
            fake.openFilesResult = true

            // 3. /root APK is safely copied into /workspace/android-apks/ for Files app visibility
            val (homeCode, homeBody) = core.handle(
                "POST",
                "/api/v1/android/install",
                """{"path":"/root/builds/demo.apk"}""",
            ) { false }
            assertEquals(200, homeCode)
            val homeJson = JSONObject(homeBody)
            assertEquals("manual_install_required", homeJson.getString("state"))
            assertEquals("KuCode/android-apks/demo.apk", homeJson.getString("filesAppPath"))
            assertEquals("/workspace/android-apks/demo.apk", homeJson.getString("workspacePath"))
            assertEquals("home-apk-bytes", File(base, "workspace/android-apks/demo.apk").readText())

            // 4. Oversized APKs and forbidden target package names fail cleanly (400)
            File(base, "workspace/too-large.apk").writeText("x".repeat(64))
            assertEquals(400, core.handle("POST", "/api/v1/android/install", """{"path":"/workspace/too-large.apk"}""") { false }.first)
            File(base, "home/builds/too-large-home.apk").writeText("y".repeat(64))
            assertEquals(400, core.handle("POST", "/api/v1/android/install", """{"path":"/root/builds/too-large-home.apk"}""") { false }.first)
            assertEquals(
                400,
                core.handle(
                    "POST",
                    "/api/v1/android/install",
                    """{"path":"/workspace/app-debug.apk","packageName":"dev.koduki.kucode"}""",
                ) { false }.first,
            )

            // 5. Legacy install session endpoints report 404 interrupted cleanly
            val (opCode, opBody) = core.handle("GET", "/api/v1/android/operations/any-id", "") { false }
            assertEquals(404, opCode)
            assertEquals("interrupted", JSONObject(opBody).getString("state"))
            val (cancelCode, cancelBody) = core.handle("POST", "/api/v1/android/cancel", """{"operationId":"any-id"}""") { false }
            assertEquals(404, cancelCode)
            assertEquals("interrupted", JSONObject(cancelBody).getString("state"))

            // 6. Launch success, foreground conflict (409), and Stable block (400) remain intact
            assertEquals(200, core.handle("POST", "/api/v1/android/launch", """{"packageName":"dev.koduki.kucode.debug"}""") { true }.first)
            assertEquals(409, core.handle("POST", "/api/v1/android/launch", """{"packageName":"dev.koduki.kucode.debug"}""") { false }.first)
            assertEquals(400, core.handle("POST", "/api/v1/android/launch", """{"packageName":"dev.koduki.kucode"}""") { true }.first)
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun truncateUtf8BytesNeverSplitsMultibyteJapaneseCharacters() {
        val text = "あいうえお" // 5 chars * 3 bytes = 15 bytes
        for (limit in 0..16) {
            val truncated = BootHostBridge.truncateUtf8Bytes(text, limit)
            assertTrue(truncated.size <= limit)
            val decoded = String(truncated, Charsets.UTF_8)
            assertFalse("Must not produce replacement char at limit=$limit", decoded.contains('\uFFFD'))
            assertTrue(text.startsWith(decoded))
        }
        assertEquals("あ", String(BootHostBridge.truncateUtf8Bytes(text, 5), Charsets.UTF_8))
        assertEquals("あい", String(BootHostBridge.truncateUtf8Bytes(text, 6), Charsets.UTF_8))
    }

    private class FakeAndroidBridgePlatform(baseDir: File) : AndroidBridgePlatform {
        override val ownPackageName: String = "dev.koduki.kucode"
        override val filesDir: File = baseDir
        var notificationsEnabled: Boolean = true
        var openFilesResult: Boolean = true
        var openFilesCalls: Int = 0

        override fun areNotificationsEnabled(): Boolean = notificationsEnabled
        override fun openFilesApp(): Boolean {
            openFilesCalls++
            return openFilesResult
        }
    }
}
