package dev.koduki.kucode

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Uri
import android.os.PowerManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.io.File
import kotlin.coroutines.cancellation.CancellationException

/**
 * Facade coordinating the embedded PRoot + Debian minimal + openvscode-server lifecycle on-device
 * by composing focused pure-JVM components:
 * - [RuntimeStatusStore]: atomic lock-free status snapshots
 * - [RuntimeInstaller]: atomic rootfs extraction, rollback/commit, and Machine settings merge
 * - [OpenVsCodeLauncher]: PRoot server launch, seccomp retry, log redaction, and health check
 * - [PosixShellExecutor]: non-PTY POSIX shell execution fallback with timeout & cancellation
 * - [LocalDiagnosticsServer]: hardened loopback admin HTTP server for the built-in extension
 * - [SessionTelemetryManager]: per-launch flight recorder & AI diagnostic bundle collector
 */
class PosixRuntimeManager private constructor(private val appContext: Context) {

    enum class State {
        IDLE,
        EXTRACTING,
        STARTING,
        READY,
        ERROR,
    }

    data class StatusSnapshot(
        val state: State,
        val message: String,
        val progress: Int,
        val serverUrl: String,
        val port: Int,
        val hasAllFilesAccess: Boolean,
        val workspacePath: String,
        val prootReady: Boolean,
        val appName: String = "KuCode",
        val packageName: String = "dev.koduki.kucode",
        val batteryOptIgnored: Boolean = false,
        val notificationsEnabled: Boolean = false,
    ) {
        fun toJsonString(): String = JSONObject()
            .put("state", state.name)
            .put("message", message)
            .put("progress", progress)
            .put("serverUrl", serverUrl)
            .put("port", port)
            .put("hasAllFilesAccess", hasAllFilesAccess)
            .put("workspacePath", workspacePath)
            .put("prootReady", prootReady)
            .put("appName", appName)
            .put("packageName", packageName)
            .put("batteryOptIgnored", batteryOptIgnored)
            .put("notificationsEnabled", notificationsEnabled)
            .toString()
    }

    data class CommandResult(
        val exitCode: Int,
        val output: String,
    ) {
        fun toJsonString(): String = JSONObject()
            .put("exitCode", exitCode)
            .put("output", output)
            .toString()
    }

    internal data class HostActions(
        val onOpenBootPage: () -> Unit,
        val onRequestStoragePermission: () -> Unit,
        val onCopyToClipboard: (String) -> Boolean,
        val onReadFromClipboard: () -> String? = { null },
        val onOpenExternalUrl: ((String) -> Boolean)? = null,
        val onLaunchAndroidApp: (String) -> Boolean = { false },
        val onOpenBatterySettings: (() -> Unit)? = null,
        val onShareFile: ((File, String, String) -> ShareLaunchResult)? = null,
    )

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lifecycleMutex = Mutex()
    private val shellActivityLock = Any()
    private var activeShellCommands = 0
    private var resettingDebian = false
    private val telemetry = SessionTelemetryManager.getInstance(appContext)
    private val powerManager by lazy(LazyThreadSafetyMode.PUBLICATION) {
        appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
    }
    private val notificationManager by lazy(LazyThreadSafetyMode.PUBLICATION) {
        appContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    }
    private val hostPrefs by lazy(LazyThreadSafetyMode.PUBLICATION) {
        appContext.getSharedPreferences(HOST_PREFS_NAME, Context.MODE_PRIVATE)
    }

    private val statusStore = RuntimeStatusStore(
        initialWorkspacePath = File(appContext.filesDir, "workspace").absolutePath,
        appName = runCatching { appContext.getString(R.string.app_name_variant) }.getOrDefault("KuCode"),
        packageName = appContext.packageName,
    )

    private fun appendUnifiedLog(rawLine: String) {
        val trimmed = rawLine.trim()
        if (trimmed.isEmpty()) return
        val source = if (trimmed.startsWith("[runtime]") || trimmed.startsWith("[error]")) {
            "runtime"
        } else {
            "openvscode.stdout"
        }
        val lower = trimmed.lowercase()
        when {
            trimmed.startsWith("[error]") ||
                lower.startsWith("error:") ||
                lower.startsWith("uncaught") ||
                lower.contains("] [error]") ||
                lower.contains("fatal error") ->
                telemetry.error(source, trimmed)
            trimmed.startsWith("[warn]") ||
                lower.startsWith("warning:") ||
                lower.contains("] [warning]") ||
                lower.contains("] [warn]") ->
                telemetry.warn(source, trimmed)
            else ->
                telemetry.info(source, trimmed)
        }
    }

    private val installer = RuntimeInstaller(
        openAsset = { path -> appContext.assets.open(path) },
        querySystemDnsServers = ::querySystemDnsServers,
        loadHostCaCertificates = CaTrustSync::loadAndroidTrustStoreCertificates,
        installBundledHelpers = { localBinDir ->
            RuntimeInstaller.installAssetHelpers(localBinDir) { path -> appContext.assets.open(path) }
        },
        onProgress = { message, pct ->
            updateStatus {
                it.copy(state = State.EXTRACTING, message = message, progress = pct)
            }
        },
        onLog = ::appendUnifiedLog,
    )

    private val shellExecutor = PosixShellExecutor(
        ensureMountDirs = installer::ensureMountPointDirsExist,
        commandBuilder = { paths, command, noSeccomp ->
            PosixRuntimeConfig.buildProotCommand(
                paths = paths,
                guestCommand = PosixRuntimeConfig.buildShellCommand(command),
            ) to PosixRuntimeConfig.buildProotEnvironment(
                paths = paths,
                disableSeccomp = noSeccomp,
                traceparent = telemetry.currentTraceParent().orEmpty(),
            )
        },
    )

    private val editorPort = if (appContext.packageName.endsWith(".debug"))
        PosixRuntimeConfig.DEV_SERVER_PORT else PosixRuntimeConfig.PREFERRED_SERVER_PORT

    private val launcher = OpenVsCodeLauncher(
        scope = scope,
        portPicker = { pickStableLocalPort(editorPort) },
        orphanReclaimer = { paths, log -> reclaimOrphanServerIfNeeded(paths, log, preferredPort = editorPort) },
        onLog = ::appendUnifiedLog,
    )

    @Volatile
    private var serverProcess: Process? = null

    @Volatile
    private var disableSeccomp: Boolean = false

    @Volatile
    private var hostActions: HostActions? = null

    private val diagnosticsServer = LocalDiagnosticsServer(
        onCopyToClipboard = { text -> hostActions?.onCopyToClipboard?.invoke(text) ?: false },
        onReadFromClipboard = { hostActions?.onReadFromClipboard?.invoke() },
        onOpenExternalUrl = { url -> openExternalUrlViaHost(url) },
        currentEditorPortProvider = { statusStore.currentState().port },
        onListSessions = { telemetry.listSessionsJson() },
        onGetSessionBundle = { selector, format ->
            telemetry.renderSessionBundle(selector, format)
        },
        onRecordClientEvent = { level, source, message ->
            telemetry.recordClientEvent(level, source, message)
        },
        onAuditRequest = { method, path, statusCode, durationMs, detail ->
            val note = if (detail.isNotEmpty()) " ($detail)" else ""
            val msg = "$method $path -> $statusCode (${durationMs}ms)$note"
            when {
                statusCode >= 500 -> telemetry.error("host.api", msg)
                statusCode >= 400 -> telemetry.warn("host.api", msg)
                else -> telemetry.info("host.api", msg)
            }
        },
        onOpenBootPage = { hostActions?.onOpenBootPage?.invoke() },
        onRequestStoragePermission = { hostActions?.onRequestStoragePermission?.invoke() },
        onRestartServer = { restart() },
        onAndroidRequest = { method, path, body ->
            AndroidHostBridge.get(appContext).handle(
                method = method,
                path = path,
                body = body,
                launch = { pkg -> hostActions?.onLaunchAndroidApp?.invoke(pkg) ?: false },
                openFiles = {
                    val openStorage = hostActions?.onRequestStoragePermission
                    if (openStorage != null) {
                        openStorage.invoke()
                        true
                    } else {
                        false
                    }
                },
                shareFile = { stagedFile, displayName, mimeType ->
                    hostActions?.onShareFile?.invoke(stagedFile, displayName, mimeType)
                        ?: ShareLaunchResult(
                            launched = false,
                            contentUri = null,
                            errorMessage = "Keep KuCode in foreground to open Android share sheet.",
                        )
                },
            )
        },
        sessionLogStore = telemetry.store,
        otlpOutboxExporter = telemetry.otlpOutboxExporter,
        vscodeDataDirProvider = { getPaths().vscodeDataDir },
        onGetSessionBundleWithGranularity = { selector, format, granularity ->
            telemetry.renderSessionBundle(selector, format, granularity)
        },
        onRecordClientEventWithTrace = { level, source, message, traceId, spanId ->
            telemetry.recordClientEvent(level, source, message, traceId, spanId)
        },
        onFlushOtlp = { selector ->
            telemetry.flushOtlpOutboxSync(selector = selector, ignoreBackoff = true)
        },
        onGetHostStatus = { getStatus().toJsonString() },
        onOpenBatterySettings = { hostActions?.onOpenBatterySettings?.invoke() },
    )

    fun getAdminPort(): Int = diagnosticsServer.port

    internal fun currentEditorPort(): Int = statusStore.currentState().port

    init {
        LogRedactor.registerSecret(diagnosticsServer.authToken)
        telemetry.bindRuntimeProviders(
            isServerAlive = ::isServerProcessAlive,
            currentRuntimeState = { statusStore.currentState().state.name },
            guestRootPidProvider = { serverProcess?.takeIf { it.isAlive }?.let(::extractProcessPidSafe) },
        )
    }

    private fun openExternalUrlViaHost(rawUrl: String): Boolean {
        val customOpener = hostActions?.onOpenExternalUrl
        if (customOpener != null) {
            return customOpener.invoke(rawUrl)
        }
        return runCatching {
            val uri = Uri.parse(rawUrl)
            val intent = Intent(Intent.ACTION_VIEW, uri).apply {
                addCategory(Intent.CATEGORY_BROWSABLE)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            appContext.startActivity(intent)
            telemetry.recordExternalBrowserLaunch(rawUrl, "host.api.appContext", launched = true, detail = "NEW_TASK")
            true
        }.getOrElse { e ->
            telemetry.recordExternalBrowserLaunch(
                rawUrl,
                "host.api.appContext",
                launched = false,
                detail = "${e.javaClass.simpleName}: ${e.message}",
            )
            false
        }
    }

    fun setStatusListener(listener: ((StatusSnapshot) -> Unit)?) {
        statusStore.setListener(listener)
    }

    internal fun setHostActions(actions: HostActions?) {
        hostActions = actions
    }

    /**
     * Pure path builder without filesystem writes (`mkdirs` happens strictly on [Dispatchers.IO]
     * inside [RuntimeInstaller.ensureMountPointDirsExist]).
     */
    fun getPaths(): PosixRuntimeConfig.Paths {
        val runtimeRoot = File(appContext.filesDir, "runtime")
        val workspaceDir = File(appContext.filesDir, "workspace")
        val homeDir = File(appContext.filesDir, "home")
        val nativeLibDir = File(appContext.applicationInfo.nativeLibraryDir)
        val diagnosticsDir = File(appContext.filesDir, "diagnostics")
        val sharedDir = appContext.getExternalFilesDir("shared")
            ?: File(appContext.filesDir, "shared")

        return PosixRuntimeConfig.Paths(
            runtimeRoot = runtimeRoot,
            workspaceDir = workspaceDir,
            homeDir = homeDir,
            nativeLibDir = nativeLibDir,
            androidSharedDir = sharedDir,
            androidSdcardDir = null,
            diagnosticsDir = diagnosticsDir,
        )
    }

    fun hasAllFilesAccess(): Boolean = false

    fun isBatteryOptimizationIgnored(): Boolean = runCatching {
        powerManager?.isIgnoringBatteryOptimizations(appContext.packageName) ?: false
    }.getOrDefault(false)

    fun areNotificationsEnabled(): Boolean = runCatching {
        notificationManager?.areNotificationsEnabled() ?: false
    }.getOrDefault(false)

    private fun updateStatus(
        notify: Boolean = true,
        transform: (RuntimeStatusStore.RuntimeState) -> RuntimeStatusStore.RuntimeState,
    ): StatusSnapshot = statusStore.update(
        hasAllFilesAccess = hasAllFilesAccess(),
        batteryOptIgnored = isBatteryOptimizationIgnored(),
        notificationsEnabled = areNotificationsEnabled(),
        notify = notify,
        transform = transform,
    )

    fun querySystemDnsServers(): List<String> {
        return runCatching {
            val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                ?: return emptyList()
            val network = cm.activeNetwork ?: return emptyList()
            val props = cm.getLinkProperties(network) ?: return emptyList()
            props.dnsServers.mapNotNull { it.hostAddress }
        }.getOrDefault(emptyList())
    }

    fun getStatus(): StatusSnapshot = statusStore.snapshot(
        hasAllFilesAccess = hasAllFilesAccess(),
        batteryOptIgnored = isBatteryOptimizationIgnored(),
        notificationsEnabled = areNotificationsEnabled(),
    )

    fun updatePersistedWorkspace(rawQuery: String?) {
        val sanitized = PosixRuntimeConfig.sanitizeEditorWorkspaceQuery(rawQuery) ?: return
        statusStore.setEditorWorkspaceQuery(sanitized)
        if (hostPrefs.getString(PREF_LAST_EDITOR_WORKSPACE_QUERY, null) != sanitized) {
            hostPrefs.edit().putString(PREF_LAST_EDITOR_WORKSPACE_QUERY, sanitized).apply()
        }
    }

    fun editorLaunchUrl(): String? = statusStore.editorLaunchUrl()

    fun startIfNeeded() {
        telemetry.ensureSessionActive("start_if_needed")
        scope.launch {
            lifecycleMutex.withLock {
                if (statusStore.currentState().state == State.READY && isServerProcessAlive()) {
                    statusStore.emitCurrent(
                        hasAllFilesAccess = hasAllFilesAccess(),
                        batteryOptIgnored = isBatteryOptimizationIgnored(),
                        notificationsEnabled = areNotificationsEnabled(),
                    )
                    return@withLock
                }
                if (serverProcess != null) stopInternal(emitIdleStatus = true)
                startInternal()
            }
        }
    }

    fun restart() {
        telemetry.info("runtime", "Manual server restart requested")
        scope.launch {
            lifecycleMutex.withLock {
                stopInternal(emitIdleStatus = true)
                startInternal()
            }
        }
    }

    fun archiveAndResetDebian(restoreLatest: Boolean = false) {
        scope.launch {
            lifecycleMutex.withLock {
                val paths = getPaths()
                if (restoreLatest && !installer.hasDebianBackup(paths)) {
                    val msg = "復元可能な Debian バックアップが見つかりません。"
                    appendUnifiedLog("[warn] $msg")
                    updateStatus { it.copy(message = msg) }
                    return@withLock
                }
                val allowed = synchronized(shellActivityLock) {
                    if (activeShellCommands != 0) false
                    else {
                        resettingDebian = true
                        true
                    }
                }
                if (!allowed) {
                    val msg = "実行中の診断/CLI コマンド完了後に Debian 初期化・復元を再実行してください。"
                    appendUnifiedLog("[warn] Finish active diagnostic/CLI commands before resetting Debian.")
                    updateStatus { it.copy(message = msg) }
                    return@withLock
                }
                try {
                    stopInternal(emitIdleStatus = true)
                    if (restoreLatest) {
                        val restored = installer.restoreLatestDebianBackup(paths)
                        appendUnifiedLog("[runtime] Restored Debian backup: ${restored?.name ?: "none available"}")
                    } else {
                        installer.archiveDebianForReset(paths)?.let {
                            appendUnifiedLog("[runtime] Debian preserved as ${it.name} before explicit reset.")
                        }
                    }
                    startInternal()
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (e: Exception) {
                    appendUnifiedLog("[error] Debian reset failed: ${e.message}")
                    updateStatus {
                        it.copy(state = State.ERROR, message = "Debian 初期化/復元失敗: ${e.message}")
                    }
                } finally {
                    synchronized(shellActivityLock) { resettingDebian = false }
                }
            }
        }
    }

    fun stop() {
        scope.launch {
            lifecycleMutex.withLock {
                stopInternal(emitIdleStatus = true)
            }
        }
    }

    suspend fun runShellCommand(
        command: String,
        timeoutSeconds: Long = 120,
        forceNoSeccomp: Boolean? = null,
        recordTelemetry: Boolean = false,
    ): CommandResult {
        synchronized(shellActivityLock) {
            if (resettingDebian) return CommandResult(1, "Debian reset in progress")
            activeShellCommands++
        }
        try {
            val adminPort = runCatching { diagnosticsServer.start() }.getOrDefault(0)
            val extraEnv = if (adminPort > 0) {
                mapOf(
                    "KUCODE_ADMIN_PORT" to adminPort.toString(),
                    "KUCODE_ADMIN_TOKEN" to diagnosticsServer.authToken,
                    "BROWSER" to "/usr/local/bin/kucode-open",
                    "GH_BROWSER" to "/usr/local/bin/kucode-open",
                )
            } else {
                emptyMap()
            }
            val t0 = System.currentTimeMillis()
            val result = shellExecutor.execute(
                paths = getPaths(),
                command = command,
                timeoutSeconds = timeoutSeconds,
                disableSeccomp = forceNoSeccomp ?: disableSeccomp,
                extraEnv = extraEnv,
            )
            if (recordTelemetry) {
                val elapsed = System.currentTimeMillis() - t0
                val preview = result.output.trim().take(500)
                val msg = "CLI command (exit=${result.exitCode}, ${elapsed}ms): $command" +
                    if (preview.isNotEmpty()) "\n$preview" else ""
                if (result.exitCode == 0) {
                    telemetry.info("posix.cli", msg)
                } else {
                    telemetry.warn("posix.cli", msg)
                }
            }
            return result
        } finally {
            synchronized(shellActivityLock) { activeShellCommands-- }
        }
    }

    internal fun editorAccessVerified(): Boolean {
        val current = statusStore.currentState()
        val token = current.editorToken ?: return false
        return current.state == State.READY && current.port > 0 && verifyEditorAccess(current.port, token)
    }

    private suspend fun startInternal() {
        val paths = getPaths()
        val prootReady = paths.prootBin.exists() && paths.prootLoader.exists()
        updateStatus(notify = false) {
            it.copy(
                workspacePath = paths.workspaceDir.absolutePath,
                prootReady = prootReady,
            )
        }
        if (!prootReady) {
            val snap = updateStatus {
                it.copy(
                    state = State.ERROR,
                    message = "PRoot バイナリが見つかりません (${paths.nativeLibDir.absolutePath})",
                    progress = 0,
                    port = 0,
                    editorToken = null,
                )
            }
            telemetry.updateRuntimeSnapshot(snap, adminPort = diagnosticsServer.port, disableSeccomp = disableSeccomp)
            appendUnifiedLog("[error] Missing libproot.so or libproot-loader.so in ${paths.nativeLibDir}")
            return
        }

        var stagedNewInstall = false
        try {
            val bootstrapSpan = telemetry.startSpan("runtime.bootstrap")
            var bootstrapStatus = SessionLogStore.SpanStatus.ERROR
            var bootstrapStatusMessage: String? = null
            try {
                stagedNewInstall = installer.ensureExtracted(paths) == RuntimeInstaller.ExtractOutcome.STAGED_NEW_INSTALL
                installer.prepareRuntimeDirectories(paths)
                installer.ensureMachineVsCodeSettings(paths)
                bootstrapStatus = SessionLogStore.SpanStatus.OK
            } catch (cancel: CancellationException) {
                bootstrapStatusMessage = "Cancelled"
                throw cancel
            } catch (e: Exception) {
                bootstrapStatusMessage = e.message ?: e.javaClass.simpleName
                throw e
            } finally {
                bootstrapSpan?.let {
                    telemetry.endSpan(
                        spanId = it.spanId,
                        status = bootstrapStatus,
                        statusMessage = bootstrapStatusMessage,
                        attributes = mapOf("kucode.runtime.staged_new_install" to stagedNewInstall),
                    )
                }
            }

            val adminPort = diagnosticsServer.start()
            val startupSpan = telemetry.startSpan(
                name = "openvscode.startup",
                attributes = mapOf("kucode.disable_seccomp" to disableSeccomp),
            )
            var startupStatus = SessionLogStore.SpanStatus.ERROR
            var startupStatusMessage: String? = null
            var startupAttrs: Map<String, Any?> = emptyMap()
            val result = try {
                launcher.launch(
                    paths = paths,
                    adminPort = adminPort,
                    adminToken = diagnosticsServer.authToken,
                    initialDisableSeccomp = disableSeccomp,
                    allowSeccompRetry = true,
                    traceparent = telemetry.currentTraceParent().orEmpty(),
                    onStarting = { port ->
                        val snap = updateStatus {
                            it.copy(
                                state = State.STARTING,
                                message = "内蔵 openvscode-server を起動中 (127.0.0.1:$port)...",
                                progress = 92,
                                port = port,
                                editorToken = null,
                            )
                        }
                        telemetry.updateRuntimeSnapshot(snap, adminPort = adminPort, disableSeccomp = disableSeccomp)
                    },
                    onProcessCreated = { proc -> serverProcess = proc },
                    onUnexpectedExit = { proc, code ->
                        if (serverProcess === proc && statusStore.currentState().state == State.READY) {
                            serverProcess = null
                            val snap = updateStatus {
                                it.copy(
                                    state = State.ERROR,
                                    message = "サーバーが終了しました (exit=$code)",
                                    progress = 0,
                                    port = 0,
                                    editorToken = null,
                                )
                            }
                            telemetry.error("runtime", "openvscode-server exited unexpectedly while READY (exit=$code)")
                            telemetry.harvestOpenVsCodeLogsNow()
                            telemetry.updateRuntimeSnapshot(snap, adminPort = diagnosticsServer.port, disableSeccomp = disableSeccomp)
                            telemetry.captureMetricSnapshotAsync("server_unexpected_exit_$code", includePss = true)
                        }
                    },
                ).also { launchResult ->
                    when (launchResult) {
                        is OpenVsCodeLauncher.LaunchResult.Ready -> {
                            startupStatus = SessionLogStore.SpanStatus.OK
                            startupAttrs = mapOf(
                                "kucode.editor.port" to launchResult.port,
                                "kucode.disable_seccomp" to launchResult.disableSeccomp,
                            )
                        }
                        is OpenVsCodeLauncher.LaunchResult.Failed -> {
                            startupStatus = SessionLogStore.SpanStatus.ERROR
                            startupStatusMessage = "exit=${launchResult.exitCode}"
                            startupAttrs = mapOf(
                                "process.exit.code" to launchResult.exitCode,
                                "kucode.disable_seccomp" to launchResult.disableSeccomp,
                            )
                        }
                        is OpenVsCodeLauncher.LaunchResult.TimedOut -> {
                            startupStatus = SessionLogStore.SpanStatus.ERROR
                            startupStatusMessage = "timeout=${launchResult.timeoutMs}ms"
                            startupAttrs = mapOf(
                                "kucode.startup.timeout_ms" to launchResult.timeoutMs,
                                "kucode.disable_seccomp" to launchResult.disableSeccomp,
                            )
                        }
                    }
                }
            } catch (cancel: CancellationException) {
                startupStatusMessage = "Cancelled"
                throw cancel
            } catch (e: Exception) {
                startupStatusMessage = e.message ?: e.javaClass.simpleName
                throw e
            } finally {
                startupSpan?.let {
                    telemetry.endSpan(
                        spanId = it.spanId,
                        status = startupStatus,
                        statusMessage = startupStatusMessage,
                        attributes = startupAttrs,
                    )
                }
            }

            when (result) {
                is OpenVsCodeLauncher.LaunchResult.Ready -> {
                    disableSeccomp = result.disableSeccomp
                    serverProcess = result.process
                    LogRedactor.registerSecret(result.token)
                    installer.commitInstallation(paths)

                    val savedWorkspaceQuery = hostPrefs.getString(PREF_LAST_EDITOR_WORKSPACE_QUERY, null)
                    val validatedWorkspaceQuery = PosixRuntimeConfig.resolveAndValidateEditorWorkspaceQuery(
                        savedWorkspaceQuery,
                        paths,
                    )
                    statusStore.setEditorWorkspaceQuery(validatedWorkspaceQuery)
                    if (savedWorkspaceQuery != null && validatedWorkspaceQuery != savedWorkspaceQuery) {
                        hostPrefs.edit().putString(PREF_LAST_EDITOR_WORKSPACE_QUERY, validatedWorkspaceQuery).apply()
                        appendUnifiedLog("[runtime] Persisted workspace unavailable; falling back to $validatedWorkspaceQuery")
                    }

                    val snap = updateStatus {
                        it.copy(
                            state = State.READY,
                            message = "起動完了 (127.0.0.1:${result.port})",
                            progress = 100,
                            port = result.port,
                            editorToken = result.token,
                        )
                    }
                    appendUnifiedLog("[runtime] openvscode-server is READY at http://127.0.0.1:${result.port}")
                    telemetry.updateRuntimeSnapshot(snap, adminPort = adminPort, disableSeccomp = disableSeccomp)
                    telemetry.captureMetricSnapshotAsync("server_ready", includePss = true)
                }

                is OpenVsCodeLauncher.LaunchResult.Failed -> {
                    disableSeccomp = result.disableSeccomp
                    if (stagedNewInstall) {
                        runCatching { installer.rollbackInstallation(paths) }
                    }
                    telemetry.harvestOpenVsCodeLogsNow()
                    stopInternal(emitIdleStatus = false)
                    val snap = updateStatus {
                        it.copy(
                            state = State.ERROR,
                            message = "openvscode-server の起動に失敗しました (exit=${result.exitCode})",
                            progress = 0,
                            port = 0,
                            editorToken = null,
                        )
                    }
                    telemetry.error("runtime", "openvscode-server failed to start (exit=${result.exitCode}, disableSeccomp=$disableSeccomp)")
                    telemetry.updateRuntimeSnapshot(snap, adminPort = diagnosticsServer.port, disableSeccomp = disableSeccomp)
                    telemetry.captureMetricSnapshotAsync("server_launch_failed", includePss = true)
                }

                is OpenVsCodeLauncher.LaunchResult.TimedOut -> {
                    disableSeccomp = result.disableSeccomp
                    if (stagedNewInstall) {
                        runCatching { installer.rollbackInstallation(paths) }
                    }
                    telemetry.harvestOpenVsCodeLogsNow()
                    stopInternal(emitIdleStatus = false)
                    val snap = updateStatus {
                        it.copy(
                            state = State.ERROR,
                            message = "openvscode-server 応答タイムアウト (${result.timeoutMs / 1000}s)",
                            progress = 0,
                            port = 0,
                            editorToken = null,
                        )
                    }
                    telemetry.error("runtime", "openvscode-server startup timed out after ${result.timeoutMs}ms")
                    telemetry.updateRuntimeSnapshot(snap, adminPort = diagnosticsServer.port, disableSeccomp = disableSeccomp)
                    telemetry.captureMetricSnapshotAsync("server_launch_timeout", includePss = true)
                }
            }
        } catch (cancel: CancellationException) {
            if (stagedNewInstall) {
                runCatching { installer.rollbackInstallation(paths) }
            }
            stopInternal(emitIdleStatus = true)
            throw cancel
        } catch (e: Exception) {
            if (stagedNewInstall) {
                runCatching { installer.rollbackInstallation(paths) }
            }
            val lastProgress = statusStore.currentState().progress
            stopInternal(emitIdleStatus = false)
            appendUnifiedLog("[error] Startup failed: ${e.stackTraceToString()}")
            val snap = updateStatus {
                it.copy(
                    state = State.ERROR,
                    message = "起動失敗: ${e.message}",
                    progress = lastProgress,
                    port = 0,
                    editorToken = null,
                )
            }
            telemetry.updateRuntimeSnapshot(snap, adminPort = diagnosticsServer.port, disableSeccomp = disableSeccomp)
            telemetry.captureMetricSnapshotAsync("startup_exception", includePss = true)
        }
    }

    private fun stopInternal(emitIdleStatus: Boolean) {
        val proc = serverProcess
        serverProcess = null
        if (proc != null) {
            runCatching { telemetry.harvestOpenVsCodeLogsNow() }
        }
        if (proc != null && proc.isAlive) {
            appendUnifiedLog("[runtime] Stopping openvscode-server...")
            terminateServer(proc)
        }
        diagnosticsServer.stop()
        val snap = updateStatus(notify = emitIdleStatus) {
            it.copy(
                state = State.IDLE,
                message = "停止しました",
                progress = 0,
                port = 0,
                editorToken = null,
            )
        }
        telemetry.updateRuntimeSnapshot(snap, adminPort = 0, disableSeccomp = disableSeccomp)
    }

    private fun isServerProcessAlive(): Boolean = serverProcess?.isAlive == true

    private fun extractProcessPidSafe(proc: Process): Long? {
        runCatching {
            val value = Process::class.java.getMethod("pid").invoke(proc) as? Long
            if (value != null && value > 0L) return value
        }
        return extractProcessPid(proc)
    }

    companion object {
        private const val HOST_PREFS_NAME = "kucode_host_prefs"
        private const val PREF_LAST_EDITOR_WORKSPACE_QUERY = "last_editor_workspace_query"

        @Volatile
        private var instance: PosixRuntimeManager? = null

        fun getInstance(context: Context): PosixRuntimeManager {
            return instance ?: synchronized(this) {
                instance ?: PosixRuntimeManager(context.applicationContext).also { instance = it }
            }
        }
    }
}
