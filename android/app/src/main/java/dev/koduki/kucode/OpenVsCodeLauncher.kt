package dev.koduki.kucode

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.BufferedReader
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URL
import java.nio.file.Files
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.cancellation.CancellationException

internal enum class ServerStartup { READY, EXITED, TIMED_OUT }

/**
 * Pure-JVM launcher for the embedded openvscode-server process (under PRoot in production,
 * or injectable process starter in unit tests).
 *
 * Handles atomic `.editor-token` creation, orphan PRoot PID reclamation for fixed port 18765,
 * log draining with token redaction, startup health verification, automatic `PROOT_NO_SECCOMP=1`
 * retry on early exit, and reliable subprocess termination.
 */
internal class OpenVsCodeLauncher(
    private val scope: CoroutineScope,
    private val onLog: (String) -> Unit = {},
    private val tokenGenerator: () -> String = ::generateConnectionToken,
    private val portPicker: () -> Int = { pickStableLocalPort() },
    private val startupTimeoutMs: Long = DEFAULT_STARTUP_TIMEOUT_MS,
    private val commandBuilder: ((
        paths: PosixRuntimeConfig.Paths,
        port: Int,
        disableSeccomp: Boolean,
        adminPort: Int,
        adminToken: String,
    ) -> Pair<List<String>, Map<String, String>>)? = null,
    private val processStarter: (List<String>, Map<String, String>) -> Process = { cmd, env ->
        ProcessBuilder(cmd).apply {
            redirectErrorStream(true)
            environment().putAll(env)
        }.start()
    },
    private val healthChecker: (port: Int, token: String) -> Boolean = ::verifyEditorAccess,
    private val orphanReclaimer: (PosixRuntimeConfig.Paths, (String) -> Unit) -> Boolean = ::reclaimOrphanServerIfNeeded,
) {
    sealed interface LaunchResult {
        data class Ready(
            val process: Process,
            val port: Int,
            val token: String,
            val disableSeccomp: Boolean,
        ) : LaunchResult

        data class Failed(
            val exitCode: Int,
            val disableSeccomp: Boolean,
        ) : LaunchResult

        data class TimedOut(
            val timeoutMs: Long,
            val disableSeccomp: Boolean,
        ) : LaunchResult
    }

    suspend fun launch(
        paths: PosixRuntimeConfig.Paths,
        adminPort: Int,
        adminToken: String,
        initialDisableSeccomp: Boolean,
        allowSeccompRetry: Boolean,
        onStarting: (port: Int) -> Unit = {},
        onProcessCreated: (Process) -> Unit = {},
        onUnexpectedExit: (Process, Int) -> Unit = { _, _ -> },
        traceparent: String = "",
    ): LaunchResult {
        var disableSeccomp = initialDisableSeccomp
        var retryAllowed = allowSeccompRetry

        runCatching { orphanReclaimer(paths, onLog) }

        while (true) {
            val port = portPicker()
            onStarting(port)

            val token = tokenGenerator()
            writeTextAtomically(File(paths.vscodeDataDir, ".editor-token"), token, Charsets.US_ASCII)

            val (prootCmd, env) = if (commandBuilder != null) {
                val (builtCmd, builtEnv) = commandBuilder.invoke(paths, port, disableSeccomp, adminPort, adminToken)
                val parsedTp = TraceContext.parseTraceParent(traceparent)
                if (parsedTp != null && !builtEnv.containsKey("TRACEPARENT")) {
                    val normalizedTp = TraceContext.formatTraceParent(
                        parsedTp.traceId,
                        parsedTp.parentSpanId,
                        parsedTp.traceFlags,
                    )
                    builtCmd to (LinkedHashMap(builtEnv).apply { put("TRACEPARENT", normalizedTp) })
                } else {
                    builtCmd to builtEnv
                }
            } else {
                val guestCmd = PosixRuntimeConfig.buildOpenVsCodeServerCommand(port)
                val builtCmd = PosixRuntimeConfig.buildProotCommand(paths, guestCmd)
                val builtEnv = PosixRuntimeConfig.buildProotEnvironment(
                    paths = paths,
                    disableSeccomp = disableSeccomp,
                    adminPort = adminPort,
                    adminToken = adminToken,
                    traceparent = traceparent,
                )
                builtCmd to builtEnv
            }
            onLog("[runtime] Launching PRoot (disableSeccomp=$disableSeccomp) on 127.0.0.1:$port (admin=$adminPort)")

            val proc = processStarter(prootCmd, env)
            runCatching { proc.outputStream.close() }
            val procPid = extractProcessPid(proc)
            if (procPid != null && procPid > 0L) {
                runCatching {
                    writeTextAtomically(paths.serverPidFile, "$procPid\n", Charsets.US_ASCII)
                }
            }
            onProcessCreated(proc)

            val announced = AtomicBoolean(false)
            // Drain process output continuously into the ring buffer
            scope.launch {
                try {
                    BufferedReader(InputStreamReader(proc.inputStream, Charsets.UTF_8)).use { reader ->
                        while (isActive) {
                            val line = reader.readLine() ?: break
                            if (line.contains("http://localhost:$port") && line.contains("?tkn=$token")) {
                                announced.set(true)
                            }
                            onLog(line.replace(token, "[redacted]"))
                        }
                    }
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (_: IOException) {
                    // Process output stream closed
                }
                val code = try {
                    proc.waitFor()
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    -1
                }
                if (procPid != null && procPid > 0L) {
                    clearServerPidIfMatches(paths.serverPidFile, procPid)
                }
                onLog("[runtime] openvscode-server exited with code $code")
                onUnexpectedExit(proc, code)
            }

            val startup = try {
                awaitServerStartup(proc, startupTimeoutMs) {
                    announced.get() && healthChecker(port, token)
                }
            } catch (cancel: CancellationException) {
                terminateServer(proc)
                if (procPid != null && procPid > 0L) {
                    clearServerPidIfMatches(paths.serverPidFile, procPid)
                }
                throw cancel
            }

            when (startup) {
                ServerStartup.READY -> {
                    return LaunchResult.Ready(
                        process = proc,
                        port = port,
                        token = token,
                        disableSeccomp = disableSeccomp,
                    )
                }

                ServerStartup.EXITED -> {
                    val exitCode = proc.exitValue()
                    if (retryAllowed && !disableSeccomp) {
                        onLog("[runtime] Early exit ($exitCode); retrying with PROOT_NO_SECCOMP=1...")
                        disableSeccomp = true
                        retryAllowed = false
                    } else {
                        return LaunchResult.Failed(exitCode = exitCode, disableSeccomp = disableSeccomp)
                    }
                }

                ServerStartup.TIMED_OUT -> {
                    if (procPid != null && procPid > 0L) {
                        clearServerPidIfMatches(paths.serverPidFile, procPid)
                    }
                    return LaunchResult.TimedOut(timeoutMs = startupTimeoutMs, disableSeccomp = disableSeccomp)
                }
            }
        }
    }

    companion object {
        internal const val DEFAULT_STARTUP_TIMEOUT_MS = 45_000L
    }
}

internal suspend fun awaitServerStartup(
    process: Process,
    timeoutMs: Long,
    isReady: () -> Boolean,
): ServerStartup {
    val start = System.nanoTime()
    while (TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start) < timeoutMs) {
        if (!process.isAlive) return ServerStartup.EXITED
        if (isReady() && process.isAlive) return ServerStartup.READY
        delay(350)
    }
    terminateServer(process)
    return ServerStartup.TIMED_OUT
}

internal data class ProcStatInfo(
    val pid: Long,
    val ppid: Long,
    val state: Char,
    val startTimeTicks: Long,
)

internal data class ProcTarget(
    val pid: Long,
    val startTimeTicks: Long,
)

private val PROC_WHITESPACE_REGEX = Regex("\\s+")

internal fun parseProcStatLine(statText: String, expectedPid: Long? = null): ProcStatInfo? {
    val openIdx = statText.indexOf('(')
    val closeIdx = statText.lastIndexOf(')')
    if (openIdx <= 0 || closeIdx <= openIdx) return null
    val pid = statText.substring(0, openIdx).trim().toLongOrNull() ?: return null
    if (pid <= 0L) return null
    if (expectedPid != null && pid != expectedPid) return null

    val afterParen = statText.substring(closeIdx + 1).trim()
    if (afterParen.isEmpty()) return null
    val tokens = afterParen.split(PROC_WHITESPACE_REGEX)
    if (tokens.size <= 19) return null

    val state = tokens[0].firstOrNull() ?: return null
    val ppid = tokens[1].toLongOrNull() ?: return null
    val startTimeTicks = tokens[19].toLongOrNull() ?: return null
    return ProcStatInfo(
        pid = pid,
        ppid = ppid,
        state = state,
        startTimeTicks = startTimeTicks,
    )
}

internal fun readSelfPid(procDir: File = File("/proc")): Long? {
    val selfFile = File(procDir, "self")
    val canonicalPid = runCatching {
        selfFile.canonicalFile.name.toLongOrNull()?.takeIf { it > 0L }
    }.getOrNull()
    if (canonicalPid != null) return canonicalPid

    val symlinkPid = runCatching {
        val selfPath = selfFile.toPath()
        if (Files.isSymbolicLink(selfPath)) {
            Files.readSymbolicLink(selfPath).fileName?.toString()?.toLongOrNull()?.takeIf { it > 0L }
        } else {
            null
        }
    }.getOrNull()
    if (symlinkPid != null) return symlinkPid

    val selfStat = File(selfFile, "stat")
    if (!selfStat.isFile) return null
    return runCatching {
        val text = selfStat.readText(Charsets.UTF_8).trim()
        val firstField = text.substringBefore('(').trim().split(PROC_WHITESPACE_REGEX).firstOrNull()
        firstField?.toLongOrNull()?.takeIf { it > 0L }
    }.getOrNull()
}

internal fun readProcStatSnapshot(procDir: File = File("/proc")): Map<Long, ProcStatInfo> {
    val entries = procDir.listFiles() ?: return emptyMap()
    val snapshot = LinkedHashMap<Long, ProcStatInfo>()
    for (entry in entries) {
        val pid = entry.name.toLongOrNull() ?: continue
        if (pid <= 0L || !entry.isDirectory) continue
        val statFile = File(entry, "stat")
        val text = runCatching {
            if (statFile.isFile) statFile.readText(Charsets.UTF_8) else null
        }.getOrNull() ?: continue
        val info = parseProcStatLine(text, expectedPid = pid) ?: continue
        if (info.state == 'Z' || info.state == 'X') continue
        snapshot[pid] = info
    }
    return snapshot
}

internal fun collectDescendantTargets(
    rootPid: Long,
    nodes: Map<Long, ProcStatInfo>,
    hostPid: Long?,
): List<ProcTarget> {
    if (rootPid <= 1L || (hostPid != null && rootPid == hostPid) || rootPid !in nodes) {
        return emptyList()
    }
    val childrenByPpid = HashMap<Long, MutableList<ProcStatInfo>>()
    for (info in nodes.values) {
        if (info.pid <= 1L) continue
        if (hostPid != null && info.pid == hostPid) continue
        childrenByPpid.getOrPut(info.ppid) { mutableListOf() }.add(info)
    }

    val targets = mutableListOf<ProcTarget>()
    val visited = HashSet<Long>().apply { add(rootPid) }
    val queue = ArrayDeque<Long>().apply { addLast(rootPid) }
    while (queue.isNotEmpty()) {
        val current = queue.removeFirst()
        val children = childrenByPpid[current] ?: continue
        for (child in children) {
            if (child.pid == rootPid || child.pid <= 1L || (hostPid != null && child.pid == hostPid)) {
                continue
            }
            if (!visited.add(child.pid)) continue
            targets.add(ProcTarget(pid = child.pid, startTimeTicks = child.startTimeTicks))
            queue.addLast(child.pid)
        }
    }
    return targets
}

private fun isProcTargetLive(
    target: ProcTarget,
    procDir: File,
    hostPid: Long?,
): Boolean {
    if (target.pid <= 1L || (hostPid != null && target.pid == hostPid)) return false
    val statFile = File(procDir, "${target.pid}/stat")
    val text = runCatching {
        if (statFile.isFile) statFile.readText(Charsets.UTF_8) else null
    }.getOrNull() ?: return false
    val info = parseProcStatLine(text, expectedPid = target.pid) ?: return false
    if (info.state == 'Z' || info.state == 'X') return false
    return info.startTimeTicks == target.startTimeTicks
}

private fun waitForProcessTreeExit(
    process: Process,
    targets: List<ProcTarget>,
    procDir: File,
    hostPid: Long?,
    timeoutMs: Long,
): Boolean {
    fun allExited(): Boolean =
        !process.isAlive && targets.none { isProcTargetLive(it, procDir, hostPid) }

    var wasInterrupted = Thread.interrupted()
    try {
        if (allExited()) return true
        if (timeoutMs <= 0L) return false

        val deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        while (!allExited()) {
            val remainingNanos = deadlineNanos - System.nanoTime()
            if (remainingNanos <= 0L) return false
            val sleepMs = TimeUnit.NANOSECONDS.toMillis(remainingNanos).coerceIn(1L, 25L)
            try {
                Thread.sleep(sleepMs)
            } catch (_: InterruptedException) {
                wasInterrupted = true
            }
        }
        return true
    } finally {
        if (wasInterrupted) {
            Thread.currentThread().interrupt()
        }
    }
}

internal fun terminateProcessTree(
    process: Process,
    procDir: File = File("/proc"),
    sendSignal: (Long, String) -> Boolean = ::sendPosixSignal,
    hostPid: Long? = readSelfPid(procDir),
    graceTimeoutMs: Long = 750L,
    forceTimeoutMs: Long = 750L,
) {
    if (!process.isAlive) return

    var wasInterrupted = Thread.interrupted()
    try {
        val validRootPid = extractProcessPid(process)?.takeIf { it > 1L && (hostPid == null || it != hostPid) }
        val initialNodes = if (validRootPid != null) readProcStatSnapshot(procDir) else emptyMap()
        val rootStartTime = if (validRootPid != null) initialNodes[validRootPid]?.startTimeTicks else null
        val initialTargets = if (validRootPid != null) {
            collectDescendantTargets(validRootPid, initialNodes, hostPid)
        } else {
            emptyList()
        }

        process.destroy()
        for (target in initialTargets) {
            if (isProcTargetLive(target, procDir, hostPid)) {
                sendSignal(target.pid, "TERM")
            }
        }

        val exitedGracefully = waitForProcessTreeExit(
            process = process,
            targets = initialTargets,
            procDir = procDir,
            hostPid = hostPid,
            timeoutMs = graceTimeoutMs,
        )
        if (exitedGracefully) return

        if (Thread.interrupted()) {
            wasInterrupted = true
        }

        if (process.isAlive || initialTargets.any { isProcTargetLive(it, procDir, hostPid) }) {
            val resnap = readProcStatSnapshot(procDir)
            val killTargetsByPid = LinkedHashMap<Long, ProcTarget>()
            for (target in initialTargets) {
                if (target.pid <= 1L || (hostPid != null && target.pid == hostPid)) continue
                val liveInfo = resnap[target.pid] ?: continue
                if (liveInfo.startTimeTicks != target.startTimeTicks) continue
                killTargetsByPid.putIfAbsent(target.pid, target)
                for (descendant in collectDescendantTargets(target.pid, resnap, hostPid)) {
                    killTargetsByPid.putIfAbsent(descendant.pid, descendant)
                }
            }
            if (validRootPid != null && rootStartTime != null) {
                val liveRoot = resnap[validRootPid]
                if (liveRoot != null && liveRoot.startTimeTicks == rootStartTime) {
                    for (descendant in collectDescendantTargets(validRootPid, resnap, hostPid)) {
                        killTargetsByPid.putIfAbsent(descendant.pid, descendant)
                    }
                }
            }

            val killTargets = killTargetsByPid.values.toList()
            process.destroyForcibly()
            for (target in killTargets) {
                if (isProcTargetLive(target, procDir, hostPid)) {
                    sendSignal(target.pid, "KILL")
                }
            }
            waitForProcessTreeExit(
                process = process,
                targets = killTargets,
                procDir = procDir,
                hostPid = hostPid,
                timeoutMs = forceTimeoutMs,
            )
        }
    } finally {
        if (wasInterrupted) {
            Thread.currentThread().interrupt()
        }
    }
}

internal fun terminateServer(process: Process) {
    if (!process.isAlive) return
    terminateProcessTree(process)
}

internal fun extractProcessPid(process: Process): Long? {
    runCatching {
        val m = Process::class.java.getMethod("pid")
        val value = (m.invoke(process) as? Number)?.toLong()
        if (value != null && value > 0L) return value
    }
    runCatching {
        val m = process.javaClass.getMethod("pid")
        runCatching { m.isAccessible = true }
        val value = (m.invoke(process) as? Number)?.toLong()
        if (value != null && value > 0L) return value
    }
    runCatching {
        var cls: Class<*>? = process.javaClass
        while (cls != null) {
            try {
                val f = cls.getDeclaredField("pid")
                f.isAccessible = true
                val value = (f.get(process) as? Number)?.toLong()
                if (value != null && value > 0L) return value
            } catch (_: NoSuchFieldException) {
            }
            cls = cls.superclass
        }
    }
    val match = Regex("\\bpid=(\\d+)\\b").find(process.toString())
    return match?.groupValues?.getOrNull(1)?.toLongOrNull()?.takeIf { it > 0L }
}

internal fun clearServerPidIfMatches(pidFile: File, expectedPid: Long) {
    runCatching {
        if (!pidFile.isFile) return
        val recorded = pidFile.readText(Charsets.US_ASCII).trim().toLongOrNull()
        if (recorded == expectedPid) {
            Files.deleteIfExists(pidFile.toPath())
        }
    }
}

internal fun isLocalPortAvailable(port: Int): Boolean {
    return try {
        val loopback = InetAddress.getByName("127.0.0.1")
        ServerSocket(port, 1, loopback).use { true }
    } catch (_: IOException) {
        false
    }
}

/**
 * Reclaims a lingering orphan PRoot/openvscode-server process recorded in `.server-pid`
 * after a prior JVM crash so WebView keeps fixed port 18765 (and its IndexedDB origin).
 */
internal fun reclaimOrphanServerIfNeeded(
    paths: PosixRuntimeConfig.Paths,
    onLog: (String) -> Unit = {},
    preferredPort: Int = PosixRuntimeConfig.PREFERRED_SERVER_PORT,
    isPortAvailable: (Int) -> Boolean = ::isLocalPortAvailable,
    readProcCmdline: (Long) -> String? = ::readLinuxProcCmdline,
    sendSignal: (Long, String) -> Boolean = ::sendPosixSignal,
): Boolean {
    val pidFile = paths.serverPidFile
    if (!pidFile.isFile) return false
    val recordedPid = runCatching { pidFile.readText(Charsets.US_ASCII).trim().toLongOrNull() }.getOrNull()
    val selfPid = readSelfPid()
    if (recordedPid == null || recordedPid <= 1L || (selfPid != null && recordedPid == selfPid)) {
        runCatching { Files.deleteIfExists(pidFile.toPath()) }
        return false
    }
    if (isPortAvailable(preferredPort)) {
        runCatching { Files.deleteIfExists(pidFile.toPath()) }
        return false
    }
    val cmdline = readProcCmdline(recordedPid)
    if (cmdline.isNullOrBlank()) {
        runCatching { Files.deleteIfExists(pidFile.toPath()) }
        return false
    }
    val isKuCodeServer = cmdline.contains("libproot.so") ||
        cmdline.contains("openvscode-server") ||
        cmdline.contains(paths.rootfsDir.absolutePath)
    if (!isKuCodeServer) {
        return false
    }

    onLog("[runtime] Reclaiming orphan server PID=$recordedPid holding port $preferredPort...")
    sendSignal(recordedPid, "TERM")
    var waitedMs = 0L
    while (waitedMs < 1_500L) {
        if (isPortAvailable(preferredPort) || readProcCmdline(recordedPid).isNullOrBlank()) {
            runCatching { Files.deleteIfExists(pidFile.toPath()) }
            onLog("[runtime] Reclaimed orphan server PID=$recordedPid cleanly.")
            return true
        }
        try {
            Thread.sleep(100)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            break
        }
        waitedMs += 100L
    }
    sendSignal(recordedPid, "KILL")
    waitedMs = 0L
    while (waitedMs < 1_000L) {
        if (isPortAvailable(preferredPort) || readProcCmdline(recordedPid).isNullOrBlank()) {
            break
        }
        try {
            Thread.sleep(100)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            break
        }
        waitedMs += 100L
    }
    runCatching { Files.deleteIfExists(pidFile.toPath()) }
    onLog("[runtime] Force-reclaimed orphan server PID=$recordedPid.")
    return true
}

private fun readLinuxProcCmdline(pid: Long): String? = runCatching {
    val f = File("/proc/$pid/cmdline")
    if (!f.isFile) return null
    val raw = f.readBytes()
    if (raw.isEmpty()) return null
    String(raw, Charsets.UTF_8).replace('\u0000', ' ').trim()
}.getOrNull()

private val DEFAULT_KILL_CANDIDATES = listOf("/system/bin/kill", "/bin/kill", "/usr/bin/kill")
private val DEFAULT_SH_CANDIDATES = listOf("/bin/sh", "/system/bin/sh", "/usr/bin/sh")
private val ALLOWED_POSIX_SIGNALS = setOf("TERM", "KILL", "INT", "HUP", "QUIT")

internal fun sendPosixSignal(pid: Long, signalName: String): Boolean =
    sendPosixSignalWithCandidates(pid = pid, signalName = signalName)

internal fun sendPosixSignalWithCandidates(
    pid: Long,
    signalName: String,
    killCandidates: List<String> = DEFAULT_KILL_CANDIDATES,
    shCandidates: List<String> = DEFAULT_SH_CANDIDATES,
    pathEnv: String? = System.getenv("PATH"),
): Boolean {
    if (pid <= 1L) return false
    val normalizedSignal = signalName.trim().uppercase(Locale.ROOT)
    if (normalizedSignal !in ALLOWED_POSIX_SIGNALS) return false

    val killBin = resolveExecutableBinary("kill", killCandidates, pathEnv)
    if (killBin != null) {
        val killResult = runSignalCommand(listOf(killBin, "-$normalizedSignal", pid.toString()))
        if (killResult != null) {
            return killResult
        }
    }

    val shBin = resolveExecutableBinary("sh", shCandidates, pathEnv) ?: return false
    return runSignalCommand(
        listOf(shBin, "-c", "kill -\"\$1\" \"\$2\"", "kucode-kill", normalizedSignal, pid.toString()),
    ) ?: false
}

private fun resolveExecutableBinary(
    binaryName: String,
    candidates: List<String>,
    pathEnv: String?,
): String? {
    for (candidate in candidates) {
        if (candidate.isBlank()) continue
        val file = File(candidate)
        if (file.isFile && file.canExecute()) {
            return file.absolutePath
        }
    }
    if (!pathEnv.isNullOrBlank()) {
        for (entry in pathEnv.split(File.pathSeparatorChar)) {
            if (entry.isBlank()) continue
            val candidate = File(entry, binaryName)
            if (candidate.isFile && candidate.canExecute()) {
                return candidate.absolutePath
            }
        }
    }
    return null
}

private fun runSignalCommand(command: List<String>): Boolean? {
    var wasInterrupted = Thread.interrupted()
    var proc: Process? = null
    return try {
        proc = ProcessBuilder(command).start()
        val deadlineNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
        var finished = false
        while (!finished) {
            if (!proc.isAlive) {
                finished = true
                break
            }
            val remainingNanos = deadlineNanos - System.nanoTime()
            if (remainingNanos <= 0L) break
            try {
                finished = proc.waitFor(remainingNanos, TimeUnit.NANOSECONDS)
            } catch (_: InterruptedException) {
                wasInterrupted = true
            }
        }
        if (!finished) {
            runCatching { proc.destroyForcibly() }
            try {
                proc.waitFor(200L, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                wasInterrupted = true
            }
            false
        } else {
            proc.exitValue() == 0
        }
    } catch (_: IOException) {
        if (proc == null) null else false
    } catch (_: Exception) {
        false
    } finally {
        proc?.let { p ->
            runCatching { p.outputStream.close() }
            runCatching { p.inputStream.close() }
            runCatching { p.errorStream.close() }
            if (p.isAlive) {
                runCatching { p.destroyForcibly() }
            }
        }
        if (wasInterrupted) {
            Thread.currentThread().interrupt()
        }
    }
}

/**
 * Prefers fixed port 18765 so WebView keeps a stable origin (preserving VS Code tabs,
 * IndexedDB state, and layout across restarts), falling back to an ephemeral port if busy.
 */
internal fun pickStableLocalPort(preferredPort: Int = PosixRuntimeConfig.PREFERRED_SERVER_PORT): Int {
    val loopback = InetAddress.getByName("127.0.0.1")
    try {
        ServerSocket(preferredPort, 1, loopback).use {
            return it.localPort
        }
    } catch (_: IOException) {
        // Preferred port busy — pick an available ephemeral port
    }
    return try {
        ServerSocket(0, 1, loopback).use { it.localPort }
    } catch (_: IOException) {
        preferredPort
    }
}

internal fun verifyEditorAccess(port: Int, token: String): Boolean =
    editorHttpStatus(port, null) == HttpURLConnection.HTTP_FORBIDDEN &&
        editorHttpStatus(port, token) == HttpURLConnection.HTTP_OK

private fun editorHttpStatus(port: Int, token: String?): Int {
    var conn: HttpURLConnection? = null
    return try {
        conn = (URL("http://127.0.0.1:$port/").openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            useCaches = false
            setRequestProperty("Cookie", if (token == null) "" else "vscode-tkn=$token")
            connectTimeout = 500
            readTimeout = 500
            instanceFollowRedirects = false
        }
        conn.responseCode
    } catch (_: IOException) {
        -1
    } finally {
        conn?.disconnect()
    }
}
