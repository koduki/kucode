package dev.koduki.kucode.oracle

import dev.koduki.kucode.MediumTest
import dev.koduki.kucode.deleteTreeNoFollow
import dev.koduki.kucode.extractProcessPid
import dev.koduki.kucode.sendPosixSignalWithCandidates
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.experimental.categories.Category
import java.io.File
import java.nio.file.Files
import java.util.concurrent.TimeUnit

/**
 * Clean-room spec-derived medium integration oracle tests for `aura-selfhost-diagnostics-20261206`.
 *
 * Covers:
 * - [AC-2] Real subprocess signaling via POSIX `sh` built-in `kill` fallback when external
 *   `kill` binaries are unavailable, non-fallback when external `kill` executes and fails,
 *   and Thread.interrupted() preservation.
 */
@Category(MediumTest::class)
class AuraSelfhostDiagnosticsMediumOracleTest {

    // [AC-2] Fallback cleanup via POSIX sh built-in kill (avoids raw ProcessBuilder("kill", ...))
    private fun forceKillFallback(pid: Long) {
        if (pid <= 1L) return
        var wasInterrupted = Thread.interrupted()
        var killer: Process? = null
        try {
            killer = ProcessBuilder("sh", "-c", "kill -KILL \"\$1\"", "kucode-kill", pid.toString()).start()
            if (!killer.waitFor(2, TimeUnit.SECONDS)) {
                runCatching { killer.destroyForcibly() }
            }
        } catch (_: InterruptedException) {
            wasInterrupted = true
            killer?.let { runCatching { it.destroyForcibly() } }
        } catch (_: Exception) {
            // Best-effort cleanup
        } finally {
            killer?.let { p ->
                runCatching { p.outputStream.close() }
                runCatching { p.inputStream.close() }
                runCatching { p.errorStream.close() }
                if (p.isAlive) runCatching { p.destroyForcibly() }
            }
            if (wasInterrupted) {
                Thread.currentThread().interrupt()
            }
        }
    }

    @Test
    fun ac2_medium_sendPosixSignalWithCandidates_fallsBackToShBuiltinKillForTermAndKill() {
        // [AC-2] Forcing POSIX sh built-in kill fallback terminates real child processes with TERM and KILL in < 3s
        var termProc: Process? = null
        var termPid: Long? = null
        var killProc: Process? = null
        var killPid: Long? = null
        try {
            // 1. TERM via sh fallback (external kill missing, PATH empty)
            termProc = ProcessBuilder("sleep", "30").start()
            termPid = extractProcessPid(termProc)
            assertNotNull("Expected valid child PID for TERM target", termPid)
            assertTrue("Expected TERM target PID > 1", termPid!! > 1L)
            assertTrue("Expected TERM target process alive", termProc.isAlive)

            val t0 = System.nanoTime()
            val termResult = sendPosixSignalWithCandidates(
                pid = termPid,
                signalName = "TERM",
                killCandidates = listOf("/nonexistent/kill"),
                pathEnv = "",
            )
            val termExited = termProc.waitFor(3, TimeUnit.SECONDS)
            val termElapsedMs = (System.nanoTime() - t0) / 1_000_000L

            assertTrue("sendPosixSignalWithCandidates(TERM) via sh fallback must return true", termResult)
            assertTrue("TERM child must exit within 3s (took ${termElapsedMs}ms)", termExited && termElapsedMs < 3_000L)
            assertFalse("TERM child must no longer be alive", termProc.isAlive)

            // 2. KILL (with whitespace & lowercase normalization) on a process ignoring SIGTERM
            killProc = ProcessBuilder("sh", "-c", "trap '' TERM; exec sleep 30").start()
            killPid = extractProcessPid(killProc)
            assertNotNull("Expected valid child PID for KILL target", killPid)
            assertTrue("Expected KILL target PID > 1", killPid!! > 1L)
            assertTrue("Expected KILL target process alive", killProc.isAlive)

            val k0 = System.nanoTime()
            val killResult = sendPosixSignalWithCandidates(
                pid = killPid,
                signalName = " kill ",
                killCandidates = listOf("/nonexistent/kill"),
                pathEnv = "",
            )
            val killExited = killProc.waitFor(3, TimeUnit.SECONDS)
            val killElapsedMs = (System.nanoTime() - k0) / 1_000_000L

            assertTrue("sendPosixSignalWithCandidates(KILL) via sh fallback must return true", killResult)
            assertTrue("KILL child must exit within 3s (took ${killElapsedMs}ms)", killExited && killElapsedMs < 3_000L)
            assertFalse("KILL child must no longer be alive", killProc.isAlive)
        } finally {
            termProc?.let { if (it.isAlive) runCatching { it.destroyForcibly() } }
            killProc?.let { if (it.isAlive) runCatching { it.destroyForcibly() } }
            termPid?.let { forceKillFallback(it) }
            killPid?.let { forceKillFallback(it) }
        }
    }

    @Test
    fun ac2_medium_sendPosixSignalWithCandidates_externalKillExitFailureDoesNotFallbackToSh() {
        // [AC-2] When an external kill binary actually executes and exits non-zero, return false WITHOUT falling back to sh
        val base = Files.createTempDirectory("kucode-aura-ac2-nofallback").toFile()
        try {
            val killMarker = File(base, "kill-called.txt")
            val shMarker = File(base, "sh-called.txt")
            val fakeKill = File(base, "fake-kill").apply {
                writeText(
                    """
                    #!/bin/sh
                    printf '%s\n' "$@" > '${killMarker.absolutePath}'
                    exit 1
                    """.trimIndent() + "\n",
                )
                setExecutable(true)
            }
            val spySh = File(base, "spy-sh").apply {
                writeText(
                    """
                    #!/bin/sh
                    printf 'sh-invoked\n' > '${shMarker.absolutePath}'
                    exit 0
                    """.trimIndent() + "\n",
                )
                setExecutable(true)
            }

            val ok = sendPosixSignalWithCandidates(
                pid = 999_999L,
                signalName = "TERM",
                killCandidates = listOf(fakeKill.absolutePath),
                shCandidates = listOf(spySh.absolutePath),
                pathEnv = "",
            )

            assertFalse("Non-zero exit from external kill must return false", ok)
            assertTrue("External kill candidate should have executed", killMarker.isFile)
            assertFalse("sh fallback must NOT run after external kill executed and returned non-zero", shMarker.exists())
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun ac2_medium_sendPosixSignalWithCandidates_preservesInterruptDuringShFallbackSignal() {
        // [AC-2] Interrupted caller thread calling sh-fallback signal still kills child and preserves interrupt status
        var proc: Process? = null
        var childPid: Long? = null
        try {
            proc = ProcessBuilder("sleep", "30").start()
            childPid = extractProcessPid(proc)
            assertNotNull("Expected valid child PID", childPid)
            assertTrue(proc.isAlive)

            Thread.currentThread().interrupt()
            var signaled = false
            val stillInterrupted = try {
                signaled = sendPosixSignalWithCandidates(
                    pid = childPid!!,
                    signalName = "KILL",
                    killCandidates = listOf("/nonexistent/kill"),
                    pathEnv = "",
                )
                Thread.interrupted()
            } finally {
                Thread.interrupted()
            }

            assertTrue("Interrupted caller must preserve interrupt flag", stillInterrupted)
            assertTrue("Signal via sh fallback must succeed while thread was interrupted", signaled)
            assertTrue("Target process must exit within 3s", proc.waitFor(3, TimeUnit.SECONDS))
        } finally {
            proc?.let { if (it.isAlive) runCatching { it.destroyForcibly() } }
            childPid?.let { forceKillFallback(it) }
        }
    }
}
