package dev.koduki.kucode

import java.io.File
import java.io.IOException
import java.nio.charset.Charset
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.DirectoryIteratorException
import java.nio.file.DirectoryNotEmptyException
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.BasicFileAttributes

private const val PROOT_L2S_PREFIX = ".l2s."
private const val MAX_L2S_RETRY = 8

internal fun writeBytesAtomically(
    target: File,
    content: ByteArray,
    worldReadable: Boolean = false,
) {
    val parent = target.parentFile
        ?: throw IOException("Target file has no parent directory: $target")
    parent.mkdirs()
    val temporary = Files.createTempFile(parent.toPath(), ".pending-", ".tmp")
    try {
        Files.write(temporary, content)
        if (worldReadable) {
            TarGzExtractor.DefaultPosixFsOps.chmod(temporary.toFile(), 0b110_100_100)
        }
        try {
            Files.move(
                temporary,
                target.toPath(),
                StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING,
            )
        } catch (_: AtomicMoveNotSupportedException) {
            Files.move(
                temporary,
                target.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
            )
        }
    } finally {
        Files.deleteIfExists(temporary)
    }
}

internal fun writeTextAtomically(
    target: File,
    content: String,
    charset: Charset = Charsets.UTF_8,
    worldReadable: Boolean = false,
) {
    writeBytesAtomically(target, content.toByteArray(charset), worldReadable = worldReadable)
}

internal fun ensureDirectoryWithMode(dir: File, mode: Int) {
    val missing = mutableListOf<File>()
    var current: File? = dir
    while (current != null && !current.exists()) {
        missing.add(current)
        current = current.parentFile
    }
    dir.mkdirs()
    for (created in missing.asReversed()) {
        if (created.isDirectory) {
            val createdMode = if (created == dir) mode else 0b111_101_101
            TarGzExtractor.DefaultPosixFsOps.chmod(created, createdMode)
        }
    }
    if (dir.isDirectory) {
        TarGzExtractor.DefaultPosixFsOps.chmod(dir, mode)
    }
}

/**
 * Deletes [root] and any descendants without following symbolic links.
 * Symbolic links (including links to directories) are unlinked directly
 * without traversing into their targets.
 */
internal fun deleteTreeNoFollow(root: Path) {
    deleteTreeNoFollowWithHook(root)
}

internal fun deleteTreeNoFollow(root: File) {
    deleteTreeNoFollow(root.toPath())
}

/**
 * Deletes [root] and any descendants without following symbolic links, invoking [onBeforeDelete]
 * right before each deletion attempt and tolerating [NoSuchFileException] caused by PRoot
 * `--link2symlink` reference-count cleanup of `.l2s.*` shadow files during traversal.
 */
internal fun deleteTreeNoFollowWithHook(
    root: Path,
    onBeforeDelete: (Path) -> Unit = {},
) {
    if (!Files.exists(root, LinkOption.NOFOLLOW_LINKS)) return
    if (Files.isSymbolicLink(root) || !Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)) {
        onBeforeDelete(root)
        Files.deleteIfExists(root)
        return
    }
    Files.walkFileTree(
        root,
        object : SimpleFileVisitor<Path>() {
            override fun visitFile(file: Path, attrs: BasicFileAttributes): FileVisitResult {
                if (isL2sShadowName(file)) {
                    // Defer .l2s.* shadow entries until postVisitDirectory so regular hard links
                    // are unlinked first and PRoot --link2symlink can reap shadows cleanly.
                    return FileVisitResult.CONTINUE
                }
                onBeforeDelete(file)
                Files.deleteIfExists(file)
                return FileVisitResult.CONTINUE
            }

            override fun visitFileFailed(file: Path, exc: IOException): FileVisitResult {
                if (exc is NoSuchFileException) return FileVisitResult.CONTINUE
                throw exc
            }

            override fun postVisitDirectory(dir: Path, exc: IOException?): FileVisitResult {
                if (exc != null && exc !is NoSuchFileException) throw exc
                if (!Files.exists(dir, LinkOption.NOFOLLOW_LINKS)) return FileVisitResult.CONTINUE
                if (Files.isSymbolicLink(dir) || !Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS)) {
                    onBeforeDelete(dir)
                    Files.deleteIfExists(dir)
                    return FileVisitResult.CONTINUE
                }

                val initialEntries = listDirectEntriesOrNullIfMissing(dir) ?: return FileVisitResult.CONTINUE
                for (entry in initialEntries) {
                    if (isDeletableL2sEntry(entry)) {
                        onBeforeDelete(entry)
                        Files.deleteIfExists(entry)
                    }
                }

                try {
                    onBeforeDelete(dir)
                    Files.deleteIfExists(dir)
                } catch (initialError: DirectoryNotEmptyException) {
                    deleteDirectoryWithBoundedL2sRetry(dir, initialError, onBeforeDelete)
                }
                return FileVisitResult.CONTINUE
            }
        },
    )
}

private fun isL2sShadowName(path: Path): Boolean =
    path.fileName?.toString()?.startsWith(PROOT_L2S_PREFIX) == true

private fun isDeletableL2sEntry(entry: Path): Boolean =
    isL2sShadowName(entry) &&
        (Files.isSymbolicLink(entry) || !Files.isDirectory(entry, LinkOption.NOFOLLOW_LINKS))

private fun listDirectEntriesOrNullIfMissing(dir: Path): List<Path>? {
    return try {
        Files.newDirectoryStream(dir).use { stream ->
            val entries = mutableListOf<Path>()
            val iterator = stream.iterator()
            while (true) {
                try {
                    if (!iterator.hasNext()) break
                    entries.add(iterator.next())
                } catch (die: DirectoryIteratorException) {
                    val cause = die.cause
                    if (cause is NoSuchFileException) {
                        if (!Files.exists(dir, LinkOption.NOFOLLOW_LINKS)) {
                            return null
                        }
                        break
                    }
                    throw cause ?: die
                }
            }
            entries
        }
    } catch (_: NoSuchFileException) {
        null
    }
}

private fun deleteDirectoryWithBoundedL2sRetry(
    dir: Path,
    initialError: DirectoryNotEmptyException,
    onBeforeDelete: (Path) -> Unit,
) {
    var lastError = initialError
    var sawZeroEntriesBeforeRepeatedFailure = false
    for (attempt in 1..MAX_L2S_RETRY) {
        if (!Files.exists(dir, LinkOption.NOFOLLOW_LINKS)) return
        if (Files.isSymbolicLink(dir) || !Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS)) {
            onBeforeDelete(dir)
            Files.deleteIfExists(dir)
            return
        }

        val remaining = listDirectEntriesOrNullIfMissing(dir) ?: return
        if (remaining.isEmpty()) {
            if (sawZeroEntriesBeforeRepeatedFailure) {
                throw lastError
            }
            sawZeroEntriesBeforeRepeatedFailure = true
        } else {
            sawZeroEntriesBeforeRepeatedFailure = false
            for (entry in remaining) {
                if (!isL2sShadowName(entry) || Files.isDirectory(entry, LinkOption.NOFOLLOW_LINKS)) {
                    throw lastError
                }
            }
            for (entry in remaining) {
                onBeforeDelete(entry)
                Files.deleteIfExists(entry)
            }
        }

        try {
            onBeforeDelete(dir)
            Files.deleteIfExists(dir)
            return
        } catch (retryError: DirectoryNotEmptyException) {
            lastError = retryError
        }
    }
    throw lastError
}
