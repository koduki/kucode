package dev.koduki.kucode

import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.channels.SeekableByteChannel
import java.nio.file.DirectoryIteratorException
import java.nio.file.FileAlreadyExistsException
import java.nio.file.FileSystem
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

    private fun validateRelativeSegments(relativeSegments: List<String>) {
        if (relativeSegments.isEmpty() || relativeSegments.any {
                it.isEmpty() || it == "." || it == ".." || '/' in it || '\\' in it || '\u0000' in it
            }
        ) {
            throw IllegalArgumentException("Workspace path contains invalid or empty segments")
        }
    }

    private fun parseWorkspaceGuestSegments(guestPath: String): List<String> {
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
        validateRelativeSegments(segments)
        return segments
    }

    internal fun fileKeysMatch(first: BasicFileAttributes, second: BasicFileAttributes): Boolean {
        val firstKey = first.fileKey()
        val secondKey = second.fileKey()
        return (firstKey == null && secondKey == null) || (firstKey != null && firstKey == secondKey)
    }

    internal fun openConfinedDirectory(dirPath: Path, errorMessage: String): SecureDirectoryStream<Path> {
        val targetDir = dirPath.toAbsolutePath().normalize()
        val parent = targetDir.parent
        val dirName = targetDir.fileName
        var openedChild: SecureDirectoryStream<Path>? = null
        return try {
            if (parent != null && dirName != null) {
                Files.newDirectoryStream(parent).use { parentDs ->
                    val parentSds = parentDs as? SecureDirectoryStream<Path>
                        ?: throw IllegalArgumentException(errorMessage)
                    val dirAttrs = parentSds
                        .getFileAttributeView(dirName, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                        ?.readAttributes()
                        ?: throw IllegalArgumentException(errorMessage)
                    if (dirAttrs.isSymbolicLink || !dirAttrs.isDirectory) {
                        throw IllegalArgumentException(errorMessage)
                    }
                    openedChild = openChildSecureDirectoryStream(parentSds, dirName, errorMessage)
                }
                openedChild!!
            } else {
                if (Files.isSymbolicLink(targetDir) || !Files.isDirectory(targetDir, LinkOption.NOFOLLOW_LINKS)) {
                    throw IllegalArgumentException(errorMessage)
                }
                val rootDs = Files.newDirectoryStream(targetDir)
                val rootSds = rootDs as? SecureDirectoryStream<Path>
                    ?: run {
                        runCatching { rootDs.close() }
                        throw IllegalArgumentException(errorMessage)
                    }
                openedChild = rootSds
                val openedAttrs = rootSds.getFileAttributeView(BasicFileAttributeView::class.java)?.readAttributes()
                if (openedAttrs == null || openedAttrs.isSymbolicLink || !openedAttrs.isDirectory) {
                    throw IllegalArgumentException(errorMessage)
                }
                rootSds
            }
        } catch (t: Throwable) {
            if (t is IllegalArgumentException || t is IOException) {
                openedChild?.let { runCatching { it.close() } }
            }
            if (t is IOException) {
                throw IllegalArgumentException(errorMessage)
            }
            throw t
        }
    }

    internal fun openChildSecureDirectoryStream(
        parentSds: SecureDirectoryStream<Path>,
        childRel: Path,
        errorMessage: String,
    ): SecureDirectoryStream<Path> {
        val childDs = try {
            parentSds.newDirectoryStream(childRel, LinkOption.NOFOLLOW_LINKS)
        } catch (_: IOException) {
            throw IllegalArgumentException(errorMessage)
        }
        val childSds = childDs as? SecureDirectoryStream<Path>
            ?: run {
                runCatching { childDs.close() }
                throw IllegalArgumentException(errorMessage)
            }
        var success = false
        return try {
            val attrs = childSds.getFileAttributeView(BasicFileAttributeView::class.java)?.readAttributes()
            if (attrs == null || attrs.isSymbolicLink || !attrs.isDirectory) {
                throw IllegalArgumentException(errorMessage)
            }
            success = true
            childSds
        } catch (_: IOException) {
            throw IllegalArgumentException(errorMessage)
        } finally {
            if (!success) {
                runCatching { childSds.close() }
            }
        }
    }

    internal fun deleteEntryThroughSecureStream(
        parentSds: SecureDirectoryStream<Path>,
        fs: FileSystem,
        entryName: String,
    ) {
        if (entryName.isEmpty() ||
            entryName == "." ||
            entryName == ".." ||
            '/' in entryName ||
            '\\' in entryName ||
            '\u0000' in entryName
        ) {
            throw IllegalArgumentException("Invalid directory entry name")
        }
        val entryRel = fs.getPath(entryName)
        val attrs = try {
            parentSds
                .getFileAttributeView(entryRel, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                ?.readAttributes()
        } catch (_: NoSuchFileException) {
            return
        } ?: return

        if (attrs.isSymbolicLink || !attrs.isDirectory) {
            try {
                parentSds.deleteFile(entryRel)
            } catch (_: NoSuchFileException) {
                // Already removed concurrently.
            }
            return
        }

        val childDs = try {
            parentSds.newDirectoryStream(entryRel, LinkOption.NOFOLLOW_LINKS)
        } catch (_: NoSuchFileException) {
            return
        }
        val childSds = childDs as? SecureDirectoryStream<Path>
            ?: run {
                runCatching { childDs.close() }
                throw IOException("SecureDirectoryStream is required for confined deletion")
            }
        childSds.use { sds ->
            val childNames = mutableListOf<String>()
            val iterator = sds.iterator()
            while (true) {
                val childPath = try {
                    if (!iterator.hasNext()) break
                    iterator.next()
                } catch (die: DirectoryIteratorException) {
                    val cause = die.cause
                    if (cause is NoSuchFileException) break
                    throw cause ?: die
                }
                val childName = childPath.fileName?.toString() ?: continue
                if (childName.isEmpty() || childName == "." || childName == "..") continue
                childNames.add(childName)
            }
            for (childName in childNames) {
                deleteEntryThroughSecureStream(sds, fs, childName)
            }
        }
        try {
            parentSds.deleteDirectory(entryRel)
        } catch (_: NoSuchFileException) {
            // Already removed concurrently.
        }
    }

    private inline fun <T> withConfinedLeafParent(
        rootDir: Path,
        relativeSegments: List<String>,
        errorMessage: String = "Workspace target is not an accessible regular file",
        block: (leafParentSds: SecureDirectoryStream<Path>, leafRel: Path) -> T,
    ): T {
        validateRelativeSegments(relativeSegments)
        val targetRoot = rootDir.toAbsolutePath().normalize()
        val fs = targetRoot.fileSystem
        return try {
            var currentSds: SecureDirectoryStream<Path>? = null
            try {
                currentSds = openConfinedDirectory(targetRoot, errorMessage)
                for (i in 0 until relativeSegments.lastIndex) {
                    val segRel = fs.getPath(relativeSegments[i])
                    val prevSds = currentSds!!
                    var nextDs: java.nio.file.DirectoryStream<Path>? = null
                    try {
                        val segAttrs = prevSds
                            .getFileAttributeView(segRel, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                            ?.readAttributes()
                            ?: throw IllegalArgumentException(errorMessage)
                        if (segAttrs.isSymbolicLink || !segAttrs.isDirectory) {
                            throw IllegalArgumentException(errorMessage)
                        }
                        nextDs = prevSds.newDirectoryStream(segRel, LinkOption.NOFOLLOW_LINKS)
                    } finally {
                        currentSds = null
                        if (nextDs != null) {
                            try {
                                prevSds.close()
                            } catch (closeErr: Throwable) {
                                runCatching { nextDs.close() }
                                throw closeErr
                            }
                        } else {
                            runCatching { prevSds.close() }
                        }
                    }
                    val nextSds = nextDs as? SecureDirectoryStream<Path>
                        ?: run {
                            runCatching { nextDs?.close() }
                            throw IllegalArgumentException(errorMessage)
                        }
                    val openedAttrs = try {
                        nextSds.getFileAttributeView(BasicFileAttributeView::class.java)?.readAttributes()
                    } catch (t: Throwable) {
                        runCatching { nextSds.close() }
                        throw t
                    }
                    if (openedAttrs == null || openedAttrs.isSymbolicLink || !openedAttrs.isDirectory) {
                        runCatching { nextSds.close() }
                        throw IllegalArgumentException(errorMessage)
                    }
                    currentSds = nextSds
                }
                val leafParentSds = currentSds!!
                val leafRel = fs.getPath(relativeSegments.last())
                var blockSucceeded = false
                try {
                    val result = block(leafParentSds, leafRel)
                    blockSucceeded = true
                    result
                } finally {
                    currentSds = null
                    if (blockSucceeded) {
                        leafParentSds.close()
                    } else {
                        runCatching { leafParentSds.close() }
                    }
                }
            } finally {
                currentSds?.let { sds -> runCatching { sds.close() } }
            }
        } catch (_: IOException) {
            throw IllegalArgumentException(errorMessage)
        }
    }

    internal fun openConfinedRegularFileChannel(
        rootDir: Path,
        relativeSegments: List<String>,
    ): SeekableByteChannel {
        return withConfinedLeafParent(rootDir, relativeSegments) { leafParentSds, leafRel ->
            val attrsBefore = leafParentSds
                .getFileAttributeView(leafRel, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                ?.readAttributes()
                ?: throw IllegalArgumentException("Workspace target is not an accessible regular file")
            if (attrsBefore.isSymbolicLink || !attrsBefore.isRegularFile) {
                throw IllegalArgumentException("Workspace target is not an accessible regular file")
            }
            val channel = leafParentSds.newByteChannel(
                leafRel,
                setOf(StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS),
            )
            var success = false
            try {
                val attrsAfter = leafParentSds
                    .getFileAttributeView(leafRel, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                    ?.readAttributes()
                if (attrsAfter == null ||
                    attrsAfter.isSymbolicLink ||
                    !attrsAfter.isRegularFile ||
                    (attrsBefore.fileKey() != null && attrsBefore.fileKey() != attrsAfter.fileKey())
                ) {
                    throw IllegalArgumentException("Workspace target is not an accessible regular file")
                }
                success = true
                channel
            } finally {
                if (!success) {
                    runCatching { channel.close() }
                }
            }
        }
    }

    internal fun resolveConfinedRegularFilePath(
        rootPath: Path,
        segments: List<String>,
        errorPrefix: String,
    ): Pair<Path, BasicFileAttributes> {
        val normalizedRoot = rootPath.toAbsolutePath().normalize()
        val fallbackMessage = "$errorPrefix path is outside the permitted directory or missing"
        return withConfinedLeafParent(normalizedRoot, segments, fallbackMessage) { leafParentSds, leafRel ->
            val attrs = leafParentSds
                .getFileAttributeView(leafRel, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                ?.readAttributes()
                ?: throw IllegalArgumentException("$errorPrefix file does not exist or cannot be inspected")
            if (attrs.isSymbolicLink || !attrs.isRegularFile) {
                throw IllegalArgumentException("$errorPrefix target must be a regular file")
            }

            if (Files.isSymbolicLink(normalizedRoot)) {
                throw IllegalArgumentException("$errorPrefix root directory cannot be resolved")
            }
            val rootReal = try {
                normalizedRoot.toRealPath()
            } catch (_: IOException) {
                throw IllegalArgumentException("$errorPrefix root directory cannot be resolved")
            }
            val candidatePath = segments.fold(rootReal) { acc, seg -> acc.resolve(seg) }
            val realTarget = try {
                candidatePath.toRealPath()
            } catch (_: IOException) {
                throw IllegalArgumentException("$errorPrefix target cannot be resolved")
            }
            if (realTarget == rootReal || !realTarget.startsWith(rootReal)) {
                throw IllegalArgumentException("$errorPrefix target escapes permitted root")
            }

            val realAttrs = try {
                Files.readAttributes(realTarget, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
            } catch (_: IOException) {
                throw IllegalArgumentException("$errorPrefix file does not exist or cannot be inspected")
            }
            if (realAttrs.isSymbolicLink ||
                !realAttrs.isRegularFile ||
                (attrs.fileKey() != null && attrs.fileKey() != realAttrs.fileKey())
            ) {
                throw IllegalArgumentException("$errorPrefix target must be a regular file")
            }

            realTarget to attrs
        }
    }

    private fun openConfinedWorkspaceChannel(source: ValidatedWorkspaceFile): SeekableByteChannel {
        val segments = parseWorkspaceGuestSegments(source.guestPath)
        val normalized = source.hostPath.normalize()
        var cursor: Path? = normalized
        for (idx in segments.lastIndex downTo 0) {
            val current = cursor ?: throw IllegalArgumentException("Workspace target path is invalid")
            if (current.fileName?.toString() != segments[idx]) {
                throw IllegalArgumentException("Workspace target path is invalid")
            }
            cursor = current.parent
        }
        val workspaceRoot = cursor ?: throw IllegalArgumentException("Workspace target path is invalid")
        if (workspaceRoot.resolve(segments.joinToString("/")).normalize() != normalized) {
            throw IllegalArgumentException("Workspace target path is invalid")
        }
        return openConfinedRegularFileChannel(workspaceRoot, segments)
    }

    fun resolveWorkspaceRegularFile(
        guestPath: String,
        filesDir: File,
        maxBytes: Long,
    ): ValidatedWorkspaceFile {
        if (maxBytes < 0L) {
            throw IllegalArgumentException("Transfer byte limit must be non-negative")
        }
        val segments = parseWorkspaceGuestSegments(guestPath)
        val workspacePath = File(filesDir, "workspace").toPath().toAbsolutePath().normalize()
        val (realTarget, attrs) = resolveConfinedRegularFilePath(workspacePath, segments, "Workspace")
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

        openConfinedWorkspaceChannel(source).use { channel ->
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

    private data class ShareCacheEntry(
        val name: String,
        val lastModifiedMillis: Long,
    )

    private fun openOrCreateShareRootStream(
        cacheDirPath: Path,
        fs: FileSystem,
    ): SecureDirectoryStream<Path> {
        val shareSubdirRel = fs.getPath(FILE_SHARE_CACHE_SUBDIR)
        var shareSds: SecureDirectoryStream<Path>? = null
        return try {
            openConfinedDirectory(cacheDirPath, "Share cache root is not an accessible directory").use { cacheSds ->
                val existingAttrs = try {
                    cacheSds
                        .getFileAttributeView(shareSubdirRel, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                        ?.readAttributes()
                } catch (_: NoSuchFileException) {
                    null
                }
                if (existingAttrs != null) {
                    if (existingAttrs.isSymbolicLink) {
                        throw IllegalArgumentException("Share cache root must not be a symbolic link")
                    }
                    if (!existingAttrs.isDirectory) {
                        throw IllegalArgumentException("Share cache root is not an accessible directory")
                    }
                } else {
                    if (Files.isSymbolicLink(cacheDirPath)) {
                        throw IllegalArgumentException("Share cache root must not be a symbolic link")
                    }
                    val cacheSdsAttrs = cacheSds
                        .getFileAttributeView(BasicFileAttributeView::class.java)
                        ?.readAttributes()
                        ?: throw IllegalArgumentException("Share cache root is not an accessible directory")
                    val cacheDirReal = cacheDirPath.toRealPath()
                    val cacheRealAttrs = Files.readAttributes(
                        cacheDirReal,
                        BasicFileAttributes::class.java,
                        LinkOption.NOFOLLOW_LINKS,
                    )
                    if (cacheRealAttrs.isSymbolicLink ||
                        !cacheRealAttrs.isDirectory ||
                        !fileKeysMatch(cacheSdsAttrs, cacheRealAttrs)
                    ) {
                        throw IllegalArgumentException("Share cache root is not an accessible directory")
                    }
                    try {
                        Files.createDirectory(cacheDirReal.resolve(FILE_SHARE_CACHE_SUBDIR))
                    } catch (_: FileAlreadyExistsException) {
                        // Concurrent creator won; open and verify below via cacheSds NOFOLLOW_LINKS.
                    }
                }

                val verifiedAttrs = cacheSds
                    .getFileAttributeView(shareSubdirRel, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                    ?.readAttributes()
                    ?: throw IllegalArgumentException("Share cache root is not an accessible directory")
                if (verifiedAttrs.isSymbolicLink) {
                    throw IllegalArgumentException("Share cache root must not be a symbolic link")
                }
                if (!verifiedAttrs.isDirectory) {
                    throw IllegalArgumentException("Share cache root is not an accessible directory")
                }

                shareSds = openChildSecureDirectoryStream(
                    parentSds = cacheSds,
                    childRel = shareSubdirRel,
                    errorMessage = "Share cache root is not an accessible directory",
                )
            }
            shareSds!!
        } catch (t: Throwable) {
            if (t is IllegalArgumentException || t is IOException) {
                shareSds?.let { runCatching { it.close() } }
            }
            if (t is IOException) {
                throw IllegalArgumentException("Share cache root is not an accessible directory")
            }
            throw t
        }
    }

    private fun verifyShareRootRealPath(
        cacheDirPath: Path,
        shareSds: SecureDirectoryStream<Path>,
    ): Path {
        return try {
            if (Files.isSymbolicLink(cacheDirPath)) {
                throw IllegalArgumentException("Share cache root is not an accessible directory")
            }
            val cacheDirReal = cacheDirPath.toRealPath()
            val shareDirCandidate = cacheDirReal.resolve(FILE_SHARE_CACHE_SUBDIR)
            val candidateAttrs = Files.readAttributes(
                shareDirCandidate,
                BasicFileAttributes::class.java,
                LinkOption.NOFOLLOW_LINKS,
            )
            val shareSdsAttrs = shareSds
                .getFileAttributeView(BasicFileAttributeView::class.java)
                ?.readAttributes()
                ?: throw IllegalArgumentException("Share cache root is not an accessible directory")
            if (candidateAttrs.isSymbolicLink ||
                !candidateAttrs.isDirectory ||
                !fileKeysMatch(shareSdsAttrs, candidateAttrs)
            ) {
                throw IllegalArgumentException("Share cache root is not an accessible directory")
            }
            val shareDirReal = shareDirCandidate.toRealPath()
            if (shareDirReal.parent != cacheDirReal) {
                throw IllegalArgumentException("Share cache root is not an accessible directory")
            }
            shareDirReal
        } catch (_: IOException) {
            throw IllegalArgumentException("Share cache root is not an accessible directory")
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

        openConfinedWorkspaceChannel(source).use { channel ->
            val channelSize = channel.size()
            if (channelSize < 0L || channelSize > maxBytes) {
                throw IllegalArgumentException("Workspace file exceeds maximum allowed share size")
            }

            val cacheDirPath = cacheDir.toPath().toAbsolutePath().normalize()
            val fs = cacheDirPath.fileSystem
            val shareSds = openOrCreateShareRootStream(cacheDirPath, fs)
            try {
                pruneShareCacheEntries(shareSds, fs, maxRetainedEntries)

                val shareDirReal = verifyShareRootRealPath(cacheDirPath, shareSds)
                val stageDirName = UUID.randomUUID().toString()
                val stageDirPath = shareDirReal.resolve(stageDirName)
                val stagedPath = stageDirPath.resolve(safeDisplayName)
                if (stagedPath.parent != stageDirPath || !stagedPath.startsWith(stageDirPath)) {
                    throw IllegalArgumentException("Invalid staged share filename")
                }

                try {
                    Files.createDirectory(stageDirPath)
                } catch (_: IOException) {
                    throw IllegalArgumentException("Share staging directory is not accessible")
                }

                var succeeded = false
                try {
                    val stageDirSds = openChildSecureDirectoryStream(
                        parentSds = shareSds,
                        childRel = fs.getPath(stageDirName),
                        errorMessage = "Share staging directory is not accessible",
                    )
                    stageDirSds.use { dirSds ->
                        val outChannel = try {
                            dirSds.newByteChannel(
                                fs.getPath(safeDisplayName),
                                setOf(
                                    StandardOpenOption.CREATE_NEW,
                                    StandardOpenOption.WRITE,
                                    LinkOption.NOFOLLOW_LINKS,
                                ),
                            )
                        } catch (_: IOException) {
                            throw IllegalArgumentException("Share staging directory is not accessible")
                        }
                        outChannel.use { out ->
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
                                byteBuffer.flip()
                                while (byteBuffer.hasRemaining()) {
                                    out.write(byteBuffer)
                                }
                            }
                        }
                    }
                    succeeded = true
                    return stagedPath.toFile()
                } finally {
                    if (!succeeded) {
                        runCatching { deleteEntryThroughSecureStream(shareSds, fs, stageDirName) }
                    }
                }
            } finally {
                runCatching { shareSds.close() }
            }
        }
    }

    fun cleanupStagedShareFile(stagedFile: File, cacheDir: File) {
        val normalizedStaged = stagedFile.toPath().toAbsolutePath().normalize()
        val fileName = normalizedStaged.fileName?.toString() ?: return
        if (fileName.isEmpty() || fileName == "." || fileName == "..") return

        val stageDir = normalizedStaged.parent ?: return
        val stageDirName = stagedFile.parentFile?.name ?: stageDir.fileName?.toString() ?: return
        if (stageDirName != stageDir.fileName?.toString()) return
        if (stageDirName.isEmpty() ||
            stageDirName == "." ||
            stageDirName == ".." ||
            '/' in stageDirName ||
            '\\' in stageDirName ||
            '\u0000' in stageDirName
        ) {
            return
        }

        val shareParent = stageDir.parent ?: return
        if (shareParent.fileName?.toString() != FILE_SHARE_CACHE_SUBDIR) return
        val cacheCandidate = shareParent.parent ?: return

        val cacheDirPath = cacheDir.toPath().toAbsolutePath().normalize()
        val cacheDirReal = runCatching { cacheDirPath.toRealPath() }.getOrNull()
        if (cacheCandidate != cacheDirPath && (cacheDirReal == null || cacheCandidate != cacheDirReal)) {
            return
        }

        val fs = cacheDirPath.fileSystem
        runCatching {
            openConfinedDirectory(cacheDirPath, "Share cache root is not an accessible directory").use { cacheSds ->
                openChildSecureDirectoryStream(
                    parentSds = cacheSds,
                    childRel = fs.getPath(FILE_SHARE_CACHE_SUBDIR),
                    errorMessage = "Share cache root is not an accessible directory",
                ).use { shareSds ->
                    deleteEntryThroughSecureStream(shareSds, fs, stageDirName)
                }
            }
        }
    }

    private fun pruneShareCacheEntries(
        shareSds: SecureDirectoryStream<Path>,
        fs: FileSystem,
        maxRetainedEntries: Int,
    ) {
        val keepPriorCount = (maxRetainedEntries - 1).coerceAtLeast(0)
        val entries = mutableListOf<ShareCacheEntry>()
        val iterator = shareSds.iterator()
        while (true) {
            val childPath = try {
                if (!iterator.hasNext()) break
                iterator.next()
            } catch (die: DirectoryIteratorException) {
                val cause = die.cause
                if (cause is NoSuchFileException) break
                throw cause ?: die
            }
            val entryName = childPath.fileName?.toString() ?: continue
            if (entryName.isEmpty() || entryName == "." || entryName == "..") continue
            val lastModifiedMillis = try {
                shareSds
                    .getFileAttributeView(fs.getPath(entryName), BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                    ?.readAttributes()
                    ?.lastModifiedTime()
                    ?.toMillis()
                    ?: 0L
            } catch (_: NoSuchFileException) {
                continue
            } catch (_: IOException) {
                0L
            }
            entries.add(ShareCacheEntry(name = entryName, lastModifiedMillis = lastModifiedMillis))
        }
        if (entries.size <= keepPriorCount) return

        val sortedOldestFirst = entries.sortedWith(
            compareBy<ShareCacheEntry>(
                { it.lastModifiedMillis },
                { it.name },
            ),
        )
        val deleteCount = (sortedOldestFirst.size - keepPriorCount).coerceAtLeast(0)
        for (idx in 0 until deleteCount) {
            runCatching { deleteEntryThroughSecureStream(shareSds, fs, sortedOldestFirst[idx].name) }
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
