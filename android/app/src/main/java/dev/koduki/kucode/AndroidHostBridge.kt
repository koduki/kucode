package dev.koduki.kucode

import android.app.NotificationManager
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.SecureDirectoryStream
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.BasicFileAttributeView
import java.nio.file.attribute.BasicFileAttributes
import java.util.Locale
import java.util.UUID

internal interface AndroidBridgePlatform {
    val ownPackageName: String
    val filesDir: File
    fun areNotificationsEnabled(): Boolean
    fun openFilesApp(): Boolean
}

internal data class ShareLaunchResult(
    val launched: Boolean,
    val contentUri: String?,
    val errorMessage: String? = null,
)

internal interface AndroidFileTransferPlatform {
    val cacheDir: File
    fun lookupMimeType(extension: String): String? = null
    fun createDownloadSink(): WorkspaceFileTransferPolicy.PendingDownloadSink
    fun shareStagedFile(
        stagedFile: File,
        displayName: String,
        mimeType: String,
    ): ShareLaunchResult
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
    private val fileTransferPlatform: AndroidFileTransferPlatform? = null,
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
            when {
                method == "GET" && path == "/api/v1/android/capabilities" -> {
                    200 to JSONObject().put("version", 1)
                        .put("canInstall", false)
                        .put("installMode", "files_app")
                        .put("notifications", platform.areNotificationsEnabled())
                        .put("packageName", platform.ownPackageName)
                        .put("exportSupported", fileTransferPlatform != null)
                        .put("shareSupported", fileTransferPlatform != null)
                        .put("exportRelativePath", WorkspaceFileTransferPolicy.EXPORT_RELATIVE_PATH)
                        .put("maxExportBytes", WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES)
                        .put("maxShareBytes", WorkspaceFileTransferPolicy.MAX_SHARE_BYTES)
                        .toString()
                }
                method == "POST" && path == "/api/v1/android/export" -> {
                    handleExport(body, ::answer)
                }
                method == "POST" && path == "/api/v1/android/share" -> {
                    handleShare(body, ::answer)
                }
                method == "POST" && path == "/api/v1/android/install" -> {
                    val data = parseJsonObject(body)
                    val guestPath = data.getString("path")
                    val source = AndroidInstallPolicy.resolveApk(guestPath, platform.filesDir)
                    val expected = data.optString("packageName").takeIf { it.isNotEmpty() }
                    if (expected != null) AndroidInstallPolicy.checkTarget(expected, platform.ownPackageName)
                    val relPath = prepareWorkspaceApk(guestPath, source)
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
                    val data = parseJsonObject(body)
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

    private fun handleExport(
        body: String,
        answer: (Int, String, String) -> Pair<Int, String>,
    ): Pair<Int, String> {
        val transfer = fileTransferPlatform
            ?: return answer(503, "failed", "Android file export is unavailable.")
        return try {
            val data = parseJsonObject(body)
            val guestPath = parseRequiredNonBlankString(data, "path")
            val explicitDisplayName = parseOptionalNonBlankString(data, "displayName")
            val explicitMimeType = parseOptionalNonBlankString(data, "mimeType")

            val validated = WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                guestPath = guestPath,
                filesDir = platform.filesDir,
                maxBytes = WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
            )
            val safeDisplayName = WorkspaceFileTransferPolicy.sanitizeExportDisplayName(
                explicitName = explicitDisplayName,
                sourceFileName = validated.sourceFileName,
            )
            val mimeType = WorkspaceFileTransferPolicy.validateOrDeriveMimeType(
                explicitMime = explicitMimeType,
                displayName = safeDisplayName,
                platformLookup = { ext -> transfer.lookupMimeType(ext) },
            )
            val completed = WorkspaceFileTransferPolicy.executePendingExport(
                source = validated,
                displayName = safeDisplayName,
                mimeType = mimeType,
                maxBytes = WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
                sink = transfer.createDownloadSink(),
            )
            200 to JSONObject()
                .put("version", 1)
                .put("state", "exported")
                .put("relativePath", completed.relativePath)
                .put("displayName", completed.displayName)
                .put("mimeType", completed.mimeType)
                .put("bytes", completed.bytes)
                .put("contentUri", completed.contentUri)
                .put("message", "Exported to ${completed.relativePath}/${completed.displayName}")
                .toString()
        } catch (e: IllegalArgumentException) {
            answer(400, "failed", LogRedactor.redact(e.message ?: "Invalid export request").take(240))
        } catch (_: JSONException) {
            answer(400, "failed", "Invalid JSON request payload.")
        } catch (e: IOException) {
            answer(500, "failed", "File export failed due to storage I/O error (${e.javaClass.simpleName}).")
        } catch (e: SecurityException) {
            answer(500, "failed", "File export failed due to security restriction (${e.javaClass.simpleName}).")
        }
    }

    private fun handleShare(
        body: String,
        answer: (Int, String, String) -> Pair<Int, String>,
    ): Pair<Int, String> {
        val transfer = fileTransferPlatform
            ?: return answer(503, "failed", "Android share sheet is unavailable.")
        return try {
            val data = parseJsonObject(body)
            val guestPath = parseRequiredNonBlankString(data, "path")
            val explicitMimeType = parseOptionalNonBlankString(data, "mimeType")

            val validated = WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                guestPath = guestPath,
                filesDir = platform.filesDir,
                maxBytes = WorkspaceFileTransferPolicy.MAX_SHARE_BYTES,
            )
            val safeDisplayName = WorkspaceFileTransferPolicy.sanitizeExportDisplayName(
                explicitName = null,
                sourceFileName = validated.sourceFileName,
            )
            val mimeType = WorkspaceFileTransferPolicy.validateOrDeriveMimeType(
                explicitMime = explicitMimeType,
                displayName = safeDisplayName,
                platformLookup = { ext -> transfer.lookupMimeType(ext) },
            )
            val stagedFile = WorkspaceFileTransferPolicy.stageFileForShare(
                source = validated,
                cacheDir = transfer.cacheDir,
                safeDisplayName = safeDisplayName,
                maxBytes = WorkspaceFileTransferPolicy.MAX_SHARE_BYTES,
            )
            val shareResult = try {
                transfer.shareStagedFile(stagedFile, safeDisplayName, mimeType)
            } catch (e: Exception) {
                runCatching { WorkspaceFileTransferPolicy.cleanupStagedShareFile(stagedFile, transfer.cacheDir) }
                return answer(500, "failed", "Android share sheet failed (${e.javaClass.simpleName}).")
            } catch (t: Throwable) {
                runCatching { WorkspaceFileTransferPolicy.cleanupStagedShareFile(stagedFile, transfer.cacheDir) }
                throw t
            }
            if (!shareResult.launched || shareResult.contentUri.isNullOrBlank()) {
                runCatching { WorkspaceFileTransferPolicy.cleanupStagedShareFile(stagedFile, transfer.cacheDir) }
                return answer(409, "failed", "Keep KuCode in foreground to open Android share sheet.")
            }
            200 to JSONObject()
                .put("version", 1)
                .put("state", "shared")
                .put("displayName", safeDisplayName)
                .put("mimeType", mimeType)
                .put("bytes", validated.sizeBytes)
                .put("contentUri", shareResult.contentUri)
                .put("message", "Opened Android share sheet for $safeDisplayName")
                .toString()
        } catch (e: IllegalArgumentException) {
            answer(400, "failed", LogRedactor.redact(e.message ?: "Invalid share request").take(240))
        } catch (_: JSONException) {
            answer(400, "failed", "Invalid JSON request payload.")
        } catch (e: IOException) {
            answer(500, "failed", "File share failed due to storage I/O error (${e.javaClass.simpleName}).")
        } catch (e: SecurityException) {
            answer(500, "failed", "File share failed due to security restriction (${e.javaClass.simpleName}).")
        }
    }

    private fun parseJsonObject(body: String): JSONObject =
        if (body.isBlank()) JSONObject() else JSONObject(body)

    private fun parseRequiredNonBlankString(obj: JSONObject, key: String): String {
        if (!obj.has(key) || obj.isNull(key)) {
            throw IllegalArgumentException("Missing required '$key' field.")
        }
        val value = obj.opt(key) as? String
            ?: throw IllegalArgumentException("Field '$key' must be a string.")
        if (value.isBlank()) {
            throw IllegalArgumentException("Field '$key' must not be blank.")
        }
        return value
    }

    private fun parseOptionalNonBlankString(obj: JSONObject, key: String): String? {
        if (!obj.has(key) || obj.isNull(key)) {
            return null
        }
        val value = obj.opt(key) as? String
            ?: throw IllegalArgumentException("Field '$key' must be a string.")
        if (value.isBlank()) {
            throw IllegalArgumentException("Field '$key' must not be blank.")
        }
        return value
    }

    private fun prepareWorkspaceApk(guestPath: String, source: File): String {
        val location = AndroidInstallPolicy.parseApkRootAndSegments(guestPath, platform.filesDir)
        if (location.isWorkspace) {
            try {
                WorkspaceFileTransferPolicy.openConfinedRegularFileChannel(location.rootPath, location.segments).use { ch ->
                    require(ch.size() <= maxApkBytes) { "APK exceeds staging limit" }
                }
            } catch (_: IOException) {
                throw IllegalArgumentException("APK path is outside the permitted directory or missing")
            }
            return location.segments.joinToString("/")
        }

        val workspaceDir = File(platform.filesDir, "workspace")
        val workspaceDirPath = workspaceDir.toPath().toAbsolutePath().normalize()
        if (Files.isSymbolicLink(workspaceDirPath)) {
            throw IllegalArgumentException("Workspace root directory is unsafe")
        }
        if (!Files.exists(workspaceDirPath, LinkOption.NOFOLLOW_LINKS)) {
            try {
                val filesDirPath = platform.filesDir.toPath().toAbsolutePath().normalize()
                if (Files.isSymbolicLink(filesDirPath)) {
                    throw IllegalArgumentException("Workspace root directory is unsafe")
                }
                if (!Files.exists(filesDirPath, LinkOption.NOFOLLOW_LINKS)) {
                    Files.createDirectories(filesDirPath)
                }
                Files.createDirectory(workspaceDirPath)
            } catch (_: FileAlreadyExistsException) {
                // Concurrent creator won; openConfinedDirectory below verifies NOFOLLOW_LINKS.
            } catch (_: IOException) {
                throw IllegalArgumentException("Workspace root directory is unsafe")
            }
        }

        val sanitized = source.name.replace(Regex("[^A-Za-z0-9._-]"), "_").trimStart('.')
        val safeName = if (sanitized.endsWith(".apk") && sanitized.length > 4) sanitized else "app.apk"
        val fs = workspaceDirPath.fileSystem
        val apksRel = fs.getPath("android-apks")

        try {
            var apksSdsRef: SecureDirectoryStream<Path>? = null
            try {
                WorkspaceFileTransferPolicy.openConfinedDirectory(
                    workspaceDirPath,
                    "Workspace root directory is unsafe",
                ).use { workspaceSds ->
                    val apksAttrs = try {
                        workspaceSds
                            .getFileAttributeView(apksRel, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                            ?.readAttributes()
                    } catch (_: NoSuchFileException) {
                        null
                    }
                    if (apksAttrs != null && apksAttrs.isSymbolicLink) {
                        throw IllegalArgumentException("Destination directory is unsafe")
                    }
                    if (apksAttrs != null && !apksAttrs.isDirectory) {
                        WorkspaceFileTransferPolicy.deleteEntryThroughSecureStream(workspaceSds, fs, "android-apks")
                    }
                    if (apksAttrs == null || !apksAttrs.isDirectory) {
                        if (Files.isSymbolicLink(workspaceDirPath)) {
                            throw IllegalArgumentException("Workspace root directory is unsafe")
                        }
                        val workspaceSdsAttrs = workspaceSds
                            .getFileAttributeView(BasicFileAttributeView::class.java)
                            ?.readAttributes()
                            ?: throw IllegalArgumentException("Workspace root directory is unsafe")
                        val workspaceReal = workspaceDirPath.toRealPath()
                        val workspaceRealAttrs = Files.readAttributes(
                            workspaceReal,
                            BasicFileAttributes::class.java,
                            LinkOption.NOFOLLOW_LINKS,
                        )
                        if (workspaceRealAttrs.isSymbolicLink ||
                            !workspaceRealAttrs.isDirectory ||
                            !WorkspaceFileTransferPolicy.fileKeysMatch(workspaceSdsAttrs, workspaceRealAttrs)
                        ) {
                            throw IllegalArgumentException("Workspace root directory is unsafe")
                        }
                        try {
                            Files.createDirectory(workspaceReal.resolve("android-apks"))
                        } catch (_: FileAlreadyExistsException) {
                            // Concurrent creator won; open and verify below via workspaceSds NOFOLLOW_LINKS.
                        }
                    }

                    val verifiedApksAttrs = try {
                        workspaceSds
                            .getFileAttributeView(apksRel, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                            ?.readAttributes()
                    } catch (_: NoSuchFileException) {
                        null
                    }
                    if (verifiedApksAttrs == null ||
                        verifiedApksAttrs.isSymbolicLink ||
                        !verifiedApksAttrs.isDirectory
                    ) {
                        throw IllegalArgumentException("Destination directory is unsafe")
                    }

                    apksSdsRef = WorkspaceFileTransferPolicy.openChildSecureDirectoryStream(
                        parentSds = workspaceSds,
                        childRel = apksRel,
                        errorMessage = "Destination directory is unsafe",
                    )
                }
            } catch (t: Throwable) {
                if (t is IllegalArgumentException || t is IOException) {
                    apksSdsRef?.let { runCatching { it.close() } }
                }
                throw t
            }

            apksSdsRef!!.use { apksSds ->
                val safeNameRel = fs.getPath(safeName)
                val destAttrs = try {
                    apksSds
                        .getFileAttributeView(safeNameRel, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                        ?.readAttributes()
                } catch (_: NoSuchFileException) {
                    null
                }
                if (destAttrs != null && (destAttrs.isSymbolicLink || destAttrs.isDirectory)) {
                    WorkspaceFileTransferPolicy.deleteEntryThroughSecureStream(apksSds, fs, safeName)
                }

                val tmpName = ".staging-${UUID.randomUUID()}.apk.tmp"
                val tmpRel = fs.getPath(tmpName)
                try {
                    WorkspaceFileTransferPolicy.openConfinedRegularFileChannel(
                        location.rootPath,
                        location.segments,
                    ).use { ch ->
                        require(ch.size() <= maxApkBytes) { "APK exceeds staging limit" }
                        apksSds.newByteChannel(
                            tmpRel,
                            setOf(
                                StandardOpenOption.CREATE_NEW,
                                StandardOpenOption.WRITE,
                                LinkOption.NOFOLLOW_LINKS,
                            ),
                        ).use { outChannel ->
                            val buffer = ByteBuffer.allocate(128 * 1024)
                            var total = 0L
                            while (true) {
                                buffer.clear()
                                val n = ch.read(buffer)
                                if (n < 0) break
                                if (n == 0) continue
                                total += n
                                require(total <= maxApkBytes) { "APK exceeds staging limit" }
                                buffer.flip()
                                while (buffer.hasRemaining()) {
                                    outChannel.write(buffer)
                                }
                            }
                        }
                        apksSds.move(tmpRel, apksSds, safeNameRel)
                    }
                } finally {
                    runCatching { apksSds.deleteFile(tmpRel) }
                }
            }
        } catch (_: IOException) {
            throw IllegalArgumentException("APK staging failed due to storage I/O error")
        }
        return "android-apks/$safeName"
    }

    companion object {
        internal const val MAX_APK_BYTES = 1024L * 1024L * 1024L
    }
}

internal class AndroidMediaStoreDownloadSink(
    private val contentResolver: ContentResolver,
) : WorkspaceFileTransferPolicy.PendingDownloadSink {

    override fun insertPending(
        displayName: String,
        mimeType: String,
        relativePath: String,
    ): WorkspaceFileTransferPolicy.PendingDownloadHandle {
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
            put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
            put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IOException("Failed to create MediaStore download entry")
        return Handle(
            contentResolver = contentResolver,
            uri = uri,
            requestedDisplayName = displayName,
            mimeType = mimeType,
            relativePath = relativePath,
        )
    }

    private class Handle(
        private val contentResolver: ContentResolver,
        private val uri: Uri,
        private val requestedDisplayName: String,
        private val mimeType: String,
        private val relativePath: String,
    ) : WorkspaceFileTransferPolicy.PendingDownloadHandle {
        private var writtenBytes: Long = 0L
        private var completed = false
        private var deleted = false

        override fun openOutputStream(): OutputStream {
            val raw = contentResolver.openOutputStream(uri, "w")
                ?: throw IOException("Failed to open MediaStore download output stream")
            return CountingOutputStream(raw) { count -> writtenBytes = count }
        }

        override fun markCompleted(): WorkspaceFileTransferPolicy.CompletedExport {
            val commitValues = ContentValues().apply {
                put(MediaStore.MediaColumns.IS_PENDING, 0)
            }
            val updated = contentResolver.update(uri, commitValues, null, null)
            if (updated <= 0) {
                throw IOException("Failed to finalize MediaStore download entry")
            }
            completed = true
            val storedDisplayName = queryStoredDisplayName() ?: requestedDisplayName
            return WorkspaceFileTransferPolicy.CompletedExport(
                displayName = storedDisplayName,
                relativePath = relativePath,
                mimeType = mimeType,
                bytes = writtenBytes,
                contentUri = uri.toString(),
            )
        }

        override fun deletePending() {
            if (completed || deleted) return
            deleted = true
            runCatching { contentResolver.delete(uri, null, null) }
        }

        private fun queryStoredDisplayName(): String? {
            return runCatching {
                contentResolver.query(
                    uri,
                    arrayOf(MediaStore.MediaColumns.DISPLAY_NAME),
                    null,
                    null,
                    null,
                )?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val idx = cursor.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                        if (idx >= 0) cursor.getString(idx)?.takeIf { it.isNotBlank() } else null
                    } else {
                        null
                    }
                }
            }.getOrNull()
        }
    }

    private class CountingOutputStream(
        private val delegate: OutputStream,
        private val onCount: (Long) -> Unit,
    ) : OutputStream() {
        private var count = 0L

        override fun write(b: Int) {
            delegate.write(b)
            count += 1L
            onCount(count)
        }

        override fun write(b: ByteArray, off: Int, len: Int) {
            delegate.write(b, off, len)
            count += len.toLong()
            onCount(count)
        }

        override fun flush() {
            delegate.flush()
        }

        override fun close() {
            delegate.close()
        }
    }
}

/** The bridge exposes built APKs under `/workspace` and delegates installation to Android's Files app. */
internal class AndroidHostBridge private constructor(private val context: Context) {
    private val notifications = requireNotNull(context.getSystemService(NotificationManager::class.java))
    private val currentShareHandler = ThreadLocal<((File, String, String) -> ShareLaunchResult)?>()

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

    private val fileTransferPlatform = object : AndroidFileTransferPlatform {
        override val cacheDir: File get() = context.cacheDir

        override fun lookupMimeType(extension: String): String? {
            val normalized = extension.trim().trimStart('.').lowercase(Locale.US)
            if (normalized.isEmpty()) return null
            return MimeTypeMap.getSingleton().getMimeTypeFromExtension(normalized)
        }

        override fun createDownloadSink(): WorkspaceFileTransferPolicy.PendingDownloadSink =
            AndroidMediaStoreDownloadSink(context.contentResolver)

        override fun shareStagedFile(
            stagedFile: File,
            displayName: String,
            mimeType: String,
        ): ShareLaunchResult {
            val handler = currentShareHandler.get()
                ?: return ShareLaunchResult(
                    launched = false,
                    contentUri = null,
                    errorMessage = "Keep KuCode in foreground to open Android share sheet.",
                )
            return handler(stagedFile, displayName, mimeType)
        }
    }

    private val core = AndroidHostBridgeCore(
        platform = platform,
        fileTransferPlatform = fileTransferPlatform,
    )

    fun handle(
        method: String,
        path: String,
        body: String,
        openFiles: (() -> Boolean)? = null,
        launch: (String) -> Boolean,
        shareFile: ((File, String, String) -> ShareLaunchResult)? = null,
    ): Pair<Int, String> {
        currentShareHandler.set(shareFile)
        return try {
            core.handle(
                method = method,
                path = path,
                body = body,
                openFiles = openFiles,
                launch = launch,
            )
        } finally {
            currentShareHandler.remove()
        }
    }

    companion object {
        @Volatile private var instance: AndroidHostBridge? = null
        fun get(context: Context): AndroidHostBridge = instance ?: synchronized(this) {
            instance ?: AndroidHostBridge(context.applicationContext).also { instance = it }
        }
    }
}

internal object AndroidInstallPolicy {
    internal data class ApkGuestLocation(
        val isWorkspace: Boolean,
        val rootPath: Path,
        val segments: List<String>,
    )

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

    internal fun parseApkRootAndSegments(guestPath: String, filesDir: File): ApkGuestLocation {
        require(
            guestPath.length < 4096 &&
                '\u0000' !in guestPath &&
                '\\' !in guestPath &&
                !guestPath.endsWith("/") &&
                guestPath.endsWith(".apk"),
        ) { "Expected an APK path" }
        val (isWorkspace, rootDirName, relative) = when {
            guestPath.startsWith("/workspace/") -> Triple(true, "workspace", guestPath.removePrefix("/workspace/"))
            guestPath.startsWith("/root/") -> Triple(false, "home", guestPath.removePrefix("/root/"))
            else -> throw IllegalArgumentException("APK must be under /workspace or HOME")
        }
        require(relative.isNotEmpty()) { "Expected an APK path" }
        val segments = relative.split('/')
        require(segments.isNotEmpty() && segments.none { it.isEmpty() || it == "." || it == ".." }) {
            "APK path contains invalid segments"
        }
        val rootPath = File(filesDir, rootDirName).toPath().toAbsolutePath().normalize()
        return ApkGuestLocation(
            isWorkspace = isWorkspace,
            rootPath = rootPath,
            segments = segments,
        )
    }

    fun resolveApk(guestPath: String, filesDir: File): File {
        val location = parseApkRootAndSegments(guestPath, filesDir)
        return try {
            val (resolved, _) = WorkspaceFileTransferPolicy.resolveConfinedRegularFilePath(
                rootPath = location.rootPath,
                segments = location.segments,
                errorPrefix = "APK",
            )
            resolved.toFile()
        } catch (_: IOException) {
            throw IllegalArgumentException("APK path is outside the permitted directory or missing")
        }
    }
}
