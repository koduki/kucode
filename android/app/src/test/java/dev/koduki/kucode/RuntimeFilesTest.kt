package dev.koduki.kucode

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.IOException
import java.nio.file.DirectoryNotEmptyException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.util.concurrent.atomic.AtomicInteger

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

    @Test
    fun deleteTreeNoFollowWithHook_handlesL2sShadowRenameAndMultiStepChains() {
        val base = Files.createTempDirectory("kucode-l2s-rename")
        try {
            val tree = base.resolve("rootfs")
            val binDir = tree.resolve("usr/bin")
            val chainDir = tree.resolve("usr/lib/chain")
            Files.createDirectories(binDir)
            Files.createDirectories(chainDir)

            // Single-step .0002 -> .0001 shadow rename triggered by sibling unlink
            val tool = binDir.resolve("tool")
            val shadow2 = binDir.resolve(".l2s.tool.0002")
            val shadow1 = binDir.resolve(".l2s.tool.0001")
            writeUtf8(tool, "bin")
            writeUtf8(shadow2, "shadow-2")

            // Multi-step .0003 -> .0002 -> .0001 rename chain during postVisitDirectory retries
            val lib = chainDir.resolve("lib.so")
            val chain3 = chainDir.resolve(".l2s.lib.0003")
            val chain2 = chainDir.resolve(".l2s.lib.0002")
            val chain1 = chainDir.resolve(".l2s.lib.0001")
            writeUtf8(lib, "lib")
            writeUtf8(chain3, "chain-3")

            var observedShadow2DuringToolUnlink = false
            deleteTreeNoFollowWithHook(tree) { target: Path ->
                when (target) {
                    tool -> {
                        observedShadow2DuringToolUnlink = Files.exists(shadow2, LinkOption.NOFOLLOW_LINKS)
                        if (observedShadow2DuringToolUnlink) {
                            Files.move(shadow2, shadow1, StandardCopyOption.REPLACE_EXISTING)
                        }
                    }
                    chain3 -> Files.move(chain3, chain2, StandardCopyOption.REPLACE_EXISTING)
                    chain2 -> Files.move(chain2, chain1, StandardCopyOption.REPLACE_EXISTING)
                }
            }

            assertTrue(
                ".l2s.* entry must be deferred until sibling hard links are unlinked",
                observedShadow2DuringToolUnlink,
            )
            assertFalse(Files.exists(tree, LinkOption.NOFOLLOW_LINKS))
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun deleteTreeNoFollowWithHook_cleansLeadingL2sAndProtectsExternalSymlinkTargets() {
        val base = Files.createTempDirectory("kucode-l2s-leading")
        try {
            val externalDir = base.resolve("external")
            Files.createDirectories(externalDir)
            val keepFile = externalDir.resolve("keep.txt")
            writeUtf8(keepFile, "must-survive")

            val tree = base.resolve("proot")
            val sub = tree.resolve("sub")
            Files.createDirectories(sub)
            val leadingL2s = sub.resolve(".l2s.a-shadow.0001")
            val hardlink = sub.resolve("z-hardlink")
            val dirLink = sub.resolve("dir-link")
            val l2sDirLink = sub.resolve(".l2s.dir-link.0001")
            val danglingLink = sub.resolve("dangling")
            writeUtf8(leadingL2s, "shadow")
            writeUtf8(hardlink, "data")
            Files.createSymbolicLink(dirLink, externalDir)
            Files.createSymbolicLink(l2sDirLink, externalDir)
            Files.createSymbolicLink(danglingLink, base.resolve("nonexistent"))

            var sawLeadingL2sAliveAtHardlinkUnlink = false
            deleteTreeNoFollowWithHook(tree) { target: Path ->
                if (target == hardlink) {
                    sawLeadingL2sAliveAtHardlinkUnlink = Files.exists(leadingL2s, LinkOption.NOFOLLOW_LINKS)
                }
            }

            assertTrue(sawLeadingL2sAliveAtHardlinkUnlink)
            assertFalse(Files.exists(tree, LinkOption.NOFOLLOW_LINKS))
            assertTrue(Files.isDirectory(externalDir, LinkOption.NOFOLLOW_LINKS))
            assertTrue(Files.exists(keepFile))
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun deleteTreeNoFollowWithHook_propagatesBoundedDirectoryNotEmptyForNonL2sAndExhaustedL2s() {
        val base = Files.createTempDirectory("kucode-l2s-bounded")
        try {
            // 1. Non-.l2s.* file fails immediately without retrying
            val nonL2sRoot = base.resolve("non-l2s")
            val nonL2sSub = nonL2sRoot.resolve("sub")
            Files.createDirectories(nonL2sSub)
            writeUtf8(nonL2sSub.resolve("seed.txt"), "seed")
            val nonL2sHookCalls = AtomicInteger(0)

            try {
                deleteTreeNoFollowWithHook(nonL2sRoot) { target: Path ->
                    if (target == nonL2sSub) {
                        nonL2sHookCalls.incrementAndGet()
                        writeUtf8(nonL2sSub.resolve("persistent.txt"), "non-l2s")
                    }
                }
                fail("Expected DirectoryNotEmptyException when non-.l2s.* entry persists")
            } catch (_: DirectoryNotEmptyException) {
                // expected
            }
            assertEquals(1, nonL2sHookCalls.get())

            // 2. Real directory even with .l2s.* prefix is not unlinked as a shadow file
            val realDirRoot = base.resolve("real-l2s-dir")
            val realDirSub = realDirRoot.resolve("sub")
            Files.createDirectories(realDirSub)
            writeUtf8(realDirSub.resolve("seed.txt"), "seed")
            val realDirHookCalls = AtomicInteger(0)

            try {
                deleteTreeNoFollowWithHook(realDirRoot) { target: Path ->
                    if (target == realDirSub) {
                        realDirHookCalls.incrementAndGet()
                        Files.createDirectory(realDirSub.resolve(".l2s.real-subdir"))
                    }
                }
                fail("Expected DirectoryNotEmptyException when real .l2s.* directory appears")
            } catch (_: DirectoryNotEmptyException) {
                // expected
            }
            assertEquals(1, realDirHookCalls.get())

            // 3. Endless .l2s.* recreation stops at bounded MAX_L2S_RETRY limit
            val endlessRoot = base.resolve("endless-l2s")
            val endlessSub = endlessRoot.resolve("sub")
            Files.createDirectories(endlessSub)
            writeUtf8(endlessSub.resolve("seed.txt"), "seed")
            val endlessHookCalls = AtomicInteger(0)

            try {
                deleteTreeNoFollowWithHook(endlessRoot) { target: Path ->
                    if (target == endlessSub) {
                        val n = endlessHookCalls.incrementAndGet()
                        writeUtf8(endlessSub.resolve(".l2s.endless.$n"), "stubborn")
                    }
                }
                fail("Expected DirectoryNotEmptyException when .l2s.* retry budget exhausts")
            } catch (_: DirectoryNotEmptyException) {
                // expected
            }
            assertEquals(9, endlessHookCalls.get())
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    private fun writeUtf8(path: Path, text: String) {
        Files.write(path, text.toByteArray(Charsets.UTF_8))
    }
}
