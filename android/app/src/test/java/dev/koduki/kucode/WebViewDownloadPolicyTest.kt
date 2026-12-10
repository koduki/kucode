package dev.koduki.kucode

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class WebViewDownloadPolicyTest {

    @Test
    fun classifyDownloadUrl_enforcesLoopbackPortSchemeAndNoUserInfo() {
        val blob127 = WebViewDownloadPolicy.classifyDownloadUrl(
            "blob:http://127.0.0.1:43210/11111111-2222-3333-4444-555555555555",
            43210,
        )
        assertNotNull(blob127)
        assertEquals(WebViewDownloadPolicy.DownloadSourceKind.BLOB, blob127!!.kind)
        assertEquals(WebViewDownloadPolicy.MAX_BLOB_DOWNLOAD_BYTES, blob127.maxBytes)

        val blobLocal = WebViewDownloadPolicy.classifyDownloadUrl(
            "blob:http://localhost:43210/abcdef",
            43210,
        )
        assertNotNull(blobLocal)
        assertEquals(WebViewDownloadPolicy.DownloadSourceKind.BLOB, blobLocal!!.kind)

        val http127 = WebViewDownloadPolicy.classifyDownloadUrl(
            "http://127.0.0.1:43210/vscode-remote-resource?path=/workspace/out.zip",
            43210,
        )
        assertNotNull(http127)
        assertEquals(WebViewDownloadPolicy.DownloadSourceKind.HTTP_LOOPBACK, http127!!.kind)
        assertEquals(WebViewDownloadPolicy.MAX_HTTP_DOWNLOAD_BYTES, http127.maxBytes)

        val httpLocal = WebViewDownloadPolicy.classifyDownloadUrl(
            "http://localhost:43210/download/a.txt",
            43210,
        )
        assertNotNull(httpLocal)
        assertEquals(WebViewDownloadPolicy.DownloadSourceKind.HTTP_LOOPBACK, httpLocal!!.kind)

        val rejected = listOf(
            null,
            "",
            "   ",
            "file:///etc/passwd",
            "content://media/external/downloads/1",
            "javascript:alert(1)",
            "data:text/plain,hello",
            "https://127.0.0.1:43210/file.zip",
            "https://example.com/file.zip",
            "http://127.0.0.1:43211/file.zip",
            "http://127.0.0.1/file.zip",
            "http://[::1]:43210/file.zip",
            "http://user:pass@127.0.0.1:43210/file.zip",
            "http://@127.0.0.1:43210/file.zip",
            "blob:https://127.0.0.1:43210/uuid",
            "blob:http://127.0.0.1:43211/uuid",
            "blob:http://127.0.0.1:43210",
            "blob:http://127.0.0.1:43210/",
            "blob:http://user@127.0.0.1:43210/uuid",
            "blob:null/uuid",
            "http://127.0.0.1:43210/a\nb",
        )
        for (url in rejected) {
            assertNull("Expected rejection for $url", WebViewDownloadPolicy.classifyDownloadUrl(url, 43210))
        }
        assertNull(WebViewDownloadPolicy.classifyDownloadUrl("http://127.0.0.1:43210/a", 0))
        assertNull(WebViewDownloadPolicy.classifyDownloadUrl("blob:http://127.0.0.1:43210/a", -5))
    }

    @Test
    fun parseContentDispositionFilename_handlesRfc5987QuotedUnquotedAndPlusLiteral() {
        assertEquals(
            "日本語 c++ report.txt",
            WebViewDownloadPolicy.parseContentDispositionFilename(
                """attachment; filename="fallback;name.txt"; filename*=UTF-8'ja'%E6%97%A5%E6%9C%AC%E8%AA%9E%20c++%20report.txt""",
            ),
        )
        assertEquals(
            "semi;colon\"quote.csv",
            WebViewDownloadPolicy.parseContentDispositionFilename(
                """attachment; filename="semi;colon\"quote.csv"""",
            ),
        )
        assertEquals(
            "plain.log",
            WebViewDownloadPolicy.parseContentDispositionFilename("attachment; filename=plain.log"),
        )
        assertNull(WebViewDownloadPolicy.parseContentDispositionFilename("inline"))
        assertNull(WebViewDownloadPolicy.parseContentDispositionFilename("attachment; filename=\"\""))
        assertNull(WebViewDownloadPolicy.parseContentDispositionFilename(null))
    }

    @Test
    fun sanitizeDownloadFilename_stripsTraversalControlCharsAndClampsLength() {
        assertEquals("passwd", WebViewDownloadPolicy.sanitizeDownloadFilename("../../etc/passwd"))
        assertEquals("my_bad_file_.txt", WebViewDownloadPolicy.sanitizeDownloadFilename("C:\\tmp\\my:bad*file?.txt"))
        assertEquals("download.bin", WebViewDownloadPolicy.sanitizeDownloadFilename(null))
        assertEquals("download.bin", WebViewDownloadPolicy.sanitizeDownloadFilename(""))
        assertEquals("download.bin", WebViewDownloadPolicy.sanitizeDownloadFilename("..."))
        assertEquals("download.bin", WebViewDownloadPolicy.sanitizeDownloadFilename("dir/"))
        assertEquals("secret", WebViewDownloadPolicy.sanitizeDownloadFilename(" .secret"))
        val clamped = WebViewDownloadPolicy.sanitizeDownloadFilename("a".repeat(250) + ".tar.gz")
        assertEquals(200, clamped.length)
        assertTrue(clamped.endsWith(".gz"))
    }

    @Test
    fun normalizeContentTypeToMime_and_resolveDownloadMetadata_enforceStrictMimeAndPrecedence() {
        assertEquals("text/plain", WebViewDownloadPolicy.normalizeContentTypeToMime("Text/Plain; charset=utf-8"))
        assertEquals("application/json", WebViewDownloadPolicy.normalizeContentTypeToMime(" application/json ; v=1 "))
        assertNull(WebViewDownloadPolicy.normalizeContentTypeToMime(null))
        assertNull(WebViewDownloadPolicy.normalizeContentTypeToMime("   "))
        assertNull(WebViewDownloadPolicy.normalizeContentTypeToMime("*/*"))
        assertNull(WebViewDownloadPolicy.normalizeContentTypeToMime("text/*"))
        assertNull(WebViewDownloadPolicy.normalizeContentTypeToMime("not-a-mime"))
        assertNull(WebViewDownloadPolicy.normalizeContentTypeToMime("text/plain\r\nEvil: 1"))

        val fromHeader = WebViewDownloadPolicy.resolveDownloadMetadata(
            url = "http://127.0.0.1:18765/download/ignored.bin",
            contentDisposition = """attachment; filename*=UTF-8''..%2F..%2Fmy%20notes.md""",
            rawMimeType = null,
            suggestedName = "other.txt",
        )
        assertEquals("my notes.md", fromHeader.displayName)
        assertEquals("text/markdown", fromHeader.mimeType)

        val fromSuggested = WebViewDownloadPolicy.resolveDownloadMetadata(
            url = "blob:http://127.0.0.1:18765/550e8400-e29b-41d4-a716-446655440000",
            contentDisposition = null,
            rawMimeType = "application/octet-stream",
            suggestedName = "data.json",
        )
        assertEquals("data.json", fromSuggested.displayName)
        assertEquals("application/json", fromSuggested.mimeType)

        val blobDefaultFallback = WebViewDownloadPolicy.resolveDownloadMetadata(
            url = "blob:http://127.0.0.1:18765/550e8400-e29b-41d4-a716-446655440000",
            contentDisposition = null,
            rawMimeType = "*/*",
            suggestedName = null,
        )
        assertEquals("download.bin", blobDefaultFallback.displayName)
        assertEquals("application/octet-stream", blobDefaultFallback.mimeType)

        val httpUrlFallback = WebViewDownloadPolicy.resolveDownloadMetadata(
            url = "http://127.0.0.1:18765/files/report%20v2.pdf?tkn=secret123#frag",
            contentDisposition = null,
            rawMimeType = null,
            suggestedName = null,
        )
        assertEquals("report v2.pdf", httpUrlFallback.displayName)
        assertEquals("application/pdf", httpUrlFallback.mimeType)
    }

    @Test
    fun buildEditorDownloadHookScript_and_parseBlobBridgeResponse_matchBridgeContract() {
        val nonce = "Nonce-Abc_123"
        val script = WebViewDownloadPolicy.buildEditorDownloadHookScript(nonce)
        assertTrue(script.contains("__kucodeDl_$nonce"))
        assertTrue(script.contains("Object.defineProperty"))
        assertTrue(script.contains("enumerable: false"))
        assertTrue(script.contains("__kucodeBlobShimInstalled"))
        assertTrue(script.contains("URL.createObjectURL"))
        assertTrue(script.contains("URL.revokeObjectURL"))
        assertTrue(script.contains("HTMLAnchorElement.prototype.click"))
        assertTrue(script.contains("start:") && script.contains("poll:") && script.contains("finish:"))

        val ready = WebViewDownloadPolicy.parseBlobBridgeResponse(
            JSONObject.quote("""{"ok":true,"status":"ready","readId":"r_1","suggestedName":null,"mimeType":"text/plain","totalBytes":10,"done":false}"""),
        )
        assertTrue(ready.ok)
        assertEquals("ready", ready.status)
        assertEquals("r_1", ready.readId)
        assertNull(ready.suggestedName)
        assertEquals("text/plain", ready.mimeType)
        assertEquals(10L, ready.totalBytes)
        assertFalse(ready.done)

        val emptyChunk = WebViewDownloadPolicy.parseBlobBridgeResponse(
            JSONObject.quote("""{"ok":true,"status":"chunk","readId":"r_1","chunkBase64":"","done":true}"""),
        )
        assertTrue(emptyChunk.ok)
        assertEquals("", emptyChunk.chunkBase64)
        assertTrue(emptyChunk.done)

        val directObj = WebViewDownloadPolicy.parseBlobBridgeResponse(
            """{"ok":true,"status":"chunk","readId":"r_2","chunkBase64":"SGk=","done":true}""",
        )
        assertTrue(directObj.ok)
        assertEquals("Hi", String(Base64.getDecoder().decode(directObj.chunkBase64!!), Charsets.UTF_8))

        for (bad in listOf(null, "", "   ", "null", "undefined", "\"\"", "\"not-json\"", "{bad", "[]")) {
            val res = WebViewDownloadPolicy.parseBlobBridgeResponse(bad)
            assertFalse("Expected ok=false for '$bad'", res.ok)
            assertEquals("error", res.status)
        }
    }
}
