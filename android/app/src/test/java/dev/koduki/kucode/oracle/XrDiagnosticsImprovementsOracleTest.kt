package dev.koduki.kucode.oracle

import dev.koduki.kucode.DiagnosticsRunner
import dev.koduki.kucode.LocalDiagnosticsServer
import dev.koduki.kucode.LogRedactor
import dev.koduki.kucode.OtlpJsonSerializer
import dev.koduki.kucode.PosixRuntimeConfig
import dev.koduki.kucode.PosixRuntimeManager
import dev.koduki.kucode.RuntimeInstaller
import dev.koduki.kucode.RuntimeStatusStore
import dev.koduki.kucode.SessionLogStore
import dev.koduki.kucode.SessionTelemetryManager
import dev.koduki.kucode.VsCodeExtensionAsset
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStreamReader
import java.net.Socket
import java.nio.file.Files
import java.nio.file.LinkOption
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

/**
 * Clean-room spec-derived JVM oracle tests for `xr-diagnostics-improvements` (v0.10.4).
 *
 * Covers AC-1, AC-2, AC-4, AC-5, AC-6, AC-7, AC-8, AC-9, AC-10, and AC-11 strictly from
 * docs/specs/xr-diagnostics-improvements/spec.md and acceptance.json.
 */
class XrDiagnosticsImprovementsOracleTest {

    @After
    fun tearDown() {
        LogRedactor.clearDynamicSecrets()
    }

    private fun deleteTreeNoFollow(target: File) {
        if (!target.exists() && !Files.isSymbolicLink(target.toPath())) return
        if (Files.isDirectory(target.toPath(), LinkOption.NOFOLLOW_LINKS)) {
            target.listFiles()?.forEach { deleteTreeNoFollow(it) }
        }
        Files.deleteIfExists(target.toPath())
    }

    private fun sampleEnv() = SessionLogStore.SessionEnvMetadata(
        appVersion = "0.10.4-debug (code=15, targetSdk=35)",
        packageName = "dev.koduki.kucode.debug",
        deviceSummary = "XREAL Android XR Puck (axrpuck)",
        androidSummary = "14 (API 34)",
        webviewVersion = "com.google.android.webview 158.0.0.0",
        pageSize = "16384B (16KB)",
        xrSpatialSupported = true,
        hasAllFilesAccess = true,
        notificationsEnabled = true,
        batteryOptIgnored = true,
        buildSha = "0104cafe",
    )

    private fun sendRawHttp(port: Int, rawRequest: String): Pair<Int, String> {
        Socket("127.0.0.1", port).use { socket ->
            socket.soTimeout = 3_000
            val out = socket.getOutputStream()
            out.write(rawRequest.toByteArray(Charsets.US_ASCII))
            out.flush()
            socket.shutdownOutput()
            val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
            val statusLine = reader.readLine() ?: return -1 to ""
            val status = statusLine.split(' ').getOrNull(1)?.toIntOrNull() ?: -1
            val headers = mutableListOf<String>()
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
                headers.add(line)
            }
            val body = reader.readText()
            return status to (headers.joinToString("\n") + "\n\n" + body)
        }
    }

    private fun buildProcStatLine(pid: Int, comm: String, ppid: Int, rssPages: Long): String {
        // Linux /proc/<pid>/stat: field 1=pid, 2=(comm), 3=state, 4=ppid, ..., 24=rss
        val afterComm = Array(50) { "0" }
        afterComm[0] = "S" // field 3: state
        afterComm[1] = ppid.toString() // field 4: ppid
        afterComm[21] = rssPages.toString() // field 24: rss
        return "$pid ($comm) ${afterComm.joinToString(" ")}"
    }

    private fun writeProcStat(procDir: File, pid: Int, comm: String, ppid: Int, rssPages: Long) {
        val pidDir = File(procDir, pid.toString()).apply { mkdirs() }
        File(pidDir, "stat").writeText(buildProcStatLine(pid, comm, ppid, rssPages), Charsets.UTF_8)
    }

    @Test
    fun ac1_vsCodeFontLigaturesDisabledAndDiagnosticHookScriptContract() {
        // [AC-1] Managed VS Code settings disable fontLigatures without overwriting user values or JSONC
        val defaults = PosixRuntimeConfig.buildMinimalVsCodeSettingsObject()
        assertTrue(defaults.has("terminal.integrated.fontLigatures.enabled"))
        assertEquals(false, defaults.getBoolean("terminal.integrated.fontLigatures.enabled"))

        val mergedMissing = PosixRuntimeConfig.mergeDefaultVsCodeSettings("""{"editor.fontSize": 22}""")
        assertNotNull(mergedMissing)
        val mergedMissingJson = JSONObject(mergedMissing!!)
        assertEquals(22, mergedMissingJson.getInt("editor.fontSize"))
        assertEquals(false, mergedMissingJson.getBoolean("terminal.integrated.fontLigatures.enabled"))

        val mergedUserEnabled = PosixRuntimeConfig.mergeDefaultVsCodeSettings(
            """{"terminal.integrated.fontLigatures.enabled": true}""",
        )
        assertNotNull(mergedUserEnabled)
        assertEquals(true, JSONObject(mergedUserEnabled!!).getBoolean("terminal.integrated.fontLigatures.enabled"))

        assertNull(PosixRuntimeConfig.mergeDefaultVsCodeSettings("""{"terminal.integrated.fontLigatures.enabled": true,}"""))
        assertNull(PosixRuntimeConfig.mergeDefaultVsCodeSettings("// comment\n{}"))

        // [AC-1] Editor diagnostic hook script masks clipboard.readText, guards idempotently, and formats DOM Events
        val hook = PosixRuntimeConfig.buildEditorDiagnosticHookScript()
        assertTrue(hook.isNotBlank())
        assertTrue(hook.contains("window.__kucodeDiagHooked"))
        assertTrue(hook.contains("clipboard") && hook.contains("readText"))
        assertTrue(hook.contains("ResizeObserver loop"))
        assertTrue(hook.contains("unhandledrejection"))
        assertTrue(hook.contains("Event(type="))
        assertTrue(hook.contains("tagName"))

        // [AC-1] Formatted addon-ligatures Event rejection classifies benign; raw '[unhandledrejection] [object Event]' remains alert
        val formattedLigaturesReason = SessionLogStore.classifyBenignReason(
            "[unhandledrejection] Event(type=error, target=SCRIPT, src=http://127.0.0.1:18765/static/out/node_modules/@xterm/addon-ligatures/lib/addon-ligatures.js)",
        )
        assertNotNull(formattedLigaturesReason)
        assertTrue(formattedLigaturesReason!!.startsWith("benign: "))
        assertNull(SessionLogStore.classifyBenignReason("[unhandledrejection] [object Event]"))
    }

    @Test
    fun ac2_statusSnapshotBatteryNotificationsAndLocalDiagnosticsServerEndpoints() {
        // [AC-2] StatusSnapshot & RuntimeStatusStore expose batteryOptIgnored and notificationsEnabled with 1-arg compat
        val statusStore = RuntimeStatusStore(
            initialWorkspacePath = "/data/workspace",
            initialProotReady = true,
            appName = "KuCode",
            packageName = "dev.koduki.kucode.debug",
        )
        val defaultSnap = statusStore.snapshot(hasAllFilesAccess = true)
        assertFalse(defaultSnap.batteryOptIgnored)
        assertFalse(defaultSnap.notificationsEnabled)
        val defaultJson = JSONObject(defaultSnap.toJsonString())
        assertEquals(false, defaultJson.getBoolean("batteryOptIgnored"))
        assertEquals(false, defaultJson.getBoolean("notificationsEnabled"))

        val observed = CopyOnWriteArrayList<PosixRuntimeManager.StatusSnapshot>()
        statusStore.setListener { observed.add(it) }
        val updatedSnap = statusStore.update(
            hasAllFilesAccess = true,
            batteryOptIgnored = false,
            notificationsEnabled = true,
        ) {
            it.copy(
                state = PosixRuntimeManager.State.READY,
                port = 18765,
                editorToken = "tok123",
            )
        }
        assertFalse(updatedSnap.batteryOptIgnored)
        assertTrue(updatedSnap.notificationsEnabled)
        assertEquals(1, observed.size)
        assertFalse(observed[0].batteryOptIgnored)
        assertTrue(observed[0].notificationsEnabled)
        val updatedJson = JSONObject(updatedSnap.toJsonString())
        assertEquals(false, updatedJson.getBoolean("batteryOptIgnored"))
        assertEquals(true, updatedJson.getBoolean("notificationsEnabled"))

        val bothTrueSnap = statusStore.snapshot(
            hasAllFilesAccess = true,
            batteryOptIgnored = true,
            notificationsEnabled = true,
        )
        assertTrue(bothTrueSnap.batteryOptIgnored)
        assertTrue(bothTrueSnap.notificationsEnabled)

        // [AC-2] LocalDiagnosticsServer GET /host-status and POST /battery-settings enforce auth/origin/host/audit
        val batterySettingsCalls = AtomicInteger(0)
        val auditRecords = CopyOnWriteArrayList<String>()
        val server = LocalDiagnosticsServer(
            onRunDiagnostics = { "ok" },
            onGetLogs = { "ok" },
            onCopyToClipboard = { true },
            onAuditRequest = { method, path, status, _, detail ->
                auditRecords.add("$method|$path|$status|$detail")
            },
            onOpenBootPage = {},
            onRequestStoragePermission = {},
            onRestartServer = {},
            onGetHostStatus = {
                """{"state":"READY","batteryOptIgnored":false,"notificationsEnabled":true,"hasAllFilesAccess":true}"""
            },
            onOpenBatterySettings = {
                batterySettingsCalls.incrementAndGet()
            },
        )
        val port = server.start()
        try {
            // Unauthenticated rejected with 403
            assertEquals(403, sendRawHttp(port, "GET /host-status HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n\r\n").first)
            assertEquals(403, sendRawHttp(port, "POST /battery-settings HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n\r\n").first)

            // Browser Origin / Sec-Fetch-Site / non-loopback Host rejected even with valid token
            assertEquals(
                403,
                sendRawHttp(
                    port,
                    "GET /host-status HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nOrigin: https://evil.example\r\nX-KuCode-Token: ${server.authToken}\r\n\r\n",
                ).first,
            )
            assertEquals(
                403,
                sendRawHttp(
                    port,
                    "POST /battery-settings HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nOrigin: https://evil.example\r\nX-KuCode-Token: ${server.authToken}\r\n\r\n",
                ).first,
            )
            assertEquals(
                403,
                sendRawHttp(
                    port,
                    "POST /battery-settings HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nSec-Fetch-Site: cross-site\r\nX-KuCode-Token: ${server.authToken}\r\n\r\n",
                ).first,
            )
            assertEquals(
                403,
                sendRawHttp(
                    port,
                    "GET /host-status HTTP/1.1\r\nHost: attacker.example:$port\r\nX-KuCode-Token: ${server.authToken}\r\n\r\n",
                ).first,
            )
            assertEquals(0, batterySettingsCalls.get())

            // Authorized loopback GET /host-status returns JSON with expected fields
            val (statusCode, statusRaw) = sendRawHttp(
                port,
                "GET /host-status HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nX-KuCode-Token: ${server.authToken}\r\n\r\n",
            )
            assertEquals(200, statusCode)
            assertTrue(statusRaw.contains("application/json", ignoreCase = true))
            val statusBody = statusRaw.substringAfter("\n\n").trim()
            val statusJson = JSONObject(statusBody)
            assertEquals("READY", statusJson.getString("state"))
            assertEquals(false, statusJson.getBoolean("batteryOptIgnored"))
            assertEquals(true, statusJson.getBoolean("notificationsEnabled"))
            assertEquals(true, statusJson.getBoolean("hasAllFilesAccess"))

            // Authorized loopback POST /battery-settings invokes callback and returns 200 "ok"
            val (batCode, batRaw) = sendRawHttp(
                port,
                "POST /battery-settings HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nX-KuCode-Token: ${server.authToken}\r\n\r\n",
            )
            assertEquals(200, batCode)
            assertEquals("ok", batRaw.substringAfter("\n\n").trim())
            assertEquals(1, batterySettingsCalls.get())

            assertTrue(auditRecords.any { it.startsWith("GET|/host-status|200|") })
            assertTrue(auditRecords.any { it.startsWith("POST|/battery-settings|200|") })
        } finally {
            server.stop()
        }
    }

    @Test
    fun ac4_workspaceExtractionSanitizationHostValidationAndStatusStoreUrls() {
        // [AC-4] Default query constant
        assertEquals("folder=/workspace", PosixRuntimeConfig.DEFAULT_EDITOR_WORKSPACE_QUERY)

        // [AC-4] extractEditorWorkspaceQuery strips tkn, enforces loopback+port, prefers workspace over folder
        assertEquals(
            "folder=/workspace/proj",
            PosixRuntimeConfig.extractEditorWorkspaceQuery(
                "http://127.0.0.1:18765/?tkn=secret_abc&folder=/workspace/proj&other=1",
                18765,
            ),
        )
        assertEquals(
            "folder=/workspace/my%20proj",
            PosixRuntimeConfig.extractEditorWorkspaceQuery(
                "http://localhost:18765/?folder=/workspace/my%20proj&tkn=secret",
                18765,
            ),
        )
        assertEquals(
            "workspace=/workspace/app.code-workspace",
            PosixRuntimeConfig.extractEditorWorkspaceQuery(
                "http://127.0.0.1:18765/?folder=/workspace&workspace=/workspace/app.code-workspace&tkn=abc",
                18765,
            ),
        )
        assertNull(PosixRuntimeConfig.extractEditorWorkspaceQuery(null, 18765))
        assertNull(PosixRuntimeConfig.extractEditorWorkspaceQuery("http://127.0.0.1:3000/?folder=/workspace", 18765))
        assertNull(PosixRuntimeConfig.extractEditorWorkspaceQuery("https://127.0.0.1:18765/?folder=/workspace", 18765))
        assertNull(PosixRuntimeConfig.extractEditorWorkspaceQuery("http://evil.example:18765/?folder=/workspace", 18765))
        assertNull(PosixRuntimeConfig.extractEditorWorkspaceQuery("file:///workspace", 18765))
        assertNull(PosixRuntimeConfig.extractEditorWorkspaceQuery("http://127.0.0.1:18765/?folder=/workspace", 0))

        // [AC-4] sanitizeEditorWorkspaceQuery accepts valid folder/workspace forms and rejects traversal/control/untrusted
        assertEquals("folder=/workspace/a", PosixRuntimeConfig.sanitizeEditorWorkspaceQuery("?folder=/workspace/a"))
        assertEquals("folder=/workspace/my%20proj", PosixRuntimeConfig.sanitizeEditorWorkspaceQuery("folder=/workspace/my proj"))
        assertEquals(
            "workspace=/workspace/demo.code-workspace",
            PosixRuntimeConfig.sanitizeEditorWorkspaceQuery("workspace=/workspace/demo.code-workspace"),
        )
        assertEquals(
            "workspace=vscode-userdata:/User/Workspaces/ws1.code-workspace",
            PosixRuntimeConfig.sanitizeEditorWorkspaceQuery("workspace=vscode-userdata:/User/Workspaces/ws1.code-workspace"),
        )
        assertEquals(
            "workspace=vscode-remote://127.0.0.1:18765/workspace/app.code-workspace",
            PosixRuntimeConfig.sanitizeEditorWorkspaceQuery("workspace=vscode-remote://127.0.0.1:18765/workspace/app.code-workspace"),
        )

        val invalidQueries = listOf(
            null,
            "",
            "   ",
            "folder=/" + "a".repeat(1025),
            "folder=/workspace/\u0007bad",
            "folder=/workspace/\u007fbad",
            "folder=/workspace/bad%00null",
            "folder=/workspace\\evil",
            "folder=/workspace&tkn=secret",
            "folder=/workspace/../etc",
            "folder=/workspace/%2e%2e/etc",
            "folder=relative/path",
            "folder=/workspace//double",
            "workspace=javascript:alert(1)",
            "workspace=file:///etc/passwd",
            "workspace=http://evil.example/a.code-workspace",
            "workspace=https://evil.example/a.code-workspace",
            "workspace=data:text/plain,evil",
            "workspace=vscode-remote://evil.example:18765/workspace/a.code-workspace",
            "workspace=/workspace/not-a-workspace.txt",
        )
        for (bad in invalidQueries) {
            assertNull("Expected null for unsafe query: $bad", PosixRuntimeConfig.sanitizeEditorWorkspaceQuery(bad))
        }

        // [AC-4] resolveAndValidateEditorWorkspaceQuery maps host paths, blocks symlink escape, falls back cleanly
        val base = Files.createTempDirectory("kucode-ws-oracle").toFile()
        try {
            val outside = File(base, "outside").apply { mkdirs() }
            val workspaceDir = File(base, "workspace").apply { mkdirs() }
            val homeDir = File(base, "home").apply { mkdirs() }
            val runtimeRoot = File(base, "runtime").apply { mkdirs() }
            val sharedDir = File(base, "shared").apply { mkdirs() }
            val sdcardDir = File(base, "sdcard").apply { mkdirs() }
            val diagDir = File(base, "diagnostics").apply { mkdirs() }
            val paths = PosixRuntimeConfig.Paths(
                runtimeRoot = runtimeRoot,
                workspaceDir = workspaceDir,
                homeDir = homeDir,
                nativeLibDir = File(base, "native").apply { mkdirs() },
                androidSharedDir = sharedDir,
                androidSdcardDir = sdcardDir,
                diagnosticsDir = diagDir,
            )

            File(workspaceDir, "proj").mkdirs()
            File(workspaceDir, "app.code-workspace").writeText("{}")
            File(sharedDir, "sharedProj").mkdirs()
            File(sdcardDir, "sdProj").mkdirs()
            File(homeDir, "homeProj").mkdirs()
            File(paths.vscodeDataDir, "user/User/Workspaces").mkdirs()
            File(paths.vscodeDataDir, "user/User/Workspaces/demo.code-workspace").writeText("{}")
            Files.createSymbolicLink(File(workspaceDir, "escape-link").toPath(), outside.toPath())

            assertEquals("folder=/workspace/proj", PosixRuntimeConfig.resolveAndValidateEditorWorkspaceQuery("folder=/workspace/proj", paths))
            assertEquals(
                "folder=/workspace/android/shared/sharedProj",
                PosixRuntimeConfig.resolveAndValidateEditorWorkspaceQuery("folder=/workspace/android/shared/sharedProj", paths),
            )
            assertEquals(
                "folder=/android/shared/sharedProj",
                PosixRuntimeConfig.resolveAndValidateEditorWorkspaceQuery("folder=/android/shared/sharedProj", paths),
            )
            assertEquals(
                "folder=/workspace/android/sdcard/sdProj",
                PosixRuntimeConfig.resolveAndValidateEditorWorkspaceQuery("folder=/workspace/android/sdcard/sdProj", paths),
            )
            assertEquals(
                "folder=/android/sdcard/sdProj",
                PosixRuntimeConfig.resolveAndValidateEditorWorkspaceQuery("folder=/android/sdcard/sdProj", paths),
            )
            assertEquals("folder=/root/homeProj", PosixRuntimeConfig.resolveAndValidateEditorWorkspaceQuery("folder=/root/homeProj", paths))
            assertEquals(
                "workspace=/workspace/app.code-workspace",
                PosixRuntimeConfig.resolveAndValidateEditorWorkspaceQuery("workspace=/workspace/app.code-workspace", paths),
            )
            assertEquals(
                "workspace=vscode-userdata:/User/Workspaces/demo.code-workspace",
                PosixRuntimeConfig.resolveAndValidateEditorWorkspaceQuery(
                    "workspace=vscode-userdata:/User/Workspaces/demo.code-workspace",
                    paths,
                ),
            )

            // Missing path, symlink escape, or invalid query falls back to folder=/workspace
            assertEquals("folder=/workspace", PosixRuntimeConfig.resolveAndValidateEditorWorkspaceQuery("folder=/workspace/missing", paths))
            assertEquals("folder=/workspace", PosixRuntimeConfig.resolveAndValidateEditorWorkspaceQuery("folder=/workspace/escape-link", paths))
            assertEquals("folder=/workspace", PosixRuntimeConfig.resolveAndValidateEditorWorkspaceQuery("folder=/workspace/../outside", paths))
            assertEquals("folder=/workspace", PosixRuntimeConfig.resolveAndValidateEditorWorkspaceQuery(null, paths))
        } finally {
            deleteTreeNoFollow(base)
        }

        // [AC-4] RuntimeStatusStore maintains default folder=/workspace and reflects sanitized custom queries
        val statusStore = RuntimeStatusStore()
        statusStore.update(hasAllFilesAccess = true) {
            it.copy(
                state = PosixRuntimeManager.State.READY,
                port = 18765,
                editorToken = "tok_ws",
            )
        }
        assertEquals("http://127.0.0.1:18765/?folder=/workspace", statusStore.snapshot(true).serverUrl)
        assertEquals("http://127.0.0.1:18765/?folder=/workspace&tkn=tok_ws", statusStore.editorLaunchUrl())

        statusStore.setEditorWorkspaceQuery("folder=/workspace/my proj")
        assertEquals("http://127.0.0.1:18765/?folder=/workspace/my%20proj", statusStore.snapshot(true).serverUrl)
        assertEquals("http://127.0.0.1:18765/?folder=/workspace/my%20proj&tkn=tok_ws", statusStore.editorLaunchUrl())

        statusStore.setEditorWorkspaceQuery("folder=/workspace/../escape&tkn=leak")
        assertEquals("http://127.0.0.1:18765/?folder=/workspace", statusStore.snapshot(true).serverUrl)
        assertEquals("http://127.0.0.1:18765/?folder=/workspace&tkn=tok_ws", statusStore.editorLaunchUrl())
    }

    @Test
    fun ac5_diagnosticsRunnerBatchedProbesAndPreservedHelpers() {
        // [AC-5] Existing helper signatures remain intact
        val nativeCmd = DiagnosticsRunner.nativeProbeCommand("pty", "console.log(1)")
        assertTrue(nativeCmd.contains("pty"))
        val httpsCmd = DiagnosticsRunner.httpsSystemCaProbeCommand("https://example.com/", nodeBin = "node")
        assertTrue(httpsCmd.contains("https://example.com/"))
        val netChecks = DiagnosticsRunner.networkChecks()
        assertTrue(netChecks.isNotEmpty())
        val exchangeId = UUID.randomUUID()
        val exchangeCmd = DiagnosticsRunner.fileExchangeCommand(".", exchangeId)
        assertTrue(exchangeCmd.contains(exchangeId.toString()))

        val target = DiagnosticsRunner.BindMountTarget(File("/tmp/ws"), "/workspace")
        assertEquals("/workspace", target.guestDir)

        // [AC-5] Batched bind-mount command executes all entries without short-circuiting and parses exit codes
        val tmpDir = Files.createTempDirectory("kucode-bm-oracle").toFile()
        try {
            val id0 = UUID.randomUUID()
            val id1 = UUID.randomUUID()
            val id2 = UUID.randomUUID()
            val dir0 = File(tmpDir, "d0").apply { mkdirs() }
            val dir1 = File(tmpDir, "d1").apply { mkdirs() }
            val dir2 = File(tmpDir, "d2").apply { mkdirs() }
            File(dir0, ".kucode-files-$id0").writeText("android-$id0")
            File(dir1, ".kucode-files-$id1").writeText("wrong-content")
            File(dir2, ".kucode-files-$id2").writeText("android-$id2")

            val bmDelim = "__BM_ORACLE__"
            val bmCmd = DiagnosticsRunner.batchedBindMountCommand(
                listOf(
                    dir0.absolutePath to id0,
                    dir1.absolutePath to id1,
                    dir2.absolutePath to id2,
                ),
                bmDelim,
            )
            val bmProc = ProcessBuilder("sh", "-c", bmCmd).redirectErrorStream(true).start()
            val bmOut = bmProc.inputStream.bufferedReader(Charsets.UTF_8).readText()
            bmProc.waitFor()
            val bmParsed = DiagnosticsRunner.parseBatchedBindMountOutput(bmOut, 3, bmDelim)
            assertEquals(0, bmParsed[0])
            assertNotEquals(0, bmParsed[1])
            assertEquals(0, bmParsed[2])
            assertEquals("guest-$id0", File(dir0, ".kucode-files-$id0").readText())
            assertEquals("wrong-content", File(dir1, ".kucode-files-$id1").readText())
            assertEquals("guest-$id2", File(dir2, ".kucode-files-$id2").readText())

            // [AC-5] Batched shell checks run in isolated subshells so non-zero exit in middle check doesn't abort batch
            val checks = listOf(
                "Check CA" to "echo ca-ok",
                "Check DNS" to "echo dns-fail >&2; exit 42",
                "Check CLI" to "echo cli-ok",
            )
            val shDelim = "__SH_ORACLE__"
            val shCmd = DiagnosticsRunner.batchedShellChecksCommand(checks, shDelim)
            val shProc = ProcessBuilder("sh", "-c", shCmd).redirectErrorStream(true).start()
            val shOut = shProc.inputStream.bufferedReader(Charsets.UTF_8).readText()
            shProc.waitFor()
            val items = DiagnosticsRunner.parseBatchedShellChecksOutput(shOut, checks, shDelim)
            assertEquals(3, items.size)
            assertEquals("Check CA", items[0].name)
            assertTrue(items[0].ok)
            assertTrue(items[0].detail.contains("ca-ok"))
            assertEquals("Check DNS", items[1].name)
            assertFalse(items[1].ok)
            assertTrue(items[1].detail.contains("dns-fail"))
            assertEquals("Check CLI", items[2].name)
            assertTrue(items[2].ok)
            assertTrue(items[2].detail.contains("cli-ok"))
        } finally {
            deleteTreeNoFollow(tmpDir)
        }
    }

    @Test
    fun ac6_guestProcessStatsProcScannerMetricSnapshotAndOtlpExport() {
        // [AC-6] Pure-JVM /proc scanner handles 4KB/16KB pages, spaces/parens in comm, hostPid exclusion, and missing /proc
        val tmpDir = Files.createTempDirectory("kucode-proc-oracle").toFile()
        try {
            val procDir = File(tmpDir, "proc").apply { mkdirs() }
            writeProcStat(procDir, pid = 100, comm = "proot", ppid = 1, rssPages = 128L)
            writeProcStat(procDir, pid = 200, comm = "node (worker 1)", ppid = 100, rssPages = 512L)
            writeProcStat(procDir, pid = 201, comm = "openvscode server", ppid = 200, rssPages = 384L)
            writeProcStat(procDir, pid = 202, comm = "host-self", ppid = 100, rssPages = 4096L)
            writeProcStat(procDir, pid = 300, comm = "unrelated", ppid = 1, rssPages = 9999L)

            val stats4k = SessionTelemetryManager.readGuestProcessStats(
                rootGuestPid = 100L,
                procDir = procDir,
                hostPid = 202,
                pageSizeBytes = 4096L,
            )
            // Included pages: 128 + 512 + 384 = 1024 pages * 4096 = 4 MiB, count = 3
            assertEquals(SessionTelemetryManager.GuestProcessStats(totalRssMb = 4L, processCount = 3), stats4k)

            val stats16k = SessionTelemetryManager.readGuestProcessStats(
                rootGuestPid = 100L,
                procDir = procDir,
                hostPid = 202,
                pageSizeBytes = 16384L,
            )
            // Included pages: 1024 * 16384 = 16 MiB, count = 3
            assertEquals(SessionTelemetryManager.GuestProcessStats(totalRssMb = 16L, processCount = 3), stats16k)

            assertEquals(
                SessionTelemetryManager.GuestProcessStats(-1L, -1),
                SessionTelemetryManager.readGuestProcessStats(rootGuestPid = null, procDir = procDir),
            )
            assertEquals(
                SessionTelemetryManager.GuestProcessStats(-1L, -1),
                SessionTelemetryManager.readGuestProcessStats(rootGuestPid = 0L, procDir = procDir),
            )
            assertEquals(
                SessionTelemetryManager.GuestProcessStats(-1L, -1),
                SessionTelemetryManager.readGuestProcessStats(
                    rootGuestPid = 100L,
                    procDir = File(tmpDir, "missing-proc"),
                ),
            )

            // [AC-6] MetricSnapshot JSON roundtrip + Section 2 table rendering + OTLP metric omission when < 0
            val diagDir = File(tmpDir, "diag")
            var nowMs = 1_760_500_000_000L
            val store = SessionLogStore(diagnosticsRootDir = diagDir, clockMs = { nowMs })
            val session = store.startSession(pid = 7100, env = sampleEnv())

            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs,
                    trigger = "guest_present",
                    pssMb = 190L,
                    guestRssMb = 277L,
                    guestProcessCount = 13,
                    runtimeState = "READY",
                    serverAlive = true,
                ),
            )
            nowMs += 1_000L
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs,
                    trigger = "guest_absent",
                    pssMb = 180L,
                    runtimeState = "READY",
                    serverAlive = true,
                ),
            )
            store.endSession("done")

            val jsonBundle = JSONObject(store.renderSessionBundle(session.sessionId, "json")!!)
            val mArr = jsonBundle.getJSONArray("metrics")
            assertEquals(2, mArr.length())
            assertEquals(277L, mArr.getJSONObject(0).getLong("guestRssMb"))
            assertEquals(13, mArr.getJSONObject(0).getInt("guestProcessCount"))
            assertEquals(-1L, mArr.getJSONObject(1).getLong("guestRssMb"))
            assertEquals(-1, mArr.getJSONObject(1).getInt("guestProcessCount"))

            // Legacy JSON without guestRssMb / guestProcessCount deserializes to (-1, -1)
            val legacySnapshot = SessionLogStore.MetricSnapshot.fromJsonObject(
                JSONObject().put("tsMs", 1000L).put("trigger", "legacy"),
            )
            assertEquals(-1L, legacySnapshot.guestRssMb)
            assertEquals(-1, legacySnapshot.guestProcessCount)

            val aiReport = store.renderSessionBundle(session.sessionId, "ai")!!
            val presentRow = aiReport.lines().first { it.startsWith("| +") && it.contains("guest_present") }
            assertTrue(presentRow.contains("277"))
            assertTrue(presentRow.contains("13"))
            val absentRow = aiReport.lines().first { it.startsWith("| +") && it.contains("guest_absent") }
            assertTrue(absentRow.contains("| -"))
            assertFalse(absentRow.contains("-1"))

            // OTLP emits kucode.guest.rss_mb and kucode.guest.process_count only for snapshots >= 0
            val otlp = OtlpJsonSerializer.serializeSession(store, session.sessionId)!!
            val metricsArr = otlp.metricsJson!!
                .getJSONArray("resourceMetrics").getJSONObject(0)
                .getJSONArray("scopeMetrics").getJSONObject(0)
                .getJSONArray("metrics")
            val byName = (0 until metricsArr.length()).map { metricsArr.getJSONObject(it) }
                .associateBy { it.getString("name") }
            val rssMetric = byName.getValue("kucode.guest.rss_mb")
            assertEquals("MiBy", rssMetric.getString("unit"))
            val rssPoints = rssMetric.getJSONObject("gauge").getJSONArray("dataPoints")
            assertEquals(1, rssPoints.length())
            assertEquals("277", rssPoints.getJSONObject(0).getString("asInt"))

            val cntMetric = byName.getValue("kucode.guest.process_count")
            assertEquals("1", cntMetric.getString("unit"))
            val cntPoints = cntMetric.getJSONObject("gauge").getJSONArray("dataPoints")
            assertEquals(1, cntPoints.length())
            assertEquals("13", cntPoints.getJSONObject(0).getString("asInt"))

            // Session where all snapshots have -1 guest stats omits both guest metrics entirely
            nowMs += 2_000L
            val sNoGuest = store.startSession(pid = 7101, env = sampleEnv())
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs,
                    trigger = "periodic_sample",
                    pssMb = 150L,
                ),
            )
            store.endSession("done")
            val otlpNoGuest = OtlpJsonSerializer.serializeSession(store, sNoGuest.sessionId)!!
            val noGuestMetrics = otlpNoGuest.metricsJson!!
                .getJSONArray("resourceMetrics").getJSONObject(0)
                .getJSONArray("scopeMetrics").getJSONObject(0)
                .getJSONArray("metrics")
            val noGuestNames = (0 until noGuestMetrics.length()).map { noGuestMetrics.getJSONObject(it).getString("name") }
            assertFalse(noGuestNames.contains("kucode.guest.rss_mb"))
            assertFalse(noGuestNames.contains("kucode.guest.process_count"))
        } finally {
            deleteTreeNoFollow(tmpDir)
        }
    }

    @Test
    fun ac7_activityFingerprintDirtyCheckAndThermalAwareRefreshThrottling() {
        // [AC-7] Thermal-aware sampling interval (3 normally, 9 under MODERATE+)
        for (normalThermal in listOf("NONE", "LIGHT", "UNKNOWN")) {
            assertFalse(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(1, normalThermal))
            assertFalse(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(2, normalThermal))
            assertTrue(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(3, normalThermal))
            assertTrue(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(6, normalThermal))
            assertTrue(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(9, normalThermal))
        }
        for (hotThermal in listOf("MODERATE", "SEVERE", "CRITICAL", "EMERGENCY", "SHUTDOWN")) {
            assertFalse(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(3, hotThermal))
            assertFalse(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(6, hotThermal))
            assertTrue(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(9, hotThermal))
            assertTrue(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(18, hotThermal))
        }

        // [AC-7] shouldRefreshAiReport helper
        assertFalse(SessionTelemetryManager.shouldRefreshAiReport(null, null))
        assertFalse(SessionTelemetryManager.shouldRefreshAiReport(null, "fp-1"))
        assertFalse(SessionTelemetryManager.shouldRefreshAiReport("fp-1", "fp-1"))
        assertTrue(SessionTelemetryManager.shouldRefreshAiReport("fp-1", null))
        assertTrue(SessionTelemetryManager.shouldRefreshAiReport("fp-2", "fp-1"))

        // [AC-7] SessionLogStore.currentActivityFingerprint ignores stable periodic_* metrics and tracks meaningful changes
        val dir = Files.createTempDirectory("kucode-fp-oracle").toFile()
        var nowMs = 1_760_600_000_000L
        try {
            val store = SessionLogStore(diagnosticsRootDir = File(dir, "diag"), clockMs = { nowMs })
            store.startSession(pid = 7200, env = sampleEnv())
            store.updateSessionState(runtimeState = "READY")
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs,
                    trigger = "server_ready",
                    lowMemory = false,
                    thermalStatus = "NONE",
                    runtimeState = "READY",
                    serverAlive = true,
                ),
            )
            val fpBase = store.currentActivityFingerprint()

            // Routine stable periodic metrics must NOT change fingerprint
            nowMs += 1_000L
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs,
                    trigger = "periodic_sample",
                    lowMemory = false,
                    thermalStatus = "LIGHT",
                    runtimeState = "READY",
                    serverAlive = true,
                ),
            )
            assertEquals(fpBase, store.currentActivityFingerprint())

            nowMs += 1_000L
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs,
                    trigger = "periodic_poll",
                    lowMemory = false,
                    thermalStatus = "NONE",
                    runtimeState = "READY",
                    serverAlive = true,
                ),
            )
            assertEquals(fpBase, store.currentActivityFingerprint())

            // Event changes fingerprint
            store.recordEvent(SessionLogStore.EventLevel.INFO, "test.fp", "state changed")
            val fpAfterEvent = store.currentActivityFingerprint()
            assertNotEquals(fpBase, fpAfterEvent)

            // Span start/end changes fingerprint
            val sp = store.startSpan(name = "fp.span", startMs = nowMs)!!
            val fpAfterSpanStart = store.currentActivityFingerprint()
            assertNotEquals(fpAfterEvent, fpAfterSpanStart)
            store.endSpan(sp.spanId, endMs = nowMs + 10L, status = SessionLogStore.SpanStatus.OK)
            val fpAfterSpanEnd = store.currentActivityFingerprint()
            assertNotEquals(fpAfterSpanStart, fpAfterSpanEnd)

            // Non-periodic metric changes fingerprint
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs + 20L,
                    trigger = "manual_diag",
                    lowMemory = false,
                    thermalStatus = "NONE",
                    runtimeState = "READY",
                    serverAlive = true,
                ),
            )
            val fpAfterManualMetric = store.currentActivityFingerprint()
            assertNotEquals(fpAfterSpanEnd, fpAfterManualMetric)

            // Periodic lowMemory == true changes fingerprint
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs + 30L,
                    trigger = "periodic_sample",
                    lowMemory = true,
                    thermalStatus = "NONE",
                    runtimeState = "READY",
                    serverAlive = true,
                ),
            )
            val fpAfterLowMem = store.currentActivityFingerprint()
            assertNotEquals(fpAfterManualMetric, fpAfterLowMem)

            // Periodic serverAlive transition changes fingerprint
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs + 40L,
                    trigger = "periodic_sample",
                    lowMemory = false,
                    thermalStatus = "NONE",
                    runtimeState = "READY",
                    serverAlive = false,
                ),
            )
            val fpAfterServerDown = store.currentActivityFingerprint()
            assertNotEquals(fpAfterLowMem, fpAfterServerDown)

            // Periodic thermalStatus >= MODERATE changes fingerprint
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs + 50L,
                    trigger = "periodic_sample",
                    lowMemory = false,
                    thermalStatus = "MODERATE",
                    runtimeState = "READY",
                    serverAlive = false,
                ),
            )
            val fpAfterThermal = store.currentActivityFingerprint()
            assertNotEquals(fpAfterServerDown, fpAfterThermal)

            // RuntimeState transition changes fingerprint
            store.updateSessionState(runtimeState = "ERROR")
            assertNotEquals(fpAfterThermal, store.currentActivityFingerprint())

            store.endSession("done")
        } finally {
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun ac8_logcatImeTrackerInfoSpamSuppressedWhilePreservingCrImeAndWarnings() {
        // [AC-8] Drop routine I/ImeTracker onRequestShow & onRequestHide
        assertNull(
            SessionTelemetryManager.filterAndClassifyLogcatLine(
                "11-24 00:33:21.100 I/ImeTracker( 4812): dev.koduki.kucode:1234abcd: onRequestShow at ORIGIN_CLIENT reason SHOW_SOFT_INPUT",
            ),
        )
        assertNull(
            SessionTelemetryManager.filterAndClassifyLogcatLine(
                "11-24 00:33:21.200 I/ImeTracker( 4812): dev.koduki.kucode:1234abcd: onRequestHide at ORIGIN_CLIENT reason HIDE_SOFT_INPUT",
            ),
        )

        // [AC-8] Keep I/cr_Ime and all W/E/F ImeTracker lines
        val crIme = SessionTelemetryManager.filterAndClassifyLogcatLine(
            "11-24 00:33:22.250 I/cr_Ime( 4812): ImeAdapter focused node updated",
        )
        assertNotNull(crIme)
        assertEquals(SessionLogStore.EventLevel.INFO, crIme!!.first)

        val warnIme = SessionTelemetryManager.filterAndClassifyLogcatLine(
            "11-24 00:33:23.000 W/ImeTracker( 4812): onRequestShow timed out waiting for animation",
        )
        assertNotNull(warnIme)
        assertEquals(SessionLogStore.EventLevel.WARN, warnIme!!.first)

        val errIme = SessionTelemetryManager.filterAndClassifyLogcatLine(
            "11-24 00:33:24.000 E/ImeTracker( 4812): onRequestHide failed unexpectedly",
        )
        assertNotNull(errIme)
        assertEquals(SessionLogStore.EventLevel.ERROR, errIme!!.first)

        val fatalIme = SessionTelemetryManager.filterAndClassifyLogcatLine(
            "11-24 00:33:25.000 F/ImeTracker( 4812): fatal ime tracker abort",
        )
        assertNotNull(fatalIme)
        assertEquals(SessionLogStore.EventLevel.FATAL, fatalIme!!.first)
    }

    @Test
    fun ac9_fiveNewRealDeviceBenignClassifiersAndLockedGenuineAlerts() {
        // [AC-9] 5 new benign real-device patterns
        val newBenign = listOf(
            "W/ActivityThread(1234): Not starting debugger since process cannot load the jdwp agent.",
            "W/AudioCapabilities(1234): Unsupported mime audio/x-ms-wma",
            "W/VideoCapabilities(1234): Unsupported mime video/divx",
            "W/System(1234): ClassLoader referenced unknown path: /system/framework/tcmclient.jar",
            "W/ziparchive(1234): Unable to open '/system/framework/QXPerformance.dm': No such file or directory",
            "W/ziparchive(1234): Unable to open '/system/framework/tcmiface.dm': No such file or directory",
            "W/cr_media(1234): BLUETOOTH_CONNECT permission is missing.",
            "W/cr_media(1234): Requires BLUETOOTH permission",
            "E/InputEventReceiver(1234): Attempted to finish an input event but the input event receiver has already been disposed.",
            "W/VRI[PopupWindow:abcdef](1234): Dropping event due to root view being removed",
        )
        for (msg in newBenign) {
            val reason = SessionLogStore.classifyBenignReason(msg)
            assertNotNull("Expected benign classification for: $msg", reason)
            assertTrue("Expected 'benign: ' prefix, got '$reason' for: $msg", reason!!.startsWith("benign: "))
        }

        // [AC-9] Locked genuine alerts must remain strictly null
        val lockedAlerts = listOf(
            "[unhandledrejection] [object Event]",
            "Error: Unable to read file 'vscode-remote://127.0.0.1:18765/workspace/.vscode/settings.json' (Canceled: Canceled)",
            "An unknown error occurred. Please consult the log for more details.",
            "Applying inline style violates the following Content Security Policy directive 'style-src vscode-webview://abc 'nonce-123''.",
        )
        for (msg in lockedAlerts) {
            assertNull("Expected null (genuine alert) for: $msg", SessionLogStore.classifyBenignReason(msg))
        }

        // [AC-9] Verify downgrading in SessionLogStore events & alerts log
        val dir = Files.createTempDirectory("kucode-benign-ac9").toFile()
        try {
            val diagDir = File(dir, "diag")
            val store = SessionLogStore(diagnosticsRootDir = diagDir)
            val s = store.startSession(pid = 7300, env = sampleEnv())
            for (msg in newBenign) {
                store.recordEvent(SessionLogStore.EventLevel.WARN, "logcat", msg)
            }
            for (msg in lockedAlerts) {
                store.recordEvent(SessionLogStore.EventLevel.ERROR, "webview.console.editor", msg)
            }
            store.endSession("done")

            val summary = store.resolveSessionSummary(s.sessionId)!!
            assertEquals(lockedAlerts.size, summary.errorCount)
            assertEquals(0, summary.warnCount)
            assertEquals(newBenign.size, summary.benignNoiseCount)

            val alertLines = File(diagDir, "sessions/${s.sessionId}/events.alerts.jsonl").readLines().filter { it.isNotBlank() }
            assertEquals(lockedAlerts.size, alertLines.size)
        } finally {
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun ac10_selectRepresentativeMetricsAndSection6SpansSummary() {
        // [AC-10] selectRepresentativeMetrics retains anomalies, transitions, head, middle, and tail chronologically
        val baseTs = 1_760_700_000_000L
        val all = (0 until 40).map { idx ->
            when (idx) {
                0 -> SessionLogStore.MetricSnapshot(timestampMs = baseTs + idx * 1000L, offsetMs = idx * 1000L, trigger = "startup", serverAlive = true)
                7 -> SessionLogStore.MetricSnapshot(timestampMs = baseTs + idx * 1000L, offsetMs = idx * 1000L, trigger = "trim_memory", serverAlive = true)
                15 -> SessionLogStore.MetricSnapshot(timestampMs = baseTs + idx * 1000L, offsetMs = idx * 1000L, trigger = "periodic_sample", lowMemory = true, serverAlive = true)
                22 -> SessionLogStore.MetricSnapshot(timestampMs = baseTs + idx * 1000L, offsetMs = idx * 1000L, trigger = "periodic_sample", thermalStatus = "MODERATE", serverAlive = true)
                28 -> SessionLogStore.MetricSnapshot(timestampMs = baseTs + idx * 1000L, offsetMs = idx * 1000L, trigger = "periodic_sample", thermalStatus = "MODERATE", serverAlive = false)
                39 -> SessionLogStore.MetricSnapshot(timestampMs = baseTs + idx * 1000L, offsetMs = idx * 1000L, trigger = "shutdown", thermalStatus = "MODERATE", serverAlive = false)
                else -> SessionLogStore.MetricSnapshot(timestampMs = baseTs + idx * 1000L, offsetMs = idx * 1000L, trigger = "periodic_sample", thermalStatus = if (idx > 22) "MODERATE" else "NONE", serverAlive = idx < 28)
            }
        }
        val selected = SessionLogStore.selectRepresentativeMetrics(all, maxRows = 10)
        assertTrue("Selected size must be <= 10, was ${selected.size}", selected.size in 6..10)
        val selectedOffsets = selected.map { it.offsetMs }
        assertEquals("Selected metrics must be strictly chronological", selectedOffsets.sorted().distinct(), selectedOffsets)
        for (requiredOffset in listOf(0L, 7_000L, 15_000L, 22_000L, 28_000L, 39_000L)) {
            assertTrue("Missing key anomaly/boundary row at offset ${requiredOffset}ms", selectedOffsets.contains(requiredOffset))
        }

        // [AC-10] Section 6 Spans Summary rendered after Section 5 with counts, durations, and redacted error statusMessages
        val dir = Files.createTempDirectory("kucode-spans-sec6").toFile()
        var nowMs = 1_760_800_000_000L
        try {
            val diagDir = File(dir, "diag")
            val vscodeData = File(dir, "vscode-data")
            val runLogs = File(vscodeData, "user/logs/20261205T010000").apply { mkdirs() }
            File(runLogs, "remoteagent.log").writeText("[remoteagent] listening on 18765\n")

            val store = SessionLogStore(diagnosticsRootDir = diagDir, clockMs = { nowMs })
            val session = store.startSession(pid = 7400, env = sampleEnv())
            store.recordSpan(
                name = "runtime.bootstrap",
                kind = SessionLogStore.SpanKind.INTERNAL,
                startMs = nowMs + 10L,
                endMs = nowMs + 130L,
                status = SessionLogStore.SpanStatus.OK,
            )
            store.recordSpan(
                name = "proot.command",
                kind = SessionLogStore.SpanKind.CLIENT,
                startMs = nowMs + 200L,
                endMs = nowMs + 250L,
                status = SessionLogStore.SpanStatus.OK,
            )
            val syntheticTok = "ghp_" + "1234567890abcdefghijklmnop"
            store.recordSpan(
                name = "proot.command",
                kind = SessionLogStore.SpanKind.CLIENT,
                startMs = nowMs + 300L,
                endMs = nowMs + 500L,
                status = SessionLogStore.SpanStatus.ERROR,
                statusMessage = "exit 1 token=$syntheticTok",
            )
            store.startSpan(name = "acp.turn", startMs = nowMs + 600L)
            store.harvestOpenVsCodeSubLogs(vscodeData)
            val liveReport = store.renderSessionBundle("current", "ai")!!
            assertTrue(liveReport.contains("## 6. スパン要約 (Spans Summary)"))
            assertTrue(liveReport.substring(liveReport.indexOf("## 6. スパン要約 (Spans Summary)")).contains("acp.turn"))
            nowMs += 1_000L
            store.endSession("done")

            val aiReport = store.renderSessionBundle(session.sessionId, "ai")!!
            val idx1 = aiReport.indexOf("## 1.")
            val idx2 = aiReport.indexOf("## 2.")
            val idx4 = aiReport.indexOf("## 4.")
            val idx5 = aiReport.indexOf("## 5.")
            val idx6 = aiReport.indexOf("## 6. スパン要約 (Spans Summary)")
            assertTrue("Expected Sections 1,2,4,5,6 in order: $idx1 $idx2 $idx4 $idx5 $idx6", idx1 >= 0 && idx2 > idx1 && idx4 > idx2 && idx5 > idx4 && idx6 > idx5)

            val sec6 = aiReport.substring(idx6)
            assertTrue(sec6.contains("runtime.bootstrap"))
            assertTrue(sec6.contains("proot.command"))
            assertTrue(sec6.contains("200"))
            assertFalse("Secret in span statusMessage must be redacted", sec6.contains("ghp_1234567890"))
        } finally {
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun ac11_runtimeInstallerDualExtensionSyncLoggingAndCustomOverrideCompatibility() {
        // [AC-11] Default RuntimeInstaller installs & logs BOTH kucode-android and kucode-tools
        val base = Files.createTempDirectory("kucode-installer-ac11").toFile()
        try {
            val pathsDefault = PosixRuntimeConfig.Paths(
                runtimeRoot = File(base, "def/runtime"),
                workspaceDir = File(base, "def/workspace"),
                homeDir = File(base, "def/home"),
                nativeLibDir = File(base, "def/native"),
                androidSharedDir = File(base, "def/shared"),
            )
            pathsDefault.openvscodeDir.mkdirs()
            File(pathsDefault.openvscodeDir, "node").writeText("#!/bin/sh\n")

            val logsDefault = CopyOnWriteArrayList<String>()
            val openAssetDefault: (String) -> ByteArrayInputStream = { assetName ->
                when (assetName) {
                    "kucode-cli.cjs" -> ByteArrayInputStream("#!/usr/bin/env node\n".toByteArray())
                    "kucode-android/package.json" -> ByteArrayInputStream("""{"name":"kucode-android","version":"0.10.4"}""".toByteArray())
                    "kucode-android/extension.js" -> ByteArrayInputStream("'use strict';\n".toByteArray())
                    in VsCodeExtensionAsset.ASSET_FILES.map { "kucode-tools/$it" } ->
                        ByteArrayInputStream("/* $assetName */\n".toByteArray())
                    else -> throw AssertionError("Unexpected asset request: $assetName")
                }
            }
            val installerDefault = RuntimeInstaller(
                openAsset = openAssetDefault,
                querySystemDnsServers = { listOf("1.1.1.1") },
                loadHostCaCertificates = { emptyList() },
                onLog = { logsDefault.add(it) },
            )
            installerDefault.prepareRuntimeDirectories(pathsDefault, availableProcessors = 4)

            assertTrue(File(pathsDefault.openvscodeDir, "extensions/kucode-android/package.json").isFile)
            assertTrue(File(pathsDefault.openvscodeDir, "extensions/kucode-tools/package.json").isFile)
            assertTrue(
                "Expected sync log for kucode-android, saw: $logsDefault",
                logsDefault.any { it.contains("[runtime] Synced built-in extension:") && it.contains("kucode-android") },
            )
            assertTrue(
                "Expected sync log for kucode-tools, saw: $logsDefault",
                logsDefault.any { it.contains("[runtime] Synced built-in extension:") && it.contains("kucode-tools") },
            )

            // [AC-11] Custom installExtension override works without invoking openAsset
            val pathsOverride = PosixRuntimeConfig.Paths(
                runtimeRoot = File(base, "ovr/runtime"),
                workspaceDir = File(base, "ovr/workspace"),
                homeDir = File(base, "ovr/home"),
                nativeLibDir = File(base, "ovr/native"),
                androidSharedDir = File(base, "ovr/shared"),
            )
            pathsOverride.openvscodeDir.mkdirs()
            File(pathsOverride.openvscodeDir, "node").writeText("#!/bin/sh\n")

            val logsOverride = CopyOnWriteArrayList<String>()
            val installerOverride = RuntimeInstaller(
                openAsset = { name -> throw AssertionError("openAsset must not be called when overrides provided: $name") },
                querySystemDnsServers = { listOf("1.1.1.1") },
                loadHostCaCertificates = { emptyList() },
                installExtension = { dir -> File(dir, "extensions/custom-tools").apply { mkdirs() } },
                installHostCli = {},
                onLog = { logsOverride.add(it) },
            )
            installerOverride.prepareRuntimeDirectories(pathsOverride, availableProcessors = 4)
            assertTrue(File(pathsOverride.openvscodeDir, "extensions/custom-tools").isDirectory)
            assertTrue(logsOverride.any { it.contains("[runtime] Synced built-in extension:") && it.contains("custom-tools") })
        } finally {
            deleteTreeNoFollow(base)
        }
    }
}
