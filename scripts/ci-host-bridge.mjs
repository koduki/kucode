#!/usr/bin/env node
/**
 * Loopback-only authenticated CI Host Bridge implementing LocalDiagnosticsServer
 * security, Flight Recorder telemetry ingestion, AI Markdown/OTLP bundle export,
 * and Android capabilities endpoints for Linux/ARM64 CI E2E verification.
 *
 * Zero external dependencies (Node.js 22+ standard library only).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const SCHEMA_VERSION = "kucode-session-v1";
const ROOT_SPAN_NAME = "kucode.session";
const OTLP_SCOPE_NAME = "dev.koduki.kucode.flight_recorder";
const SUPPORTED_FORMATS = new Set(["ai", "raw", "json", "otlp"]);
const SUPPORTED_GRANULARITIES = new Set(["summary-and-errors", "full"]);

const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);
const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const HEX2_RE = /^[0-9a-f]{2}$/;

const SPAN_KIND_CODES = new Map([
  ["INTERNAL", 1],
  ["SERVER", 2],
  ["CLIENT", 3],
  ["PRODUCER", 4],
  ["CONSUMER", 5],
]);

const SPAN_STATUS_CODES = new Map([
  ["UNSET", 0],
  ["OK", 1],
  ["ERROR", 2],
]);

const EVENT_SEVERITY_NUMBERS = new Map([
  ["INFO", 9],
  ["WARN", 13],
  ["ERROR", 17],
  ["FATAL", 21],
]);

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const URL_USERINFO_RE = /\b(https?|wss?|ftp|ssh|git):\/\/([^:@\s"'/]+):([^@\s"'/]+)@/gi;
const QUERY_SECRET_RE =
  /([?&#])(tkn|token|access_token|refresh_token|id_token|client_secret|code|api_key|apikey|key|secret|password|passwd|x-amz-signature|x-amz-security-token|code_challenge|code_verifier|nonce|login_hint|session_state|device_code|user_code|oauth_token|oauth_verifier)=([^&#\s"']+)/gi;
const COOKIE_SECRET_RE = /(vscode-tkn)=([^;\s"']+)/gi;
const SENSITIVE_HEADER_RE =
  /((?:X-KuCode-Token|X-API-Key|X-Goog-Api-Key|Anthropic-Api-Key|Proxy-Authorization)\s*:\s*)([^\r\n]+)/gim;
const AUTH_HEADER_RE =
  /(Authorization\s*:\s*(?:(?:Bearer|Basic|Token|Digest|AWS4-HMAC-SHA256)\s+)?)([^\r\n"']+)/gim;
const BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const ENV_SECRET_RE = /\b([A-Z0-9_]*(?:TOKEN|API_KEY|SECRET|PASSWORD|PASSWD)=)([^\s"'`]+)/gi;
const JSON_SECRET_RE =
  /("(?:access_token|refresh_token|id_token|client_secret|api_key|apiKey|password|secret|token|authorization)"\s*:\s*")([^"]+)(")/gi;
const GITHUB_TOKEN_RE = /\b(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g;
const OPENAI_ANTHROPIC_KEY_RE = /\b(sk-(?:proj-|ant-[A-Za-z0-9_-]*|svcacct-)?[A-Za-z0-9_-]{16,})\b/g;
const GOOGLE_API_KEY_RE = /\b(AIza[0-9A-Za-z_-]{30,})\b/g;
const SLACK_TOKEN_RE = /\b(xox[baprs]-[0-9A-Za-z-]{10,})\b/g;
const AWS_KEY_RE = /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g;
const PACKAGE_TOKEN_RE = /\b(hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})\b/g;

export function redactText(raw, activeToken = "") {
  let out = String(raw ?? "");
  if (!out) return out;
  if (typeof activeToken === "string" && activeToken.length >= 4 && out.includes(activeToken)) {
    out = out.split(activeToken).join("[REDACTED_TOKEN]");
  }
  out = out.replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]");
  out = out.replace(URL_USERINFO_RE, "$1://$2:[REDACTED]@");
  out = out.replace(QUERY_SECRET_RE, "$1$2=[REDACTED]");
  out = out.replace(COOKIE_SECRET_RE, "$1=[REDACTED]");
  out = out.replace(SENSITIVE_HEADER_RE, "$1[REDACTED]");
  out = out.replace(AUTH_HEADER_RE, "$1[REDACTED]");
  out = out.replace(BEARER_TOKEN_RE, "$1[REDACTED]");
  out = out.replace(ENV_SECRET_RE, "$1[REDACTED]");
  out = out.replace(JSON_SECRET_RE, "$1[REDACTED]$3");
  out = out.replace(GITHUB_TOKEN_RE, "[REDACTED_GH_TOKEN]");
  out = out.replace(OPENAI_ANTHROPIC_KEY_RE, "[REDACTED_API_KEY]");
  out = out.replace(GOOGLE_API_KEY_RE, "[REDACTED_GOOGLE_KEY]");
  out = out.replace(SLACK_TOKEN_RE, "[REDACTED_SLACK_TOKEN]");
  out = out.replace(AWS_KEY_RE, "[REDACTED_AWS_KEY]");
  out = out.replace(PACKAGE_TOKEN_RE, "[REDACTED_API_KEY]");
  return out;
}

function isValidTraceId(val) {
  return typeof val === "string" && TRACE_ID_RE.test(val) && val !== ZERO_TRACE_ID;
}

function isValidSpanId(val) {
  return typeof val === "string" && SPAN_ID_RE.test(val) && val !== ZERO_SPAN_ID;
}

function newHexId(byteLen, zeroValue) {
  while (true) {
    const hex = crypto.randomBytes(byteLen).toString("hex");
    if (hex !== zeroValue) return hex;
  }
}

function parseTraceParent(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parts = raw.trim().toLowerCase().split("-");
  if (parts.length !== 4) return null;
  const [version, traceId, parentSpanId, traceFlags] = parts;
  if (!HEX2_RE.test(version) || version === "ff") return null;
  if (!isValidTraceId(traceId) || !isValidSpanId(parentSpanId) || !HEX2_RE.test(traceFlags)) {
    return null;
  }
  return { version, traceId, parentSpanId, traceFlags };
}

function isAllowedLoopbackHost(rawHost) {
  if (typeof rawHost !== "string") return false;
  const h = rawHost.trim().toLowerCase();
  if (!h) return false;
  if (h.startsWith("[::1]")) {
    const rest = h.slice(5);
    if (!rest) return true;
    return /^:\d+$/.test(rest);
  }
  const colonIdx = h.lastIndexOf(":");
  if (colonIdx !== -1) {
    const portPart = h.slice(colonIdx + 1);
    if (!/^\d+$/.test(portPart)) return false;
    const hostPart = h.slice(0, colonIdx);
    return hostPart === "127.0.0.1" || hostPart === "localhost";
  }
  return h === "127.0.0.1" || h === "localhost";
}

function isTokenAuthorized(providedHeader, expectedTokenBuf) {
  if (typeof providedHeader !== "string" || providedHeader.length === 0) return false;
  const providedBuf = Buffer.from(providedHeader, "utf8");
  const providedDigest = crypto.createHash("sha256").update(providedBuf).digest();
  const expectedDigest = crypto.createHash("sha256").update(expectedTokenBuf).digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest) && providedBuf.length === expectedTokenBuf.length;
}

function generateSessionId(nowMs) {
  const d = new Date(nowMs);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const datePart = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const timePart = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}${pad(d.getUTCMilliseconds(), 3)}`;
  const randHex = crypto.randomBytes(2).toString("hex");
  return `${datePart}-${timePart}-0001-${randHex}`;
}

function formatOffset(offsetMs) {
  const safe = Math.max(0, Math.trunc(offsetMs));
  const totalSec = Math.floor(safe / 1000);
  const ms = safe % 1000;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

function formatDurationHuman(durationMs) {
  const safeMs = Math.max(0, Math.trunc(durationMs));
  const sec = Math.floor(safeMs / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s (${safeMs}ms)`;
}

function normalizeEventLevel(raw) {
  const upper = String(raw || "INFO").trim().toUpperCase();
  if (upper === "FATAL") return "FATAL";
  if (upper === "ERROR") return "ERROR";
  if (upper === "WARN" || upper === "WARNING") return "WARN";
  return "INFO";
}

function sanitizeAttributes(rawAttrs, activeToken) {
  if (!rawAttrs || typeof rawAttrs !== "object" || Array.isArray(rawAttrs)) return {};
  const out = {};
  for (const [k, v] of Object.entries(rawAttrs)) {
    if (v === null || v === undefined) continue;
    if (Object.keys(out).length >= 64) break;
    const safeKey = redactText(String(k).trim(), activeToken).slice(0, 128);
    if (!safeKey) continue;
    if (typeof v === "string") {
      out[safeKey] = redactText(v, activeToken).slice(0, 2048);
    } else if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
      out[safeKey] = v;
    } else {
      out[safeKey] = redactText(String(v), activeToken).slice(0, 2048);
    }
  }
  return out;
}

function toOtlpAnyValue(val, activeToken) {
  if (typeof val === "boolean") return { boolValue: val };
  if (typeof val === "number" && Number.isFinite(val)) {
    return Number.isInteger(val) ? { intValue: String(val) } : { doubleValue: val };
  }
  return { stringValue: redactText(String(val ?? ""), activeToken) };
}

function toOtlpAttributes(mapObj, activeToken) {
  const arr = [];
  for (const [key, val] of Object.entries(mapObj || {})) {
    if (val === null || val === undefined) continue;
    arr.push({
      key: redactText(key, activeToken),
      value: toOtlpAnyValue(val, activeToken),
    });
  }
  return arr;
}

function msToUnixNanoString(ms) {
  const safe = Math.max(0, Math.trunc(ms));
  return (BigInt(safe) * 1_000_000n).toString();
}

function sendResponse(res, statusCode, body, contentType = "text/plain; charset=utf-8", extraHeaders = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ""), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": contentType,
    "Content-Length": String(payload.length),
    ...extraHeaders,
  });
  res.end(payload);
}

function readBoundedBody(req) {
  return new Promise((resolve, reject) => {
    const rawContentLength = req.headers["content-length"];
    if (Array.isArray(rawContentLength)) {
      reject(Object.assign(new Error("Duplicate Content-Length"), { statusCode: 400 }));
      return;
    }
    if (rawContentLength !== undefined) {
      if (!/^\d+$/.test(String(rawContentLength).trim())) {
        reject(Object.assign(new Error("Invalid Content-Length"), { statusCode: 400 }));
        return;
      }
      const declared = Number(rawContentLength);
      if (!Number.isSafeInteger(declared) || declared < 0) {
        reject(Object.assign(new Error("Invalid Content-Length"), { statusCode: 400 }));
        return;
      }
      if (declared > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Payload Too Large"), { statusCode: 413 }));
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        settled = true;
        reject(Object.assign(new Error("Payload Too Large"), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes).toString("utf8"));
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export async function startCiHostBridge(options = {}) {
  const {
    port = 0,
    token: providedToken,
    workspaceDir = process.cwd(),
    packageName = "dev.koduki.kucode.debug",
    appName = "KuCode Dev",
    buildSha = "ci",
    runtimeVersion = "0.12.1-ci",
  } = options || {};

  const token =
    typeof providedToken === "string" && providedToken.length > 0
      ? providedToken
      : crypto.randomBytes(24).toString("hex");
  const tokenBuf = Buffer.from(token, "utf8");

  const startedAtMs = Date.now();
  const sessionId = generateSessionId(startedAtMs);
  const rootTraceId = newHexId(16, ZERO_TRACE_ID);
  const rootSpanId = newHexId(8, ZERO_SPAN_ID);

  const state = {
    sessionId,
    pid: process.pid,
    status: "RUNNING",
    exitCategory: "RUNNING",
    exitSummary: "active",
    startedAtMs,
    updatedAtMs: startedAtMs,
    endedAtMs: null,
    appVersion: runtimeVersion,
    packageName,
    appName,
    buildSha,
    workspaceDir: path.resolve(String(workspaceDir || process.cwd())),
    traceId: rootTraceId,
    rootSpanId,
    deviceSummary: `Linux (${process.arch})`,
    androidSummary: "CI Host Bridge",
    webviewVersion: "ci-headless",
    pageSize: "4096",
    runtimeVersion,
    lastRuntimeState: "RUNNING",
    editorPort: 0,
    adminPort: 0,
    disableSeccomp: false,
    hasAllFilesAccess: true,
    notificationsEnabled: true,
    batteryOptIgnored: true,
    xrSpatialSupported: false,
    lastActiveView: "IDE",
    lastWindowFocus: true,
    totalEvents: 0,
    errorCount: 0,
    warnCount: 0,
    benignNoiseCount: 0,
    externalUrlCount: 0,
    events: [],
    alerts: [],
    spansById: new Map(),
  };

  state.spansById.set(rootSpanId, {
    traceId: rootTraceId,
    spanId: rootSpanId,
    parentSpanId: null,
    name: ROOT_SPAN_NAME,
    kind: "INTERNAL",
    startMs: startedAtMs,
    endMs: null,
    status: "UNSET",
    statusMessage: null,
    attributes: {},
  });

  function recordEvent({ level = "INFO", source = "ext.kucode", message = "", traceId = null, spanId = null }) {
    const now = Date.now();
    const safeLevel = normalizeEventLevel(level);
    const safeSource = redactText(String(source || "ext.kucode"), token).slice(0, 40) || "ext.kucode";
    const safeMsg = redactText(String(message ?? ""), token).replace(/\r\n/g, "\n").replace(/\r/g, "\n").trimEnd();
    if (!safeMsg.trim() && safeLevel === "INFO") return;

    state.totalEvents += 1;
    state.updatedAtMs = now;
    if (safeLevel === "ERROR" || safeLevel === "FATAL") state.errorCount += 1;
    if (safeLevel === "WARN") state.warnCount += 1;

    const ev = {
      seq: state.totalEvents,
      tsMs: now,
      offsetMs: Math.max(0, now - state.startedAtMs),
      level: safeLevel,
      source: safeSource,
      msg: safeMsg,
      traceId: isValidTraceId(traceId) ? traceId : state.traceId,
      spanId: isValidSpanId(spanId) ? spanId : state.rootSpanId,
    };
    state.events.push(ev);
    if (safeLevel === "WARN" || safeLevel === "ERROR" || safeLevel === "FATAL") {
      state.alerts.push(ev);
    }
  }

  recordEvent({
    level: "INFO",
    source: "session",
    message: `Session started (id=${sessionId}, pid=${process.pid}, app=${packageName} ${runtimeVersion}, device=${state.deviceSummary})`,
  });

  function buildSessionSummaryObject() {
    const now = state.updatedAtMs;
    const durationMs = Math.max(0, (state.endedAtMs ?? now) - state.startedAtMs);
    return {
      schemaVersion: SCHEMA_VERSION,
      sessionId: state.sessionId,
      pid: state.pid,
      status: state.status,
      exitCategory: state.exitCategory,
      exitSummary: state.exitSummary,
      startedAtMs: state.startedAtMs,
      startedAtUtc: new Date(state.startedAtMs).toISOString(),
      updatedAtMs: now,
      updatedAtUtc: new Date(now).toISOString(),
      endedAtMs: state.endedAtMs,
      endedAtUtc: state.endedAtMs ? new Date(state.endedAtMs).toISOString() : null,
      durationMs,
      durationHuman: formatDurationHuman(durationMs),
      appVersion: state.appVersion,
      packageName: state.packageName,
      buildSha: state.buildSha,
      traceId: state.traceId,
      rootSpanId: state.rootSpanId,
      deviceSummary: state.deviceSummary,
      androidSummary: state.androidSummary,
      webviewVersion: state.webviewVersion,
      pageSize: state.pageSize,
      runtimeVersion: state.runtimeVersion,
      lastRuntimeState: state.lastRuntimeState,
      editorPort: state.editorPort,
      adminPort: state.adminPort,
      disableSeccomp: state.disableSeccomp,
      hasAllFilesAccess: state.hasAllFilesAccess,
      notificationsEnabled: state.notificationsEnabled,
      batteryOptIgnored: state.batteryOptIgnored,
      xrSpatialSupported: state.xrSpatialSupported,
      lastActiveView: state.lastActiveView,
      lastWindowFocus: state.lastWindowFocus,
      totalEvents: state.totalEvents,
      errorCount: state.errorCount,
      warnCount: state.warnCount,
      benignNoiseCount: state.benignNoiseCount,
      externalUrlCount: state.externalUrlCount,
      isCurrentSession: true,
    };
  }

  function renderAiMarkdown() {
    const s = buildSessionSummaryObject();
    const lines = [];
    lines.push("# KuCode AI セッション診断バンドル (Flight Recorder)");
    lines.push(`- Schema: \`${SCHEMA_VERSION}\``);
    lines.push(`- Session ID: \`${s.sessionId}\` *(現在稼働中)*`);
    lines.push(`- Session Status: \`${s.status}\` (\`${s.exitCategory}\`)`);
    lines.push(`- Exit / State Summary: \`${s.exitSummary}\``);
    lines.push(`- Started (UTC): \`${s.startedAtUtc}\``);
    lines.push(`- Ended / Updated (UTC): \`${s.updatedAtUtc}\` (Duration: \`${s.durationHuman}\`)`);
    lines.push(`- Process PID: \`${s.pid}\` | App: \`${s.packageName} ${s.appVersion}\``);
    lines.push(`- Device: \`${s.deviceSummary}\` | Android: \`${s.androidSummary}\` | PageSize: \`${s.pageSize}\``);
    lines.push(`- WebView: \`${s.webviewVersion}\` | XR Spatial: \`${s.xrSpatialSupported}\``);
    lines.push(
      `- Runtime: \`${s.runtimeVersion}\` | State: \`${s.lastRuntimeState}\` | ` +
        `EditorPort: \`${s.editorPort}\` | AdminPort: \`${s.adminPort}\` | DisableSeccomp: \`${s.disableSeccomp}\``
    );
    lines.push(
      `- Host Permissions & View: \`AllFiles=${s.hasAllFilesAccess}, Notifications=${s.notificationsEnabled}, ` +
        `BatteryOptIgnored=${s.batteryOptIgnored}, ActiveView=${s.lastActiveView}, WindowFocus=${s.lastWindowFocus}, ` +
        `ExternalBrowserLaunches=${s.externalUrlCount}\``
    );
    lines.push("");

    lines.push("## 1. AI トリアージ要約 (Anomaly & Error Digest)");
    lines.push(
      `- Counters: \`totalEvents=${s.totalEvents}, errors=${s.errorCount}, warnings=${s.warnCount}, knownBenignFiltered=${s.benignNoiseCount}\``
    );
    if (state.alerts.length === 0) {
      lines.push("- Detected Alerts (WARN/ERROR/FATAL): `(none)`");
    } else {
      lines.push(`- Detected Alerts (Chronological, up to ${state.alerts.length}):`);
      for (const ev of state.alerts.slice(-40)) {
        lines.push(`  - \`[+${formatOffset(ev.offsetMs)}] [${ev.level}] [${ev.source}]\` ${ev.msg.replace(/\n/g, " ")}`);
      }
    }
    lines.push("");

    lines.push("## 2. リソース & ヘルスメトリクス推移 (Metrics Timeline)");
    lines.push("`(no metrics recorded)`");
    lines.push("");

    lines.push("## 4. 統合イベント・標準出力・WebView・Logcat タイムライン");
    if (state.events.length === 0) {
      lines.push("```text");
      lines.push("(no events)");
      lines.push("```");
    } else {
      lines.push("```text");
      for (const ev of state.events) {
        lines.push(`[+${formatOffset(ev.offsetMs)}] [${ev.level}] [${ev.source}] ${ev.msg.replace(/\n/g, "\n    ")}`);
      }
      lines.push("```");
    }
    lines.push("");

    const spans = Array.from(state.spansById.values());
    if (spans.length > 0) {
      lines.push("## 6. スパン要約 (Spans Summary)");
      lines.push("| Span | Count | OK | ERR | Open/Unset | Avg ms | Max ms |");
      lines.push("|---|---|---|---|---|---|---|");
      const grouped = new Map();
      for (const sp of spans) {
        if (!grouped.has(sp.name)) grouped.set(sp.name, []);
        grouped.get(sp.name).push(sp);
      }
      for (const [name, group] of grouped.entries()) {
        const safeName = redactText(name, token).replace(/\|/g, "\\|").replace(/\n/g, " ");
        const okCount = group.filter((x) => x.status === "OK").length;
        const errCount = group.filter((x) => x.status === "ERROR").length;
        const openOrUnset = group.filter((x) => x.status === "UNSET" || x.endMs === null).length;
        const durations = group
          .filter((x) => typeof x.endMs === "number")
          .map((x) => Math.max(0, x.endMs - x.startMs));
        const avgMs =
          durations.length > 0 ? String(Math.trunc(durations.reduce((a, b) => a + b, 0) / durations.length)) : "-";
        const maxMs = durations.length > 0 ? String(Math.max(...durations)) : "-";
        lines.push(`| \`${safeName}\` | ${group.length} | ${okCount} | ${errCount} | ${openOrUnset} | ${avgMs} | ${maxMs} |`);
      }
      const errorSpans = spans.filter((x) => x.status === "ERROR" && x.statusMessage);
      if (errorSpans.length > 0) {
        lines.push(`- Error Spans (${errorSpans.length}):`);
        for (const sp of errorSpans.slice(-20)) {
          const dur = typeof sp.endMs === "number" ? `${Math.max(0, sp.endMs - sp.startMs)}ms` : "open";
          lines.push(`  - \`${redactText(sp.name, token)}\` (${dur}): ${redactText(sp.statusMessage, token)}`);
        }
      }
    }

    return redactText(lines.join("\n") + "\n", token);
  }

  function renderRawTimeline() {
    const s = buildSessionSummaryObject();
    const lines = [
      `# Session ${s.sessionId} [${s.status} / ${s.exitCategory}]`,
      `# Started=${s.startedAtUtc} Duration=${s.durationHuman} PID=${s.pid}`,
      `# Summary=${s.exitSummary}`,
      "",
    ];
    for (const ev of state.events) {
      lines.push(`[+${formatOffset(ev.offsetMs)}] [${ev.level}] [${ev.source}] ${ev.msg.replace(/\n/g, "\n    ")}`);
    }
    return redactText(lines.join("\n") + "\n", token);
  }

  function renderJsonBundle() {
    const bundle = {
      meta: buildSessionSummaryObject(),
      alerts: state.alerts,
      metrics: [],
      events: state.events,
      spans: Array.from(state.spansById.values()),
      exitTrace: "",
      vscodeSubLogs: "",
    };
    return redactText(JSON.stringify(bundle), token);
  }

  function renderOtlpJson(granularity) {
    const s = buildSessionSummaryObject();
    const now = Date.now();
    const resourceAttrs = toOtlpAttributes(
      {
        "service.name": "kucode",
        "service.namespace": "kucode",
        "service.version": s.appVersion,
        "service.instance.id": s.sessionId,
        "session.id": s.sessionId,
        "os.type": "linux",
        "os.version": s.androidSummary,
        "device.model.identifier": s.deviceSummary,
        "process.pid": s.pid,
        "kucode.package.name": s.packageName,
        "kucode.build.sha": s.buildSha,
        "kucode.runtime.version": s.runtimeVersion,
        "kucode.session.status": s.status,
        "kucode.exit.category": s.exitCategory,
        "kucode.exit.summary": s.exitSummary,
        "kucode.telemetry.granularity": granularity,
      },
      token
    );
    const scope = { name: OTLP_SCOPE_NAME, version: redactText(s.appVersion, token) };

    const spansOut = Array.from(state.spansById.values()).map((sp) => {
      const endMs = Math.max(sp.startMs, sp.endMs ?? now);
      const statusObj = { code: SPAN_STATUS_CODES.get(sp.status) ?? 0 };
      if (sp.statusMessage) {
        statusObj.message = redactText(sp.statusMessage, token);
      }
      const obj = {
        traceId: sp.traceId,
        spanId: sp.spanId,
        name: redactText(sp.name, token),
        kind: SPAN_KIND_CODES.get(sp.kind) ?? 1,
        startTimeUnixNano: msToUnixNanoString(sp.startMs),
        endTimeUnixNano: msToUnixNanoString(endMs),
        attributes: toOtlpAttributes(sp.attributes, token),
        status: statusObj,
      };
      if (isValidSpanId(sp.parentSpanId)) {
        obj.parentSpanId = sp.parentSpanId;
      }
      return obj;
    });

    const selectedEvents =
      granularity === "full"
        ? state.events
        : state.events.filter((ev) => ev.level !== "INFO");
    const logRecords = selectedEvents.map((ev) => {
      const tsNano = msToUnixNanoString(ev.tsMs);
      return {
        timeUnixNano: tsNano,
        observedTimeUnixNano: tsNano,
        severityNumber: EVENT_SEVERITY_NUMBERS.get(ev.level) ?? 9,
        severityText: ev.level,
        body: { stringValue: redactText(ev.msg, token) },
        traceId: ev.traceId || s.traceId,
        spanId: ev.spanId || s.rootSpanId,
        attributes: toOtlpAttributes(
          {
            "kucode.event.source": ev.source,
            "kucode.event.seq": ev.seq,
            "kucode.log.kind": "event",
          },
          token
        ),
      };
    });

    const payload = {
      resourceSpans: [
        {
          resource: { attributes: resourceAttrs },
          scopeSpans: [{ scope, spans: spansOut }],
        },
      ],
      resourceMetrics: [],
      resourceLogs:
        logRecords.length > 0
          ? [
              {
                resource: { attributes: resourceAttrs },
                scopeLogs: [{ scope, logRecords }],
              },
            ]
          : [],
    };
    return redactText(JSON.stringify(payload, null, 2), token);
  }

  function resolveSelector(rawSelector) {
    const clean = String(rawSelector || "").trim().toLowerCase();
    if (clean === "" || clean === "latest" || clean === "current" || rawSelector === state.sessionId) {
      return state;
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const headers = req.headers || {};
      if (headers.origin !== undefined || headers["sec-fetch-site"] !== undefined) {
        sendResponse(res, 403, "Forbidden");
        return;
      }
      if (headers.host !== undefined && !isAllowedLoopbackHost(headers.host)) {
        sendResponse(res, 403, "Forbidden");
        return;
      }
      if (!isTokenAuthorized(headers["x-kucode-token"], tokenBuf)) {
        sendResponse(res, 403, "Forbidden");
        return;
      }

      const method = String(req.method || "GET").toUpperCase();
      const rawUrl = String(req.url || "/");
      const qIdx = rawUrl.indexOf("?");
      const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
      const searchParams = new URLSearchParams(qIdx >= 0 ? rawUrl.slice(qIdx + 1) : "");

      let body = "";
      if (method === "POST" || method === "PUT" || method === "PATCH" || headers["content-length"] !== undefined) {
        try {
          body = await readBoundedBody(req);
        } catch (err) {
          const code = err?.statusCode || 400;
          res.writeHead(code, {
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Length": String(Buffer.byteLength(err.message || "Bad Request")),
            Connection: "close",
          });
          res.end(err.message || "Bad Request", () => {
            req.destroy();
          });
          return;
        }
      }

      if (pathname === "/diagnostics" || pathname === "/logs") {
        sendResponse(res, 404, "Not Found");
        return;
      }

      if (method === "GET" && pathname === "/host-status") {
        const statusPayload = {
          state: "IDLE",
          batteryOptIgnored: true,
          notificationsEnabled: true,
          hasAllFilesAccess: true,
          packageName: state.packageName,
          appName: state.appName,
          buildSha: state.buildSha,
          runtimeVersion: state.runtimeVersion,
          sessionId: state.sessionId,
        };
        sendResponse(res, 200, JSON.stringify(statusPayload), "application/json; charset=utf-8");
        return;
      }

      if (method === "GET" && pathname === "/api/v1/android/capabilities") {
        const caps = {
          version: 1,
          canInstall: false,
          installMode: "files_app",
          notifications: true,
          packageName: state.packageName,
        };
        sendResponse(res, 200, JSON.stringify(caps), "application/json; charset=utf-8");
        return;
      }

      if (pathname.startsWith("/api/v1/android/")) {
        sendResponse(
          res,
          404,
          JSON.stringify({ version: 1, state: "failed", message: "Unknown Android bridge endpoint" }),
          "application/json; charset=utf-8"
        );
        return;
      }

      if (method === "POST" && pathname === "/event") {
        const trimmed = body.trim();
        const parsedTp = parseTraceParent(headers.traceparent);
        if (trimmed) {
          let parsedJson = null;
          if (trimmed.startsWith("{")) {
            try {
              parsedJson = JSON.parse(trimmed);
            } catch {
              parsedJson = null;
            }
          }
          if (parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
            const lvl = parsedJson.level || "INFO";
            const src = parsedJson.source || "ext.kucode";
            const msg = typeof parsedJson.msg === "string" ? parsedJson.msg : String(parsedJson.msg ?? "");
            const jTraceId = typeof parsedJson.traceId === "string" ? parsedJson.traceId.trim() : "";
            const jSpanId = typeof parsedJson.spanId === "string" ? parsedJson.spanId.trim() : "";
            const effectiveTraceId = isValidTraceId(jTraceId) ? jTraceId : parsedTp?.traceId || null;
            const effectiveSpanId = isValidSpanId(jSpanId) ? jSpanId : parsedTp?.parentSpanId || null;
            if (msg.trim()) {
              recordEvent({
                level: lvl,
                source: src,
                message: msg,
                traceId: effectiveTraceId,
                spanId: effectiveSpanId,
              });
            }
          } else {
            recordEvent({
              level: "INFO",
              source: "ext.kucode",
              message: trimmed,
              traceId: parsedTp?.traceId || null,
              spanId: parsedTp?.parentSpanId || null,
            });
          }
        }
        sendResponse(res, 200, "ok");
        return;
      }

      if (method === "POST" && pathname === "/span") {
        const trimmed = body.trim();
        let json = null;
        if (trimmed.startsWith("{")) {
          try {
            json = JSON.parse(trimmed);
          } catch {
            json = null;
          }
        }
        if (!json || typeof json !== "object" || Array.isArray(json)) {
          sendResponse(res, 400, "Invalid JSON payload");
          return;
        }
        const rawName = typeof json.name === "string" ? json.name.trim() : "";
        const rawTraceId = typeof json.traceId === "string" ? json.traceId.trim() : "";
        const rawSpanId = typeof json.spanId === "string" ? json.spanId.trim() : "";
        const rawParentSpanId = typeof json.parentSpanId === "string" ? json.parentSpanId.trim() : "";
        const phase = typeof json.phase === "string" ? json.phase.trim().toLowerCase() : "";

        let invalidReason = null;
        if (!rawName) invalidReason = "Missing or blank span name";
        else if (rawTraceId && !isValidTraceId(rawTraceId)) invalidReason = "Malformed traceId";
        else if (rawSpanId && !isValidSpanId(rawSpanId)) invalidReason = "Malformed spanId";
        else if (rawParentSpanId && !isValidSpanId(rawParentSpanId)) invalidReason = "Malformed parentSpanId";
        else if (phase === "end" && !rawSpanId) invalidReason = "spanId is required when phase=end";

        if (invalidReason) {
          sendResponse(res, 400, invalidReason);
          return;
        }

        const parsedTp = parseTraceParent(headers.traceparent);
        const effectiveTraceId = rawTraceId || parsedTp?.traceId || state.traceId;
        const effectiveSpanId = rawSpanId || newHexId(8, ZERO_SPAN_ID);
        const effectiveParentSpanId =
          rawParentSpanId ||
          parsedTp?.parentSpanId ||
          (effectiveSpanId === state.rootSpanId
            ? null
            : effectiveTraceId === state.traceId
              ? state.rootSpanId
              : null);

        const kindRaw = String(json.kind || "INTERNAL").trim().toUpperCase();
        const kind = SPAN_KIND_CODES.has(kindRaw) ? kindRaw : "INTERNAL";
        const statusRaw = String(json.status || "OK").trim().toUpperCase();
        const status = SPAN_STATUS_CODES.has(statusRaw) ? statusRaw : "OK";
        const statusMessage =
          typeof json.statusMessage === "string" && json.statusMessage.trim()
            ? redactText(json.statusMessage.trim(), token).slice(0, 512)
            : null;
        const attrs = sanitizeAttributes(json.attributes, token);

        const now = Date.now();
        const hasStart = typeof json.startMs === "number" && Number.isFinite(json.startMs);
        const hasEnd = typeof json.endMs === "number" && Number.isFinite(json.endMs);
        const hasDur = typeof json.durationMs === "number" && Number.isFinite(json.durationMs);
        const durationMs = hasDur ? Math.max(0, json.durationMs) : 0;
        const startMs = hasStart
          ? json.startMs
          : hasEnd && hasDur
            ? json.endMs - durationMs
            : hasDur
              ? now - durationMs
              : now;
        const endMs = hasEnd ? json.endMs : hasStart && hasDur ? startMs + durationMs : now;

        let recorded = null;
        if (phase === "start") {
          recorded = {
            traceId: effectiveTraceId,
            spanId: effectiveSpanId,
            parentSpanId: effectiveParentSpanId,
            name: redactText(rawName, token).slice(0, 128) || "unnamed",
            kind,
            startMs,
            endMs: null,
            status: "UNSET",
            statusMessage: null,
            attributes: attrs,
          };
          state.spansById.set(effectiveSpanId, recorded);
        } else if (phase === "end") {
          const existing = state.spansById.get(rawSpanId);
          if (!existing) {
            sendResponse(res, 404, "Span not found");
            return;
          }
          recorded = {
            ...existing,
            endMs: Math.max(existing.startMs, endMs),
            status,
            statusMessage: statusMessage || existing.statusMessage,
            attributes: { ...existing.attributes, ...attrs },
          };
          state.spansById.set(rawSpanId, recorded);
        } else {
          recorded = {
            traceId: effectiveTraceId,
            spanId: effectiveSpanId,
            parentSpanId: effectiveParentSpanId,
            name: redactText(rawName, token).slice(0, 128) || "unnamed",
            kind,
            startMs,
            endMs: Math.max(startMs, endMs),
            status,
            statusMessage,
            attributes: attrs,
          };
          state.spansById.set(effectiveSpanId, recorded);
        }

        state.updatedAtMs = Date.now();
        sendResponse(
          res,
          200,
          JSON.stringify({
            ok: true,
            traceId: recorded.traceId,
            spanId: recorded.spanId,
            parentSpanId: recorded.parentSpanId ?? null,
          }),
          "application/json; charset=utf-8"
        );
        return;
      }

      if (method === "GET" && pathname === "/sessions") {
        const payload = {
          schemaVersion: SCHEMA_VERSION,
          currentSessionId: state.sessionId,
          previousAbnormalSessionId: null,
          sessions: [buildSessionSummaryObject()],
        };
        sendResponse(res, 200, JSON.stringify(payload, null, 2), "application/json; charset=utf-8");
        return;
      }

      if (method === "GET" && pathname.startsWith("/sessions/")) {
        const rawSelector = pathname.slice("/sessions/".length);
        let selector;
        try {
          selector = decodeURIComponent(rawSelector);
        } catch {
          sendResponse(res, 400, "Invalid selector");
          return;
        }
        const format = (searchParams.get("format") || "ai").toLowerCase();
        if (!SUPPORTED_FORMATS.has(format)) {
          sendResponse(res, 400, `Invalid format: ${format}`);
          return;
        }
        const granularity = searchParams.get("granularity") || "summary-and-errors";
        if (format === "otlp" && !SUPPORTED_GRANULARITIES.has(granularity)) {
          sendResponse(res, 400, `Invalid granularity: ${granularity}`);
          return;
        }
        if (!resolveSelector(selector)) {
          sendResponse(res, 404, "Session not found");
          return;
        }
        if (format === "otlp") {
          sendResponse(res, 200, renderOtlpJson(granularity), "application/json; charset=utf-8");
        } else if (format === "json") {
          sendResponse(res, 200, renderJsonBundle(), "application/json; charset=utf-8");
        } else if (format === "raw") {
          sendResponse(res, 200, renderRawTimeline(), "text/plain; charset=utf-8");
        } else {
          sendResponse(res, 200, renderAiMarkdown(), "text/plain; charset=utf-8");
        }
        return;
      }

      if (method === "POST" && pathname === "/otlp/flush") {
        const trimmed = body.trim();
        let selector = null;
        if (trimmed) {
          let parsed = null;
          if (trimmed.startsWith("{")) {
            try {
              parsed = JSON.parse(trimmed);
            } catch {
              parsed = null;
            }
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            sendResponse(res, 400, "Invalid JSON payload");
            return;
          }
          if (typeof parsed.selector === "string" && parsed.selector.trim()) {
            selector = parsed.selector.trim();
          }
        }
        if (selector && !resolveSelector(selector)) {
          sendResponse(res, 404, "Session not found");
          return;
        }
        const resp = {
          ok: true,
          enabled: false,
          enqueued: 0,
          flushed: 0,
          failed: 0,
          remaining: 0,
          skippedReason: "ci_host_bridge_noop",
        };
        sendResponse(res, 200, JSON.stringify(resp), "application/json; charset=utf-8");
        return;
      }

      sendResponse(res, 404, "Not Found");
    } catch (err) {
      const safeErr = redactText(err instanceof Error ? err.message : String(err), token);
      if (!res.headersSent) {
        sendResponse(res, 500, `Internal Error: ${safeErr}`);
      } else {
        res.end();
      }
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("listening", onListen);
      reject(err);
    };
    const onListen = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListen);
    server.listen(port, "127.0.0.1");
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : Number(port);
  state.adminPort = actualPort;

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await new Promise((resolve) => {
      try {
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  return {
    port: actualPort,
    token,
    sessionId,
    close,
  };
}

const USAGE = [
  "Usage: node scripts/ci-host-bridge.mjs [options]",
  "",
  "Options:",
  "  --port <n>            TCP port on 127.0.0.1 (default: 0)",
  "  --token-file <path>   Write active X-KuCode-Token to file (0600)",
  "  --ready-file <path>   Write bound port number once listening",
  "  --workspace-dir <dir> Workspace directory reported in host status",
  "  --package-name <pkg>  Package name (default: dev.koduki.kucode.debug)",
  "  --app-name <name>     App name (default: KuCode Dev)",
  "  --build-sha <sha>     Build SHA metadata (default: ci)",
  "  --runtime-version <v> Runtime version (default: 0.12.1-ci)",
  "  -h, --help            Show this help message",
].join("\n");

function parseCliArgs(argv) {
  const opts = {
    port: 0,
    tokenFile: null,
    readyFile: null,
    workspaceDir: process.cwd(),
    packageName: "dev.koduki.kucode.debug",
    appName: "KuCode Dev",
    buildSha: "ci",
    runtimeVersion: "0.12.1-ci",
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const readVal = (flag) => {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return argv[i];
    };

    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const val = Number(readVal("--port"));
      if (!Number.isInteger(val) || val < 0 || val > 65535) {
        throw new Error("Invalid --port value");
      }
      opts.port = val;
    } else if (arg === "--token-file" || arg.startsWith("--token-file=")) {
      opts.tokenFile = readVal("--token-file");
    } else if (arg === "--ready-file" || arg.startsWith("--ready-file=")) {
      opts.readyFile = readVal("--ready-file");
    } else if (arg === "--workspace-dir" || arg.startsWith("--workspace-dir=")) {
      opts.workspaceDir = readVal("--workspace-dir");
    } else if (arg === "--package-name" || arg.startsWith("--package-name=")) {
      opts.packageName = readVal("--package-name");
    } else if (arg === "--app-name" || arg.startsWith("--app-name=")) {
      opts.appName = readVal("--app-name");
    } else if (arg === "--build-sha" || arg.startsWith("--build-sha=")) {
      opts.buildSha = readVal("--build-sha");
    } else if (arg === "--runtime-version" || arg.startsWith("--runtime-version=")) {
      opts.runtimeVersion = readVal("--runtime-version");
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function writeAtomicFile(targetPath, content, mode = 0o644) {
  const abs = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, abs);
}

export async function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  const bridge = await startCiHostBridge({
    port: opts.port,
    workspaceDir: opts.workspaceDir,
    packageName: opts.packageName,
    appName: opts.appName,
    buildSha: opts.buildSha,
    runtimeVersion: opts.runtimeVersion,
  });

  if (opts.tokenFile) {
    writeAtomicFile(opts.tokenFile, `${bridge.token}\n`, 0o600);
  }
  if (opts.readyFile) {
    writeAtomicFile(opts.readyFile, `${bridge.port}\n`, 0o644);
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await bridge.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return bridge;
}

const isMain =
  Boolean(process.argv[1]) &&
  fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
