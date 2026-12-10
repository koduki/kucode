package dev.koduki.kucode

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.io.RandomAccessFile
import java.nio.file.Files
import java.util.UUID

class WorkspaceFileTransferPolicyTest {

    private class RecordingPendingHandle(
        private val initialDisplayName: String,
        private val mimeType: String,
        private val relativePath: String,
        private val disambiguatedName: String = initialDisplayName,
        private val throwOnOpen: IOException? = null,
        private val failAfterBytes: Int = -1,
        private val throwOnComplete: IOException? = null,
    ) : WorkspaceFileTransferPolicy.PendingDownloadHandle {
        val written = ByteArrayOutputStream()
        var closedBeforeComplete = false
        var streamClosed = false
        var markCompletedCalls = 0
        var deletePendingCalls = 0

        override fun openOutputStream(): OutputStream {
            throwOnOpen?.let { throw it }
            return object : OutputStream() {
                private var count = 0

                override fun write(b: Int) {
                    write(byteArrayOf(b.toByte()), 0, 1)
                }

                override fun write(b: ByteArray, off: Int, len: Int) {
                    if (failAfterBytes >= 0 && count + len > failAfterBytes) {
                        throw IOException("Simulated write failure for /data/private/token=secret123")
                    }
                    written.write(b, off, len)
                    count += len
                }

                override fun close() {
                    streamClosed = true
                    super.close()
                }
            }
        }

        override fun markCompleted(): WorkspaceFileTransferPolicy.CompletedExport {
            closedBeforeComplete = streamClosed
            markCompletedCalls++
            throwOnComplete?.let { throw it }
            return WorkspaceFileTransferPolicy.CompletedExport(
                displayName = disambiguatedName,
                relativePath = relativePath,
                mimeType = mimeType,
                bytes = written.size().toLong(),
                contentUri = "content://media/external/downloads/101",
            )
        }

        override fun deletePending() {
            deletePendingCalls++
        }
    }

    private class RecordingSink(
        private val factory: (String, String, String) -> RecordingPendingHandle = { n, m, r ->
            RecordingPendingHandle(n, m, r)
        },
    ) : WorkspaceFileTransferPolicy.PendingDownloadSink {
        val handles = mutableListOf<RecordingPendingHandle>()

        override fun insertPending(
            displayName: String,
            mimeType: String,
            relativePath: String,
        ): WorkspaceFileTransferPolicy.PendingDownloadHandle =
            factory(displayName, mimeType, relativePath).also { handles.add(it) }
    }

    @Test
    fun resolveWorkspaceRegularFile_acceptsValidAndBlocksTraversalSymlinksAndDirectories() {
        val root = Files.createTempDirectory("wftp-resolve").toFile()
        try {
            val filesDir = File(root, "files").apply { mkdirs() }
            val workspace = File(filesDir, "workspace").apply { mkdirs() }
            val outside = File(root, "outside").apply { mkdirs() }
            File(outside, "canary-secret.txt").writeText("outside")

            val nestedDir = File(workspace, "a/b").apply { mkdirs() }
            val validFile = File(nestedDir, "canary-ok.txt").apply { writeText("hello-world") }
            val emptyFile = File(workspace, "empty.bin").apply { writeBytes(ByteArray(0)) }

            Files.createSymbolicLink(File(workspace, "escape-dir").toPath(), outside.toPath())
            Files.createSymbolicLink(File(workspace, "inner-dir").toPath(), nestedDir.toPath())
            Files.createSymbolicLink(File(workspace, "leaf-link.txt").toPath(), validFile.toPath())
            Files.createSymbolicLink(File(workspace, "dangling.txt").toPath(), File(workspace, "missing.txt").toPath())

            val resolved = WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                "/workspace/a/b/canary-ok.txt",
                filesDir,
                WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
            )
            assertEquals("canary-ok.txt", resolved.sourceFileName)
            assertEquals(11L, resolved.sizeBytes)
            assertEquals(validFile.toPath().toRealPath(), resolved.hostPath)

            val resolvedEmpty = WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                "/workspace/empty.bin",
                filesDir,
                0L,
            )
            assertEquals(0L, resolvedEmpty.sizeBytes)

            val invalidPaths = listOf(
                "",
                "   ",
                "/workspace",
                "/workspace/",
                "/root/secret.txt",
                "a/b/canary-ok.txt",
                "/workspace/a/b/",
                "/workspace//a/b/canary-ok.txt",
                "/workspace/./a/b/canary-ok.txt",
                "/workspace/../outside/canary-secret.txt",
                "/workspace/a\\b/canary-ok.txt",
                "/workspace/bad\u0000name.txt",
                "/workspace/" + "x".repeat(4096),
                "/workspace/escape-dir/canary-secret.txt",
                "/workspace/inner-dir/canary-ok.txt",
                "/workspace/leaf-link.txt",
                "/workspace/dangling.txt",
                "/workspace/a/b",
                "/workspace/does-not-exist.txt",
            )
            for (bad in invalidPaths) {
                try {
                    WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                        bad,
                        filesDir,
                        WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
                    )
                    fail("Should have rejected path: $bad")
                } catch (e: IllegalArgumentException) {
                    val msg = e.message.orEmpty()
                    assertFalse("Message echoed canary for $bad: $msg", msg.contains("canary"))
                    assertFalse("Message echoed host dir for $bad: $msg", msg.contains(root.absolutePath))
                }
            }

            // Symlinked workspace root itself must fail
            val symRoot = File(root, "sym-files").apply { mkdirs() }
            Files.createSymbolicLink(File(symRoot, "workspace").toPath(), workspace.toPath())
            try {
                WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile("/workspace/empty.bin", symRoot, 1024L)
                fail("Symlinked workspace root must be rejected")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        } finally {
            deleteTreeNoFollow(root)
        }
    }

    @Test
    fun resolveWorkspaceRegularFile_enforcesExactSizeLimits() {
        val root = Files.createTempDirectory("wftp-size").toFile()
        try {
            val filesDir = File(root, "files").apply { mkdirs() }
            val workspace = File(filesDir, "workspace").apply { mkdirs() }
            val exactShare = File(workspace, "exact-share.bin")
            RandomAccessFile(exactShare, "rw").use { it.setLength(WorkspaceFileTransferPolicy.MAX_SHARE_BYTES) }
            val overShare = File(workspace, "over-share.bin")
            RandomAccessFile(overShare, "rw").use { it.setLength(WorkspaceFileTransferPolicy.MAX_SHARE_BYTES + 1L) }

            assertEquals(
                WorkspaceFileTransferPolicy.MAX_SHARE_BYTES,
                WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                    "/workspace/exact-share.bin",
                    filesDir,
                    WorkspaceFileTransferPolicy.MAX_SHARE_BYTES,
                ).sizeBytes,
            )

            try {
                WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                    "/workspace/over-share.bin",
                    filesDir,
                    WorkspaceFileTransferPolicy.MAX_SHARE_BYTES,
                )
                fail("Expected IllegalArgumentException for file > MAX_SHARE_BYTES")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        } finally {
            deleteTreeNoFollow(root)
        }
    }

    @Test
    fun sanitizeExportDisplayName_and_validateOrDeriveMimeType_coverValidationAndDefaults() {
        assertEquals("my-file (1).log", WorkspaceFileTransferPolicy.sanitizeExportDisplayName("my-file (1).log", "src.txt"))
        assertEquals("a".repeat(200), WorkspaceFileTransferPolicy.sanitizeExportDisplayName("a".repeat(200), "src.txt"))

        for (badExplicit in listOf(
            "",
            "  ",
            ".",
            "..",
            ".env",
            "dir/file.txt",
            "dir\\file.txt",
            "a\u0000b.txt",
            "a\nb.txt",
            "a\u007fb.txt",
            "canary:file",
            "canary*file",
            "canary?file",
            "canary\"file",
            "canary<file",
            "canary>file",
            "canary|file",
            "x".repeat(201),
        )) {
            try {
                WorkspaceFileTransferPolicy.sanitizeExportDisplayName(badExplicit, "fallback.txt")
                fail("Expected rejection for explicit name: $badExplicit")
            } catch (e: IllegalArgumentException) {
                assertFalse(e.message.orEmpty().contains("canary"))
            }
        }

        assertEquals("export.bin", WorkspaceFileTransferPolicy.sanitizeExportDisplayName(null, "..."))
        assertEquals("export.bin", WorkspaceFileTransferPolicy.sanitizeExportDisplayName(null, "   "))
        assertEquals("hidden.txt", WorkspaceFileTransferPolicy.sanitizeExportDisplayName(null, ".hidden.txt"))
        val sanitizedChars = WorkspaceFileTransferPolicy.sanitizeExportDisplayName(null, ":bad*?.log")
        assertEquals("_bad__.log", sanitizedChars)
        val clamped = WorkspaceFileTransferPolicy.sanitizeExportDisplayName(null, "z".repeat(220) + ".tar.gz")
        assertEquals(200, clamped.length)
        assertTrue(clamped.endsWith(".gz"))

        assertEquals("application/json", WorkspaceFileTransferPolicy.validateOrDeriveMimeType("Application/JSON", "a.txt"))
        for (badMime in listOf(
            "",
            " ",
            "text",
            "*/*",
            "text/*",
            "text/plain; charset=utf-8",
            "text/plain\r\nBad: 1",
            "text/plain ",
            "a".repeat(120) + "/sub12345",
        )) {
            try {
                WorkspaceFileTransferPolicy.validateOrDeriveMimeType(badMime, "a.txt")
                fail("Expected rejection for invalid explicit MIME: $badMime")
            } catch (_: IllegalArgumentException) {
                // expected
            }
        }

        assertEquals("text/markdown", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "README.MD"))
        assertEquals("application/gzip", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "root.tgz"))
        assertEquals("application/vnd.android.package-archive", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "app.apk"))
        assertEquals("image/svg+xml", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "icon.svg"))
        assertEquals(
            "application/x-custom",
            WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "f.custom") { if (it == "custom") "Application/X-Custom" else null },
        )
        assertEquals(
            "application/octet-stream",
            WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "f.custom") { "text/*" },
        )
        assertEquals(
            "application/octet-stream",
            WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "noext"),
        )
    }

    @Test
    fun executePendingExport_streamsMultiChunkClosesBeforeCompleteAndRollsBackOnError() {
        val root = Files.createTempDirectory("wftp-export").toFile()
        try {
            val filesDir = File(root, "files").apply { mkdirs() }
            val workspace = File(filesDir, "workspace").apply { mkdirs() }
            val payload = ByteArray(150_000) { idx -> (idx % 251).toByte() }
            File(workspace, "multi.bin").writeBytes(payload)

            val resolved = WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                "/workspace/multi.bin",
                filesDir,
                WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
            )

            // 1. Happy path with disambiguated name
            val okSink = RecordingSink { name, mime, rel ->
                RecordingPendingHandle(name, mime, rel, disambiguatedName = "multi (1).bin")
            }
            val result = WorkspaceFileTransferPolicy.executePendingExport(
                source = resolved,
                displayName = "multi.bin",
                mimeType = "application/octet-stream",
                maxBytes = WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
                sink = okSink,
            )
            val okHandle = okSink.handles.single()
            assertTrue(okHandle.closedBeforeComplete)
            assertEquals(1, okHandle.markCompletedCalls)
            assertEquals(0, okHandle.deletePendingCalls)
            assertArrayEquals(payload, okHandle.written.toByteArray())
            assertEquals("multi (1).bin", result.displayName)
            assertEquals("Download/KuCode", result.relativePath)

            // 2. Rollback on openOutputStream failure
            val openFailSink = RecordingSink { n, m, r ->
                RecordingPendingHandle(n, m, r, throwOnOpen = IOException("open failed"))
            }
            try {
                WorkspaceFileTransferPolicy.executePendingExport(
                    source = resolved,
                    displayName = "multi.bin",
                    mimeType = "application/octet-stream",
                    maxBytes = WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
                    sink = openFailSink,
                )
                fail("Expected IOException")
            } catch (_: IOException) {
                assertEquals(1, openFailSink.handles.single().deletePendingCalls)
            }

            // 3. Rollback on write failure
            val writeFailSink = RecordingSink { n, m, r ->
                RecordingPendingHandle(n, m, r, failAfterBytes = 70_000)
            }
            try {
                WorkspaceFileTransferPolicy.executePendingExport(
                    source = resolved,
                    displayName = "multi.bin",
                    mimeType = "application/octet-stream",
                    maxBytes = WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
                    sink = writeFailSink,
                )
                fail("Expected IOException")
            } catch (_: IOException) {
                assertEquals(1, writeFailSink.handles.single().deletePendingCalls)
                assertTrue(writeFailSink.handles.single().streamClosed)
            }

            // 4. Rollback on markCompleted failure
            val completeFailSink = RecordingSink { n, m, r ->
                RecordingPendingHandle(n, m, r, throwOnComplete = IOException("commit failed"))
            }
            try {
                WorkspaceFileTransferPolicy.executePendingExport(
                    source = resolved,
                    displayName = "multi.bin",
                    mimeType = "application/octet-stream",
                    maxBytes = WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
                    sink = completeFailSink,
                )
                fail("Expected IOException")
            } catch (_: IOException) {
                assertEquals(1, completeFailSink.handles.single().deletePendingCalls)
            }

            // 5. Rollback on maxBytes overflow
            val overflowSink = RecordingSink()
            try {
                WorkspaceFileTransferPolicy.executePendingExport(
                    source = resolved,
                    displayName = "multi.bin",
                    mimeType = "application/octet-stream",
                    maxBytes = 1024L,
                    sink = overflowSink,
                )
                fail("Expected IllegalArgumentException")
            } catch (_: IllegalArgumentException) {
                assertEquals(1, overflowSink.handles.single().deletePendingCalls)
                assertEquals(0, overflowSink.handles.single().markCompletedCalls)
            }
        } finally {
            deleteTreeNoFollow(root)
        }
    }

    @Test
    fun stageFileForShare_and_cleanupStagedShareFile_pruneSafelyAndConfineCleanup() {
        val root = Files.createTempDirectory("wftp-share").toFile()
        try {
            val filesDir = File(root, "files").apply { mkdirs() }
            val cacheDir = File(root, "cache").apply { mkdirs() }
            val workspace = File(filesDir, "workspace").apply { mkdirs() }
            val outsideKeep = File(root, "outside-keep").apply { mkdirs() }
            val outsideFile = File(outsideKeep, "preserve.txt").apply { writeText("intact") }

            File(workspace, "share-me.txt").writeText("share-payload")
            val resolved = WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                "/workspace/share-me.txt",
                filesDir,
                WorkspaceFileTransferPolicy.MAX_SHARE_BYTES,
            )

            val shareRoot = File(cacheDir, WorkspaceFileTransferPolicy.FILE_SHARE_CACHE_SUBDIR).apply { mkdirs() }
            val d1 = File(shareRoot, UUID.randomUUID().toString()).apply {
                mkdirs()
                File(this, "a.txt").writeText("1")
                Files.createSymbolicLink(File(this, "trap").toPath(), outsideKeep.toPath())
                setLastModified(1_000L)
            }
            val d2 = File(shareRoot, UUID.randomUUID().toString()).apply {
                mkdirs()
                File(this, "b.txt").writeText("2")
                setLastModified(2_000L)
            }
            val d3 = File(shareRoot, UUID.randomUUID().toString()).apply {
                mkdirs()
                File(this, "c.txt").writeText("3")
                setLastModified(3_000L)
            }

            val staged = WorkspaceFileTransferPolicy.stageFileForShare(
                source = resolved,
                cacheDir = cacheDir,
                safeDisplayName = "share-me.txt",
                maxBytes = WorkspaceFileTransferPolicy.MAX_SHARE_BYTES,
                maxRetainedEntries = 3,
            )
            assertTrue(staged.isFile)
            assertEquals("share-payload", staged.readText())
            assertNotNull(runCatching { UUID.fromString(staged.parentFile?.name) }.getOrNull())
            assertFalse("Oldest entry d1 must be pruned", d1.exists())
            assertTrue("Newer entries d2 and d3 must remain", d2.exists() && d3.exists())
            assertEquals("intact", outsideFile.readText())

            // cleanupStagedShareFile must refuse paths outside file-share/<uuid>/
            WorkspaceFileTransferPolicy.cleanupStagedShareFile(outsideFile, cacheDir)
            assertTrue("Outside file must never be deleted", outsideFile.isFile)
            WorkspaceFileTransferPolicy.cleanupStagedShareFile(File(shareRoot, "direct.txt"), cacheDir)
            assertTrue("file-share root must remain", shareRoot.isDirectory)

            // Valid cleanup removes only <uuid>/ parent directory
            WorkspaceFileTransferPolicy.cleanupStagedShareFile(staged, cacheDir)
            assertFalse(staged.parentFile!!.exists())
            assertTrue(d2.exists() && d3.exists())

            // Oversized share cleanup leaves no orphan staged dir
            val beforeCount = shareRoot.listFiles()?.size ?: 0
            try {
                WorkspaceFileTransferPolicy.stageFileForShare(
                    source = resolved,
                    cacheDir = cacheDir,
                    safeDisplayName = "share-me.txt",
                    maxBytes = 4L,
                )
                fail("Expected IllegalArgumentException on share overflow")
            } catch (_: IllegalArgumentException) {
                assertEquals(beforeCount, shareRoot.listFiles()?.size ?: 0)
            }

            // Symlinked file-share root must be rejected
            deleteTreeNoFollow(shareRoot)
            Files.createSymbolicLink(shareRoot.toPath(), outsideKeep.toPath())
            try {
                WorkspaceFileTransferPolicy.stageFileForShare(resolved, cacheDir, "share-me.txt")
                fail("Expected rejection when file-share is a symlink")
            } catch (_: IllegalArgumentException) {
                assertEquals("intact", outsideFile.readText())
            }
        } finally {
            deleteTreeNoFollow(root)
        }
    }

    @Test
    fun executePendingExport_and_stageFileForShare_blockPostValidationAncestorSymlinkSwap() {
        val root = Files.createTempDirectory("wftp-toctou").toFile()
        try {
            val filesDir = File(root, "files").apply { mkdirs() }
            val cacheDir = File(root, "cache").apply { mkdirs() }
            val workspace = File(filesDir, "workspace").apply { mkdirs() }
            val outside = File(root, "outside").apply { mkdirs() }

            val dir = File(workspace, "dir").apply { mkdirs() }
            val insidePayload = File(dir, "payload.txt").apply { writeText("inside-workspace") }
            val outsidePayload = File(outside, "payload.txt").apply { writeText("OUTSIDE-SECRET") }

            val validated = WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                "/workspace/dir/payload.txt",
                filesDir,
                WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
            )

            // 1. Post-validation ancestor directory swap: dir -> symlink(/outside)
            val dirOrig = File(workspace, "dir-orig")
            assertTrue(dir.renameTo(dirOrig))
            Files.createSymbolicLink(dir.toPath(), outside.toPath())

            val ancestorExportSink = RecordingSink()
            try {
                WorkspaceFileTransferPolicy.executePendingExport(
                    source = validated,
                    displayName = "payload.txt",
                    mimeType = "text/plain",
                    maxBytes = WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
                    sink = ancestorExportSink,
                )
                fail("Expected IllegalArgumentException after ancestor symlink swap on export")
            } catch (e: IllegalArgumentException) {
                val msg = e.message.orEmpty()
                assertFalse("Export error leaked filename: $msg", msg.contains("payload.txt"))
                assertFalse("Export error leaked outside path: $msg", msg.contains(outside.absolutePath))
            }
            for (handle in ancestorExportSink.handles) {
                assertFalse(
                    "Export wrote OUTSIDE-SECRET",
                    handle.written.toString(Charsets.UTF_8).contains("OUTSIDE-SECRET"),
                )
                assertEquals(1, handle.deletePendingCalls)
                assertEquals(0, handle.markCompletedCalls)
            }

            try {
                WorkspaceFileTransferPolicy.stageFileForShare(
                    source = validated,
                    cacheDir = cacheDir,
                    safeDisplayName = "payload.txt",
                )
                fail("Expected IllegalArgumentException after ancestor symlink swap on share")
            } catch (e: IllegalArgumentException) {
                val msg = e.message.orEmpty()
                assertFalse("Share error leaked filename: $msg", msg.contains("payload.txt"))
                assertFalse("Share error leaked outside path: $msg", msg.contains(outside.absolutePath))
            }
            val shareRoot = File(cacheDir, WorkspaceFileTransferPolicy.FILE_SHARE_CACHE_SUBDIR)
            assertTrue(
                "file-share must contain zero staged dirs on rejected share",
                shareRoot.listFiles()?.isEmpty() ?: true,
            )

            // 2. Restore /workspace/dir and swap leaf payload.txt -> symlink(/outside/payload.txt)
            Files.delete(dir.toPath())
            assertTrue(dirOrig.renameTo(dir))
            Files.delete(insidePayload.toPath())
            Files.createSymbolicLink(insidePayload.toPath(), outsidePayload.toPath())

            val leafExportSink = RecordingSink()
            try {
                WorkspaceFileTransferPolicy.executePendingExport(
                    source = validated,
                    displayName = "payload.txt",
                    mimeType = "text/plain",
                    maxBytes = WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
                    sink = leafExportSink,
                )
                fail("Expected IllegalArgumentException after leaf symlink swap on export")
            } catch (e: IllegalArgumentException) {
                val msg = e.message.orEmpty()
                assertFalse("Leaf export error leaked filename: $msg", msg.contains("payload.txt"))
                assertFalse("Leaf export error leaked outside path: $msg", msg.contains(outside.absolutePath))
            }
            for (handle in leafExportSink.handles) {
                assertFalse(
                    "Leaf export wrote OUTSIDE-SECRET",
                    handle.written.toString(Charsets.UTF_8).contains("OUTSIDE-SECRET"),
                )
                assertEquals(1, handle.deletePendingCalls)
                assertEquals(0, handle.markCompletedCalls)
            }

            try {
                WorkspaceFileTransferPolicy.stageFileForShare(
                    source = validated,
                    cacheDir = cacheDir,
                    safeDisplayName = "payload.txt",
                )
                fail("Expected IllegalArgumentException after leaf symlink swap on share")
            } catch (e: IllegalArgumentException) {
                val msg = e.message.orEmpty()
                assertFalse("Leaf share error leaked filename: $msg", msg.contains("payload.txt"))
                assertFalse("Leaf share error leaked outside path: $msg", msg.contains(outside.absolutePath))
            }
            assertTrue(
                "file-share must contain zero staged dirs on rejected leaf share",
                shareRoot.listFiles()?.isEmpty() ?: true,
            )
        } finally {
            deleteTreeNoFollow(root)
        }
    }

    @Test
    fun stageFileForShare_and_cleanupStagedShareFile_rejectSymlinkedShareRootAndCacheDirWithoutTouchingOutsideTarget() {
        val root = Files.createTempDirectory("wftp-share-symlink").toFile()
        try {
            val filesDir = File(root, "files").apply { mkdirs() }
            val workspace = File(filesDir, "workspace").apply { mkdirs() }
            val cacheDir = File(root, "cache").apply { mkdirs() }
            val outsideDir = File(root, "outside").apply { mkdirs() }
            val outsideSubUuid = UUID.randomUUID().toString()
            val outsideSubDir = File(outsideDir, outsideSubUuid).apply { mkdirs() }
            val outsideTargetFile = File(outsideSubDir, "secret.txt").apply { writeText("outside-intact") }

            File(workspace, "share-me.txt").writeText("share-payload")
            val resolved = WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                "/workspace/share-me.txt",
                filesDir,
                WorkspaceFileTransferPolicy.MAX_SHARE_BYTES,
            )

            // 1. cacheDir/file-share -> symlink(outsideDir)
            val shareRoot = File(cacheDir, WorkspaceFileTransferPolicy.FILE_SHARE_CACHE_SUBDIR)
            Files.createSymbolicLink(shareRoot.toPath(), outsideDir.toPath())

            WorkspaceFileTransferPolicy.cleanupStagedShareFile(
                File(shareRoot, "$outsideSubUuid/secret.txt"),
                cacheDir,
            )
            WorkspaceFileTransferPolicy.cleanupStagedShareFile(outsideTargetFile, cacheDir)
            assertTrue("Outside subdir must remain intact", outsideSubDir.isDirectory)
            assertEquals("outside-intact", outsideTargetFile.readText())

            try {
                WorkspaceFileTransferPolicy.stageFileForShare(resolved, cacheDir, "share-me.txt")
                fail("Expected IllegalArgumentException when file-share is a symlink")
            } catch (e: IllegalArgumentException) {
                val msg = e.message.orEmpty()
                assertFalse("Error leaked outside path: $msg", msg.contains(outsideDir.absolutePath))
            }
            assertEquals("outside-intact", outsideTargetFile.readText())
            assertEquals(1, outsideDir.listFiles()?.size)

            // 2. cacheDir/file-share -> dangling symlink(outsideDir/missing)
            Files.delete(shareRoot.toPath())
            val danglingTarget = File(outsideDir, "missing-share-root")
            Files.createSymbolicLink(shareRoot.toPath(), danglingTarget.toPath())

            WorkspaceFileTransferPolicy.cleanupStagedShareFile(
                File(shareRoot, "$outsideSubUuid/share-me.txt"),
                cacheDir,
            )
            assertFalse("Dangling symlink target must not be created on cleanup", danglingTarget.exists())

            try {
                WorkspaceFileTransferPolicy.stageFileForShare(resolved, cacheDir, "share-me.txt")
                fail("Expected IllegalArgumentException when file-share is a dangling symlink")
            } catch (e: IllegalArgumentException) {
                val msg = e.message.orEmpty()
                assertFalse("Error leaked outside path: $msg", msg.contains(outsideDir.absolutePath))
            }
            assertFalse("Dangling symlink target must not be created on stage", danglingTarget.exists())

            // 3. cacheDir itself -> symlink(outsideCacheRoot)
            val outsideCacheRoot = File(root, "outside-cache").apply { mkdirs() }
            val outsideFileShareSub = File(outsideCacheRoot, "${WorkspaceFileTransferPolicy.FILE_SHARE_CACHE_SUBDIR}/$outsideSubUuid").apply {
                mkdirs()
            }
            val outsideCachedSecret = File(outsideFileShareSub, "secret.txt").apply { writeText("outside-cache-intact") }
            val symCacheDir = File(root, "sym-cache")
            Files.createSymbolicLink(symCacheDir.toPath(), outsideCacheRoot.toPath())

            WorkspaceFileTransferPolicy.cleanupStagedShareFile(
                File(symCacheDir, "${WorkspaceFileTransferPolicy.FILE_SHARE_CACHE_SUBDIR}/$outsideSubUuid/secret.txt"),
                symCacheDir,
            )
            assertTrue("Outside cached dir must remain intact when cacheDir is symlink", outsideFileShareSub.isDirectory)
            assertEquals("outside-cache-intact", outsideCachedSecret.readText())

            try {
                WorkspaceFileTransferPolicy.stageFileForShare(resolved, symCacheDir, "share-me.txt")
                fail("Expected IllegalArgumentException when cacheDir itself is a symlink")
            } catch (e: IllegalArgumentException) {
                val msg = e.message.orEmpty()
                assertFalse("Error leaked outside path: $msg", msg.contains(outsideCacheRoot.absolutePath))
            }
            assertEquals("outside-cache-intact", outsideCachedSecret.readText())
        } finally {
            deleteTreeNoFollow(root)
        }
    }
}

