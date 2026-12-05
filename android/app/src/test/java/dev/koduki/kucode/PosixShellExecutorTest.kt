package dev.koduki.kucode

import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.experimental.categories.Category
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.cancellation.CancellationException

class PosixShellExecutorTest {

    @Test
    fun execute_returns127WhenProotBinariesMissingAnd1WhenRootfsMissing() = runBlocking {
        val base = Files.createTempDirectory("kucode-shell-prereq").toFile()
        try {
            val paths = testPaths(base)
            val executor = PosixShellExecutor()

            val missingProot = executor.execute(paths, "echo hi")
            assertEquals(127, missingProot.exitCode)
            assertTrue(missingProot.output.contains("PRoot binaries not found"))

            paths.nativeLibDir.mkdirs()
            paths.prootBin.writeText("bin")
            paths.prootLoader.writeText("loader")

            val missingRootfs = executor.execute(paths, "echo hi")
            assertEquals(1, missingRootfs.exitCode)
            assertTrue(missingRootfs.output.contains("Debian rootfs is not extracted"))
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun execute_doesNotDeadlockWhenStreamBlocksPastCloseOnTimeoutAndCancellation() = runBlocking {
        val base = Files.createTempDirectory("kucode-shell-mock-stream").toFile()
        val releaseStreams = CountDownLatch(1)
        try {
            val paths = testPaths(base)
            val executor = PosixShellExecutor(
                checkPrereqs = false,
                commandBuilder = { _, command, _ -> listOf(command) to emptyMap() },
                processStarter = { _, _ -> BlockingInputMockProcess(releaseStreams) },
            )

            // 1. Timeout must return 124 promptly even when InputStream.read() ignores close()
            val timeoutStartNs = System.nanoTime()
            val timedOut = executor.execute(paths, "mock-timeout", timeoutSeconds = 1)
            val timeoutElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - timeoutStartNs)
            assertEquals(124, timedOut.exitCode)
            assertTrue(timedOut.output.contains("Timed out after 1s"))
            assertTrue("Timeout took too long: ${timeoutElapsedMs}ms", timeoutElapsedMs < 3_000L)

            // 2. Cancellation must propagate CancellationException promptly without joining blocked reader
            val cancelStartNs = System.nanoTime()
            val job = async {
                executor.execute(paths, "mock-cancel", timeoutSeconds = 30)
            }
            delay(100)
            job.cancelAndJoin()
            val cancelElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - cancelStartNs)
            assertTrue(job.isCancelled)
            assertTrue("Cancellation took too long: ${cancelElapsedMs}ms", cancelElapsedMs < 3_000L)
            try {
                job.await()
                fail("Expected CancellationException")
            } catch (_: CancellationException) {
                // expected
            }
        } finally {
            releaseStreams.countDown()
            deleteTreeNoFollow(base)
        }
    }

    @Test
    @Category(MediumTest::class)
    fun execute_capturesOutputExitCodeTimeoutAndPropagatesCancellation() = runBlocking {
        val base = Files.createTempDirectory("kucode-shell-exec").toFile()
        try {
            val paths = testPaths(base)
            val startedProc = AtomicReference<Process?>()
            val executor = PosixShellExecutor(
                checkPrereqs = false,
                commandBuilder = { _, command, _ -> listOf("sh", "-c", command) to emptyMap() },
                processStarter = { cmd, env ->
                    ProcessBuilder(cmd).apply {
                        redirectErrorStream(true)
                        environment().putAll(env)
                    }.start().also { startedProc.set(it) }
                },
            )

            // 1. Success + stdout/stderr capture
            val ok = executor.execute(paths, "echo out; echo err >&2")
            assertEquals(0, ok.exitCode)
            assertTrue(ok.output.contains("out"))
            assertTrue(ok.output.contains("err"))

            // 2. Non-zero exit code preserved
            val failed = executor.execute(paths, "exit 42")
            assertEquals(42, failed.exitCode)

            // 3. Timeout forcibly reaps process tree (including grandchild) in < 3s and returns 124
            val timeoutStartNs = System.nanoTime()
            val timedOut = executor.execute(paths, "sleep 30 & wait", timeoutSeconds = 1)
            val timeoutElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - timeoutStartNs)
            assertEquals(124, timedOut.exitCode)
            assertTrue(timedOut.output.contains("Timed out"))
            assertFalse("Timed-out child must be terminated", startedProc.get()!!.isAlive)
            assertTrue("Timeout must finish under 3s, took ${timeoutElapsedMs}ms", timeoutElapsedMs < 3_000L)

            // 4. Coroutine cancellation reaps child tree in < 3s and propagates CancellationException
            startedProc.set(null)
            val job = async {
                executor.execute(paths, "sleep 30 & wait", timeoutSeconds = 30)
            }
            val deadline = System.currentTimeMillis() + 3_000
            while (startedProc.get() == null && System.currentTimeMillis() < deadline) {
                delay(20)
            }
            val running = startedProc.get()
            assertTrue("Expected child process to start", running != null && running.isAlive)
            val cancelStartNs = System.nanoTime()
            job.cancelAndJoin()
            val cancelElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - cancelStartNs)
            assertTrue(job.isCancelled)
            assertFalse("Cancelled child must be terminated", running!!.isAlive)
            assertTrue("Cancellation must finish under 3s, took ${cancelElapsedMs}ms", cancelElapsedMs < 3_000L)
            try {
                job.await()
                fail("Expected CancellationException")
            } catch (_: CancellationException) {
                // expected
            }
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    @Category(MediumTest::class)
    fun execute_capsOutputAtMaxOutputCharsWithoutBlockingChild() = runBlocking {
        val base = Files.createTempDirectory("kucode-shell-cap").toFile()
        try {
            val paths = testPaths(base)
            val executor = PosixShellExecutor(
                checkPrereqs = false,
                maxOutputChars = 200,
                commandBuilder = { _, command, _ -> listOf("sh", "-c", command) to emptyMap() },
            )
            val res = executor.execute(paths, "head -c 4096 /dev/zero | tr '\\0' 'A'")
            assertEquals(0, res.exitCode)
            assertTrue("Expected truncation notice in output: ${res.output}", res.output.contains("truncated"))
            assertTrue("Output length should stay near cap, got ${res.output.length}", res.output.length < 400)
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun execute_cancellationWhileDrainingStreamAfterProcessExitedDoesNotDestroyProcess() = runBlocking {
        val base = Files.createTempDirectory("kucode-shell-exited-cancel").toFile()
        val releaseStreams = CountDownLatch(1)
        val waitForCalled = CountDownLatch(1)
        val readEntered = CountDownLatch(1)
        try {
            val paths = testPaths(base)
            val mockProc = AlreadyExitedBlockingStreamMockProcess(
                releaseLatch = releaseStreams,
                waitForCalledLatch = waitForCalled,
                readEnteredLatch = readEntered,
            )
            val executor = PosixShellExecutor(
                checkPrereqs = false,
                commandBuilder = { _, command, _ -> listOf(command) to emptyMap() },
                processStarter = { _, _ -> mockProc },
            )

            val job = async {
                executor.execute(paths, "mock-exited-drain-hang", timeoutSeconds = 30)
            }

            val deadline = System.currentTimeMillis() + 2_000L
            while ((waitForCalled.count > 0L || readEntered.count > 0L) && System.currentTimeMillis() < deadline) {
                delay(10)
            }
            assertEquals("Expected waitFor() to report process exit", 0L, waitForCalled.count)
            assertEquals("Expected reader coroutine to block in InputStream.read()", 0L, readEntered.count)
            // Yield briefly so execute() reaches withTimeoutOrNull(2_000L) { startedReader.join() }
            delay(50)

            val cancelStartNs = System.nanoTime()
            job.cancelAndJoin()
            val cancelElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - cancelStartNs)

            assertTrue(job.isCancelled)
            assertTrue("Cancellation took too long: ${cancelElapsedMs}ms", cancelElapsedMs < 1_500L)
            assertFalse("pid() must not be queried on already-exited Process", mockProc.pidCalled)
            assertFalse("destroy() must not be called on already-exited Process", mockProc.destroyCalled)
            assertFalse("destroyForcibly() must not be called on already-exited Process", mockProc.destroyForciblyCalled)
            try {
                job.await()
                fail("Expected CancellationException")
            } catch (_: CancellationException) {
                // expected
            }
        } finally {
            releaseStreams.countDown()
            deleteTreeNoFollow(base)
        }
    }

    private class BlockingInputMockProcess(
        private val releaseLatch: CountDownLatch,
    ) : Process() {
        @Volatile
        private var alive = true

        private val blockedStream = object : InputStream() {
            override fun read(): Int {
                runCatching { releaseLatch.await(10, TimeUnit.SECONDS) }
                return -1
            }

            override fun read(b: ByteArray, off: Int, len: Int): Int {
                runCatching { releaseLatch.await(10, TimeUnit.SECONDS) }
                return -1
            }

            override fun close() {
                // Intentionally ignore close() so read() remains blocked until releaseLatch fires
            }
        }

        override fun getOutputStream(): OutputStream = ByteArrayOutputStream()
        override fun getInputStream(): InputStream = blockedStream
        override fun getErrorStream(): InputStream = blockedStream
        override fun waitFor(): Int {
            while (alive) Thread.sleep(10)
            return 0
        }

        override fun waitFor(timeout: Long, unit: TimeUnit): Boolean {
            if (!alive) return true
            Thread.sleep(unit.toMillis(timeout).coerceAtMost(20L))
            return !alive
        }

        override fun exitValue(): Int = 0
        override fun isAlive(): Boolean = alive
        override fun destroy() {
            alive = false
        }

        override fun destroyForcibly(): Process {
            alive = false
            return this
        }
    }

    private class AlreadyExitedBlockingStreamMockProcess(
        private val releaseLatch: CountDownLatch,
        private val waitForCalledLatch: CountDownLatch,
        private val readEnteredLatch: CountDownLatch,
    ) : Process() {
        @Volatile
        var pidCalled = false
            private set

        @Volatile
        var destroyCalled = false
            private set

        @Volatile
        var destroyForciblyCalled = false
            private set

        private val blockedStream = object : InputStream() {
            override fun read(): Int {
                readEnteredLatch.countDown()
                runCatching { releaseLatch.await(10, TimeUnit.SECONDS) }
                return -1
            }

            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (len == 0) return 0
                readEnteredLatch.countDown()
                runCatching { releaseLatch.await(10, TimeUnit.SECONDS) }
                return -1
            }

            override fun close() {
                // Intentionally ignore close() so read() remains blocked during the 2s post-exit join
            }
        }

        fun pid(): Long {
            pidCalled = true
            return 12345L
        }

        override fun getOutputStream(): OutputStream = ByteArrayOutputStream()
        override fun getInputStream(): InputStream = blockedStream
        override fun getErrorStream(): InputStream = blockedStream
        override fun waitFor(): Int = 0
        override fun waitFor(timeout: Long, unit: TimeUnit): Boolean {
            waitForCalledLatch.countDown()
            return true
        }

        override fun exitValue(): Int = 0
        override fun isAlive(): Boolean = false

        override fun destroy() {
            destroyCalled = true
        }

        override fun destroyForcibly(): Process {
            destroyForciblyCalled = true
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
