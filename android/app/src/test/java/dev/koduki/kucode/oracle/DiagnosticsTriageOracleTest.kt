package dev.koduki.kucode.oracle

import dev.koduki.kucode.LocalDiagnosticsServer
import dev.koduki.kucode.LogRedactor
import dev.koduki.kucode.PosixRuntimeConfig
import dev.koduki.kucode.SessionLogStore
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Clean-room spec-derived JVM oracle tests for `diagnostics-csp-redactor-triage`.
 *
 * Covers AC-3, AC-4, and AC-5 strictly from docs/specs/diagnostics-csp-redactor-triage/spec.md
 * and docs/specs/diagnostics-csp-redactor-triage/acceptance.json.
 */
class DiagnosticsTriageOracleTest {

    @After
    fun tearDown() {
        LogRedactor.clearDynamicSecrets()
    }

    private fun deleteRecursivelyNoFollow(target: File) {
        if (!target.exists() && !Files.isSymbolicLink(target.toPath())) return
        if (Files.isDirectory(target.toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS)) {
            target.listFiles()?.forEach { deleteRecursivelyNoFollow(it) }
        }
        Files.deleteIfExists(target.toPath())
    }

    private fun sampleEnv() = SessionLogStore.SessionEnvMetadata(
        appVersion = "0.10.1-debug (code=12, targetSdk=35)",
        packageName = "dev.koduki.kucode.debug",
        deviceSummary = "XREAL Android XR Puck (axrpuck)",
        androidSummary = "15 (API 35)",
        webviewVersion = "com.google.android.webview 157.0.0.0",
        pageSize = "16384B (16KB)",
        xrSpatialSupported = true,
        hasAllFilesAccess = true,
        notificationsEnabled = true,
        batteryOptIgnored = true,
        buildSha = "90556e8",
    )

    @Test
    fun ac3_logRedactorMasksOAuthPkceParamsAndRedactExternalBrowserUrlSanitizesUrls() {
        // [AC-3] Generic LogRedactor.redact masks all new OAuth/PKCE query/fragment keys (case-insensitive)
        // while preserving benign state=ok
        val raw = """
            OAuth callback: https://github.com/login/oauth/callback?code=secret_oauth_code_123&state=ok
            PKCE lower: https://accounts.google.com/o/oauth2/auth?prompt=consent&state=ok&code_challenge=cc_secret_111&code_verifier=cv_secret_222&nonce=nonce_secret_333&login_hint=hint_secret_444&session_state=ss_secret_555&device_code=dc_secret_666&user_code=uc_secret_777&oauth_verifier=ov_secret_999&oauth_token=ot_secret_888
            PKCE frag lower: https://accounts.google.com/frag#oauth_verifier=ov_frag_secret_999
            PKCE mixed: https://auth.example.com/v2?state=ok&CODE_CHALLENGE=CC_UPPER_1&Code_Verifier=CV_MIXED_2&NONCE=NONCE_UPPER_3&Login_Hint=HINT_MIXED_4&SESSION_STATE=SS_UPPER_5&DEVICE_CODE=DC_UPPER_6&User_Code=UC_MIXED_7&OAuth_Verifier=OV_MIXED_9&OAUTH_TOKEN=OT_UPPER_8
            PKCE frag mixed: https://auth.example.com/frag#OAuth_Verifier=OV_FRAG_10
            Benign check: state=ok
        """.trimIndent()

        val sanitized = LogRedactor.redact(raw)

        val expectedRedactedSecrets = listOf(
            "secret_oauth_code_123",
            "cc_secret_111",
            "cv_secret_222",
            "nonce_secret_333",
            "hint_secret_444",
            "ss_secret_555",
            "dc_secret_666",
            "uc_secret_777",
            "ot_secret_888",
            "ov_secret_999",
            "ov_frag_secret_999",
            "CC_UPPER_1",
            "CV_MIXED_2",
            "NONCE_UPPER_3",
            "HINT_MIXED_4",
            "SS_UPPER_5",
            "DC_UPPER_6",
            "UC_MIXED_7",
            "OT_UPPER_8",
            "OV_MIXED_9",
            "OV_FRAG_10",
        )
        for (secret in expectedRedactedSecrets) {
            assertFalse(
                "LogRedactor.redact must mask OAuth/PKCE secret '$secret'",
                sanitized.contains(secret),
            )
        }
        assertTrue("Benign state=ok must remain unredacted", sanitized.contains("state=ok"))
        assertTrue("Non-secret prompt=consent must remain unredacted", sanitized.contains("prompt=consent"))
        assertTrue("Expected [REDACTED] marker", sanitized.contains("[REDACTED"))

        // [AC-3] LogRedactor.redactExternalBrowserUrl strips all query/fragment params to origin+path?[REDACTED]
        val googleOauthUrl =
            "https://accounts.google.com/o/oauth2/auth" +
                "?client_id=client_id_secret_123" +
                "&redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2Fcb" +
                "&response_type=code" +
                "&scope=openid%20email" +
                "&code_challenge=challenge_secret_456" +
                "&code_challenge_method=S256" +
                "&state=csrf_state_secret_789" +
                "&nonce=nonce_secret_000" +
                "#frag_secret=frag_val_111"
        val redactedGoogle = LogRedactor.redactExternalBrowserUrl(googleOauthUrl)
        assertEquals("https://accounts.google.com/o/oauth2/auth?[REDACTED]", redactedGoogle)
        for (leaked in listOf("client_id_secret_123", "challenge_secret_456", "csrf_state_secret_789", "nonce_secret_000", "frag_val_111", "127.0.0.1", "openid")) {
            assertFalse("redactExternalBrowserUrl leaked '$leaked': $redactedGoogle", redactedGoogle.contains(leaked))
        }

        // Fragment-only URL strips fragment to ?[REDACTED]
        assertEquals(
            "https://app.example.com/callback?[REDACTED]",
            LogRedactor.redactExternalBrowserUrl("https://app.example.com/callback#access_token=tok_1&state=st_1"),
        )

        // Queryless & fragmentless URL is preserved unchanged
        assertEquals(
            "https://github.com/login/device",
            LogRedactor.redactExternalBrowserUrl("https://github.com/login/device"),
        )

        // Non-default port is preserved with and without query
        assertEquals(
            "https://example.com:8443/auth?[REDACTED]",
            LogRedactor.redactExternalBrowserUrl("https://example.com:8443/auth?state=secret_state&client_id=cid"),
        )
        assertEquals(
            "http://127.0.0.1:8080/login",
            LogRedactor.redactExternalBrowserUrl("http://127.0.0.1:8080/login"),
        )

        // Embedded userinfo password is redacted on both queryless and query-bearing URLs
        val userinfoQueryless = LogRedactor.redactExternalBrowserUrl("https://alice:super_pw_123@github.com/login/device")
        assertFalse("Embedded userinfo password must be redacted", userinfoQueryless.contains("super_pw_123"))
        assertTrue(userinfoQueryless.contains("[REDACTED]"))
        assertTrue(userinfoQueryless.endsWith("github.com/login/device"))

        val userinfoWithQuery = LogRedactor.redactExternalBrowserUrl("https://alice:super_pw_456@example.com:8443/auth?state=secret_st")
        assertFalse(userinfoWithQuery.contains("super_pw_456"))
        assertFalse(userinfoWithQuery.contains("secret_st"))
        assertTrue(userinfoWithQuery.contains("example.com:8443/auth?[REDACTED]"))

        // Malformed / non-parseable URL fallback safely strips query/fragment and runs LogRedactor.redact
        val malformedWithQuery = LogRedactor.redactExternalBrowserUrl("https://bad host/auth?state=malformed_secret_1&client_id=cid_bad#frag_bad")
        assertFalse(malformedWithQuery.contains("malformed_secret_1"))
        assertFalse(malformedWithQuery.contains("cid_bad"))
        assertFalse(malformedWithQuery.contains("frag_bad"))
        assertTrue("Malformed URL with query must end with ?[REDACTED]: $malformedWithQuery", malformedWithQuery.endsWith("?[REDACTED]"))

        val malformedPlain = LogRedactor.redactExternalBrowserUrl("not a url Authorization: Bearer malformed_bearer_secret_999")
        assertFalse(malformedPlain.contains("malformed_bearer_secret_999"))
    }

    @Test
    fun ac4_localDiagnosticsServerOpenUrlPassesFullUrlToCallbackAndRedactsAuditDetail() {
        // [AC-4] Live loopback LocalDiagnosticsServer POST /open-url passes unredacted URL to onOpenExternalUrl
        // while redacting query parameters in onAuditRequest audit detail
        val tmpDir = Files.createTempDirectory("kucode-diag-ac4").toFile()
        val openedUrls = CopyOnWriteArrayList<String>()
        val auditEntries = CopyOnWriteArrayList<String>()

        val server = LocalDiagnosticsServer(
            onRunDiagnostics = { "ok" },
            onGetLogs = { "ok" },
            onCopyToClipboard = { true },
            onOpenExternalUrl = { url ->
                openedUrls.add(url)
                true
            },
            onAuditRequest = { method, path, status, arg4, arg5 ->
                auditEntries.add("$method|$path|$status|$arg4|$arg5")
            },
            onOpenBootPage = {},
            onRequestStoragePermission = {},
            onRestartServer = {},
        )

        val port = server.start()
        try {
            val oauthUrl =
                "https://accounts.google.com/o/oauth2/auth" +
                    "?client_id=oauth_client_id_987654" +
                    "&redirect_uri=http%3A%2F%2F127.0.0.1%3A45678%2Foauth2callback" +
                    "&response_type=code" +
                    "&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.email" +
                    "&code_challenge=pkce_challenge_secret_abcdef" +
                    "&code_challenge_method=S256" +
                    "&state=oauth_state_secret_xyz123"

            val scripts = PosixRuntimeConfig.buildHostCliHelperScripts()
            val openScript = File(tmpDir, "kucode-open").apply { writeText(scripts.getValue("kucode-open")) }

            val proc = ProcessBuilder("node", openScript.absolutePath, oauthUrl).apply {
                environment()["KUCODE_ADMIN_PORT"] = port.toString()
                environment()["KUCODE_ADMIN_TOKEN"] = server.authToken
            }.start()
            val stdout = proc.inputStream.bufferedReader(Charsets.UTF_8).readText()
            val stderr = proc.errorStream.bufferedReader(Charsets.UTF_8).readText()
            val exitCode = proc.waitFor()
            assertEquals("POST /open-url via kucode-open must succeed (HTTP 200). out=$stdout err=$stderr", 0, exitCode)

            // (b) onOpenExternalUrl received the FULL unredacted OAuth URL
            assertEquals(1, openedUrls.size)
            assertEquals(oauthUrl, openedUrls[0])

            // (a) & (c) onAuditRequest recorded status 200 with redacted URL and ZERO raw query values
            val openUrlAudits = auditEntries.filter { it.contains("/open-url") && it.contains("|200|") }
            assertTrue("Expected 200 audit record for /open-url, saw: $auditEntries", openUrlAudits.isNotEmpty())
            val auditRecord = openUrlAudits.last()
            assertTrue(
                "Audit record must contain redacted URL 'https://accounts.google.com/o/oauth2/auth?[REDACTED]', got: $auditRecord",
                auditRecord.contains("https://accounts.google.com/o/oauth2/auth?[REDACTED]"),
            )
            val leakedQueryFragments = listOf(
                "oauth_client_id_987654",
                "pkce_challenge_secret_abcdef",
                "oauth_state_secret_xyz123",
                "oauth2callback",
                "userinfo.email",
                "client_id=",
                "code_challenge=",
                "redirect_uri=",
                "state=",
                "scope=",
            )
            for (fragment in leakedQueryFragments) {
                assertFalse(
                    "Audit detail must NOT leak OAuth query fragment '$fragment': $auditRecord",
                    auditRecord.contains(fragment),
                )
            }
        } finally {
            server.stop()
            deleteRecursivelyNoFollow(tmpDir)
        }
    }

    @Test
    fun ac5_sessionLogStoreClassifies4NewBenignPatternsAndPreservesGenuineAlerts() {
        // [AC-5] Verify classifyBenignReason + SessionLogStore recordEvent downgrading & alert preservation
        val benignCases = listOf(
            SessionLogStore.EventLevel.ERROR to "openvscode.console" to
                "[window] Long running operations during shutdown are unsupported in the web",
            SessionLogStore.EventLevel.WARN to "openvscode.console" to
                "LONG RUNNING OPERATIONS DURING SHUTDOWN ARE UNSUPPORTED IN THE WEB (deferred)",
            SessionLogStore.EventLevel.WARN to "webview.console.editor" to
                "Error with Permissions-Policy header: Unrecognized feature: 'usb'.",
            SessionLogStore.EventLevel.ERROR to "webview.console.editor" to
                "Error with Permissions-Policy header: unrecognized feature: 'SERIAL'.",
            SessionLogStore.EventLevel.WARN to "webview.console.editor" to
                "Error with Permissions-Policy header: Unrecognized feature: 'hid'.",
            SessionLogStore.EventLevel.ERROR to "webview.console.editor" to
                "Error with Permissions-Policy header: Unrecognized feature: 'local-network-access'.",
            SessionLogStore.EventLevel.WARN to "webview.console.editor" to
                "an iframe which has both allow-scripts and allow-same-origin for its sandbox attribute can escape its sandboxing.",
            SessionLogStore.EventLevel.WARN to "webview.console.editor" to
                "The Web Worker Extension Host is started in a same-origin iframe.",
            SessionLogStore.EventLevel.ERROR to "webview.console.editor" to
                "toggleFullScreen(): REQUESTFULLSCREEN FAILED: Permissions check failed",
        )

        for (entry in benignCases) {
            val msg = entry.second
            val reason = SessionLogStore.classifyBenignReason(msg)
            assertNotNull("Expected benign classification for: $msg", reason)
            assertTrue("Expected reason starting with 'benign: ', got '$reason' for: $msg", reason!!.startsWith("benign: "))
        }

        val genuineAlertCases = listOf(
            SessionLogStore.EventLevel.ERROR to "webview.console.editor" to
                "[unhandledrejection] [object Event]",
            SessionLogStore.EventLevel.ERROR to "openvscode.stdout" to
                "Error: Unable to read file 'vscode-remote://127.0.0.1:18766/workspace/.vscode/settings.json' (Canceled: Canceled)",
            SessionLogStore.EventLevel.ERROR to "webview.console.acp" to
                "Applying inline style violates the following Content Security Policy directive 'style-src vscode-webview://abc 'nonce-123''.",
            SessionLogStore.EventLevel.WARN to "openvscode.stdout" to
                "An unknown error occurred. Please consult the log for more details.",
        )

        for (entry in genuineAlertCases) {
            val msg = entry.second
            assertNull(
                "Expected classifyBenignReason to return null for genuine alert: $msg",
                SessionLogStore.classifyBenignReason(msg),
            )
        }

        val dir = Files.createTempDirectory("kucode-diag-ac5").toFile()
        var nowMs = 1_760_100_000_000L
        try {
            val diagDir = File(dir, "diagnostics")
            val store = SessionLogStore(diagnosticsRootDir = diagDir, clockMs = { nowMs })
            val session = store.startSession(pid = 1234, env = sampleEnv())

            for ((levelAndSource, msg) in benignCases) {
                nowMs += 100L
                store.recordEvent(levelAndSource.first, levelAndSource.second, msg)
            }

            // Before recording genuine alerts: zero errors/warnings, benignNoiseCount == benignCases.size, zero alerts
            val midSummary = store.resolveSessionSummary(session.sessionId)!!
            assertEquals(0, midSummary.errorCount)
            assertEquals(0, midSummary.warnCount)
            assertEquals(benignCases.size, midSummary.benignNoiseCount)

            val alertsFile = File(diagDir, "sessions/${session.sessionId}/events.alerts.jsonl")
            val alertsBeforeReal = if (alertsFile.exists()) alertsFile.readLines().filter { it.isNotBlank() } else emptyList()
            assertEquals("Benign noise must NOT be written to events.alerts.jsonl", 0, alertsBeforeReal.size)

            // Verify downgraded events in JSON bundle are INFO with benignNote populated
            val midJson = JSONObject(store.renderSessionBundle(session.sessionId, "json")!!)
            val midEvents = midJson.getJSONArray("events")
            val downgradedEvents = (0 until midEvents.length())
                .map { midEvents.getJSONObject(it) }
                .filter { ev -> benignCases.any { it.second == ev.optString("msg") } }
            assertEquals(benignCases.size, downgradedEvents.size)
            for (ev in downgradedEvents) {
                assertEquals("INFO", ev.getString("level"))
                assertTrue(
                    "Expected benign starting with 'benign: ', got '${ev.optString("benign")}'",
                    ev.optString("benign").startsWith("benign: "),
                )
            }

            // Record genuine alerts (3 ERROR, 1 WARN)
            for ((levelAndSource, msg) in genuineAlertCases) {
                nowMs += 100L
                store.recordEvent(levelAndSource.first, levelAndSource.second, msg)
            }
            nowMs += 100L
            store.endSession("done")

            val finalSummary = store.resolveSessionSummary(session.sessionId)!!
            assertEquals(3, finalSummary.errorCount)
            assertEquals(1, finalSummary.warnCount)
            assertEquals(benignCases.size, finalSummary.benignNoiseCount)

            val alertLines = alertsFile.readLines().filter { it.isNotBlank() }
            assertEquals(genuineAlertCases.size, alertLines.size)
            val allAlertsText = alertLines.joinToString("\n")
            for ((_, msg) in genuineAlertCases) {
                assertTrue("Expected genuine alert in events.alerts.jsonl: $msg", allAlertsText.contains(msg))
            }
            for ((_, msg) in benignCases) {
                assertFalse("Benign message must not appear in events.alerts.jsonl: $msg", allAlertsText.contains(msg))
            }

            val aiReport = store.renderSessionBundle(session.sessionId, "ai")!!
            assertTrue(aiReport.contains("knownBenignFiltered=${benignCases.size}"))
            assertTrue(aiReport.contains("[unhandledrejection] [object Event]"))
            assertTrue(aiReport.contains("Unable to read file"))
            assertTrue(aiReport.contains("Applying inline style violates"))
            assertTrue(aiReport.contains("An unknown error occurred. Please consult the log for more details."))
        } finally {
            deleteRecursivelyNoFollow(dir)
        }
    }
}
