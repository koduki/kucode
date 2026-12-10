package dev.koduki.kucode

import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayOutputStream
import java.net.URI
import java.nio.charset.Charset
import java.util.Locale

/**
 * Pure-JVM policy for WebView editor download URL confinement, RFC 5987 Content-Disposition
 * parsing, download filename/MIME normalization, and nonce-gated Blob hook/bridge parsing.
 */
internal object WebViewDownloadPolicy {

    const val MAX_BLOB_DOWNLOAD_BYTES: Long = 33_554_432L
    const val MAX_HTTP_DOWNLOAD_BYTES: Long = 268_435_456L
    const val BLOB_CHUNK_BYTES: Int = 262_144

    private const val DEFAULT_DOWNLOAD_FILENAME = "download.bin"
    private const val MAX_MIME_LENGTH = 127
    private val STRICT_MIME_REGEX = Regex("^[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+$")

    enum class DownloadSourceKind {
        BLOB,
        HTTP_LOOPBACK,
    }

    data class DownloadTarget(
        val kind: DownloadSourceKind,
        val url: String,
        val maxBytes: Long,
    )

    data class DownloadMetadata(
        val displayName: String,
        val mimeType: String,
    )

    data class BlobBridgeResponse(
        val ok: Boolean,
        val status: String,
        val readId: String? = null,
        val suggestedName: String? = null,
        val mimeType: String? = null,
        val totalBytes: Long = -1L,
        val chunkBase64: String? = null,
        val done: Boolean = false,
        val errorCode: String? = null,
    )

    fun classifyDownloadUrl(rawUrl: String?, editorServerPort: Int): DownloadTarget? {
        if (editorServerPort <= 0 || rawUrl.isNullOrBlank()) return null
        val trimmed = rawUrl.trim()
        if (trimmed.any { it.code < 0x20 || it.code == 0x7F }) return null

        if (trimmed.startsWith("blob:", ignoreCase = true)) {
            val inner = trimmed.substring(5)
            val uri = parseStrictLoopbackHttpUri(inner, editorServerPort) ?: return null
            val rawPath = uri.rawPath.orEmpty()
            if (rawPath.length <= 1 || !rawPath.startsWith("/")) return null
            return DownloadTarget(
                kind = DownloadSourceKind.BLOB,
                url = trimmed,
                maxBytes = MAX_BLOB_DOWNLOAD_BYTES,
            )
        }

        parseStrictLoopbackHttpUri(trimmed, editorServerPort) ?: return null
        return DownloadTarget(
            kind = DownloadSourceKind.HTTP_LOOPBACK,
            url = trimmed,
            maxBytes = MAX_HTTP_DOWNLOAD_BYTES,
        )
    }

    fun parseContentDispositionFilename(contentDisposition: String?): String? {
        if (contentDisposition.isNullOrBlank()) return null
        val parts = splitContentDispositionParams(contentDisposition)
        var extFilename: String? = null
        var plainFilename: String? = null

        for (part in parts) {
            val eqIdx = part.indexOf('=')
            if (eqIdx <= 0) continue
            val name = part.substring(0, eqIdx).trim().lowercase(Locale.US)
            val rawVal = part.substring(eqIdx + 1).trim()
            if (name == "filename*") {
                val decoded = decodeRfc5987ExtValue(rawVal)
                if (!decoded.isNullOrEmpty()) {
                    extFilename = decoded
                }
            } else if (name == "filename" && plainFilename == null) {
                val unquoted = unquoteDispositionValue(rawVal)
                if (unquoted.isNotEmpty()) {
                    plainFilename = unquoted
                }
            }
        }
        return extFilename ?: plainFilename
    }

    fun sanitizeDownloadFilename(rawName: String?): String {
        if (rawName.isNullOrBlank()) return DEFAULT_DOWNLOAD_FILENAME
        val lastSlash = rawName.lastIndexOfAny(charArrayOf('/', '\\'))
        val leaf = if (lastSlash >= 0) rawName.substring(lastSlash + 1) else rawName
        if (leaf.isBlank()) return DEFAULT_DOWNLOAD_FILENAME
        return WorkspaceFileTransferPolicy.sanitizeDerivedDisplayName(leaf, DEFAULT_DOWNLOAD_FILENAME)
    }

    fun normalizeContentTypeToMime(rawContentType: String?): String? {
        if (rawContentType.isNullOrBlank()) return null
        if (rawContentType.any { it == '\r' || it == '\n' || it == '\u0000' }) return null
        val mediaType = rawContentType.substringBefore(';').trim()
        if (mediaType.isEmpty() ||
            mediaType.length > MAX_MIME_LENGTH ||
            !STRICT_MIME_REGEX.matches(mediaType)
        ) {
            return null
        }
        return mediaType.lowercase(Locale.US)
    }

    fun resolveDownloadMetadata(
        url: String,
        contentDisposition: String?,
        rawMimeType: String?,
        suggestedName: String? = null,
        platformLookup: (String) -> String? = { null },
    ): DownloadMetadata {
        val rawNameCandidate = parseContentDispositionFilename(contentDisposition)?.takeIf { it.isNotBlank() }
            ?: suggestedName?.takeIf { it.isNotBlank() }
            ?: extractHttpUrlFilenameFallback(url)
        val displayName = sanitizeDownloadFilename(rawNameCandidate)

        val normalizedMime = normalizeContentTypeToMime(rawMimeType)
        val mimeType = if (normalizedMime != null && normalizedMime != "application/octet-stream") {
            normalizedMime
        } else {
            WorkspaceFileTransferPolicy.validateOrDeriveMimeType(
                explicitMime = null,
                displayName = displayName,
                platformLookup = platformLookup,
            )
        }
        return DownloadMetadata(displayName = displayName, mimeType = mimeType)
    }

    fun buildEditorDownloadHookScript(nonce: String): String {
        require(nonce.isNotBlank() && nonce.length <= 128) { "Invalid download hook nonce" }
        val keyJson = JSONObject.quote("__kucodeDl_$nonce")
        return """
(function() {
  var bridgeKey = $keyJson;
  if (Object.prototype.hasOwnProperty.call(window, bridgeKey)) {
    return;
  }
  var storeSym = Symbol.for('__kucodeDlStore_v1');
  var store = window[storeSym];
  if (!store) {
    var MAX_BLOB_BYTES = $MAX_BLOB_DOWNLOAD_BYTES;
    var CHUNK_BYTES = $BLOB_CHUNK_BYTES;
    var MAX_ENTRIES = 16;
    var MAX_TOTAL_BYTES = 67108864;
    var REVOKE_GRACE_MS = 15000;
    var MAX_SUGGESTED_NAMES = 32;
    store = {
      entries: new Map(),
      suggestedNames: new Map(),
      reads: new Map(),
      totalRetainedBytes: 0,
      nextReadId: 0
    };
    Object.defineProperty(window, storeSym, {
      value: store,
      configurable: false,
      enumerable: false,
      writable: false
    });

    function evictEntry(url) {
      var entry = store.entries.get(url);
      if (!entry) return false;
      if (entry.activeReads > 0) return false;
      if (entry.revokeTimer) {
        clearTimeout(entry.revokeTimer);
        entry.revokeTimer = null;
      }
      store.entries.delete(url);
      store.suggestedNames.delete(url);
      if (!entry.tooLarge) {
        store.totalRetainedBytes = Math.max(0, store.totalRetainedBytes - entry.size);
      }
      return true;
    }

    function ensureBudgetFor(byteSize) {
      for (var iter = store.entries.entries(); ;) {
        var next = iter.next();
        if (next.done) break;
        if (store.entries.size < MAX_ENTRIES && (store.totalRetainedBytes + byteSize) <= MAX_TOTAL_BYTES) {
          break;
        }
        evictEntry(next.value[0]);
      }
      return store.entries.size < MAX_ENTRIES && (store.totalRetainedBytes + byteSize) <= MAX_TOTAL_BYTES;
    }

    function recordSuggestedName(url, name) {
      if (typeof url !== 'string' || url.indexOf('blob:') !== 0) return;
      if (typeof name !== 'string' || !name) return;
      if (store.suggestedNames.size >= MAX_SUGGESTED_NAMES) {
        var firstKey = store.suggestedNames.keys().next().value;
        if (firstKey !== undefined) store.suggestedNames.delete(firstKey);
      }
      store.suggestedNames.set(url, name);
    }

    var origCreateObjectURL = URL.createObjectURL;
    var origRevokeObjectURL = URL.revokeObjectURL;
    var origAnchorClick = typeof HTMLAnchorElement !== 'undefined' ? HTMLAnchorElement.prototype.click : null;

    URL.createObjectURL = function(obj) {
      var url = origCreateObjectURL.call(URL, obj);
      try {
        if (typeof url === 'string' && url.indexOf('blob:') === 0 && obj && typeof obj.size === 'number' && typeof obj.slice === 'function') {
          if (obj.size > MAX_BLOB_BYTES) {
            if (store.entries.size >= MAX_ENTRIES) {
              ensureBudgetFor(0);
            }
            if (store.entries.size < MAX_ENTRIES) {
              store.entries.set(url, {
                blob: null,
                size: obj.size,
                type: typeof obj.type === 'string' ? obj.type : '',
                tooLarge: true,
                activeReads: 0,
                revoked: false,
                revokedExpired: false,
                revokeTimer: null
              });
            }
          } else if (ensureBudgetFor(obj.size)) {
            store.entries.set(url, {
              blob: obj,
              size: obj.size,
              type: typeof obj.type === 'string' ? obj.type : '',
              tooLarge: false,
              activeReads: 0,
              revoked: false,
              revokedExpired: false,
              revokeTimer: null
            });
            store.totalRetainedBytes += obj.size;
          }
        }
      } catch (_ignored) {}
      return url;
    };

    URL.revokeObjectURL = function(url) {
      try {
        var entry = typeof url === 'string' ? store.entries.get(url) : null;
        if (entry && !entry.revoked) {
          entry.revoked = true;
          entry.revokeTimer = setTimeout(function() {
            entry.revokeTimer = null;
            entry.revokedExpired = true;
            if (entry.activeReads === 0) {
              evictEntry(url);
            }
          }, REVOKE_GRACE_MS);
        }
      } catch (_ignored) {}
      return origRevokeObjectURL.call(URL, url);
    };

    if (origAnchorClick) {
      HTMLAnchorElement.prototype.click = function() {
        try {
          if (this && typeof this.href === 'string' && this.href.indexOf('blob:') === 0) {
            var dl = typeof this.download === 'string' ? this.download : (this.getAttribute ? this.getAttribute('download') : '');
            if (dl) recordSuggestedName(this.href, String(dl));
          }
        } catch (_ignored) {}
        return origAnchorClick.apply(this, arguments);
      };
    }

    if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
      document.addEventListener('click', function(ev) {
        try {
          var target = ev && ev.target;
          var anchor = target && typeof target.closest === 'function' ? target.closest('a[href]') : null;
          if (anchor && typeof anchor.href === 'string' && anchor.href.indexOf('blob:') === 0) {
            var dl = typeof anchor.download === 'string' ? anchor.download : (anchor.getAttribute ? anchor.getAttribute('download') : '');
            if (dl) recordSuggestedName(anchor.href, String(dl));
          }
        } catch (_ignored) {}
      }, true);
    }

    if (!Object.prototype.hasOwnProperty.call(window, '__kucodeBlobShimInstalled')) {
      Object.defineProperty(window, '__kucodeBlobShimInstalled', {
        value: true,
        configurable: false,
        enumerable: false,
        writable: false
      });
    }
  }

  function arrayBufferToBase64(buf) {
    var bytes = new Uint8Array(buf);
    var parts = [];
    for (var i = 0; i < bytes.length; i += 8192) {
      var end = Math.min(i + 8192, bytes.length);
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, end)));
    }
    return btoa(parts.join(''));
  }

  var api = {
    start: function(url) {
      if (typeof url !== 'string' || !url) {
        return JSON.stringify({ ok: false, status: 'error', errorCode: 'INVALID_URL' });
      }
      var entry = store.entries.get(url);
      if (!entry) {
        return JSON.stringify({ ok: false, status: 'error', errorCode: 'BLOB_NOT_FOUND' });
      }
      if (entry.tooLarge || !entry.blob || entry.blob.size > $MAX_BLOB_DOWNLOAD_BYTES) {
        return JSON.stringify({ ok: false, status: 'error', errorCode: 'TOO_LARGE' });
      }
      var readId = 'r_' + (++store.nextReadId);
      entry.activeReads += 1;
      var suggested = store.suggestedNames.get(url) || null;
      store.reads.set(readId, {
        url: url,
        entry: entry,
        totalBytes: entry.blob.size,
        chunkOffset: -1,
        chunkStatus: 'idle',
        chunkBase64: null,
        chunkError: null
      });
      return JSON.stringify({
        ok: true,
        status: 'ready',
        readId: readId,
        suggestedName: suggested,
        mimeType: entry.type || null,
        totalBytes: entry.blob.size,
        done: entry.blob.size === 0
      });
    },
    poll: function(readId, offset) {
      var read = typeof readId === 'string' ? store.reads.get(readId) : null;
      if (!read) {
        return JSON.stringify({ ok: false, status: 'error', errorCode: 'READ_NOT_FOUND' });
      }
      if (typeof offset !== 'number' || offset < 0 || offset > read.totalBytes || Math.floor(offset) !== offset) {
        return JSON.stringify({ ok: false, status: 'error', readId: readId, errorCode: 'INVALID_OFFSET' });
      }
      if (offset === read.totalBytes) {
        return JSON.stringify({ ok: true, status: 'chunk', readId: readId, totalBytes: read.totalBytes, chunkBase64: '', done: true });
      }
      if (read.chunkOffset === offset) {
        if (read.chunkStatus === 'pending') {
          return JSON.stringify({ ok: true, status: 'pending', readId: readId, totalBytes: read.totalBytes, done: false });
        }
        if (read.chunkStatus === 'ready') {
          var b64 = read.chunkBase64;
          var end = Math.min(offset + $BLOB_CHUNK_BYTES, read.totalBytes);
          var isDone = end >= read.totalBytes;
          read.chunkBase64 = null;
          read.chunkOffset = -1;
          read.chunkStatus = 'idle';
          return JSON.stringify({ ok: true, status: 'chunk', readId: readId, totalBytes: read.totalBytes, chunkBase64: b64, done: isDone });
        }
        return JSON.stringify({ ok: false, status: 'error', readId: readId, errorCode: read.chunkError || 'READ_FAILED' });
      }

      var end = Math.min(offset + $BLOB_CHUNK_BYTES, read.totalBytes);
      read.chunkOffset = offset;
      read.chunkStatus = 'pending';
      read.chunkBase64 = null;
      read.chunkError = null;
      var slice = read.entry.blob.slice(offset, end);

      function onBuffer(buf) {
        if (!store.reads.has(readId) || read.chunkOffset !== offset) return;
        try {
          read.chunkBase64 = arrayBufferToBase64(buf);
          read.chunkStatus = 'ready';
        } catch (_encErr) {
          read.chunkError = 'ENCODE_FAILED';
          read.chunkStatus = 'error';
        }
      }

      function onFail() {
        if (!store.reads.has(readId) || read.chunkOffset !== offset) return;
        read.chunkError = 'SLICE_READ_FAILED';
        read.chunkStatus = 'error';
      }

      try {
        if (typeof slice.arrayBuffer === 'function') {
          slice.arrayBuffer().then(onBuffer, onFail);
        } else {
          var reader = new FileReader();
          reader.onload = function() { onBuffer(reader.result); };
          reader.onerror = onFail;
          reader.readAsArrayBuffer(slice);
        }
      } catch (_sliceErr) {
        onFail();
        return JSON.stringify({ ok: false, status: 'error', readId: readId, errorCode: read.chunkError || 'SLICE_READ_FAILED' });
      }
      return JSON.stringify({ ok: true, status: 'pending', readId: readId, totalBytes: read.totalBytes, done: false });
    },
    finish: function(readId) {
      var read = typeof readId === 'string' ? store.reads.get(readId) : null;
      if (read) {
        store.reads.delete(readId);
        read.chunkBase64 = null;
        read.entry.activeReads = Math.max(0, read.entry.activeReads - 1);
        if (read.entry.revokedExpired && read.entry.activeReads === 0) {
          if (read.entry.revokeTimer) {
            clearTimeout(read.entry.revokeTimer);
            read.entry.revokeTimer = null;
          }
          store.entries.delete(read.url);
          store.suggestedNames.delete(read.url);
          if (!read.entry.tooLarge) {
            store.totalRetainedBytes = Math.max(0, store.totalRetainedBytes - read.entry.size);
          }
        }
      }
      return JSON.stringify({ ok: true, status: 'finished', readId: typeof readId === 'string' ? readId : null });
    }
  };

  Object.defineProperty(window, bridgeKey, {
    value: api,
    configurable: false,
    enumerable: false,
    writable: false
  });
})();
        """.trimIndent()
    }

    fun parseBlobBridgeResponse(rawEvaluateResult: String?): BlobBridgeResponse {
        val trimmed = rawEvaluateResult?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed == "null" || trimmed == "undefined") {
            return BlobBridgeResponse(ok = false, status = "error", errorCode = "EMPTY_RESPONSE")
        }
        val jsonText = if (trimmed.startsWith("\"")) {
            runCatching { JSONTokener(trimmed).nextValue() as? String }.getOrNull()?.trim().orEmpty()
        } else {
            trimmed
        }
        if (!jsonText.startsWith("{")) {
            return BlobBridgeResponse(ok = false, status = "error", errorCode = "MALFORMED_RESPONSE")
        }
        return try {
            val obj = JSONObject(jsonText)
            val ok = (obj.opt("ok") as? Boolean) ?: false
            val status = optNonEmptyString(obj, "status") ?: if (ok) "ok" else "error"
            val totalBytes = if (obj.has("totalBytes") && !obj.isNull("totalBytes")) {
                (obj.opt("totalBytes") as? Number)?.toLong() ?: -1L
            } else {
                -1L
            }
            val chunkBase64 = if (obj.has("chunkBase64") && !obj.isNull("chunkBase64")) {
                obj.opt("chunkBase64") as? String
            } else {
                null
            }
            BlobBridgeResponse(
                ok = ok,
                status = status,
                readId = optNonEmptyString(obj, "readId"),
                suggestedName = optNonEmptyString(obj, "suggestedName"),
                mimeType = optNonEmptyString(obj, "mimeType"),
                totalBytes = totalBytes,
                chunkBase64 = chunkBase64,
                done = (obj.opt("done") as? Boolean) ?: false,
                errorCode = optNonEmptyString(obj, "errorCode"),
            )
        } catch (_: Exception) {
            BlobBridgeResponse(ok = false, status = "error", errorCode = "INVALID_JSON")
        }
    }

    private fun parseStrictLoopbackHttpUri(candidate: String, editorServerPort: Int): URI? {
        if (candidate.any { it.code < 0x20 || it.code == 0x7F }) return null
        val uri = runCatching { URI(candidate) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
        if (scheme != "http") return null
        if (uri.rawUserInfo != null) return null
        val host = uri.host?.lowercase(Locale.US) ?: return null
        if (host != "127.0.0.1" && host != "localhost") return null
        if (uri.port != editorServerPort) return null
        val rawAuthority = uri.rawAuthority?.lowercase(Locale.US) ?: return null
        if (rawAuthority != "$host:$editorServerPort") return null
        return uri
    }

    private fun splitContentDispositionParams(header: String): List<String> {
        val result = mutableListOf<String>()
        val current = StringBuilder()
        var inQuotes = false
        var escaped = false
        for (ch in header) {
            if (escaped) {
                current.append(ch)
                escaped = false
            } else if (inQuotes) {
                if (ch == '\\') {
                    current.append(ch)
                    escaped = true
                } else if (ch == '"') {
                    current.append(ch)
                    inQuotes = false
                } else {
                    current.append(ch)
                }
            } else {
                when (ch) {
                    '"' -> {
                        current.append(ch)
                        inQuotes = true
                    }
                    ';' -> {
                        result.add(current.toString())
                        current.setLength(0)
                    }
                    else -> current.append(ch)
                }
            }
        }
        if (current.isNotEmpty()) {
            result.add(current.toString())
        }
        return result
    }

    private fun decodeRfc5987ExtValue(rawValue: String): String? {
        val stripped = if (rawValue.length >= 2 && rawValue.startsWith("\"") && rawValue.endsWith("\"")) {
            rawValue.substring(1, rawValue.length - 1)
        } else {
            rawValue
        }
        val firstQuote = stripped.indexOf('\'')
        if (firstQuote < 0) return null
        val secondQuote = stripped.indexOf('\'', firstQuote + 1)
        if (secondQuote < 0) return null
        val charsetName = stripped.substring(0, firstQuote).trim()
        val encoded = stripped.substring(secondQuote + 1)
        if (encoded.isEmpty()) return null
        val charset = when (charsetName.lowercase(Locale.US)) {
            "", "utf-8", "utf8" -> Charsets.UTF_8
            "iso-8859-1", "latin1" -> Charsets.ISO_8859_1
            else -> runCatching { Charset.forName(charsetName) }.getOrDefault(Charsets.UTF_8)
        }
        return percentDecode(encoded, charset)
    }

    private fun unquoteDispositionValue(rawValue: String): String {
        if (rawValue.length >= 2 && rawValue.startsWith("\"") && rawValue.endsWith("\"")) {
            val inner = rawValue.substring(1, rawValue.length - 1)
            val sb = StringBuilder(inner.length)
            var escaped = false
            for (ch in inner) {
                if (escaped) {
                    sb.append(ch)
                    escaped = false
                } else if (ch == '\\') {
                    escaped = true
                } else {
                    sb.append(ch)
                }
            }
            if (escaped) sb.append('\\')
            return sb.toString()
        }
        return rawValue
    }

    private fun percentDecode(input: String, charset: Charset): String {
        val bytes = ByteArrayOutputStream(input.length)
        var idx = 0
        while (idx < input.length) {
            val ch = input[idx]
            if (ch == '%' && idx + 2 < input.length) {
                val hi = Character.digit(input[idx + 1], 16)
                val lo = Character.digit(input[idx + 2], 16)
                if (hi >= 0 && lo >= 0) {
                    bytes.write((hi shl 4) or lo)
                    idx += 3
                    continue
                }
            }
            val encodedChar = ch.toString().toByteArray(charset)
            bytes.write(encodedChar, 0, encodedChar.size)
            idx += 1
        }
        return bytes.toString(charset.name())
    }

    private fun extractHttpUrlFilenameFallback(url: String): String? {
        val trimmed = url.trim()
        if (trimmed.isEmpty() || trimmed.startsWith("blob:", ignoreCase = true)) return null
        val rawPath = runCatching { URI(trimmed).rawPath }.getOrNull()
            ?: trimmed.substringBefore('#').substringBefore('?').substringAfter("://", "").substringAfter('/', "")
        if (rawPath.isBlank()) return null
        val trimmedPath = rawPath.trimEnd('/')
        if (trimmedPath.isEmpty()) return null
        val lastSegment = trimmedPath.substringAfterLast('/')
        if (lastSegment.isEmpty() || lastSegment == "." || lastSegment == "..") return null
        return percentDecode(lastSegment, Charsets.UTF_8)
    }

    private fun optNonEmptyString(obj: JSONObject, key: String): String? {
        if (!obj.has(key) || obj.isNull(key)) return null
        return (obj.opt(key) as? String)?.takeIf { it.isNotEmpty() }
    }
}
