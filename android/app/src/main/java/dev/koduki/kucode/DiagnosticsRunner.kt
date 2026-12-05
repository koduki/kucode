package dev.koduki.kucode

import android.app.ActivityManager
import android.app.NotificationManager
import android.content.Context
import android.hardware.input.InputManager
import android.os.Build
import android.os.PowerManager
import android.provider.DocumentsContract
import android.system.Os
import android.system.OsConstants
import android.view.InputDevice
import android.webkit.WebView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.io.File
import java.nio.file.Files
import java.util.UUID
import kotlin.coroutines.cancellation.CancellationException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Built-in on-device diagnostics script for XREAL AURA / Android XR verification.
 * Runs non-destructive checks with bounded concurrency (max 3 concurrent PRoot probes)
 * under a single-flight mutex and outputs a single copy-pasteable Markdown report.
 */
object DiagnosticsRunner {

    private const val MAX_CONCURRENT_PROBES = 3
    private val collectMutex = Mutex()

    data class CheckItem(
        val name: String,
        val ok: Boolean,
        val detail: String,
        val durationMs: Long = 0L,
    )

    data class BindMountTarget(
        val hostDir: File,
        val guestDir: String,
    )

    data class ReportInput(
        val timestampUtc: String,
        val deviceInfo: Map<String, String>,
        val checks: List<CheckItem>,
        val recentLogs: String,
        val sessionSummaryText: String = "",
    )

    fun formatMarkdownReport(input: ReportInput): String {
        val sb = StringBuilder()
        sb.appendLine("# KuCode 実機診断レポート")
        sb.appendLine("- Timestamp (UTC): `${input.timestampUtc}`")
        sb.appendLine()

        sb.appendLine("## 1. デバイス & アプリ基礎情報")
        for ((k, v) in input.deviceInfo) {
            sb.appendLine("- $k: `$v`")
        }
        sb.appendLine()

        val passed = input.checks.count { it.ok }
        sb.appendLine("## 2. 動作チェック結果 ($passed/${input.checks.size} PASS)")
        for (c in input.checks) {
            val badge = if (c.ok) "PASS" else "FAIL"
            val dur = if (c.durationMs > 0) " (${c.durationMs}ms)" else ""
            sb.appendLine("### [$badge] ${c.name}$dur")
            sb.appendLine("```text")
            sb.appendLine(c.detail.trim().ifEmpty { "(no output)" })
            sb.appendLine("```")
        }
        sb.appendLine()

        sb.appendLine("### XR での手動確認（自動集計外）")
        sb.appendLine("- 日本語入力中に Enter で変換を確定し、余分な改行が入らないことを確認する。")
        sb.appendLine("- 隣のプレビューや `gh auth` ブラウザから戻り、最初のキー入力が元のエディタに届くことを確認する。")
        sb.appendLine("- 管理画面を往復し、未保存の文字、カーソル位置、ターミナルセッションを確認する。")
        sb.appendLine()
        sb.appendLine("## 3. 直近のサーバー / エラーログ")
        sb.appendLine("```text")
        val trimmedLogs = LogRedactor.redact(input.recentLogs.trim())
        sb.appendLine(if (trimmedLogs.isEmpty()) "(no logs)" else trimmedLogs)
        sb.appendLine("```")
        if (input.sessionSummaryText.isNotBlank()) {
            sb.appendLine()
            sb.appendLine("## 4. セッション診断履歴 (Flight Recorder / AI インプット)")
            sb.appendLine("```text")
            sb.appendLine(input.sessionSummaryText.trim())
            sb.appendLine("```")
        }
        return sb.toString()
    }

    suspend fun collect(context: Context, runtime: PosixRuntimeManager): String =
        collectMutex.withLock {
            withContext(Dispatchers.IO) {
                val telemetry = SessionTelemetryManager.getInstance(context)
                runCatching { telemetry.captureMetricSnapshot("diagnostics_start", includePss = true) }
                try {
                    val paths = runtime.getPaths()
                    val status = runtime.getStatus()
                    val systemDns = runtime.querySystemDnsServers()
                    val sessions = telemetry.listSessionSummaries()
                    val currentSession = sessions.firstOrNull { it.isCurrentSession }
                    val previousSession = sessions.firstOrNull { !it.isCurrentSession }

                    val deviceInfo = linkedMapOf<String, String>()
                    deviceInfo["Device"] = "${Build.MANUFACTURER} ${Build.MODEL} (${Build.DEVICE})"
                    deviceInfo["Android"] = "${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})"
                    deviceInfo["ABIs"] = Build.SUPPORTED_ABIS.joinToString(", ")
                    deviceInfo["Page Size"] = queryPageSize()
                    deviceInfo["SELinux Context"] = querySelinuxContext()
                    deviceInfo["WebView"] = queryWebViewInfo()
                    deviceInfo["Display / Window"] = queryDisplayInfo(context)
                    deviceInfo["Input Devices (KB/Mouse)"] = queryInputDevices(context)
                    deviceInfo["System DNS"] = if (systemDns.isEmpty()) "(fallback 1.1.1.1/8.8.8.8)" else systemDns.joinToString(", ")
                    deviceInfo["System CA Bundle"] = querySystemCaSummary(paths)
                    deviceInfo["App"] = "${context.packageName} (targetSdk=${context.applicationInfo.targetSdkVersion})"
                    deviceInfo["XR Spatial Feature"] =
                        context.packageManager.hasSystemFeature("android.software.xr.api.spatial").toString()
                    deviceInfo["All Files Access"] = status.hasAllFilesAccess.toString()
                    deviceInfo["Battery Opt Ignored"] = queryBatteryOptIgnored(context)
                    deviceInfo["Notifications Enabled"] = queryNotificationsEnabled(context)
                    deviceInfo["Free Disk (filesDir)"] = "${context.filesDir.usableSpace / (1024 * 1024)} MB"
                    deviceInfo["Memory"] = queryMemorySummary(context)
                    deviceInfo["Runtime State"] = "${status.state} (port=${status.port}, msg=${status.message})"
                    deviceInfo["Current Session"] = currentSession?.let {
                        "${it.sessionId} (pid=${it.pid}, events=${it.totalEvents}, err=${it.errorCount}, warn=${it.warnCount})"
                    } ?: "(none)"
                    deviceInfo["Previous Session"] = previousSession?.let {
                        "${it.sessionId} [${it.status}/${it.exitCategory}: ${it.exitSummary}]"
                    } ?: "(none)"
                    deviceInfo["Workspace Path"] = paths.workspaceDir.absolutePath
                    deviceInfo["Home Path (/root)"] = paths.homeDir.absolutePath
                    deviceInfo["Diagnostics Path (/var/log/kucode)"] = paths.diagnosticsDir.absolutePath
                    deviceInfo["NativeLibDir"] = paths.nativeLibDir.absolutePath

                    val checks = mutableListOf<CheckItem>()

                    // 1-3. Fast local Android-side checks
                    checks.add(checkNativeBinaries(paths))
                    checks.add(checkExtractedRuntime(paths))

                    // 4. PRoot Gate 1
                    val prootCheck = runProotProbe(runtime)
                    checks.add(prootCheck)

                    // 5-9. Run independent POSIX probes with bounded concurrency (max 3 PRoot processes at once),
                    // batching bind-mount checks (1 PRoot run) and simple shell checks (1 PRoot run).
                    if (prootCheck.ok) {
                        val probeScript = context.assets.open("runtime-probes.cjs").bufferedReader().use { it.readText() }
                        val sem = Semaphore(MAX_CONCURRENT_PROBES)
                        val bindMountTargets = buildList {
                            add(BindMountTarget(paths.homeDir, "/root"))
                            add(BindMountTarget(paths.androidSharedDir, "/workspace/android/shared"))
                            add(BindMountTarget(paths.diagnosticsDir, PosixRuntimeConfig.GUEST_DIAGNOSTICS_DIR))
                            paths.androidSdcardDir?.takeIf { it.isDirectory && it.canWrite() }?.let { sdDir ->
                                add(BindMountTarget(sdDir, "/workspace/android/sdcard"))
                            }
                        }
                        val allNetworkChecks = networkChecks().entries.toList()
                        val httpProbeNames = setOf(
                            "Debian apt HTTP",
                            "Debian apt HTTPS (システム CA)",
                            "GitHub HTTPS (システム CA)",
                        )
                        val simpleShellChecks = allNetworkChecks
                            .filter { it.key !in httpProbeNames }
                            .map { it.key to it.value }
                        val httpChecks = allNetworkChecks
                            .filter { it.key in httpProbeNames }
                            .map { it.key to it.value }

                        val parallelChecks = coroutineScope {
                            val documentsTask = async { sem.withPermit { checkDocumentsProvider(context, runtime) } }
                            val nodeTask = async {
                                sem.withPermit {
                                    runTimedCommand(
                                        name = "Node.js & openvscode-server 実行確認",
                                        runtime = runtime,
                                        command = "${PosixRuntimeConfig.GUEST_OPENVSCODE_DIR}/node -v && ${PosixRuntimeConfig.GUEST_OPENVSCODE_BIN} --version",
                                        timeoutSeconds = 15,
                                    )
                                }
                            }
                            val ptyTask = async {
                                sem.withPermit {
                                    runTimedCommand(
                                        name = "統合ターミナル (PTY 入出力・リサイズ)",
                                        runtime = runtime,
                                        command = nativeProbeCommand("pty", probeScript),
                                        timeoutSeconds = 15,
                                    )
                                }
                            }
                            val watcherTask = async {
                                sem.withPermit {
                                    runTimedCommand(
                                        name = "ワークスペースのファイル作成通知 (@parcel/watcher)",
                                        runtime = runtime,
                                        command = nativeProbeCommand("watcher", probeScript),
                                        timeoutSeconds = 15,
                                    )
                                }
                            }
                            val bindMountsTask = async {
                                sem.withPermit { checkBindMountsBatched(runtime, bindMountTargets) }
                            }
                            val simpleShellTask = async {
                                sem.withPermit { runBatchedShellChecks(runtime, simpleShellChecks, timeoutSeconds = 20) }
                            }
                            val httpTasks = httpChecks.map { (name, command) ->
                                async { sem.withPermit { runTimedCommand(name, runtime, command, timeoutSeconds = 15) } }
                            }

                            val netResultsByName = (simpleShellTask.await() + httpTasks.awaitAll()).associateBy { it.name }
                            val orderedNetResults = allNetworkChecks.mapNotNull { netResultsByName[it.key] }

                            listOf(
                                documentsTask.await(),
                                nodeTask.await(),
                                ptyTask.await(),
                                watcherTask.await(),
                            ) + bindMountsTask.await() + orderedNetResults
                        }
                        checks.addAll(parallelChecks)
                    } else {
                        checks.add(checkDocumentsProvider(context, null))
                    }

                    // 10. Embedded HTTP server health check
                    checks.add(checkLocalServerHttp(runtime, status))

                    val tailLogs = runtime.getLogsText()
                        .lines()
                        .takeLast(80)
                        .joinToString("\n")

                    val sessionListDigest = buildString {
                        appendLine("Stored Sessions: ${sessions.size} (CLI: `kucode-logs list` / `kucode-logs show prev`)")
                        for (s in sessions.take(5)) {
                            val tag = if (s.isCurrentSession) "CURRENT" else s.status.name
                            appendLine("- ${s.sessionId} [$tag / ${s.exitCategory}] dur=${SessionLogStore.formatDurationHuman(s.durationMs)} err=${s.errorCount} warn=${s.warnCount} (${s.exitSummary})")
                        }
                    }

                    val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US).apply {
                        timeZone = TimeZone.getTimeZone("UTC")
                    }

                    formatMarkdownReport(
                        ReportInput(
                            timestampUtc = fmt.format(Date()),
                            deviceInfo = deviceInfo,
                            checks = checks,
                            recentLogs = tailLogs,
                            sessionSummaryText = sessionListDigest,
                        ),
                    )
                } finally {
                    runCatching { telemetry.captureMetricSnapshot("diagnostics_end", includePss = true) }
                }
            }
        }

    internal fun nativeProbeCommand(mode: String, script: String): String {
        require(mode == "pty" || mode == "watcher")
        return "${PosixRuntimeConfig.GUEST_OPENVSCODE_DIR}/node - $mode <<'KUCODE_PROBE_JS'\n$script\nKUCODE_PROBE_JS"
    }

    internal fun httpsSystemCaProbeCommand(
        url: String,
        nodeBin: String = "${PosixRuntimeConfig.GUEST_OPENVSCODE_DIR}/node",
    ): String = """
        $nodeBin -e '
          const fs = require("node:fs");
          const https = require("node:https");
          const caFile = process.env.SSL_CERT_FILE || "${PosixRuntimeConfig.GUEST_CA_BUNDLE}";
          const ca = fs.readFileSync(caFile, "utf8");
          if (!ca.includes("-----BEGIN CERTIFICATE-----")) {
            console.error("Empty or invalid CA bundle: " + caFile);
            process.exit(1);
          }
          const req = https.request(process.argv[1], {
            method: "HEAD",
            ca: [ca],
            rejectUnauthorized: true,
            timeout: 5000,
            headers: { "User-Agent": "KuCode-Diagnostics" },
          }, (res) => {
            res.resume();
            console.log("HTTP " + res.statusCode + " (verified via " + caFile + ")");
            process.exitCode = (res.statusCode >= 200 && res.statusCode < 400) ? 0 : 1;
          });
          req.on("timeout", () => req.destroy(new Error("ETIMEDOUT")));
          req.on("error", (e) => {
            console.error((e.code || e.message) + " (ca=" + caFile + ")");
            process.exitCode = 1;
          });
          req.end();
        ' '$url'
    """.trimIndent()

    internal fun networkChecks(): Map<String, String> {
        val node = "${PosixRuntimeConfig.GUEST_OPENVSCODE_DIR}/node"
        fun httpProbe(url: String) = """
            $node -e '
              fetch(process.argv[1], { method: "HEAD", signal: AbortSignal.timeout(5000) })
                .then(r => { console.log("HTTP " + r.status); process.exitCode = r.ok ? 0 : 1; })
                .catch(e => { console.error(e.cause?.code || e.message); process.exitCode = 1; });
            ' '$url'
        """.trimIndent()
        return linkedMapOf(
            "システム CA 証明書 & apt 設定" to """
                set -e
                ca="${'$'}{SSL_CERT_FILE:-${PosixRuntimeConfig.GUEST_CA_BUNDLE}}"
                test -r "${'$'}ca"
                count="${'$'}(grep -c -- '-----BEGIN CERTIFICATE-----' "${'$'}ca")"
                test "${'$'}count" -gt 0
                printf 'ca=%s (%s certs)\n' "${'$'}ca" "${'$'}count"
                printf 'SSL_CERT_FILE=%s\n' "${'$'}{SSL_CERT_FILE:-unset}"
                apt_cfg="${'$'}(apt-config dump APT::Sandbox::User APT::Sandbox::Seccomp Acquire::https::CaInfo)"
                printf '%s\n' "${'$'}apt_cfg"
                printf '%s\n' "${'$'}apt_cfg" | grep -q 'APT::Sandbox::User "root";'
                printf '%s\n' "${'$'}apt_cfg" | grep -q 'Acquire::https::CaInfo'
            """.trimIndent(),
            "DNS (deb.debian.org)" to "getent hosts deb.debian.org",
            "Debian apt HTTP" to httpProbe("http://deb.debian.org/debian/dists/bookworm/Release"),
            "Debian apt HTTPS (システム CA)" to httpsSystemCaProbeCommand("https://deb.debian.org/debian/dists/bookworm/Release"),
            "GitHub HTTPS (システム CA)" to httpsSystemCaProbeCommand("https://api.github.com/zen"),
            "CLI (必須: bash/apt, 任意: node/git/gh/curl/agy/copilot)" to """
                set -e
                command -v bash
                command -v apt
                for bin in node git gh curl agy copilot; do
                    printf '%s=%s\n' "${'$'}bin" "$(command -v "${'$'}bin" || echo 未導入)"
                done
            """.trimIndent(),
        )
    }

    internal fun querySystemCaSummary(paths: PosixRuntimeConfig.Paths): String {
        val caFile = paths.guestCaBundleHostFile
        if (!caFile.isFile) return "missing (${PosixRuntimeConfig.GUEST_CA_BUNDLE})"
        val count = runCatching { CaTrustSync.countCertificatesInPem(caFile.readText(Charsets.UTF_8)) }.getOrDefault(0)
        val userCount = if (paths.androidUserCaBundleFile.isFile) {
            runCatching { CaTrustSync.countCertificatesInPem(paths.androidUserCaBundleFile.readText(Charsets.UTF_8)) }.getOrDefault(0)
        } else {
            0
        }
        val source = if (File(paths.rootfsDir, "usr/sbin/update-ca-certificates").isFile) "debian+android" else "android-synced"
        return if (userCount > 0) {
            "$count certs ($source, user=$userCount)"
        } else {
            "$count certs ($source)"
        }
    }

    private fun queryPageSize(): String {
        return runCatching {
            val bytes = Os.sysconf(OsConstants._SC_PAGESIZE)
            "${bytes} bytes (${bytes / 1024}KB)"
        }.getOrDefault("unknown")
    }

    private fun querySelinuxContext(): String {
        return runCatching {
            File("/proc/self/attr/current").readText().trim().trim('\u0000')
        }.getOrDefault("unreadable")
    }

    private fun queryWebViewInfo(): String {
        return runCatching {
            val pkg = WebView.getCurrentWebViewPackage()
            if (pkg != null) "${pkg.packageName} ${pkg.versionName}" else "null"
        }.getOrDefault("unknown")
    }

    private fun queryDisplayInfo(context: Context): String {
        return runCatching {
            val dm = context.resources.displayMetrics
            val wDp = (dm.widthPixels / dm.density).toInt()
            val hDp = (dm.heightPixels / dm.density).toInt()
            "${dm.widthPixels}x${dm.heightPixels}px (${wDp}x${hDp}dp, density=${dm.density})"
        }.getOrDefault("unknown")
    }

    private fun queryInputDevices(context: Context): String {
        return runCatching {
            val im = context.getSystemService(Context.INPUT_SERVICE) as? InputManager ?: return "unavailable"
            val names = im.inputDeviceIds.toList().mapNotNull { id ->
                val dev = im.getInputDevice(id) ?: return@mapNotNull null
                if (dev.isVirtual) return@mapNotNull null
                val src = dev.sources
                val tags = mutableListOf<String>()
                if ((src and InputDevice.SOURCE_KEYBOARD) == InputDevice.SOURCE_KEYBOARD &&
                    dev.keyboardType == InputDevice.KEYBOARD_TYPE_ALPHABETIC
                ) {
                    tags.add("KB")
                }
                if ((src and InputDevice.SOURCE_MOUSE) == InputDevice.SOURCE_MOUSE) tags.add("Mouse")
                if ((src and InputDevice.SOURCE_TOUCHPAD) == InputDevice.SOURCE_TOUCHPAD) tags.add("Touchpad")
                if (tags.isEmpty()) null else "${dev.name}[${tags.joinToString("/")}]"
            }
            if (names.isEmpty()) "none detected" else names.joinToString(", ")
        }.getOrDefault("unknown")
    }

    private fun queryBatteryOptIgnored(context: Context): String {
        return runCatching {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return "unknown"
            pm.isIgnoringBatteryOptimizations(context.packageName).toString()
        }.getOrDefault("unknown")
    }

    private fun queryNotificationsEnabled(context: Context): String {
        return runCatching {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return "unknown"
            nm.areNotificationsEnabled().toString()
        }.getOrDefault("unknown")
    }

    private fun queryMemorySummary(context: Context): String {
        return runCatching {
            val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
            val mi = ActivityManager.MemoryInfo()
            am?.getMemoryInfo(mi)
            val availMb = mi.availMem / (1024 * 1024)
            val totalMb = mi.totalMem / (1024 * 1024)
            "${availMb}MB free / ${totalMb}MB total"
        }.getOrDefault("unknown")
    }

    private fun checkNativeBinaries(paths: PosixRuntimeConfig.Paths): CheckItem {
        val proot = paths.prootBin
        val loader = paths.prootLoader
        val ok = proot.exists() && proot.canExecute() && loader.exists() && loader.canExecute()
        val detail = buildString {
            appendLine("libproot.so: exists=${proot.exists()}, exec=${proot.canExecute()}, size=${proot.length()}")
            appendLine("libproot-loader.so: exists=${loader.exists()}, exec=${loader.canExecute()}, size=${loader.length()}")
        }
        return CheckItem("PRoot ネイティブバイナリ (jniLibs)", ok, detail)
    }

    private fun checkExtractedRuntime(paths: PosixRuntimeConfig.Paths): CheckItem {
        val marker = paths.versionMarker.takeIf { it.exists() }?.readText()?.trim() ?: "(none)"
        val bash = File(paths.rootfsDir, "bin/bash")
        val serverBin = File(paths.openvscodeDir, "bin/openvscode-server")
        val nodeBin = File(paths.openvscodeDir, "node")
        val ok = bash.exists() && serverBin.exists() && nodeBin.exists()
        val detail = buildString {
            appendLine("Debian seed=$marker (persistent)")
            appendLine("Managed OpenVSCode version=${paths.openvscodeVersionMarker.takeIf { it.isFile }?.readText()?.trim() ?: "unknown"} (expected=${PosixRuntimeConfig.RUNTIME_VERSION})")
            appendLine("/bin/bash: exists=${bash.exists()}, exec=${bash.canExecute()}")
            appendLine("/opt/openvscode-server/bin/openvscode-server: exists=${serverBin.exists()}, exec=${serverBin.canExecute()}")
            appendLine("/opt/openvscode-server/node: exists=${nodeBin.exists()}, exec=${nodeBin.canExecute()}")
        }
        return CheckItem("Debian rootfs & openvscode-server 展開状態", ok, detail)
    }

    private suspend fun checkDocumentsProvider(context: Context, runtime: PosixRuntimeManager?): CheckItem {
        val authority = "${context.packageName}.documents"
        val resolver = context.contentResolver
        val t0 = System.currentTimeMillis()
        val name = if (runtime == null) "Android Files ルート一覧" else "Android Files ↔ /workspace 双方向読み書き"
        var step = "共有ルートの取得"
        return try {
            val column = DocumentsContract.Root.COLUMN_DOCUMENT_ID
            val rootId = resolver.query(DocumentsContract.buildRootsUri(authority), arrayOf(column), null, null, null)
                ?.use { if (it.moveToFirst()) it.getString(it.getColumnIndexOrThrow(column)) else null }
            check(!rootId.isNullOrBlank()) { "共有ルートがありません" }
            if (runtime != null) {
                val id = UUID.randomUUID()
                val root = DocumentsContract.buildDocumentUri(authority, rootId)
                step = "一時ドキュメントの作成"
                val doc = checkNotNull(DocumentsContract.createDocument(resolver, root, "text/plain", ".kucode-files-$id"))
                runWithCleanup(
                    block = {
                        step = "Android Files の一覧に表示"
                        val idColumn = DocumentsContract.Document.COLUMN_DOCUMENT_ID
                        val children = DocumentsContract.buildChildDocumentsUri(authority, rootId)
                        val expectedId = DocumentsContract.getDocumentId(doc)
                        val listed = resolver.query(children, arrayOf(idColumn), null, null, null)?.use { cursor ->
                            val index = cursor.getColumnIndexOrThrow(idColumn)
                            var found = false
                            while (!found && cursor.moveToNext()) found = cursor.getString(index) == expectedId
                            found
                        }
                        check(listed == true) { "作成したドキュメントが一覧にありません" }
                        step = "Android Files から書き込み"
                        checkNotNull(resolver.openOutputStream(doc, "wt")).use { it.write("android-$id".toByteArray()) }
                        step = "ゲストから読み込み・上書き"
                        val result = runtime.runShellCommand(fileExchangeCommand("/workspace", id), timeoutSeconds = 10)
                        check(result.exitCode == 0) { "guest exit=${result.exitCode}" }
                        step = "Android Files からゲストの変更を読み込み"
                        val expected = "guest-$id".toByteArray()
                        val matches = checkNotNull(resolver.openInputStream(doc)).use {
                            it.readNBytes(expected.size + 1).contentEquals(expected)
                        }
                        check(matches) { "読み戻した内容が一致しません" }
                        step = "一時ドキュメントの削除"
                    },
                    cleanup = {
                        check(DocumentsContract.deleteDocument(resolver, doc)) { "一時ドキュメントの削除に失敗しました" }
                    },
                )
            }
            val detail = if (runtime == null) "ルート取得成功。PRoot 起動失敗のため双方向確認は未実行" else "作成・一覧で確認 → ゲストで照合・上書き → Android で照合 → 削除"
            CheckItem(name, true, detail, System.currentTimeMillis() - t0)
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (failure: Exception) {
            CheckItem(name, false, "$step: ${failure.message}", System.currentTimeMillis() - t0)
        }
    }

    private suspend fun checkBindMountsBatched(
        runtime: PosixRuntimeManager,
        targets: List<BindMountTarget>,
    ): List<CheckItem> {
        if (targets.isEmpty()) return emptyList()
        val t0 = System.currentTimeMillis()
        data class PreparedMount(
            val index: Int,
            val target: BindMountTarget,
            val name: String,
            val id: UUID,
            var marker: java.nio.file.Path? = null,
            var setupError: String? = null,
            var cleanupError: String? = null,
        )

        val prepared = targets.mapIndexed { index, target ->
            PreparedMount(
                index = index,
                target = target,
                name = "${target.guestDir} バインドマウントの双方向読み書き",
                id = UUID.randomUUID(),
            )
        }
        val items = arrayOfNulls<CheckItem>(targets.size)

        try {
            for (entry in prepared) {
                try {
                    val marker = Files.createFile(entry.target.hostDir.toPath().resolve(".kucode-files-${entry.id}"))
                    entry.marker = marker
                    Files.write(marker, "android-${entry.id}".toByteArray())
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (e: Exception) {
                    entry.setupError = e.message.orEmpty()
                }
            }

            val validEntries = prepared.filter { it.setupError == null && it.marker != null }
            val exitCodes: Map<Int, Int>
            val fallbackExitCode: Int
            if (validEntries.isNotEmpty()) {
                val delimiter = "__KUCODE_BM_${UUID.randomUUID()}__"
                val command = batchedBindMountCommand(
                    entries = validEntries.map { it.target.guestDir to it.id },
                    delimiter = delimiter,
                )
                val result = runtime.runShellCommand(command, timeoutSeconds = 15)
                exitCodes = parseBatchedBindMountOutput(result.output, validEntries.size, delimiter)
                fallbackExitCode = result.exitCode
            } else {
                exitCodes = emptyMap()
                fallbackExitCode = 0
            }

            val elapsed = System.currentTimeMillis() - t0
            for (entry in prepared) {
                if (entry.setupError != null) {
                    items[entry.index] = CheckItem(entry.name, false, entry.setupError.orEmpty(), elapsed)
                }
            }
            for ((validIdx, entry) in validEntries.withIndex()) {
                val code = exitCodes[validIdx]
                if (code != 0) {
                    items[entry.index] = CheckItem(
                        entry.name,
                        false,
                        "ゲストから読み込み・上書きできません (exit=${code ?: fallbackExitCode})",
                        elapsed,
                    )
                    continue
                }
                try {
                    val expected = "guest-${entry.id}".toByteArray()
                    val matches = Files.newInputStream(entry.marker!!).use {
                        it.readNBytes(expected.size + 1).contentEquals(expected)
                    }
                    items[entry.index] = if (matches) {
                        CheckItem(entry.name, true, "同じ一時ファイルを両側から照合し、削除しました", elapsed)
                    } else {
                        CheckItem(entry.name, false, "Android 側に書き込みが反映されません", elapsed)
                    }
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (e: Exception) {
                    items[entry.index] = CheckItem(entry.name, false, e.message.orEmpty(), elapsed)
                }
            }
        } finally {
            for (entry in prepared) {
                val marker = entry.marker ?: continue
                try {
                    Files.deleteIfExists(marker)
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (e: Exception) {
                    entry.cleanupError = e.message.orEmpty()
                }
            }
        }

        val finalElapsed = System.currentTimeMillis() - t0
        return prepared.mapIndexed { idx, entry ->
            val base = items[idx] ?: CheckItem(entry.name, false, "未知の診断エラー", finalElapsed)
            val cleanupErr = entry.cleanupError
            if (cleanupErr != null && base.ok) {
                base.copy(ok = false, detail = cleanupErr)
            } else {
                base
            }
        }
    }

    private suspend fun runBatchedShellChecks(
        runtime: PosixRuntimeManager,
        checks: List<Pair<String, String>>,
        timeoutSeconds: Long = 20,
    ): List<CheckItem> {
        if (checks.isEmpty()) return emptyList()
        val delimiter = "__KUCODE_SH_${UUID.randomUUID()}__"
        val t0 = System.currentTimeMillis()
        val res = runtime.runShellCommand(
            command = batchedShellChecksCommand(checks, delimiter),
            timeoutSeconds = timeoutSeconds,
        )
        val elapsed = System.currentTimeMillis() - t0
        return parseBatchedShellChecksOutput(res.output, checks, delimiter)
            .map { it.copy(durationMs = elapsed) }
    }

    internal fun batchedBindMountCommand(
        entries: List<Pair<String, UUID>>,
        delimiter: String,
    ): String {
        if (entries.isEmpty()) return ":"
        val escapedDelim = shellSingleQuote(delimiter)
        return buildString {
            appendLine("set +e")
            entries.forEachIndexed { index, (guestDir, id) ->
                appendLine("(")
                appendLine(fileExchangeCommand(guestDir, id))
                appendLine(")")
                appendLine("printf '\\n%s:%d:%d\\n' $escapedDelim $index \"$?\"")
            }
        }.trimEnd()
    }

    internal fun parseBatchedBindMountOutput(
        output: String,
        count: Int,
        delimiter: String,
    ): Map<Int, Int> {
        if (count <= 0) return emptyMap()
        val prefix = "$delimiter:"
        val results = linkedMapOf<Int, Int>()
        for (rawLine in output.lineSequence()) {
            val line = rawLine.trimEnd('\r')
            if (!line.startsWith(prefix)) continue
            val rest = line.removePrefix(prefix)
            val colonIdx = rest.indexOf(':')
            if (colonIdx <= 0) continue
            val idx = rest.substring(0, colonIdx).trim().toIntOrNull() ?: continue
            val code = rest.substring(colonIdx + 1).trim().toIntOrNull() ?: continue
            if (idx in 0 until count) {
                results[idx] = code
            }
        }
        return results
    }

    internal fun batchedShellChecksCommand(
        checks: List<Pair<String, String>>,
        delimiter: String,
    ): String {
        if (checks.isEmpty()) return ":"
        val escapedDelim = shellSingleQuote(delimiter)
        return buildString {
            appendLine("set +e")
            checks.forEachIndexed { index, (_, command) ->
                appendLine("printf '%s:START:%d\\n' $escapedDelim $index")
                appendLine("(")
                appendLine(command)
                appendLine(")")
                appendLine("printf '\\n%s:END:%d:%d\\n' $escapedDelim $index \"$?\"")
            }
        }.trimEnd()
    }

    internal fun parseBatchedShellChecksOutput(
        output: String,
        checks: List<Pair<String, String>>,
        delimiter: String,
    ): List<CheckItem> {
        if (checks.isEmpty()) return emptyList()
        val startPrefix = "$delimiter:START:"
        val endPrefix = "$delimiter:END:"
        val bodies = arrayOfNulls<StringBuilder>(checks.size)
        val exitCodes = arrayOfNulls<Int>(checks.size)
        var activeIndex: Int? = null

        for (rawLine in output.lineSequence()) {
            val line = rawLine.trimEnd('\r')
            if (line.startsWith(startPrefix)) {
                val idx = line.removePrefix(startPrefix).trim().toIntOrNull()
                if (idx != null && idx in checks.indices) {
                    activeIndex = idx
                    bodies[idx] = StringBuilder()
                } else {
                    activeIndex = null
                }
                continue
            }
            if (line.startsWith(endPrefix)) {
                val rest = line.removePrefix(endPrefix)
                val colonIdx = rest.indexOf(':')
                if (colonIdx > 0) {
                    val idx = rest.substring(0, colonIdx).trim().toIntOrNull()
                    val code = rest.substring(colonIdx + 1).trim().toIntOrNull()
                    if (idx != null && idx in checks.indices) {
                        if (code != null) {
                            exitCodes[idx] = code
                        }
                        if (activeIndex == idx) {
                            activeIndex = null
                        }
                    }
                }
                continue
            }
            val cur = activeIndex
            if (cur != null) {
                val sb = bodies[cur] ?: StringBuilder().also { bodies[cur] = it }
                if (sb.isNotEmpty()) sb.append('\n')
                sb.append(line)
            }
        }

        return checks.mapIndexed { index, (name, _) ->
            val code = exitCodes[index]
            val body = bodies[index]?.toString()?.trim().orEmpty()
            val ok = code == 0
            val detail = when {
                code != null -> if (body.isEmpty()) "exitCode=$code" else "exitCode=$code\n$body"
                bodies[index] != null -> if (body.isEmpty()) "exitCode=-1 (incomplete)" else "exitCode=-1 (incomplete)\n$body"
                else -> {
                    val fallback = output.trim()
                    if (fallback.isEmpty()) "exitCode=-1 (not reached)" else "exitCode=-1 (not reached)\n$fallback"
                }
            }
            CheckItem(name = name, ok = ok, detail = detail)
        }
    }

    private fun shellSingleQuote(value: String): String = "'${value.replace("'", "'\\''")}'"

    internal inline fun <T> runWithCleanup(block: () -> T, cleanup: () -> Unit): T {
        var primaryFailure: Throwable? = null
        try {
            return block()
        } catch (t: Throwable) {
            primaryFailure = t
            throw t
        } finally {
            val cleanupFailure = try {
                cleanup()
                null
            } catch (t: Throwable) {
                t
            }
            if (cleanupFailure != null) {
                if (primaryFailure != null) {
                    primaryFailure.addSuppressed(cleanupFailure)
                } else {
                    throw cleanupFailure
                }
            }
        }
    }

    internal fun fileExchangeCommand(guestDir: String, id: UUID): String = """
        set -eu
        file="$guestDir/.kucode-files-$id"
        printf '%s' 'android-$id' | cmp -s - "${'$'}file"
        printf '%s' 'guest-$id' > "${'$'}file"
    """.trimIndent()

    private suspend fun runProotProbe(runtime: PosixRuntimeManager): CheckItem {
        val probeCmd = "uname -a && id && grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release || true"
        val t0 = System.currentTimeMillis()
        val res = runtime.runShellCommand(probeCmd, timeoutSeconds = 15)
        val elapsed = System.currentTimeMillis() - t0
        val ok = res.exitCode == 0 && res.output.contains("Debian", ignoreCase = true)
        if (ok) {
            return CheckItem(
                name = "PRoot + Debian シェル実行 (Gate 1)",
                ok = true,
                detail = "exitCode=${res.exitCode}\n${res.output}",
                durationMs = elapsed,
            )
        }

        // Retry with PROOT_NO_SECCOMP=1 to clearly identify kernel seccomp incompatibility
        val t1 = System.currentTimeMillis()
        val retry = runtime.runShellCommand(probeCmd, timeoutSeconds = 15, forceNoSeccomp = true)
        val retryElapsed = System.currentTimeMillis() - t1
        val retryOk = retry.exitCode == 0 && retry.output.contains("Debian", ignoreCase = true)
        val combined = buildString {
            appendLine("[default] exitCode=${res.exitCode} (${elapsed}ms)")
            appendLine(res.output.trim().ifEmpty { "(no output)" })
            appendLine("[PROOT_NO_SECCOMP=1] exitCode=${retry.exitCode} (${retryElapsed}ms)")
            appendLine(retry.output.trim().ifEmpty { "(no output)" })
        }
        return CheckItem(
            name = "PRoot + Debian シェル実行 (Gate 1)",
            ok = retryOk,
            detail = combined,
            durationMs = elapsed + retryElapsed,
        )
    }

    private suspend fun runTimedCommand(
        name: String,
        runtime: PosixRuntimeManager,
        command: String,
        timeoutSeconds: Long = 15,
    ): CheckItem {
        val t0 = System.currentTimeMillis()
        val res = runtime.runShellCommand(command, timeoutSeconds = timeoutSeconds)
        val elapsed = System.currentTimeMillis() - t0
        return CheckItem(
            name = name,
            ok = res.exitCode == 0,
            detail = "exitCode=${res.exitCode}\n${res.output}",
            durationMs = elapsed,
        )
    }

    private fun checkLocalServerHttp(
        runtime: PosixRuntimeManager,
        status: PosixRuntimeManager.StatusSnapshot,
    ): CheckItem {
        val t0 = System.currentTimeMillis()
        val ok = runtime.editorAccessVerified()
        return CheckItem(
            name = "内蔵 openvscode-server 認証 (Gate 2)",
            ok = ok,
            detail = "state=${status.state}, port=${status.port}, anonymousDeniedAndEditorAuthenticated=$ok",
            durationMs = System.currentTimeMillis() - t0,
        )
    }
}
