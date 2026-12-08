package dev.koduki.kucode.oracle

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import android.webkit.JavascriptInterface
import dev.koduki.kucode.BootHostBridge
import dev.koduki.kucode.LocalDiagnosticsServer
import dev.koduki.kucode.LogRedactor
import dev.koduki.kucode.PosixRuntimeConfig
import dev.koduki.kucode.PosixRuntimeManager
import dev.koduki.kucode.RuntimeInstaller
import dev.koduki.kucode.RuntimeStatusStore
import dev.koduki.kucode.SessionLogStore
import dev.koduki.kucode.SessionTelemetryManager
import dev.koduki.kucode.VsCodeExtensionAsset
import dev.koduki.kucode.deleteTreeNoFollow
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStreamReader
import java.lang.reflect.Proxy
import java.net.Socket
import java.nio.file.Files
import java.nio.file.LinkOption

/**
 * Clean-room spec-derived JVM oracle tests for `unified-observability` (v0.12.0).
 *
 * Covers AC-1 (RuntimeStatusStore, LocalDiagnosticsServer, SessionLogStore.listSessionsSnapshotJson,
 * BootHostBridge) and AC-3 (PosixRuntimeConfig & RuntimeInstaller kucode-logs cleanup) strictly from
 * docs/specs/unified-observability/spec.md and acceptance.json.
 */
class UnifiedObservabilityOracleTest {

    @After
    fun tearDown() {
        LogRedactor.clearDynamicSecrets()
    }

    private fun sampleEnv() = SessionLogStore.SessionEnvMetadata(
        appVersion = "0.12.0-debug (code=20, targetSdk=35)",
        packageName = "dev.koduki.kucode.debug",
        deviceSummary = "XREAL Android XR Puck (axrpuck)",
        androidSummary = "15 (API 35)",
        webviewVersion = "com.google.android.webview 158.0.0.0",
        pageSize = "16384B (16KB)",
        xrSpatialSupported = true,
        hasAllFilesAccess = true,
        notificationsEnabled = true,
        batteryOptIgnored = true,
        buildSha = "0120cafe",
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

    private fun createInMemorySharedPreferences(): SharedPreferences {
        val data = LinkedHashMap<String, Any?>()
        lateinit var editorProxy: SharedPreferences.Editor
        editorProxy = SharedPreferences.Editor::class.java.cast(
            Proxy.newProxyInstance(
                SharedPreferences.Editor::class.java.classLoader,
                arrayOf(SharedPreferences.Editor::class.java),
            ) { _, method, args ->
                when (method.name) {
                    "putString", "putStringSet", "putInt", "putLong", "putFloat", "putBoolean" -> {
                        val k = args?.getOrNull(0) as? String
                        if (k != null) {
                            val v = args.getOrNull(1)
                            if (v == null) data.remove(k) else data[k] = v
                        }
                        editorProxy
                    }
                    "remove" -> {
                        val k = args?.getOrNull(0) as? String
                        if (k != null) data.remove(k)
                        editorProxy
                    }
                    "clear" -> {
                        data.clear()
                        editorProxy
                    }
                    "commit" -> true
                    "apply" -> Unit
                    else -> null
                }
            },
        )
        return SharedPreferences::class.java.cast(
            Proxy.newProxyInstance(
                SharedPreferences::class.java.classLoader,
                arrayOf(SharedPreferences::class.java),
            ) { _, method, args ->
                when (method.name) {
                    "getAll" -> data.toMap()
                    "getString" -> (data[args?.getOrNull(0) as? String] as? String) ?: (args?.getOrNull(1) as? String)
                    "getStringSet" -> (data[args?.getOrNull(0) as? String] as? Set<*>) ?: args?.getOrNull(1)
                    "getInt" -> (data[args?.getOrNull(0) as? String] as? Int) ?: (args?.getOrNull(1) as? Int ?: 0)
                    "getLong" -> (data[args?.getOrNull(0) as? String] as? Long) ?: (args?.getOrNull(1) as? Long ?: 0L)
                    "getFloat" -> (data[args?.getOrNull(0) as? String] as? Float) ?: (args?.getOrNull(1) as? Float ?: 0f)
                    "getBoolean" -> (data[args?.getOrNull(0) as? String] as? Boolean) ?: (args?.getOrNull(1) as? Boolean ?: false)
                    "contains" -> data.containsKey(args?.getOrNull(0) as? String)
                    "edit" -> editorProxy
                    else -> Unit
                }
            },
        )
    }

    private fun createJvmStubContext(baseDir: File): Context {
        val files = File(baseDir, "files").apply { mkdirs() }
        val cache = File(baseDir, "cache").apply { mkdirs() }
        val prefs = createInMemorySharedPreferences()
        return object : ContextWrapper(null) {
            override fun getApplicationContext(): Context = this
            override fun getFilesDir(): File = files
            override fun getCacheDir(): File = cache
            override fun getPackageName(): String = "dev.koduki.kucode.debug"
            override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
        }
    }

    @Test
    fun ac1_runtimeStatusStoreOmitsLegacyLogMethodsAndPreservesCasState() {
        // [AC-1] RuntimeStatusStore omits appendLog / getLogsText / clearLogs while preserving CAS snapshots & URLs
        val methodNames = RuntimeStatusStore::class.java.declaredMethods.map { it.name }.toSet()
        assertFalse("RuntimeStatusStore must remove appendLog", methodNames.contains("appendLog"))
        assertFalse("RuntimeStatusStore must remove getLogsText", methodNames.contains("getLogsText"))
        assertFalse("RuntimeStatusStore must remove clearLogs", methodNames.contains("clearLogs"))

        val store = RuntimeStatusStore(
            initialWorkspacePath = "/data/workspace",
            initialProotReady = true,
            appName = "KuCode Dev",
            packageName = "dev.koduki.kucode.debug",
        )
        val initial = store.snapshot(hasAllFilesAccess = false)
        assertFalse(initial.batteryOptIgnored)
        store.setEditorWorkspaceQuery("folder=/workspace/proj")
        val ready = store.update(hasAllFilesAccess = true, batteryOptIgnored = true, notificationsEnabled = true) {
            it.copy(
                state = PosixRuntimeManager.State.READY,
                progress = 100,
                port = 18766,
                editorToken = "tok_ac1",
            )
        }
        assertEquals(PosixRuntimeManager.State.READY, ready.state)
        assertEquals("http://127.0.0.1:18766/?folder=/workspace/proj", ready.serverUrl)
        assertEquals("http://127.0.0.1:18766/?folder=/workspace/proj&tkn=tok_ac1", store.editorLaunchUrl())
    }

    @Test
    fun ac1_localDiagnosticsServerRetiresDiagnosticsAndLogsWith404WhilePreservingSecurityAndHostStatus() {
        // [AC-1] LocalDiagnosticsServer instantiates without onRunDiagnostics/onGetLogs, returns 404 on /diagnostics & /logs,
        // and enforces token, Origin, Sec-Fetch-Site, and Host checks using raw Socket
        val dir = Files.createTempDirectory("kucode-ac1-srv").toFile()
        var server: LocalDiagnosticsServer? = null
        try {
            val store = SessionLogStore(diagnosticsRootDir = File(dir, "diag"))
            store.startSession(pid = 8100, env = sampleEnv())

            server = LocalDiagnosticsServer(
                onCopyToClipboard = { true },
                onListSessions = { store.listSessionsSnapshotJson() },
                onGetSessionBundle = { selector, format -> store.renderSessionBundle(selector, format) },
                sessionLogStore = store,
                onOpenBootPage = {},
                onRequestStoragePermission = {},
                onRestartServer = {},
                onGetHostStatus = {
                    """{"state":"READY","batteryOptIgnored":true,"notificationsEnabled":true,"hasAllFilesAccess":true}"""
                },
            )
            val port = server.start()
            val tok = server.authToken

            // Unauthenticated / bad token -> 403
            assertEquals(403, sendRawHttp(port, "GET /diagnostics HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n\r\n").first)
            assertEquals(403, sendRawHttp(port, "GET /logs HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n\r\n").first)
            assertEquals(403, sendRawHttp(port, "GET /host-status HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nX-KuCode-Token: wrong\r\n\r\n").first)

            // Restricted headers via raw Socket -> 403 even with valid token
            assertEquals(
                403,
                sendRawHttp(
                    port,
                    "GET /host-status HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nOrigin: https://evil.example\r\nX-KuCode-Token: $tok\r\n\r\n",
                ).first,
            )
            assertEquals(
                403,
                sendRawHttp(
                    port,
                    "GET /sessions HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nOrigin: https://evil.example\r\nX-KuCode-Token: $tok\r\n\r\n",
                ).first,
            )
            assertEquals(
                403,
                sendRawHttp(
                    port,
                    "GET /host-status HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nSec-Fetch-Site: cross-site\r\nX-KuCode-Token: $tok\r\n\r\n",
                ).first,
            )
            assertEquals(
                403,
                sendRawHttp(
                    port,
                    "GET /host-status HTTP/1.1\r\nHost: attacker.example:$port\r\nX-KuCode-Token: $tok\r\n\r\n",
                ).first,
            )

            // Authenticated GET /diagnostics and GET /logs return 404
            assertEquals(
                404,
                sendRawHttp(
                    port,
                    "GET /diagnostics HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nX-KuCode-Token: $tok\r\n\r\n",
                ).first,
            )
            assertEquals(
                404,
                sendRawHttp(
                    port,
                    "GET /logs HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nX-KuCode-Token: $tok\r\n\r\n",
                ).first,
            )

            // Authenticated GET /host-status and GET /sessions return 200 JSON
            val (hsCode, hsRaw) = sendRawHttp(
                port,
                "GET /host-status HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nX-KuCode-Token: $tok\r\n\r\n",
            )
            assertEquals(200, hsCode)
            assertEquals("READY", JSONObject(hsRaw.substringAfter("\n\n").trim()).getString("state"))

            val (sessCode, sessRaw) = sendRawHttp(
                port,
                "GET /sessions HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nX-KuCode-Token: $tok\r\n\r\n",
            )
            assertEquals(200, sessCode)
            assertEquals(1, JSONObject(sessRaw.substringAfter("\n\n").trim()).getJSONArray("sessions").length())
        } finally {
            server?.stop()
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun ac1_sessionLogStoreSnapshotAndBootHostBridgeContracts() {
        // [AC-1] SessionLogStore.listSessionsSnapshotJson() updates atomically without disk scan,
        // and BootHostBridge omits getLogs/clearLogs/startDiagnostics while listSessions() returns snapshot JSON cleanly
        val dir = Files.createTempDirectory("kucode-ac1-bridge").toFile()
        var nowMs = 1_761_000_000_000L
        var bridge: BootHostBridge? = null
        try {
            val diagDir = File(dir, "diag")
            val store = SessionLogStore(diagnosticsRootDir = diagDir, clockMs = { nowMs })

            val emptySnap = JSONObject(store.listSessionsSnapshotJson())
            assertEquals(0, emptySnap.getJSONArray("sessions").length())
            assertTrue(emptySnap.isNull("currentSessionId"))

            val s1 = store.startSession(pid = 8201, env = sampleEnv())
            val startSnap = JSONObject(store.listSessionsSnapshotJson())
            assertEquals(s1.sessionId, startSnap.getString("currentSessionId"))
            assertEquals(1, startSnap.getJSONArray("sessions").length())
            assertEquals("RUNNING", startSnap.getJSONArray("sessions").getJSONObject(0).getString("status"))
            assertTrue(startSnap.getJSONArray("sessions").getJSONObject(0).getBoolean("isCurrentSession"))

            nowMs += 500L
            store.recordEvent(SessionLogStore.EventLevel.ERROR, "ac1.err", "error snapshot bump")
            val errSnap = JSONObject(store.listSessionsSnapshotJson())
            assertEquals(1, errSnap.getJSONArray("sessions").getJSONObject(0).getInt("errorCount"))

            nowMs += 500L
            store.endSession("crash", abnormal = true, exitCategory = "CRASH_JVM")
            val endSnap = JSONObject(store.listSessionsSnapshotJson())
            assertTrue(endSnap.isNull("currentSessionId"))
            assertEquals(s1.sessionId, endSnap.getString("previousAbnormalSessionId"))
            assertEquals("ENDED_ABNORMALLY", endSnap.getJSONArray("sessions").getJSONObject(0).getString("status"))
            assertFalse(endSnap.getJSONArray("sessions").getJSONObject(0).getBoolean("isCurrentSession"))

            // Out-of-band directory on disk is NOT picked up by listSessionsSnapshotJson() (proving no disk scan),
            // whereas reconcileUnfinishedSessions updates the snapshot cleanly
            val strayId = "20260101-000000000-0001-dead"
            val strayDir = File(diagDir, "sessions/$strayId").apply { mkdirs() }
            File(strayDir, "meta.json").writeText(
                JSONObject()
                    .put("schemaVersion", "kucode-session-v1")
                    .put("sessionId", strayId)
                    .put("pid", 99999)
                    .put("status", "RUNNING")
                    .put("exitCategory", "RUNNING")
                    .put("exitSummary", "stray")
                    .put("startedAtMs", 1_750_000_000_000L)
                    .put("updatedAtMs", 1_750_000_001_000L)
                    .toString(2),
            )
            assertFalse(
                "listSessionsSnapshotJson must read cached AtomicReference without scanning disk",
                store.listSessionsSnapshotJson().contains(strayId),
            )
            assertTrue(store.listSessionsJson().contains(strayId))

            val freshStore = SessionLogStore(diagnosticsRootDir = diagDir, clockMs = { nowMs })
            freshStore.reconcileUnfinishedSessions(currentPid = 12345)
            assertTrue(freshStore.listSessionsSnapshotJson().contains(strayId))

            // BootHostBridge reflection & listSessions() runtime check
            val jsMethods = BootHostBridge::class.java.declaredMethods
                .filter { it.isAnnotationPresent(JavascriptInterface::class.java) }
                .map { it.name }
                .toSet()
            assertFalse("BootHostBridge must omit getLogs", jsMethods.contains("getLogs"))
            assertFalse("BootHostBridge must omit clearLogs", jsMethods.contains("clearLogs"))
            assertFalse("BootHostBridge must omit startDiagnostics", jsMethods.contains("startDiagnostics"))
            assertTrue("BootHostBridge must retain listSessions", jsMethods.contains("listSessions"))

            val bridgeFields = BootHostBridge::class.java.declaredFields.map { it.name }.toSet()
            assertFalse("BootHostBridge must remove onDiagnosticsCompleted", bridgeFields.contains("onDiagnosticsCompleted"))

            val stubContext = createJvmStubContext(File(dir, "ctx"))
            val tmCtor = SessionTelemetryManager::class.java.declaredConstructors.first().apply { isAccessible = true }
            val tm = tmCtor.newInstance(stubContext) as SessionTelemetryManager

            val unsafeField = Class.forName("sun.misc.Unsafe").getDeclaredField("theUnsafe").apply { isAccessible = true }
            val unsafe = unsafeField.get(null)
            val allocMethod = unsafe.javaClass.getMethod("allocateInstance", Class::class.java)
            val stubRuntimeManager = PosixRuntimeManager::class.java.cast(
                allocMethod.invoke(unsafe, PosixRuntimeManager::class.java),
            )

            bridge = BootHostBridge(
                context = stubContext,
                runtimeManager = stubRuntimeManager,
                telemetryManager = tm,
                onOpenEditor = {},
                onRequestAllFilesAccess = {},
                onCopyToClipboard = { true },
                onCommandCompleted = { _, _ -> },
            )

            val t0 = System.nanoTime()
            val initSnap = JSONObject(bridge.listSessions())
            val elapsedMs = (System.nanoTime() - t0) / 1_000_000L
            assertTrue("BootHostBridge.listSessions() must not block (took ${elapsedMs}ms)", elapsedMs < 500L)
            assertEquals(0, initSnap.getJSONArray("sessions").length())

            val startedOnTm = tm.store.startSession(pid = 8202, env = sampleEnv())
            val tmSnap = JSONObject(tm.listSessionsSnapshotJson())
            val bridgeSnap = JSONObject(bridge.listSessions())
            assertEquals(startedOnTm.sessionId, tmSnap.getString("currentSessionId"))
            assertEquals(startedOnTm.sessionId, bridgeSnap.getString("currentSessionId"))
            assertEquals(1, bridgeSnap.getJSONArray("sessions").length())
            tm.store.endSession("done")
        } finally {
            bridge?.close()
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun ac3_posixRuntimeConfigAndRuntimeInstallerRetireKucodeLogsSafely() {
        // [AC-3] PosixRuntimeConfig omits kucode-logs helper while retaining kucode-copy/paste/open/xdg-open,
        // and updates README to reference kucode doctor and kucode logs
        val helpers = PosixRuntimeConfig.buildHostCliHelperScripts()
        assertFalse("buildHostCliHelperScripts must NOT include kucode-logs", helpers.containsKey("kucode-logs"))
        for (kept in listOf("kucode-copy", "kucode-paste", "kucode-open", "xdg-open")) {
            assertTrue("buildHostCliHelperScripts must keep $kept", helpers.containsKey(kept))
        }

        val readme = PosixRuntimeConfig.buildWelcomeReadme()
        assertTrue("Welcome README must reference kucode doctor", readme.contains("kucode doctor"))
        assertTrue("Welcome README must reference kucode logs list", readme.contains("kucode logs list"))
        assertTrue("Welcome README must reference kucode logs show prev", readme.contains("kucode logs show prev"))
        assertFalse("Welcome README must not reference retired kucode-logs", readme.contains("kucode-logs"))

        // [AC-3] RuntimeInstaller.prepareRuntimeDirectories deletes stale kucode-logs regular file & symlinks
        // without following symlink targets or touching /root or /workspace
        val base = Files.createTempDirectory("kucode-ac3-installer").toFile()
        try {
            fun openMockAsset(assetName: String): ByteArrayInputStream = when (assetName) {
                "kucode-cli.cjs" -> ByteArrayInputStream("#!/usr/bin/env node\n".toByteArray())
                "kucode-android/package.json" -> ByteArrayInputStream("""{"name":"kucode-android","version":"0.12.0"}""".toByteArray())
                "kucode-android/extension.js" -> ByteArrayInputStream("'use strict';\n".toByteArray())
                in VsCodeExtensionAsset.ASSET_FILES.map { "kucode-tools/$it" } ->
                    ByteArrayInputStream("/* $assetName */\n".toByteArray())
                else -> throw AssertionError("Unexpected asset request: $assetName")
            }

            // Case 1: regular stale kucode-logs file removed; /root and /workspace preserved
            val paths1 = PosixRuntimeConfig.Paths(
                runtimeRoot = File(base, "c1/runtime"),
                workspaceDir = File(base, "c1/workspace"),
                homeDir = File(base, "c1/home"),
                nativeLibDir = File(base, "c1/native"),
                androidSharedDir = File(base, "c1/shared"),
            )
            File(paths1.rootfsDir, "bin").mkdirs()
            File(paths1.rootfsDir, "bin/bash").writeText("#!/bin/sh\n")
            paths1.openvscodeDir.mkdirs()
            File(paths1.openvscodeDir, "node").writeText("#!/bin/sh\n")
            val staleRegular = File(paths1.rootfsDir, "usr/local/bin/kucode-logs").apply {
                parentFile!!.mkdirs()
                writeText("#!/usr/bin/env node\n// legacy kucode-logs\n")
            }
            val keepHomeFile = File(paths1.homeDir, ".ssh/id_test").apply {
                parentFile!!.mkdirs()
                writeText("KEEP_HOME")
            }
            val keepWorkspaceFile = File(paths1.workspaceDir, "app.txt").apply {
                parentFile!!.mkdirs()
                writeText("KEEP_WORKSPACE")
            }

            val installer = RuntimeInstaller(
                openAsset = ::openMockAsset,
                querySystemDnsServers = { listOf("1.1.1.1") },
                loadHostCaCertificates = { emptyList() },
            )
            installer.prepareRuntimeDirectories(paths1, availableProcessors = 4)

            assertFalse(
                "Stale regular kucode-logs must be deleted",
                Files.exists(staleRegular.toPath(), LinkOption.NOFOLLOW_LINKS),
            )
            assertTrue("kucode CLI must still be installed", File(paths1.rootfsDir, "usr/local/bin/kucode").isFile)
            assertEquals("KEEP_HOME", keepHomeFile.readText())
            assertEquals("KEEP_WORKSPACE", keepWorkspaceFile.readText())

            // Case 2: symlink kucode-logs -> external file removes ONLY symlink without deleting target
            val paths2 = PosixRuntimeConfig.Paths(
                runtimeRoot = File(base, "c2/runtime"),
                workspaceDir = File(base, "c2/workspace"),
                homeDir = File(base, "c2/home"),
                nativeLibDir = File(base, "c2/native"),
                androidSharedDir = File(base, "c2/shared"),
            )
            File(paths2.rootfsDir, "bin").mkdirs()
            File(paths2.rootfsDir, "bin/bash").writeText("#!/bin/sh\n")
            paths2.openvscodeDir.mkdirs()
            File(paths2.openvscodeDir, "node").writeText("#!/bin/sh\n")
            val targetSecret = File(paths2.homeDir, "precious.txt").apply {
                parentFile!!.mkdirs()
                writeText("DO_NOT_DELETE_TARGET")
            }
            val symlinkLogs = File(paths2.rootfsDir, "usr/local/bin/kucode-logs").apply {
                parentFile!!.mkdirs()
            }
            Files.createSymbolicLink(symlinkLogs.toPath(), targetSecret.toPath())

            installer.prepareRuntimeDirectories(paths2, availableProcessors = 4)

            assertFalse(
                "Stale kucode-logs symlink must be deleted",
                Files.isSymbolicLink(symlinkLogs.toPath()) || Files.exists(symlinkLogs.toPath(), LinkOption.NOFOLLOW_LINKS),
            )
            assertTrue("Symlink target outside rootfs must survive", targetSecret.isFile)
            assertEquals("DO_NOT_DELETE_TARGET", targetSecret.readText())

            // Case 3: dangling symlink kucode-logs is safely removed
            val paths3 = PosixRuntimeConfig.Paths(
                runtimeRoot = File(base, "c3/runtime"),
                workspaceDir = File(base, "c3/workspace"),
                homeDir = File(base, "c3/home"),
                nativeLibDir = File(base, "c3/native"),
                androidSharedDir = File(base, "c3/shared"),
            )
            File(paths3.rootfsDir, "bin").mkdirs()
            File(paths3.rootfsDir, "bin/bash").writeText("#!/bin/sh\n")
            paths3.openvscodeDir.mkdirs()
            File(paths3.openvscodeDir, "node").writeText("#!/bin/sh\n")
            val danglingLogs = File(paths3.rootfsDir, "usr/local/bin/kucode-logs").apply {
                parentFile!!.mkdirs()
            }
            Files.createSymbolicLink(danglingLogs.toPath(), File(base, "does-not-exist").toPath())

            installer.prepareRuntimeDirectories(paths3, availableProcessors = 4)
            assertFalse(
                "Dangling kucode-logs symlink must be deleted",
                Files.isSymbolicLink(danglingLogs.toPath()) || Files.exists(danglingLogs.toPath(), LinkOption.NOFOLLOW_LINKS),
            )
        } finally {
            deleteTreeNoFollow(base)
        }
    }
}
