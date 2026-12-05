package dev.koduki.kucode

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path

class RuntimeFilesTest {

    @Test
    fun deleteTreeNoFollow_handlesMissingRootDanglingSymlinkAndDirectorySymlinkSafety() {
        val base = Files.createTempDirectory("kucode-runtime-files")
        val externalDir = Files.createTempDirectory("kucode-external-target")
        try {
            val externalFile = externalDir.resolve("keep.txt")
            writeUtf8(externalFile, "preserve-me")

            // Missing path is a safe no-op
            deleteTreeNoFollow(base.resolve("does-not-exist"))

            // Regular file
            val regular = base.resolve("regular.txt")
            writeUtf8(regular, "hello")
            deleteTreeNoFollow(regular.toFile())
            assertFalse(Files.exists(regular))

            // Dangling symlink root
            val danglingRoot = base.resolve("dangling-root")
            Files.createSymbolicLink(danglingRoot, base.resolve("missing-target"))
            deleteTreeNoFollow(danglingRoot)
            assertFalse(Files.exists(danglingRoot, java.nio.file.LinkOption.NOFOLLOW_LINKS))

            // Directory containing a symlink to externalDir
            val tree = base.resolve("tree")
            Files.createDirectories(tree.resolve("sub"))
            writeUtf8(tree.resolve("sub/inner.txt"), "data")
            Files.createSymbolicLink(tree.resolve("sub/ext-link"), externalDir)

            deleteTreeNoFollow(tree)
            assertFalse(Files.exists(tree))
            assertTrue("External target file must not be deleted", Files.exists(externalFile))
        } finally {
            deleteTreeNoFollow(base)
            deleteTreeNoFollow(externalDir)
        }
    }

    @Test
    fun deleteTreeNoFollowWithHook_toleratesVanishingL2sShadowEntries() {
        val base = Files.createTempDirectory("kucode-l2s-cleanup")
        try {
            val tree = base.resolve("proot-tree")
            Files.createDirectories(tree.resolve("nested"))
            val symlink = tree.resolve("nested/link-entry")
            val shadow = tree.resolve("nested/.l2s.link-entry.0001")
            writeUtf8(shadow, "shadow")
            Files.createSymbolicLink(symlink, tree.resolve("nested/missing"))

            var simulatedShadowDrop = false
            deleteTreeNoFollowWithHook(tree) { target: Path ->
                // Whichever of (symlink, shadow) is visited first unlinks the other,
                // forcing the second entry in DirectoryStream to vanish mid-traversal.
                if (!simulatedShadowDrop && (target == symlink || target == shadow)) {
                    simulatedShadowDrop = true
                    val other = if (target == symlink) shadow else symlink
                    Files.deleteIfExists(other)
                }
            }

            assertTrue(simulatedShadowDrop)
            assertFalse(Files.exists(tree))
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun deleteTreeNoFollowWithHook_propagatesGenuineIoErrors() {
        val base = Files.createTempDirectory("kucode-io-error")
        val lockedDir = base.resolve("locked")
        try {
            Files.createDirectories(lockedDir)
            val child = lockedDir.resolve("immutable.txt")
            writeUtf8(child, "cannot-delete-if-non-root")

            val setReadOnly = lockedDir.toFile().setWritable(false, false)
            if (!setReadOnly) return
            // Skip permission assertion only if running with root/CAP_DAC_OVERRIDE privileges
            val canStillDeleteAsPrivileged = runCatching {
                val probe = lockedDir.resolve("probe.tmp")
                writeUtf8(probe, "x")
                Files.deleteIfExists(probe)
                true
            }.getOrDefault(false)
            if (canStillDeleteAsPrivileged) return

            try {
                deleteTreeNoFollowWithHook(base)
                fail("Expected IOException when deleting file in non-writable directory")
            } catch (_: IOException) {
                // Expected genuine I/O failure propagation
            }
        } finally {
            lockedDir.toFile().setWritable(true, false)
            deleteTreeNoFollow(base)
        }
    }

    private fun writeUtf8(path: Path, text: String) {
        Files.write(path, text.toByteArray(Charsets.UTF_8))
    }
}
