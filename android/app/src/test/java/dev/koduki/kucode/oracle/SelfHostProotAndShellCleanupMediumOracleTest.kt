package dev.koduki.kucode.oracle

import dev.koduki.kucode.MediumTest
import dev.koduki.kucode.PosixRuntimeConfig
import dev.koduki.kucode.PosixShellExecutor
import dev.koduki.kucode.deleteTreeNoFollow
import dev.koduki.kucode.parseProcStatLine
import dev.koduki.kucode.terminateServer
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.experimental.categories.Category
import java.io.File
import java.nio.file.Files
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.cancellation.CancellationException

/**
 * Clean-room spec-derived medium integration oracle tests for self-host-proot-and-shell-cleanup.
 *
 * Covers AC-3 real OS subprocess tree timeout reaping, coroutine cancellation reaping,
 * OpenVsCodeLauncher.terminateServer descendant reaping, and maxOutputChars truncation.
 */
@Category(MediumTest::class)
class SelfHostProotAndShellCleanupMediumOracleTest {

    // [AC-2] Fallback cleanup via POSIX sh built-in kill (avoids external /bin/kill dependency)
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

    private fun testPaths(base: File): PosixRuntimeConfig.Paths = PosixRuntimeConfig.Paths(
        runtimeRoot = File(base, "runtime"),
        workspaceDir = File(base, "workspace"),
        homeDir = File(base, "home"),
        nativeLibDir = File(base, "native"),
        androidSharedDir = File(base, "shared"),
    )

    private fun readProcessStartTimeTicks(pid: Long): Long? {
        val statFile = File("/proc/$pid/stat")
        if (!statFile.isFile) return null
        val text = runCatching { statFile.readText() }.getOrNull() ?: return null
        return parseProcStatLine(text, expectedPid = pid)?.startTimeTicks
    }

    private fun isProcessReapedOrDead(pid: Long, expectedStartTimeTicks: Long?): Boolean {
        val statFile = File("/proc/$pid/stat")
        if (!statFile.exists()) return true
        val text = runCatching { statFile.readText() }.getOrNull() ?: return true
        val info = parseProcStatLine(text, expectedPid = pid) ?: return true
        if (expectedStartTimeTicks != null && info.startTimeTicks != expectedStartTimeTicks) {
            // PID was already reaped and reused by the kernel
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

    @Test
    fun ac3_medium_executeTimeout_reapsParentAndGrandchildInUnder3s() = runBlocking {
        // [AC-3] Real sh -c 'sleep 30' with grandchild must timeout (exit 124) and reap both parent & grandchild in < 3s
        val base = Files.createTempDirectory("kucode-ac3-med-to").toFile()
        var grandchildPid: Long? = null
        var grandchildStart: Long? = null
        val startedProc = AtomicReference<Process?>(null)
        try {
            val paths = testPaths(base)
            val pidFile = File(base, "grandchild.pid")
            val executor = PosixShellExecutor(
                checkPrereqs = false,
                commandBuilder = { _, cmd, _ -> listOf("sh", "-c", cmd) to emptyMap() },
                processStarter = { cmd, env ->
                    ProcessBuilder(cmd).apply {
                        redirectErrorStream(true)
                        environment().putAll(env)
                    }.start().also { startedProc.set(it) }
                },
            )

            val t0 = System.nanoTime()
            val timedOut = executor.execute(
                paths,
                "echo started; sleep 30 & echo \$! > '${pidFile.absolutePath}'; wait",
                timeoutSeconds = 1,
            )
            val elapsedMs = (System.nanoTime() - t0) / 1_000_000L

            assertEquals(124, timedOut.exitCode)
            assertTrue("Expected command output prior to timeout", timedOut.output.contains("started"))
            assertTrue("Expected timeout notice", timedOut.output.contains("Timed out"))
            assertTrue("Timed-out execution took ${elapsedMs}ms (must be < 3000ms)", elapsedMs < 3_000L)
            assertFalse("Parent sh process must be terminated", startedProc.get()!!.isAlive)

            if (pidFile.isFile) {
                grandchildPid = pidFile.readText().trim().toLongOrNull()
            }
            assertNotNull("Expected grandchild PID to be recorded before timeout", grandchildPid)
            assertTrue("Expected positive grandchild PID", grandchildPid!! > 1L)
            assertTrue(
                "Grandchild sleep process $grandchildPid must be reaped after timeout",
                waitUntilReaped(grandchildPid!!, grandchildStart),
            )

            // Also verify direct non-background `sleep 30` subshell finishes in < 3s
            val tPlain = System.nanoTime()
            val plainTimedOut = executor.execute(paths, "sleep 30", timeoutSeconds = 1)
            val plainElapsedMs = (System.nanoTime() - tPlain) / 1_000_000L
            assertEquals(124, plainTimedOut.exitCode)
            assertTrue("Plain sleep 30 timeout took ${plainElapsedMs}ms (must be < 3000ms)", plainElapsedMs < 3_000L)
        } finally {
            startedProc.get()?.let { if (it.isAlive) runCatching { terminateServer(it) } }
            if (grandchildPid != null && !isProcessReapedOrDead(grandchildPid!!, grandchildStart)) {
                forceKillFallback(grandchildPid!!)
            }
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun ac3_medium_executeCancellation_reapsParentAndGrandchildAndPropagatesInUnder3s() = runBlocking {
        // [AC-3] Coroutine cancellation reaps child + grandchild in < 3s and propagates CancellationException
        val base = Files.createTempDirectory("kucode-ac3-med-cancel").toFile()
        var grandchildPid: Long? = null
        var grandchildStart: Long? = null
        val startedProc = AtomicReference<Process?>(null)
        try {
            val paths = testPaths(base)
            val pidFile = File(base, "cancel-grandchild.pid")
            val executor = PosixShellExecutor(
                checkPrereqs = false,
                commandBuilder = { _, cmd, _ -> listOf("sh", "-c", cmd) to emptyMap() },
                processStarter = { cmd, env ->
                    ProcessBuilder(cmd).apply {
                        redirectErrorStream(true)
                        environment().putAll(env)
                    }.start().also { startedProc.set(it) }
                },
            )

            val job = async {
                executor.execute(
                    paths,
                    "sleep 30 & echo \$! > '${pidFile.absolutePath}'; wait",
                    timeoutSeconds = 30,
                )
            }

            val deadline = System.currentTimeMillis() + 3_000L
            while (System.currentTimeMillis() < deadline) {
                val pid = if (pidFile.isFile) pidFile.readText().trim().toLongOrNull() else null
                if (pid != null && pid > 1L && startedProc.get()?.isAlive == true) {
                    grandchildPid = pid
                    grandchildStart = readProcessStartTimeTicks(pid)
                    break
                }
                delay(20)
            }
            val running = startedProc.get()
            assertTrue("Expected parent sh process to be running", running != null && running.isAlive)
            assertNotNull("Expected grandchild PID to be active before cancellation", grandchildPid)

            val t0 = System.nanoTime()
            job.cancelAndJoin()
            val cancelElapsedMs = (System.nanoTime() - t0) / 1_000_000L

            assertTrue("cancelAndJoin took ${cancelElapsedMs}ms (must be < 3000ms)", cancelElapsedMs < 3_000L)
            assertTrue(job.isCancelled)
            assertFalse("Cancelled parent sh process must be terminated", running!!.isAlive)
            assertTrue(
                "Grandchild process $grandchildPid must be reaped after cancellation",
                waitUntilReaped(grandchildPid!!, grandchildStart),
            )
            try {
                job.await()
                fail("Expected CancellationException")
            } catch (_: CancellationException) {
                // expected
            }
        } finally {
            startedProc.get()?.let { if (it.isAlive) runCatching { terminateServer(it) } }
            if (grandchildPid != null && !isProcessReapedOrDead(grandchildPid!!, grandchildStart)) {
                forceKillFallback(grandchildPid!!)
            }
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun ac3_medium_terminateServer_reapsProcessTreeIncludingGrandchild() {
        // [AC-3] OpenVsCodeLauncher.terminateServer reaps both child shell and grandchild process in < 3s
        val base = Files.createTempDirectory("kucode-ac3-med-term").toFile()
        var proc: Process? = null
        var grandchildPid: Long? = null
        var grandchildStart: Long? = null
        try {
            val pidFile = File(base, "server-grandchild.pid")
            proc = ProcessBuilder(
                "sh",
                "-c",
                "sleep 30 & echo \$! > '${pidFile.absolutePath}'; wait",
            ).redirectErrorStream(true).start()

            val deadline = System.currentTimeMillis() + 3_000L
            while (System.currentTimeMillis() < deadline) {
                val pid = if (pidFile.isFile) pidFile.readText().trim().toLongOrNull() else null
                if (pid != null && pid > 1L) {
                    grandchildPid = pid
                    grandchildStart = readProcessStartTimeTicks(pid)
                    break
                }
                Thread.sleep(20)
            }
            assertNotNull("Expected grandchild PID to start", grandchildPid)

            val t0 = System.nanoTime()
            terminateServer(proc)
            val elapsedMs = (System.nanoTime() - t0) / 1_000_000L

            assertTrue("terminateServer took ${elapsedMs}ms (must be < 3000ms)", elapsedMs < 3_000L)
            assertFalse("Root process must be dead after terminateServer", proc.isAlive)
            assertTrue(
                "Grandchild process $grandchildPid must be reaped by terminateServer",
                waitUntilReaped(grandchildPid!!, grandchildStart),
            )
        } finally {
            proc?.let { if (it.isAlive) runCatching { it.destroyForcibly() } }
            if (grandchildPid != null && !isProcessReapedOrDead(grandchildPid!!, grandchildStart)) {
                forceKillFallback(grandchildPid!!)
            }
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun ac3_medium_execute_capsOutputAtMaxOutputCharsWithoutBlockingChild() = runBlocking {
        // [AC-3] High-volume stdout drains cleanly while enforcing maxOutputChars truncation notice
        val base = Files.createTempDirectory("kucode-ac3-med-cap").toFile()
        try {
            val paths = testPaths(base)
            val executor = PosixShellExecutor(
                checkPrereqs = false,
                maxOutputChars = 200,
                commandBuilder = { _, cmd, _ -> listOf("sh", "-c", cmd) to emptyMap() },
            )
            val res = executor.execute(paths, "head -c 8192 /dev/zero | tr '\\0' 'A'")
            assertEquals(0, res.exitCode)
            assertTrue("Expected truncation notice in output: ${res.output}", res.output.contains("truncated"))
            assertTrue("Output length should stay bounded near 200 chars, got ${res.output.length}", res.output.length < 400)
        } finally {
            deleteTreeNoFollow(base)
        }
    }
}
