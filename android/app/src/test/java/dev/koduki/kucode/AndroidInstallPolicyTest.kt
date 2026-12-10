package dev.koduki.kucode

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.OutputStream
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

    @Test
    fun bridgeCoreCapabilitiesAndTransferUnavailableReturn503() {
        val base = Files.createTempDirectory("bridge-transfer-unavail").toFile()
        try {
            val wsFile = File(base, "workspace/hello.txt").apply {
                parentFile!!.mkdirs()
                writeText("hello", Charsets.UTF_8)
            }
            assertTrue(wsFile.isFile)
            val core = AndroidHostBridgeCore(FakeAndroidBridgePlatform(base))

            val (capCode, capBody) = core.handle("GET", "/api/v1/android/capabilities", "") { false }
            assertEquals(200, capCode)
            val capJson = JSONObject(capBody)
            assertFalse(capJson.getBoolean("exportSupported"))
            assertFalse(capJson.getBoolean("shareSupported"))
            assertEquals(WorkspaceFileTransferPolicy.EXPORT_RELATIVE_PATH, capJson.getString("exportRelativePath"))
            assertEquals(WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES, capJson.getLong("maxExportBytes"))
            assertEquals(WorkspaceFileTransferPolicy.MAX_SHARE_BYTES, capJson.getLong("maxShareBytes"))

            val (expCode, expBody) = core.handle(
                "POST",
                "/api/v1/android/export",
                """{"path":"/workspace/hello.txt"}""",
            ) { false }
            assertEquals(503, expCode)
            assertEquals("failed", JSONObject(expBody).getString("state"))

            val (shareCode, shareBody) = core.handle(
                "POST",
                "/api/v1/android/share",
                """{"path":"/workspace/hello.txt"}""",
            ) { false }
            assertEquals(503, shareCode)
            assertEquals("failed", JSONObject(shareBody).getString("state"))
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun bridgeCoreExportShareValidationAnd409Cleanup() {
        val base = Files.createTempDirectory("bridge-transfer-test").toFile()
        try {
            val filesDir = File(base, "files").apply { mkdirs() }
            val cacheDir = File(base, "cache").apply { mkdirs() }
            val payload = "export-share-payload".toByteArray(Charsets.UTF_8)
            val wsFile = File(filesDir, "workspace/sub/doc.md").apply {
                parentFile!!.mkdirs()
                writeBytes(payload)
            }
            assertTrue(wsFile.isFile)

            val transferPlatform = FakeFileTransferPlatform(cacheDir)
            val core = AndroidHostBridgeCore(
                platform = FakeAndroidBridgePlatform(filesDir),
                fileTransferPlatform = transferPlatform,
            )

            // Capabilities reflect enabled transfer platform
            val (capCode, capBody) = core.handle("GET", "/api/v1/android/capabilities", "") { false }
            assertEquals(200, capCode)
            val capJson = JSONObject(capBody)
            assertTrue(capJson.getBoolean("exportSupported"))
            assertTrue(capJson.getBoolean("shareSupported"))

            // Export with OS-disambiguated display name & JSONObject.NULL optional fields
            transferPlatform.disambiguatedName = "doc (1).md"
            val (expCode, expBody) = core.handle(
                "POST",
                "/api/v1/android/export",
                """{"path":"/workspace/sub/doc.md","displayName":null,"mimeType":null}""",
            ) { false }
            assertEquals(200, expCode)
            val expJson = JSONObject(expBody)
            assertEquals("exported", expJson.getString("state"))
            assertEquals("Download/KuCode", expJson.getString("relativePath"))
            assertEquals("doc (1).md", expJson.getString("displayName"))
            assertEquals("text/markdown", expJson.getString("mimeType"))
            assertEquals(payload.size.toLong(), expJson.getLong("bytes"))
            assertEquals("Exported to Download/KuCode/doc (1).md", expJson.getString("message"))
            assertArrayEquals(payload, transferPlatform.lastExportedBytes)

            // Export rejects invalid JSON field types/blank strings -> 400
            for (badExport in listOf(
                "",
                "{bad-json",
                "{}",
                """{"path":null}""",
                """{"path":"   "}""",
                """{"path":42}""",
                """{"path":"/workspace/sub/doc.md","displayName":""}""",
                """{"path":"/workspace/sub/doc.md","displayName":123}""",
                """{"path":"/workspace/sub/doc.md","mimeType":""}""",
                """{"path":"/workspace/sub/doc.md","mimeType":false}""",
            )) {
                val (code, body) = core.handle("POST", "/api/v1/android/export", badExport) { false }
                assertEquals("Expected 400 for export body: $badExport", 400, code)
                assertEquals("failed", JSONObject(body).getString("state"))
            }

            // Export IOException rolls back pending handle and returns 500 without leaking raw message
            transferPlatform.failWrite = true
            val (ioCode, ioBody) = core.handle(
                "POST",
                "/api/v1/android/export",
                """{"path":"/workspace/sub/doc.md"}""",
            ) { false }
            assertEquals(500, ioCode)
            assertEquals(1, transferPlatform.deletePendingCalls)
            assertFalse(JSONObject(ioBody).getString("message").contains("secret-sink-error"))
            transferPlatform.failWrite = false

            // Share foreground success -> 200
            val (shareOkCode, shareOkBody) = core.handle(
                "POST",
                "/api/v1/android/share",
                """{"path":"/workspace/sub/doc.md"}""",
            ) { false }
            assertEquals(200, shareOkCode)
            val shareOkJson = JSONObject(shareOkBody)
            assertEquals("shared", shareOkJson.getString("state"))
            assertEquals("doc.md", shareOkJson.getString("displayName"))
            assertEquals("text/markdown", shareOkJson.getString("mimeType"))
            assertTrue(transferPlatform.lastStagedFile!!.isFile)

            // Share backgrounded (launched = false) -> 409 and immediate staged dir cleanup
            transferPlatform.shareResultOverride = ShareLaunchResult(
                launched = false,
                contentUri = null,
                errorMessage = "backgrounded",
            )
            val (shareBgCode, shareBgBody) = core.handle(
                "POST",
                "/api/v1/android/share",
                """{"path":"/workspace/sub/doc.md"}""",
            ) { false }
            assertEquals(409, shareBgCode)
            assertEquals(
                "Keep KuCode in foreground to open Android share sheet.",
                JSONObject(shareBgBody).getString("message"),
            )
            val cleanedFile = transferPlatform.lastStagedFile!!
            assertFalse(cleanedFile.exists())
            assertFalse(cleanedFile.parentFile!!.exists())

            // Share blank contentUri even if launched=true -> 409 and cleanup
            transferPlatform.shareResultOverride = ShareLaunchResult(
                launched = true,
                contentUri = " ",
                errorMessage = null,
            )
            val (blankUriCode, _) = core.handle(
                "POST",
                "/api/v1/android/share",
                """{"path":"/workspace/sub/doc.md"}""",
            ) { false }
            assertEquals(409, blankUriCode)
            assertFalse(transferPlatform.lastStagedFile!!.parentFile!!.exists())

            // Share rejects blank/non-string mimeType -> 400
            for (badShare in listOf(
                """{"path":"/workspace/sub/doc.md","mimeType":""}""",
                """{"path":"/workspace/sub/doc.md","mimeType":99}""",
            )) {
                assertEquals(400, core.handle("POST", "/api/v1/android/share", badShare) { false }.first)
            }
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun bridgeCoreShareExceptionCleansStagedFileReturns500WithoutLeakingPath() {
        val base = Files.createTempDirectory("bridge-share-err-test").toFile()
        try {
            val filesDir = File(base, "files").apply { mkdirs() }
            val cacheDir = File(base, "cache").apply { mkdirs() }
            File(filesDir, "workspace/secret-canary.txt").apply {
                parentFile!!.mkdirs()
                writeText("canary-share-payload", Charsets.UTF_8)
            }

            val transferPlatform = FakeFileTransferPlatform(cacheDir)
            transferPlatform.shareExceptionOverride = IllegalArgumentException(
                "/data/user/0/dev.koduki.kucode/cache/file-share/uuid/secret-canary.txt is not configured",
            )
            val core = AndroidHostBridgeCore(
                platform = FakeAndroidBridgePlatform(filesDir),
                fileTransferPlatform = transferPlatform,
            )

            val (code, body) = core.handle(
                "POST",
                "/api/v1/android/share",
                """{"path":"/workspace/secret-canary.txt"}""",
            ) { false }

            assertEquals(500, code)
            val json = JSONObject(body)
            assertEquals("failed", json.getString("state"))
            val msg = json.getString("message")
            assertTrue(msg.contains("IllegalArgumentException"))
            assertFalse(msg.contains("/data/user/0"))
            assertFalse(msg.contains("dev.koduki.kucode"))
            assertFalse(msg.contains("file-share"))
            assertFalse(msg.contains("secret-canary.txt"))
            assertFalse(msg.contains("is not configured"))
            assertFalse(body.contains("secret-canary.txt"))

            val stagedFile = transferPlatform.lastStagedFile!!
            assertFalse(stagedFile.exists())
            assertFalse(stagedFile.parentFile!!.exists())
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun resolveApk_and_bridgeInstall_blockIntermediateAndRootSymlinks() {
        val base = Files.createTempDirectory("apk-symlink-sweep").toFile()
        try {
            val filesDir = File(base, "files").apply { mkdirs() }
            val workspace = File(filesDir, "workspace").apply { mkdirs() }
            val home = File(filesDir, "home").apply { mkdirs() }
            val outside = File(base, "outside").apply { mkdirs() }

            val wsRealDir = File(workspace, "real").apply { mkdirs() }
            val wsApk = File(wsRealDir, "app.apk").apply { writeText("ws-apk-bytes") }
            val homeRealDir = File(home, "real").apply { mkdirs() }
            val homeApk = File(homeRealDir, "demo.apk").apply { writeText("home-apk-bytes") }
            val outsideApk = File(outside, "secret.apk").apply { writeText("OUTSIDE-APK") }

            // Intermediate symlinked directories pointing BOTH inside and outside
            Files.createSymbolicLink(File(workspace, "inner-link").toPath(), wsRealDir.toPath())
            Files.createSymbolicLink(File(workspace, "escape-link").toPath(), outside.toPath())
            Files.createSymbolicLink(File(home, "dir").toPath(), homeRealDir.toPath())
            Files.createSymbolicLink(File(home, "escape-link").toPath(), outside.toPath())
            Files.createSymbolicLink(File(home, "leaf-link.apk").toPath(), homeApk.toPath())

            // Valid direct regular paths succeed
            assertEquals(wsApk.canonicalFile, AndroidInstallPolicy.resolveApk("/workspace/real/app.apk", filesDir))
            assertEquals(homeApk.canonicalFile, AndroidInstallPolicy.resolveApk("/root/real/demo.apk", filesDir))

            // Intermediate (even internal) and escaping symlinks + traversal segments must be rejected
            for (badPath in listOf(
                "/workspace/inner-link/app.apk",
                "/workspace/escape-link/secret.apk",
                "/root/dir/demo.apk",
                "/root/escape-link/secret.apk",
                "/root/leaf-link.apk",
                "/workspace/real/../real/app.apk",
                "/workspace/./real/app.apk",
                "/workspace//real/app.apk",
                "/workspace/real\\app.apk",
            )) {
                val err = assertThrows("Expected resolveApk to reject $badPath", IllegalArgumentException::class.java) {
                    AndroidInstallPolicy.resolveApk(badPath, filesDir)
                }
                val msg = err.message.orEmpty()
                assertFalse("resolveApk error leaked outside path for $badPath: $msg", msg.contains(outside.absolutePath))
                assertFalse("resolveApk error leaked filename for $badPath: $msg", msg.contains("secret.apk"))
            }

            // Symlinked workspace or home root itself must be rejected
            val symFilesDir = File(base, "sym-files").apply { mkdirs() }
            Files.createSymbolicLink(File(symFilesDir, "workspace").toPath(), workspace.toPath())
            Files.createSymbolicLink(File(symFilesDir, "home").toPath(), home.toPath())
            assertThrows(IllegalArgumentException::class.java) {
                AndroidInstallPolicy.resolveApk("/workspace/real/app.apk", symFilesDir)
            }
            assertThrows(IllegalArgumentException::class.java) {
                AndroidInstallPolicy.resolveApk("/root/real/demo.apk", symFilesDir)
            }

            // Bridge install rejects intermediate symlinks and stages valid /root APK cleanly via confined channel
            val core = AndroidHostBridgeCore(FakeAndroidBridgePlatform(filesDir))

            val (symRootCode, symRootBody) = core.handle(
                "POST",
                "/api/v1/android/install",
                """{"path":"/root/dir/demo.apk"}""",
            ) { false }
            assertEquals("Expected 400 when /root/dir is a symlink: $symRootBody", 400, symRootCode)
            assertEquals("failed", JSONObject(symRootBody).getString("state"))
            assertFalse(File(workspace, "android-apks/demo.apk").exists())

            val (symWsCode, symWsBody) = core.handle(
                "POST",
                "/api/v1/android/install",
                """{"path":"/workspace/inner-link/app.apk"}""",
            ) { false }
            assertEquals("Expected 400 when /workspace/inner-link is a symlink: $symWsBody", 400, symWsCode)
            assertEquals("failed", JSONObject(symWsBody).getString("state"))

            val (okHomeCode, okHomeBody) = core.handle(
                "POST",
                "/api/v1/android/install",
                """{"path":"/root/real/demo.apk"}""",
            ) { false }
            assertEquals("Expected 200 for confined /root APK staging: $okHomeBody", 200, okHomeCode)
            val okHomeJson = JSONObject(okHomeBody)
            assertEquals("manual_install_required", okHomeJson.getString("state"))
            assertEquals("/workspace/android-apks/demo.apk", okHomeJson.getString("workspacePath"))
            assertEquals("home-apk-bytes", File(workspace, "android-apks/demo.apk").readText())

            val (okWsCode, okWsBody) = core.handle(
                "POST",
                "/api/v1/android/install",
                """{"path":"/workspace/real/app.apk"}""",
            ) { false }
            assertEquals("Expected 200 for confined /workspace APK: $okWsBody", 200, okWsCode)
            assertEquals("/workspace/real/app.apk", JSONObject(okWsBody).getString("workspacePath"))
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun bridgeInstall_rejectsSymlinkedAndroidApksDirAndStagesConfinedly() {
        val base = Files.createTempDirectory("apk-dest-symlink").toFile()
        try {
            val filesDir = File(base, "files").apply { mkdirs() }
            val workspace = File(filesDir, "workspace").apply { mkdirs() }
            val homeApk = File(filesDir, "home/builds/demo.apk").apply {
                parentFile!!.mkdirs()
                writeText("home-apk-v1")
            }
            val outsideDir = File(base, "outside-apks").apply { mkdirs() }
            val outsideExisting = File(outsideDir, "existing.apk").apply { writeText("outside-keep") }
            val outsideTargetApk = File(outsideDir, "demo.apk").apply { writeText("outside-victim") }

            val core = AndroidHostBridgeCore(FakeAndroidBridgePlatform(filesDir), maxApkBytes = 64L)

            // 1. /workspace/android-apks -> symlink(outsideDir) must reject cleanly without touching outsideDir
            val apksDir = File(workspace, "android-apks")
            Files.createSymbolicLink(apksDir.toPath(), outsideDir.toPath())

            val (symDirCode, symDirBody) = core.handle(
                "POST",
                "/api/v1/android/install",
                """{"path":"/root/builds/demo.apk"}""",
            ) { false }
            assertEquals("Expected 400 when android-apks is symlink: $symDirBody", 400, symDirCode)
            val symDirMsg = JSONObject(symDirBody).getString("message")
            assertFalse("Error leaked outside path: $symDirMsg", symDirMsg.contains(outsideDir.absolutePath))
            assertEquals("outside-keep", outsideExisting.readText())
            assertEquals("outside-victim", outsideTargetApk.readText())
            assertEquals(
                "No staging files may be created in outsideDir",
                listOf("demo.apk", "existing.apk"),
                outsideDir.listFiles()?.map { it.name }?.sorted(),
            )

            // 2. /workspace/android-apks -> dangling symlink must reject cleanly without creating target
            Files.delete(apksDir.toPath())
            val danglingTarget = File(outsideDir, "dangling-apks")
            Files.createSymbolicLink(apksDir.toPath(), danglingTarget.toPath())
            val (danglingCode, _) = core.handle(
                "POST",
                "/api/v1/android/install",
                """{"path":"/root/builds/demo.apk"}""",
            ) { false }
            assertEquals(400, danglingCode)
            assertFalse("Dangling target must not be created", danglingTarget.exists())

            // 3. /workspace/android-apks as regular file is safely unlinked, directory created, and APK staged
            Files.delete(apksDir.toPath())
            apksDir.writeText("blocking-file")
            val (replaceFileCode, replaceFileBody) = core.handle(
                "POST",
                "/api/v1/android/install",
                """{"path":"/root/builds/demo.apk"}""",
            ) { false }
            assertEquals("Expected 200 after replacing regular file android-apks: $replaceFileBody", 200, replaceFileCode)
            assertTrue(apksDir.isDirectory && !Files.isSymbolicLink(apksDir.toPath()))
            val stagedApk = File(apksDir, "demo.apk")
            assertEquals("home-apk-v1", stagedApk.readText())
            assertEquals(listOf("demo.apk"), apksDir.listFiles()?.map { it.name })

            // 4. Existing symlink or directory at /workspace/android-apks/demo.apk is unlinked without touching target
            Files.delete(stagedApk.toPath())
            Files.createSymbolicLink(stagedApk.toPath(), outsideTargetApk.toPath())
            homeApk.writeText("home-apk-v2")
            val (replaceDestLinkCode, replaceDestLinkBody) = core.handle(
                "POST",
                "/api/v1/android/install",
                """{"path":"/root/builds/demo.apk"}""",
            ) { false }
            assertEquals("Expected 200 when replacing symlinked dest APK: $replaceDestLinkBody", 200, replaceDestLinkCode)
            assertFalse(Files.isSymbolicLink(stagedApk.toPath()))
            assertEquals("home-apk-v2", stagedApk.readText())
            assertEquals("outside-victim", outsideTargetApk.readText())
            assertEquals(listOf("demo.apk"), apksDir.listFiles()?.map { it.name })

            // Directory with nested symlink at /workspace/android-apks/demo.apk also unlinked safely
            Files.delete(stagedApk.toPath())
            stagedApk.mkdirs()
            Files.createSymbolicLink(File(stagedApk, "trap-link").toPath(), outsideDir.toPath())
            homeApk.writeText("home-apk-v3")
            val (replaceDestDirCode, _) = core.handle(
                "POST",
                "/api/v1/android/install",
                """{"path":"/root/builds/demo.apk"}""",
            ) { false }
            assertEquals(200, replaceDestDirCode)
            assertTrue(stagedApk.isFile && !Files.isSymbolicLink(stagedApk.toPath()))
            assertEquals("home-apk-v3", stagedApk.readText())
            assertEquals("outside-keep", outsideExisting.readText())
            assertEquals(listOf("demo.apk"), apksDir.listFiles()?.map { it.name })

            // 5. Failed staging (> maxApkBytes) leaves zero .staging-*.apk.tmp leftovers
            File(filesDir, "home/builds/huge.apk").writeText("z".repeat(128))
            val (overCode, _) = core.handle(
                "POST",
                "/api/v1/android/install",
                """{"path":"/root/builds/huge.apk"}""",
            ) { false }
            assertEquals(400, overCode)
            assertEquals(listOf("demo.apk"), apksDir.listFiles()?.map { it.name })
        } finally {
            deleteTreeNoFollow(base)
        }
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

    private class FakeFileTransferPlatform(
        override val cacheDir: File,
    ) : AndroidFileTransferPlatform {
        var disambiguatedName: String? = null
        var failWrite: Boolean = false
        var deletePendingCalls: Int = 0
        var lastExportedBytes: ByteArray = ByteArray(0)
        var lastStagedFile: File? = null
        var shareResultOverride: ShareLaunchResult? = null
        var shareExceptionOverride: Throwable? = null

        override fun createDownloadSink(): WorkspaceFileTransferPolicy.PendingDownloadSink {
            return object : WorkspaceFileTransferPolicy.PendingDownloadSink {
                override fun insertPending(
                    displayName: String,
                    mimeType: String,
                    relativePath: String,
                ): WorkspaceFileTransferPolicy.PendingDownloadHandle {
                    val buf = ByteArrayOutputStream()
                    return object : WorkspaceFileTransferPolicy.PendingDownloadHandle {
                        override fun openOutputStream(): OutputStream {
                            if (failWrite) throw IOException("secret-sink-error")
                            return buf
                        }

                        override fun markCompleted(): WorkspaceFileTransferPolicy.CompletedExport {
                            lastExportedBytes = buf.toByteArray()
                            return WorkspaceFileTransferPolicy.CompletedExport(
                                displayName = disambiguatedName ?: displayName,
                                relativePath = relativePath,
                                mimeType = mimeType,
                                bytes = lastExportedBytes.size.toLong(),
                                contentUri = "content://media/external/downloads/99",
                            )
                        }

                        override fun deletePending() {
                            deletePendingCalls++
                        }
                    }
                }
            }
        }

        override fun shareStagedFile(
            stagedFile: File,
            displayName: String,
            mimeType: String,
        ): ShareLaunchResult {
            lastStagedFile = stagedFile
            shareExceptionOverride?.let { throw it }
            return shareResultOverride ?: ShareLaunchResult(
                launched = true,
                contentUri = "content://dev.koduki.kucode.diagnostic-share/file-share/${stagedFile.parentFile?.name}/$displayName",
            )
        }
    }
}
