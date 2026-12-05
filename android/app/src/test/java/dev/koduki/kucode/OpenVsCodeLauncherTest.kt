package dev.koduki.kucode

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.experimental.categories.Category
import java.io.BufferedReader
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

@Category(MediumTest::class)
class OpenVsCodeLauncherTest {

    @Test
    fun launch_retriesWithNoSeccompRedactsTokenAndWritesTokenFile() = runBlocking {
        val base = Files.createTempDirectory("xr-launcher-test").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val logs = CopyOnWriteArrayList<String>()
        val attempts = AtomicInteger(0)
        val seenSeccompFlags = CopyOnWriteArrayList<Boolean>()
        var launchedProcess: Process? = null
        try {
            val paths = testPaths(base)
            paths.vscodeDataDir.mkdirs()

            val launcher = OpenVsCodeLauncher(
                scope = scope,
                onLog = { logs.add(it) },
                tokenGenerator = { "super-secret-token-123" },
                portPicker = { 29876 },
                startupTimeoutMs = 3_000L,
                commandBuilder = { _, port, disableSeccomp, _, _ ->
                    seenSeccompFlags.add(disableSeccomp)
                    val attempt = attempts.incrementAndGet()
                    val script = if (attempt == 1) {
                        "echo 'seccomp blocked'; exit 159"
                    } else {
                        "echo 'Web UI available at http://localhost:$port/?tkn=super-secret-token-123'; sleep 30"
                    }
                    listOf("sh", "-c", script) to emptyMap()
                },
                healthChecker = { port, token -> port == 29876 && token == "super-secret-token-123" },
                orphanReclaimer = { _, _ -> false },
            )

            val result = launcher.launch(
                paths = paths,
                adminPort = 0,
                adminToken = "",
                initialDisableSeccomp = false,
                allowSeccompRetry = true,
            )

            assertTrue("Expected LaunchResult.Ready, got $result", result is OpenVsCodeLauncher.LaunchResult.Ready)
            val ready = result as OpenVsCodeLauncher.LaunchResult.Ready
            launchedProcess = ready.process
            assertEquals(29876, ready.port)
            assertEquals("super-secret-token-123", ready.token)
            assertTrue("Should have retried with disableSeccomp=true", ready.disableSeccomp)
            assertEquals(listOf(false, true), seenSeccompFlags.toList())
            assertEquals("super-secret-token-123", File(paths.vscodeDataDir, ".editor-token").readText())
            assertTrue(".server-pid should exist while server is running", paths.serverPidFile.isFile)
            assertTrue(logs.any { it.contains("[redacted]") })
            assertTrue("Token must never appear in plain text logs", logs.none { it.contains("super-secret-token-123") })
        } finally {
            launchedProcess?.let(::terminateServer)
            scope.cancel()
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun reclaimOrphanServerIfNeeded_killsMatchingKuCodeProcessAndSkipsUnrelatedCmdline() {
        val base = Files.createTempDirectory("xr-orphan-test").toFile()
        try {
            val paths = testPaths(base)
            paths.vscodeDataDir.mkdirs()

            // 1. Unrelated cmdline must NEVER be killed
            paths.serverPidFile.writeText("12345\n")
            val sentUnrelated = mutableListOf<Pair<Long, String>>()
            val reclaimedUnrelated = reclaimOrphanServerIfNeeded(
                paths = paths,
                preferredPort = 18765,
                isPortAvailable = { false },
                readProcCmdline = { "/system/bin/surfaceflinger" },
                sendSignal = { pid, sig -> sentUnrelated.add(pid to sig); true },
            )
            assertFalse(reclaimedUnrelated)
            assertTrue(sentUnrelated.isEmpty())

            // 2. Matching PRoot/openvscode cmdline gets SIGTERM and cleans up .server-pid
            var alive = true
            val sentMatching = mutableListOf<Pair<Long, String>>()
            val reclaimed = reclaimOrphanServerIfNeeded(
                paths = paths,
                preferredPort = 18765,
                isPortAvailable = { !alive },
                readProcCmdline = { if (alive) "/data/app/libproot.so -r ${paths.rootfsDir.absolutePath} openvscode-server" else null },
                sendSignal = { pid, sig ->
                    sentMatching.add(pid to sig)
                    if (sig == "TERM") alive = false
                    true
                },
            )
            assertTrue(reclaimed)
            assertEquals(listOf(12345L to "TERM"), sentMatching)
            assertFalse(paths.serverPidFile.exists())
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun reclaimOrphanServerIfNeeded_skipsAndDeletesSelfPid() {
        val selfPid = readSelfPid() ?: return
        val base = Files.createTempDirectory("xr-orphan-self-test").toFile()
        try {
            val paths = testPaths(base)
            paths.vscodeDataDir.mkdirs()
            paths.serverPidFile.writeText("$selfPid\n")
            val sent = mutableListOf<Pair<Long, String>>()

            val reclaimed = reclaimOrphanServerIfNeeded(
                paths = paths,
                preferredPort = 18765,
                isPortAvailable = { false },
                readProcCmdline = { "libproot.so openvscode-server" },
                sendSignal = { pid, sig -> sent.add(pid to sig); true },
            )
            assertFalse(reclaimed)
            assertTrue(sent.isEmpty())
            assertFalse(paths.serverPidFile.exists())
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun verifyEditorAccess_requires403ForAnonymousAnd200ForValidCookie() {
        val expectedToken = "tok-verify-999"
        ServerSocket(0, 8, InetAddress.getByName("127.0.0.1")).use { server ->
            val port = server.localPort
            val thread = Thread {
                repeat(4) {
                    val client = try {
                        server.accept()
                    } catch (_: Exception) {
                        return@Thread
                    }
                    client.use { s ->
                        val reader = BufferedReader(InputStreamReader(s.getInputStream()))
                        var cookie = ""
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                            if (line.lowercase().startsWith("cookie:")) {
                                cookie = line.substringAfter(':').trim()
                            }
                        }
                        val status = if (cookie == "vscode-tkn=$expectedToken") "200 OK" else "403 Forbidden"
                        val resp = "HTTP/1.1 $status\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                        s.getOutputStream().write(resp.toByteArray(Charsets.US_ASCII))
                        s.getOutputStream().flush()
                    }
                }
            }.apply {
                isDaemon = true
                start()
            }

            assertTrue(verifyEditorAccess(port, expectedToken))
            assertFalse(verifyEditorAccess(port, "wrong-token"))
            thread.join(2_000)
        }
    }

    @Test
    fun parseProcStatLine_parsesNestedParensAndRejectsMalformedOrMismatchedPid() {
        val line = "42 (node (v20) helper) S 10 42 42 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 98765 0 0\n"
        val parsed = parseProcStatLine(line, expectedPid = 42L)
        assertEquals(ProcStatInfo(pid = 42L, ppid = 10L, state = 'S', startTimeTicks = 98765L), parsed)
        assertNull(parseProcStatLine(line, expectedPid = 99L))
        assertNull(parseProcStatLine("(missing-pid) S 1 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 100"))
        assertNull(parseProcStatLine("42 (short) S 1 2 3"))
        assertNull(parseProcStatLine("42 (bad-ticks) S 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 notnum"))
    }

    @Test
    fun readSelfPidAndSnapshot_resolveSymlinkOrStatFallbackAndFilterZombies() {
        val procDir = Files.createTempDirectory("kucode-proc-snap").toFile()
        try {
            // Regular self/stat fallback
            val selfDir = File(procDir, "self").apply { mkdirs() }
            File(selfDir, "stat").writeText("777 (host-app) R 1\n")
            assertEquals(777L, readSelfPid(procDir))

            // Symlink self -> 888 takes precedence
            deleteTreeNoFollow(selfDir)
            File(procDir, "888").mkdirs()
            Files.createSymbolicLink(selfDir.toPath(), File(procDir, "888").toPath())
            assertEquals(888L, readSelfPid(procDir))

            writeStat(procDir, 100L, "sh", 'S', 888L, 1000L)
            writeStat(procDir, 101L, "zombie", 'Z', 100L, 1001L)
            writeStat(procDir, 102L, "dead", 'X', 100L, 1002L)
            writeStat(procDir, 103L, "wrongpid", 'S', 100L, 1003L, filePidOverride = 104L)
            File(procDir, "not-numeric").mkdirs()

            val snap = readProcStatSnapshot(procDir)
            assertEquals(setOf(100L), snap.keys)
        } finally {
            deleteTreeNoFollow(procDir)
        }
    }

    @Test
    fun collectDescendantTargets_handlesCyclesAndExcludesRootHostAndPid1() {
        val nodes = mapOf(
            1L to ProcStatInfo(1L, 0L, 'S', 1L),
            100L to ProcStatInfo(100L, 1L, 'S', 10L),
            200L to ProcStatInfo(200L, 100L, 'S', 20L),
            201L to ProcStatInfo(201L, 100L, 'S', 21L), // hostPid
            202L to ProcStatInfo(202L, 201L, 'S', 22L), // under hostPid -> ignored
            300L to ProcStatInfo(300L, 200L, 'S', 30L),
            // Cycle: 400 -> 401 -> 400 attached under 200
            400L to ProcStatInfo(400L, 200L, 'S', 40L),
            401L to ProcStatInfo(401L, 400L, 'S', 41L),
        )
        val targets = collectDescendantTargets(rootPid = 100L, nodes = nodes, hostPid = 201L)
        assertEquals(
            setOf(
                ProcTarget(200L, 20L),
                ProcTarget(300L, 30L),
                ProcTarget(400L, 40L),
                ProcTarget(401L, 41L),
            ),
            targets.toSet(),
        )
        assertTrue(collectDescendantTargets(1L, nodes, hostPid = 201L).isEmpty())
        assertTrue(collectDescendantTargets(201L, nodes, hostPid = 201L).isEmpty())
        assertTrue(collectDescendantTargets(999L, nodes, hostPid = 201L).isEmpty())
    }

    @Test
    fun terminateProcessTree_reapsReparentedAndNewlySpawnedWithPidReuseAndInterruptPreservation() {
        val procDir = Files.createTempDirectory("kucode-proc-tree").toFile()
        try {
            val hostPid = 900L
            writeStat(procDir, hostPid, "host", 'S', 1L, 50L)
            writeStat(procDir, 100L, "sh", 'S', hostPid, 1000L)
            writeStat(procDir, 200L, "child", 'S', 100L, 2000L)
            writeStat(procDir, 300L, "grandchild", 'S', 200L, 3000L)
            writeStat(procDir, 500L, "ephemeral", 'S', 100L, 5000L)

            val fakeProc = FakeTreeProcess(pidValue = 100L)
            val signals = CopyOnWriteArrayList<Pair<Long, String>>()

            Thread.currentThread().interrupt()
            try {
                terminateProcessTree(
                    process = fakeProc,
                    procDir = procDir,
                    hostPid = hostPid,
                    graceTimeoutMs = 60L,
                    forceTimeoutMs = 60L,
                    sendSignal = { pid, sig ->
                        signals.add(pid to sig)
                        if (sig == "TERM" && pid == 200L) {
                            // 200 exits cleanly on TERM; 300 ignores TERM and gets reparented to PID 1
                            deleteTreeNoFollow(File(procDir, "200"))
                            writeStat(procDir, 300L, "grandchild", 'S', 1L, 3000L)
                            // 400 is newly spawned by surviving root 100 before KILL
                            writeStat(procDir, 400L, "newchild", 'S', 100L, 4000L)
                        } else if (sig == "TERM" && pid == 500L) {
                            // 500 exits and PID 500 is reused by unrelated process with new startTimeTicks
                            writeStat(procDir, 500L, "unrelated", 'S', 1L, 99999L)
                        } else if (sig == "KILL") {
                            deleteTreeNoFollow(File(procDir, pid.toString()))
                        }
                        true
                    },
                )
            } finally {
                assertTrue("Interrupt flag must be preserved after terminateProcessTree", Thread.interrupted())
            }

            assertTrue(fakeProc.destroyed)
            assertTrue(fakeProc.forciblyDestroyed)
            assertTrue(signals.contains(200L to "TERM"))
            assertTrue(signals.contains(300L to "TERM"))
            assertTrue(signals.contains(300L to "KILL"))
            assertTrue(signals.contains(400L to "KILL"))
            assertFalse("Reused PID 500 must not receive KILL", signals.any { it.first == 500L && it.second == "KILL" })
            assertFalse("Host PID must never be signaled", signals.any { it.first == hostPid })
            assertFalse("PID 1 must never be signaled", signals.any { it.first == 1L })
        } finally {
            deleteTreeNoFollow(procDir)
        }
    }

    @Test
    fun terminateProcessTree_doesNotFollowReusedRootPidDescendantsDuringKill() {
        val procDir = Files.createTempDirectory("kucode-proc-root-reuse").toFile()
        try {
            val hostPid = 900L
            writeStat(procDir, hostPid, "host", 'S', 1L, 50L)
            writeStat(procDir, 100L, "sh", 'S', hostPid, 1000L)
            writeStat(procDir, 300L, "orphan", 'S', 100L, 3000L)

            val fakeProc = FakeTreeProcess(pidValue = 100L, dieOnDestroy = true)
            val signals = CopyOnWriteArrayList<Pair<Long, String>>()

            terminateProcessTree(
                process = fakeProc,
                procDir = procDir,
                hostPid = hostPid,
                graceTimeoutMs = 40L,
                forceTimeoutMs = 40L,
                sendSignal = { pid, sig ->
                    signals.add(pid to sig)
                    if (sig == "TERM" && pid == 300L) {
                        // Root 100 exited and was reused by an unrelated process with child 800
                        writeStat(procDir, 100L, "other-root", 'S', 1L, 7777L)
                        writeStat(procDir, 800L, "other-child", 'S', 100L, 8000L)
                        // 300 reparented to PID 1 and still alive
                        writeStat(procDir, 300L, "orphan", 'S', 1L, 3000L)
                    } else if (sig == "KILL") {
                        deleteTreeNoFollow(File(procDir, pid.toString()))
                    }
                    true
                },
            )

            assertTrue(signals.contains(300L to "KILL"))
            assertFalse("Must not collect descendants of reused rootPid", signals.any { it.first == 800L })
        } finally {
            deleteTreeNoFollow(procDir)
        }
    }

    @Test
    fun terminateProcessTree_returnsImmediatelyWhenProcessAlreadyDead() {
        val procDir = Files.createTempDirectory("kucode-proc-dead").toFile()
        try {
            val hostPid = 900L
            writeStat(procDir, hostPid, "host", 'S', 1L, 50L)
            // Simulate PID 100 already reused in /proc by an unrelated process tree
            writeStat(procDir, 100L, "unrelated-reused", 'S', 1L, 1000L)
            writeStat(procDir, 200L, "unrelated-child", 'S', 100L, 2000L)

            val fakeProc = FakeTreeProcess(pidValue = 100L, initialAlive = false)
            val signals = CopyOnWriteArrayList<Pair<Long, String>>()

            Thread.currentThread().interrupt()
            val preservedInterrupt = try {
                terminateProcessTree(
                    process = fakeProc,
                    procDir = procDir,
                    hostPid = hostPid,
                    sendSignal = { pid, sig ->
                        signals.add(pid to sig)
                        true
                    },
                )
                Thread.interrupted()
            } finally {
                Thread.interrupted()
            }

            assertTrue("Caller interrupt flag should remain untouched on early return", preservedInterrupt)
            assertFalse("pid() must not be queried for an already-exited Process", fakeProc.pidCalled)
            assertFalse("destroy() must not be called on an already-exited Process", fakeProc.destroyed)
            assertFalse("destroyForcibly() must not be called on an already-exited Process", fakeProc.forciblyDestroyed)
            assertTrue("No signals may be sent when process is already dead", signals.isEmpty())
        } finally {
            deleteTreeNoFollow(procDir)
        }
    }

    @Test
    fun terminateProcessTree_reapsRealChildAndGrandchildWithRealKillWhileInterruptedAndPreservesFlag() {
        val base = Files.createTempDirectory("kucode-real-interrupt-reap").toFile()
        var proc: Process? = null
        var grandchildPid: Long? = null
        var grandchildStart: Long? = null
        try {
            val pidFile = File(base, "grandchild.pid")
            val tmpPidFile = File(base, "grandchild.pid.tmp")
            proc = ProcessBuilder(
                "sh",
                "-c",
                "sleep 30 & printf '%s\\n' \$! > '${tmpPidFile.absolutePath}' && mv '${tmpPidFile.absolutePath}' '${pidFile.absolutePath}'; wait",
            ).redirectErrorStream(true).start()

            val deadline = System.currentTimeMillis() + 3_000L
            while (System.currentTimeMillis() < deadline) {
                val pid = if (pidFile.isFile) pidFile.readText().trim().toLongOrNull() else null
                if (pid != null && pid > 1L) {
                    val startTicks = readProcessStartTimeTicks(pid)
                    if (startTicks != null) {
                        grandchildPid = pid
                        grandchildStart = startTicks
                        break
                    }
                }
                Thread.sleep(20)
            }
            assertTrue("Expected live grandchild PID before terminateProcessTree", grandchildPid != null && proc.isAlive)

            Thread.currentThread().interrupt()
            val preservedInterrupt = try {
                terminateProcessTree(proc)
                Thread.interrupted()
            } finally {
                Thread.interrupted()
            }

            assertTrue("Interrupt flag must be preserved after terminateProcessTree", preservedInterrupt)
            assertFalse("Root sh process must be terminated", proc.isAlive)
            assertTrue(
                "Grandchild sleep process $grandchildPid must be reaped via real sendPosixSignal",
                waitUntilReaped(grandchildPid!!, grandchildStart),
            )
        } finally {
            proc?.let { if (it.isAlive) runCatching { it.destroyForcibly() } }
            if (grandchildPid != null && !isProcessReapedOrDead(grandchildPid!!, grandchildStart)) {
                runCatching { ProcessBuilder("kill", "-KILL", grandchildPid.toString()).start().waitFor() }
            }
            deleteTreeNoFollow(base)
        }
    }

    private fun readProcessStartTimeTicks(pid: Long): Long? {
        val statFile = File("/proc/$pid/stat")
        if (!statFile.isFile) return null
        val text = runCatching { statFile.readText(Charsets.UTF_8) }.getOrNull() ?: return null
        return parseProcStatLine(text, expectedPid = pid)?.startTimeTicks
    }

    private fun isProcessReapedOrDead(pid: Long, expectedStartTimeTicks: Long?): Boolean {
        val statFile = File("/proc/$pid/stat")
        if (!statFile.exists()) return true
        val text = runCatching { statFile.readText(Charsets.UTF_8) }.getOrNull() ?: return true
        val info = parseProcStatLine(text, expectedPid = pid) ?: return true
        if (expectedStartTimeTicks != null && info.startTimeTicks != expectedStartTimeTicks) {
            return true
        }
        return info.state == 'Z' || info.state == 'X'
    }

    private fun waitUntilReaped(pid: Long, expectedStartTimeTicks: Long?, timeoutMs: Long = 1_500L): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (isProcessReapedOrDead(pid, expectedStartTimeTicks)) return true
            Thread.sleep(25)
        }
        return isProcessReapedOrDead(pid, expectedStartTimeTicks)
    }

    private fun writeStat(
        procDir: File,
        pid: Long,
        comm: String,
        state: Char,
        ppid: Long,
        startTimeTicks: Long,
        filePidOverride: Long = pid,
    ) {
        val dir = File(procDir, pid.toString()).apply { mkdirs() }
        File(dir, "stat").writeText(
            "$filePidOverride ($comm) $state $ppid $pid $pid 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 $startTimeTicks 0 0\n",
        )
    }

    private class FakeTreeProcess(
        private val pidValue: Long,
        private val dieOnDestroy: Boolean = false,
        initialAlive: Boolean = true,
    ) : Process() {
        @Volatile
        var pidCalled = false

        @Volatile
        var destroyed = false

        @Volatile
        var forciblyDestroyed = false

        @Volatile
        private var alive = initialAlive

        fun pid(): Long {
            pidCalled = true
            return pidValue
        }

        override fun getOutputStream(): OutputStream = ByteArrayOutputStream()
        override fun getInputStream(): InputStream = ByteArrayInputStream(ByteArray(0))
        override fun getErrorStream(): InputStream = ByteArrayInputStream(ByteArray(0))
        override fun waitFor(): Int = 0
        override fun exitValue(): Int = 0
        override fun isAlive(): Boolean = alive

        override fun destroy() {
            destroyed = true
            if (dieOnDestroy) alive = false
        }

        override fun destroyForcibly(): Process {
            forciblyDestroyed = true
            alive = false
            return this
        }
    }

    private fun testPaths(base: File): PosixRuntimeConfig.Paths = PosixRuntimeConfig.Paths(
        runtimeRoot = File(base, "runtime"),
        workspaceDir = File(base, "workspace"),
        homeDir = File(base, "home"),
        nativeLibDir = File(base, "native"),
        androidSharedDir = File(base, "shared"),
    )
}
