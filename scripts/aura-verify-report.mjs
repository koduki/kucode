#!/usr/bin/env node
/**
 * Structured report generator for XREAL AURA real-device verification bundles.
 * Zero external dependencies (Node 22+ stdlib only).
 *
 * Reads check records from `<outDir>/results.jsonl` + optional metadata/logs and emits:
 * - `<outDir>/results.json` (schema: `kucode-aura-verify-v1`)
 * - `<outDir>/SUMMARY.md`   (issue-mapped GitHub evidence table for #17..#27)
 *
 * Truthfulness invariant (spec.md §5.5):
 * - Unexecuted automated checks and all manual XR physical gates remain `NOT RUN`.
 * - Sensitive tokens/secrets are redacted before writing report artifacts.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MANUAL_GATES = [
  { id: "manual-xr-ime", label: "XR IME (Japanese Enter commit without extra newline)", issues: [17, 27] },
  { id: "manual-xr-focus", label: "XR multi-window focus return & first keystroke to editor", issues: [17, 27] },
  { id: "manual-xr-manager", label: "Management UI round-trip (unsaved buffer, cursor, terminal)", issues: [17, 27] },
  { id: "manual-stable-refusal", label: "Stable target refusal & variant isolation (name/icon/appId/origin)", issues: [17, 22, 24] },
  { id: "manual-concurrent-use", label: "Concurrent Stable + Dev windows (thermal/PSS/UI responsiveness)", issues: [17, 24, 25] },
  { id: "manual-dev-failure", label: "Ordinary Dev failure + restart with Stable workspace/ACP intact", issues: [17, 24] },
  { id: "manual-diag-share", label: "Dev Share diagnostic bundle -> Stable import under /workspace/diagnostics-import", issues: [17, 24, 27] },
  { id: "manual-recovery", label: "Disposable Dev failed update/low-space & backup-preserving reset/restore", issues: [17, 19] },
  { id: "manual-ext-ui", label: "kucode-android extension commands & Tasks in trusted/untrusted workspaces", issues: [17, 21, 23] },
  { id: "manual-e2e-ai", label: "End-to-end: Stable AI analyzes imported Dev report, edits, rebuilds & retests", issues: [17, 27] },
];

export const ISSUE_MATRIX = [
  {
    number: 18,
    code: "SH-01",
    title: "AURA ARM64 Android SDK/AGP/Gradle feasibility",
    requiredChecks: ["env-arch", "sdk-doctor", "gradle-build-and-tests", "apk-verify"],
    manualGateIds: [],
  },
  {
    number: 19,
    code: "SH-02",
    title: "Persistent Debian & managed asset lifecycle separation",
    requiredChecks: ["persistence-sentinels"],
    manualGateIds: ["manual-recovery"],
  },
  {
    number: 21,
    code: "SH-04",
    title: "On-demand SDK environment & PATH consistency",
    requiredChecks: ["sdk-doctor", "shell-path-parity"],
    manualGateIds: ["manual-ext-ui"],
  },
  {
    number: 22,
    code: "SH-05",
    title: "ADB-free Android Host Bridge APK install & launch",
    requiredChecks: ["kucode-capabilities", "bridge-invalid-path-refusal", "bridge-install-launch"],
    manualGateIds: ["manual-stable-refusal"],
  },
  {
    number: 23,
    code: "SH-06",
    title: "Independent kucode-android extension module",
    requiredChecks: ["node-tests", "gradle-build-and-tests"],
    manualGateIds: ["manual-ext-ui"],
  },
  {
    number: 24,
    code: "SH-07",
    title: "Concurrent Stable/Dev operation & safe diagnostic sharing",
    requiredChecks: ["kucode-capabilities", "bridge-install-launch"],
    manualGateIds: ["manual-stable-refusal", "manual-concurrent-use", "manual-dev-failure", "manual-diag-share"],
  },
  {
    number: 25,
    code: "SH-08",
    title: "Flight Recorder self-host observability",
    requiredChecks: ["gradle-build-and-tests", "flight-recorder-export"],
    manualGateIds: ["manual-concurrent-use"],
  },
  {
    number: 26,
    code: "SH-09",
    title: "General Linux toolchain AURA smoke tests",
    requiredChecks: ["language-smoke"],
    manualGateIds: [],
  },
  {
    number: 27,
    code: "SH-10",
    title: "AURA real-device self-host E2E acceptance gate",
    requiredChecks: [
      "env-arch",
      "kucode-capabilities",
      "sdk-doctor",
      "shell-path-parity",
      "persistence-sentinels",
      "guards",
      "oracles-node",
      "runtime-assets",
      "python-tests",
      "node-tests",
      "gradle-build-and-tests",
      "apk-verify",
      "bridge-invalid-path-refusal",
      "bridge-install-launch",
      "language-smoke",
      "flight-recorder-export",
    ],
    manualGateIds: MANUAL_GATES.map((g) => g.id),
  },
  {
    number: 17,
    code: "Epic",
    title: "AURA self-hosted KuCode development environment",
    requiredChecks: [
      "env-arch",
      "kucode-capabilities",
      "sdk-doctor",
      "shell-path-parity",
      "persistence-sentinels",
      "gradle-build-and-tests",
      "apk-verify",
      "bridge-install-launch",
      "language-smoke",
      "flight-recorder-export",
    ],
    manualGateIds: MANUAL_GATES.map((g) => g.id),
  },
];

const REDACT_RULES = [
  { re: /((?:[?&]|\b)(?:tkn|token|vscode-tkn)=)[^\s&;'"`)]+/gi, replacement: "$1[REDACTED]" },
  { re: /\b(KUCODE_ADMIN_TOKEN\s*[:=]\s*)[^\s'"`,;]+/gi, replacement: "$1[REDACTED]" },
  { re: /\b(X-KuCode-Token\s*[:=]\s*)[^\s'"`,;]+/gi, replacement: "$1[REDACTED]" },
  { re: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, replacement: "$1[REDACTED]" },
  { re: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, replacement: "[REDACTED_GH_TOKEN]" },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: "[REDACTED_GH_PAT]" },
  { re: /\bsk-(?:proj-|ant-)[A-Za-z0-9_-]{20,}\b/g, replacement: "[REDACTED_API_KEY]" },
];

export function redactText(input) {
  let out = String(input ?? "");
  for (const { re, replacement } of REDACT_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}

export function normalizeStatus(raw) {
  const upper = String(raw || "").trim().toUpperCase();
  if (upper === "PASS" || upper === "PASSED") return "PASS";
  if (upper === "FAIL" || upper === "FAILED") return "FAIL";
  return "NOT RUN";
}

export function parseLanguageTsv(tsvText) {
  const rows = [];
  const lines = String(tsvText || "").split(/\r?\n/).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || (i === 0 && line.startsWith("test\t"))) continue;
    const [name, status, durationRaw] = line.split("\t");
    if (!name) continue;
    rows.push({
      name: name.trim(),
      status: normalizeStatus(status),
      durationSec: Number.isFinite(Number(durationRaw)) ? Number(durationRaw) : 0,
    });
  }
  return rows;
}

export function parseJunitXmlString(xmlText) {
  const text = String(xmlText || "");
  const suiteMatch = text.match(/<testsuite\b([^>]*)>/);
  if (!suiteMatch) return null;
  const attrs = suiteMatch[1];
  const getAttr = (name) => {
    const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
    return m ? m[1] : "";
  };
  return {
    name: getAttr("name") || "unknown",
    tests: Number(getAttr("tests") || 0),
    failures: Number(getAttr("failures") || 0),
    errors: Number(getAttr("errors") || 0),
    skipped: Number(getAttr("skipped") || 0),
    timeSec: Number(getAttr("time") || 0),
  };
}

export function loadJsonSafe(filePath, fallback = null) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function loadResultsJsonl(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const entries = [];
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      entries.push({
        id: String(parsed.id || "unknown"),
        phase: String(parsed.phase || "unknown"),
        issues: Array.isArray(parsed.issues) ? parsed.issues.map(Number).filter(Number.isFinite) : [],
        status: normalizeStatus(parsed.status),
        durationSec: Number.isFinite(Number(parsed.durationSec)) ? Number(parsed.durationSec) : 0,
        detail: redactText(parsed.detail || ""),
      });
    } catch {
      // Ignore malformed line while preserving valid check records.
    }
  }
  return entries;
}

export function evaluateIssueReadiness(checks, manualGates = MANUAL_GATES) {
  const checkById = new Map();
  for (const c of checks) {
    checkById.set(c.id, c);
  }
  const manualById = new Map();
  for (const g of manualGates) {
    manualById.set(g.id, normalizeStatus(g.status || "NOT RUN"));
  }

  return ISSUE_MATRIX.map((spec) => {
    const autoStatuses = spec.requiredChecks.map((id) => ({
      id,
      status: checkById.get(id)?.status || "NOT RUN",
    }));
    const manualStatuses = spec.manualGateIds.map((id) => ({
      id,
      status: manualById.get(id) || "NOT RUN",
    }));

    const autoFailed = autoStatuses.filter((x) => x.status === "FAIL").map((x) => x.id);
    const autoNotRun = autoStatuses.filter((x) => x.status === "NOT RUN").map((x) => x.id);
    const manualPending = manualStatuses.filter((x) => x.status !== "PASS").map((x) => x.id);

    let automatedVerdict = "PASS";
    if (autoFailed.length > 0) automatedVerdict = "FAIL";
    else if (autoNotRun.length > 0) automatedVerdict = "NOT RUN";

    const readyToClose = automatedVerdict === "PASS" && manualPending.length === 0;
    return {
      number: spec.number,
      code: spec.code,
      title: spec.title,
      automatedVerdict,
      autoFailed,
      autoNotRun,
      manualPendingCount: manualPending.length,
      manualPending,
      readyToClose,
    };
  });
}

export function buildVerificationReport({ meta = {}, checks = [], languages = [], junitHighlights = [] }) {
  const sanitizedChecks = checks.map((c) => ({
    ...c,
    status: normalizeStatus(c.status),
    detail: redactText(c.detail || ""),
  }));
  const manualGates = MANUAL_GATES.map((g) => ({
    ...g,
    status: "NOT RUN",
  }));
  const issues = evaluateIssueReadiness(sanitizedChecks, manualGates);

  const counts = {
    pass: sanitizedChecks.filter((c) => c.status === "PASS").length,
    fail: sanitizedChecks.filter((c) => c.status === "FAIL").length,
    notRun: sanitizedChecks.filter((c) => c.status === "NOT RUN").length,
    manualNotRun: manualGates.length,
  };

  return {
    schema: "kucode-aura-verify-v1",
    generatedAtUtc: new Date().toISOString(),
    meta: {
      arch: String(meta.arch || "unknown"),
      kernel: redactText(meta.kernel || "unknown"),
      gitHead: String(meta.gitHead || "unknown"),
      hostPackage: String(meta.hostPackage || "unknown"),
      installMode: String(meta.installMode || "unknown"),
      canInstall: typeof meta.canInstall === "boolean" ? meta.canInstall : null,
      notifications: typeof meta.notifications === "boolean" ? meta.notifications : null,
      javaHome: redactText(meta.javaHome || "unknown"),
      apkSha256: String(meta.apkSha256 || "NOT RUN"),
      phasesRequested: String(meta.phasesRequested || "all"),
    },
    counts,
    checks: sanitizedChecks,
    languages,
    junitHighlights,
    manualGates,
    issues,
  };
}

export function renderSummaryMarkdown(report) {
  const lines = [];
  lines.push("# KuCode XREAL AURA Real-Device Verification Summary");
  lines.push("");
  lines.push(`- **Generated (UTC)**: \`${report.generatedAtUtc}\``);
  lines.push(`- **Architecture / Kernel**: \`${report.meta.arch}\` / \`${report.meta.kernel}\``);
  lines.push(`- **Git HEAD**: \`${report.meta.gitHead}\``);
  lines.push(`- **Host Package**: \`${report.meta.hostPackage}\` (installMode=\`${report.meta.installMode}\`, canInstall=\`${report.meta.canInstall}\`, notifications=\`${report.meta.notifications}\`)`);
  lines.push(`- **JDK (\`JAVA_HOME\`)**: \`${report.meta.javaHome}\``);
  lines.push(`- **Built Debug APK SHA-256**: \`${report.meta.apkSha256}\``);
  lines.push(`- **Automated Checks**: **${report.counts.pass} PASS**, **${report.counts.fail} FAIL**, **${report.counts.notRun} NOT RUN** | **Manual XR Gates**: **${report.counts.manualNotRun} NOT RUN**`);
  lines.push("");
  lines.push("> Truthfulness Invariant (`spec.md` §5.5): Unexecuted checks and all physical/manual XR gates are strictly marked `NOT RUN`. Never mark an issue closed until both automated and manual real-device criteria pass.");
  lines.push("");

  lines.push("## 1. Automated Verification Results");
  lines.push("");
  lines.push("| Check | Phase | Issues | Status | Duration | Detail |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const c of report.checks) {
    const issueRefs = c.issues.length > 0 ? c.issues.map((n) => `#${n}`).join(", ") : "-";
    const safeDetail = String(c.detail || "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
    lines.push(`| \`${c.id}\` | ${c.phase} | ${issueRefs} | **${c.status}** | ${c.durationSec}s | ${safeDetail} |`);
  }
  lines.push("");

  if (report.junitHighlights.length > 0) {
    lines.push("## 2. Key JVM Regression Timings");
    lines.push("");
    lines.push("| Suite | Tests | Failures | Errors | Skipped | Time |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const j of report.junitHighlights) {
      lines.push(`| \`${j.name}\` | ${j.tests} | ${j.failures} | ${j.errors} | ${j.skipped} | ${j.timeSec}s |`);
    }
    lines.push("");
  }

  if (report.languages.length > 0) {
    lines.push("## 3. Language Toolchain Smoke (`SH-09` #26)");
    lines.push("");
    lines.push("| Language | Status | Duration |");
    lines.push("| --- | --- | --- |");
    for (const l of report.languages) {
      lines.push(`| \`${l.name}\` | **${l.status}** | ${l.durationSec}s |`);
    }
    lines.push("");
  }

  lines.push("## 4. Manual Physical XR Gates (Always `NOT RUN` by Script)");
  lines.push("");
  lines.push("| Gate ID | Check | Issues | Status |");
  lines.push("| --- | --- | --- | --- |");
  for (const g of report.manualGates) {
    lines.push(`| \`${g.id}\` | ${g.label} | ${g.issues.map((n) => `#${n}`).join(", ")} | **${g.status}** |`);
  }
  lines.push("");

  lines.push("## 5. GitHub Issue Readiness (`#17`–`#27`)");
  lines.push("");
  lines.push("| Issue | Code | Automated | Manual Pending | Ready to Close? | Remaining Gaps |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const iss of report.issues) {
    const gaps = [];
    if (iss.autoFailed.length > 0) gaps.push(`FAIL: ${iss.autoFailed.join(", ")}`);
    if (iss.autoNotRun.length > 0) gaps.push(`AUTO NOT RUN: ${iss.autoNotRun.join(", ")}`);
    if (iss.manualPending.length > 0) gaps.push(`MANUAL: ${iss.manualPending.join(", ")}`);
    lines.push(
      `| #${iss.number} | ${iss.code} | **${iss.automatedVerdict}** | ${iss.manualPendingCount} | ${iss.readyToClose ? "YES" : "NO"} | ${gaps.length > 0 ? gaps.join("; ") : "None"} |`,
    );
  }
  lines.push("");

  return lines.join("\n");
}

export function generateReportForDir(outDir) {
  const absOut = path.resolve(outDir);
  const meta = loadJsonSafe(path.join(absOut, "meta.json"), {});
  const caps = loadJsonSafe(path.join(absOut, "android-capabilities.json"), null);
  const doctor = loadJsonSafe(path.join(absOut, "sdk-doctor.json"), null);

  if (caps && typeof caps === "object") {
    if (caps.packageName) meta.hostPackage = caps.packageName;
    if (caps.installMode) meta.installMode = caps.installMode;
    if (typeof caps.canInstall === "boolean") meta.canInstall = caps.canInstall;
    if (typeof caps.notifications === "boolean") meta.notifications = caps.notifications;
  }
  if (doctor && typeof doctor === "object" && doctor.javaHome) {
    meta.javaHome = doctor.javaHome;
  }

  const apkShaPath = path.join(absOut, "apk.sha256");
  if (fs.existsSync(apkShaPath)) {
    const first = fs.readFileSync(apkShaPath, "utf8").trim().split(/\s+/)[0];
    if (first) meta.apkSha256 = first;
  }

  const checks = loadResultsJsonl(path.join(absOut, "results.jsonl"));
  const langTsvPath = path.join(absOut, "languages", "results.tsv");
  const languages = fs.existsSync(langTsvPath) ? parseLanguageTsv(fs.readFileSync(langTsvPath, "utf8")) : [];

  const junitHighlights = [];
  const junitDir = path.join(absOut, "junit-highlights");
  if (fs.existsSync(junitDir)) {
    for (const file of fs.readdirSync(junitDir).filter((f) => f.endsWith(".xml")).sort()) {
      const parsed = parseJunitXmlString(fs.readFileSync(path.join(junitDir, file), "utf8"));
      if (parsed) junitHighlights.push(parsed);
    }
  }

  const report = buildVerificationReport({ meta, checks, languages, junitHighlights });
  fs.writeFileSync(path.join(absOut, "results.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(absOut, "SUMMARY.md"), renderSummaryMarkdown(report), "utf8");
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = process.argv[2];
  if (!outDir) {
    console.error("Usage: node scripts/aura-verify-report.mjs <evidence-dir>");
    process.exit(1);
  }
  const report = generateReportForDir(outDir);
  console.log(
    `[aura-verify-report] Wrote SUMMARY.md & results.json (PASS=${report.counts.pass}, FAIL=${report.counts.fail}, NOT_RUN=${report.counts.notRun}, MANUAL_NOT_RUN=${report.counts.manualNotRun}).`,
  );
}
