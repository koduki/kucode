package dev.koduki.kucode.oracle

import dev.koduki.kucode.deleteTreeNoFollow
import dev.koduki.kucode.deleteTreeNoFollowWithHook
import dev.koduki.kucode.sendPosixSignal
import dev.koduki.kucode.sendPosixSignalWithCandidates
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.nio.file.DirectoryNotEmptyException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.util.concurrent.atomic.AtomicInteger

/**
 * Clean-room spec-derived unit oracle tests for `aura-selfhost-diagnostics-20261206`.
 *
 * Covers:
 * - [AC-1] PRoot `--link2symlink` `.l2s.*` safe tree deletion (deferral, multi-step rename retry,
 *   NOFOLLOW_LINKS preservation, and bounded DirectoryNotEmptyException propagation).
 * - [AC-2] Pure-JVM POSIX signaling validation (`pid <= 1`, signal allowlist, interrupt preservation).
 */
class AuraSelfhostDiagnosticsOracleTest {

    // -----------------------------------------------------------------------
    // [AC-1] PRoot --link2symlink Safe Tree Deletion (RuntimeFiles)
    // -----------------------------------------------------------------------

    @Test
    fun ac1_deleteTreeNoFollowWithHook_defersL2sAndHandlesSingleAndMultiStepShadowRenames() {
        // [AC-1] Deferring .l2s.* entries and retrying DirectoryNotEmptyException resolves .0003 -> .0002 -> .0001 chains cleanly
        val base = Files.createTempDirectory("kucode-aura-ac1-l2s-rename").toFile()
        try {
            // Case 1: Unlinking sibling hardlink renames .l2s.perl0001.0002 -> .l2s.perl0001.0001
            val root = File(base, "rootfs").apply { mkdirs() }
            val binDir = File(root, "usr/bin").apply { mkdirs() }
            val perl = File(binDir, "perl").toPath()
            val shadow2 = File(binDir, ".l2s.perl0001.0002").toPath()
            val shadow1 = File(binDir, ".l2s.perl0001.0001").toPath()
            Files.write(perl, "perl-binary".toByteArray(Charsets.UTF_8))
            Files.write(shadow2, "shadow-count-2".toByteArray(Charsets.UTF_8))

            var perlHookObservedShadow2Present = false

            // Case 2: Multi-step .0003 -> .0002 -> .0001 chain during postVisitDirectory retries
            val chainDir = File(root, "usr/lib/perl-chain").toPath()
            Files.createDirectories(chainDir)
            val chainSibling = chainDir.resolve("mod.so")
            val chain0003 = chainDir.resolve(".l2s.mod0001.0003")
            val chain0002 = chainDir.resolve(".l2s.mod0001.0002")
            val chain0001 = chainDir.resolve(".l2s.mod0001.0001")
            Files.write(chainSibling, "mod-data".toByteArray(Charsets.UTF_8))
            Files.write(chain0003, "shadow-count-3".toByteArray(Charsets.UTF_8))

            deleteTreeNoFollowWithHook(root.toPath()) { path ->
                when (path) {
                    perl -> {
                        // .l2s.* MUST have been deferred during visitFile so shadow2 is still present
                        perlHookObservedShadow2Present = Files.exists(shadow2, LinkOption.NOFOLLOW_LINKS)
                        if (perlHookObservedShadow2Present) {
                            Files.move(shadow2, shadow1, StandardCopyOption.REPLACE_EXISTING)
                        }
                    }
                    chain0003 -> {
                        Files.move(chain0003, chain0002, StandardCopyOption.REPLACE_EXISTING)
                    }
                    chain0002 -> {
                        Files.move(chain0002, chain0001, StandardCopyOption.REPLACE_EXISTING)
                    }
                }
            }

            assertTrue(
                "Expected .l2s.* entry to be deferred until after sibling unlink",
                perlHookObservedShadow2Present,
            )
            assertFalse(
                "Root tree with .l2s.* shadow renames must be deleted cleanly",
                Files.exists(root.toPath(), LinkOption.NOFOLLOW_LINKS),
            )
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun ac1_deleteTreeNoFollowWithHook_deletesL2sAlongsideRegularAndSymlinkEntriesWithoutTraversingTargets() {
        // [AC-1] Mixed regular entries, .l2s.* files, .l2s.* symlinks, and directory symlinks delete cleanly with NOFOLLOW_LINKS
        val base = Files.createTempDirectory("kucode-aura-ac1-nofollow").toFile()
        try {
            val externalDir = File(base, "external-target").apply { mkdirs() }
            val externalKeep = File(externalDir, "keep.txt").apply { writeText("must-survive") }

            val root = File(base, "proot-root").apply { mkdirs() }
            val sub = File(root, "sub").apply { mkdirs() }
            val regular = File(sub, "regular.txt").toPath()
            val shadowReg = File(sub, ".l2s.regular.0001").toPath()
            val dirLink = File(sub, "dir-link").toPath()
            val l2sLink = File(sub, ".l2s.dir-link.0001").toPath()
            val danglingLink = File(sub, "dangling-link").toPath()
            val lateShadow = File(sub, ".l2s.late.0001").toPath()

            Files.write(regular, "hello".toByteArray(Charsets.UTF_8))
            Files.write(shadowReg, "shadow".toByteArray(Charsets.UTF_8))
            Files.createSymbolicLink(dirLink, externalDir.toPath())
            Files.createSymbolicLink(l2sLink, externalDir.toPath())
            Files.createSymbolicLink(danglingLink, File(base, "nonexistent-target").toPath())

            var subDirBeforeDeleteCount = 0
            deleteTreeNoFollowWithHook(root.toPath()) { path ->
                if (path == sub.toPath() && subDirBeforeDeleteCount == 0) {
                    subDirBeforeDeleteCount += 1
                    // Simulate a late .l2s.* file materialized right before rmdir
                    Files.write(lateShadow, "late-l2s".toByteArray(Charsets.UTF_8))
                } else {
                    subDirBeforeDeleteCount += if (path == sub.toPath()) 1 else 0
                }
            }

            assertFalse(Files.exists(root.toPath(), LinkOption.NOFOLLOW_LINKS))
            assertTrue("External directory must survive symlink unlink", externalDir.isDirectory)
            assertEquals("must-survive", externalKeep.readText())
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    @Test
    fun ac1_deleteTreeNoFollowWithHook_propagatesBoundedDirectoryNotEmptyException() {
        // [AC-1] Non-.l2s.* recreated entries fail fast and endless .l2s.* recreation stops at bounded retry limit
        val base = Files.createTempDirectory("kucode-aura-ac1-bounded").toFile()
        try {
            // 1. Non-.l2s.* recreated entry must propagate DirectoryNotEmptyException without retrying as .l2s.*
            val nonL2sRoot = File(base, "non-l2s-race").apply { mkdirs() }
            val nonL2sSub = File(nonL2sRoot, "sub").apply { mkdirs() }
            File(nonL2sSub, "initial.txt").writeText("init")
            val nonL2sAttempts = AtomicInteger(0)

            try {
                deleteTreeNoFollowWithHook(nonL2sRoot.toPath()) { path ->
                    if (path == nonL2sSub.toPath()) {
                        nonL2sAttempts.incrementAndGet()
                        Files.write(
                            nonL2sSub.toPath().resolve("recreated.txt"),
                            "non-l2s-entry".toByteArray(Charsets.UTF_8),
                        )
                    }
                }
                fail("Expected DirectoryNotEmptyException for recreated non-.l2s.* entry")
            } catch (_: DirectoryNotEmptyException) {
                // expected
            }
            assertEquals(
                "Non-.l2s.* entry must fail immediately without extra .l2s.* retry passes",
                1,
                nonL2sAttempts.get(),
            )

            // 2. Endless .l2s.* recreation must be bounded (MAX_L2S_RETRY = 8) and propagate DirectoryNotEmptyException
            val endlessRoot = File(base, "endless-l2s").apply { mkdirs() }
            val endlessSub = File(endlessRoot, "sub").apply { mkdirs() }
            File(endlessSub, "initial.txt").writeText("init")
            val endlessAttempts = AtomicInteger(0)

            try {
                deleteTreeNoFollowWithHook(endlessRoot.toPath()) { path ->
                    if (path == endlessSub.toPath()) {
                        val n = endlessAttempts.incrementAndGet()
                        Files.write(
                            endlessSub.toPath().resolve(".l2s.endless.$n"),
                            "stubborn-l2s".toByteArray(Charsets.UTF_8),
                        )
                    }
                }
                fail("Expected DirectoryNotEmptyException when .l2s.* retry limit exhausts")
            } catch (_: DirectoryNotEmptyException) {
                // expected
            }
            assertTrue(
                "Expected bounded retry attempts (2..10, e.g. 1 initial + 8 retries), got ${endlessAttempts.get()}",
                endlessAttempts.get() in 2..10,
            )
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    // -----------------------------------------------------------------------
    // [AC-2] OpenVsCodeLauncher sendPosixSignalWithCandidates validation
    // -----------------------------------------------------------------------

    @Test
    fun ac2_sendPosixSignalWithCandidates_rejectsInvalidPidsAndDisallowedSignals() {
        // [AC-2] pid <= 1 and non-allowlisted / shell-injection signal names must return false
        val tempDir = Files.createTempDirectory("kucode-aura-ac2-val").toFile()
        try {
            val injectionMarker = File(tempDir, "injected-marker")

            // Invalid PIDs (<= 1)
            for (badPid in listOf(0L, -1L, -42L, 1L)) {
                assertFalse("pid=$badPid must be rejected", sendPosixSignalWithCandidates(badPid, "TERM"))
                assertFalse("sendPosixSignal(pid=$badPid) must be rejected", sendPosixSignal(badPid, "TERM"))
            }

            // Disallowed or shell-injection signal strings
            val badSignals = listOf(
                "",
                "   ",
                "SIGFOO",
                "TERM; touch ${injectionMarker.absolutePath}",
                "TERM && touch ${injectionMarker.absolutePath}",
                "KILL\nid",
                "$(id)",
                "9",
                "USR1",
            )
            for (badSig in badSignals) {
                assertFalse(
                    "Signal '$badSig' must be rejected",
                    sendPosixSignalWithCandidates(
                        pid = 999_999_999L,
                        signalName = badSig,
                    ),
                )
            }
            assertFalse("Injection marker file must never be created", injectionMarker.exists())

            // Valid signal with no kill or sh candidates anywhere returns false cleanly
            assertFalse(
                sendPosixSignalWithCandidates(
                    pid = 999_999_999L,
                    signalName = "TERM",
                    killCandidates = listOf("/nonexistent/kill"),
                    shCandidates = listOf("/nonexistent/sh"),
                    pathEnv = "",
                ),
            )
        } finally {
            deleteTreeNoFollow(tempDir)
        }
    }

    @Test
    fun ac2_sendPosixSignalWithCandidates_preservesThreadInterruptedStatus() {
        // [AC-2] Calling sendPosixSignalWithCandidates on an already-interrupted thread must preserve interrupt flag
        Thread.currentThread().interrupt()
        try {
            val resInvalidPid = sendPosixSignalWithCandidates(pid = 0L, signalName = "TERM")
            assertFalse(resInvalidPid)
            assertTrue(
                "Interrupt status must remain set after pid<=1 early return",
                Thread.currentThread().isInterrupted,
            )

            val resBadSignal = sendPosixSignalWithCandidates(pid = 999_999_999L, signalName = "SIGFOO")
            assertFalse(resBadSignal)
            assertTrue(
                "Interrupt status must remain set after invalid signal early return",
                Thread.currentThread().isInterrupted,
            )

            val resNoBins = sendPosixSignalWithCandidates(
                pid = 999_999_999L,
                signalName = "TERM",
                killCandidates = listOf("/nonexistent/kill"),
                shCandidates = listOf("/nonexistent/sh"),
                pathEnv = "",
            )
            assertFalse(resNoBins)
            assertTrue(
                "Interrupt status must remain set when no kill/sh binaries exist",
                Thread.currentThread().isInterrupted,
            )
        } finally {
            Thread.interrupted()
        }
    }
}
