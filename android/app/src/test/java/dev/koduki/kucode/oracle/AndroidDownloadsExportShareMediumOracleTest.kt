package dev.koduki.kucode.oracle

import dev.koduki.kucode.AndroidBridgePlatform
import dev.koduki.kucode.AndroidFileTransferPlatform
import dev.koduki.kucode.AndroidHostBridgeCore
import dev.koduki.kucode.LocalDiagnosticsServer
import dev.koduki.kucode.LogRedactor
import dev.koduki.kucode.MediumTest
import dev.koduki.kucode.OtlpJsonSerializer
import dev.koduki.kucode.SessionLogStore
import dev.koduki.kucode.ShareLaunchResult
import dev.koduki.kucode.WorkspaceFileTransferPolicy
import dev.koduki.kucode.deleteTreeNoFollow
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.experimental.categories.Category
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.OutputStream
import java.net.Socket
import java.nio.file.Files

/**
 * Clean-room spec-derived medium loopback E2E oracle tests for `android-downloads-export-share`.
 *
 * Covers [AC-4]:
 * - Loopback `LocalDiagnosticsServer` + `SessionLogStore` + `AndroidHostBridgeCore` E2E
 * - Auth (`X-KuCode-Token`) and CSRF (`Origin`, `Sec-Fetch-Site`, non-loopback `Host`) enforcement
 *   via raw `java.net.Socket` requests
 * - Strict `/workspace/` confinement, symlink/outside/invalid-MIME rejection, and foreground/409 share cleanup
 * - Zero leakage of raw filenames, `/workspace/...` paths, `X-KuCode-Token`, or `vscode-tkn` across
 *   HTTP error responses and all `SessionLogStore` bundles (`ai`, `raw`, `json`, `otlp`).
 */
@Category(MediumTest::class)
class AndroidDownloadsExportShareMediumOracleTest {

    @After
    fun tearDown() {
        LogRedactor.clearDynamicSecrets()
    }

    private fun sampleEnv() = SessionLogStore.SessionEnvMetadata(
        appVersion = "0.13.0-debug (code=22, targetSdk=35)",
        packageName = "dev.koduki.kucode.debug",
        deviceSummary = "XREAL Android XR Puck (axrpuck)",
        androidSummary = "15 (API 35)",
        webviewVersion = "com.google.android.webview 158.0.0.0",
        pageSize = "16384B (16KB)",
        xrSpatialSupported = true,
        hasAllFilesAccess = true,
        notificationsEnabled = true,
        batteryOptIgnored = true,
        buildSha = "0130e2e",
    )

    private fun readLineAscii(input: BufferedInputStream): String? {
        val out = ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b == -1) return if (out.size() == 0) null else out.toString(Charsets.UTF_8.name())
            if (b == '\n'.code) {
                val arr = out.toByteArray()
                val len = if (arr.isNotEmpty() && arr.last() == '\r'.code.toByte()) arr.size - 1 else arr.size
                return String(arr, 0, len, Charsets.UTF_8)
            }
            out.write(b)
        }
    }

    private fun sendRawHttpRequest(
        port: Int,
        method: String,
        path: String,
        headers: Map<String, String> = emptyMap(),
        body: String? = null,
    ): Pair<Int, String> {
        val bodyBytes = body?.toByteArray(Charsets.UTF_8) ?: ByteArray(0)
        val requestText = buildString {
            append("$method $path HTTP/1.1\r\n")
            if (!headers.keys.any { it.equals("Host", ignoreCase = true) }) {
                append("Host: 127.0.0.1:$port\r\n")
            }
            for ((k, v) in headers) {
                append("$k: $v\r\n")
            }
            if (body != null && !headers.keys.any { it.equals("Content-Length", ignoreCase = true) }) {
                append("Content-Length: ${bodyBytes.size}\r\n")
                if (!headers.keys.any { it.equals("Content-Type", ignoreCase = true) }) {
                    append("Content-Type: application/json; charset=utf-8\r\n")
                }
            }
            append("Connection: close\r\n")
            append("\r\n")
        }
        Socket("127.0.0.1", port).use { socket ->
            socket.soTimeout = 5_000
            val out = socket.getOutputStream()
            out.write(requestText.toByteArray(Charsets.US_ASCII))
            if (bodyBytes.isNotEmpty()) {
                out.write(bodyBytes)
            }
            out.flush()

            val input = BufferedInputStream(socket.getInputStream())
            val statusLine = readLineAscii(input) ?: return -1 to ""
            val statusCode = statusLine.split(' ').getOrNull(1)?.toIntOrNull() ?: -1
            val respHeaders = mutableMapOf<String, String>()
            while (true) {
                val line = readLineAscii(input) ?: break
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon > 0) {
                    respHeaders[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
                }
            }
            val contentLength = respHeaders["content-length"]?.toIntOrNull()
            val respBytes = if (contentLength != null && contentLength >= 0) {
                val buf = ByteArray(contentLength)
                var read = 0
                while (read < contentLength) {
                    val n = input.read(buf, read, contentLength - read)
                    if (n <= 0) break
                    read += n
                }
                buf.copyOf(read)
            } else {
                input.readBytes()
            }
            return statusCode to String(respBytes, Charsets.UTF_8)
        }
    }

    @Test
    fun ac4_loopbackServerAuthCsrfConfinementAndZeroLeakageTelemetryE2e() {
        // [AC-4] Real loopback LocalDiagnosticsServer + SessionLogStore + AndroidHostBridgeCore E2E
        val dir = Files.createTempDirectory("kucode-oracle-ac4-med").toFile()
        var server: LocalDiagnosticsServer? = null

        try {
            val filesDir = File(dir, "files").apply { mkdirs() }
            val workspaceDir = File(filesDir, "workspace").apply { mkdirs() }
            val homeDir = File(filesDir, "home").apply { mkdirs() }
            val cacheDir = File(dir, "cache").apply { mkdirs() }
            val diagDir = File(dir, "diag").apply { mkdirs() }

            val canaryDirName = "canary-dir"
            val canaryFileName = "canary-secret-report-9876.txt"
            val canaryGuestPath = "/workspace/$canaryDirName/$canaryFileName"
            val canarySymDirName = "canary-symdir"
            val canaryOutsideName = "canary-outside-file-5432.txt"
            val canaryVsCodeToken = "canary-vscodetkn-5555"

            val canaryBytes = "CONFIDENTIAL_EXPORT_PAYLOAD_12345".toByteArray(Charsets.UTF_8)
            val canaryDir = File(workspaceDir, canaryDirName).apply { mkdirs() }
            File(canaryDir, canaryFileName).writeBytes(canaryBytes)
            File(homeDir, canaryOutsideName).writeText("outside-home-secret", Charsets.UTF_8)
            Files.createSymbolicLink(File(workspaceDir, canarySymDirName).toPath(), canaryDir.toPath())

            val store = SessionLogStore(diagnosticsRootDir = diagDir)
            store.startSession(pid = 9401, env = sampleEnv())

            // Backward compatibility: AndroidBridgePlatform implements ONLY its existing 4 members
            val bridgePlatform = object : AndroidBridgePlatform {
                override val ownPackageName: String = "dev.koduki.kucode.debug"
                override val filesDir: File = filesDir
                override fun areNotificationsEnabled(): Boolean = true
                override fun openFilesApp(): Boolean = true
            }

            val exportedBuffers = mutableListOf<Pair<String, ByteArray>>()
            var shareForeground = true
            val stagedPaths = mutableListOf<File>()

            val transferPlatform = object : AndroidFileTransferPlatform {
                override val cacheDir: File = cacheDir

                override fun createDownloadSink(): WorkspaceFileTransferPolicy.PendingDownloadSink {
                    return object : WorkspaceFileTransferPolicy.PendingDownloadSink {
                        override fun insertPending(
                            displayName: String,
                            mimeType: String,
                            relativePath: String,
                        ): WorkspaceFileTransferPolicy.PendingDownloadHandle {
                            val out = ByteArrayOutputStream()
                            return object : WorkspaceFileTransferPolicy.PendingDownloadHandle {
                                override fun openOutputStream(): OutputStream = out
                                override fun markCompleted(): WorkspaceFileTransferPolicy.CompletedExport {
                                    exportedBuffers.add(displayName to out.toByteArray())
                                    return WorkspaceFileTransferPolicy.CompletedExport(
                                        displayName = displayName,
                                        relativePath = relativePath,
                                        mimeType = mimeType,
                                        bytes = out.size().toLong(),
                                        contentUri = "content://media/external/downloads/101",
                                    )
                                }
                                override fun deletePending() {
                                    // rollback noop for in-memory buffer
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
                    stagedPaths.add(stagedFile)
                    return if (shareForeground) {
                        ShareLaunchResult(
                            launched = true,
                            contentUri = "content://dev.koduki.kucode.debug.diagnostic-share/file-share/${stagedFile.parentFile?.name}/$displayName",
                        )
                    } else {
                        ShareLaunchResult(launched = false, contentUri = null, errorMessage = "backgrounded")
                    }
                }
            }

            val bridgeCore = AndroidHostBridgeCore(
                platform = bridgePlatform,
                fileTransferPlatform = transferPlatform,
            )

            server = LocalDiagnosticsServer(
                onCopyToClipboard = { true },
                onListSessions = { store.listSessionsJson() },
                onGetSessionBundle = { selector, format -> store.renderSessionBundle(selector, format) },
                onGetSessionBundleWithGranularity = { selector, format, granularity ->
                    store.renderSessionBundle(selector, format, granularity = granularity)
                },
                onRecordClientEvent = { lvl, src, msg ->
                    val level = runCatching { SessionLogStore.EventLevel.valueOf(lvl.uppercase()) }
                        .getOrDefault(SessionLogStore.EventLevel.INFO)
                    store.recordEvent(level, src, msg)
                },
                onAuditRequest = { method, path, statusCode, durationMs, detail ->
                    val suffix = if (detail.isNotBlank()) " [$detail]" else ""
                    store.recordEvent(
                        SessionLogStore.EventLevel.INFO,
                        "diag.http",
                        "$method $path -> $statusCode (${durationMs}ms)$suffix",
                    )
                },
                onAndroidRequest = { method, path, body ->
                    bridgeCore.handle(method, path, body, openFiles = { true }, launch = { false })
                },
                sessionLogStore = store,
                onOpenBootPage = {},
                onRequestStoragePermission = {},
                onRestartServer = {},
            )
            val port = server.start()
            val token = server.authToken
            LogRedactor.registerSecret(token)

            // 1. Missing or wrong X-KuCode-Token must be rejected (401/403)
            val (missingTokCapCode, _) = sendRawHttpRequest(port, "GET", "/api/v1/android/capabilities")
            assertTrue(
                "Missing X-KuCode-Token must reject capabilities with 401 or 403, got $missingTokCapCode",
                missingTokCapCode == 401 || missingTokCapCode == 403,
            )
            val (wrongTokExpCode, _) = sendRawHttpRequest(
                port,
                "POST",
                "/api/v1/android/export",
                headers = mapOf("X-KuCode-Token" to "wrong-token-0000"),
                body = """{"path":"$canaryGuestPath"}""",
            )
            assertTrue(
                "Wrong X-KuCode-Token must reject export with 401 or 403, got $wrongTokExpCode",
                wrongTokExpCode == 401 || wrongTokExpCode == 403,
            )

            // 2. CSRF checks: Origin, Sec-Fetch-Site, and non-loopback Host must return 403 even with valid token
            val (originCode, _) = sendRawHttpRequest(
                port,
                "POST",
                "/api/v1/android/export",
                headers = mapOf(
                    "X-KuCode-Token" to token,
                    "Origin" to "https://evil.example",
                ),
                body = """{"path":"$canaryGuestPath"}""",
            )
            assertEquals("Origin header must trigger 403 CSRF rejection", 403, originCode)

            val (secFetchCode, _) = sendRawHttpRequest(
                port,
                "POST",
                "/api/v1/android/share",
                headers = mapOf(
                    "X-KuCode-Token" to token,
                    "Sec-Fetch-Site" to "cross-site",
                ),
                body = """{"path":"$canaryGuestPath"}""",
            )
            assertEquals("Sec-Fetch-Site header must trigger 403 CSRF rejection", 403, secFetchCode)

            val (badHostCode, _) = sendRawHttpRequest(
                port,
                "GET",
                "/api/v1/android/capabilities",
                headers = mapOf(
                    "X-KuCode-Token" to token,
                    "Host" to "attacker.example:$port",
                ),
            )
            assertEquals("Non-loopback Host header must trigger 403 DNS-rebinding rejection", 403, badHostCode)

            // 3. Valid GET /api/v1/android/capabilities
            val (capCode, capBody) = sendRawHttpRequest(
                port,
                "GET",
                "/api/v1/android/capabilities",
                headers = mapOf("X-KuCode-Token" to token),
            )
            assertEquals(200, capCode)
            val capJson = JSONObject(capBody)
            assertEquals(true, capJson.getBoolean("exportSupported"))
            assertEquals(true, capJson.getBoolean("shareSupported"))
            assertEquals("Download/KuCode", capJson.getString("exportRelativePath"))
            assertEquals(268_435_456L, capJson.getLong("maxExportBytes"))
            assertEquals(104_857_600L, capJson.getLong("maxShareBytes"))

            // 4. Valid POST /api/v1/android/export over HTTP
            val (expCode, expBody) = sendRawHttpRequest(
                port,
                "POST",
                "/api/v1/android/export",
                headers = mapOf("X-KuCode-Token" to token),
                body = """{"path":"$canaryGuestPath"}""",
            )
            assertEquals("Expected 200 for HTTP export: $expBody", 200, expCode)
            val expJson = JSONObject(expBody)
            assertEquals("exported", expJson.getString("state"))
            assertEquals(canaryFileName, expJson.getString("displayName"))
            assertArrayEquals(canaryBytes, exportedBuffers.single().second)

            // 5. Valid POST /api/v1/android/share (foreground 200) and background (409 + immediate cleanup)
            shareForeground = true
            val (shareOkCode, shareOkBody) = sendRawHttpRequest(
                port,
                "POST",
                "/api/v1/android/share",
                headers = mapOf("X-KuCode-Token" to token),
                body = """{"path":"$canaryGuestPath"}""",
            )
            assertEquals("Expected 200 for foreground HTTP share: $shareOkBody", 200, shareOkCode)
            assertEquals("shared", JSONObject(shareOkBody).getString("state"))

            shareForeground = false
            val (shareBgCode, shareBgBody) = sendRawHttpRequest(
                port,
                "POST",
                "/api/v1/android/share",
                headers = mapOf("X-KuCode-Token" to token),
                body = """{"path":"$canaryGuestPath"}""",
            )
            assertEquals("Expected 409 when share sheet is backgrounded: $shareBgBody", 409, shareBgCode)
            val bgStaged = stagedPaths.last()
            assertFalse("Staged file must be deleted on 409", bgStaged.exists())
            assertFalse("Staged UUID dir must be deleted on 409", bgStaged.parentFile!!.exists())

            // 6. Reject symlink ancestor, outside path, and invalid MIME over HTTP without leaking canary names
            val errorBodies = mutableListOf<String>()

            val (symCode, symBody) = sendRawHttpRequest(
                port,
                "POST",
                "/api/v1/android/export",
                headers = mapOf("X-KuCode-Token" to token),
                body = """{"path":"/workspace/$canarySymDirName/$canaryFileName"}""",
            )
            assertEquals(400, symCode)
            errorBodies.add(symBody)

            val (outCode, outBody) = sendRawHttpRequest(
                port,
                "POST",
                "/api/v1/android/export",
                headers = mapOf("X-KuCode-Token" to token),
                body = """{"path":"/root/$canaryOutsideName"}""",
            )
            assertEquals(400, outCode)
            errorBodies.add(outBody)

            val (mimeCode, mimeBody) = sendRawHttpRequest(
                port,
                "POST",
                "/api/v1/android/export",
                headers = mapOf("X-KuCode-Token" to token),
                body = JSONObject()
                    .put("path", canaryGuestPath)
                    .put("mimeType", "text/plain\r\nX-Inject: 1")
                    .toString(),
            )
            assertEquals(400, mimeCode)
            errorBodies.add(mimeBody)

            for (errBody in errorBodies) {
                assertFalse("HTTP error must not leak canaryFileName: $errBody", errBody.contains(canaryFileName))
                assertFalse("HTTP error must not leak canaryDirName: $errBody", errBody.contains(canaryDirName))
                assertFalse("HTTP error must not leak canarySymDirName: $errBody", errBody.contains(canarySymDirName))
                assertFalse("HTTP error must not leak canaryOutsideName: $errBody", errBody.contains(canaryOutsideName))
                assertFalse("HTTP error must not leak X-KuCode-Token: $errBody", errBody.contains(token))
            }

            // Simulate WebView /client telemetry containing a secret vscode-tkn or ?tkn= and X-KuCode-Token
            val (evCode, _) = sendRawHttpRequest(
                port,
                "POST",
                "/event",
                headers = mapOf("X-KuCode-Token" to token),
                body = JSONObject()
                    .put("level", "INFO")
                    .put("source", "webview.download")
                    .put(
                        "msg",
                        "download url=${LogRedactor.redactExternalBrowserUrl("http://127.0.0.1:18765/dl?tkn=$canaryVsCodeToken")} " +
                            "cookie=${LogRedactor.redact("vscode-tkn=$canaryVsCodeToken")} tok=$token",
                    )
                    .toString(),
            )
            assertEquals(200, evCode)

            // 7. Verify ALL rendered SessionLogStore bundles contain ZERO secret filenames, paths, or tokens
            for (fmt in listOf("ai", "raw", "json", "otlp")) {
                val bundle = if (fmt == "otlp") {
                    store.renderSessionBundle("latest", "otlp", granularity = OtlpJsonSerializer.GRANULARITY_FULL)
                } else {
                    store.renderSessionBundle("latest", fmt)
                }
                assertNotNull("Bundle format '$fmt' must render", bundle)
                val text = bundle!!
                assertFalse("Bundle '$fmt' leaked canaryFileName", text.contains(canaryFileName))
                assertFalse("Bundle '$fmt' leaked canaryDirName", text.contains(canaryDirName))
                assertFalse("Bundle '$fmt' leaked canarySymDirName", text.contains(canarySymDirName))
                assertFalse("Bundle '$fmt' leaked canaryOutsideName", text.contains(canaryOutsideName))
                assertFalse("Bundle '$fmt' leaked X-KuCode-Token", text.contains(token))
                assertFalse("Bundle '$fmt' leaked vscode-tkn canary", text.contains(canaryVsCodeToken))
            }

            val rawBundle = store.renderSessionBundle("latest", "raw")!!
            assertTrue("Audit log must still record endpoint path", rawBundle.contains("/api/v1/android/export"))
            assertTrue("Audit log must still record share path", rawBundle.contains("/api/v1/android/share"))
        } finally {
            server?.stop()
            deleteTreeNoFollow(dir)
        }
    }
}
