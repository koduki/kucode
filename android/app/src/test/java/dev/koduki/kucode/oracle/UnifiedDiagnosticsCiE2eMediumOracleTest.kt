package dev.koduki.kucode.oracle

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import dev.koduki.kucode.AndroidBridgePlatform
import dev.koduki.kucode.AndroidHostBridgeCore
import dev.koduki.kucode.BootHostBridge
import dev.koduki.kucode.LocalDiagnosticsServer
import dev.koduki.kucode.LogRedactor
import dev.koduki.kucode.MediumTest
import dev.koduki.kucode.OtlpJsonSerializer
import dev.koduki.kucode.PosixRuntimeManager
import dev.koduki.kucode.SessionLogStore
import dev.koduki.kucode.SessionTelemetryManager
import dev.koduki.kucode.TraceContext
import dev.koduki.kucode.deleteTreeNoFollow
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.experimental.categories.Category
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.lang.reflect.Proxy
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit

/**
 * Clean-room spec-derived medium integration oracle tests for `unified-diagnostics-ci-e2e`.
 *
 * Covers [AC-1]:
 * - Bounded, re-entrancy-safe write-drain barrier (`awaitPendingWrites`) in `SessionTelemetryManager`
 *   across `listSessionsJson`, `listSessionSummaries`, `renderSessionBundle`, `exportSessionBundle`,
 *   and `flushOtlpOutboxSync`, while preserving single private reflection constructor and lock-free
 *   `BootHostBridge.listSessions()`.
 * - Real cross-process E2E round-trip across loopback `LocalDiagnosticsServer` + `SessionTelemetryManager`
 *   + `SessionLogStore` + `AndroidHostBridgeCore` + `OtlpOutboxExporter` + loopback OTLP HTTP collector
 *   + real `node kucode-cli.cjs` subprocesses + `node scripts/otlp-triage.mjs` + `KUCODE_LOGS_FALLBACK_PATH`.
 */
@Category(MediumTest::class)
class UnifiedDiagnosticsCiE2eMediumOracleTest {

    @After
    fun tearDown() {
        LogRedactor.clearDynamicSecrets()
    }

    private fun sampleEnv() = SessionLogStore.SessionEnvMetadata(
        appVersion = "0.12.1-debug (code=21, targetSdk=35)",
        packageName = "dev.koduki.kucode.debug",
        deviceSummary = "XREAL Android XR Puck (axrpuck)",
        androidSummary = "15 (API 35)",
        webviewVersion = "com.google.android.webview 158.0.0.0",
        pageSize = "16384B (16KB)",
        xrSpatialSupported = true,
        hasAllFilesAccess = true,
        notificationsEnabled = true,
        batteryOptIgnored = true,
        buildSha = "0121e2e",
    )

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
        )!!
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
        )!!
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

    private fun instantiateTelemetryManager(context: Context): SessionTelemetryManager {
        val nonSyntheticCtors = SessionTelemetryManager::class.java.declaredConstructors.filter { !it.isSynthetic }
        assertEquals(
            "SessionTelemetryManager must keep a single non-synthetic private constructor(appContext: Context) for reflection",
            1,
            nonSyntheticCtors.size,
        )
        val ctor = nonSyntheticCtors.first().apply { isAccessible = true }
        assertTrue(
            "SessionTelemetryManager constructor must accept single Context parameter",
            ctor.parameterTypes.contentEquals(arrayOf(Context::class.java)),
        )
        return SessionTelemetryManager::class.java.cast(ctor.newInstance(context))!!
    }

    private fun allocateStubRuntimeManager(): PosixRuntimeManager {
        val unsafeField = Class.forName("sun.misc.Unsafe").getDeclaredField("theUnsafe").apply { isAccessible = true }
        val unsafe = unsafeField.get(null)
        val allocMethod = unsafe.javaClass.getMethod("allocateInstance", Class::class.java)
        return PosixRuntimeManager::class.java.cast(allocMethod.invoke(unsafe, PosixRuntimeManager::class.java))!!
    }

    private data class RecordedHttpRequest(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
        val body: String,
    )

    private class LoopbackHttpCollector {
        val requests = CopyOnWriteArrayList<RecordedHttpRequest>()
        private val serverSocket = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
        val port: Int = serverSocket.localPort
        @Volatile
        private var running = true

        private val thread = Thread({
            while (running) {
                val client = try {
                    serverSocket.accept()
                } catch (_: Exception) {
                    break
                }
                handle(client)
            }
        }, "ac1-otlp-collector").apply {
            isDaemon = true
            start()
        }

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

        private fun handle(socket: Socket) {
            socket.use { s ->
                s.soTimeout = 5_000
                val input = BufferedInputStream(s.getInputStream())
                val reqLine = readLineAscii(input) ?: return
                val parts = reqLine.split(' ')
                val method = parts.getOrNull(0)?.uppercase() ?: "GET"
                val path = parts.getOrNull(1) ?: "/"
                val headers = linkedMapOf<String, String>()
                while (true) {
                    val line = readLineAscii(input) ?: break
                    if (line.isEmpty()) break
                    val idx = line.indexOf(':')
                    if (idx > 0) {
                        headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
                    }
                }
                val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
                val bodyBytes = ByteArray(contentLength)
                var readTotal = 0
                while (readTotal < contentLength) {
                    val n = input.read(bodyBytes, readTotal, contentLength - readTotal)
                    if (n <= 0) break
                    readTotal += n
                }
                requests.add(RecordedHttpRequest(method, path, headers, String(bodyBytes, 0, readTotal, Charsets.UTF_8)))
                val resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
                s.getOutputStream().write(resp.toByteArray(Charsets.US_ASCII))
                s.getOutputStream().flush()
            }
        }

        fun close() {
            running = false
            runCatching { serverSocket.close() }
            thread.join(1_000)
        }
    }

    private fun httpLoopback(
        method: String,
        url: String,
        token: String,
        body: String? = null,
    ): Pair<Int, String> {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 5_000
            readTimeout = 5_000
            instanceFollowRedirects = false
            setRequestProperty("X-KuCode-Token", token)
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }
        return try {
            if (body != null) {
                conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.readText().orEmpty()
            code to text
        } finally {
            conn.disconnect()
        }
    }

    private fun locateRepoFile(relFromRepoRoot: String): File {
        val candidates = listOf(
            File(relFromRepoRoot),
            File("..", relFromRepoRoot),
            File("../..", relFromRepoRoot),
        )
        return candidates.firstOrNull { it.exists() }?.canonicalFile
            ?: throw AssertionError("Could not locate '$relFromRepoRoot' from user.dir=${System.getProperty("user.dir")}")
    }

    private data class ProcessOutcome(
        val exitCode: Int,
        val stdout: String,
        val stderr: String,
    )

    private fun runNodeProcess(
        script: File,
        args: List<String>,
        cwd: File,
        envOverrides: Map<String, String?>,
    ): ProcessOutcome {
        val pb = ProcessBuilder(listOf("node", script.absolutePath) + args).apply {
            directory(cwd)
            val env = environment()
            env.remove("KUCODE_ADMIN_PORT")
            env.remove("KUCODE_ADMIN_TOKEN")
            env.remove("TRACEPARENT")
            env.remove("KUCODE_OPENVSCODE_DIR")
            env.remove("KUCODE_WORKSPACE_DIR")
            env.remove("KUCODE_MOUNT_DIRS")
            env.remove("KUCODE_LOGS_FALLBACK_PATH")
            for ((k, v) in envOverrides) {
                if (v == null) env.remove(k) else env[k] = v
            }
        }
        val proc = pb.start()
        var wasInterrupted = Thread.interrupted()
        val outBuf = ByteArrayOutputStream()
        val errBuf = ByteArrayOutputStream()
        val tOut = Thread({
            runCatching { proc.inputStream.copyTo(outBuf) }
        }, "proc-stdout").apply { isDaemon = true; start() }
        val tErr = Thread({
            runCatching { proc.errorStream.copyTo(errBuf) }
        }, "proc-stderr").apply { isDaemon = true; start() }

        return try {
            runCatching { proc.outputStream.close() }
            val finished = try {
                proc.waitFor(20, TimeUnit.SECONDS)
            } catch (_: InterruptedException) {
                wasInterrupted = true
                false
            }
            if (!finished) {
                runCatching { proc.destroyForcibly() }
                tOut.join(1_000)
                tErr.join(1_000)
                return ProcessOutcome(124, outBuf.toString(Charsets.UTF_8.name()), errBuf.toString(Charsets.UTF_8.name()) + "\nTimed out")
            }
            tOut.join(2_000)
            tErr.join(2_000)
            ProcessOutcome(
                proc.exitValue(),
                outBuf.toString(Charsets.UTF_8.name()),
                errBuf.toString(Charsets.UTF_8.name()),
            )
        } finally {
            runCatching { proc.outputStream.close() }
            runCatching { proc.inputStream.close() }
            runCatching { proc.errorStream.close() }
            if (proc.isAlive) runCatching { proc.destroyForcibly() }
            if (wasInterrupted) Thread.currentThread().interrupt()
        }
    }

    private fun findUnusedLoopbackPort(): Int {
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { return it.localPort }
    }

    @Test
    fun ac1_telemetryWriteDrainBarrierAndLockFreeSnapshot() {
        // [AC-1] Bounded write-drain barrier in SessionTelemetryManager drains writerExecutor before reads/exports/OTLP flush
        // while keeping BootHostBridge.listSessions() lock-free and constructor single/private
        val dir = Files.createTempDirectory("kucode-ac1-barrier").toFile()
        val collector = LoopbackHttpCollector()
        var server: LocalDiagnosticsServer? = null
        var bridge: BootHostBridge? = null

        try {
            val stubContext = createJvmStubContext(dir)
            val telemetry = instantiateTelemetryManager(stubContext)
            val session = telemetry.store.startSession(pid = 9301, env = sampleEnv())

            // Complete initial reconcile up front so subsequent barrier timing checks isolate writerExecutor draining
            val initSessions = JSONObject(telemetry.listSessionsJson())
            assertEquals(session.sessionId, initSessions.getString("currentSessionId"))

            val cfgRes = JSONObject(
                telemetry.saveOtlpConfigJson(
                    JSONObject()
                        .put("enabled", true)
                        .put("endpointUrl", "http://127.0.0.1:${collector.port}")
                        .put("granularity", OtlpJsonSerializer.GRANULARITY_SUMMARY_AND_ERRORS)
                        .put("unmeteredOnly", false)
                        .toString(),
                ),
            )
            assertTrue("saveOtlpConfigJson must succeed: $cfgRes", cfgRes.getBoolean("ok"))

            server = LocalDiagnosticsServer(
                onCopyToClipboard = { true },
                onListSessions = { telemetry.listSessionsJson() },
                onGetSessionBundle = { selector, format -> telemetry.renderSessionBundle(selector, format) },
                onGetSessionBundleWithGranularity = { selector, format, granularity ->
                    telemetry.renderSessionBundle(selector, format, granularity)
                },
                onRecordClientEvent = { lvl, src, msg -> telemetry.recordClientEvent(lvl, src, msg) },
                onRecordClientEventWithTrace = { lvl, src, msg, traceId, spanId ->
                    telemetry.recordClientEvent(lvl, src, msg, traceId, spanId)
                },
                onFlushOtlp = { selector -> telemetry.flushOtlpOutboxSync(selector = selector, ignoreBackoff = true) },
                sessionLogStore = telemetry.store,
                otlpOutboxExporter = telemetry.otlpOutboxExporter,
                onOpenBootPage = {},
                onRequestStoragePermission = {},
                onRestartServer = {},
            )
            val port = server.start()
            val token = server.authToken

            // 1. listSessionsJson() drains pending writes immediately without sleep
            for (i in 0 until 60) {
                telemetry.recordClientEvent("ERROR", "barrier.list", "list-burst-$i")
            }
            val listJson = JSONObject(telemetry.listSessionsJson())
            val firstSession = listJson.getJSONArray("sessions").getJSONObject(0)
            assertEquals(
                "listSessionsJson() must drain all 60 pending ERROR writes immediately",
                60,
                firstSession.getInt("errorCount"),
            )

            // 2. listSessionSummaries() drains pending writes immediately without sleep
            for (i in 0 until 60) {
                telemetry.recordClientEvent("ERROR", "barrier.summaries", "sum-burst-$i")
            }
            val summaries = telemetry.listSessionSummaries()
            assertEquals(
                "listSessionSummaries() must drain all 120 pending ERROR writes immediately",
                120,
                summaries.first().errorCount,
            )

            // 3. renderSessionBundle() (including via HTTP POST /event -> GET /sessions/latest?format=json) drains pending writes
            for (i in 0 until 60) {
                val (code, _) = httpLoopback(
                    "POST",
                    "http://127.0.0.1:$port/event",
                    token,
                    body = """{"level":"ERROR","source":"barrier.http","msg":"http-barrier-$i"}""",
                )
                assertEquals(200, code)
            }
            val (getCode, getBody) = httpLoopback(
                "GET",
                "http://127.0.0.1:$port/sessions/latest?format=json",
                token,
            )
            assertEquals(200, getCode)
            assertTrue(
                "GET /sessions/latest?format=json must observe final http-barrier-59 immediately after POST /event",
                getBody.contains("http-barrier-59"),
            )

            // 4. exportSessionBundle() drains pending writes immediately
            for (i in 0 until 60) {
                telemetry.recordClientEvent("ERROR", "barrier.export", "export-burst-$i")
            }
            val exportDir = File(dir, "exports").apply { mkdirs() }
            val exportedFile = telemetry.exportSessionBundle("latest", exportDir, "json")
            assertNotNull("exportSessionBundle must return exported file", exportedFile)
            val exportedText = exportedFile!!.readText(Charsets.UTF_8)
            assertTrue(
                "exportSessionBundle() must drain pending writes and include export-burst-59",
                exportedText.contains("export-burst-59"),
            )

            // 5. flushOtlpOutboxSync() drains pending writes before reading SessionLogStore and delivering OTLP
            for (i in 0 until 60) {
                telemetry.recordClientEvent("ERROR", "barrier.flush", "flush-burst-$i")
            }
            val (flushCode, flushResp) = telemetry.flushOtlpOutboxSync("latest", ignoreBackoff = true)
            assertEquals(200, flushCode)
            assertTrue("flushOtlpOutboxSync must succeed: $flushResp", JSONObject(flushResp).getBoolean("ok"))
            assertTrue(
                "Collector /v1/logs must contain flush-burst-59 drained before serialization",
                collector.requests.any { it.path == "/v1/logs" && it.body.contains("flush-burst-59") },
            )

            // 6. BootHostBridge.listSessions() remains lock-free (uses AtomicReference snapshot without blocking)
            bridge = BootHostBridge(
                context = stubContext,
                runtimeManager = allocateStubRuntimeManager(),
                telemetryManager = telemetry,
                onOpenEditor = {},
                onRequestAllFilesAccess = {},
                onCopyToClipboard = { true },
                onCommandCompleted = { _, _ -> },
            )
            for (i in 0 until 20) {
                telemetry.recordClientEvent("INFO", "snapshot.probe", "snap-$i")
            }
            val t0 = System.nanoTime()
            val bridgeSnapRaw = bridge.listSessions()
            val elapsedMs = (System.nanoTime() - t0) / 1_000_000L
            assertTrue("BootHostBridge.listSessions() must remain fast and lock-free (took ${elapsedMs}ms)", elapsedMs < 250L)
            val bridgeSnapJson = JSONObject(bridgeSnapRaw)
            assertTrue(bridgeSnapJson.has("sessions"))
            assertEquals(session.sessionId, bridgeSnapJson.getString("currentSessionId"))

            // 7. Interrupted caller thread does not crash barrier and preserves interrupt flag cleanly
            Thread.currentThread().interrupt()
            val interruptedRead = try {
                JSONObject(telemetry.listSessionsJson())
            } finally {
                // Capture before clearing in outer check
            }
            val preservedInterrupt = Thread.interrupted()
            assertTrue("Interrupt flag must be preserved cleanly when barrier handles InterruptedException", preservedInterrupt)
            assertEquals(session.sessionId, interruptedRead.getString("currentSessionId"))

            telemetry.store.endSession("ac1_barrier_done")
        } finally {
            Thread.interrupted()
            bridge?.close()
            server?.stop()
            collector.close()
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun ac1_crossProcessHostBridgeCliAndOtlpTriageE2e() {
        // [AC-1] Full cross-process Kotlin Host Bridge <-> kucode-cli.cjs <-> OTLP collector <-> otlp-triage.mjs E2E
        val dir = Files.createTempDirectory("kucode-ac1-e2e").toFile()
        val collector = LoopbackHttpCollector()
        var server: LocalDiagnosticsServer? = null

        try {
            val stubContext = createJvmStubContext(dir)
            val filesDir = stubContext.filesDir
            val workspaceDir = File(filesDir, "workspace").apply { mkdirs() }
            val homeDir = File(dir, "home").apply { mkdirs() }
            val demoApk = File(workspaceDir, "demo-app.apk").apply {
                writeBytes("PK\u0003\u0004demo-apk-bytes".toByteArray(Charsets.UTF_8))
            }
            assertTrue(demoApk.isFile)

            val telemetry = instantiateTelemetryManager(stubContext)
            val session = telemetry.store.startSession(pid = 9302, env = sampleEnv())
            telemetry.listSessionsJson()

            val cfgRes = JSONObject(
                telemetry.saveOtlpConfigJson(
                    JSONObject()
                        .put("enabled", true)
                        .put("endpointUrl", "http://127.0.0.1:${collector.port}")
                        .put("granularity", OtlpJsonSerializer.GRANULARITY_FULL)
                        .put("unmeteredOnly", false)
                        .toString(),
                ),
            )
            assertTrue("saveOtlpConfigJson must succeed: $cfgRes", cfgRes.getBoolean("ok"))

            val androidBridge = AndroidHostBridgeCore(
                platform = object : AndroidBridgePlatform {
                    override val ownPackageName: String = "dev.koduki.kucode.debug"
                    override val filesDir: File = filesDir
                    override fun areNotificationsEnabled(): Boolean = true
                    override fun openFilesApp(): Boolean = true
                },
            )

            server = LocalDiagnosticsServer(
                onCopyToClipboard = { true },
                onListSessions = { telemetry.listSessionsJson() },
                onGetSessionBundle = { selector, format -> telemetry.renderSessionBundle(selector, format) },
                onGetSessionBundleWithGranularity = { selector, format, granularity ->
                    telemetry.renderSessionBundle(selector, format, granularity)
                },
                onRecordClientEvent = { lvl, src, msg -> telemetry.recordClientEvent(lvl, src, msg) },
                onRecordClientEventWithTrace = { lvl, src, msg, traceId, spanId ->
                    telemetry.recordClientEvent(lvl, src, msg, traceId, spanId)
                },
                onFlushOtlp = { selector -> telemetry.flushOtlpOutboxSync(selector = selector, ignoreBackoff = true) },
                onAndroidRequest = { method, path, body ->
                    androidBridge.handle(method, path, body, openFiles = { true }, launch = { false })
                },
                sessionLogStore = telemetry.store,
                otlpOutboxExporter = telemetry.otlpOutboxExporter,
                onOpenBootPage = {},
                onRequestStoragePermission = {},
                onRestartServer = {},
                onGetHostStatus = {
                    """{"state":"READY","batteryOptIgnored":true,"notificationsEnabled":true,"hasAllFilesAccess":true}"""
                },
            )
            val adminPort = server.start()
            val adminToken = server.authToken
            val traceParent = telemetry.currentTraceParent()!!
            val parsedTp = TraceContext.parseTraceParent(traceParent)!!

            val kucodeCli = locateRepoFile("android/app/src/main/assets/kucode-cli.cjs")
            val otlpTriage = locateRepoFile("scripts/otlp-triage.mjs")
            val cliEnv = mapOf(
                "HOME" to homeDir.absolutePath,
                "KUCODE_ADMIN_PORT" to adminPort.toString(),
                "KUCODE_ADMIN_TOKEN" to adminToken,
                "TRACEPARENT" to traceParent,
            )

            // 1. kucode android capabilities & kucode android install <workspace-apk>
            val capsRes = runNodeProcess(kucodeCli, listOf("android", "capabilities"), dir, cliEnv)
            assertEquals("android capabilities failed: ${capsRes.stderr}", 0, capsRes.exitCode)
            val capsJson = JSONObject(capsRes.stdout)
            assertEquals(1, capsJson.getInt("version"))
            assertEquals("files_app", capsJson.getString("installMode"))
            assertEquals("dev.koduki.kucode.debug", capsJson.getString("packageName"))

            val installRes = runNodeProcess(kucodeCli, listOf("android", "install", "/workspace/demo-app.apk"), dir, cliEnv)
            assertEquals("android install failed: ${installRes.stderr}", 0, installRes.exitCode)
            val installJson = JSONObject(installRes.stdout)
            assertEquals(1, installJson.getInt("version"))
            assertEquals("manual_install_required", installJson.getString("state"))
            assertEquals("/workspace/demo-app.apk", installJson.getString("workspacePath"))

            // 2. kucode doctor --runtime-only --json & immediate logs list/show WITHOUT artificial sleep
            val doctorRes = runNodeProcess(kucodeCli, listOf("doctor", "--runtime-only", "--json"), dir, cliEnv)
            assertEquals("kucode doctor failed: ${doctorRes.stdout}\n${doctorRes.stderr}", 0, doctorRes.exitCode)
            val doctorJson = JSONObject(doctorRes.stdout)
            assertTrue(doctorJson.getBoolean("ok"))
            val checks = doctorJson.getJSONArray("checks")
            val hostBridgeCheck = (0 until checks.length())
                .map { checks.getJSONObject(it) }
                .first { it.getString("id") == "host-bridge" }
            assertEquals("PASS", hostBridgeCheck.getString("status"))

            val listImmediately = runNodeProcess(kucodeCli, listOf("logs", "list", "--json"), dir, cliEnv)
            assertEquals("logs list failed: ${listImmediately.stderr}", 0, listImmediately.exitCode)
            assertEquals(session.sessionId, JSONObject(listImmediately.stdout).getString("currentSessionId"))

            val showImmediately = runNodeProcess(kucodeCli, listOf("logs", "show", "latest", "--ai"), dir, cliEnv)
            assertEquals("logs show failed: ${showImmediately.stderr}", 0, showImmediately.exitCode)
            assertTrue("kucode logs show latest --ai must immediately contain kucode.doctor", showImmediately.stdout.contains("kucode.doctor"))
            assertFalse("logs show output must never leak adminToken", showImmediately.stdout.contains(adminToken))

            val doctorSpan = telemetry.store.readSessionSpans("current").firstOrNull { it.name == "kucode.doctor" }
            assertNotNull("Expected kucode.doctor span persisted in SessionLogStore", doctorSpan)
            assertEquals(SessionLogStore.SpanKind.INTERNAL, doctorSpan!!.kind)
            assertEquals(SessionLogStore.SpanStatus.OK, doctorSpan.status)
            assertEquals(parsedTp.traceId, doctorSpan.traceId)
            assertEquals(parsedTp.parentSpanId, doctorSpan.parentSpanId)

            // 3. kucode build -- node -e "..." <secretArg>
            val childSecretArg = "kucode-e2e-child-secret-do-not-log-998877"
            val childNodeScript = """
                process.stdout.write(JSON.stringify({
                  hasPort: Object.prototype.hasOwnProperty.call(process.env, 'KUCODE_ADMIN_PORT'),
                  hasToken: Object.prototype.hasOwnProperty.call(process.env, 'KUCODE_ADMIN_TOKEN'),
                  traceparent: process.env.TRACEPARENT || ''
                }) + '\n');
            """.trimIndent()
            val buildRes = runNodeProcess(
                kucodeCli,
                listOf("build", "--", "node", "-e", childNodeScript, childSecretArg),
                dir,
                cliEnv,
            )
            assertEquals("kucode build failed: ${buildRes.stderr}", 0, buildRes.exitCode)
            val childEnvJson = JSONObject(buildRes.stdout.trim())
            assertFalse("Child must NOT inherit KUCODE_ADMIN_PORT", childEnvJson.getBoolean("hasPort"))
            assertFalse("Child must NOT inherit KUCODE_ADMIN_TOKEN", childEnvJson.getBoolean("hasToken"))
            val childTp = TraceContext.parseTraceParent(childEnvJson.getString("traceparent"))
            assertNotNull("Child must receive valid W3C TRACEPARENT", childTp)
            assertEquals(parsedTp.traceId, childTp!!.traceId)
            assertNotEquals(parsedTp.parentSpanId, childTp.parentSpanId)

            val buildSpan = telemetry.store.readSessionSpans("current").firstOrNull { it.name == "proot.command" }
            assertNotNull("Expected proot.command span persisted in SessionLogStore", buildSpan)
            assertEquals(SessionLogStore.SpanKind.CLIENT, buildSpan!!.kind)
            assertEquals(SessionLogStore.SpanStatus.OK, buildSpan.status)
            assertEquals(parsedTp.traceId, buildSpan.traceId)

            // 4. kucode logs export latest <aiPath> --ai, <otlpPath> --otlp --full, and kucode logs otlp-flush latest
            val aiPath = File(dir, "exported-session.md")
            val otlpPath = File(dir, "exported-session-otlp.json")
            val exportAiRes = runNodeProcess(kucodeCli, listOf("logs", "export", "latest", aiPath.absolutePath, "--ai"), dir, cliEnv)
            assertEquals("logs export --ai failed: ${exportAiRes.stderr}", 0, exportAiRes.exitCode)
            assertTrue(aiPath.isFile)
            val aiText = aiPath.readText(Charsets.UTF_8)
            assertTrue(aiText.contains("kucode.doctor"))
            assertTrue(aiText.contains("proot.command"))
            assertFalse("Exported AI bundle must never leak KUCODE_ADMIN_TOKEN", aiText.contains(adminToken))
            assertFalse("Exported AI bundle must never log child CLI secret arg", aiText.contains(childSecretArg))

            val exportOtlpRes = runNodeProcess(kucodeCli, listOf("logs", "export", "latest", otlpPath.absolutePath, "--otlp", "--full"), dir, cliEnv)
            assertEquals("logs export --otlp --full failed: ${exportOtlpRes.stderr}", 0, exportOtlpRes.exitCode)
            assertTrue(otlpPath.isFile)
            val otlpText = otlpPath.readText(Charsets.UTF_8)
            assertTrue(otlpText.contains("kucode.doctor"))
            assertTrue(otlpText.contains("proot.command"))
            assertFalse("Exported OTLP bundle must never leak KUCODE_ADMIN_TOKEN", otlpText.contains(adminToken))
            assertFalse("Exported OTLP bundle must never log child CLI secret arg", otlpText.contains(childSecretArg))

            val flushRes = runNodeProcess(kucodeCli, listOf("logs", "otlp-flush", "latest"), dir, cliEnv)
            assertEquals("logs otlp-flush failed: ${flushRes.stderr}", 0, flushRes.exitCode)
            val flushJson = JSONObject(flushRes.stdout)
            assertTrue(flushJson.getBoolean("ok"))
            assertTrue(flushJson.getInt("flushed") >= 1)
            val collectorPaths = collector.requests.map { it.path }.toSet()
            assertTrue("Loopback OTLP collector must receive /v1/traces", collectorPaths.contains("/v1/traces"))
            assertTrue("Loopback OTLP collector must receive /v1/logs", collectorPaths.contains("/v1/logs"))
            for (req in collector.requests) {
                assertFalse("OTLP payload must never leak adminToken", req.body.contains(adminToken))
                assertFalse("OTLP payload must never leak childSecretArg", req.body.contains(childSecretArg))
            }

            // 5. Run scripts/otlp-triage.mjs on <aiPath>, <otlpPath>, and raw SessionLogStore session directory
            val sessionDir = File(filesDir, "diagnostics/sessions/${session.sessionId}")
            assertTrue("Session directory must exist: ${sessionDir.absolutePath}", sessionDir.isDirectory)

            val triageAi = runNodeProcess(otlpTriage, listOf(aiPath.absolutePath), dir, emptyMap())
            assertEquals("otlp-triage.mjs on AI bundle failed: ${triageAi.stderr}", 0, triageAi.exitCode)
            val triageAiJson = JSONObject(triageAi.stdout)
            assertTrue(triageAiJson.getBoolean("untrustedData"))
            assertTrue(triageAiJson.getBoolean("readOnly"))
            assertFalse("Clean E2E AI bundle must report abnormal=false: ${triageAi.stdout}", triageAiJson.getBoolean("abnormal"))
            val aiSpanRows = triageAiJson.getJSONArray("spanSummaryRows").toString()
            assertTrue(aiSpanRows.contains("kucode.doctor"))
            assertTrue(aiSpanRows.contains("proot.command"))
            assertFalse(triageAi.stdout.contains(adminToken))
            assertFalse(triageAi.stdout.contains(childSecretArg))

            for (target in listOf(otlpPath, sessionDir)) {
                val triageRes = runNodeProcess(otlpTriage, listOf(target.absolutePath), dir, emptyMap())
                assertEquals("otlp-triage.mjs on ${target.name} failed: ${triageRes.stderr}", 0, triageRes.exitCode)
                val triageJson = JSONObject(triageRes.stdout)
                assertTrue(triageJson.getBoolean("untrustedData"))
                assertTrue(triageJson.getBoolean("readOnly"))
                assertFalse("Clean E2E target ${target.name} must report abnormal=false: ${triageRes.stdout}", triageJson.getBoolean("abnormal"))
                assertEquals(parsedTp.traceId, triageJson.getString("traceId"))
                val slowest = triageJson.getJSONObject("spansSummary").getJSONArray("slowestSpans")
                val spanNames = (0 until slowest.length()).map { slowest.getJSONObject(it).getString("name") }.toSet()
                assertTrue("Expected kucode.doctor span in ${target.name}: $spanNames", spanNames.contains("kucode.doctor"))
                assertTrue("Expected proot.command span in ${target.name}: $spanNames", spanNames.contains("proot.command"))
                assertFalse(triageRes.stdout.contains(adminToken))
                assertFalse(triageRes.stdout.contains(childSecretArg))
            }

            // 6. Offline fallback via KUCODE_LOGS_FALLBACK_PATH when host bridge is unreachable, redacting adminToken
            telemetry.store.endSession("ac1_e2e_done")
            server.stop()
            server = null
            val unreachablePort = findUnusedLoopbackPort()
            val fallbackFile = File(dir, "offline-latest-ai.md").apply {
                writeText("# KuCode Offline AI Bundle\n- Marker: AC1_OFFLINE_FALLBACK\n- Token: $adminToken\n", Charsets.UTF_8)
            }
            val fallbackRes = runNodeProcess(
                kucodeCli,
                listOf("logs", "show", "latest", "--ai"),
                dir,
                mapOf(
                    "HOME" to homeDir.absolutePath,
                    "KUCODE_ADMIN_PORT" to unreachablePort.toString(),
                    "KUCODE_ADMIN_TOKEN" to adminToken,
                    "KUCODE_LOGS_FALLBACK_PATH" to fallbackFile.absolutePath,
                ),
            )
            assertEquals("Offline KUCODE_LOGS_FALLBACK_PATH failed: ${fallbackRes.stderr}", 0, fallbackRes.exitCode)
            assertTrue(fallbackRes.stdout.contains("AC1_OFFLINE_FALLBACK"))
            assertTrue(fallbackRes.stdout.contains("[REDACTED]"))
            assertFalse("Offline fallback must redact KUCODE_ADMIN_TOKEN", fallbackRes.stdout.contains(adminToken))
        } finally {
            server?.stop()
            collector.close()
            deleteTreeNoFollow(dir)
        }
    }
}
