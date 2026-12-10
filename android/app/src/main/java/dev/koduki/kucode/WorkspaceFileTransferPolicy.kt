package dev.koduki.kucode

import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.BasicFileAttributes
import java.util.Locale
import java.util.UUID

/**
 * Pure-JVM `/workspace` regular-file confinement, MediaStore pending export lifecycle,
 * share-cache staging/pruning, and filename/MIME sanitization policy.
 *
 * All validation errors intentionally use structural messages without echoing raw guest paths,
 * host paths, or filenames so diagnostic bundles and HTTP error responses remain redacted.
 */
internal object WorkspaceFileTransferPolicy {

    const val MAX_EXPORT_BYTES: Long = 268_435_456L
    const val MAX_SHARE_BYTES: Long = 104_857_600L
    const val EXPORT_RELATIVE_PATH: String = "Download/KuCode"
    const val FILE_SHARE_CACHE_SUBDIR: String = "file-share"
    const val DEFAULT_MAX_RETAINED_SHARE_ENTRIES: Int = 3

    private const val MAX_GUEST_PATH_CHARS = 4096
    private const val MAX_DISPLAY_NAME_CHARS = 200
    private const val MAX_MIME_LENGTH = 127
    private const val STREAM_BUFFER_BYTES = 64 * 1024
    private const val DEFAULT_EXPORT_FILENAME = "export.bin"
    private const val WORKSPACE_PREFIX = "/workspace/"
    private const val FAT_RESERVED_CHARS = ":*?\"<>|"

    private val STRICT_MIME_REGEX = Regex("^[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+$")

    private val BUILTIN_MIME_BY_EXT: Map<String, String> = mapOf(
        "txt" to "text/plain",
        "log" to "text/plain",
        "md" to "text/markdown",
        "markdown" to "text/markdown",
        "json" to "application/json",
        "jsonl" to "text/plain",
        "ndjson" to "text/plain",
        "csv" to "text/csv",
        "tsv" to "text/tab-separated-values",
        "html" to "text/html",
        "htm" to "text/html",
        "xml" to "application/xml",
        "css" to "text/css",
        "js" to "text/javascript",
        "mjs" to "text/javascript",
        "cjs" to "text/javascript",
        "ts" to "text/plain",
        "tsx" to "text/plain",
        "jsx" to "text/plain",
        "kt" to "text/plain",
        "kts" to "text/plain",
        "java" to "text/plain",
        "py" to "text/plain",
        "sh" to "text/plain",
        "bash" to "text/plain",
        "yaml" to "text/plain",
        "yml" to "text/plain",
        "toml" to "text/plain",
        "ini" to "text/plain",
        "conf" to "text/plain",
        "properties" to "text/plain",
        "gradle" to "text/plain",
        "sql" to "text/plain",
        "rs" to "text/plain",
        "go" to "text/plain",
        "c" to "text/plain",
        "h" to "text/plain",
        "cpp" to "text/plain",
        "hpp" to "text/plain",
        "diff" to "text/plain",
        "patch" to "text/plain",
        "pdf" to "application/pdf",
        "zip" to "application/zip",
        "gz" to "application/gzip",
        "tgz" to "application/gzip",
        "tar" to "application/x-tar",
        "wasm" to "application/wasm",
        "apk" to "application/vnd.android.package-archive",
        "png" to "image/png",
        "jpg" to "image/jpeg",
        "jpeg" to "image/jpeg",
        "webp" to "image/webp",
        "gif" to "image/gif",
        "ico" to "image/x-icon",
        "svg" to "image/svg+xml",
        "mp4" to "video/mp4",
        "webm" to "video/webm",
        "mp3" to "audio/mpeg",
        "wav" to "audio/wav",
        "ogg" to "audio/ogg",
    )

    data class ValidatedWorkspaceFile(
        val guestPath: String,
        val hostPath: Path,
        val sourceFileName: String,
        val sizeBytes: Long,
    )

    data class CompletedExport(
        val displayName: String,
        val relativePath: String,
        val mimeType: String,
        val bytes: Long,
        val contentUri: String,
    )

    interface PendingDownloadHandle {
        fun openOutputStream(): OutputStream
        fun markCompleted(): CompletedExport
        fun deletePending()
    }

    interface PendingDownloadSink {
        fun insertPending(
            displayName: String,
            mimeType: String,
            relativePath: String,
        ): PendingDownloadHandle
    }

    fun resolveWorkspaceRegularFile(
        guestPath: String,
        filesDir: File,
        maxBytes: Long,
    ): ValidatedWorkspaceFile {
        if (maxBytes < 0L) {
            throw IllegalArgumentException("Transfer byte limit must be non-negative")
        }
        if (guestPath.isBlank() ||
            guestPath.length >= MAX_GUEST_PATH_CHARS ||
            '\u0000' in guestPath ||
            '\\' in guestPath ||
            !guestPath.startsWith(WORKSPACE_PREFIX) ||
            guestPath.endsWith("/")
        ) {
            throw IllegalArgumentException("Workspace path must reference a valid file under /workspace/")
        }

        val relative = guestPath.removePrefix(WORKSPACE_PREFIX)
        if (relative.isEmpty()) {
            throw IllegalArgumentException("Workspace path must reference a file inside /workspace/")
        }
        val segments = relative.split('/')
        if (segments.isEmpty() || segments.any { it.isEmpty() || it == "." || it == ".." }) {
            throw IllegalArgumentException("Workspace path contains invalid or empty segments")
        }

        val workspacePath = File(filesDir, "workspace").toPath()
        if (Files.isSymbolicLink(workspacePath) ||
            !Files.isDirectory(workspacePath, LinkOption.NOFOLLOW_LINKS)
        ) {
            throw IllegalArgumentException("Workspace root directory is unavailable")
        }
        val workspaceReal = try {
            workspacePath.toRealPath()
        } catch (_: IOException) {
            throw IllegalArgumentException("Workspace root directory cannot be resolved")
        }

        var current = workspaceReal
        for (i in segments.indices) {
            current = current.resolve(segments[i])
            if (Files.isSymbolicLink(current)) {
                throw IllegalArgumentException("Workspace path must not traverse symbolic links")
            }
            if (i < segments.lastIndex && !Files.isDirectory(current, LinkOption.NOFOLLOW_LINKS)) {
                throw IllegalArgumentException("Workspace parent path is not an accessible directory")
            }
        }

        val attrs = try {
            Files.readAttributes(current, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
        } catch (_: IOException) {
            throw IllegalArgumentException("Workspace file does not exist or cannot be inspected")
        }
        if (attrs.isSymbolicLink || !attrs.isRegularFile) {
            throw IllegalArgumentException("Workspace target must be a regular file")
        }

        val realTarget = try {
            current.toRealPath()
        } catch (_: IOException) {
            throw IllegalArgumentException("Workspace target cannot be resolved")
        }
        if (realTarget == workspaceReal || !realTarget.startsWith(workspaceReal)) {
            throw IllegalArgumentException("Workspace target escapes workspace root")
        }

        val sizeBytes = attrs.size()
        if (sizeBytes < 0L || sizeBytes > maxBytes) {
            throw IllegalArgumentException("Workspace file exceeds maximum allowed transfer size")
        }

        return ValidatedWorkspaceFile(
            guestPath = guestPath,
            hostPath = realTarget,
            sourceFileName = segments.last(),
            sizeBytes = sizeBytes,
        )
    }

    fun sanitizeExportDisplayName(explicitName: String?, sourceFileName: String): String {
        if (explicitName != null) {
            validateExplicitDisplayName(explicitName)
            return explicitName
        }
        return sanitizeDerivedDisplayName(sourceFileName, DEFAULT_EXPORT_FILENAME)
    }

    fun validateOrDeriveMimeType(
        explicitMime: String?,
        displayName: String,
        platformLookup: (String) -> String? = { null },
    ): String {
        if (explicitMime != null) {
            if (explicitMime.length > MAX_MIME_LENGTH || !STRICT_MIME_REGEX.matches(explicitMime)) {
                throw IllegalArgumentException("Invalid MIME type format")
            }
            return explicitMime.lowercase(Locale.US)
        }

        val ext = extractExtensionLower(displayName)
        if (ext != null) {
            BUILTIN_MIME_BY_EXT[ext]?.let { return it }
            val lookedUp = runCatching { platformLookup(ext) }.getOrNull()?.trim()
            if (!lookedUp.isNullOrEmpty() &&
                lookedUp.length <= MAX_MIME_LENGTH &&
                STRICT_MIME_REGEX.matches(lookedUp)
            ) {
                return lookedUp.lowercase(Locale.US)
            }
        }
        return "application/octet-stream"
    }

    fun executePendingExport(
        source: ValidatedWorkspaceFile,
        displayName: String,
        mimeType: String,
        maxBytes: Long,
        sink: PendingDownloadSink,
    ): CompletedExport {
        if (maxBytes < 0L) {
            throw IllegalArgumentException("Transfer byte limit must be non-negative")
        }
        validateExplicitDisplayName(displayName)
        if (mimeType.length > MAX_MIME_LENGTH || !STRICT_MIME_REGEX.matches(mimeType)) {
            throw IllegalArgumentException("Invalid MIME type format")
        }
        if (Files.isSymbolicLink(source.hostPath) ||
            !Files.isRegularFile(source.hostPath, LinkOption.NOFOLLOW_LINKS)
        ) {
            throw IllegalArgumentException("Workspace target is not a regular file")
        }

        Files.newByteChannel(source.hostPath, setOf(StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)).use { channel ->
            val handle = sink.insertPending(displayName, mimeType.lowercase(Locale.US), EXPORT_RELATIVE_PATH)
            return try {
                val channelSize = channel.size()
                if (channelSize < 0L || channelSize > maxBytes) {
                    throw IllegalArgumentException("Workspace file exceeds maximum allowed export size")
                }
                handle.openOutputStream().use { out ->
                    val buffer = ByteArray(STREAM_BUFFER_BYTES)
                    val byteBuffer = ByteBuffer.wrap(buffer)
                    var total = 0L
                    while (true) {
                        byteBuffer.clear()
                        val read = channel.read(byteBuffer)
                        if (read < 0) break
                        if (read == 0) continue
                        total += read
                        if (total > maxBytes) {
                            throw IllegalArgumentException("Workspace file exceeds maximum allowed export size")
                        }
                        out.write(buffer, 0, read)
                    }
                }
                handle.markCompleted()
            } catch (t: Throwable) {
                runCatching { handle.deletePending() }
                throw t
            }
        }
    }

    fun stageFileForShare(
        source: ValidatedWorkspaceFile,
        cacheDir: File,
        safeDisplayName: String,
        maxBytes: Long = MAX_SHARE_BYTES,
        maxRetainedEntries: Int = DEFAULT_MAX_RETAINED_SHARE_ENTRIES,
    ): File {
        if (maxBytes < 0L) {
            throw IllegalArgumentException("Transfer byte limit must be non-negative")
        }
        validateExplicitDisplayName(safeDisplayName)
        if (Files.isSymbolicLink(source.hostPath) ||
            !Files.isRegularFile(source.hostPath, LinkOption.NOFOLLOW_LINKS)
        ) {
            throw IllegalArgumentException("Workspace target is not a regular file")
        }

        val shareRoot = File(cacheDir, FILE_SHARE_CACHE_SUBDIR)
        val shareRootPath = shareRoot.toPath()
        if (Files.isSymbolicLink(shareRootPath)) {
            throw IllegalArgumentException("Share cache root must not be a symbolic link")
        }
        if (!Files.exists(shareRootPath, LinkOption.NOFOLLOW_LINKS)) {
            shareRoot.mkdirs()
        }
        if (Files.isSymbolicLink(shareRootPath) ||
            !Files.isDirectory(shareRootPath, LinkOption.NOFOLLOW_LINKS)
        ) {
            throw IllegalArgumentException("Share cache root is not an accessible directory")
        }
        val shareRootReal = shareRootPath.toRealPath()

        pruneShareCacheEntries(shareRoot, maxRetainedEntries)

        val stageDirPath = Files.createDirectory(shareRootReal.resolve(UUID.randomUUID().toString()))
        val stagedPath = stageDirPath.resolve(safeDisplayName)
        if (stagedPath.parent != stageDirPath || !stagedPath.startsWith(stageDirPath)) {
            runCatching { deleteTreeNoFollow(stageDirPath) }
            throw IllegalArgumentException("Invalid staged share filename")
        }

        return try {
            Files.newByteChannel(source.hostPath, setOf(StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)).use { channel ->
                val channelSize = channel.size()
                if (channelSize < 0L || channelSize > maxBytes) {
                    throw IllegalArgumentException("Workspace file exceeds maximum allowed share size")
                }
                Files.newOutputStream(
                    stagedPath,
                    StandardOpenOption.CREATE_NEW,
                    StandardOpenOption.WRITE,
                ).use { out ->
                    val buffer = ByteArray(STREAM_BUFFER_BYTES)
                    val byteBuffer = ByteBuffer.wrap(buffer)
                    var total = 0L
                    while (true) {
                        byteBuffer.clear()
                        val read = channel.read(byteBuffer)
                        if (read < 0) break
                        if (read == 0) continue
                        total += read
                        if (total > maxBytes) {
                            throw IllegalArgumentException("Workspace file exceeds maximum allowed share size")
                        }
                        out.write(buffer, 0, read)
                    }
                }
            }
            stagedPath.toFile()
        } catch (t: Throwable) {
            runCatching { deleteTreeNoFollow(stageDirPath) }
            throw t
        }
    }

    fun cleanupStagedShareFile(stagedFile: File, cacheDir: File) {
        val shareRootPath = File(cacheDir, FILE_SHARE_CACHE_SUBDIR).toPath()
        if (Files.isSymbolicLink(shareRootPath) ||
            !Files.isDirectory(shareRootPath, LinkOption.NOFOLLOW_LINKS)
        ) {
            return
        }
        val shareRootReal = runCatching { shareRootPath.toRealPath() }.getOrNull() ?: return
        val normalizedStaged = stagedFile.toPath().toAbsolutePath().normalize()
        val stageDir = normalizedStaged.parent ?: return
        val grandParent = stageDir.parent ?: return
        if (Files.isSymbolicLink(grandParent)) return
        val grandParentReal = runCatching { grandParent.toRealPath() }.getOrNull() ?: return
        if (grandParentReal != shareRootReal) return

        val entryName = stageDir.fileName?.toString() ?: return
        if (entryName.isEmpty() || entryName == "." || entryName == "..") return
        val candidateDir = shareRootReal.resolve(entryName)
        if (candidateDir.parent != shareRootReal || candidateDir == shareRootReal) return
        runCatching { deleteTreeNoFollow(candidateDir) }
    }

    private fun pruneShareCacheEntries(shareRoot: File, maxRetainedEntries: Int) {
        val keepPriorCount = (maxRetainedEntries - 1).coerceAtLeast(0)
        val existingEntries = shareRoot.listFiles()?.toList().orEmpty()
        if (existingEntries.size <= keepPriorCount) return

        val sortedOldestFirst = existingEntries.sortedWith(
            compareBy<File>(
                { entry ->
                    runCatching {
                        Files.getLastModifiedTime(entry.toPath(), LinkOption.NOFOLLOW_LINKS).toMillis()
                    }.getOrElse { entry.lastModified() }
                },
                { it.name },
            ),
        )
        val deleteCount = (sortedOldestFirst.size - keepPriorCount).coerceAtLeast(0)
        for (idx in 0 until deleteCount) {
            runCatching { deleteTreeNoFollow(sortedOldestFirst[idx]) }
        }
    }

    internal fun validateExplicitDisplayName(name: String) {
        if (name.isBlank() ||
            name.length > MAX_DISPLAY_NAME_CHARS ||
            name == "." ||
            name == ".." ||
            name.startsWith('.') ||
            name.any { isDisallowedFilenameChar(it) }
        ) {
            throw IllegalArgumentException("Invalid export display name")
        }
    }

    internal fun sanitizeDerivedDisplayName(rawLeafName: String, fallback: String): String {
        val replaced = buildString(rawLeafName.length) {
            for (ch in rawLeafName) {
                append(if (isDisallowedFilenameChar(ch)) '_' else ch)
            }
        }
        val stripped = replaced.trim().trimStart('.').trim()
        if (stripped.isEmpty() || stripped == "." || stripped == "..") {
            return fallback
        }
        val clamped = clampFilenamePreservingExtension(stripped, MAX_DISPLAY_NAME_CHARS)
            .trimStart('.')
            .trim()
        return if (clamped.isEmpty() || clamped == "." || clamped == "..") fallback else clamped
    }

    private fun isDisallowedFilenameChar(ch: Char): Boolean =
        ch == '/' ||
            ch == '\\' ||
            ch == '\u0000' ||
            ch.code < 0x20 ||
            ch.code == 0x7F ||
            ch in FAT_RESERVED_CHARS

    private fun clampFilenamePreservingExtension(name: String, maxLen: Int): String {
        if (name.length <= maxLen) return name
        val lastDot = name.lastIndexOf('.')
        if (lastDot > 0 && lastDot < name.length - 1) {
            val ext = name.substring(lastDot)
            if (ext.length < maxLen) {
                val baseBudget = maxLen - ext.length
                val rawBase = trimTrailingHighSurrogate(name.substring(0, lastDot).take(baseBudget))
                if (rawBase.isNotEmpty() && rawBase.any { it != '.' }) {
                    return rawBase + ext
                }
            }
        }
        return trimTrailingHighSurrogate(name.take(maxLen))
    }

    private fun trimTrailingHighSurrogate(value: String): String {
        if (value.isNotEmpty() && Character.isHighSurrogate(value.last())) {
            return value.substring(0, value.length - 1)
        }
        return value
    }

    private fun extractExtensionLower(displayName: String): String? {
        val dotIdx = displayName.lastIndexOf('.')
        if (dotIdx <= 0 || dotIdx >= displayName.length - 1) return null
        return displayName.substring(dotIdx + 1).lowercase(Locale.US)
    }
}
