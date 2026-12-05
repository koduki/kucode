package dev.koduki.kucode.oracle

import dev.koduki.kucode.PosixRuntimeConfig
import dev.koduki.kucode.PosixShellExecutor
import dev.koduki.kucode.ProcStatInfo
import dev.koduki.kucode.ProcTarget
import dev.koduki.kucode.collectDescendantTargets
import dev.koduki.kucode.deleteTreeNoFollow
import dev.koduki.kucode.deleteTreeNoFollowWithHook
import dev.koduki.kucode.parseProcStatLine
import dev.koduki.kucode.readProcStatSnapshot
import dev.koduki.kucode.readSelfPid
import dev.koduki.kucode.terminateProcessTree
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.file.DirectoryNotEmptyException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermission
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.cancellation.CancellationException

/**
 * Clean-room spec-derived unit oracle tests for self-host-proot-and-shell-cleanup.
 *
 * Covers AC-1 (RuntimeFiles PRoot shadow tolerance & NOFOLLOW_LINKS),
 * AC-2 (pure-JVM /proc process-tree parsing & reaping),
 * AC-3 (mock blocking-stream non-deadlock on timeout/cancellation),
 * and AC-5 (buildDefaultBashrc env sourcing & SDK-first PATH ordering).
 */
class SelfHostProotAndShellCleanupOracleTest {

    private fun testPaths(base: File): PosixRuntimeConfig.Paths = PosixRuntimeConfig.Paths(
        runtimeRoot = File(base, "runtime"),
        workspaceDir = File(base, "workspace"),
        homeDir = File(base, "home"),
        nativeLibDir = File(base, "native"),
        androidSharedDir = File(base, "shared"),
    )

    private fun makeStatLine(
        pid: Long,
        comm: String,
        state: Char,
        ppid: Long,
        startTimeTicks: Long,
        trailingExtraFields: Boolean = true,
    ): String {
        val middleZeros = List(17) { "0" }.joinToString(" ")
        val tail = if (trailingExtraFields) " 10240 200" else ""
        return "$pid ($comm) $state $ppid $middleZeros $startTimeTicks$tail"
    }

    private fun writeProcEntry(procDir: File, pid: Long, comm: String, state: Char, ppid: Long, startTimeTicks: Long) {
        val entryDir = File(procDir, pid.toString()).apply { mkdirs() }
        File(entryDir, "stat").writeText(makeStatLine(pid, comm, state, ppid, startTimeTicks) + "\n")
    }

    private class BlockingIgnoreCloseInputStream : InputStream() {
        private val releaseLatch = CountDownLatch(1)

        @Volatile
        var readEntered = false
            private set

        override fun read(): Int {
            readEntered = true
            try {
                releaseLatch.await()
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
            return -1
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (len == 0) return 0
            readEntered = true
            try {
                releaseLatch.await()
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
            return -1
        }

        override fun close() {
            // Deliberately ignore close() to model an orphaned grandchild FD holding the pipe open.
        }

        fun release() {
            releaseLatch.countDown()
        }
    }

    private open class FakeProcessBase(
        @JvmField
        protected val pid: Long,
    ) : Process() {
        override fun getOutputStream(): OutputStream = ByteArrayOutputStream()
        override fun getInputStream(): InputStream = ByteArrayInputStream(ByteArray(0))
        override fun getErrorStream(): InputStream = ByteArrayInputStream(ByteArray(0))
        override fun waitFor(): Int = 0
        override fun exitValue(): Int = 0
        override fun destroy() {}
    }

    private class FakeProcess(
        private val fakePid: Long,
        private val stdoutStream: InputStream = ByteArrayInputStream(ByteArray(0)),
        private val onDestroy: (FakeProcess) -> Unit = {},
        private val onDestroyForcibly: (FakeProcess) -> Unit = {},
        private val staysAliveOnDestroy: Boolean = false,
    ) : FakeProcessBase(fakePid) {
        private val doneLatch = CountDownLatch(1)
        private val stdinSink = ByteArrayOutputStream()
        private val stderrStream = ByteArrayInputStream(ByteArray(0))

        @Volatile
        private var alive = true

        @Volatile
        private var exitCode = 0

        @Volatile
        var destroyCalled = false
            private set

        @Volatile
        var destroyForciblyCalled = false
            private set

        fun pid(): Long = fakePid
        override fun getOutputStream(): OutputStream = stdinSink
        override fun getInputStream(): InputStream = stdoutStream
        override fun getErrorStream(): InputStream = stderrStream
        override fun isAlive(): Boolean = alive

        override fun waitFor(): Int {
            doneLatch.await()
            return exitCode
        }

        override fun waitFor(timeout: Long, unit: TimeUnit): Boolean = doneLatch.await(timeout, unit)

        override fun exitValue(): Int {
            if (alive) throw IllegalThreadStateException("Process still alive")
            return exitCode
        }

        override fun destroy() {
            destroyCalled = true
            onDestroy(this)
            if (!staysAliveOnDestroy) {
                markExited(143)
            }
        }

        override fun destroyForcibly(): Process {
            destroyForciblyCalled = true
            onDestroyForcibly(this)
            markExited(137)
            return this
        }

        fun markExited(code: Int = 0) {
            exitCode = code
            alive = false
            doneLatch.countDown()
        }
    }

    // -----------------------------------------------------------------------
    // [AC-1] RuntimeFiles deleteTreeNoFollow & deleteTreeNoFollowWithHook
    // -----------------------------------------------------------------------

    @Test
    fun ac1_deleteTreeNoFollow_deletesNormalTreeAndIgnoresMissingRoot() {
        // [AC-1] deleteTreeNoFollow(Path/File) cleanly handles missing targets, single files, and nested trees
        val base = Files.createTempDirectory("kucode-ac1-basic").toFile()
        try {
            val missingFile = File(base, "does-not-exist")
            val missingPath = base.toPath().resolve("does-not-exist-path")
            deleteTreeNoFollow(missingFile)
            deleteTreeNoFollow(missingPath)

            val singleFile = File(base, "single.txt").apply { writeText("hello") }
            deleteTreeNoFollow(singleFile.toPath())
            assertFalse(Files.exists(singleFile.toPath(), LinkOption.NOFOLLOW_LINKS))

            val nested = File(base, "tree").apply { mkdirs() }
            File(nested, "a/b/c").mkdirs()
            File(nested, "a/b/c/leaf.txt").writeText("leaf")
            File(nested, "root-file.txt").writeText("root")
            deleteTreeNoFollow(nested)
            assertFalse(Files.exists(nested.toPath(), LinkOption.NOFOLLOW_LINKS))
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun ac1_deleteTreeNoFollowWithHook_toleratesVanishingProotShadowFilesAndDirectories() {
        // [AC-1] Tolerate NoSuchFileException on vanishing .l2s.* sibling files and empty subdirectories
        val base = Files.createTempDirectory("kucode-ac1-l2s").toFile()
        try {
            val root = File(base, "rootfs").apply { mkdirs() }
            val sub = File(root, "usr/bin").apply { mkdirs() }
            val siblingA = File(sub, "sh.link").toPath()
            val siblingB = File(sub, ".l2s.sh.link.0001").toPath()
            Files.write(siblingA, "a".toByteArray(Charsets.UTF_8))
            Files.write(siblingB, "shadow".toByteArray(Charsets.UTF_8))

            val selfVanishingFile = File(root, "vanish-self.txt").toPath()
            Files.write(selfVanishingFile, "self".toByteArray(Charsets.UTF_8))

            val vanishingEmptyDir = File(root, "vanish-empty-dir").toPath()
            Files.createDirectory(vanishingEmptyDir)

            val survivor = File(root, "keep/still-here.txt").toPath()
            Files.createDirectories(survivor.parent)
            Files.write(survivor, "must also be deleted".toByteArray(Charsets.UTF_8))

            val visitedPaths = mutableSetOf<Path>()
            var siblingDeleted = false

            deleteTreeNoFollowWithHook(root.toPath()) { path ->
                visitedPaths.add(path)
                // Whichever sibling is visited first unlinks the other sibling in the same DirectoryStream,
                // deterministically triggering visitFileFailed(..., NoSuchFileException) on the buffered entry.
                if (!siblingDeleted && (path == siblingA || path == siblingB)) {
                    siblingDeleted = true
                    val other = if (path == siblingA) siblingB else siblingA
                    Files.deleteIfExists(other)
                } else if (path == selfVanishingFile || path == vanishingEmptyDir) {
                    Files.deleteIfExists(path)
                }
            }

            assertFalse("Root tree must be completely removed", Files.exists(root.toPath(), LinkOption.NOFOLLOW_LINKS))
            assertTrue("Expected sibling deletion branch to trigger", siblingDeleted)
            assertTrue("Expected survivor leaf to be visited and deleted", visitedPaths.contains(survivor))
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun ac1_deleteTreeNoFollow_enforcesStrictNoFollowLinksAndHandlesDanglingSymlink() {
        // [AC-1] Directory symlinks, file symlinks, and dangling symlinks are unlinked without traversing targets
        val base = Files.createTempDirectory("kucode-ac1-nofollow").toFile()
        try {
            val externalDir = File(base, "external-dir").apply { mkdirs() }
            val externalSecret = File(externalDir, "secret.txt").apply { writeText("do-not-delete") }
            val externalFile = File(base, "external-file.txt").apply { writeText("keep-file") }

            val root = File(base, "target-root").apply { mkdirs() }
            File(root, "sub").mkdirs()
            Files.createSymbolicLink(File(root, "sub/dir-link").toPath(), externalDir.toPath())
            Files.createSymbolicLink(File(root, "sub/file-link").toPath(), externalFile.toPath())
            Files.createSymbolicLink(File(root, "sub/dangling-link").toPath(), File(base, "missing-target").toPath())
            File(root, "sub/regular.txt").writeText("inside")

            deleteTreeNoFollow(root.toPath())

            assertFalse(Files.exists(root.toPath(), LinkOption.NOFOLLOW_LINKS))
            assertTrue("External dir must survive symlink unlink", externalDir.isDirectory)
            assertEquals("do-not-delete", externalSecret.readText())
            assertEquals("keep-file", externalFile.readText())

            // Passing a symlink to an external directory directly as root must only unlink the symlink itself
            val rootSymlink = File(base, "root-symlink").toPath()
            Files.createSymbolicLink(rootSymlink, externalDir.toPath())
            deleteTreeNoFollow(rootSymlink)
            assertFalse(Files.exists(rootSymlink, LinkOption.NOFOLLOW_LINKS))
            assertTrue("External dir must survive root symlink deletion", externalSecret.isFile)
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun ac1_deleteTreeNoFollow_propagatesGenuineIoFailures() {
        // [AC-1] Genuine I/O failures (e.g., DirectoryNotEmptyException / AccessDeniedException) must propagate
        val base = Files.createTempDirectory("kucode-ac1-ioerr").toFile()
        val lockedDir = File(base, "locked-dir").apply { mkdirs() }
        try {
            // 1. Deterministic across all UIDs (including uid=0): hook injects a new child into dir before postVisitDirectory deletes it
            val raceRoot = File(base, "race-root").apply { mkdirs() }
            val raceSub = File(raceRoot, "sub").apply { mkdirs() }
            File(raceSub, "initial.txt").writeText("initial")

            var threwIo = false
            try {
                deleteTreeNoFollowWithHook(raceRoot.toPath()) { path ->
                    if (path == raceSub.toPath()) {
                        Files.write(raceSub.toPath().resolve("recreated.txt"), "race".toByteArray(Charsets.UTF_8))
                    }
                }
            } catch (ex: IOException) {
                threwIo = ex is DirectoryNotEmptyException
            }
            assertTrue("Expected DirectoryNotEmptyException to propagate without swallowing", threwIo)

            // 2. On non-root POSIX environments, chmod 0500 on parent directory must propagate AccessDeniedException
            if (System.getProperty("user.name") != "root") {
                val protectedChild = File(lockedDir, "protected.txt").apply { writeText("cant-unlink") }
                Files.setPosixFilePermissions(
                    lockedDir.toPath(),
                    setOf(PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_EXECUTE),
                )
                var threwAccessDenied = false
                try {
                    deleteTreeNoFollow(lockedDir)
                } catch (_: IOException) {
                    threwAccessDenied = true
                }
                assertTrue("Expected AccessDeniedException/IOException when parent lacks write bit", threwAccessDenied)
                assertTrue(protectedChild.exists())
            }
        } finally {
            runCatching {
                Files.setPosixFilePermissions(
                    lockedDir.toPath(),
                    setOf(
                        PosixFilePermission.OWNER_READ,
                        PosixFilePermission.OWNER_WRITE,
                        PosixFilePermission.OWNER_EXECUTE,
                    ),
                )
            }
            deleteTreeNoFollow(base)
        }
    }

    // -----------------------------------------------------------------------
    // [AC-2] Pure-JVM /proc/<pid>/stat parsing & process-tree reaping
    // -----------------------------------------------------------------------

    @Test
    fun ac2_parseProcStatLine_parsesNormalSpacesNestedParensAndRejectsMalformed() {
        // [AC-2] parseProcStatLine accurately extracts pid, ppid, state, and Field 22 startTimeTicks
        val normal = makeStatLine(pid = 4321, comm = "openvscode-server", state = 'S', ppid = 1000, startTimeTicks = 987654321L)
        val parsedNormal = parseProcStatLine(normal)
        assertEquals(ProcStatInfo(pid = 4321L, ppid = 1000L, state = 'S', startTimeTicks = 987654321L), parsedNormal)

        // Process comm with spaces, nested parentheses, and exact minimal 20-token tail
        val trickyComm = makeStatLine(
            pid = 888,
            comm = "my (worker) helper (v2)",
            state = 'R',
            ppid = 444,
            startTimeTicks = 1234567L,
            trailingExtraFields = false,
        )
        val parsedTricky = parseProcStatLine(trickyComm, expectedPid = 888L)
        assertEquals(ProcStatInfo(pid = 888L, ppid = 444L, state = 'R', startTimeTicks = 1234567L), parsedTricky)

        // expectedPid mismatch and malformed inputs must return null
        assertNull(parseProcStatLine(trickyComm, expectedPid = 889L))
        assertNull(parseProcStatLine(""))
        assertNull(parseProcStatLine("1234 node S 1 0 0 0"))
        assertNull(parseProcStatLine("1234 )bad( S 1 " + List(18) { "0" }.joinToString(" ")))
        assertNull(parseProcStatLine("abc (node) S 1 " + List(18) { "0" }.joinToString(" ")))
        assertNull(parseProcStatLine("123 (node) S 1 0 0 0")) // fewer than 20 tokens after ')'
        assertNull(parseProcStatLine("123 (node) S notlong " + List(18) { "0" }.joinToString(" ")))
        assertNull(parseProcStatLine("123 (node) S 1 " + List(17) { "0" }.joinToString(" ") + " badticks"))
    }

    @Test
    fun ac2_readSelfPidAndSnapshot_ignoresNonNumericAndFiltersZombies() {
        // [AC-2] readSelfPid resolves self PID and readProcStatSnapshot skips non-numeric, Z, and X entries
        val realSelf = readSelfPid()
        if (File("/proc/self").exists()) {
            assertNotNull("readSelfPid() on Linux host /proc should return positive PID", realSelf)
            assertTrue(realSelf!! > 1L)
        }

        val procDir = Files.createTempDirectory("kucode-ac2-proc").toFile()
        try {
            writeProcEntry(procDir, 100L, "init-parent", 'S', 1L, 10L)
            writeProcEntry(procDir, 101L, "running child", 'R', 100L, 20L)
            writeProcEntry(procDir, 102L, "zombie", 'Z', 100L, 30L)
            writeProcEntry(procDir, 103L, "dead", 'X', 100L, 40L)
            // Mismatched PID inside 104/stat must be rejected by expectedPid=104
            File(procDir, "104").mkdirs()
            File(procDir, "104/stat").writeText(makeStatLine(999L, "mismatch", 'S', 100L, 50L))
            // Non-numeric / missing stat / regular file must be ignored safely
            File(procDir, "net").mkdirs()
            File(procDir, "105").mkdirs()
            File(procDir, "999").writeText("not-a-dir")

            // Test readSelfPid via symlinked self -> 101
            Files.createSymbolicLink(File(procDir, "self").toPath(), File(procDir, "101").toPath())
            assertEquals(101L, readSelfPid(procDir))

            // Also test readSelfPid fallback via non-symlink self/stat
            Files.deleteIfExists(File(procDir, "self").toPath())
            File(procDir, "self").mkdirs()
            File(procDir, "self/stat").writeText(makeStatLine(7777L, "java", 'R', 1L, 77L))
            assertEquals(7777L, readSelfPid(procDir))

            val snapshot = readProcStatSnapshot(procDir)
            assertEquals(setOf(100L, 101L), snapshot.keys)
            assertEquals(10L, snapshot.getValue(100L).startTimeTicks)
            assertEquals(20L, snapshot.getValue(101L).startTimeTicks)
        } finally {
            deleteTreeNoFollow(procDir)
        }
    }

    @Test
    fun ac2_collectDescendantTargets_walksHierarchySafelyWithCycleAndHostGuards() {
        // [AC-2] collectDescendantTargets handles multi-level descendants, cycles, root<=1, and hostPid exclusion
        val nodes = mapOf(
            1L to ProcStatInfo(1L, 0L, 'S', 1L),
            10L to ProcStatInfo(10L, 1L, 'S', 100L),
            20L to ProcStatInfo(20L, 10L, 'S', 200L),
            30L to ProcStatInfo(30L, 20L, 'S', 300L),
            40L to ProcStatInfo(40L, 30L, 'R', 400L),
            50L to ProcStatInfo(50L, 20L, 'S', 500L), // hostPid masquerading as child
            60L to ProcStatInfo(60L, 999L, 'S', 600L), // unrelated tree
        )

        val targets = collectDescendantTargets(rootPid = 10L, nodes = nodes, hostPid = 50L)
        assertEquals(
            setOf(
                ProcTarget(20L, 200L),
                ProcTarget(30L, 300L),
                ProcTarget(40L, 400L),
            ),
            targets.toSet(),
        )
        assertFalse(targets.any { it.pid == 10L || it.pid <= 1L || it.pid == 50L || it.pid == 60L })

        // Cycle safety: 200 -> 201 -> 202 -> 201
        val cyclicNodes = mapOf(
            200L to ProcStatInfo(200L, 1L, 'S', 10L),
            201L to ProcStatInfo(201L, 202L, 'S', 11L),
            202L to ProcStatInfo(202L, 201L, 'S', 12L),
            203L to ProcStatInfo(203L, 200L, 'S', 13L),
            204L to ProcStatInfo(204L, 203L, 'S', 14L),
        )
        // Also cycle back to rootPid: 300 -> 301 -> 300
        val rootCycleNodes = mapOf(
            300L to ProcStatInfo(300L, 301L, 'S', 20L),
            301L to ProcStatInfo(301L, 300L, 'S', 21L),
            302L to ProcStatInfo(302L, 301L, 'S', 22L),
        )
        assertEquals(
            setOf(ProcTarget(301L, 21L), ProcTarget(302L, 22L)),
            collectDescendantTargets(300L, rootCycleNodes, hostPid = 9999L).toSet(),
        )
        assertEquals(
            setOf(ProcTarget(203L, 13L), ProcTarget(204L, 14L)),
            collectDescendantTargets(200L, cyclicNodes, hostPid = 9999L).toSet(),
        )

        // Invalid roots must return empty immediately
        assertTrue(collectDescendantTargets(1L, nodes, hostPid = 50L).isEmpty())
        assertTrue(collectDescendantTargets(0L, nodes, hostPid = 50L).isEmpty())
        assertTrue(collectDescendantTargets(50L, nodes, hostPid = 50L).isEmpty())
        assertTrue(collectDescendantTargets(8888L, nodes, hostPid = 50L).isEmpty())
    }

    @Test
    fun ac2_terminateProcessTree_snapshotsBeforeKillGuardsPidReuseAndReapsReparentedDescendants() {
        // [AC-2] Pre-kill snapshot, PID-reuse starttime guard, TERM->KILL escalation, and interrupt preservation
        val procDir = Files.createTempDirectory("kucode-ac2-reap").toFile()
        try {
            // Case 1: Parent disappears immediately during destroy(); pre-captured descendants still receive TERM
            writeProcEntry(procDir, 1000L, "sh", 'S', 9999L, 100L)
            writeProcEntry(procDir, 1001L, "child", 'S', 1000L, 101L)
            writeProcEntry(procDir, 1002L, "grandchild", 'S', 1001L, 102L)
            writeProcEntry(procDir, 9999L, "host-app", 'S', 1L, 999L)

            val signals1 = mutableListOf<Pair<Long, String>>()
            val proc1 = FakeProcess(
                fakePid = 1000L,
                onDestroy = { deleteTreeNoFollow(File(procDir, "1000")) },
            )
            terminateProcessTree(
                process = proc1,
                procDir = procDir,
                hostPid = 9999L,
                graceTimeoutMs = 200L,
                forceTimeoutMs = 200L,
                sendSignal = { pid, sig ->
                    signals1.add(pid to sig)
                    if (sig == "TERM") {
                        deleteTreeNoFollow(File(procDir, pid.toString()))
                    }
                    true
                },
            )
            assertTrue(proc1.destroyCalled)
            assertFalse(proc1.destroyForciblyCalled)
            assertEquals(setOf(1001L to "TERM", 1002L to "TERM"), signals1.toSet())
            assertFalse("hostPid must never be signaled", signals1.any { it.first == 9999L || it.first <= 1L })

            // Case 2: PID-reuse guard — descendant starttime changes before TERM; must NOT be signaled
            deleteTreeNoFollow(procDir)
            procDir.mkdirs()
            writeProcEntry(procDir, 2000L, "sh", 'S', 9999L, 200L)
            writeProcEntry(procDir, 2001L, "old-child", 'S', 2000L, 201L)
            val signals2 = mutableListOf<Pair<Long, String>>()
            val proc2 = FakeProcess(
                fakePid = 2000L,
                onDestroy = {
                    deleteTreeNoFollow(File(procDir, "2000"))
                    // Simulate PID 2001 exiting and being reused by an unrelated process with different starttime
                    writeProcEntry(procDir, 2001L, "unrelated", 'R', 1L, 999999L)
                },
            )
            terminateProcessTree(
                process = proc2,
                procDir = procDir,
                hostPid = 9999L,
                graceTimeoutMs = 100L,
                forceTimeoutMs = 100L,
                sendSignal = { pid, sig ->
                    signals2.add(pid to sig)
                    true
                },
            )
            assertTrue("Reused PID with changed starttime must not receive TERM or KILL", signals2.isEmpty())

            // Case 3: Grace timeout + reparented grandchild + newly spawned child + preserved interrupt flag
            deleteTreeNoFollow(procDir)
            procDir.mkdirs()
            writeProcEntry(procDir, 3000L, "sh", 'S', 9999L, 300L)
            writeProcEntry(procDir, 3001L, "worker", 'S', 3000L, 301L)
            writeProcEntry(procDir, 3002L, "stubborn-grandchild", 'S', 3001L, 302L)
            val signals3 = mutableListOf<Pair<Long, String>>()
            val proc3 = FakeProcess(
                fakePid = 3000L,
                staysAliveOnDestroy = true,
                onDestroyForcibly = { deleteTreeNoFollow(File(procDir, "3000")) },
            )
            Thread.currentThread().interrupt()
            try {
                terminateProcessTree(
                    process = proc3,
                    procDir = procDir,
                    hostPid = 9999L,
                    graceTimeoutMs = 80L,
                    forceTimeoutMs = 150L,
                    sendSignal = { pid, sig ->
                        signals3.add(pid to sig)
                        when {
                            pid == 3001L && sig == "TERM" -> {
                                // 3001 dies, reparenting 3002 to PID 1 while keeping its starttime,
                                // and 3002 spawns a new child 3003 before KILL runs!
                                deleteTreeNoFollow(File(procDir, "3001"))
                                writeProcEntry(procDir, 3002L, "stubborn-grandchild", 'S', 1L, 302L)
                                writeProcEntry(procDir, 3003L, "late-child", 'S', 3002L, 303L)
                            }
                            sig == "KILL" -> {
                                deleteTreeNoFollow(File(procDir, pid.toString()))
                            }
                        }
                        true
                    },
                )
                assertTrue(
                    "Caller interrupt flag must be preserved across grace wait",
                    Thread.currentThread().isInterrupted,
                )
            } finally {
                Thread.interrupted() // clear interrupt flag before continuing
            }
            assertTrue(proc3.destroyForciblyCalled)
            assertTrue(signals3.contains(3001L to "TERM"))
            assertTrue(signals3.contains(3002L to "TERM"))
            assertTrue("Reparented stubborn descendant must receive KILL", signals3.contains(3002L to "KILL"))
            assertTrue("Newly spawned descendant under surviving target must receive KILL", signals3.contains(3003L to "KILL"))
            assertFalse("Already exited 3001 must not receive KILL", signals3.contains(3001L to "KILL"))

            // Case 4: Root PID reused before re-snapshot must NOT cause unrelated root descendants to be killed
            deleteTreeNoFollow(procDir)
            procDir.mkdirs()
            writeProcEntry(procDir, 4000L, "sh", 'S', 9999L, 400L)
            writeProcEntry(procDir, 4001L, "stubborn-child", 'S', 4000L, 401L)
            val signals4 = mutableListOf<Pair<Long, String>>()
            val proc4 = FakeProcess(
                fakePid = 4000L,
                onDestroy = {
                    // Root dies and PID 4000 is immediately reused with a new starttime and new child 4005
                    writeProcEntry(procDir, 4000L, "unrelated-reused-root", 'S', 1L, 9000L)
                    writeProcEntry(procDir, 4005L, "unrelated-child", 'S', 4000L, 9005L)
                },
            )
            terminateProcessTree(
                process = proc4,
                procDir = procDir,
                hostPid = 9999L,
                graceTimeoutMs = 80L,
                forceTimeoutMs = 150L,
                sendSignal = { pid, sig ->
                    signals4.add(pid to sig)
                    if (sig == "KILL") deleteTreeNoFollow(File(procDir, pid.toString()))
                    true
                },
            )
            assertTrue(signals4.contains(4001L to "KILL"))
            assertFalse("Reused root 4000 must not be signaled", signals4.any { it.first == 4000L })
            assertFalse("Child 4005 of reused root must not be signaled", signals4.any { it.first == 4005L })
        } finally {
            deleteTreeNoFollow(procDir)
        }
    }

    // -----------------------------------------------------------------------
    // [AC-3] Mock InputStream blocking read() non-deadlock on timeout & cancel
    // -----------------------------------------------------------------------

    @Test
    fun ac3_execute_withBlockingInputStreamIgnoringClose_completesTimeoutInUnder3s() = runBlocking {
        // [AC-3] Even if BufferedReader.read() blocks forever and ignores close(), timeout returns 124 in < 3s
        val base = Files.createTempDirectory("kucode-ac3-mock-to").toFile()
        val blockingStream = BlockingIgnoreCloseInputStream()
        try {
            val paths = testPaths(base)
            val proc = FakeProcess(fakePid = 70001L, stdoutStream = blockingStream)
            val executor = PosixShellExecutor(
                checkPrereqs = false,
                commandBuilder = { _, cmd, _ -> listOf("mock", cmd) to emptyMap() },
                processStarter = { _, _ -> proc },
            )

            val t0 = System.nanoTime()
            val result = executor.execute(paths, "hang", timeoutSeconds = 1)
            val elapsedMs = (System.nanoTime() - t0) / 1_000_000L

            assertEquals(124, result.exitCode)
            assertTrue("Expected timeout notice, got: ${result.output}", result.output.contains("Timed out"))
            assertTrue("Timeout took ${elapsedMs}ms (must be < 3000ms without readerJob deadlock)", elapsedMs < 3_000L)
            assertFalse(proc.isAlive)
        } finally {
            blockingStream.release()
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun ac3_execute_withBlockingInputStreamIgnoringClose_propagatesCancellationInUnder3s() = runBlocking {
        // [AC-3] Even if BufferedReader.read() blocks forever and ignores close(), cancellation completes in < 3s
        val base = Files.createTempDirectory("kucode-ac3-mock-cancel").toFile()
        val blockingStream = BlockingIgnoreCloseInputStream()
        try {
            val paths = testPaths(base)
            val started = AtomicReference<FakeProcess?>(null)
            val executor = PosixShellExecutor(
                checkPrereqs = false,
                commandBuilder = { _, cmd, _ -> listOf("mock", cmd) to emptyMap() },
                processStarter = { _, _ ->
                    FakeProcess(fakePid = 70002L, stdoutStream = blockingStream).also { started.set(it) }
                },
            )

            val job = async {
                executor.execute(paths, "hang", timeoutSeconds = 30)
            }
            val deadline = System.currentTimeMillis() + 2_000L
            while ((started.get() == null || !blockingStream.readEntered) && System.currentTimeMillis() < deadline) {
                delay(20)
            }
            val proc = started.get()
            assertNotNull("Expected FakeProcess to start", proc)
            assertTrue("Expected reader thread to enter blocked read()", blockingStream.readEntered)

            val t0 = System.nanoTime()
            job.cancelAndJoin()
            val elapsedMs = (System.nanoTime() - t0) / 1_000_000L

            assertTrue("Cancellation took ${elapsedMs}ms (must be < 3000ms without readerJob deadlock)", elapsedMs < 3_000L)
            assertTrue(job.isCancelled)
            assertFalse("Cancelled fake process must be terminated", proc!!.isAlive)
            try {
                job.await()
                fail("Expected CancellationException")
            } catch (_: CancellationException) {
                // expected
            }
        } finally {
            blockingStream.release()
            deleteTreeNoFollow(base)
        }
    }

    // -----------------------------------------------------------------------
    // [AC-5] buildDefaultBashrc() sourcing /etc/profile.d/kucode-env.sh
    // -----------------------------------------------------------------------

    @Test
    fun ac5_buildDefaultBashrc_sourcesProfileDEnvBeforeLocalBinAndPreservesSdkFirstPath() {
        // [AC-5] buildDefaultBashrc() passes bash -n, sources /etc/profile.d/kucode-env.sh before ~/.local/bin, and preserves SDK-first PATH
        val bashrc = PosixRuntimeConfig.buildDefaultBashrc()
        val profileD = PosixRuntimeConfig.buildProfileDEnvScript()

        val sourceIdx = bashrc.indexOf("/etc/profile.d/kucode-env.sh")
        val localBinIdx = bashrc.indexOf("\$HOME/.local/bin")
        assertTrue("buildDefaultBashrc() must reference /etc/profile.d/kucode-env.sh", sourceIdx >= 0)
        assertTrue("buildDefaultBashrc() must keep \$HOME/.local/bin fallback", localBinIdx >= 0)
        assertTrue(
            "buildDefaultBashrc() must source /etc/profile.d/kucode-env.sh BEFORE \$HOME/.local/bin fallback",
            sourceIdx < localBinIdx,
        )
        assertTrue("buildDefaultBashrc() must guard sourcing with -r check", bashrc.contains("-r /etc/profile.d/kucode-env.sh"))

        // Validate bash -n on both scripts
        for ((name, script) in listOf("bashrc" to bashrc, "kucode-env.sh" to profileD)) {
            val syntaxProc = ProcessBuilder("bash", "-n").redirectErrorStream(true).start()
            syntaxProc.outputStream.use { it.write(script.toByteArray(Charsets.UTF_8)) }
            val syntaxOut = syntaxProc.inputStream.bufferedReader().readText()
            assertEquals("$name failed bash -n: $syntaxOut", 0, syntaxProc.waitFor())
        }

        // Execute bashrc + buildProfileDEnvScript() in an isolated temp directory
        val base = Files.createTempDirectory("kucode-ac5-bashrc").toFile()
        try {
            val fakeHome = File(base, "home").apply { mkdirs() }
            File(fakeHome, ".local/bin").mkdirs()
            File(fakeHome, ".local/share/mise/shims").mkdirs()
            File(fakeHome, ".cargo/bin").mkdirs()
            File(fakeHome, "Android/Sdk/cmdline-tools/latest/bin").mkdirs()
            File(fakeHome, "Android/Sdk/platform-tools").mkdirs()
            File(fakeHome, "Android/Sdk/build-tools/36.0.0").mkdirs()

            val tempProfileD = File(base, "kucode-env.sh").apply { writeText(profileD) }
            val testBashrcContent = bashrc.replace("/etc/profile.d/kucode-env.sh", tempProfileD.absolutePath)
            val tempBashrc = File(fakeHome, ".bashrc").apply { writeText(testBashrcContent) }

            val runProc = ProcessBuilder(
                "bash",
                "--norc",
                "--noprofile",
                "-c",
                ". '${tempBashrc.absolutePath}' && printf 'PATH=%s\nANDROID_HOME=%s\nJAVA_HOME=%s\n' \"\$PATH\" \"\${ANDROID_HOME:-}\" \"\${JAVA_HOME:-}\"",
            ).apply {
                environment().clear()
                environment()["HOME"] = fakeHome.absolutePath
                environment()["PATH"] = "/usr/local/bin:/usr/bin:/bin"
                redirectErrorStream(true)
            }.start()
            val runOut = runProc.inputStream.bufferedReader().readText()
            assertEquals("Sourcing bashrc + kucode-env.sh failed: $runOut", 0, runProc.waitFor())

            val kv = runOut.lines().mapNotNull { line ->
                val eq = line.indexOf('=')
                if (eq > 0) line.substring(0, eq) to line.substring(eq + 1) else null
            }.toMap()
            val pathEntries = kv["PATH"].orEmpty().split(':').filter { it.isNotEmpty() }

            val idxUsrLocal = pathEntries.indexOf("/usr/local/bin")
            val idxUsrBin = pathEntries.indexOf("/usr/bin")
            assertTrue("Expected /usr/local/bin and /usr/bin in PATH: $pathEntries", idxUsrLocal >= 0 && idxUsrBin >= 0)
            val sysIdx = minOf(idxUsrLocal, idxUsrBin)

            val expectedUserAndSdkDirs = listOf(
                File(fakeHome, ".local/bin").absolutePath,
                File(fakeHome, ".local/share/mise/shims").absolutePath,
                File(fakeHome, ".cargo/bin").absolutePath,
                File(fakeHome, "Android/Sdk/cmdline-tools/latest/bin").absolutePath,
                File(fakeHome, "Android/Sdk/platform-tools").absolutePath,
            )
            for (entry in expectedUserAndSdkDirs) {
                val idx = pathEntries.indexOf(entry)
                assertTrue("Expected $entry in PATH before system bins, got: $pathEntries", idx in 0 until sysIdx)
            }
            assertEquals(File(fakeHome, "Android/Sdk").absolutePath, kv["ANDROID_HOME"])

            // Also verify buildDefaultBashrc() tolerates missing /etc/profile.d/kucode-env.sh and falls back to ~/.local/bin
            val missingProfileBashrc = bashrc.replace("/etc/profile.d/kucode-env.sh", File(base, "nonexistent-env.sh").absolutePath)
            val fallbackBashrcFile = File(base, "fallback.bashrc").apply { writeText(missingProfileBashrc) }
            val fallbackProc = ProcessBuilder(
                "bash",
                "--norc",
                "--noprofile",
                "-c",
                ". '${fallbackBashrcFile.absolutePath}' && printf '%s' \"\$PATH\"",
            ).apply {
                environment().clear()
                environment()["HOME"] = fakeHome.absolutePath
                environment()["PATH"] = "/usr/local/bin:/usr/bin:/bin"
                redirectErrorStream(true)
            }.start()
            val fallbackPath = fallbackProc.inputStream.bufferedReader().readText()
            assertEquals(0, fallbackProc.waitFor())
            assertTrue(
                "Fallback PATH must prepend ~/.local/bin when profile.d script is missing: $fallbackPath",
                fallbackPath.startsWith(File(fakeHome, ".local/bin").absolutePath),
            )
        } finally {
            deleteTreeNoFollow(base)
        }
    }
}
