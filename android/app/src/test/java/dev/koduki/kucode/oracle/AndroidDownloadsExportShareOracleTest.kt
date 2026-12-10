package dev.koduki.kucode.oracle

import dev.koduki.kucode.AndroidBridgePlatform
import dev.koduki.kucode.AndroidFileTransferPlatform
import dev.koduki.kucode.AndroidHostBridgeCore
import dev.koduki.kucode.LogRedactor
import dev.koduki.kucode.ShareLaunchResult
import dev.koduki.kucode.WebViewDownloadPolicy
import dev.koduki.kucode.WorkspaceFileTransferPolicy
import dev.koduki.kucode.deleteTreeNoFollow
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.io.RandomAccessFile
import java.nio.file.Files
import java.nio.file.LinkOption
import java.util.Base64
import java.util.UUID

/**
 * Clean-room spec-derived pure-JVM oracle tests for `android-downloads-export-share`.
 *
 * Covers [AC-1], [AC-2], [AC-3], [AC-4], and [AC-5] strictly from
 * `docs/specs/android-downloads-export-share/spec.md` and `acceptance.json`.
 */
class AndroidDownloadsExportShareOracleTest {

    @After
    fun tearDown() {
        LogRedactor.clearDynamicSecrets()
    }

    private fun locateRepoFile(relFromRepoRoot: String): File {
        val candidates = listOf(
            File(relFromRepoRoot),
            File("..", relFromRepoRoot),
            File("../..", relFromRepoRoot),
        )
        return candidates.firstOrNull { it.exists() }?.canonicalFile
            ?: throw AssertionError("Could not locate '$relFromRepoRoot' from user.dir=${System.getProperty("user.dir")}")
    }

    private class FakeAndroidBridgePlatform(
        override val filesDir: File,
        override val ownPackageName: String = "dev.koduki.kucode.debug",
    ) : AndroidBridgePlatform {
        var notificationsEnabled = true
        override fun areNotificationsEnabled(): Boolean = notificationsEnabled
        override fun openFilesApp(): Boolean = true
    }

    private class FakePendingHandle(
        val initialDisplayName: String,
        val mimeType: String,
        val relativePath: String,
        var disambiguatedDisplayName: String = initialDisplayName,
        var uriPrefix: String = "content://media/external/downloads/",
        var throwOnOpen: IOException? = null,
        var throwOnWriteAfterBytes: Int = -1,
        var throwOnComplete: IOException? = null,
    ) : WorkspaceFileTransferPolicy.PendingDownloadHandle {
        val buffer = ByteArrayOutputStream()
        var openCalls = 0
        var markCompletedCalls = 0
        var deletePendingCalls = 0
        var streamClosed = false

        override fun openOutputStream(): OutputStream {
            openCalls++
            throwOnOpen?.let { throw it }
            return object : OutputStream() {
                private var written = 0

                override fun write(b: Int) {
                    write(byteArrayOf(b.toByte()), 0, 1)
                }

                override fun write(b: ByteArray, off: Int, len: Int) {
                    if (throwOnWriteAfterBytes >= 0 && written + len > throwOnWriteAfterBytes) {
                        throw IOException("Simulated MediaStore write error at /data/user/0/secret-store.db token=secret-tok-88776655")
                    }
                    buffer.write(b, off, len)
                    written += len
                }

                override fun close() {
                    streamClosed = true
                    super.close()
                }
            }
        }

        override fun markCompleted(): WorkspaceFileTransferPolicy.CompletedExport {
            markCompletedCalls++
            throwOnComplete?.let { throw it }
            return WorkspaceFileTransferPolicy.CompletedExport(
                displayName = disambiguatedDisplayName,
                relativePath = relativePath,
                mimeType = mimeType,
                bytes = buffer.size().toLong(),
                contentUri = "${uriPrefix}42",
            )
        }

        override fun deletePending() {
            deletePendingCalls++
        }
    }

    private class FakePendingDownloadSink(
        private val handleFactory: (displayName: String, mimeType: String, relativePath: String) -> FakePendingHandle = { name, mime, rel ->
            FakePendingHandle(name, mime, rel)
        },
    ) : WorkspaceFileTransferPolicy.PendingDownloadSink {
        val handles = mutableListOf<FakePendingHandle>()

        override fun insertPending(
            displayName: String,
            mimeType: String,
            relativePath: String,
        ): WorkspaceFileTransferPolicy.PendingDownloadHandle {
            val handle = handleFactory(displayName, mimeType, relativePath)
            handles.add(handle)
            return handle
        }
    }

    private class FakeAndroidFileTransferPlatform(
        override val cacheDir: File,
        var sink: FakePendingDownloadSink = FakePendingDownloadSink(),
        var mimeLookupMap: Map<String, String> = emptyMap(),
        var shareHandler: (stagedFile: File, displayName: String, mimeType: String) -> ShareLaunchResult = { stagedFile, _, _ ->
            ShareLaunchResult(
                launched = true,
                contentUri = "content://dev.koduki.kucode.debug.diagnostic-share/file-share/${stagedFile.parentFile?.name}/${stagedFile.name}",
            )
        },
    ) : AndroidFileTransferPlatform {
        val shareCalls = mutableListOf<Triple<File, String, String>>()

        override fun lookupMimeType(extension: String): String? = mimeLookupMap[extension.lowercase()]

        override fun createDownloadSink(): WorkspaceFileTransferPolicy.PendingDownloadSink = sink

        override fun shareStagedFile(
            stagedFile: File,
            displayName: String,
            mimeType: String,
        ): ShareLaunchResult {
            shareCalls.add(Triple(stagedFile, displayName, mimeType))
            return shareHandler(stagedFile, displayName, mimeType)
        }
    }

    private fun createWorkspaceDir(baseDir: File): File =
        File(baseDir, "workspace").apply { mkdirs() }

    private fun createSparseFile(file: File, lengthBytes: Long) {
        file.parentFile?.mkdirs()
        RandomAccessFile(file, "rw").use { raf ->
            raf.setLength(lengthBytes)
        }
        assertEquals(lengthBytes, Files.size(file.toPath()))
    }

    // -----------------------------------------------------------------------
    // [AC-1] Manifest, FileProvider & ProGuard Invariants
    // -----------------------------------------------------------------------

    @Test
    fun ac1_manifestFileProviderProguardAndWebViewJavascriptInterfaceInvariants() {
        // [AC-1] AndroidManifest.xml declares zero extra storage/install permissions
        val manifest = locateRepoFile("android/app/src/main/AndroidManifest.xml").readText(Charsets.UTF_8)
        for (forbiddenPerm in listOf(
            "MANAGE_EXTERNAL_STORAGE",
            "WRITE_EXTERNAL_STORAGE",
            "READ_MEDIA_IMAGES",
            "READ_MEDIA_VIDEO",
            "READ_MEDIA_AUDIO",
            "READ_MEDIA_",
            "REQUEST_INSTALL_PACKAGES",
        )) {
            assertFalse(
                "AndroidManifest.xml must NOT declare $forbiddenPerm",
                manifest.contains(forbiddenPerm),
            )
        }
        assertTrue(
            "AndroidManifest.xml must retain FileProvider authority",
            manifest.contains("\${applicationId}.diagnostic-share") &&
                manifest.contains("@xml/diagnostic_share_paths"),
        )

        // [AC-1] diagnostic_share_paths.xml declares BOTH diagnostic-share/ and file-share/
        val sharePathsXml = locateRepoFile("android/app/src/main/res/xml/diagnostic_share_paths.xml").readText(Charsets.UTF_8)
        assertTrue(
            "diagnostic_share_paths.xml must declare diagnostic-share/ cache-path",
            Regex("<cache-path\\b[^>]*name\\s*=\\s*\"diagnostic-share\"[^>]*path\\s*=\\s*\"diagnostic-share/\"|<cache-path\\b[^>]*path\\s*=\\s*\"diagnostic-share/\"[^>]*name\\s*=\\s*\"diagnostic-share\"").containsMatchIn(sharePathsXml),
        )
        assertTrue(
            "diagnostic_share_paths.xml must declare file-share/ cache-path",
            Regex("<cache-path\\b[^>]*name\\s*=\\s*\"file-share\"[^>]*path\\s*=\\s*\"file-share/\"|<cache-path\\b[^>]*path\\s*=\\s*\"file-share/\"[^>]*name\\s*=\\s*\"file-share\"").containsMatchIn(sharePathsXml),
        )

        // [AC-1] proguard-rules.pro keeps @JavascriptInterface on BootHostBridge ONLY
        val proguard = locateRepoFile("android/app/proguard-rules.pro").readText(Charsets.UTF_8)
        val nonCommentProguard = proguard.lineSequence()
            .map { it.trim() }
            .filter { it.isNotEmpty() && !it.startsWith("#") }
            .joinToString("\n")
        assertTrue(
            "proguard-rules.pro must retain BootHostBridge @JavascriptInterface rule",
            nonCommentProguard.contains("dev.koduki.kucode.BootHostBridge") &&
                nonCommentProguard.contains("@android.webkit.JavascriptInterface"),
        )
        assertEquals(
            "proguard-rules.pro must reference JavascriptInterface only once (for BootHostBridge)",
            1,
            Regex("JavascriptInterface").findAll(nonCommentProguard).count(),
        )

        // [AC-1] MainActivity.kt declares zero @JavascriptInterface and adds KuCodeHost ONLY on bootView
        val mainActivity = locateRepoFile("android/app/src/main/java/dev/koduki/kucode/MainActivity.kt").readText(Charsets.UTF_8)
        assertFalse(
            "MainActivity.kt must not contain @JavascriptInterface",
            mainActivity.contains("@JavascriptInterface"),
        )
        val addJsMatches = Regex("""addJavascriptInterface\s*\(([^)]+)\)""").findAll(mainActivity).toList()
        assertEquals(
            "MainActivity.kt must call addJavascriptInterface only once (for bootBridge / KuCodeHost)",
            1,
            addJsMatches.size,
        )
        assertTrue(
            "The sole addJavascriptInterface call must bind bootBridge as KuCodeHost",
            addJsMatches.single().groupValues[1].contains("bootBridge") &&
                addJsMatches.single().groupValues[1].contains("\"KuCodeHost\""),
        )
    }

    // -----------------------------------------------------------------------
    // [AC-2] GET /api/v1/android/capabilities & POST /api/v1/android/export
    // -----------------------------------------------------------------------

    @Test
    fun ac2_capabilitiesAndPendingExportLifecycleWithDisambiguationAndRollback() {
        val base = Files.createTempDirectory("kucode-oracle-ac2").toFile()
        try {
            val filesDir = File(base, "files").apply { mkdirs() }
            val cacheDir = File(base, "cache").apply { mkdirs() }
            val workspaceDir = createWorkspaceDir(filesDir)
            val bridgePlatform = FakeAndroidBridgePlatform(filesDir)

            // 1. Capabilities when fileTransferPlatform == null
            val coreWithoutTransfer = AndroidHostBridgeCore(bridgePlatform)
            val (capNullCode, capNullBody) = coreWithoutTransfer.handle("GET", "/api/v1/android/capabilities", "") { false }
            assertEquals(200, capNullCode)
            val capNullJson = JSONObject(capNullBody)
            assertEquals(1, capNullJson.getInt("version"))
            assertEquals(false, capNullJson.getBoolean("canInstall"))
            assertEquals("files_app", capNullJson.getString("installMode"))
            assertEquals(true, capNullJson.getBoolean("notifications"))
            assertEquals("dev.koduki.kucode.debug", capNullJson.getString("packageName"))
            assertEquals(false, capNullJson.getBoolean("exportSupported"))
            assertEquals(false, capNullJson.getBoolean("shareSupported"))
            assertEquals("Download/KuCode", capNullJson.getString("exportRelativePath"))
            assertEquals(268_435_456L, capNullJson.getLong("maxExportBytes"))
            assertEquals(104_857_600L, capNullJson.getLong("maxShareBytes"))

            // POST /api/v1/android/export returns 503 when fileTransferPlatform == null
            File(workspaceDir, "hello.txt").writeText("hello", Charsets.UTF_8)
            val (unavailCode, unavailBody) = coreWithoutTransfer.handle(
                "POST",
                "/api/v1/android/export",
                """{"path":"/workspace/hello.txt"}""",
            ) { false }
            assertEquals(503, unavailCode)
            val unavailJson = JSONObject(unavailBody)
            assertEquals(1, unavailJson.getInt("version"))
            assertEquals("failed", unavailJson.getString("state"))
            assertTrue(unavailJson.getString("message").isNotBlank())

            // 2. Capabilities with non-null AndroidFileTransferPlatform
            val transferPlatform = FakeAndroidFileTransferPlatform(cacheDir)
            val core = AndroidHostBridgeCore(bridgePlatform, fileTransferPlatform = transferPlatform)
            val (capCode, capBody) = core.handle("GET", "/api/v1/android/capabilities", "") { false }
            assertEquals(200, capCode)
            val capJson = JSONObject(capBody)
            assertEquals(true, capJson.getBoolean("exportSupported"))
            assertEquals(true, capJson.getBoolean("shareSupported"))
            assertEquals("Download/KuCode", capJson.getString("exportRelativePath"))
            assertEquals(268_435_456L, capJson.getLong("maxExportBytes"))
            assertEquals(104_857_600L, capJson.getLong("maxShareBytes"))

            // 3. Valid POST /api/v1/android/export with derived name + MIME and IS_PENDING=1->0 lifecycle
            val reportContent = "# Report\n日本語コンテンツ\n".toByteArray(Charsets.UTF_8)
            File(workspaceDir, "sub").mkdirs()
            File(workspaceDir, "sub/report.md").writeBytes(reportContent)

            val (expCode, expBody) = core.handle(
                "POST",
                "/api/v1/android/export",
                """{"path":"/workspace/sub/report.md"}""",
            ) { false }
            assertEquals("Expected 200 for valid export: $expBody", 200, expCode)
            val expJson = JSONObject(expBody)
            assertEquals(1, expJson.getInt("version"))
            assertEquals("exported", expJson.getString("state"))
            assertEquals("Download/KuCode", expJson.getString("relativePath"))
            assertEquals("report.md", expJson.getString("displayName"))
            assertEquals("text/markdown", expJson.getString("mimeType"))
            assertEquals(reportContent.size.toLong(), expJson.getLong("bytes"))
            assertEquals("content://media/external/downloads/42", expJson.getString("contentUri"))
            assertEquals("Exported to Download/KuCode/report.md", expJson.getString("message"))

            val h1 = transferPlatform.handlesOrNull()!!.single()
            assertEquals("report.md", h1.initialDisplayName)
            assertEquals("text/markdown", h1.mimeType)
            assertEquals("Download/KuCode", h1.relativePath)
            assertEquals(1, h1.openCalls)
            assertEquals(1, h1.markCompletedCalls)
            assertEquals(0, h1.deletePendingCalls)
            assertTrue(h1.streamClosed)
            assertArrayEquals(reportContent, h1.buffer.toByteArray())

            // 4. OS auto-disambiguated stored displayName (e.g. "report (1).md") reflected in JSON & message
            transferPlatform.sink = FakePendingDownloadSink { name, mime, rel ->
                FakePendingHandle(
                    initialDisplayName = name,
                    mimeType = mime,
                    relativePath = rel,
                    disambiguatedDisplayName = "report (1).md",
                    uriPrefix = "content://media/external/downloads/",
                )
            }
            val (disCode, disBody) = core.handle(
                "POST",
                "/api/v1/android/export",
                """{"path":"/workspace/sub/report.md"}""",
            ) { false }
            assertEquals(200, disCode)
            val disJson = JSONObject(disBody)
            assertEquals("report (1).md", disJson.getString("displayName"))
            assertEquals("Exported to Download/KuCode/report (1).md", disJson.getString("message"))

            // 5. Explicit displayName & mimeType + JSONObject.NULL treated as omitted
            transferPlatform.sink = FakePendingDownloadSink()
            val (explicitCode, explicitBody) = core.handle(
                "POST",
                "/api/v1/android/export",
                """{"path":"/workspace/sub/report.md","displayName":"custom-build.bin","mimeType":"application/octet-stream"}""",
            ) { false }
            assertEquals(200, explicitCode)
            val explicitJson = JSONObject(explicitBody)
            assertEquals("custom-build.bin", explicitJson.getString("displayName"))
            assertEquals("application/octet-stream", explicitJson.getString("mimeType"))
            assertEquals("Exported to Download/KuCode/custom-build.bin", explicitJson.getString("message"))

            val (nullOptCode, nullOptBody) = core.handle(
                "POST",
                "/api/v1/android/export",
                """{"path":"/workspace/sub/report.md","displayName":null,"mimeType":null}""",
            ) { false }
            assertEquals(200, nullOptCode)
            assertEquals("report.md", JSONObject(nullOptBody).getString("displayName"))
            assertEquals("text/markdown", JSONObject(nullOptBody).getString("mimeType"))

            // 6. Blank or non-string JSON fields -> 400
            for (badJson in listOf(
                """{}""",
                """{"path":123}""",
                """{"path":"/workspace/sub/report.md","displayName":""}""",
                """{"path":"/workspace/sub/report.md","displayName":"   "}""",
                """{"path":"/workspace/sub/report.md","displayName":42}""",
                """{"path":"/workspace/sub/report.md","mimeType":""}""",
                """{"path":"/workspace/sub/report.md","mimeType":"   "}""",
                """{"path":"/workspace/sub/report.md","mimeType":true}""",
                """{not-valid-json""",
            )) {
                val (badCode, badBody) = core.handle("POST", "/api/v1/android/export", badJson) { false }
                assertEquals("Expected 400 for invalid export JSON $badJson, got $badBody", 400, badCode)
                assertEquals("failed", JSONObject(badBody).getString("state"))
            }

            // 7. Write IOException invokes deletePending() and returns 500 without leaking raw paths/tokens
            val failingWriteSink = FakePendingDownloadSink { name, mime, rel ->
                FakePendingHandle(name, mime, rel, throwOnWriteAfterBytes = 4)
            }
            transferPlatform.sink = failingWriteSink
            val (ioFailCode, ioFailBody) = core.handle(
                "POST",
                "/api/v1/android/export",
                """{"path":"/workspace/sub/report.md"}""",
            ) { false }
            assertEquals(500, ioFailCode)
            val ioFailJson = JSONObject(ioFailBody)
            assertEquals("failed", ioFailJson.getString("state"))
            assertFalse(ioFailJson.getString("message").contains("secret-tok-88776655"))
            assertFalse(ioFailJson.getString("message").contains("report.md"))
            val failedWriteHandle = failingWriteSink.handles.single()
            assertEquals(1, failedWriteHandle.deletePendingCalls)
            assertEquals(0, failedWriteHandle.markCompletedCalls)

            // 8. markCompleted IOException also invokes deletePending() and returns 500
            val failingCompleteSink = FakePendingDownloadSink { name, mime, rel ->
                FakePendingHandle(name, mime, rel, throwOnComplete = IOException("MediaStore commit failed"))
            }
            transferPlatform.sink = failingCompleteSink
            val (commitFailCode, _) = core.handle(
                "POST",
                "/api/v1/android/export",
                """{"path":"/workspace/sub/report.md"}""",
            ) { false }
            assertEquals(500, commitFailCode)
            assertEquals(1, failingCompleteSink.handles.single().deletePendingCalls)

            // 9. Mid-stream overflow (> maxBytes) inside executePendingExport invokes deletePending() and throws
            val overflowFile = File(workspaceDir, "overflow.bin").apply { writeBytes(ByteArray(32) { 0x41 }) }
            val validated = WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                "/workspace/overflow.bin",
                filesDir,
                maxBytes = 1024L,
            )
            val overflowSink = FakePendingDownloadSink()
            try {
                WorkspaceFileTransferPolicy.executePendingExport(
                    source = validated,
                    displayName = "overflow.bin",
                    mimeType = "application/octet-stream",
                    maxBytes = 8L,
                    sink = overflowSink,
                )
                fail("Expected IllegalArgumentException on stream overflow > maxBytes")
            } catch (_: IllegalArgumentException) {
                // expected
            }
            val overflowHandle = overflowSink.handles.single()
            assertEquals(1, overflowHandle.deletePendingCalls)
            assertEquals(0, overflowHandle.markCompletedCalls)
            assertEquals(overflowFile.length(), validated.sizeBytes)
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    private fun FakeAndroidFileTransferPlatform.handlesOrNull(): List<FakePendingHandle>? = sink.handles

    // -----------------------------------------------------------------------
    // [AC-3] POST /api/v1/android/share & Staging / Pruning Contracts
    // -----------------------------------------------------------------------

    @Test
    fun ac3_shareSheetStagingForeground200Background409CleanupAndCachePruning() {
        val base = Files.createTempDirectory("kucode-oracle-ac3").toFile()
        try {
            val filesDir = File(base, "files").apply { mkdirs() }
            val cacheDir = File(base, "cache").apply { mkdirs() }
            val workspaceDir = createWorkspaceDir(filesDir)
            val bridgePlatform = FakeAndroidBridgePlatform(filesDir)

            // 1. 503 when fileTransferPlatform == null
            val payloadBytes = "share-content-hello".toByteArray(Charsets.UTF_8)
            File(workspaceDir, "notes.txt").writeBytes(payloadBytes)
            val coreNoTransfer = AndroidHostBridgeCore(bridgePlatform)
            assertEquals(
                503,
                coreNoTransfer.handle("POST", "/api/v1/android/share", """{"path":"/workspace/notes.txt"}""") { false }.first,
            )

            // 2. Foreground launch (launched = true) stages to cacheDir/file-share/<uuid>/<safeName> and returns 200
            val transferPlatform = FakeAndroidFileTransferPlatform(cacheDir)
            val core = AndroidHostBridgeCore(bridgePlatform, fileTransferPlatform = transferPlatform)

            val (okCode, okBody) = core.handle(
                "POST",
                "/api/v1/android/share",
                """{"path":"/workspace/notes.txt","mimeType":null}""",
            ) { false }
            assertEquals("Expected 200 for foreground share: $okBody", 200, okCode)
            val okJson = JSONObject(okBody)
            assertEquals(1, okJson.getInt("version"))
            assertEquals("shared", okJson.getString("state"))
            assertEquals("notes.txt", okJson.getString("displayName"))
            assertEquals("text/plain", okJson.getString("mimeType"))
            assertEquals(payloadBytes.size.toLong(), okJson.getLong("bytes"))
            assertTrue(okJson.getString("contentUri").contains("/file-share/"))
            assertEquals("Opened Android share sheet for notes.txt", okJson.getString("message"))

            val (stagedFile, stagedName, stagedMime) = transferPlatform.shareCalls.single()
            assertEquals("notes.txt", stagedName)
            assertEquals("text/plain", stagedMime)
            assertTrue(stagedFile.isFile)
            assertArrayEquals(payloadBytes, stagedFile.readBytes())
            val fileShareRoot = File(cacheDir, WorkspaceFileTransferPolicy.FILE_SHARE_CACHE_SUBDIR)
            assertEquals(fileShareRoot.canonicalFile, stagedFile.parentFile?.parentFile?.canonicalFile)
            assertNotNull(runCatching { UUID.fromString(stagedFile.parentFile?.name) }.getOrNull())

            // 3. Background launch (launched = false) returns 409 AND immediately deletes <uuid>/ dir
            transferPlatform.shareCalls.clear()
            transferPlatform.shareHandler = { _, _, _ ->
                ShareLaunchResult(launched = false, contentUri = null, errorMessage = "backgrounded")
            }
            val (bgCode, bgBody) = core.handle(
                "POST",
                "/api/v1/android/share",
                """{"path":"/workspace/notes.txt"}""",
            ) { false }
            assertEquals(409, bgCode)
            val bgJson = JSONObject(bgBody)
            assertEquals(1, bgJson.getInt("version"))
            assertEquals("failed", bgJson.getString("state"))
            assertEquals("Keep KuCode in foreground to open Android share sheet.", bgJson.getString("message"))
            val bgStagedFile = transferPlatform.shareCalls.single().first
            assertFalse("Staged file must be deleted immediately on 409", bgStagedFile.exists())
            assertFalse("Staged <uuid>/ directory must be deleted immediately on 409", bgStagedFile.parentFile!!.exists())

            // 4. shareStagedFile throwing IOException returns 500 AND immediately deletes <uuid>/ dir
            transferPlatform.shareCalls.clear()
            transferPlatform.shareHandler = { _, _, _ ->
                throw IOException("FileProvider failure /data/private/canary-share-secret")
            }
            val (err500Code, err500Body) = core.handle(
                "POST",
                "/api/v1/android/share",
                """{"path":"/workspace/notes.txt"}""",
            ) { false }
            assertEquals(500, err500Code)
            assertFalse(JSONObject(err500Body).getString("message").contains("canary-share-secret"))
            val errStagedFile = transferPlatform.shareCalls.single().first
            assertFalse(errStagedFile.exists())
            assertFalse(errStagedFile.parentFile!!.exists())

            // 5. Invalid JSON / blank or non-string mimeType / oversize (> 100 MiB) -> 400
            for (badReq in listOf(
                """{}""",
                """{"path":"/workspace/notes.txt","mimeType":""}""",
                """{"path":"/workspace/notes.txt","mimeType":"   "}""",
                """{"path":"/workspace/notes.txt","mimeType":99}""",
                """{"path":"/workspace/notes.txt","mimeType":"*/*"}""",
            )) {
                val (c, _) = core.handle("POST", "/api/v1/android/share", badReq) { false }
                assertEquals("Expected 400 for $badReq", 400, c)
            }
            val oversizedShare = File(workspaceDir, "too-big-share.bin")
            createSparseFile(oversizedShare, WorkspaceFileTransferPolicy.MAX_SHARE_BYTES + 1L)
            assertEquals(
                400,
                core.handle("POST", "/api/v1/android/share", """{"path":"/workspace/too-big-share.bin"}""") { false }.first,
            )

            // 6. Stale cache pruning retains <= maxRetainedEntries - 1 prior entries and uses deleteTreeNoFollow
            deleteTreeNoFollow(fileShareRoot)
            fileShareRoot.mkdirs()
            val outsideKeepDir = File(base, "external-keep").apply { mkdirs() }
            val outsideKeepFile = File(outsideKeepDir, "keep.txt").apply { writeText("must-survive") }

            val oldestDir = File(fileShareRoot, UUID.randomUUID().toString()).apply {
                mkdirs()
                File(this, "old.txt").writeText("old")
                Files.createSymbolicLink(File(this, "symlink-trap").toPath(), outsideKeepDir.toPath())
                setLastModified(1_000L)
            }
            val olderDir2 = File(fileShareRoot, UUID.randomUUID().toString()).apply {
                mkdirs()
                File(this, "old2.txt").writeText("old2")
                setLastModified(2_000L)
            }
            val newerDir3 = File(fileShareRoot, UUID.randomUUID().toString()).apply {
                mkdirs()
                File(this, "new3.txt").writeText("new3")
                setLastModified(3_000L)
            }
            val newestDir4 = File(fileShareRoot, UUID.randomUUID().toString()).apply {
                mkdirs()
                File(this, "new4.txt").writeText("new4")
                setLastModified(4_000L)
            }

            val validated = WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                "/workspace/notes.txt",
                filesDir,
                WorkspaceFileTransferPolicy.MAX_SHARE_BYTES,
            )
            val newlyStaged = WorkspaceFileTransferPolicy.stageFileForShare(
                source = validated,
                cacheDir = cacheDir,
                safeDisplayName = "notes.txt",
                maxBytes = WorkspaceFileTransferPolicy.MAX_SHARE_BYTES,
                maxRetainedEntries = 3,
            )
            val remainingDirs = fileShareRoot.listFiles()?.filter { it.isDirectory }.orEmpty()
            assertTrue(
                "Expected <= 3 total retained share dirs (<= maxRetainedEntries - 1 prior + 1 new), got ${remainingDirs.size}",
                remainingDirs.size <= 3,
            )
            assertFalse("Oldest staged dir must be pruned", oldestDir.exists())
            assertFalse("Second oldest staged dir must be pruned", olderDir2.exists())
            assertTrue("Newest prior dirs should be retained", newerDir3.exists() && newestDir4.exists())
            assertTrue("Newly staged file must exist", newlyStaged.isFile)
            assertEquals("Symlink inside pruned dir must never delete external target", "must-survive", outsideKeepFile.readText())

            // cleanupStagedShareFile removes target dir cleanly while leaving newerDir3/newestDir4 intact
            WorkspaceFileTransferPolicy.cleanupStagedShareFile(newlyStaged, cacheDir)
            assertFalse(newlyStaged.parentFile!!.exists())
            assertTrue(newestDir4.exists())
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    // -----------------------------------------------------------------------
    // [AC-4] Path Confinement, Size Caps, Validation & Error Redaction
    // -----------------------------------------------------------------------

    @Test
    fun ac4_workspacePathConfinementSymlinkTraversalSizeCapsNameMimeAndRedaction() {
        val base = Files.createTempDirectory("kucode-oracle-ac4").toFile()
        try {
            val filesDir = File(base, "files").apply { mkdirs() }
            val cacheDir = File(base, "cache").apply { mkdirs() }
            val workspaceDir = createWorkspaceDir(filesDir)
            val homeDir = File(filesDir, "home").apply { mkdirs() }
            val outsideDir = File(base, "outside").apply { mkdirs() }

            File(homeDir, "canary-home-secret.txt").writeText("home-secret")
            val outsideSecret = File(outsideDir, "canary-outside-secret.txt").apply { writeText("outside-secret") }

            val realSub = File(workspaceDir, "nested/sub").apply { mkdirs() }
            val validFile = File(realSub, "canary-valid-file.txt").apply { writeText("valid-content") }

            // Symlinked ancestor pointing OUTSIDE /workspace (e.g. /workspace/android -> /android)
            val androidEscapeLink = File(workspaceDir, "android").toPath()
            Files.createSymbolicLink(androidEscapeLink, outsideDir.toPath())

            // Symlinked ancestor pointing INSIDE /workspace (still MUST be rejected by NOFOLLOW_LINKS traversal)
            val internalDirLink = File(workspaceDir, "internal-dir-link").toPath()
            Files.createSymbolicLink(internalDirLink, realSub.toPath())

            // Symlinked leaf file and dangling symlink
            val leafLink = File(workspaceDir, "leaf-link.txt").toPath()
            Files.createSymbolicLink(leafLink, validFile.toPath())
            val danglingLink = File(workspaceDir, "dangling.txt").toPath()
            Files.createSymbolicLink(danglingLink, File(workspaceDir, "does-not-exist.txt").toPath())

            // 1. Constants check
            assertEquals(268_435_456L, WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES)
            assertEquals(104_857_600L, WorkspaceFileTransferPolicy.MAX_SHARE_BYTES)
            assertEquals("Download/KuCode", WorkspaceFileTransferPolicy.EXPORT_RELATIVE_PATH)
            assertEquals("file-share", WorkspaceFileTransferPolicy.FILE_SHARE_CACHE_SUBDIR)
            assertEquals(3, WorkspaceFileTransferPolicy.DEFAULT_MAX_RETAINED_SHARE_ENTRIES)

            // 2. Valid nested regular file accepted
            val resolved = WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                "/workspace/nested/sub/canary-valid-file.txt",
                filesDir,
                WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
            )
            assertEquals("/workspace/nested/sub/canary-valid-file.txt", resolved.guestPath)
            assertEquals("canary-valid-file.txt", resolved.sourceFileName)
            assertEquals(13L, resolved.sizeBytes)
            assertEquals(validFile.toPath().toRealPath(), resolved.hostPath.toRealPath())

            // 3. Invalid paths rejected without leaking raw path/filename
            val badPaths = listOf(
                "",
                "   ",
                "/workspace",
                "/workspace/",
                "/root/canary-home-secret.txt",
                "/etc/passwd",
                "/android/shared/foo.txt",
                "nested/sub/canary-valid-file.txt",
                "/workspace/nested/sub/",
                "/workspace//nested/sub/canary-valid-file.txt",
                "/workspace/./nested/sub/canary-valid-file.txt",
                "/workspace/../outside/canary-outside-secret.txt",
                "/workspace/nested/../nested/sub/canary-valid-file.txt",
                "/workspace/nested\\sub/canary-valid-file.txt",
                "/workspace/bad\u0000name.txt",
                "/workspace/" + "a".repeat(4100),
                "/workspace/android/canary-outside-secret.txt",
                "/workspace/internal-dir-link/canary-valid-file.txt",
                "/workspace/leaf-link.txt",
                "/workspace/dangling.txt",
                "/workspace/nested/sub",
                "/workspace/missing-canary-file.txt",
            )
            val transferPlatform = FakeAndroidFileTransferPlatform(cacheDir)
            val core = AndroidHostBridgeCore(FakeAndroidBridgePlatform(filesDir), fileTransferPlatform = transferPlatform)

            for (badPath in badPaths) {
                try {
                    WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                        badPath,
                        filesDir,
                        WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
                    )
                    fail("resolveWorkspaceRegularFile should reject: '$badPath'")
                } catch (e: IllegalArgumentException) {
                    val msg = e.message.orEmpty()
                    assertFalse("Error message leaked filename for '$badPath': $msg", msg.contains("canary-"))
                    assertFalse("Error message leaked outside path for '$badPath': $msg", msg.contains(outsideSecret.name))
                }

                val (code, body) = core.handle(
                    "POST",
                    "/api/v1/android/export",
                    JSONObject().put("path", badPath).toString(),
                ) { false }
                assertEquals("Expected 400 from bridge for '$badPath'", 400, code)
                val msg = JSONObject(body).getString("message")
                assertFalse("Bridge error leaked canary name for '$badPath': $msg", msg.contains("canary-"))
                assertFalse("Bridge error leaked host path for '$badPath': $msg", msg.contains(base.absolutePath))
            }

            // 4. Symlinked workspace root itself must also be rejected
            val symBase = Files.createTempDirectory("kucode-oracle-ac4-symroot").toFile()
            try {
                val realWsTarget = File(symBase, "real-ws").apply { mkdirs() }
                File(realWsTarget, "file.txt").writeText("hi")
                Files.createSymbolicLink(File(symBase, "workspace").toPath(), realWsTarget.toPath())
                try {
                    WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile("/workspace/file.txt", symBase, 1024L)
                    fail("Symlinked workspace root must be rejected")
                } catch (_: IllegalArgumentException) {
                    // expected
                }
            } finally {
                deleteTreeNoFollow(symBase)
            }

            // 5. Sparse size boundary tests: 100 MiB & 256 MiB exact pass; +1 rejected
            val file100MiB = File(workspaceDir, "exact-100m.bin")
            createSparseFile(file100MiB, WorkspaceFileTransferPolicy.MAX_SHARE_BYTES)
            assertEquals(
                WorkspaceFileTransferPolicy.MAX_SHARE_BYTES,
                WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                    "/workspace/exact-100m.bin",
                    filesDir,
                    WorkspaceFileTransferPolicy.MAX_SHARE_BYTES,
                ).sizeBytes,
            )
            val file100MiBPlus1 = File(workspaceDir, "over-100m.bin")
            createSparseFile(file100MiBPlus1, WorkspaceFileTransferPolicy.MAX_SHARE_BYTES + 1L)
            try {
                WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                    "/workspace/over-100m.bin",
                    filesDir,
                    WorkspaceFileTransferPolicy.MAX_SHARE_BYTES,
                )
                fail("100 MiB + 1 must be rejected for share")
            } catch (_: IllegalArgumentException) {
                // expected
            }
            assertEquals(
                WorkspaceFileTransferPolicy.MAX_SHARE_BYTES + 1L,
                WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                    "/workspace/over-100m.bin",
                    filesDir,
                    WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
                ).sizeBytes,
            )

            val file256MiB = File(workspaceDir, "exact-256m.bin")
            createSparseFile(file256MiB, WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES)
            assertEquals(
                WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
                WorkspaceFileTransferPolicy.resolveWorkspaceRegularFile(
                    "/workspace/exact-256m.bin",
                    filesDir,
                    WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES,
                ).sizeBytes,
            )
            val file256MiBPlus1 = File(workspaceDir, "over-256m.bin")
            createSparseFile(file256MiBPlus1, WorkspaceFileTransferPolicy.MAX_EXPORT_BYTES + 1L)
            assertEquals(
                400,
                core.handle(
                    "POST",
                    "/api/v1/android/export",
                    """{"path":"/workspace/over-256m.bin"}""",
                ) { false }.first,
            )

            // 6. sanitizeExportDisplayName explicit rejection & derived sanitization
            for (badExplicit in listOf(
                "",
                "   ",
                ".",
                "..",
                ".hidden",
                "sub/name.txt",
                "sub\\name.txt",
                "bad\u0000name.txt",
                "bad\nname.txt",
                "bad\u007fname.txt",
                "canary:bad.txt",
                "canary*bad.txt",
                "canary?bad.txt",
                "canary\"bad.txt",
                "canary<bad.txt",
                "canary>bad.txt",
                "canary|bad.txt",
                "a".repeat(201),
            )) {
                try {
                    WorkspaceFileTransferPolicy.sanitizeExportDisplayName(badExplicit, "fallback.txt")
                    fail("Expected rejection for explicit displayName: '$badExplicit'")
                } catch (e: IllegalArgumentException) {
                    assertFalse(
                        "Display name error must not echo raw displayName: ${e.message}",
                        e.message.orEmpty().contains("canary"),
                    )
                }
            }
            assertEquals("report (v1).pdf", WorkspaceFileTransferPolicy.sanitizeExportDisplayName("report (v1).pdf", "src.bin"))
            assertEquals("a".repeat(200), WorkspaceFileTransferPolicy.sanitizeExportDisplayName("a".repeat(200), "src.bin"))

            val derivedBadChars = WorkspaceFileTransferPolicy.sanitizeExportDisplayName(null, ":my*bad?.md")
            assertFalse(derivedBadChars.startsWith("."))
            assertTrue(derivedBadChars.endsWith(".md"))
            assertFalse(derivedBadChars.any { it in ":*?\"<>|/\\\u0000" })

            val derivedDots = WorkspaceFileTransferPolicy.sanitizeExportDisplayName(null, "...")
            assertEquals("export.bin", derivedDots)

            val derivedLong = WorkspaceFileTransferPolicy.sanitizeExportDisplayName(null, "n".repeat(240) + ".json")
            assertTrue("Derived long name must clamp <= 200", derivedLong.length <= 200)
            assertTrue("Derived long name must preserve extension", derivedLong.endsWith(".json"))

            // 7. validateOrDeriveMimeType strict syntax & built-in + platform lookup
            for (badMime in listOf(
                "",
                "   ",
                "text",
                "*/*",
                "text/*",
                "*/plain",
                "text/plain; charset=utf-8",
                "text/plain\r\nX-Inject: 1",
                "text /plain",
                "text/plain ",
                "a".repeat(120) + "/subtype123456",
            )) {
                try {
                    WorkspaceFileTransferPolicy.validateOrDeriveMimeType(badMime, "file.txt")
                    fail("Expected rejection for invalid explicit MIME '$badMime'")
                } catch (_: IllegalArgumentException) {
                    // expected
                }
            }
            assertEquals("text/plain", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "notes.txt"))
            assertEquals("text/markdown", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "README.MD"))
            assertEquals("application/json", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "data.json"))
            assertEquals("text/csv", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "table.csv"))
            assertEquals("application/pdf", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "doc.pdf"))
            assertEquals("application/zip", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "bundle.zip"))
            assertEquals("application/gzip", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "archive.tgz"))
            assertEquals("application/vnd.android.package-archive", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "app.apk"))
            assertEquals("image/png", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "shot.png"))
            assertEquals("image/svg+xml", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "icon.svg"))
            assertEquals("video/mp4", WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "clip.mp4"))
            assertEquals(
                "application/x-custom",
                WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "file.customext") { ext ->
                    if (ext == "customext") "application/x-custom" else null
                },
            )
            // Invalid platformLookup value must fall back safely to application/octet-stream
            assertEquals(
                "application/octet-stream",
                WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "file.custombad") { "*/*" },
            )
            assertEquals(
                "application/octet-stream",
                WorkspaceFileTransferPolicy.validateOrDeriveMimeType(null, "file.unknownext"),
            )
        } finally {
            deleteTreeNoFollow(base)
        }
    }

    // -----------------------------------------------------------------------
    // [AC-5] WebViewDownloadPolicy & Nonce-Gated Blob Hook Contract
    // -----------------------------------------------------------------------

    @Test
    fun ac5_webViewDownloadPolicyConfinementRfc5987SanitizationAndBlobHookContract() {
        // 1. Constants
        assertEquals(33_554_432L, WebViewDownloadPolicy.MAX_BLOB_DOWNLOAD_BYTES)
        assertEquals(268_435_456L, WebViewDownloadPolicy.MAX_HTTP_DOWNLOAD_BYTES)
        assertEquals(262_144, WebViewDownloadPolicy.BLOB_CHUNK_BYTES)

        // 2. classifyDownloadUrl strict origin/port/scheme confinement
        val blobIp = WebViewDownloadPolicy.classifyDownloadUrl(
            "blob:http://127.0.0.1:18765/550e8400-e29b-41d4-a716-446655440000",
            18765,
        )
        assertNotNull(blobIp)
        assertEquals(WebViewDownloadPolicy.DownloadSourceKind.BLOB, blobIp!!.kind)
        assertEquals(33_554_432L, blobIp.maxBytes)

        val blobLocalhost = WebViewDownloadPolicy.classifyDownloadUrl(
            "blob:http://localhost:18765/deadbeef-1234",
            18765,
        )
        assertNotNull(blobLocalhost)
        assertEquals(WebViewDownloadPolicy.DownloadSourceKind.BLOB, blobLocalhost!!.kind)
        assertEquals(33_554_432L, blobLocalhost.maxBytes)

        val httpIp = WebViewDownloadPolicy.classifyDownloadUrl(
            "http://127.0.0.1:18765/vscode-remote-resource?path=/workspace/a.txt",
            18765,
        )
        assertNotNull(httpIp)
        assertEquals(WebViewDownloadPolicy.DownloadSourceKind.HTTP_LOOPBACK, httpIp!!.kind)
        assertEquals(268_435_456L, httpIp.maxBytes)

        val httpLocalhost = WebViewDownloadPolicy.classifyDownloadUrl(
            "http://localhost:18765/download/out.zip",
            18765,
        )
        assertNotNull(httpLocalhost)
        assertEquals(WebViewDownloadPolicy.DownloadSourceKind.HTTP_LOOPBACK, httpLocalhost!!.kind)
        assertEquals(268_435_456L, httpLocalhost.maxBytes)

        for (badUrl in listOf(
            null,
            "",
            "   ",
            "file:///etc/passwd",
            "content://com.android.externalstorage/1",
            "javascript:alert(1)",
            "data:text/plain;base64,SGVsbG8=",
            "https://example.com/archive.zip",
            "http://example.com:18765/archive.zip",
            "http://127.0.0.1:18766/other-port",
            "http://127.0.0.1:9999/admin-port",
            "blob:https://example.com/uuid",
            "blob:https://127.0.0.1:18765/uuid",
            "blob:http://127.0.0.1:18766/uuid",
            "blob:null/550e8400",
            "blob:http://user:pass@127.0.0.1:18765/uuid",
            "http://user:pass@127.0.0.1:18765/file.zip",
        )) {
            assertNull(
                "classifyDownloadUrl must reject '$badUrl'",
                WebViewDownloadPolicy.classifyDownloadUrl(badUrl, 18765),
            )
        }
        assertNull(
            "classifyDownloadUrl must reject when editorServerPort <= 0",
            WebViewDownloadPolicy.classifyDownloadUrl("http://127.0.0.1:18765/file", 0),
        )
        assertNull(
            "classifyDownloadUrl must reject when editorServerPort < 0",
            WebViewDownloadPolicy.classifyDownloadUrl("blob:http://127.0.0.1:18765/uuid", -1),
        )

        // 3. RFC 5987 Content-Disposition filename parsing
        assertEquals(
            "日本語 report.txt",
            WebViewDownloadPolicy.parseContentDispositionFilename(
                """attachment; filename="fallback.txt"; filename*=UTF-8''%E6%97%A5%E6%9C%AC%E8%AA%9E%20report.txt""",
            ),
        )
        assertEquals(
            "hello world.csv",
            WebViewDownloadPolicy.parseContentDispositionFilename("attachment; filename*=utf-8''hello%20world.csv"),
        )
        assertEquals(
            "quoted file.zip",
            WebViewDownloadPolicy.parseContentDispositionFilename("attachment; filename=\"quoted file.zip\""),
        )
        assertEquals(
            "unquoted.json",
            WebViewDownloadPolicy.parseContentDispositionFilename("attachment; filename=unquoted.json"),
        )
        assertNull(WebViewDownloadPolicy.parseContentDispositionFilename("inline"))
        assertNull(WebViewDownloadPolicy.parseContentDispositionFilename(""))
        assertNull(WebViewDownloadPolicy.parseContentDispositionFilename(null))

        // 4. sanitizeDownloadFilename
        assertEquals("passwd", WebViewDownloadPolicy.sanitizeDownloadFilename("../../etc/passwd"))
        val winSanitized = WebViewDownloadPolicy.sanitizeDownloadFilename("C:\\Users\\dev\\my:bad*file?.txt")
        assertFalse(winSanitized.contains("\\"))
        assertFalse(winSanitized.contains(":"))
        assertFalse(winSanitized.contains("*"))
        assertFalse(winSanitized.contains("?"))
        assertTrue(winSanitized.endsWith(".txt"))

        assertEquals("download.bin", WebViewDownloadPolicy.sanitizeDownloadFilename(null))
        assertEquals("download.bin", WebViewDownloadPolicy.sanitizeDownloadFilename(""))
        assertEquals("download.bin", WebViewDownloadPolicy.sanitizeDownloadFilename("   "))
        assertEquals("download.bin", WebViewDownloadPolicy.sanitizeDownloadFilename("..."))
        val dotSanitized = WebViewDownloadPolicy.sanitizeDownloadFilename(".hidden")
        assertFalse(dotSanitized.startsWith("."))
        assertTrue(dotSanitized.isNotBlank() && dotSanitized.length <= 200)

        val longSanitized = WebViewDownloadPolicy.sanitizeDownloadFilename("x".repeat(250) + ".pdf")
        assertTrue("Long filename must clamp <= 200", longSanitized.length <= 200)
        assertTrue("Long filename must preserve extension", longSanitized.endsWith(".pdf"))

        // 5. normalizeContentTypeToMime & resolveDownloadMetadata
        assertEquals(
            "text/plain",
            WebViewDownloadPolicy.normalizeContentTypeToMime("Text/Plain; charset=utf-8"),
        )
        assertEquals(
            "application/json",
            WebViewDownloadPolicy.normalizeContentTypeToMime("  APPLICATION/JSON ; charset=UTF-8 "),
        )
        assertNull(WebViewDownloadPolicy.normalizeContentTypeToMime("*/*"))
        assertNull(WebViewDownloadPolicy.normalizeContentTypeToMime("text/*"))
        assertNull(WebViewDownloadPolicy.normalizeContentTypeToMime("invalid-mime"))
        assertNull(WebViewDownloadPolicy.normalizeContentTypeToMime("text/plain\r\nX-Inject: 1"))

        val metaFromDisposition = WebViewDownloadPolicy.resolveDownloadMetadata(
            url = "http://127.0.0.1:18765/vscode-remote-resource?path=/workspace/ignored.bin",
            contentDisposition = """attachment; filename*=UTF-8''notes%20final.md""",
            rawMimeType = null,
            suggestedName = "fallback.txt",
        )
        assertEquals("notes final.md", metaFromDisposition.displayName)
        assertEquals("text/markdown", metaFromDisposition.mimeType)

        val metaFromSuggested = WebViewDownloadPolicy.resolveDownloadMetadata(
            url = "blob:http://127.0.0.1:18765/550e8400-e29b-41d4-a716-446655440000",
            contentDisposition = null,
            rawMimeType = "text/csv; charset=utf-8",
            suggestedName = "metrics.csv",
        )
        assertEquals("metrics.csv", metaFromSuggested.displayName)
        assertEquals("text/csv", metaFromSuggested.mimeType)

        val metaFallbackMime = WebViewDownloadPolicy.resolveDownloadMetadata(
            url = "http://127.0.0.1:18765/download/blob.unknownext",
            contentDisposition = null,
            rawMimeType = "*/*",
            suggestedName = null,
        )
        assertEquals("application/octet-stream", metaFallbackMime.mimeType)
        assertTrue(metaFallbackMime.displayName.isNotBlank())

        // 6. buildEditorDownloadHookScript(nonce) & parseBlobBridgeResponse
        val nonce = "TestNonce987654"
        val script = WebViewDownloadPolicy.buildEditorDownloadHookScript(nonce)
        assertTrue("Hook script must key on __kucodeDl_<nonce>", script.contains("__kucodeDl_$nonce"))
        assertTrue("Hook script must use Object.defineProperty", script.contains("Object.defineProperty"))
        assertTrue("Hook script must hook createObjectURL", script.contains("createObjectURL"))
        assertTrue("Hook script must hook revokeObjectURL", script.contains("revokeObjectURL"))
        assertTrue("Hook script must hook HTMLAnchorElement.prototype.click", script.contains("HTMLAnchorElement"))
        assertTrue("Hook script must expose start/poll/finish", script.contains("start") && script.contains("poll") && script.contains("finish"))

        val readyRaw = JSONObject.quote(
            """{"ok":true,"status":"ready","readId":"read-1","suggestedName":"export.json","mimeType":"application/json","totalBytes":42,"done":false}""",
        )
        val ready = WebViewDownloadPolicy.parseBlobBridgeResponse(readyRaw)
        assertTrue(ready.ok)
        assertEquals("ready", ready.status)
        assertEquals("read-1", ready.readId)
        assertEquals("export.json", ready.suggestedName)
        assertEquals("application/json", ready.mimeType)
        assertEquals(42L, ready.totalBytes)
        assertFalse(ready.done)

        val chunkRaw = JSONObject.quote(
            """{"ok":true,"status":"chunk","readId":"read-1","chunkBase64":"SGVsbG8=","done":true}""",
        )
        val chunk = WebViewDownloadPolicy.parseBlobBridgeResponse(chunkRaw)
        assertTrue(chunk.ok)
        assertEquals("chunk", chunk.status)
        assertTrue(chunk.done)
        assertEquals("Hello", String(Base64.getDecoder().decode(chunk.chunkBase64!!), Charsets.UTF_8))

        val errRaw = JSONObject.quote("""{"ok":false,"status":"error","errorCode":"TOO_LARGE"}""")
        val err = WebViewDownloadPolicy.parseBlobBridgeResponse(errRaw)
        assertFalse(err.ok)
        assertEquals("error", err.status)
        assertEquals("TOO_LARGE", err.errorCode)

        for (badBridgeResp in listOf(null, "", "null", "\"not-json\"", "{bad")) {
            val parsedBad = WebViewDownloadPolicy.parseBlobBridgeResponse(badBridgeResp)
            assertFalse("Malformed bridge response '$badBridgeResp' must yield ok=false", parsedBad.ok)
        }

        // Verify MainActivity.kt configures WebView.setDownloadListener and uses WebViewDownloadPolicy
        val mainActivity = locateRepoFile("android/app/src/main/java/dev/koduki/kucode/MainActivity.kt").readText(Charsets.UTF_8)
        assertTrue("MainActivity.kt must wire setDownloadListener", mainActivity.contains("setDownloadListener"))
        assertTrue("MainActivity.kt must integrate WebViewDownloadPolicy", mainActivity.contains("WebViewDownloadPolicy"))
    }
}
