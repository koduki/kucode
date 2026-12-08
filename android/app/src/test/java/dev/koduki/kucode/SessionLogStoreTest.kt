package dev.koduki.kucode

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class SessionLogStoreTest {

    @After
    fun tearDown() {
        LogRedactor.clearDynamicSecrets()
    }

    private fun sampleEnv() = SessionLogStore.SessionEnvMetadata(
        appVersion = "0.7.0-debug (code=7, targetSdk=35)",
        packageName = "dev.koduki.kucode.debug",
        deviceSummary = "XREAL Android XR Puck (axrpuck)",
        androidSummary = "14 (API 34)",
        webviewVersion = "com.google.android.webview 157.0.8103.50",
        pageSize = "4096B (4KB)",
        xrSpatialSupported = true,
        hasAllFilesAccess = true,
        notificationsEnabled = true,
        batteryOptIgnored = true,
    )

    @Test
    fun recordsCleanLifecycleBenignNoiseMetricsSublogsAndExportsAiBundle() {
        val dir = Files.createTempDirectory("kucode-session-clean").toFile()
        var nowMs = 1_760_000_000_000L
        try {
            val store = SessionLogStore(
                diagnosticsRootDir = File(dir, "diagnostics"),
                clockMs = { nowMs },
            )
            val started = store.startSession(pid = 1001, env = sampleEnv())
            assertTrue(started.isCurrentSession)
            assertEquals(SessionLogStore.SessionStatus.RUNNING, started.status)

            nowMs += 500
            // Known benign messages must NOT count as real errors
            store.recordEvent(
                SessionLogStore.EventLevel.ERROR,
                "openvscode.stdout",
                "Error: Unable to retrieve mac address (unexpected format)",
            )
            store.recordEvent(
                SessionLogStore.EventLevel.ERROR,
                "openvscode.stdout",
                "File not found: /opt/openvscode-server/node_modules/vsda/rust/web/vsda_bg.wasm",
            )

            nowMs += 1000
            store.updateSessionState(
                runtimeState = "READY",
                editorPort = 18765,
                adminPort = 38689,
                activeView = "EDITOR",
                windowFocus = true,
                incrementExternalUrl = true,
            )
            store.recordEvent(
                SessionLogStore.EventLevel.INFO,
                "android.intent",
                "Opened external browser -> https://github.com/login/device?tkn=my_secret_token_12345",
            )
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs,
                    trigger = "server_ready",
                    availMemMb = 7500,
                    totalMemMb = 15519,
                    pssMb = 182,
                    hostCpuTimeMs = 4321,
                    jvmHeapUsedMb = 24,
                    jvmHeapMaxMb = 256,
                    nativeHeapMb = 44,
                    openFds = 88,
                    threadCount = 26,
                    freeDiskMb = 416000,
                    thermalStatus = "NONE",
                    batteryPct = 85,
                    isCharging = true,
                    networkSummary = "WIFI(ok,dns=1)",
                    runtimeState = "READY",
                    serverAlive = true,
                    activeView = "EDITOR",
                    windowFocus = true,
                ),
            )
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs + 100,
                    trigger = "cpu_unknown_check",
                    hostCpuTimeMs = -1L,
                ),
            )

            // Fake openvscode-server internal file logs
            val vscodeData = File(dir, "vscode-data")
            val runLogs = File(vscodeData, "data/logs/20261124T004800")
            File(runLogs, "exthost1").mkdirs()
            File(runLogs, "ptyhost.log").writeText("[ptyhost] spawned /bin/bash (cols=80, rows=24)\n")
            File(runLogs, "exthost1/exthost.log").writeText("[exthost] kucode-tools activated cleanly\n")
            store.harvestOpenVsCodeSubLogs(vscodeData)

            nowMs += 3000
            store.endSession(reason = "MainActivity finished normally", abnormal = false, exitCategory = "CLEAN")
            assertNull(store.currentSessionId())

            val sessions = store.listSessions()
            assertEquals(1, sessions.size)
            val fin = sessions.single()
            assertEquals(SessionLogStore.SessionStatus.ENDED_CLEANLY, fin.status)
            assertEquals("CLEAN", fin.exitCategory)
            assertEquals(0, fin.errorCount)
            assertEquals(2, fin.benignNoiseCount)
            assertEquals(1, fin.externalUrlCount)

            val aiReport = store.renderSessionBundle("latest", "ai")!!
            assertTrue(aiReport.contains("# KuCode AI セッション診断バンドル"))
            assertTrue(aiReport.contains("knownBenignFiltered=2"))
            assertTrue(aiReport.contains("WIFI(ok,dns=1)"))
            assertTrue(aiReport.contains("| 4321 |"))
            assertTrue(aiReport.contains("| unknown |"))
            assertTrue(aiReport.contains("[ptyhost] spawned /bin/bash"))
            assertTrue(aiReport.contains("[exthost] kucode-tools activated cleanly"))
            assertFalse("Query token must be redacted", aiReport.contains("my_secret_token_12345"))

            val jsonBundle = JSONObject(store.renderSessionBundle(fin.sessionId, "json")!!)
            assertEquals(fin.sessionId, jsonBundle.getJSONObject("meta").getString("sessionId"))
            assertEquals(2, jsonBundle.getJSONArray("metrics").length())
            assertEquals(4321L, jsonBundle.getJSONArray("metrics").getJSONObject(0).getLong("hostCpuTimeMs"))
            assertEquals(-1L, jsonBundle.getJSONArray("metrics").getJSONObject(1).getLong("hostCpuTimeMs"))

            val exported = store.exportSessionBundleToDirectory("latest", File(dir, "exports"))
            assertNotNull(exported)
            assertTrue(exported!!.isFile)
            assertTrue(exported.readText().contains(fin.sessionId))
        } finally {
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun reconcilesSuddenAbnormalProcessKillsWithApplicationExitInfoAndUncaughtCrashes() {
        val dir = Files.createTempDirectory("kucode-session-abnormal").toFile()
        val diagDir = File(dir, "diagnostics")
        var nowMs = 1_760_000_100_000L
        try {
            // 1. Session 1 starts and enters READY, then process dies suddenly (no endSession called!)
            val store1 = SessionLogStore(diagnosticsRootDir = diagDir, clockMs = { nowMs })
            val s1 = store1.startSession(pid = 4242, env = sampleEnv())
            nowMs += 2_000
            store1.updateSessionState(runtimeState = "READY", editorPort = 18765, activeView = "EDITOR")
            store1.recordEvent(SessionLogStore.EventLevel.WARN, "android.memory", "onTrimMemory: RUNNING_CRITICAL (15)")

            // 2. Next app launch (store2, pid=5000) reconciles Session 1 against OS ApplicationExitInfo (ANR)
            nowMs += 10_000
            val store2 = SessionLogStore(diagnosticsRootDir = diagDir, clockMs = { nowMs })
            val reconciled = store2.reconcileUnfinishedSessions(
                currentPid = 5000,
                exitRecords = listOf(
                    SessionLogStore.OsProcessExitRecord(
                        pid = 4242,
                        timestampMs = nowMs - 1_000,
                        reasonCode = 6,
                        reasonName = "REASON_ANR",
                        status = 0,
                        importance = 100,
                        importanceName = "FOREGROUND",
                        pssMb = 412,
                        rssMb = 590,
                        description = "Input dispatching timed out",
                        traceSnippet = "\"main\" prio=5 tid=1 Blocked\n  at dev.koduki.kucode.Sample.block(Sample.kt:12)",
                    ),
                ),
            )
            assertEquals(1, reconciled.size)
            assertEquals(s1.sessionId, reconciled.single().sessionId)
            assertEquals(SessionLogStore.SessionStatus.ENDED_ABNORMALLY, reconciled.single().status)
            assertEquals("ANR", reconciled.single().exitCategory)
            assertTrue(store2.previousAbnormalReportFile.isFile)

            // Start Session 2 and verify `prev` & `prev-abnormal` resolve to Session 1
            nowMs += 1_000
            val s2 = store2.startSession(pid = 5000, env = sampleEnv())
            assertEquals(s1.sessionId, store2.resolveSessionSummary("prev")?.sessionId)
            assertEquals(s1.sessionId, store2.resolveSessionSummary("prev-abnormal")?.sessionId)

            val prevAiReport = store2.renderSessionBundle("prev-abnormal", "ai")!!
            assertTrue(prevAiReport.contains("REASON_ANR"))
            assertTrue(prevAiReport.contains("onTrimMemory: RUNNING_CRITICAL"))
            assertTrue(prevAiReport.contains("\"main\" prio=5 tid=1 Blocked"))

            // 3. Simulate uncaught JVM exception in Session 2
            nowMs += 2_000
            store2.recordUncaughtCrash(
                threadName = "RenderWorker",
                throwable = IllegalStateException("Simulated fatal crash with token ghp_1234567890abcdefghijklmnop"),
            )
            val s2AfterCrash = store2.resolveSessionSummary(s2.sessionId)!!
            assertEquals(SessionLogStore.SessionStatus.ENDED_ABNORMALLY, s2AfterCrash.status)
            assertEquals("CRASH_JVM", s2AfterCrash.exitCategory)

            val crashReport = store2.renderSessionBundle(s2.sessionId, "ai")!!
            assertTrue(crashReport.contains("Uncaught JVM Exception (thread=RenderWorker)"))
            assertTrue(crashReport.contains("IllegalStateException"))
            assertFalse("GitHub token inside exception message must be redacted", crashReport.contains("ghp_1234567890"))
        } finally {
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun preservesBootHeadEarlyAlertsAndRecentTailAcrossRotationAndPrunesOldSessions() {
        val dir = Files.createTempDirectory("kucode-session-rotate").toFile()
        var nowMs = 1_760_000_500_000L
        try {
            val store = SessionLogStore(
                diagnosticsRootDir = File(dir, "diagnostics"),
                maxStoredSessions = 3,
                maxHeadEvents = 5,
                maxTailBytes = 1_200L,
                clockMs = { nowMs++ },
            )

            val s1 = store.startSession(pid = 10, env = sampleEnv())
            store.recordEvent(SessionLogStore.EventLevel.INFO, "boot", "HEAD_MARKER_BOOT_1")
            // Early error after head window must survive tail rotation via events.alerts.jsonl
            repeat(6) { idx ->
                store.recordEvent(SessionLogStore.EventLevel.INFO, "init", "init-step-$idx")
            }
            store.recordEvent(SessionLogStore.EventLevel.ERROR, "early.subsystem", "EARLY_CRITICAL_ERROR_SURVIVES")
            repeat(60) { idx ->
                store.recordEvent(SessionLogStore.EventLevel.INFO, "noisy", "routine-log-entry-number-$idx-" + "x".repeat(40))
            }
            store.recordEvent(SessionLogStore.EventLevel.INFO, "shutdown", "FINAL_TAIL_MARKER_99")
            store.endSession("done")

            val report = store.renderSessionBundle(s1.sessionId, "ai")!!
            assertTrue("Boot head event must survive rotation", report.contains("HEAD_MARKER_BOOT_1"))
            assertTrue("Early error must survive rotation in alerts digest", report.contains("EARLY_CRITICAL_ERROR_SURVIVES"))
            assertTrue("Latest tail event must be present", report.contains("FINAL_TAIL_MARKER_99"))
            assertTrue("Middle omission marker should explain rotation", report.contains("omitted"))

            // Create 3 more sessions; maxStoredSessions=3 must prune oldest completed session(s)
            nowMs += 5_000
            store.startSession(pid = 11, env = sampleEnv()); store.endSession("done-2")
            nowMs += 5_000
            store.startSession(pid = 12, env = sampleEnv()); store.endSession("done-3")
            nowMs += 5_000
            val active4 = store.startSession(pid = 13, env = sampleEnv())

            val remaining = store.listSessions()
            assertEquals(3, remaining.size)
            assertEquals(active4.sessionId, remaining.first().sessionId)
            assertFalse("Oldest session should be pruned", remaining.any { it.sessionId == s1.sessionId })
            store.endSession("done-4")
        } finally {
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun filterAndClassifyLogcatLine_capturesWarningsErrorsAndChromiumInfoWithoutSelfLoops() {
        assertNull(SessionTelemetryManager.filterAndClassifyLogcatLine("--------- beginning of main"))
        assertNull(SessionTelemetryManager.filterAndClassifyLogcatLine("11-24 00:33:21.100 D/SomeNoisyTag( 1234): verbose chatter"))
        assertNull(SessionTelemetryManager.filterAndClassifyLogcatLine("11-24 00:33:21.100 E/KuCodeSession( 1234): internal self tag"))

        val chromiumInfo = SessionTelemetryManager.filterAndClassifyLogcatLine(
            "11-24 00:33:22.250 I/cr_Ime( 4812): ImeAdapter focused node updated",
        )
        assertNotNull(chromiumInfo)
        assertEquals(SessionLogStore.EventLevel.INFO, chromiumInfo!!.first)
        assertTrue(chromiumInfo.second.contains("cr_Ime"))

        val glError = SessionTelemetryManager.filterAndClassifyLogcatLine(
            "11-24 00:33:25.901 E/chromium( 4812): [ERROR:gl_surface_egl.cc(812)] EGL driver error",
        )
        assertNotNull(glError)
        assertEquals(SessionLogStore.EventLevel.ERROR, glError!!.first)
    }

    @Test
    fun filtersXrealBenignNoiseHarvestsUserLogsHandlesOomAndPreventsPidReuseDoubleAttribution() {
        val dir = Files.createTempDirectory("kucode-session-v090").toFile()
        var nowMs = 1_760_001_000_000L
        try {
            val diagDir = File(dir, "diagnostics")
            val store = SessionLogStore(diagnosticsRootDir = diagDir, clockMs = { nowMs })
            val s1 = store.startSession(pid = 7777, env = sampleEnv())

            // 1. All 5 XREAL Puck benign noise patterns must be filtered out of error/warn counts
            store.recordEvent(SessionLogStore.EventLevel.WARN, "logcat", "W/WindowOnBackDispatcher: sendCancelIfRunning: isInProgress=false")
            store.recordEvent(SessionLogStore.EventLevel.ERROR, "logcat", "E/OpenGLRenderer: Unable to match the desired swap behavior.")
            store.recordEvent(SessionLogStore.EventLevel.ERROR, "webview.console.editor", "ResizeObserver loop completed with undelivered notifications.")
            store.recordEvent(SessionLogStore.EventLevel.WARN, "webview.console.editor", "Failed to load addon-ligatures")
            store.recordEvent(SessionLogStore.EventLevel.ERROR, "webview.console.editor", "[DEP0040] DeprecationWarning: The punycode module is deprecated.")

            // 2. Harvest OpenVSCode sub-logs from real `--user-data-dir` path `user/logs/<timestamp>/`
            val vscodeData = File(dir, "vscode-data")
            val userRunLogs = File(vscodeData, "user/logs/20261124T050000")
            File(userRunLogs, "exthost1").mkdirs()
            File(userRunLogs, "remoteagent.log").writeText("[remoteagent] listening on 18765\n")
            File(userRunLogs, "remoteexthost.log").writeText("[remoteexthost] loaded kucode-tools\n")
            File(userRunLogs, "exthost1/exthost.log").writeText("[exthost1] acp ready\n")
            store.harvestOpenVsCodeSubLogs(vscodeData)

            val summary1 = store.resolveSessionSummary(s1.sessionId)!!
            assertEquals(0, summary1.errorCount)
            assertEquals(0, summary1.warnCount)
            assertEquals(5, summary1.benignNoiseCount)

            val ai1 = store.renderSessionBundle(s1.sessionId, "ai")!!
            assertTrue(ai1.contains("[remoteagent] listening on 18765"))
            assertTrue(ai1.contains("[remoteexthost] loaded kucode-tools"))
            assertTrue(ai1.contains("[exthost1] acp ready"))
            assertTrue(ai1.contains("knownBenignFiltered=5"))

            // 3. OOM uncaught crash takes fast path (`CRASH_JVM_OOM`) without crashing
            store.recordUncaughtCrash("WorkerThread", OutOfMemoryError("Java heap space"))
            val afterOom = store.resolveSessionSummary(s1.sessionId)!!
            assertEquals(SessionLogStore.SessionStatus.ENDED_ABNORMALLY, afterOom.status)
            assertEquals("CRASH_JVM_OOM", afterOom.exitCategory)

            // 4. PID reuse: two unfinished sessions with the SAME pid must NOT both claim one OsProcessExitRecord
            nowMs += 10_000L
            val storeA = SessionLogStore(diagnosticsRootDir = diagDir, clockMs = { nowMs })
            val stale1 = storeA.startSession(pid = 8888, env = sampleEnv())
            nowMs += 20_000L
            val storeB = SessionLogStore(diagnosticsRootDir = diagDir, clockMs = { nowMs })
            val stale2 = storeB.startSession(pid = 8888, env = sampleEnv())

            nowMs += 5_000L
            val storeC = SessionLogStore(diagnosticsRootDir = diagDir, clockMs = { nowMs })
            val largeTrace = "HEAD_THREAD_MAIN\n" + ("  at frame.line(File.kt:1)\n".repeat(4000)) + "TAIL_END"
            val reconciled = storeC.reconcileUnfinishedSessions(
                currentPid = 9999,
                exitRecords = listOf(
                    SessionLogStore.OsProcessExitRecord(
                        pid = 8888,
                        timestampMs = nowMs - 1_000L,
                        reasonCode = 6,
                        reasonName = "REASON_ANR",
                        status = 0,
                        importance = 100,
                        importanceName = "FOREGROUND",
                        pssMb = 300,
                        rssMb = 400,
                        description = "ANR on second session",
                        traceSnippet = largeTrace,
                    ),
                ),
            )
            assertEquals(2, reconciled.size)
            val byId = reconciled.associateBy { it.sessionId }
            assertEquals("OS_RECLAIMED_IDLE", byId.getValue(stale1.sessionId).exitCategory)
            assertEquals("ANR", byId.getValue(stale2.sessionId).exitCategory)

            // 5. Large ANR trace must preserve the HEAD (`HEAD_THREAD_MAIN`), not only the tail
            val anrReport = storeC.renderSessionBundle(stale2.sessionId, "ai")!!
            assertTrue("ANR trace head must be preserved", anrReport.contains("HEAD_THREAD_MAIN"))
        } finally {
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun classifiesWebViewAndOpenVsCodeBenignPatternsAndKeepsRealAlerts() {
        val benignMessages = listOf(
            "Long running operations during shutdown are unsupported in the web",
            "Error with Permissions-Policy header: Unrecognized feature: 'usb'.",
            "Error with Permissions-Policy header: Unrecognized feature: 'serial'.",
            "Error with Permissions-Policy header: Unrecognized feature: 'hid'.",
            "Error with Permissions-Policy header: Unrecognized feature: 'local-network-access'.",
            "An iframe which has both allow-scripts and allow-same-origin for its sandbox attribute can escape its sandboxing.",
            "The web worker extension host is started in a same-origin iframe.",
            "toggleFullScreen(): requestFullscreen failed: TypeError",
        )
        for (msg in benignMessages) {
            val reason = SessionLogStore.classifyBenignReason(msg)
            assertNotNull("Expected benign classification for: $msg", reason)
            assertTrue("Expected 'benign: ' prefix, got: $reason", reason!!.startsWith("benign: "))
        }

        val realAlerts = listOf(
            "[unhandledrejection] [object Event]",
            "Error: Unable to read file 'vscode-remote://127.0.0.1:18766/workspace/.vscode/settings.json' (Canceled: Canceled)",
            "Applying inline style violates the following Content Security Policy directive 'style-src'",
            "An unknown error occurred. Please consult the log for more details.",
        )
        for (msg in realAlerts) {
            assertNull("Expected null (alert) for: $msg", SessionLogStore.classifyBenignReason(msg))
        }
    }

    @Test
    fun readGuestProcessStats_scansDescendantsHandlesParensPageSizeAndExcludesHostPid() {
        val dir = Files.createTempDirectory("kucode-guest-proc").toFile()
        try {
            val procDir = File(dir, "proc").apply { mkdirs() }
            fun writeStat(pid: Int, comm: String, ppid: Int, rssPages: Long) {
                val rest = Array(50) { "0" }
                rest[0] = "S"
                rest[1] = ppid.toString()
                rest[21] = rssPages.toString()
                val pidDir = File(procDir, pid.toString()).apply { mkdirs() }
                File(pidDir, "stat").writeText("$pid ($comm) ${rest.joinToString(" ")}", Charsets.UTF_8)
            }
            writeStat(pid = 50, comm = "libproot.so", ppid = 1, rssPages = 100L)
            writeStat(pid = 60, comm = "node (ext host 2)", ppid = 50, rssPages = 412L)
            writeStat(pid = 61, comm = "bash child", ppid = 60, rssPages = 512L)
            writeStat(pid = 62, comm = "kucode host", ppid = 50, rssPages = 9999L)
            writeStat(pid = 99, comm = "other uid", ppid = 1, rssPages = 8888L)
            // Pid dir without readable stat file should be skipped gracefully
            File(procDir, "77").mkdirs()

            assertEquals(
                SessionTelemetryManager.GuestProcessStats(totalRssMb = 4L, processCount = 3),
                SessionTelemetryManager.readGuestProcessStats(
                    rootGuestPid = 50L,
                    procDir = procDir,
                    hostPid = 62,
                    pageSizeBytes = 4096L,
                ),
            )
            assertEquals(
                SessionTelemetryManager.GuestProcessStats(totalRssMb = 16L, processCount = 3),
                SessionTelemetryManager.readGuestProcessStats(
                    rootGuestPid = 50L,
                    procDir = procDir,
                    hostPid = 62,
                    pageSizeBytes = 16384L,
                ),
            )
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
                SessionTelemetryManager.readGuestProcessStats(rootGuestPid = 99999L, procDir = procDir),
            )
            assertEquals(
                SessionTelemetryManager.GuestProcessStats(-1L, -1),
                SessionTelemetryManager.readGuestProcessStats(rootGuestPid = 50L, procDir = File(dir, "missing")),
            )
        } finally {
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun thermalSamplingDirtyCheckFingerprintAndLogcatImeTrackerFilter() {
        assertFalse(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(1, "NONE"))
        assertTrue(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(3, "LIGHT"))
        assertFalse(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(3, "MODERATE"))
        assertFalse(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(6, "SEVERE"))
        assertTrue(SessionTelemetryManager.shouldSamplePssAndCheckRefresh(9, "CRITICAL"))

        assertFalse(SessionTelemetryManager.shouldRefreshAiReport(null, null))
        assertFalse(SessionTelemetryManager.shouldRefreshAiReport("fp1", "fp1"))
        assertTrue(SessionTelemetryManager.shouldRefreshAiReport("fp1", null))
        assertTrue(SessionTelemetryManager.shouldRefreshAiReport("fp2", "fp1"))

        assertNull(
            SessionTelemetryManager.filterAndClassifyLogcatLine(
                "11-24 00:33:21.100 I/ImeTracker( 4812): pkg:123: onRequestShow at ORIGIN_CLIENT",
            ),
        )
        assertNull(
            SessionTelemetryManager.filterAndClassifyLogcatLine(
                "11-24 00:33:21.200 I/ImeTracker( 4812): pkg:123: onRequestHide at ORIGIN_CLIENT",
            ),
        )
        assertEquals(
            SessionLogStore.EventLevel.WARN,
            SessionTelemetryManager.filterAndClassifyLogcatLine(
                "11-24 00:33:21.300 W/ImeTracker( 4812): onRequestShow timed out",
            )?.first,
        )
        assertEquals(
            SessionLogStore.EventLevel.INFO,
            SessionTelemetryManager.filterAndClassifyLogcatLine(
                "11-24 00:33:21.400 I/cr_Ime( 4812): focused",
            )?.first,
        )

        val dir = Files.createTempDirectory("kucode-fp-test").toFile()
        var nowMs = 1_760_900_000_000L
        try {
            val store = SessionLogStore(diagnosticsRootDir = File(dir, "diag"), clockMs = { nowMs })
            assertEquals("", store.currentActivityFingerprint())
            store.startSession(pid = 1001, env = sampleEnv())
            store.updateSessionState(runtimeState = "READY")
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs,
                    trigger = "server_ready",
                    thermalStatus = "NONE",
                    serverAlive = true,
                ),
            )
            val baseFp = store.currentActivityFingerprint()

            nowMs += 1_000L
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs,
                    trigger = "periodic_1m",
                    thermalStatus = "LIGHT",
                    serverAlive = true,
                ),
            )
            assertEquals(baseFp, store.currentActivityFingerprint())

            store.recordEvent(SessionLogStore.EventLevel.INFO, "test", "event")
            val eventFp = store.currentActivityFingerprint()
            assertNotEquals(baseFp, eventFp)

            val sp = store.startSpan("test.span", startMs = nowMs)!!
            val spanFp = store.currentActivityFingerprint()
            assertNotEquals(eventFp, spanFp)
            store.endSpan(sp.spanId, endMs = nowMs + 50L)
            assertNotEquals(spanFp, store.currentActivityFingerprint())
        } finally {
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun fiveRealDeviceBenignRulesRepresentativeMetricsAndSection6SpansSummary() {
        val benignCases = listOf(
            "W/ActivityThread(100): Not starting debugger since process cannot load the jdwp agent.",
            "W/AudioCapabilities(100): Unsupported mime audio/ac4",
            "W/VideoCapabilities(100): Unsupported mime video/x-vnd.on2.vp8",
            "W/System(100): ClassLoader referenced unknown path: /system/framework/tcmclient.jar",
            "W/ziparchive(100): Unable to open '/system/framework/QXPerformance.dm': No such file",
            "W/ziparchive(100): Unable to open '/system/framework/tcmiface.dm': No such file",
            "W/cr_media(100): BLUETOOTH_CONNECT permission is missing.",
            "W/cr_media(100): Requires BLUETOOTH permission",
            "E/InputEventReceiver(100): Attempted to finish an input event but the input event receiver has already been disposed.",
            "W/VRI[PopupWindow:1234](100): Dropping event due to root view being removed",
        )
        for (msg in benignCases) {
            val reason = SessionLogStore.classifyBenignReason(msg)
            assertNotNull("Expected benign for: $msg", reason)
            assertTrue(reason!!.startsWith("benign: "))
        }

        // Edge cases for selectRepresentativeMetrics
        assertEquals(emptyList<SessionLogStore.MetricSnapshot>(), SessionLogStore.selectRepresentativeMetrics(emptyList(), 5))
        val small = listOf(SessionLogStore.MetricSnapshot(timestampMs = 1L, trigger = "only"))
        assertEquals(1, SessionLogStore.selectRepresentativeMetrics(small, 1).size)
        assertEquals(0, SessionLogStore.selectRepresentativeMetrics(small, 0).size)

        val baseTs = 1_760_950_000_000L
        val all = (0 until 30).map { i ->
            when (i) {
                0 -> SessionLogStore.MetricSnapshot(timestampMs = baseTs + i * 1000L, offsetMs = i * 1000L, trigger = "startup", serverAlive = true)
                5 -> SessionLogStore.MetricSnapshot(timestampMs = baseTs + i * 1000L, offsetMs = i * 1000L, trigger = "manual", serverAlive = true)
                12 -> SessionLogStore.MetricSnapshot(timestampMs = baseTs + i * 1000L, offsetMs = i * 1000L, trigger = "periodic_sample", lowMemory = true, serverAlive = true)
                18 -> SessionLogStore.MetricSnapshot(timestampMs = baseTs + i * 1000L, offsetMs = i * 1000L, trigger = "periodic_sample", thermalStatus = "MODERATE", serverAlive = false)
                29 -> SessionLogStore.MetricSnapshot(timestampMs = baseTs + i * 1000L, offsetMs = i * 1000L, trigger = "shutdown", thermalStatus = "MODERATE", serverAlive = false)
                else -> SessionLogStore.MetricSnapshot(timestampMs = baseTs + i * 1000L, offsetMs = i * 1000L, trigger = "periodic_sample", thermalStatus = if (i > 18) "MODERATE" else "NONE", serverAlive = i < 18)
            }
        }
        val selected = SessionLogStore.selectRepresentativeMetrics(all, maxRows = 8)
        assertTrue(selected.size in 5..8)
        assertEquals(selected.map { it.offsetMs }.sorted().distinct(), selected.map { it.offsetMs })
        for (req in listOf(0L, 5_000L, 12_000L, 18_000L, 29_000L)) {
            assertTrue(selected.any { it.offsetMs == req })
        }

        val dir = Files.createTempDirectory("kucode-sec6-unit").toFile()
        var nowMs = 1_760_960_000_000L
        try {
            val store = SessionLogStore(diagnosticsRootDir = File(dir, "diag"), clockMs = { nowMs })
            val session = store.startSession(pid = 2002, env = sampleEnv())
            val secret = "ghp_" + "99887766554433221100aabbcc"
            store.recordSpan(
                name = "unit.step",
                startMs = nowMs + 10L,
                endMs = nowMs + 210L,
                status = SessionLogStore.SpanStatus.ERROR,
                statusMessage = "fail key=$secret",
            )
            store.recordMetric(
                SessionLogStore.MetricSnapshot(
                    timestampMs = nowMs + 20L,
                    trigger = "guest_sample",
                    guestRssMb = 123L,
                    guestProcessCount = 4,
                    runtimeState = "READY",
                    serverAlive = true,
                ),
            )
            store.endSession("done")

            val report = store.renderSessionBundle(session.sessionId, "ai")!!
            assertTrue(report.contains("## 6. スパン要約 (Spans Summary)"))
            val sec6 = report.substring(report.indexOf("## 6. スパン要約 (Spans Summary)"))
            assertTrue(sec6.contains("unit.step"))
            assertTrue(sec6.contains("200"))
            assertFalse(sec6.contains(secret))

            val row = report.lines().first { it.startsWith("| +") && it.contains("guest_sample") }
            assertTrue(row.contains("123MB(4)"))

            val otlp = OtlpJsonSerializer.serializeSession(store, session.sessionId)!!
            val metricsStr = otlp.metricsJson!!.toString()
            assertTrue(metricsStr.contains("kucode.guest.rss_mb"))
            assertTrue(metricsStr.contains("kucode.guest.process_count"))
        } finally {
            deleteTreeNoFollow(dir)
        }
    }

    @Test
    fun classifyBenignReasonFiltersChromiumSeedAndXrOpenGlDataspaceNotices() {
        assertNotNull(
            SessionLogStore.classifyBenignReason(
                "E/chromium: [1209/065403.157064:ERROR:android_webview/browser/variations/variations_seed_loader.cc:36] Seed missing signature.",
            ),
        )
        assertNotNull(
            SessionLogStore.classifyBenignReason("W/OpenGLRenderer: Unknown dataspace 0"),
        )
        assertNull(
            SessionLogStore.classifyBenignReason("E/AndroidRuntime: FATAL EXCEPTION: main"),
        )
    }
}
