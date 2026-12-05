/**
 * KuCode repository-specific Overlay guards (executed synchronously by Karakuri `run-all-guards.mjs`).
 *
 * Enforces Kotlin suppression allowlists, Workspace Trust & ACP scoping, kucode-android vs
 * kucode-tools module isolation, dangling-symlink / Webview XSS guards, strict nonce-CSP
 * inline-style checks, Android XR/PRoot packaging invariants, and runtime asset lock integrity.
 */
import fs from "node:fs";
import path from "node:path";

const SELF_GUARD_FILES = new Set([
  "scripts/guards/core-guards.mjs",
  "scripts/guards/run-all-guards.mjs",
  "scripts/guards/repo-guards.mjs",
  "scripts/guards/ci-log-compressor.mjs",
  "tests/agentic-harness.test.cjs",
]);

// Existing audited Kotlin suppressions (new additions are blocked by default).
const ALLOWED_KOTLIN_SUPPRESSIONS = new Map([
  [
    "android/app/src/main/java/dev/koduki/kucode/MainActivity.kt",
    new Set(['@SuppressLint("SetJavaScriptEnabled")', '@SuppressLint("BatteryLife")']),
  ],
  [
    "android/app/src/main/java/dev/koduki/kucode/SessionTelemetryManager.kt",
    new Set(['@Suppress("DEPRECATION")']),
  ],
]);

// strict nonce-CSP WebView inline style attribute scanner
const WEBVIEW_CSP_TARGET_RE = /^android\/app\/src\/main\/assets\/.+\.(?:html|js|cjs|mjs|ts|tsx)$/;

function stripHtmlScriptBlocksPreservingLines(content) {
  return content.replace(
    /<!--[\s\S]*?-->|<script\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/script\s*>/gi,
    (match) => match.replace(/[^\n]/g, " "),
  );
}

function hasStrictNonceStyleCsp(content) {
  if (!/Content-Security-Policy/i.test(content)) {
    return false;
  }
  const styleSrcRe = /(?<![A-Za-z0-9_-])style-src\s+([^;">`]+)/gi;
  let match;
  while ((match = styleSrcRe.exec(content)) !== null) {
    const directiveValue = match[1];
    if (/'nonce-/i.test(directiveValue) && !/'unsafe-(?:inline|hashes)\\?'/i.test(directiveValue)) {
      return true;
    }
  }
  return false;
}

function countLineNumberAtOffset(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
    }
  }
  return line;
}

function findStrictCspInlineStyleAttributes(content) {
  const masked = stripHtmlScriptBlocksPreservingLines(content);
  if (!hasStrictNonceStyleCsp(masked)) {
    return [];
  }

  const findings = [];
  const openTagRe = /<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  const attrRe = /([^\s="'<>/]+)(?:\s*=\s*(?:\\?"[^"]*"|\\?'[^']*'|[^\s"'=<>`]+))?/g;

  let tagMatch;
  while ((tagMatch = openTagRe.exec(masked)) !== null) {
    const tagName = tagMatch[1];
    const attrSection = tagMatch[2];
    if (!attrSection || !/style/i.test(attrSection)) {
      continue;
    }
    const attrSectionStart = tagMatch.index + 1 + tagName.length;
    attrRe.lastIndex = 0;
    let attrMatch;
    while ((attrMatch = attrRe.exec(attrSection)) !== null) {
      const attrName = attrMatch[1];
      if (attrName.toLowerCase() !== "style") {
        continue;
      }
      if (attrMatch.index === 0 || !/\s/.test(attrSection[attrMatch.index - 1])) {
        continue;
      }
      if (!/^style\s*=\s*\\?["']/i.test(attrMatch[0])) {
        continue;
      }
      const attrOffset = attrSectionStart + attrMatch.index;
      findings.push({
        tagName,
        line: countLineNumberAtOffset(masked, attrOffset),
      });
    }
  }

  return findings;
}

const JS_REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "of",
  "new",
  "await",
  "yield",
]);

const JS_REGEX_PREFIX_PUNCT = new Set([
  "(", "[", "{", "}", ",", ";", ":", "=", "!", "?", "&", "|", "^", "~", "+", "-", "*", "%", "<", ">",
]);

function createJsCommentStripState() {
  return {
    inBlockComment: false,
    canStartRegex: true,
    templateStack: [],
  };
}

function stripInlineTemplateSegmentComments(segment, atLineStart) {
  if (!segment) return "";
  if (atLineStart) {
    const trimmed = segment.trimStart();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) {
      return "";
    }
  }
  let out = "";
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    const next = segment[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < segment.length) {
        out += next;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/" && segment[i - 1] !== "\\") {
      break;
    }
    if (ch === "/" && next === "*" && segment[i - 1] !== "\\") {
      const closeIdx = segment.indexOf("*/", i + 2);
      if (closeIdx !== -1) {
        out += " ";
        i = closeIdx + 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function stripJsCommentsForLine(lineText, state = createJsCommentStripState()) {
  let out = "";
  let quote = null;
  let i = 0;

  const topMode = () => state.templateStack[state.templateStack.length - 1];

  while (i < lineText.length) {
    const mode = topMode();

    // Inside raw template literal text (not inside ${...}): never set persistent JS inBlockComment.
    if (mode && mode.kind === "template") {
      const segStart = i;
      const atLineStart = segStart === 0;
      let seg = "";
      let closedOrExpr = false;

      while (i < lineText.length) {
        const ch = lineText[i];
        const next = lineText[i + 1];
        if (ch === "\\" && i + 1 < lineText.length) {
          seg += ch + next;
          i += 2;
          continue;
        }
        if (ch === "`") {
          state.templateStack.pop();
          state.canStartRegex = false;
          out += stripInlineTemplateSegmentComments(seg, atLineStart) + "`";
          i += 1;
          closedOrExpr = true;
          break;
        }
        if (ch === "$" && next === "{") {
          state.templateStack.push({ kind: "expr", braceDepth: 0 });
          state.canStartRegex = true;
          out += stripInlineTemplateSegmentComments(seg, atLineStart) + "${";
          i += 2;
          closedOrExpr = true;
          break;
        }
        seg += ch;
        i += 1;
      }

      if (!closedOrExpr) {
        out += stripInlineTemplateSegmentComments(seg, atLineStart);
      }
      continue;
    }

    const ch = lineText[i];
    const next = lineText[i + 1];

    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        out += " ";
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < lineText.length) {
        out += next;
        i += 2;
      } else if (ch === quote) {
        quote = null;
        state.canStartRegex = false;
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "`") {
      state.templateStack.push({ kind: "template" });
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      break;
    }

    if (ch === "/" && next === "*") {
      state.inBlockComment = true;
      out += " ";
      i += 2;
      continue;
    }

    if (ch === "/" && state.canStartRegex) {
      // Scan JS regex literal (/.../flags) respecting character classes [...] and \ escapes.
      out += ch;
      i += 1;
      let inCharClass = false;
      while (i < lineText.length) {
        const rch = lineText[i];
        out += rch;
        i += 1;
        if (rch === "\\" && i < lineText.length) {
          out += lineText[i];
          i += 1;
          continue;
        }
        if (inCharClass) {
          if (rch === "]") inCharClass = false;
        } else if (rch === "[") {
          inCharClass = true;
        } else if (rch === "/") {
          while (i < lineText.length && /[a-zA-Z]/.test(lineText[i])) {
            out += lineText[i];
            i += 1;
          }
          break;
        }
      }
      state.canStartRegex = false;
      continue;
    }

    if (mode && mode.kind === "expr") {
      if (ch === "{") {
        mode.braceDepth += 1;
        state.canStartRegex = true;
        out += ch;
        i += 1;
        continue;
      }
      if (ch === "}") {
        if (mode.braceDepth === 0) {
          state.templateStack.pop();
        } else {
          mode.braceDepth -= 1;
          state.canStartRegex = true;
        }
        out += ch;
        i += 1;
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < lineText.length && /[A-Za-z0-9_$]/.test(lineText[end])) {
        end += 1;
      }
      const word = lineText.slice(i, end);
      out += word;
      state.canStartRegex = JS_REGEX_PREFIX_KEYWORDS.has(word);
      i = end;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      out += ch;
      state.canStartRegex = false;
      i += 1;
      continue;
    }

    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      out += ch + next;
      state.canStartRegex = false;
      i += 2;
      continue;
    }

    if (JS_REGEX_PREFIX_PUNCT.has(ch) || ch === "/") {
      out += ch;
      state.canStartRegex = true;
      i += 1;
      continue;
    }

    if (ch === ")" || ch === "]" || ch === ".") {
      out += ch;
      state.canStartRegex = false;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function cloneJsCommentStripState(state) {
  return {
    inBlockComment: state.inBlockComment,
    canStartRegex: state.canStartRegex,
    templateStack: state.templateStack.map((entry) => ({ ...entry })),
  };
}

function extractJsRegexLiterals(codeLine, initialState = null) {
  const literals = [];
  let canStartRegex = initialState ? initialState.canStartRegex : true;
  const templateStack = initialState
    ? initialState.templateStack.map((entry) => ({ ...entry }))
    : [];
  let quote = null;
  let i = 0;

  const topMode = () => templateStack[templateStack.length - 1];

  while (i < codeLine.length) {
    const mode = topMode();

    if (mode && mode.kind === "template") {
      const ch = codeLine[i];
      const next = codeLine[i + 1];
      if (ch === "\\" && i + 1 < codeLine.length) {
        i += 2;
        continue;
      }
      if (ch === "`") {
        templateStack.pop();
        canStartRegex = false;
        i += 1;
        continue;
      }
      if (ch === "$" && next === "{") {
        templateStack.push({ kind: "expr", braceDepth: 0 });
        canStartRegex = true;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    const ch = codeLine[i];
    const next = codeLine[i + 1];

    if (quote) {
      if (ch === "\\" && i + 1 < codeLine.length) {
        i += 2;
      } else if (ch === quote) {
        quote = null;
        canStartRegex = false;
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }

    if (ch === "`") {
      templateStack.push({ kind: "template" });
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      break;
    }

    if (ch === "/" && next === "*") {
      const closeIdx = codeLine.indexOf("*/", i + 2);
      if (closeIdx === -1) {
        break;
      }
      i = closeIdx + 2;
      continue;
    }

    if (ch === "/" && canStartRegex) {
      // Scan JS regex literal (/.../flags) respecting character classes [...] and \ escapes.
      i += 1;
      const bodyStart = i;
      let inCharClass = false;
      let closed = false;
      while (i < codeLine.length) {
        const rch = codeLine[i];
        i += 1;
        if (rch === "\\" && i < codeLine.length) {
          i += 1;
          continue;
        }
        if (inCharClass) {
          if (rch === "]") inCharClass = false;
        } else if (rch === "[") {
          inCharClass = true;
        } else if (rch === "/") {
          closed = true;
          break;
        }
      }
      if (closed) {
        literals.push(codeLine.slice(bodyStart, i - 1));
        while (i < codeLine.length && /[a-zA-Z]/.test(codeLine[i])) {
          i += 1;
        }
      }
      canStartRegex = false;
      continue;
    }

    if (mode && mode.kind === "expr") {
      if (ch === "{") {
        mode.braceDepth += 1;
        canStartRegex = true;
        i += 1;
        continue;
      }
      if (ch === "}") {
        if (mode.braceDepth === 0) {
          templateStack.pop();
        } else {
          mode.braceDepth -= 1;
          canStartRegex = true;
        }
        i += 1;
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < codeLine.length && /[A-Za-z0-9_$]/.test(codeLine[end])) {
        end += 1;
      }
      const word = codeLine.slice(i, end);
      canStartRegex = JS_REGEX_PREFIX_KEYWORDS.has(word);
      i = end;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      canStartRegex = false;
      i += 1;
      continue;
    }

    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      canStartRegex = false;
      i += 2;
      continue;
    }

    if (JS_REGEX_PREFIX_PUNCT.has(ch) || ch === "/") {
      canStartRegex = true;
      i += 1;
      continue;
    }

    if (ch === ")" || ch === "]" || ch === ".") {
      canStartRegex = false;
      i += 1;
      continue;
    }

    i += 1;
  }

  return literals;
}

function createKotlinStripState() {
  return {
    blockCommentDepth: 0,
    inRawString: false,
  };
}

function stripKotlinCommentsAndStringsForLine(lineText, state = createKotlinStripState()) {
  let out = "";
  let inNormalString = false;
  let inCharLiteral = false;
  let i = 0;

  while (i < lineText.length) {
    const ch = lineText[i];
    const next = lineText[i + 1];

    if (state.blockCommentDepth > 0) {
      if (ch === "/" && next === "*") {
        state.blockCommentDepth += 1;
        i += 2;
      } else if (ch === "*" && next === "/") {
        state.blockCommentDepth -= 1;
        if (state.blockCommentDepth === 0) {
          out += " ";
        }
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (state.inRawString) {
      if (lineText.startsWith('"""', i)) {
        while (i + 3 < lineText.length && lineText[i + 3] === '"') {
          i += 1;
        }
        state.inRawString = false;
        out += " ";
        i += 3;
      } else {
        i += 1;
      }
      continue;
    }

    if (inNormalString) {
      if (ch === "\\" && i + 1 < lineText.length) {
        i += 2;
      } else if (ch === '"') {
        inNormalString = false;
        out += " ";
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (inCharLiteral) {
      if (ch === "\\" && i + 1 < lineText.length) {
        i += 2;
      } else if (ch === "'") {
        inCharLiteral = false;
        out += " ";
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      break;
    }

    if (ch === "/" && next === "*") {
      state.blockCommentDepth = 1;
      i += 2;
      continue;
    }

    if (lineText.startsWith('"""', i)) {
      state.inRawString = true;
      i += 3;
      continue;
    }

    if (ch === '"') {
      inNormalString = true;
      i += 1;
      continue;
    }

    if (ch === "'") {
      inCharLiteral = true;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

const ANDROID_MAIN_KT_RE = /^android\/app\/src\/main\/.+\.kt$/;
const ORACLE_NODE_TEST_RE = /(^|\/)tests\/oracle\/.+\.oracle\.test\.cjs$/;
const ORACLE_ASSERTION_OR_MATCH_CONTEXT_RE =
  /\b(?:assert\.\w+|expect)\s*\(|\.(?:includes|indexOf|startsWith|endsWith|match|test)\s*\(|\bnew\s+RegExp\s*\(/;
const ORACLE_EXACT_VERSION_PATTERNS = [
  {
    re: /versionCode(?:\s|\\{1,2}s[*+?]?)*=(?:\s|\\{1,2}s[*+?]?)*\d+/,
    label: "hardcoded versionCode equality",
    scoped: false,
  },
  {
    re: /versionName(?:\s|\\{1,2}s[*+?]?)*=(?:\s|\\{1,2}s[*+?]?)*["']\d+(?:\\{0,2}\.)\d+(?:\\{0,2}\.)\d+["']/,
    label: "hardcoded semver versionName equality",
    scoped: false,
  },
  {
    re: /RUNTIME_VERSION(?:\s|\\{1,2}s[*+?]?)*=(?:\s|\\{1,2}s[*+?]?)*["']\d+(?:\\{0,2}\.)\d+(?:\\{0,2}\.)\d+-debian12-openvscode-/,
    label: "hardcoded RUNTIME_VERSION exact release string",
    scoped: false,
  },
  {
    re: /\bassert\.(?:strictEqual|equal)\s*\([^,\n]*\b(?:toolsPkg|pkg|manifest)\.version\b[^,\n]*,\s*["']\d+\.\d+\.\d+["']/,
    label: "hardcoded package/manifest version equality assertion",
    scoped: true,
  },
];

export function runRepoGuards({
  repoRoot,
  files,
  changedOnly,
  shouldCheck,
  addViolation,
  readText,
  isTextCodeFile,
}) {
  for (const rel of files) {
    if (!isTextCodeFile(rel)) continue;

    const content = readText(rel);
    const lines = content.split("\n");
    const skipSelf = SELF_GUARD_FILES.has(rel);
    const isKucodeToolsJs =
      rel.startsWith("android/app/src/main/assets/kucode-tools/") && rel.endsWith(".js");
    const isAndroidMainKt = !skipSelf && ANDROID_MAIN_KT_RE.test(rel);
    const isOracleNodeTest = !skipSelf && ORACLE_NODE_TEST_RE.test(rel);
    const jsCommentState =
      isKucodeToolsJs || isOracleNodeTest ? createJsCommentStripState() : null;
    const kotlinStripState = isAndroidMainKt ? createKotlinStripState() : null;

    lines.forEach((lineText, idx) => {
      const lineNo = idx + 1;
      const preOracleJsState =
        isOracleNodeTest && jsCommentState ? cloneJsCommentStripState(jsCommentState) : null;
      const jsCodeLine = jsCommentState ? stripJsCommentsForLine(lineText, jsCommentState) : null;

      // Guard 3: forbid new @Suppress / @SuppressLint in Kotlin
      if (rel.endsWith(".kt")) {
        const supMatch = lineText.match(/@Suppress(?:Lint)?\([^)]*\)/);
        if (supMatch) {
          const allowed = ALLOWED_KOTLIN_SUPPRESSIONS.get(rel);
          if (!allowed || !allowed.has(supMatch[0])) {
            addViolation(
              "no-new-kotlin-suppress",
              rel,
              lineNo,
              `Unapproved Kotlin suppression '${supMatch[0]}'`,
              "Resolve the compiler/lint warning cleanly instead of adding @Suppress/@SuppressLint. If an Android API fallback truly requires it, ask the human to audit and allowlist it.",
            );
          }
        }
      }

      // Guard A: forbid java.lang.ProcessHandle in Android main Kotlin sources (API 34-36 unsupported)
      if (isAndroidMainKt) {
        const kotlinCodeLine = stripKotlinCommentsAndStringsForLine(lineText, kotlinStripState);
        if (/\bProcessHandle\b/.test(kotlinCodeLine)) {
          addViolation(
            "no-android-unsupported-process-handle",
            rel,
            lineNo,
            "Usage of 'ProcessHandle' is unsupported on Android API 34-36",
            "Android API 34-36 lacks java.lang.ProcessHandle. Use pure-JVM /proc/<pid>/stat parsing and Process reflection/signals instead.",
          );
        }
      }

      // Guard B: forbid hardcoded exact release versions in Node oracle tests
      if (isOracleNodeTest) {
        const regexLiterals = extractJsRegexLiterals(jsCodeLine, preOracleJsState);
        const hasAssertionOrMatchContext = ORACLE_ASSERTION_OR_MATCH_CONTEXT_RE.test(jsCodeLine);
        for (const check of ORACLE_EXACT_VERSION_PATTERNS) {
          const matched = check.scoped
            ? check.re.test(jsCodeLine)
            : (hasAssertionOrMatchContext && check.re.test(jsCodeLine)) ||
              regexLiterals.some((body) => check.re.test(body));
          if (matched) {
            addViolation(
              "no-hardcoded-exact-oracle-version",
              rel,
              lineNo,
              `Exact-release version assertion (${check.label}) detected in oracle test`,
              "Use forward-compatible version bounds (versionCode >= N, semver versionName >= X.Y.Z) with dynamic cross-file parity instead of hardcoding an exact release number.",
            );
            break;
          }
        }
      }

      // Guard 4: forbid reintroducing --disable-workspace-trust (PR #33 hardening)
      if (!skipSelf && !rel.startsWith("docs/") && !rel.startsWith(".agents/") && rel !== "AGENTS.md") {
        if (lineText.includes("--disable-workspace-trust")) {
          addViolation(
            "no-workspace-trust-disable",
            rel,
            lineNo,
            "Forbidden flag '--disable-workspace-trust' detected",
            "Keep VS Code Workspace Trust enabled (`security.workspace.trust.enabled: true`) per ADR-0012 and PR #33.",
          );
        }
      }

      // Guard 6: enforce module boundary between kucode-android and kucode-tools
      if (rel.startsWith("android/app/src/main/assets/kucode-android/") && /kucode-tools/.test(lineText)) {
        addViolation(
          "extension-module-boundary",
          rel,
          lineNo,
          "kucode-android references kucode-tools directly",
          "Keep kucode-android decoupled from kucode-tools internals (ADR-0012 §5). Communicate only via the versioned Host Bridge or kucode CLI contract.",
        );
      }
      if (rel.startsWith("android/app/src/main/assets/kucode-tools/") && /kucode-android/.test(lineText)) {
        addViolation(
          "extension-module-boundary",
          rel,
          lineNo,
          "kucode-tools references kucode-android directly",
          "Keep kucode-tools generic and decoupled from kucode-android internals (ADR-0012 §5).",
        );
      }

      // Guard 12: ACP path confinement (no fs.existsSync dangling-symlink bypass) & WebView DOM-only XSS safety
      if (isKucodeToolsJs) {
        if (rel === "android/app/src/main/assets/kucode-tools/acp-client.js") {
          if (/\bfs\.existsSync\s*\(/.test(jsCodeLine)) {
            addViolation(
              "no-exists-sync-symlink-bypass",
              rel,
              lineNo,
              "fs.existsSync() is forbidden in acp-client.js (dangling symlink confinement bypass)",
              "Use fs.lstatSync (catching ENOENT) or fs.statSync instead of fs.existsSync so dangling symlinks cannot bypass path confinement.",
            );
          }
        } else if (/\bfs\.existsSync\s*\(\s*(?:safePath|probe|targetPath|validated)\b/.test(jsCodeLine)) {
          addViolation(
            "no-exists-sync-symlink-bypass",
            rel,
            lineNo,
            "fs.existsSync() on workspace-confined path variable is forbidden (dangling symlink bypass)",
            "Use fs.lstatSync (catching ENOENT) or fs.statSync instead of fs.existsSync so dangling symlinks cannot bypass path confinement.",
          );
        }

        const xssMatch = jsCodeLine.match(/(?:\.innerHTML\b|\.outerHTML\b|\.insertAdjacentHTML\s*\(|\bdocument\.write\s*\()/);
        if (xssMatch) {
          addViolation(
            "no-webview-innerhtml",
            rel,
            lineNo,
            `Unsafe HTML sink '${xssMatch[0]}' is forbidden in kucode-tools`,
            "Use DOM-only createElement + textContent rendering instead of innerHTML/outerHTML/insertAdjacentHTML/document.write.",
          );
        }
      }
    });

    // Guard 12: forbid inline HTML style="..." / style='...' attributes in strict nonce-CSP WebView assets
    if (WEBVIEW_CSP_TARGET_RE.test(rel)) {
      for (const finding of findStrictCspInlineStyleAttributes(content)) {
        addViolation(
          "webview-csp-no-inline-style",
          rel,
          finding.line,
          `Inline HTML style attribute on <${finding.tagName}> violates strict nonce style-src Content-Security-Policy`,
          'Move inline styles into CSS rules inside <style nonce="..."> and toggle CSS classes instead of using inline style="..." attributes.',
        );
      }
    }
  }

  // Guard 5: Workspace Trust & application-scoped ACP configuration
  const toolsPkgRel = "android/app/src/main/assets/kucode-tools/package.json";
  const toolsPkgAbs = path.join(repoRoot, toolsPkgRel);
  if (fs.existsSync(toolsPkgAbs) && shouldCheck(toolsPkgRel)) {
    try {
      const pkg = JSON.parse(readText(toolsPkgRel));
      if (pkg?.capabilities?.untrustedWorkspaces?.supported !== "limited") {
        addViolation(
          "workspace-trust-and-acp-scope",
          toolsPkgRel,
          1,
          'kucode-tools must declare capabilities.untrustedWorkspaces.supported = "limited"',
          'Set capabilities.untrustedWorkspaces.supported to "limited" so clipboard/themes/diagnostics work safely while ACP stays gated.',
        );
      }
      const props = pkg?.contributes?.configuration?.properties ?? {};
      for (const key of ["kucode.acp.defaultAgent", "kucode.acp.permissionMode", "kucode.acp.agents"]) {
        const prop = props[key];
        if (!prop || prop.scope !== "application" || prop.restricted !== true) {
          addViolation(
            "workspace-trust-and-acp-scope",
            toolsPkgRel,
            1,
            `Setting '${key}' must enforce scope="application" and restricted=true`,
            `Restore "scope": "application" and "restricted": true on '${key}' to prevent untrusted workspace command injection.`,
          );
        }
      }
    } catch (err) {
      addViolation("workspace-trust-and-acp-scope", toolsPkgRel, 1, `Invalid JSON: ${err.message}`, "Fix JSON syntax in kucode-tools/package.json.");
    }
  }

  const androidPkgRel = "android/app/src/main/assets/kucode-android/package.json";
  const androidPkgAbs = path.join(repoRoot, androidPkgRel);
  if (fs.existsSync(androidPkgAbs) && shouldCheck(androidPkgRel)) {
    try {
      const pkg = JSON.parse(readText(androidPkgRel));
      if (pkg?.capabilities?.untrustedWorkspaces?.supported !== false) {
        addViolation(
          "workspace-trust-and-acp-scope",
          androidPkgRel,
          1,
          "kucode-android must declare capabilities.untrustedWorkspaces.supported = false",
          "Set capabilities.untrustedWorkspaces.supported to false so Gradle/build tasks cannot run in untrusted workspaces.",
        );
      }
    } catch (err) {
      addViolation("workspace-trust-and-acp-scope", androidPkgRel, 1, `Invalid JSON: ${err.message}`, "Fix JSON syntax in kucode-android/package.json.");
    }
  }

  // Guard 7: Android build invariants (targetSdk=35, arm64-v8a, useLegacyPackaging, noCompress tgz)
  const gradleRel = "android/app/build.gradle.kts";
  const gradleAbs = path.join(repoRoot, gradleRel);
  if (fs.existsSync(gradleAbs) && shouldCheck(gradleRel)) {
    const gradleText = readText(gradleRel);
    const requiredChecks = [
      { re: /\btargetSdk\s*=\s*35\b/, msg: "targetSdk must remain 35 (ADR-0002 W^X / 16KB compliance)" },
      { re: /"arm64-v8a"/, msg: 'abiFilters must include "arm64-v8a" (ADR-0012 ARM64-only target)' },
      { re: /useLegacyPackaging\s*=\s*true/, msg: "jniLibs.useLegacyPackaging must remain true so PRoot extracts with +x" },
      { re: /noCompress\s*\+=\s*listOf\([^)]*"tgz"/, msg: 'androidResources.noCompress must include "tgz" for embedded rootfs/OpenVSCode archives' },
    ];
    for (const check of requiredChecks) {
      if (!check.re.test(gradleText)) {
        addViolation(
          "android-build-invariants",
          gradleRel,
          1,
          check.msg,
          "Restore the required Android XR / PRoot packaging invariant in android/app/build.gradle.kts (see ADR-0002 and ADR-0012).",
        );
      }
    }
  }

  // Guard 9: Runtime asset lock & OSS license presence
  const lockRel = "runtime-assets.lock.json";
  const lockAbs = path.join(repoRoot, lockRel);
  if (fs.existsSync(lockAbs) && shouldCheck(lockRel)) {
    try {
      const lock = JSON.parse(readText(lockRel));
      const requiredAssets = [
        "libproot.so",
        "libproot-loader.so",
        "debian-arm64-rootfs.tgz",
        "openvscode-server-linux-arm64.tgz",
        "debian-manifest.txt",
      ];
      if (lock.abi !== "arm64-v8a") {
        addViolation("runtime-lock-and-license-presence", lockRel, 1, `Unexpected lock abi: ${lock.abi}`, 'Keep runtime-assets.lock.json abi set to "arm64-v8a".');
      }
      for (const asset of requiredAssets) {
        const entry = lock?.assets?.[asset];
        if (!entry || !/^[0-9a-f]{64}$/.test(entry.sha256 || "") || !(entry.size > 0)) {
          addViolation(
            "runtime-lock-and-license-presence",
            lockRel,
            1,
            `Missing or malformed lock entry for '${asset}'`,
            "Regenerate runtime-assets.lock.json via scripts/runtime-assets.py lock with valid SHA-256 and byte sizes.",
          );
        }
      }
    } catch (err) {
      addViolation("runtime-lock-and-license-presence", lockRel, 1, `Invalid JSON: ${err.message}`, "Fix JSON syntax in runtime-assets.lock.json.");
    }
  }

  if (!changedOnly) {
    for (const reqFile of ["LICENSE", "THIRD_PARTY_NOTICES.md", "LICENSES/MIT-OpenVSCode.txt"]) {
      if (!fs.existsSync(path.join(repoRoot, reqFile))) {
        addViolation(
          "runtime-lock-and-license-presence",
          reqFile,
          1,
          `Required OSS compliance file missing: ${reqFile}`,
          "Restore required OSS license and notice files per ADR-0008.",
        );
      }
    }
  }
}
