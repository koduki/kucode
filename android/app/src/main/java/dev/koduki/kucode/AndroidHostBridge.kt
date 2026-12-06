package dev.koduki.kucode

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.provider.DocumentsContract
import org.json.JSONObject
import java.io.File
import java.nio.channels.Channels
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption

internal interface AndroidBridgePlatform {
    val ownPackageName: String
    val filesDir: File
    fun areNotificationsEnabled(): Boolean
    fun openFilesApp(): Boolean
}

/**
 * Pure-JVM state machine & request router for the authenticated Android host bridge API.
 * Direct PackageInstaller sessions are disabled to eliminate REQUEST_INSTALL_PACKAGES;
 * built APKs are exposed inside `/workspace` via [KuCodeDocumentsProvider] so the user
 * installs them manually through Android's standard Files app.
 */
internal class AndroidHostBridgeCore(
    private val platform: AndroidBridgePlatform,
    private val maxApkBytes: Long = MAX_APK_BYTES,
) {
    fun handle(
        method: String,
        path: String,
        body: String,
        openFiles: (() -> Boolean)? = null,
        launch: (String) -> Boolean,
    ): Pair<Int, String> {
        fun answer(code: Int, state: String, message: String = "") =
            code to JSONObject().put("version", 1).put("state", state).put("message", message).toString()
        return try {
            val data = if (body.isBlank()) JSONObject() else JSONObject(body)
            when {
                method == "GET" && path == "/api/v1/android/capabilities" -> {
                    200 to JSONObject().put("version", 1)
                        .put("canInstall", false)
                        .put("installMode", "files_app")
                        .put("notifications", platform.areNotificationsEnabled())
                        .put("packageName", platform.ownPackageName)
                        .toString()
                }
                method == "POST" && path == "/api/v1/android/install" -> {
                    val source = AndroidInstallPolicy.resolveApk(data.getString("path"), platform.filesDir)
                    val expected = data.optString("packageName").takeIf { it.isNotEmpty() }
                    if (expected != null) AndroidInstallPolicy.checkTarget(expected, platform.ownPackageName)
                    val relPath = prepareWorkspaceApk(source)
                    val opened = runCatching {
                        (openFiles ?: { platform.openFilesApp() }).invoke()
                    }.getOrDefault(false)
                    val filesAppPath = "KuCode/$relPath"
                    200 to JSONObject()
                        .put("version", 1)
                        .put("state", "manual_install_required")
                        .put("installMode", "files_app")
                        .put("filesAppPath", filesAppPath)
                        .put("workspacePath", "/workspace/$relPath")
                        .put("filesAppOpened", opened)
                        .put("message", "Open Android Files -> $filesAppPath and tap the APK to install.")
                        .toString()
                }
                method == "GET" && path.startsWith("/api/v1/android/operations/") -> {
                    answer(404, "interrupted", "Direct APK install sessions are disabled; install via Android Files app.")
                }
                method == "POST" && path == "/api/v1/android/cancel" -> {
                    answer(404, "interrupted", "Direct APK install sessions are disabled; no active session to cancel.")
                }
                method == "POST" && path == "/api/v1/android/launch" -> {
                    val pkg = data.getString("packageName")
                    AndroidInstallPolicy.checkTarget(pkg, platform.ownPackageName, allowDevSelf = true, forLaunch = true)
                    if (launch(pkg)) answer(200, "launched")
                    else answer(409, "failed", "Keep KuCode foreground and ensure the app has a launcher activity.")
                }
                else -> answer(404, "failed", "Unknown Android bridge endpoint")
            }
        } catch (e: Exception) {
            answer(400, "failed", LogRedactor.redact(e.message ?: "Invalid request").take(240))
        }
    }

    private fun prepareWorkspaceApk(source: File): String {
        val workspaceRoot = File(platform.filesDir, "workspace").canonicalFile
        workspaceRoot.mkdirs()
        val sourcePath = source.toPath()
        if (sourcePath.startsWith(workspaceRoot.toPath())) {
            Files.newByteChannel(sourcePath, setOf(StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)).use { ch ->
                require(ch.size() <= maxApkBytes) { "APK exceeds staging limit" }
            }
            return workspaceRoot.toPath().relativize(sourcePath).toString().replace(File.separatorChar, '/')
        }

        val sanitized = source.name.replace(Regex("[^A-Za-z0-9._-]"), "_").trimStart('.')
        val safeName = if (sanitized.endsWith(".apk") && sanitized.length > 4) sanitized else "app.apk"
        val apksDir = File(workspaceRoot, "android-apks")
        require(!Files.isSymbolicLink(apksDir.toPath())) { "Destination directory is unsafe" }
        if (Files.exists(apksDir.toPath(), LinkOption.NOFOLLOW_LINKS) &&
            !Files.isDirectory(apksDir.toPath(), LinkOption.NOFOLLOW_LINKS)
        ) {
            deleteTreeNoFollow(apksDir)
        }
        apksDir.mkdirs()
        require(apksDir.canonicalFile.toPath().startsWith(workspaceRoot.toPath())) {
            "Destination directory escapes workspace"
        }

        val dest = File(apksDir, safeName)
        if (Files.isSymbolicLink(dest.toPath()) ||
            Files.isDirectory(dest.toPath(), LinkOption.NOFOLLOW_LINKS)
        ) {
            deleteTreeNoFollow(dest)
        }
        val tmp = Files.createTempFile(apksDir.toPath(), ".staging-", ".apk.tmp")
        try {
            Files.newByteChannel(sourcePath, setOf(StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)).use { ch ->
                Channels.newInputStream(ch).use { input ->
                    Files.newOutputStream(tmp).use { out ->
                        val buffer = ByteArray(128 * 1024)
                        var total = 0L
                        while (true) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            total += n
                            require(total <= maxApkBytes) { "APK exceeds staging limit" }
                            out.write(buffer, 0, n)
                        }
                    }
                }
            }
            try {
                Files.move(
                    tmp,
                    dest.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(tmp, dest.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } finally {
            Files.deleteIfExists(tmp)
        }
        return "android-apks/$safeName"
    }

    companion object {
        internal const val MAX_APK_BYTES = 1024L * 1024L * 1024L
    }
}

/** The bridge exposes built APKs under `/workspace` and delegates installation to Android's Files app. */
internal class AndroidHostBridge private constructor(private val context: Context) {
    private val notifications = requireNotNull(context.getSystemService(NotificationManager::class.java))

    private val platform = object : AndroidBridgePlatform {
        override val ownPackageName: String get() = context.packageName
        override val filesDir: File get() = context.filesDir

        override fun areNotificationsEnabled(): Boolean = notifications.areNotificationsEnabled()

        override fun openFilesApp(): Boolean {
            val authority = "${context.packageName}.documents"
            val candidates = listOf(
                Intent(Intent.ACTION_VIEW, DocumentsContract.buildRootUri(authority, WorkspaceDocumentStore.ROOT_ID)),
                Intent(Intent.ACTION_VIEW, DocumentsContract.buildRootsUri(authority)),
            )
            for (intent in candidates) {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                if (runCatching { context.startActivity(intent); true }.getOrDefault(false)) {
                    return true
                }
            }
            return false
        }
    }

    private val core = AndroidHostBridgeCore(platform)

    fun handle(
        method: String,
        path: String,
        body: String,
        openFiles: (() -> Boolean)? = null,
        launch: (String) -> Boolean,
    ): Pair<Int, String> = core.handle(
        method = method,
        path = path,
        body = body,
        openFiles = openFiles,
        launch = launch,
    )

    companion object {
        @Volatile private var instance: AndroidHostBridge? = null
        fun get(context: Context): AndroidHostBridge = instance ?: synchronized(this) {
            instance ?: AndroidHostBridge(context.applicationContext).also { instance = it }
        }
    }
}

internal object AndroidInstallPolicy {
    private val packagePattern = Regex("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+")
    fun checkTarget(
        packageName: String,
        ownPackage: String,
        allowDevSelf: Boolean = false,
        forLaunch: Boolean = false,
    ) {
        require(packagePattern.matches(packageName)) { "Invalid package name" }
        require(packageName != "dev.koduki.kucode") {
            if (forLaunch) "Stable KuCode cannot be launched through this bridge"
            else "Stable KuCode cannot be changed through this bridge"
        }
        require(allowDevSelf || packageName != ownPackage) { "Cannot replace the running host through this bridge" }
    }

    fun resolveApk(guestPath: String, filesDir: File): File {
        require(guestPath.length < 4096 && '\u0000' !in guestPath && guestPath.endsWith(".apk")) { "Expected an APK path" }
        val root = when {
            guestPath.startsWith("/workspace/") -> File(filesDir, "workspace")
            guestPath.startsWith("/root/") -> File(filesDir, "home")
            else -> throw IllegalArgumentException("APK must be under /workspace or HOME")
        }.canonicalFile
        val relative = guestPath.substringAfter('/', "").substringAfter('/', "")
        val input = File(root, relative)
        require(!Files.isSymbolicLink(input.toPath())) { "APK path must be a regular file" }
        val resolved = input.canonicalFile
        require(resolved.toPath().startsWith(root.toPath()) && resolved.isFile) { "APK path is outside the permitted directory or missing" }
        return resolved
    }
}
