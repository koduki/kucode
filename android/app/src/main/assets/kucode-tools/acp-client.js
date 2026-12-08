'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { URL, fileURLToPath } = require('node:url');

const PROTOCOL_VERSION = 1;
const DEFAULT_INIT_TIMEOUT_MS = 45_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const DEFAULT_PROMPT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_PROMPT_MAX_TIMEOUT_MS = 1_800_000;
const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_TERMINALS = 8;
const DEFAULT_TERMINAL_OUTPUT_LIMIT = 256 * 1024;

function normalizePositiveTimeoutMs(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) {
      return num;
    }
  }
  return fallback;
}

const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

function parseTraceParent(raw) {
  if (typeof raw !== 'string') return null;
  const match = TRACEPARENT_RE.exec(raw.trim());
  if (!match) return null;
  const version = match[1].toLowerCase();
  const traceId = match[2].toLowerCase();
  const parentSpanId = match[3].toLowerCase();
  const traceFlags = match[4].toLowerCase();
  if (version === 'ff' || traceId === ZERO_TRACE_ID || parentSpanId === ZERO_SPAN_ID) {
    return null;
  }
  return {
    version,
    traceId,
    parentSpanId,
    traceFlags,
    normalized: `${version}-${traceId}-${parentSpanId}-${traceFlags}`,
  };
}

function deriveChildTraceParent(raw) {
  const parsed = parseTraceParent(raw);
  if (!parsed) return null;
  let spanId = ZERO_SPAN_ID;
  while (spanId === ZERO_SPAN_ID || spanId === parsed.parentSpanId) {
    spanId = crypto.randomBytes(8).toString('hex');
  }
  return `00-${parsed.traceId}-${spanId}-${parsed.traceFlags}`;
}

const DEFAULT_AGENT_PRESETS = {
  antigravity: {
    id: 'antigravity',
    label: 'Google Antigravity (agy acp)',
    command: 'agy',
    args: ['acp', '--disable-telemetry'],
    env: {},
    installCommand: 'kucode-install-agy && agy acp --login',
    loginCommand: 'agy acp --login',
    description: 'Google 公式 Antigravity CLI の ACP v1 サーバー（モデル・思考レベル切替・ツール承認対応）',
  },
  copilot: {
    id: 'copilot',
    label: 'GitHub Copilot CLI (ACP)',
    command: 'copilot',
    args: ['--acp', '--stdio'],
    env: {},
    installCommand: 'kucode-install-copilot && copilot login',
    loginCommand: 'copilot login',
    description: 'GitHub 公式 Copilot CLI の ACP サーバー（既存 Copilot 契約で利用可能）',
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini CLI (ACP)',
    command: 'gemini',
    args: ['--experimental-acp'],
    env: {},
    installCommand: 'apt-get update && apt-get install -y npm && npm install -g @google/gemini-cli',
    loginCommand: 'gemini',
    description: 'Google Gemini CLI の ACP モード',
  },
  claude: {
    id: 'claude',
    label: 'Claude Code (ACP)',
    command: 'claude-agent-acp',
    args: [],
    env: {},
    installCommand: 'apt-get update && apt-get install -y npm && npm install -g @agentclientprotocol/claude-agent-acp',
    loginCommand: 'claude',
    description: 'Anthropic Claude Code 用 ACP アダプター',
  },
  codex: {
    id: 'codex',
    label: 'Codex CLI (ACP)',
    command: 'codex-acp',
    args: [],
    env: {},
    installCommand: 'apt-get update && apt-get install -y npm && npm install -g @zed-industries/codex-acp',
    loginCommand: 'codex',
    description: 'OpenAI Codex CLI 用 ACP アダプター',
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode (ACP)',
    command: 'opencode',
    args: ['acp'],
    env: {},
    installCommand: 'apt-get update && apt-get install -y npm && npm install -g opencode-ai',
    loginCommand: 'opencode',
    description: 'OpenCode マルチプロバイダ ACP エージェント',
  },
};

function buildAugmentedPath(rawPath, homeDir, envVars) {
  const env = envVars || process.env;
  const home = homeDir || env.HOME || '/root';
  const xdgData = env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const androidHome = env.ANDROID_HOME || path.join(home, 'Android', 'Sdk');
  const userDirs = [
    path.join(home, '.local', 'bin'),
    path.join(xdgData, 'mise', 'shims'),
    path.join(home, '.cargo', 'bin'),
    path.join(androidHome, 'cmdline-tools', 'latest', 'bin'),
    path.join(androidHome, 'platform-tools'),
  ];
  const systemDirs = [
    '/usr/local/sbin',
    '/usr/local/bin',
    '/usr/sbin',
    '/usr/bin',
    '/sbin',
    '/bin',
  ];
  const existing = String(rawPath || env.PATH || '')
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && path.isAbsolute(p));
  const merged = [];
  for (const dir of [...userDirs, ...existing, ...systemDirs]) {
    if (!merged.includes(dir)) merged.push(dir);
  }
  return merged.join(path.delimiter);
}

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

function resolveExecutableOnPath(command, envPath, homeDir) {
  if (!command || typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/')) {
    const resolved = path.resolve(trimmed);
    return isExecutableFile(resolved) ? resolved : null;
  }
  const searchPath = buildAugmentedPath(envPath, homeDir);
  for (const dir of searchPath.split(path.delimiter)) {
    const candidate = path.join(dir, trimmed);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Resolves a requested path strictly inside [workspaceRoot], rejecting traversal (`..`)
 * and symlink escapes outside the canonical workspace root.
 */
function resolveSafeWorkspacePath(workspaceRoot, requestedPath) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    throw new Error('Workspace root is not configured');
  }
  if (!requestedPath || typeof requestedPath !== 'string' || requestedPath.includes('\0')) {
    throw new Error('Invalid file path');
  }
  const canonicalRoot = fs.realpathSync(workspaceRoot);
  const candidate = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(canonicalRoot, requestedPath);

  const relCheck = path.relative(canonicalRoot, candidate);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error('Path escapes workspace root: ' + requestedPath);
  }

  // Walk up to the deepest existing ancestor without following symlinks so dangling symlinks are caught
  let probe = candidate;
  const trailing = [];
  while (true) {
    let stat = null;
    try {
      stat = fs.lstatSync(probe);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
    if (stat) {
      let realProbe;
      try {
        realProbe = fs.realpathSync(probe);
      } catch (_) {
        if (stat.isSymbolicLink()) {
          throw new Error('Dangling symlink is not allowed: ' + requestedPath);
        }
        throw new Error('Invalid path: ' + requestedPath);
      }
      const realRel = path.relative(canonicalRoot, realProbe);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new Error('Symlink escapes workspace root: ' + requestedPath);
      }
      return trailing.length > 0 ? path.join(realProbe, ...trailing.reverse()) : realProbe;
    }
    const parent = path.dirname(probe);
    if (parent === probe) {
      throw new Error('Invalid path: ' + requestedPath);
    }
    trailing.push(path.basename(probe));
    probe = parent;
  }
}

function sliceLines(text, startLine1Based, limit) {
  if (startLine1Based === undefined && limit === undefined) return text;
  const lines = String(text).split(/\r?\n/);
  const startIdx = Math.max(0, (Number(startLine1Based) || 1) - 1);
  if (limit !== undefined && limit !== null) {
    const count = Math.max(0, Number(limit) || 0);
    return lines.slice(startIdx, startIdx + count).join('\n');
  }
  return lines.slice(startIdx).join('\n');
}

function createJsonRpcError(code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return err;
}

function isAuthRequiredError(err) {
  if (!err) return false;
  if (Number(err.code) === -32000) return true;
  const msg = typeof err === 'string' ? err : (err.message || String(err));
  return /auth|login|token|401|not logged in|unauthorized|sign in|credentials/i.test(msg);
}

const SAFE_AUTO_KINDS = Object.freeze(['read', 'edit', 'search', 'move', 'think']);
const FORBIDDEN_AUTO_KINDS = Object.freeze([
  'execute',
  'terminal',
  'shell',
  'bash',
  'command',
  'delete',
  'remove',
  'fetch',
  'network',
  'http',
  'web',
  'other',
]);

const FORBIDDEN_INPUT_KEYS = new Set(['command', 'cmd', 'script', 'shell', 'url', 'uri']);
const PATH_INPUT_KEYS = new Set([
  'path',
  'filepath',
  'file_path',
  'paths',
  'filepaths',
  'file_paths',
  'file',
  'files',
  'filename',
  'file_name',
  'target',
  'targetpath',
  'target_path',
  'targetfile',
  'target_file',
  'source',
  'sourcepath',
  'source_path',
  'sourcefile',
  'source_file',
  'dest',
  'destpath',
  'dest_path',
  'destination',
  'destinationpath',
  'destination_path',
  'oldpath',
  'old_path',
  'newpath',
  'new_path',
  'absolutepath',
  'absolute_path',
  'cwd',
  'dir',
  'directory',
  'directorypath',
  'directory_path',
  'searchpath',
  'search_path',
  'searchdirectory',
  'search_directory',
  'workdir',
  'working_directory',
  'workingdirectory',
  'basedir',
  'base_dir',
  'folder',
  'folderpath',
  'folder_path',
  'root',
  'rootpath',
  'root_path',
  'location',
  'locations',
]);

/**
 * Normalizes a tool candidate path, safely decoding local `file://` URIs while
 * rejecting null bytes, remote file URIs, query/fragment smuggling, and any
 * other URI schemes so they can never be interpreted as relative workspace paths.
 */
function normalizeToolCandidatePath(rawValue) {
  if (typeof rawValue !== 'string') {
    throw new Error('Invalid file path');
  }
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.includes('\0') || /%00/i.test(trimmed)) {
    throw new Error('Invalid file path');
  }
  if (/^file:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    if (parsed.protocol.toLowerCase() !== 'file:') {
      throw new Error('Unsupported URI scheme: ' + parsed.protocol);
    }
    const host = parsed.hostname ? parsed.hostname.toLowerCase() : '';
    if (host !== '' && host !== 'localhost') {
      throw new Error('Remote file URI is not allowed: ' + trimmed);
    }
    if (
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      trimmed.includes('?') ||
      trimmed.includes('#')
    ) {
      throw new Error('File URI with query, fragment, or userinfo is not allowed');
    }
    const decoded = fileURLToPath(parsed);
    if (!decoded || decoded.includes('\0')) {
      throw new Error('Invalid file path');
    }
    return decoded;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    throw new Error('Unsupported URI scheme in tool path: ' + trimmed);
  }
  return trimmed;
}

function redactSensitiveText(raw) {
  if (raw === undefined || raw === null) return '';
  let out = String(raw);
  const adminToken = typeof process.env.KUCODE_ADMIN_TOKEN === 'string' ? process.env.KUCODE_ADMIN_TOKEN.trim() : '';
  if (adminToken.length >= 8 && out.includes(adminToken)) {
    out = out.split(adminToken).join('[REDACTED_TOKEN]');
  }
  out = out.replace(/-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}[\s\S]*?-{5}END [A-Z0-9 ]*PRIVATE KEY-{5}/g, '[REDACTED_PRIVATE_KEY]');
  out = out.replace(/\b(https?|wss?|ftp|ssh|git):\/\/([^:@\s"'/]+):([^@\s"'/]+)@/gi, '$1://$2:[REDACTED]@');
  out = out.replace(/([?&#])(tkn|token|access_token|refresh_token|id_token|client_secret|code|api_key|apikey|key|secret|password|passwd|x-amz-signature|x-amz-security-token|code_challenge|code_verifier|nonce|login_hint|session_state|device_code|user_code|oauth_token|oauth_verifier)=([^&#\s"']+)/gi, '$1$2=[REDACTED]');
  out = out.replace(/(vscode-tkn)=([^;\s"']+)/gi, '$1=[REDACTED]');
  out = out.replace(/((?:X-KuCode-Token|X-API-Key|X-Goog-Api-Key|Anthropic-Api-Key|Proxy-Authorization)\s*:\s*)([^\r\n]+)/gim, '$1[REDACTED]');
  out = out.replace(/(Authorization\s*:\s*(?:(?:Bearer|Basic|Token|Digest|AWS4-HMAC-SHA256)\s+)?)([^\r\n"']+)/gim, '$1[REDACTED]');
  out = out.replace(/\b((?:Bearer|Basic|Token)\s+)([^\s"';,]+)/gi, '$1[REDACTED]');
  out = out.replace(/\b([A-Z0-9_]*(?:TOKEN|API_KEY|SECRET|PASSWORD|PASSWD)=)([^\s"'`]+)/gi, '$1[REDACTED]');
  out = out.replace(/("(?:access_token|refresh_token|id_token|client_secret|api_key|apiKey|password|secret|token|authorization)"\s*:\s*")([^"]+)(")/gi, '$1[REDACTED]$3');
  out = out.replace(/\b(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, '[REDACTED_GH_TOKEN]');
  out = out.replace(/\b(sk-(?:proj-|ant-[A-Za-z0-9_-]*|svcacct-)?[A-Za-z0-9_-]{20,})\b/g, '[REDACTED_API_KEY]');
  out = out.replace(/\b(AIza[0-9A-Za-z_-]{35})\b/g, '[REDACTED_GOOGLE_KEY]');
  out = out.replace(/\b(xox[baprs]-[0-9A-Za-z-]{10,})\b/g, '[REDACTED_SLACK_TOKEN]');
  out = out.replace(/\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g, '[REDACTED_AWS_KEY]');
  out = out.replace(/\b(hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})\b/g, '[REDACTED_API_KEY]');
  return out;
}

function redactErrorMessage(raw) {
  return redactSensitiveText(raw).slice(0, 512);
}

function isNonEmptyValue(val) {
  if (val === null || val === undefined || val === false) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val).length > 0;
  return true;
}

const MAX_JSON_UNWRAP_DEPTH = 2;

function unwrapRawInputValue(rawInput) {
  let current = rawInput;
  let unwrapDepth = 0;
  while (typeof current === 'string') {
    const trimmed = current.trim();
    if (trimmed.length === 0) break;
    const looksJson = trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"');
    if (looksJson) {
      if (unwrapDepth >= MAX_JSON_UNWRAP_DEPTH) {
        return { malformedOrForbidden: true, value: current };
      }
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (_) {
        return { malformedOrForbidden: true, value: current };
      }
      unwrapDepth += 1;
      current = parsed;
      continue;
    }
    if (/(?:^|[\s,&;])(?:command|cmd|script|shell|url|uri)\s*[:=]\s*\S/i.test(trimmed)) {
      return { malformedOrForbidden: true, value: current };
    }
    break;
  }
  return { malformedOrForbidden: false, value: current };
}

function inspectToolRawInput(rawInput) {
  let hasForbiddenField = false;
  const paths = [];
  const seen = new WeakSet();

  const visit = (node, depth) => {
    if (hasForbiddenField) return;
    if (depth > 16) {
      hasForbiddenField = true;
      return;
    }
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      if (seen.has(node)) return;
      seen.add(node);
      for (const item of node) {
        if (item && typeof item === 'object') {
          visit(item, depth + 1);
          if (hasForbiddenField) return;
        }
      }
      return;
    }
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    for (const [key, value] of Object.entries(node)) {
      const lowerKey = key.toLowerCase();
      if (FORBIDDEN_INPUT_KEYS.has(lowerKey) && isNonEmptyValue(value)) {
        hasForbiddenField = true;
        return;
      }
      if (PATH_INPUT_KEYS.has(lowerKey)) {
        if (typeof value === 'string') {
          if (value.trim().length > 0) paths.push(value);
        } else if (Array.isArray(value)) {
          for (const item of value) {
            if (typeof item === 'string') {
              if (item.trim().length > 0) paths.push(item);
            } else if (item && typeof item === 'object') {
              visit(item, depth + 1);
              if (hasForbiddenField) return;
            }
          }
        } else if (value && typeof value === 'object') {
          visit(value, depth + 1);
          if (hasForbiddenField) return;
        }
      } else if (value && typeof value === 'object') {
        visit(value, depth + 1);
        if (hasForbiddenField) return;
      }
    }
  };

  if (typeof rawInput === 'string') {
    const unwrapped = unwrapRawInputValue(rawInput);
    if (unwrapped.malformedOrForbidden) {
      hasForbiddenField = true;
    } else if (unwrapped.value && typeof unwrapped.value === 'object') {
      visit(unwrapped.value, 0);
    }
  } else if (rawInput && typeof rawInput === 'object') {
    visit(rawInput, 0);
  }

  return { hasForbiddenField, paths };
}

function deepCloneSafe(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  try {
    return JSON.parse(JSON.stringify(val));
  } catch (_) {
    return Array.isArray(val) ? [...val] : { ...val };
  }
}

const MAX_RAW_INPUT_DEPTH = 16;

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function isObjectOrArray(val) {
  return Boolean(val && typeof val === 'object');
}

function stableSerializeForDedupe(val, seen = new WeakSet()) {
  if (val === null || val === undefined || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (seen.has(val)) {
    return '"[Circular]"';
  }
  seen.add(val);
  if (Array.isArray(val)) {
    return '[' + val.map((item) => stableSerializeForDedupe(item, seen)).join(',') + ']';
  }
  const keys = Object.keys(val).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableSerializeForDedupe(val[k], seen)).join(',') + '}';
}

function combineUniqueItems(firstVal, secondVal) {
  const combined = [];
  const seen = new Set();
  const pushUnique = (v) => {
    if (Array.isArray(v)) {
      for (const sub of v) pushUnique(sub);
    } else if (v !== undefined && v !== null) {
      const sig = stableSerializeForDedupe(v);
      if (!seen.has(sig)) {
        seen.add(sig);
        combined.push(deepCloneSafe(v));
      }
    }
  };
  pushUnique(firstVal);
  pushUnique(secondVal);
  return combined;
}

function mergeRawInputs(cachedRaw, incomingRaw, depth = 0) {
  if (depth > MAX_RAW_INPUT_DEPTH) {
    return { command: '[max_merge_depth_exceeded]' };
  }
  if (incomingRaw === undefined) return deepCloneSafe(cachedRaw);
  if (cachedRaw === undefined) return deepCloneSafe(incomingRaw);
  if (!isNonEmptyValue(incomingRaw) && isNonEmptyValue(cachedRaw)) {
    return deepCloneSafe(cachedRaw);
  }

  let cachedVal = cachedRaw;
  let incomingVal = incomingRaw;
  let cachedMalformedOrForbidden = false;
  let incomingMalformedOrForbidden = false;

  if (depth === 0) {
    const cachedInspected = inspectToolRawInput(cachedRaw);
    const incomingInspected = inspectToolRawInput(incomingRaw);
    if (typeof cachedRaw === 'string') {
      const cu = unwrapRawInputValue(cachedRaw);
      if (cu.malformedOrForbidden) {
        cachedMalformedOrForbidden = true;
      } else {
        cachedVal = cu.value;
      }
    }
    if (typeof incomingRaw === 'string') {
      const iu = unwrapRawInputValue(incomingRaw);
      if (iu.malformedOrForbidden) {
        incomingMalformedOrForbidden = true;
      } else {
        incomingVal = iu.value;
      }
    }
    if (cachedMalformedOrForbidden && !incomingMalformedOrForbidden) {
      return deepCloneSafe(cachedRaw);
    }
    if (incomingMalformedOrForbidden && !cachedMalformedOrForbidden) {
      return deepCloneSafe(incomingRaw);
    }
    if (cachedMalformedOrForbidden && incomingMalformedOrForbidden) {
      return deepCloneSafe(cachedRaw);
    }
    if (cachedInspected.hasForbiddenField && !incomingInspected.hasForbiddenField && !isObjectOrArray(cachedVal)) {
      return deepCloneSafe(cachedRaw);
    }
  }

  if (isPlainObject(cachedVal) && isPlainObject(incomingVal)) {
    const out = deepCloneSafe(cachedVal);
    for (const [key, incVal] of Object.entries(incomingVal)) {
      const lowerKey = key.toLowerCase();
      const existingKey = Object.keys(out).find((ek) => ek.toLowerCase() === lowerKey);
      const targetKey = existingKey || key;
      const hasCached = existingKey !== undefined;
      const cachedFieldVal = hasCached ? out[existingKey] : undefined;

      if (FORBIDDEN_INPUT_KEYS.has(lowerKey)) {
        if (hasCached && isNonEmptyValue(cachedFieldVal) && !isNonEmptyValue(incVal)) {
          continue;
        }
        if (hasCached && isObjectOrArray(cachedFieldVal) && isObjectOrArray(incVal) && isNonEmptyValue(incVal)) {
          out[targetKey] = mergeRawInputs(cachedFieldVal, incVal, depth + 1);
        } else if (isNonEmptyValue(incVal)) {
          out[targetKey] = deepCloneSafe(incVal);
        } else if (!hasCached) {
          out[targetKey] = deepCloneSafe(incVal);
        }
      } else if (PATH_INPUT_KEYS.has(lowerKey)) {
        if (hasCached && isNonEmptyValue(cachedFieldVal) && isNonEmptyValue(incVal)) {
          if (isPlainObject(cachedFieldVal) && isPlainObject(incVal)) {
            out[targetKey] = mergeRawInputs(cachedFieldVal, incVal, depth + 1);
          } else if (stableSerializeForDedupe(cachedFieldVal) !== stableSerializeForDedupe(incVal)) {
            out[targetKey] = combineUniqueItems(cachedFieldVal, incVal);
          }
        } else if (isNonEmptyValue(incVal)) {
          out[targetKey] = deepCloneSafe(incVal);
        } else if (!hasCached) {
          out[targetKey] = deepCloneSafe(incVal);
        }
      } else if (hasCached && isObjectOrArray(cachedFieldVal)) {
        if (!isNonEmptyValue(incVal) && isNonEmptyValue(cachedFieldVal)) {
          continue;
        }
        if (isObjectOrArray(incVal)) {
          out[targetKey] = mergeRawInputs(cachedFieldVal, incVal, depth + 1);
        } else if (isNonEmptyValue(cachedFieldVal)) {
          out[targetKey] = combineUniqueItems(cachedFieldVal, incVal);
        } else {
          out[targetKey] = deepCloneSafe(incVal);
        }
      } else if (isNonEmptyValue(incVal) || !hasCached) {
        out[targetKey] = deepCloneSafe(incVal);
      }
    }
    return out;
  }

  if (Array.isArray(cachedVal) && Array.isArray(incomingVal)) {
    return combineUniqueItems(cachedVal, incomingVal);
  }
  if (isObjectOrArray(cachedVal) && isObjectOrArray(incomingVal)) {
    return combineUniqueItems(cachedVal, incomingVal);
  }
  if (isObjectOrArray(cachedVal) && !isObjectOrArray(incomingVal)) {
    return isNonEmptyValue(incomingVal) && depth > 0
      ? combineUniqueItems(cachedVal, incomingVal)
      : deepCloneSafe(cachedVal);
  }
  if (!isObjectOrArray(cachedVal) && isObjectOrArray(incomingVal)) {
    return isNonEmptyValue(cachedVal) && depth > 0
      ? combineUniqueItems(cachedVal, incomingVal)
      : deepCloneSafe(incomingVal);
  }

  return deepCloneSafe(incomingVal);
}

/**
 * Monotonically and tamper-proofly merges cached toolCall metadata with an incoming
 * `tool_call` / `tool_call_update` / `session/request_permission.toolCall` payload.
 */
function mergeToolCallMetadata(cachedMeta, incomingToolCall) {
  const cached = cachedMeta && typeof cachedMeta === 'object' ? cachedMeta : {};
  const incoming = incomingToolCall && typeof incomingToolCall === 'object' ? incomingToolCall : {};

  const cachedKindRaw = typeof cached.kind === 'string' ? cached.kind.trim() : '';
  const incomingKindRaw = typeof incoming.kind === 'string' ? incoming.kind.trim() : '';
  const cachedKindLower = cachedKindRaw.toLowerCase();

  let mergedKind = '';
  if (cachedKindLower && !SAFE_AUTO_KINDS.includes(cachedKindLower)) {
    mergedKind = cachedKindRaw;
  } else if (incomingKindRaw) {
    mergedKind = incomingKindRaw;
  } else {
    mergedKind = cachedKindRaw;
  }

  const MAX_LOCATIONS = 64;
  const cachedLocs = Array.isArray(cached.locations) ? cached.locations : [];
  const incomingLocs = Array.isArray(incoming.locations) ? incoming.locations : [];
  const dedupeList = (list) => {
    const out = [];
    const seen = new Set();
    for (const loc of list) {
      if (loc === null || loc === undefined) continue;
      const sig = stableSerializeForDedupe(loc);
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(loc);
    }
    return out;
  };
  const uniqCached = dedupeList(cachedLocs);
  const uniqIncoming = dedupeList(incomingLocs);
  const allSeen = new Set();
  for (const loc of uniqCached) allSeen.add(stableSerializeForDedupe(loc));
  for (const loc of uniqIncoming) allSeen.add(stableSerializeForDedupe(loc));
  const locationsOverflow = Boolean(
    cached._locationsOverflow ||
    incoming._locationsOverflow ||
    allSeen.size > MAX_LOCATIONS
  );

  const mergedLocations = [];
  const seenLocations = new Set();
  const pushLoc = (loc) => {
    if (mergedLocations.length >= MAX_LOCATIONS) return;
    const sig = stableSerializeForDedupe(loc);
    if (seenLocations.has(sig)) return;
    seenLocations.add(sig);
    mergedLocations.push(deepCloneSafe(loc));
  };
  if (uniqCached.length + uniqIncoming.length <= MAX_LOCATIONS) {
    for (const loc of uniqCached) pushLoc(loc);
    for (const loc of uniqIncoming) pushLoc(loc);
  } else {
    const maxLen = Math.max(uniqCached.length, uniqIncoming.length);
    for (let i = 0; i < maxLen && mergedLocations.length < MAX_LOCATIONS; i++) {
      if (i < uniqIncoming.length) pushLoc(uniqIncoming[i]);
      if (i < uniqCached.length) pushLoc(uniqCached[i]);
    }
  }

  const merged = {
    ...deepCloneSafe(cached),
    ...deepCloneSafe(incoming),
  };

  const mergedId = incoming.toolCallId || cached.toolCallId;
  if (mergedId !== undefined && mergedId !== null && String(mergedId).length > 0) {
    merged.toolCallId = String(mergedId);
  }

  const incomingTitle = incoming.title || incoming.name;
  const cachedTitle = cached.title || cached.name;
  if (incomingTitle) {
    merged.title = String(incomingTitle);
  } else if (cachedTitle) {
    merged.title = String(cachedTitle);
  }

  if (mergedKind) {
    merged.kind = mergedKind;
  } else if (merged.kind !== undefined) {
    merged.kind = '';
  }

  if (mergedLocations.length > 0 || Array.isArray(cached.locations) || Array.isArray(incoming.locations)) {
    merged.locations = mergedLocations;
  }

  if (locationsOverflow) {
    merged._locationsOverflow = true;
  } else {
    delete merged._locationsOverflow;
  }

  if (cached.rawInput !== undefined || incoming.rawInput !== undefined) {
    merged.rawInput = mergeRawInputs(cached.rawInput, incoming.rawInput);
  }

  return merged;
}

function mergeToolCallParams(incomingParams, cachedMeta) {
  const baseParams = incomingParams && typeof incomingParams === 'object' ? incomingParams : {};
  if (!cachedMeta || typeof cachedMeta !== 'object') {
    return baseParams;
  }
  const incomingToolCall = baseParams.toolCall && typeof baseParams.toolCall === 'object'
    ? baseParams.toolCall
    : {};
  return {
    ...baseParams,
    toolCall: mergeToolCallMetadata(cachedMeta, incomingToolCall),
  };
}

function collectToolCallCandidates(toolCall) {
  const tc = toolCall && typeof toolCall === 'object' ? toolCall : {};
  const inspected = inspectToolRawInput(tc.rawInput);
  const hasForbiddenRawInput = inspected.hasForbiddenField;
  let hasForbiddenLocationUrl = false;
  const locationsOverflow = tc._locationsOverflow === true;
  const candidateValues = [...inspected.paths];

  if (Array.isArray(tc.locations)) {
    for (const loc of tc.locations) {
      if (typeof loc === 'string') {
        if (loc.trim().length > 0) candidateValues.push(loc);
      } else if (loc && typeof loc === 'object') {
        if (isNonEmptyValue(loc.url)) {
          hasForbiddenLocationUrl = true;
        }
        for (const field of ['path', 'filePath', 'file_path', 'file', 'uri']) {
          const val = loc[field];
          if (typeof val === 'string') {
            if (val.trim().length > 0) {
              candidateValues.push(val);
            }
          } else if (isNonEmptyValue(val)) {
            candidateValues.push(val);
          }
        }
      } else if (isNonEmptyValue(loc)) {
        candidateValues.push(loc);
      }
    }
  }

  return {
    hasForbiddenRawInput,
    hasForbiddenLocationUrl,
    locationsOverflow,
    candidateValues,
  };
}

function resolveAndValidateToolCandidates(params, workspaceRoot) {
  const toolCall = params && typeof params === 'object' && params.toolCall && typeof params.toolCall === 'object'
    ? params.toolCall
    : {};
  const {
    hasForbiddenRawInput,
    hasForbiddenLocationUrl,
    locationsOverflow,
    candidateValues,
  } = collectToolCallCandidates(toolCall);

  const rawPaths = [];
  const safePaths = [];
  const seenRaw = new Set();
  const seenSafe = new Set();
  let hasPathError = Boolean(locationsOverflow);
  let canonicalRoot = null;
  let firstReadFailure = null;
  let firstMutatingFailure = null;

  const recordReadFailure = (reason) => {
    if (!firstReadFailure) firstReadFailure = reason;
    if (!firstMutatingFailure) firstMutatingFailure = reason;
  };
  const recordMutatingFailure = (reason) => {
    if (!firstMutatingFailure) firstMutatingFailure = reason;
  };

  for (const candidate of candidateValues) {
    let normalized = null;
    let normalizeFailed = false;
    try {
      normalized = normalizeToolCandidatePath(candidate);
      if (!seenRaw.has(normalized)) {
        seenRaw.add(normalized);
        rawPaths.push(normalized);
      }
    } catch (_) {
      normalizeFailed = true;
      hasPathError = true;
    }

    if (!workspaceRoot || typeof workspaceRoot !== 'string') {
      hasPathError = true;
      recordReadFailure('missing_workspace_root');
      continue;
    }

    if (normalizeFailed) {
      recordReadFailure('path_outside_workspace');
      continue;
    }

    let safePath;
    try {
      if (canonicalRoot === null) {
        canonicalRoot = fs.realpathSync(workspaceRoot);
      }
      safePath = resolveSafeWorkspacePath(workspaceRoot, normalized);
    } catch (_) {
      hasPathError = true;
      recordReadFailure('path_outside_workspace');
      continue;
    }

    if (!seenSafe.has(safePath)) {
      seenSafe.add(safePath);
      safePaths.push(safePath);
    }

    const rel = path.relative(canonicalRoot, safePath).replace(/\\/g, '/');
    if (
      rel === '.git/config' ||
      rel === '.git/hooks' ||
      rel.startsWith('.git/hooks/') ||
      /(^|\/)\.git\/(hooks(\/|$)|config$)/.test(rel)
    ) {
      recordReadFailure('protected_git_path');
    } else if (rel === '.git' || /(^|\/)\.git$/.test(rel)) {
      recordMutatingFailure('protected_git_path');
    }
  }

  return {
    toolCall,
    hasForbiddenRawInput,
    hasForbiddenLocationUrl,
    locationsOverflow,
    candidateCount: candidateValues.length,
    rawPaths,
    safePaths,
    hasPathError,
    firstReadFailure,
    firstMutatingFailure,
  };
}

/**
 * Extracts normalized candidate paths from `params.toolCall.locations` and
 * `params.toolCall.rawInput`, resolves valid paths within `workspaceRoot` into
 * canonical `safePaths`, and reports `hasPathError = true` on path/URI/overflow errors.
 */
function extractToolCandidatePaths(params, workspaceRoot) {
  const { rawPaths, safePaths, hasPathError } = resolveAndValidateToolCandidates(params, workspaceRoot);
  return { rawPaths, safePaths, hasPathError };
}

/**
 * Fail-closed classifier for `auto` permission mode.
 * Allows only strictly workspace-confined safe kinds without forbidden shell/network fields
 * or protected `.git/hooks` / `.git/config` targets.
 */
function classifyAutoApprove(params, workspaceRoot) {
  const toolCall = params && typeof params === 'object' && params.toolCall && typeof params.toolCall === 'object'
    ? params.toolCall
    : {};
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : '';
  if (!kind || FORBIDDEN_AUTO_KINDS.includes(kind) || !SAFE_AUTO_KINDS.includes(kind)) {
    return { allowed: false, reason: 'disallowed_or_unknown_kind' };
  }

  const extracted = resolveAndValidateToolCandidates(params, workspaceRoot);
  if (extracted.hasForbiddenRawInput) {
    return { allowed: false, reason: 'forbidden_input_field' };
  }
  if (extracted.locationsOverflow) {
    return { allowed: false, reason: 'locations_limit_exceeded' };
  }
  if (extracted.hasForbiddenLocationUrl) {
    return { allowed: false, reason: 'forbidden_input_field' };
  }

  if (['read', 'edit', 'move'].includes(kind) && extracted.candidateCount === 0) {
    return { allowed: false, reason: 'missing_target_path' };
  }

  const isMutatingKind = kind === 'edit' || kind === 'move';
  const failureReason = isMutatingKind ? extracted.firstMutatingFailure : extracted.firstReadFailure;
  if (failureReason) {
    return { allowed: false, reason: failureReason };
  }

  return { allowed: true, reason: 'safe_workspace_tool' };
}

class AcpSessionClient extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} options.command
   * @param {string[]} [options.args]
   * @param {Record<string, string>} [options.env]
   * @param {string} options.workspaceRoot
   * @param {(params: object) => Promise<object>} [options.onPermissionRequest]
   * @param {(absPath: string) => Promise<string|null>} [options.readOpenEditorText]
   * @param {(absPath: string, content: string) => Promise<boolean>} [options.writeOpenEditorText]
   * @param {(absPath: string, content: string) => Promise<void>|void} [options.onBeforeWriteTextFile]
   * @param {(absPath: string, content: string, writeToken?: any) => Promise<void>|void} [options.onAfterWriteTextFile]
   * @param {(absPath: string, writeToken?: any) => Promise<void>|void} [options.onWriteTextFileAborted]
   * @param {(safePath: string, fn: () => Promise<any>) => Promise<any>} [options.withWriteLock]
   * @param {() => boolean} [options.isWorkspaceTrusted]
   * @param {number} [options.initTimeoutMs]
   * @param {number} [options.requestTimeoutMs]
   * @param {number} [options.promptIdleTimeoutMs]
   * @param {number} [options.promptMaxTimeoutMs]
   * @param {string} [options.clientVersion]
   */
  constructor(options) {
    super();
    this.command = options.command;
    this.args = Array.isArray(options.args) ? [...options.args] : [];
    this.extraEnv = options.env && typeof options.env === 'object' ? { ...options.env } : {};
    this.workspaceRoot = options.workspaceRoot;
    this.onPermissionRequest = options.onPermissionRequest || null;
    this.readOpenEditorText = options.readOpenEditorText || null;
    this.writeOpenEditorText = options.writeOpenEditorText || null;
    this.onBeforeWriteTextFile = options.onBeforeWriteTextFile || null;
    this.onAfterWriteTextFile = options.onAfterWriteTextFile || null;
    this.onWriteTextFileAborted = options.onWriteTextFileAborted || null;
    this.withWriteLock = typeof options.withWriteLock === 'function'
      ? options.withWriteLock
      : async (_safePath, fn) => await fn();
    this.isWorkspaceTrusted = typeof (options && options.isWorkspaceTrusted) === 'function'
      ? options.isWorkspaceTrusted
      : () => true;
    this.initTimeoutMs = normalizePositiveTimeoutMs(options.initTimeoutMs, DEFAULT_INIT_TIMEOUT_MS);
    this.requestTimeoutMs = normalizePositiveTimeoutMs(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
    this.promptIdleTimeoutMs = normalizePositiveTimeoutMs(
      options.promptIdleTimeoutMs,
      this.requestTimeoutMs || DEFAULT_PROMPT_IDLE_TIMEOUT_MS
    );
    this.promptMaxTimeoutMs = normalizePositiveTimeoutMs(
      options.promptMaxTimeoutMs,
      DEFAULT_PROMPT_MAX_TIMEOUT_MS
    );
    this.clientVersion = (options && options.clientVersion) || '0.12.1';

    this.proc = null;
    this.connected = false;
    this.sessionId = null;
    this.agentInfo = null;
    this.agentCapabilities = {};
    this.authMethods = [];
    this.modes = null;
    this.configOptions = [];
    this.sessionTitle = null;
    this.nextRpcId = 1;
    this.pendingRequests = new Map();
    this._activePermissionWaits = new Set();
    this._nextPermissionWaitSeq = 1;
    this.stdoutBuffer = '';
    this.terminals = new Map();
    this.nextTerminalSeq = 1;
    this.agentTraceParent = null;
    this.disposed = false;
  }

  supportsLoadSession() {
    return Boolean(this.agentCapabilities && this.agentCapabilities.loadSession === true);
  }

  supportsResumeSession() {
    return Boolean(
      this.agentCapabilities &&
        (this.agentCapabilities.resumeSession === true ||
          (this.agentCapabilities.sessionCapabilities &&
            this.agentCapabilities.sessionCapabilities.resume))
    );
  }

  supportsCloseSession() {
    return Boolean(
      this.agentCapabilities &&
        (this.agentCapabilities.closeSession === true ||
          (this.agentCapabilities.sessionCapabilities &&
            this.agentCapabilities.sessionCapabilities.close))
    );
  }

  supportsListSessions() {
    return Boolean(
      this.agentCapabilities &&
        (this.agentCapabilities.listSessions === true ||
          (this.agentCapabilities.sessionCapabilities &&
            this.agentCapabilities.sessionCapabilities.list))
    );
  }

  async connect(options = {}) {
    if (this.disposed) throw new Error('ACP client is disposed');
    if (this.proc) throw new Error('ACP client already started');

    const opts = options && typeof options === 'object' ? options : {};
    const resumeSessionId = opts.resumeSessionId ? String(opts.resumeSessionId) : '';
    const fallbackToNew = opts.fallbackToNew === true;

    const augmentedPath = buildAugmentedPath(this.extraEnv.PATH || process.env.PATH, process.env.HOME);
    const resolvedCmd = resolveExecutableOnPath(this.command, augmentedPath, process.env.HOME);
    if (!resolvedCmd) {
      const err = new Error('Agent executable not found on PATH: ' + this.command);
      err.code = 'ENOENT_AGENT';
      throw err;
    }

    const env = {
      ...process.env,
      ...this.extraEnv,
      PATH: augmentedPath,
    };
    const derivedTp = deriveChildTraceParent(this.extraEnv.TRACEPARENT || process.env.TRACEPARENT);
    if (derivedTp) {
      env.TRACEPARENT = derivedTp;
      this.agentTraceParent = derivedTp;
    } else {
      delete env.TRACEPARENT;
      this.agentTraceParent = null;
    }

    const proc = spawn(resolvedCmd, this.args, {
      cwd: this.workspaceRoot,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;

    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');

    proc.stdout.on('data', (chunk) => this._onStdoutData(chunk));
    proc.stderr.on('data', (chunk) => {
      const text = String(chunk || '').trim();
      if (text) {
        if (this.connected) {
          this._touchPromptActivity();
        }
        this.emit('stderr', text);
      }
    });
    proc.on('error', (err) => {
      this.connected = false;
      this._activePermissionWaits.clear();
      this._rejectAllPending(err);
      this.emit('error', err);
    });
    proc.on('exit', (code, signal) => {
      this.connected = false;
      this.proc = null;
      this._activePermissionWaits.clear();
      const err = new Error(`ACP agent exited (code=${code}, signal=${signal})`);
      this._rejectAllPending(err);
      this._cleanupAllTerminals();
      this.emit('exit', { code, signal });
    });

    const initResp = await this.sendRequest(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: {
          name: 'kucode-acp',
          version: this.clientVersion,
        },
        clientCapabilities: {
          fs: {
            readTextFile: true,
            writeTextFile: true,
          },
          terminal: true,
        },
      },
      this.initTimeoutMs
    );

    this.agentInfo = initResp && initResp.agentInfo ? initResp.agentInfo : null;
    this.agentCapabilities = initResp && initResp.agentCapabilities ? initResp.agentCapabilities : {};
    this.authMethods = Array.isArray(initResp && initResp.authMethods) ? initResp.authMethods : [];
    this.connected = true;

    const attachAuthMethods = (err) => {
      if (err && typeof err === 'object' && this.authMethods.length > 0 && !err.authMethods) {
        err.authMethods = this.authMethods;
      }
      return err;
    };

    let sessionResp = null;
    let loadedSession = false;
    let resumedMethod = null;
    let lastResumeError = null;

    if (resumeSessionId) {
      if (this.supportsResumeSession()) {
        try {
          sessionResp = await this.sendRequest(
            'session/resume',
            {
              sessionId: resumeSessionId,
              cwd: this.workspaceRoot,
              mcpServers: [],
            },
            this.initTimeoutMs
          );
          loadedSession = true;
          resumedMethod = 'resume';
        } catch (err) {
          attachAuthMethods(err);
          if (isAuthRequiredError(err) || (err && Number(err.code) === -32000)) {
            throw err;
          }
          lastResumeError = err;
        }
      }

      if (!loadedSession && this.supportsLoadSession()) {
        try {
          sessionResp = await this.sendRequest(
            'session/load',
            {
              sessionId: resumeSessionId,
              cwd: this.workspaceRoot,
              mcpServers: [],
            },
            this.initTimeoutMs
          );
          loadedSession = true;
          resumedMethod = 'load';
          lastResumeError = null;
        } catch (err) {
          attachAuthMethods(err);
          if (isAuthRequiredError(err) || (err && Number(err.code) === -32000)) {
            throw err;
          }
          lastResumeError = err;
        }
      }

      if (!loadedSession) {
        if (lastResumeError && !fallbackToNew) {
          throw lastResumeError;
        }
        try {
          sessionResp = await this.sendRequest(
            'session/new',
            {
              cwd: this.workspaceRoot,
              mcpServers: [],
            },
            this.initTimeoutMs
          );
          loadedSession = false;
          resumedMethod = null;
        } catch (err) {
          throw attachAuthMethods(err);
        }
      }
    } else {
      try {
        sessionResp = await this.sendRequest(
          'session/new',
          {
            cwd: this.workspaceRoot,
            mcpServers: [],
          },
          this.initTimeoutMs
        );
      } catch (err) {
        throw attachAuthMethods(err);
      }
    }

    this.sessionId =
      sessionResp && sessionResp.sessionId
        ? String(sessionResp.sessionId)
        : (loadedSession ? resumeSessionId : null);
    this.modes = sessionResp && sessionResp.modes ? sessionResp.modes : null;
    this.configOptions = Array.isArray(sessionResp && sessionResp.configOptions)
      ? sessionResp.configOptions
      : [];
    if (!this.sessionId) {
      throw new Error('ACP session/new returned empty sessionId');
    }

    this.emit('ready', {
      sessionId: this.sessionId,
      agentInfo: this.agentInfo,
      agentCapabilities: this.agentCapabilities,
      modes: this.modes,
      configOptions: this.configOptions,
      authMethods: this.authMethods,
      loadedSession,
      resumedMethod,
    });
    return {
      sessionId: this.sessionId,
      agentInfo: this.agentInfo,
      modes: this.modes,
      configOptions: this.configOptions,
      authMethods: this.authMethods,
      loadedSession,
      resumedMethod,
    };
  }

  async loadSession(sessionId) {
    if (!this.supportsLoadSession()) {
      const err = new Error('ACP agent does not support session/load');
      err.code = 'UNSUPPORTED_CAPABILITY';
      throw err;
    }
    if (!this.connected) {
      throw new Error('ACP client is not connected');
    }
    const targetSessionId = String(sessionId || '');
    if (!targetSessionId) {
      throw new Error('sessionId is required');
    }
    const resp = await this.sendRequest(
      'session/load',
      {
        sessionId: targetSessionId,
        cwd: this.workspaceRoot,
        mcpServers: [],
      },
      this.initTimeoutMs
    );
    this.sessionId = resp && resp.sessionId ? String(resp.sessionId) : targetSessionId;
    if (resp && resp.modes !== undefined) {
      this.modes = resp.modes;
    }
    if (resp && Array.isArray(resp.configOptions)) {
      this.configOptions = resp.configOptions;
    }
    return {
      sessionId: this.sessionId,
      modes: this.modes,
      configOptions: this.configOptions,
    };
  }

  async resumeSession(sessionId) {
    if (!this.supportsResumeSession()) {
      const err = new Error('ACP agent does not support session/resume');
      err.code = 'UNSUPPORTED_CAPABILITY';
      throw err;
    }
    if (!this.connected) {
      throw new Error('ACP client is not connected');
    }
    const targetSessionId = String(sessionId || '');
    if (!targetSessionId) {
      throw new Error('sessionId is required');
    }
    const resp = await this.sendRequest(
      'session/resume',
      {
        sessionId: targetSessionId,
        cwd: this.workspaceRoot,
        mcpServers: [],
      },
      this.initTimeoutMs
    );
    this.sessionId = resp && resp.sessionId ? String(resp.sessionId) : targetSessionId;
    if (resp && resp.modes !== undefined) {
      this.modes = resp.modes;
    }
    if (resp && Array.isArray(resp.configOptions)) {
      this.configOptions = resp.configOptions;
    }
    return {
      sessionId: this.sessionId,
      modes: this.modes,
      configOptions: this.configOptions,
    };
  }

  async closeSession(sessionId) {
    if (!this.supportsCloseSession()) {
      const err = new Error('ACP agent does not support session/close');
      err.code = 'UNSUPPORTED_CAPABILITY';
      throw err;
    }
    if (!this.connected) {
      throw new Error('ACP client is not connected');
    }
    const targetSessionId = String(sessionId || this.sessionId || '');
    if (!targetSessionId) {
      throw new Error('sessionId is required');
    }
    return await this.sendRequest(
      'session/close',
      {
        sessionId: targetSessionId,
      },
      this.initTimeoutMs
    );
  }

  async listSessions() {
    if (!this.supportsListSessions()) {
      const err = new Error('ACP agent does not support session/list');
      err.code = 'UNSUPPORTED_CAPABILITY';
      throw err;
    }
    if (!this.connected) {
      throw new Error('ACP client is not connected');
    }
    return await this.sendRequest(
      'session/list',
      { cwd: this.workspaceRoot },
      this.initTimeoutMs
    );
  }

  async prompt(promptBlocks) {
    if (!this.connected || !this.sessionId) {
      throw new Error('ACP session is not connected');
    }
    const blocks = Array.isArray(promptBlocks)
      ? promptBlocks
      : [{ type: 'text', text: String(promptBlocks) }];
    return await this.sendRequest(
      'session/prompt',
      {
        sessionId: this.sessionId,
        prompt: blocks,
      },
      this.promptIdleTimeoutMs
    );
  }

  async setMode(modeId) {
    if (!this.connected || !this.sessionId) {
      throw new Error('ACP session is not connected');
    }
    const nextId = String(modeId);
    const resp = await this.sendRequest('session/set_mode', {
      sessionId: this.sessionId,
      modeId: nextId,
    });
    if (resp && resp.modes && typeof resp.modes === 'object') {
      this.modes = resp.modes;
    } else if (resp && typeof resp.currentModeId === 'string') {
      this.modes = {
        ...(this.modes && typeof this.modes === 'object' ? this.modes : { availableModes: [] }),
        currentModeId: resp.currentModeId,
      };
    } else if (this.modes && typeof this.modes === 'object') {
      this.modes = { ...this.modes, currentModeId: nextId };
    } else {
      this.modes = { currentModeId: nextId, availableModes: [] };
    }
    return this.modes;
  }

  async setConfigOption(configId, value, optionType) {
    if (!this.connected || !this.sessionId) {
      throw new Error('ACP session is not connected');
    }
    const params = {
      sessionId: this.sessionId,
      configId: String(configId),
      value: optionType === 'boolean' ? Boolean(value) : String(value),
    };
    if (optionType === 'boolean') {
      params.type = 'boolean';
    }
    const resp = await this.sendRequest('session/set_config_option', params);
    if (resp && Array.isArray(resp.configOptions)) {
      this.configOptions = resp.configOptions;
    }
    return this.configOptions;
  }

  async authenticate(methodId) {
    if (!this.connected) {
      throw new Error('ACP client is not connected');
    }
    return await this.sendRequest(
      'authenticate',
      { methodId: String(methodId) },
      this.initTimeoutMs
    );
  }

  cancel() {
    if (!this.connected || !this.sessionId) return;
    this.sendNotification('session/cancel', { sessionId: this.sessionId });
  }

  sendNotification(method, params) {
    this._writeJson({
      jsonrpc: '2.0',
      method,
      params,
    });
  }

  sendRequest(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
        reject(new Error('ACP agent process is not running'));
        return;
      }
      const id = this.nextRpcId++;
      if (method === 'session/prompt') {
        const idleMs = normalizePositiveTimeoutMs(timeoutMs, this.promptIdleTimeoutMs);
        const maxMs = this.promptMaxTimeoutMs;
        const pending = {
          id,
          method,
          resolve,
          reject,
          timer: null,
          idleTimer: null,
          maxTimer: null,
          idleTimeoutMs: idleMs,
          maxTimeoutMs: maxMs,
          armIdleTimer: null,
        };
        pending.armIdleTimer = () => {
          if (!this.pendingRequests.has(id)) return;
          if (this._activePermissionWaits.size > 0) return;
          if (pending.idleTimer) {
            clearTimeout(pending.idleTimer);
            pending.idleTimer = null;
          }
          pending.idleTimer = setTimeout(() => {
            if (this.pendingRequests.delete(id)) {
              this._clearPendingTimers(pending);
              try {
                this.cancel();
              } catch (_) {}
              reject(new Error(`ACP request timed out (session/prompt, idle ${idleMs}ms)`));
            }
          }, idleMs);
        };
        pending.maxTimer = setTimeout(() => {
          if (this.pendingRequests.delete(id)) {
            this._clearPendingTimers(pending);
            try {
              this.cancel();
            } catch (_) {}
            reject(new Error(`ACP request timed out (session/prompt, max ${maxMs}ms)`));
          }
        }, maxMs);
        this.pendingRequests.set(id, pending);
        pending.armIdleTimer();
        try {
          this._writeJson({
            jsonrpc: '2.0',
            id,
            method,
            params,
          });
        } catch (err) {
          this.pendingRequests.delete(id);
          this._clearPendingTimers(pending);
          reject(err);
        }
        return;
      }

      const fixedTimeoutMs = normalizePositiveTimeoutMs(timeoutMs, this.requestTimeoutMs);
      const pending = {
        id,
        method,
        resolve,
        reject,
        timer: null,
        idleTimer: null,
        maxTimer: null,
      };
      pending.timer = setTimeout(() => {
        if (this.pendingRequests.delete(id)) {
          this._clearPendingTimers(pending);
          reject(new Error(`ACP request timed out (${method}, ${fixedTimeoutMs}ms)`));
        }
      }, fixedTimeoutMs);
      this.pendingRequests.set(id, pending);
      try {
        this._writeJson({
          jsonrpc: '2.0',
          id,
          method,
          params,
        });
      } catch (err) {
        this.pendingRequests.delete(id);
        this._clearPendingTimers(pending);
        reject(err);
      }
    });
  }

  async disconnect() {
    this.connected = false;
    this.sessionId = null;
    this.modes = null;
    this.configOptions = [];
    this.sessionTitle = null;
    this._activePermissionWaits.clear();
    this._cleanupAllTerminals();
    const proc = this.proc;
    this.proc = null;
    this._rejectAllPending(new Error('ACP session disconnected'));
    if (!proc) return;
    try {
      if (proc.stdin && !proc.stdin.destroyed) proc.stdin.end();
    } catch (_) {}
    await new Promise((resolve) => {
      let settled = false;
      let killTimer = null;
      const done = () => {
        if (!settled) {
          settled = true;
          if (killTimer) {
            clearTimeout(killTimer);
            killTimer = null;
          }
          resolve();
        }
      };
      if (proc.exitCode !== null || proc.signalCode !== null) {
        done();
        return;
      }
      proc.once('exit', done);
      try {
        proc.kill('SIGTERM');
      } catch (_) {}
      killTimer = setTimeout(() => {
        killTimer = null;
        try {
          if (proc.exitCode === null && proc.signalCode === null) {
            proc.kill('SIGKILL');
          }
        } catch (_) {}
        done();
      }, 1500);
      if (killTimer && typeof killTimer.unref === 'function') {
        killTimer.unref();
      }
    });
  }

  async dispose() {
    this.disposed = true;
    await this.disconnect();
    this.removeAllListeners();
  }

  _writeJson(msg) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error('ACP stdin is closed');
    }
    this.proc.stdin.write(JSON.stringify(msg) + '\n', 'utf8');
  }

  _onStdoutData(chunk) {
    this.stdoutBuffer += chunk;
    let nlIdx;
    while ((nlIdx = this.stdoutBuffer.indexOf('\n')) !== -1) {
      const rawLine = this.stdoutBuffer.slice(0, nlIdx).replace(/\r$/, '');
      this.stdoutBuffer = this.stdoutBuffer.slice(nlIdx + 1);
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (_) {
        this.emit('stderr', '[non-json stdout] ' + trimmed);
        continue;
      }
      this._handleMessage(msg);
    }
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    // Response to our outgoing request
    if (msg.id !== undefined && msg.method === undefined) {
      const pending = this.pendingRequests.get(msg.id);
      if (!pending) return;
      this.pendingRequests.delete(msg.id);
      this._clearPendingTimers(pending);
      if (msg.error) {
        const err = new Error(msg.error.message || 'ACP error');
        err.code = msg.error.code;
        err.data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming notification from agent
    if (msg.id === undefined && typeof msg.method === 'string') {
      if (msg.method === 'session/update' && msg.params) {
        const notifSessionId =
          msg.params.sessionId !== undefined && msg.params.sessionId !== null
            ? String(msg.params.sessionId)
            : '';
        const sessionMatches = !notifSessionId || !this.sessionId || notifSessionId === this.sessionId;
        if (this.connected && sessionMatches) {
          this._touchPromptActivity();
        }
        const update = msg.params.update;
        if (update && update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
          this.configOptions = update.configOptions;
        } else if (update && update.sessionUpdate === 'session_info_update' && update.title) {
          this.sessionTitle = String(update.title);
        } else if (update && update.sessionUpdate === 'current_mode_update') {
          const nextModeId = update.currentModeId !== undefined ? update.currentModeId : update.modeId;
          if (nextModeId !== undefined && nextModeId !== null) {
            if (!this.modes || typeof this.modes !== 'object') {
              this.modes = { currentModeId: String(nextModeId), availableModes: [] };
            } else {
              this.modes = { ...this.modes, currentModeId: String(nextModeId) };
            }
          }
        }
        this.emit('sessionUpdate', msg.params);
      } else {
        if (this.connected) {
          const notifSessionId =
            msg.params && msg.params.sessionId !== undefined && msg.params.sessionId !== null
              ? String(msg.params.sessionId)
              : '';
          const sessionMatches = !notifSessionId || !this.sessionId || notifSessionId === this.sessionId;
          if (sessionMatches) {
            this._touchPromptActivity();
          }
        }
        this.emit('notification', msg);
      }
      return;
    }

    // Incoming request from agent (must reply with result or error)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      this._handleAgentRequest(msg.id, msg.method, msg.params || {});
    }
  }

  async _handleAgentRequest(id, method, params) {
    let waitToken = null;
    if (method === 'session/request_permission') {
      waitToken = this._nextPermissionWaitSeq++;
      this._activePermissionWaits.add(waitToken);
      this._pausePromptIdleTimers();
    } else if (this.connected) {
      this._touchPromptActivity();
    }
    try {
      let result;
      switch (method) {
        case 'session/request_permission':
          result = await this._handlePermissionRequest(params);
          break;
        case 'fs/read_text_file':
          result = await this._handleReadTextFile(params);
          break;
        case 'fs/write_text_file':
          result = await this._handleWriteTextFile(params);
          break;
        case 'terminal/create':
          result = await this._handleTerminalCreate(params);
          break;
        case 'terminal/output':
          result = this._handleTerminalOutput(params);
          break;
        case 'terminal/wait_for_exit':
          result = await this._handleTerminalWaitForExit(params);
          break;
        case 'terminal/kill':
          result = this._handleTerminalKill(params);
          break;
        case 'terminal/release':
          result = this._handleTerminalRelease(params);
          break;
        default:
          this._writeJson({
            jsonrpc: '2.0',
            id,
            error: createJsonRpcError(-32601, 'Method not supported by KuCode ACP client: ' + method),
          });
          return;
      }
      this._writeJson({ jsonrpc: '2.0', id, result: result === undefined ? {} : result });
    } catch (err) {
      try {
        this._writeJson({
          jsonrpc: '2.0',
          id,
          error: createJsonRpcError(-32000, err && err.message ? err.message : String(err)),
        });
      } catch (_) {}
    } finally {
      if (waitToken !== null) {
        this._activePermissionWaits.delete(waitToken);
      }
      if (this.connected) {
        this._touchPromptActivity();
      }
    }
  }

  _resolveAndVerifyWriteTarget(requestedPath, expectedSafePath) {
    if (!this.isWorkspaceTrusted()) {
      throw new Error('Workspace is untrusted');
    }
    const lockedPath = resolveSafeWorkspacePath(this.workspaceRoot, requestedPath);
    if (expectedSafePath !== undefined && lockedPath !== expectedSafePath) {
      throw new Error('Target path resolved inconsistently under write lock: ' + requestedPath);
    }
    const canonicalRoot = fs.realpathSync(this.workspaceRoot);
    const rawCandidate = path.isAbsolute(requestedPath)
      ? path.resolve(requestedPath)
      : path.resolve(canonicalRoot, requestedPath);
    if (rawCandidate !== lockedPath) {
      throw new Error('Symlink write target rejected: ' + requestedPath);
    }
    for (const candidatePath of [rawCandidate, lockedPath]) {
      let stat = null;
      try {
        stat = fs.lstatSync(candidatePath);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          throw err;
        }
      }
      if (stat && stat.isSymbolicLink()) {
        throw new Error('Symlink write target rejected: ' + requestedPath);
      }
    }
    return lockedPath;
  }

  async _handlePermissionRequest(params) {
    if (!this.isWorkspaceTrusted()) {
      return { outcome: { outcome: 'cancelled' } };
    }
    if (typeof this.onPermissionRequest === 'function') {
      const result = await this.onPermissionRequest(params);
      if (!this.isWorkspaceTrusted()) {
        return { outcome: { outcome: 'cancelled' } };
      }
      return result;
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  async _handleReadTextFile(params) {
    if (!this.isWorkspaceTrusted()) {
      throw new Error('Workspace is untrusted');
    }
    const reqParams = params && typeof params === 'object' ? params : {};
    const safePath = resolveSafeWorkspacePath(this.workspaceRoot, reqParams.path);
    let content = null;
    if (typeof this.readOpenEditorText === 'function') {
      content = await this.readOpenEditorText(safePath);
      if (!this.isWorkspaceTrusted()) {
        throw new Error('Workspace is untrusted');
      }
    }
    if (content === null || content === undefined) {
      const lockedPath = resolveSafeWorkspacePath(this.workspaceRoot, reqParams.path);
      if (lockedPath !== safePath) {
        throw new Error('Target path resolved inconsistently during read: ' + reqParams.path);
      }
      const stat = fs.lstatSync(lockedPath);
      if (stat.isSymbolicLink()) {
        throw new Error('Symlink read target rejected: ' + reqParams.path);
      }
      if (!stat.isFile()) {
        throw new Error('Target path is not a regular file: ' + reqParams.path);
      }
      if (stat.size > MAX_READ_BYTES) {
        throw new Error(`File exceeds ${MAX_READ_BYTES} byte read limit`);
      }
      const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      const fd = fs.openSync(lockedPath, openFlags);
      try {
        const fdStat = fs.fstatSync(fd);
        if (!fdStat.isFile()) {
          throw new Error('Target path is not a regular file: ' + reqParams.path);
        }
        if (fdStat.size > MAX_READ_BYTES) {
          throw new Error(`File exceeds ${MAX_READ_BYTES} byte read limit`);
        }
        content = fs.readFileSync(fd, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
    }
    return {
      content: sliceLines(content, reqParams.line, reqParams.limit),
    };
  }

  async _handleWriteTextFile(params) {
    if (!this.isWorkspaceTrusted()) {
      throw new Error('Workspace is untrusted');
    }
    const reqParams = params && typeof params === 'object' ? params : {};
    const safePath = this._resolveAndVerifyWriteTarget(reqParams.path);
    const content = String(reqParams.content ?? '');
    if (Buffer.byteLength(content, 'utf8') > MAX_READ_BYTES) {
      throw new Error(`Write exceeds ${MAX_READ_BYTES} byte limit`);
    }
    await this.withWriteLock(safePath, async () => {
      const lockedPath = this._resolveAndVerifyWriteTarget(reqParams.path, safePath);
      let beforeWriteToken = undefined;
      let writeSucceeded = false;
      try {
        if (typeof this.onBeforeWriteTextFile === 'function') {
          beforeWriteToken = await this.onBeforeWriteTextFile(lockedPath, content);
          this._resolveAndVerifyWriteTarget(reqParams.path, safePath);
        }
        let handledByEditor = false;
        if (typeof this.writeOpenEditorText === 'function') {
          handledByEditor = Boolean(await this.writeOpenEditorText(lockedPath, content));
          if (!handledByEditor) {
            this._resolveAndVerifyWriteTarget(reqParams.path, safePath);
          }
        }
        if (!handledByEditor) {
          fs.mkdirSync(path.dirname(lockedPath), { recursive: true });
          const openFlags =
            fs.constants.O_WRONLY |
            fs.constants.O_CREAT |
            fs.constants.O_TRUNC |
            (fs.constants.O_NOFOLLOW || 0);
          const fd = fs.openSync(lockedPath, openFlags, 0o666);
          try {
            fs.writeFileSync(fd, content, 'utf8');
          } finally {
            fs.closeSync(fd);
          }
        }
        writeSucceeded = true;
        if (typeof this.onAfterWriteTextFile === 'function') {
          await this.onAfterWriteTextFile(lockedPath, content, beforeWriteToken);
        }
        this.emit('fileWritten', { path: lockedPath, content });
      } finally {
        if (!writeSucceeded && typeof this.onWriteTextFileAborted === 'function') {
          try {
            await this.onWriteTextFileAborted(lockedPath, beforeWriteToken);
          } catch (_) {}
        }
      }
    });
    return {};
  }

  async _handleTerminalCreate(params) {
    if (!this.isWorkspaceTrusted()) {
      throw new Error('Workspace is untrusted');
    }
    if (this.terminals.size >= MAX_TERMINALS) {
      throw new Error(`Maximum concurrent ACP terminals (${MAX_TERMINALS}) reached`);
    }
    params = params && typeof params === 'object' ? params : {};
    const command = String(params.command || '').trim();
    if (!command) throw new Error('terminal/create requires command');
    const args = Array.isArray(params.args) ? params.args.map(String) : [];
    const cwd = params.cwd
      ? resolveSafeWorkspacePath(this.workspaceRoot, params.cwd)
      : this.workspaceRoot;

    const env = { ...process.env, PATH: buildAugmentedPath(process.env.PATH, process.env.HOME) };
    let explicitTp = null;
    if (Array.isArray(params.env)) {
      for (const item of params.env) {
        if (item && typeof item.name === 'string' && typeof item.value === 'string') {
          env[item.name] = item.value;
          if (item.name === 'TRACEPARENT') explicitTp = item.value;
        }
      }
    }
    const derivedTp = deriveChildTraceParent(explicitTp || this.agentTraceParent || process.env.TRACEPARENT);
    if (derivedTp) {
      env.TRACEPARENT = derivedTp;
    } else {
      delete env.TRACEPARENT;
    }

    const byteLimit = Math.min(
      Math.max(1024, Number(params.outputByteLimit) || DEFAULT_TERMINAL_OUTPUT_LIMIT),
      2 * 1024 * 1024
    );
    const terminalId = 'term-' + this.nextTerminalSeq++;
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    const record = {
      id: terminalId,
      child,
      chunks: [],
      byteCount: 0,
      byteLimit,
      truncated: false,
      exitStatus: null,
      exitPromise: null,
    };

    const appendOutput = (buf) => {
      const data = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
      if (record.byteCount + data.length <= record.byteLimit) {
        record.chunks.push(data);
        record.byteCount += data.length;
      } else {
        const remaining = record.byteLimit - record.byteCount;
        if (remaining > 0) {
          record.chunks.push(data.subarray(0, remaining));
          record.byteCount += remaining;
        }
        record.truncated = true;
      }
    };

    const onTerminalActivity = () => {
      if (this.connected) {
        this._touchPromptActivity();
      }
    };

    child.stdout.on('data', (buf) => {
      appendOutput(buf);
      onTerminalActivity();
    });
    child.stderr.on('data', (buf) => {
      appendOutput(buf);
      onTerminalActivity();
    });

    record.exitPromise = new Promise((resolve) => {
      const finish = (exitCode, signal) => {
        if (!record.exitStatus) {
          record.exitStatus = {
            exitCode: typeof exitCode === 'number' ? exitCode : null,
            signal: signal ? String(signal) : null,
          };
          onTerminalActivity();
          resolve(record.exitStatus);
        }
      };
      child.on('exit', (code, signal) => finish(code, signal));
      child.on('error', (err) => {
        appendOutput(Buffer.from('\n' + err.message + '\n', 'utf8'));
        finish(127, null);
      });
    });

    this.terminals.set(terminalId, record);
    return { terminalId };
  }

  _handleTerminalOutput(params) {
    const record = this.terminals.get(String(params.terminalId || ''));
    if (!record) throw new Error('Unknown terminalId: ' + params.terminalId);
    const res = {
      output: Buffer.concat(record.chunks).toString('utf8'),
      truncated: record.truncated,
    };
    if (record.exitStatus) {
      res.exitStatus = record.exitStatus;
    }
    return res;
  }

  async _handleTerminalWaitForExit(params) {
    const record = this.terminals.get(String(params.terminalId || ''));
    if (!record) throw new Error('Unknown terminalId: ' + params.terminalId);
    return await record.exitPromise;
  }

  _killTerminalRecord(record) {
    if (!record || !record.child || record.exitStatus) return;
    const pid = record.child.pid;
    try {
      if (pid) process.kill(-pid, 'SIGTERM');
      else record.child.kill('SIGTERM');
    } catch (_) {
      try {
        record.child.kill('SIGTERM');
      } catch (_) {}
    }
    const killTimer = setTimeout(() => {
      if (!record.exitStatus) {
        try {
          if (pid) process.kill(-pid, 'SIGKILL');
          else record.child.kill('SIGKILL');
        } catch (_) {
          try {
            record.child.kill('SIGKILL');
          } catch (_) {}
        }
      }
    }, 1000);
    if (typeof killTimer.unref === 'function') {
      killTimer.unref();
    }
    if (record.exitPromise && typeof record.exitPromise.then === 'function') {
      record.exitPromise.then(() => clearTimeout(killTimer));
    }
  }

  _handleTerminalKill(params) {
    const record = this.terminals.get(String(params.terminalId || ''));
    if (!record) throw new Error('Unknown terminalId: ' + params.terminalId);
    this._killTerminalRecord(record);
    return {};
  }

  _handleTerminalRelease(params) {
    const id = String(params.terminalId || '');
    const record = this.terminals.get(id);
    if (record) {
      this._killTerminalRecord(record);
      this.terminals.delete(id);
    }
    return {};
  }

  _cleanupAllTerminals() {
    for (const record of this.terminals.values()) {
      this._killTerminalRecord(record);
    }
    this.terminals.clear();
  }

  _clearPendingTimers(pending) {
    if (!pending) return;
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    if (pending.idleTimer) {
      clearTimeout(pending.idleTimer);
      pending.idleTimer = null;
    }
    if (pending.maxTimer) {
      clearTimeout(pending.maxTimer);
      pending.maxTimer = null;
    }
  }

  _pausePromptIdleTimers() {
    for (const pending of this.pendingRequests.values()) {
      if (pending.method === 'session/prompt' && pending.idleTimer) {
        clearTimeout(pending.idleTimer);
        pending.idleTimer = null;
      }
    }
  }

  _touchPromptActivity() {
    if (this._activePermissionWaits.size > 0) {
      return;
    }
    for (const pending of this.pendingRequests.values()) {
      if (pending.method === 'session/prompt' && typeof pending.armIdleTimer === 'function') {
        pending.armIdleTimer();
      }
    }
  }

  _rejectAllPending(err) {
    for (const pending of this.pendingRequests.values()) {
      this._clearPendingTimers(pending);
      pending.reject(err);
    }
    this.pendingRequests.clear();
  }
}

module.exports = {
  PROTOCOL_VERSION,
  DEFAULT_INIT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_PROMPT_IDLE_TIMEOUT_MS,
  DEFAULT_PROMPT_MAX_TIMEOUT_MS,
  DEFAULT_AGENT_PRESETS,
  SAFE_AUTO_KINDS,
  FORBIDDEN_AUTO_KINDS,
  FORBIDDEN_INPUT_KEYS,
  PATH_INPUT_KEYS,
  buildAugmentedPath,
  resolveExecutableOnPath,
  resolveSafeWorkspacePath,
  normalizeToolCandidatePath,
  inspectToolRawInput,
  mergeToolCallMetadata,
  mergeToolCallParams,
  extractToolCandidatePaths,
  sliceLines,
  isAuthRequiredError,
  redactSensitiveText,
  redactErrorMessage,
  classifyAutoApprove,
  parseTraceParent,
  deriveChildTraceParent,
  AcpSessionClient,
};
