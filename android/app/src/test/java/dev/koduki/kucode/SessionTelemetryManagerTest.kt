package dev.koduki.kucode

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.lang.reflect.Modifier
import java.lang.reflect.Proxy
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class SessionTelemetryManagerTest {

    @After
    fun tearDown() {
        Thread.interrupted()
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
        buildSha = "0121unit",
    )

    private data class StubContextEnv(
        val context: Context,
        val prefs: SharedPreferences,
        val filesDir: File,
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

    private fun createStubContext(baseDir: File): StubContextEnv {
        val files = File(baseDir, "files").apply { mkdirs() }
        val cache = File(baseDir, "cache").apply { mkdirs() }
        val prefs = createInMemorySharedPreferences()
        val ctx = object : ContextWrapper(null) {
            override fun getApplicationContext(): Context = this
            override fun getFilesDir(): File = files
            override fun getCacheDir(): File = cache
            override fun getPackageName(): String = "dev.koduki.kucode.debug"
            override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
        }
        return StubContextEnv(ctx, prefs, files)
    }

    private fun instantiateTelemetryManager(context: Context): SessionTelemetryManager {
        val ctors = SessionTelemetryManager::class.java.declaredConstructors.filter { !it.isSynthetic }
        assertEquals(1, ctors.size)
        val ctor = ctors.first()
        assertTrue(Modifier.isPrivate(ctor.modifiers))
        assertTrue(ctor.parameterTypes.contentEquals(arrayOf(Context::class.java)))
        ctor.isAccessible = true
        return SessionTelemetryManager::class.java.cast(ctor.newInstance(context))!!
    }

    private fun writerExecutorOf(telemetry: SessionTelemetryManager): ExecutorService {
        val field = SessionTelemetryManager::class.java.getDeclaredField("writerExecutor").apply {
            isAccessible = true
        }
        return field.get(telemetry) as ExecutorService
    }

    private fun <T> withBlockedWriter(
        writerExecutor: ExecutorService,
        enqueueWork: () -> Unit,
        readAction: () -> T,
    ): T {
        val writerEntered = CountDownLatch(1)
        val releaseWriter = CountDownLatch(1)
        writerExecutor.execute {
            writerEntered.countDown()
            releaseWriter.await(5, TimeUnit.SECONDS)
        }
        assertTrue("writerExecutor must enter blocker task", writerEntered.await(5, TimeUnit.SECONDS))

        enqueueWork()

        val resultRef = AtomicReference<T>()
        val errorRef = AtomicReference<Throwable?>()
        val readerDone = CountDownLatch(1)
        val readerThread = Thread({
            try {
                resultRef.set(readAction())
            } catch (t: Throwable) {
                errorRef.set(t)
            } finally {
                readerDone.countDown()
            }
        }, "test-telemetry-reader").apply {
            isDaemon = true
            start()
        }

        try {
            assertFalse(
                "Reader must block on awaitPendingWrites until queued write finishes",
                readerDone.await(60, TimeUnit.MILLISECONDS),
            )
        } finally {
            releaseWriter.countDown()
        }

        assertTrue("Reader must finish promptly after writer unblocks", readerDone.await(5, TimeUnit.SECONDS))
        readerThread.join(1_000)
        errorRef.get()?.let { throw it }
        return resultRef.get()
    }

    @Test
    fun readersAndOtlpFlushDrainPendingWritesDeterministically() {
        val dir = Files.createTempDirectory("kucode-tm-drain").toFile()
        var telemetry: SessionTelemetryManager? = null
        try {
            val env = createStubContext(dir)
            val tm = instantiateTelemetryManager(env.context)
            telemetry = tm
            val session = tm.store.startSession(pid = 9401, env = sampleEnv())
            // Complete initial reconcile up front so each barrier test isolates writerExecutor draining
            assertEquals(session.sessionId, JSONObject(tm.listSessionsJson()).getString("currentSessionId"))
            val writer = writerExecutorOf(tm)

            // 1. listSessionsJson()
            val listJson = withBlockedWriter(
                writerExecutor = writer,
                enqueueWork = { tm.recordClientEvent("ERROR", "tm.test", "DRAIN_LIST_SESSIONS") },
                readAction = { JSONObject(tm.listSessionsJson()) },
            )
            assertEquals(1, listJson.getJSONArray("sessions").getJSONObject(0).getInt("errorCount"))

            // 2. listSessionSummaries()
            val summaries = withBlockedWriter(
                writerExecutor = writer,
                enqueueWork = { tm.recordClientEvent("ERROR", "tm.test", "DRAIN_SUMMARIES") },
                readAction = { tm.listSessionSummaries() },
            )
            assertEquals(2, summaries.first().errorCount)

            // 3. renderSessionBundle()
            val renderedJson = withBlockedWriter(
                writerExecutor = writer,
                enqueueWork = { tm.recordClientEvent("ERROR", "tm.test", "DRAIN_RENDER_BUNDLE") },
                readAction = { tm.renderSessionBundle("latest", "json") },
            )
            assertNotNull(renderedJson)
            assertTrue(renderedJson!!.contains("DRAIN_RENDER_BUNDLE"))

            // 4. exportSessionBundle()
            val exportDir = File(dir, "exports").apply { mkdirs() }
            val exportedFile = withBlockedWriter(
                writerExecutor = writer,
                enqueueWork = { tm.recordClientEvent("ERROR", "tm.test", "DRAIN_EXPORT_BUNDLE") },
                readAction = { tm.exportSessionBundle("latest", exportDir, "json") },
            )
            assertNotNull(exportedFile)
            assertTrue(exportedFile!!.readText(Charsets.UTF_8).contains("DRAIN_EXPORT_BUNDLE"))

            // 5. flushOtlpOutboxSync() - enable flag with blank endpoint so enqueueSession serializes
            // locally after barrier without opening network sockets
            val savedDisabled = JSONObject(
                tm.saveOtlpConfigJson(
                    JSONObject()
                        .put("enabled", false)
                        .put("endpointUrl", "")
                        .put("granularity", OtlpJsonSerializer.GRANULARITY_FULL)
                        .toString(),
                ),
            )
            assertTrue(savedDisabled.getBoolean("ok"))
            env.prefs.edit().putBoolean("otlp_enabled", true).apply()

            val (flushCode, flushBody) = withBlockedWriter(
                writerExecutor = writer,
                enqueueWork = { tm.recordClientEvent("ERROR", "tm.test", "DRAIN_OTLP_FLUSH") },
                readAction = { tm.flushOtlpOutboxSync("latest", ignoreBackoff = true) },
            )
            assertEquals(200, flushCode)
            val flushJson = JSONObject(flushBody)
            assertEquals(1, flushJson.getInt("enqueued"))
            assertEquals("invalid_endpoint", flushJson.getString("skippedReason"))

            val outboxItemFile = File(env.filesDir, "otlp-outbox/${session.sessionId}.json")
            assertTrue("Expected enqueued OTLP outbox file", outboxItemFile.isFile)
            val outboxItemText = outboxItemFile.readText(Charsets.UTF_8)
            assertTrue("OTLP outbox payload must include drained event", outboxItemText.contains("DRAIN_OTLP_FLUSH"))
        } finally {
            telemetry?.let {
                runCatching { it.store.endSession("test_done") }
                runCatching { writerExecutorOf(it).shutdownNow() }
            }
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun awaitPendingWrites_isReEntrantSafeFromWriterThreadAndRespectsBoundsAndShutdown() {
        val dir = Files.createTempDirectory("kucode-tm-reentrant").toFile()
        var telemetry: SessionTelemetryManager? = null
        val releaseBlocker = CountDownLatch(1)
        try {
            val env = createStubContext(dir)
            val tm = instantiateTelemetryManager(env.context)
            telemetry = tm
            val session = tm.store.startSession(pid = 9402, env = sampleEnv())
            assertEquals(session.sessionId, JSONObject(tm.listSessionsJson()).getString("currentSessionId"))
            val writer = writerExecutorOf(tm)

            // 1. Bounded timeout returns false when writer is blocked longer than timeoutMs
            val blockerStarted = CountDownLatch(1)
            writer.execute {
                blockerStarted.countDown()
                releaseBlocker.await(5, TimeUnit.SECONDS)
            }
            assertTrue(blockerStarted.await(5, TimeUnit.SECONDS))
            assertFalse("Bounded awaitPendingWrites must return false on timeout", tm.awaitPendingWrites(timeoutMs = 25L))
            releaseBlocker.countDown()
            assertTrue("awaitPendingWrites must succeed once writer drains", tm.awaitPendingWrites(timeoutMs = 2_000L))

            // 2. Re-entrant calls from inside kucode-telemetry-writer never self-deadlock
            val exportDir = File(dir, "reentrant-exports").apply { mkdirs() }
            val reentrantDone = CountDownLatch(1)
            val reentrantElapsedMs = AtomicReference(-1L)
            val reentrantBarrierOk = AtomicBoolean(false)
            val reentrantError = AtomicReference<Throwable?>()

            writer.execute {
                val t0 = System.nanoTime()
                try {
                    // Queue another write behind the current writer task; re-entrancy guard must
                    // prevent waiting for a task behind ourselves on the single-threaded executor.
                    tm.recordClientEvent("INFO", "tm.reentrant", "QUEUED_BEHIND_SELF")
                    val barrierOk = tm.awaitPendingWrites(timeoutMs = 2_000L)
                    reentrantBarrierOk.set(barrierOk)
                    assertEquals(session.sessionId, JSONObject(tm.listSessionsJson()).getString("currentSessionId"))
                    assertEquals(1, tm.listSessionSummaries().size)
                    assertNotNull(tm.renderSessionBundle("latest", "json"))
                    assertNotNull(tm.exportSessionBundle("latest", exportDir, "json"))
                    assertEquals(200, tm.flushOtlpOutboxSync("latest", ignoreBackoff = true).first)
                } catch (t: Throwable) {
                    reentrantError.set(t)
                } finally {
                    reentrantElapsedMs.set((System.nanoTime() - t0) / 1_000_000L)
                    reentrantDone.countDown()
                }
            }

            assertTrue("Re-entrant writer-thread execution must complete without deadlock", reentrantDone.await(5, TimeUnit.SECONDS))
            reentrantError.get()?.let { throw it }
            assertTrue(reentrantBarrierOk.get())
            assertTrue(
                "Re-entrant calls must not wait for 2000ms barrier timeout (took ${reentrantElapsedMs.get()}ms)",
                reentrantElapsedMs.get() < 1_000L,
            )
            assertTrue(tm.awaitPendingWrites(timeoutMs = 2_000L))
            assertTrue(tm.renderSessionBundle("latest", "json")!!.contains("QUEUED_BEHIND_SELF"))

            // 3. Shutdown executor returns true immediately without throwing RejectedExecutionException
            writer.shutdownNow()
            assertTrue(tm.awaitPendingWrites(timeoutMs = 2_000L))
        } finally {
            releaseBlocker.countDown()
            telemetry?.let {
                runCatching { it.store.endSession("test_done") }
                runCatching { writerExecutorOf(it).shutdownNow() }
            }
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun interruptFlagIsRestoredAndSnapshotRemainsLockFreeWhenWriterBlocked() {
        val dir = Files.createTempDirectory("kucode-tm-int-snap").toFile()
        var telemetry: SessionTelemetryManager? = null
        val releaseBlocker = CountDownLatch(1)
        try {
            val env = createStubContext(dir)
            val tm = instantiateTelemetryManager(env.context)
            telemetry = tm
            val session = tm.store.startSession(pid = 9403, env = sampleEnv())

            // 1. Pre-interrupted thread calling listSessionsJson() (covers awaitInitialReconcile + awaitPendingWrites)
            Thread.currentThread().interrupt()
            val interruptedRead = JSONObject(tm.listSessionsJson())
            assertTrue(
                "Interrupt flag must remain set after interrupted listSessionsJson()",
                Thread.interrupted(),
            )
            assertEquals(session.sessionId, interruptedRead.getString("currentSessionId"))

            // 2. Pre-interrupted thread calling awaitPendingWrites() directly returns false and restores flag
            Thread.currentThread().interrupt()
            val directBarrierResult = tm.awaitPendingWrites(timeoutMs = 2_000L)
            assertTrue(
                "Interrupt flag must be restored by awaitPendingWrites()",
                Thread.interrupted(),
            )
            assertFalse(directBarrierResult)

            // 3. While writerExecutor is blocked:
            //    (a) listSessionsSnapshotJson() returns immediately without waiting for writerExecutor
            //    (b) another thread blocked inside awaitPendingWrites() restores its interrupt flag when interrupted mid-wait
            val writer = writerExecutorOf(tm)
            val blockerStarted = CountDownLatch(1)
            writer.execute {
                blockerStarted.countDown()
                releaseBlocker.await(5, TimeUnit.SECONDS)
            }
            assertTrue(blockerStarted.await(5, TimeUnit.SECONDS))

            tm.recordClientEvent("ERROR", "tm.snapshot", "BLOCKED_ON_WRITER")
            val t0 = System.nanoTime()
            val snapshotRaw = tm.listSessionsSnapshotJson()
            val snapshotElapsedMs = (System.nanoTime() - t0) / 1_000_000L
            assertTrue(
                "listSessionsSnapshotJson() must remain lock-free while writer is blocked (took ${snapshotElapsedMs}ms)",
                snapshotElapsedMs < 250L,
            )
            val snapshotJson = JSONObject(snapshotRaw)
            assertEquals(session.sessionId, snapshotJson.getString("currentSessionId"))
            assertEquals(0, snapshotJson.getJSONArray("sessions").getJSONObject(0).getInt("errorCount"))

            val waitingStarted = CountDownLatch(1)
            val waitingDone = CountDownLatch(1)
            val midWaitBarrierResult = AtomicBoolean(true)
            val midWaitFlagRestored = AtomicBoolean(false)
            val waiterThread = Thread({
                try {
                    waitingStarted.countDown()
                    midWaitBarrierResult.set(tm.awaitPendingWrites(timeoutMs = 2_000L))
                    midWaitFlagRestored.set(Thread.currentThread().isInterrupted)
                } finally {
                    Thread.interrupted()
                    waitingDone.countDown()
                }
            }, "test-midwait-interrupt").apply {
                isDaemon = true
                start()
            }

            assertTrue(waitingStarted.await(5, TimeUnit.SECONDS))
            Thread.sleep(30)
            waiterThread.interrupt()
            assertTrue(waitingDone.await(5, TimeUnit.SECONDS))
            waiterThread.join(1_000)
            assertFalse("Mid-wait interrupted awaitPendingWrites() must return false", midWaitBarrierResult.get())
            assertTrue("Mid-wait interrupted awaitPendingWrites() must restore interrupt flag", midWaitFlagRestored.get())
        } finally {
            releaseBlocker.countDown()
            Thread.interrupted()
            telemetry?.let {
                runCatching { it.store.endSession("test_done") }
                runCatching { writerExecutorOf(it).shutdownNow() }
            }
            deleteTreeNoFollow(dir)
        }
    }
}
