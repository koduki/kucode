'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const {
  DEFAULT_AGENT_PRESETS,
  DEFAULT_PROMPT_IDLE_TIMEOUT_MS,
  DEFAULT_PROMPT_MAX_TIMEOUT_MS,
  SAFE_AUTO_KINDS,
  FORBIDDEN_AUTO_KINDS,
  resolveExecutableOnPath,
  resolveSafeWorkspacePath,
  isAuthRequiredError,
  inspectToolRawInput,
  classifyAutoApprove,
  mergeToolCallMetadata,
  mergeToolCallParams,
  redactSensitiveText,
  redactErrorMessage,
  AcpSessionClient,
} = require('./acp-client');

const VALID_PERMISSION_MODES = new Set(['ask', 'auto', 'allowAll']);
const MIN_PROMPT_IDLE_TIMEOUT_MS = 10_000;
const MAX_PROMPT_IDLE_TIMEOUT_MS = 1_800_000;
const MAX_QUEUE = 20;
const MAX_SNAPSHOT_TURNS = 50;
const MAX_TOOL_CALL_CACHE = 256;
const MAX_EVICTED_UNSAFE_IDS = 1024;
const WORKSPACE_STATE_KEY = 'kucode.acp.sessions.v1';

function createNonce() {
  return crypto.randomBytes(16).toString('base64');
}

function getWorkspaceRoot() {
  const folders = vscode.workspace && vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0 && folders[0] && folders[0].uri && folders[0].uri.fsPath) {
    return folders[0].uri.fsPath;
  }
  return '/workspace';
}

function normalizePermissionMode(raw) {
  return VALID_PERMISSION_MODES.has(raw) ? raw : 'ask';
}

function normalizePermissionOptionKind(kind) {
  if (typeof kind !== 'string') return '';
  return kind.trim().toLowerCase().replace(/-/g, '_');
}

const APPROVAL_TEXT_RE = /\b(?:allow(?:[_-](?:once|always))?|approve|yes|accept|proceed|confirm|run)\b/i;
const REJECT_TEXT_RE = /\b(?:reject|deny|cancel|abort|no)\b/i;

function selectAllowOptionForMode(options, mode) {
  const list = Array.isArray(options)
    ? options.filter((o) => o && typeof o === 'object' && o.optionId)
    : [];
  if (list.length === 0) return null;

  if (mode === 'auto') {
    for (const opt of list) {
      const normKind = normalizePermissionOptionKind(opt.kind);
      if (normKind) {
        if (normKind === 'allow_once') return opt;
      } else if (normalizePermissionOptionKind(opt.optionId) === 'allow_once') {
        return opt;
      }
    }
    return null;
  }

  if (mode === 'allowAll') {
    const byKind = (target) => list.find((opt) => normalizePermissionOptionKind(opt.kind) === target);
    const byAbsentKindAndId = (target) =>
      list.find(
        (opt) =>
          !normalizePermissionOptionKind(opt.kind) &&
          normalizePermissionOptionKind(opt.optionId) === target
      );

    return (
      byKind('allow_once') ||
      byAbsentKindAndId('allow_once') ||
      byKind('allow_always') ||
      byAbsentKindAndId('allow_always') ||
      byKind('allow') ||
      byAbsentKindAndId('allow') ||
      list.find((opt) => {
        const normKind = normalizePermissionOptionKind(opt.kind);
        if (normKind && /^(?:reject|deny|cancel|abort)/.test(normKind)) return false;
        const text = `${opt.optionId || ''} ${opt.name || ''}`;
        if (REJECT_TEXT_RE.test(text)) return false;
        if (normKind && normKind.startsWith('allow')) return true;
        return APPROVAL_TEXT_RE.test(text);
      }) ||
      null
    );
  }

  return null;
}

function formatAutoFallbackReason(reasonCode) {
  const code = redactSensitiveText(String(reasonCode || 'unknown')).slice(0, 80);
  switch (code) {
    case 'disallowed_or_unknown_kind':
      return `読取/編集以外のツール種別のため手動承認が必要です (${code})`;
    case 'forbidden_input_field':
      return `コマンド実行・外部URL・解析不能な入力を含むため手動承認が必要です (${code})`;
    case 'locations_limit_exceeded':
      return `対象パス数が上限を超えたため手動承認が必要です (${code})`;
    case 'tool_metadata_evicted':
      return `ツール履歴キャッシュ上限により安全情報を再確認するため手動承認が必要です (${code})`;
    case 'missing_target_path':
      return `対象ファイルパスが特定できないため手動承認が必要です (${code})`;
    case 'missing_workspace_root':
      return `ワークスペースルートが未設定のため手動承認が必要です (${code})`;
    case 'path_outside_workspace':
      return `ワークスペース外または不正なパスが指定されたため手動承認が必要です (${code})`;
    case 'protected_git_path':
      return `.git 保護対象パスへの操作のため手動承認が必要です (${code})`;
    case 'no_allow_once_option':
      return `エージェントが allow_once オプションを提示していないため手動承認が必要です (${code})`;
    default:
      return `安全確認のため手動承認が必要です (${code})`;
  }
}

function getApplicationSetting(cfg, key, fallback) {
  if (cfg && typeof cfg.inspect === 'function') {
    const inspected = cfg.inspect(key);
    if (inspected && typeof inspected === 'object') {
      if (inspected.globalValue !== undefined) return inspected.globalValue;
      if (inspected.globalRemoteValue !== undefined) return inspected.globalRemoteValue;
      if (inspected.defaultValue !== undefined) return inspected.defaultValue;
      return fallback;
    }
    return fallback;
  }
  const value = cfg && typeof cfg.get === 'function' ? cfg.get(key) : undefined;
  return value !== undefined ? value : fallback;
}

function normalizePromptIdleTimeoutMs(raw, fallback = DEFAULT_PROMPT_IDLE_TIMEOUT_MS) {
  let num = NaN;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string' && raw.trim().length > 0) {
    num = Number(raw.trim());
  }
  if (!Number.isFinite(num) || num <= 0) {
    return fallback;
  }
  const rounded = Math.round(num);
  if (rounded <= 0) {
    return fallback;
  }
  return Math.min(MAX_PROMPT_IDLE_TIMEOUT_MS, Math.max(MIN_PROMPT_IDLE_TIMEOUT_MS, rounded));
}

function getConfiguredPromptIdleTimeoutMs(cfg) {
  const raw = getApplicationSetting(cfg, 'acp.promptIdleTimeoutMs', DEFAULT_PROMPT_IDLE_TIMEOUT_MS);
  return normalizePromptIdleTimeoutMs(raw, DEFAULT_PROMPT_IDLE_TIMEOUT_MS);
}

function getConfiguredAgents() {
  const cfg = vscode.workspace && typeof vscode.workspace.getConfiguration === 'function'
    ? vscode.workspace.getConfiguration('kucode')
    : null;
  const custom = getApplicationSetting(cfg, 'acp.agents', {}) || {};
  const merged = {};
  for (const [id, preset] of Object.entries(DEFAULT_AGENT_PRESETS)) {
    merged[id] = { ...preset };
  }
  if (custom && typeof custom === 'object') {
    for (const [id, entry] of Object.entries(custom)) {
      if (!entry || typeof entry !== 'object' || !entry.command) continue;
      merged[id] = {
        id,
        label: entry.label || id,
        command: String(entry.command),
        args: Array.isArray(entry.args) ? entry.args.map(String) : [],
        env: entry.env && typeof entry.env === 'object' ? { ...entry.env } : {},
        installCommand: entry.installCommand || '',
        loginCommand: entry.loginCommand || '',
        description: entry.description || '',
      };
    }
  }
  return merged;
}

function mapDiagnosticSeverity(severity) {
  if (typeof severity === 'string' && severity.trim()) return severity.trim();
  if (severity === 0) return 'Error';
  if (severity === 1) return 'Warning';
  if (severity === 2) return 'Info';
  if (severity === 3) return 'Hint';
  return 'Diagnostic';
}

function isSymbolicLinkPath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    return true;
  }
}

class AcpSessionStore {
  constructor({
    storageFilePath,
    workspaceState,
    workspaceRoot,
    maxSessions = 30,
    maxTurnsPerSession = 40,
  } = {}) {
    this.storageFilePath =
      typeof storageFilePath === 'string' && storageFilePath.trim().length > 0
        ? storageFilePath.trim()
        : null;
    this.workspaceState =
      !this.storageFilePath &&
      workspaceState &&
      typeof workspaceState.get === 'function' &&
      typeof workspaceState.update === 'function'
        ? workspaceState
        : null;
    this.workspaceRoot = typeof workspaceRoot === 'string' ? workspaceRoot : '';
    this.maxSessions = Math.max(1, Number(maxSessions) || 30);
    this.maxTurnsPerSession = Math.max(1, Number(maxTurnsPerSession) || 40);
    this.sessions = new Map();
    this._writeChain = Promise.resolve();
    this._writeSeq = 0;
    this._load();
  }

  _deepClone(val) {
    return JSON.parse(JSON.stringify(val));
  }

  _sanitizeTool(tool) {
    const t = tool && typeof tool === 'object' ? tool : {};
    return {
      id: String(t.id || ''),
      title: redactSensitiveText(t.title || t.name || ''),
      status: redactSensitiveText(t.status || ''),
      summary: redactSensitiveText(t.summary || ''),
    };
  }

  _sanitizeChangedFile(file) {
    const f = file && typeof file === 'object' ? file : {};
    const rel = String(f.relPath || f.path || '');
    return {
      path: rel,
      relPath: rel,
      created: Boolean(f.created),
      existed: f.existed !== undefined ? Boolean(f.existed) : !f.created,
      undone: Boolean(f.undone),
    };
  }

  _sanitizeTurn(turn, finalizeStreaming) {
    const t = turn && typeof turn === 'object' ? turn : {};
    let status = typeof t.status === 'string' ? t.status : 'completed';
    if (finalizeStreaming && status === 'streaming') {
      status = 'interrupted';
    }
    const createdAt = Number(t.createdAt) || Date.now();
    const updatedAt = Number(t.updatedAt) || createdAt;
    return {
      id: String(t.id || ('turn-' + createdAt)),
      userText: redactSensitiveText(t.userText || ''),
      assistantText: redactSensitiveText(t.assistantText || ''),
      thoughtText: redactSensitiveText(t.thoughtText || ''),
      errorText: redactSensitiveText(t.errorText || ''),
      attachments: Array.isArray(t.attachments)
        ? t.attachments.map((a) => redactSensitiveText(String(a || '')))
        : [],
      tools: Array.isArray(t.tools) ? t.tools.map((item) => this._sanitizeTool(item)) : [],
      changedFiles: Array.isArray(t.changedFiles)
        ? t.changedFiles.map((f) => this._sanitizeChangedFile(f))
        : [],
      status,
      stopReason: t.stopReason ? redactSensitiveText(t.stopReason) : '',
      createdAt,
      updatedAt,
    };
  }

  _sanitizeSession(record, finalizeStreaming) {
    const r = record && typeof record === 'object' ? record : {};
    const now = Date.now();
    const createdAt = Number(r.createdAt) || now;
    const updatedAt = Number(r.updatedAt) || createdAt;
    const rawTurns = Array.isArray(r.turns) ? r.turns : [];
    const trimmedTurns = rawTurns.slice(-this.maxTurnsPerSession).map((t) =>
      this._sanitizeTurn(t, finalizeStreaming)
    );
    const localId = r.localId
      ? String(r.localId)
      : 'sess-' + now + '-' + crypto.randomBytes(4).toString('hex');
    return {
      localId,
      remoteSessionId: r.remoteSessionId ? String(r.remoteSessionId) : null,
      agentId: String(r.agentId || 'antigravity'),
      workspaceRoot: String(r.workspaceRoot || this.workspaceRoot || ''),
      title: redactSensitiveText(r.title || ''),
      handoffContext: r.handoffContext ? redactSensitiveText(r.handoffContext) : '',
      createdAt,
      updatedAt,
      turns: trimmedTurns,
    };
  }

  _load() {
    let rawData = null;
    try {
      if (this.storageFilePath) {
        if (fs.existsSync(this.storageFilePath)) {
          const text = fs.readFileSync(this.storageFilePath, 'utf8');
          if (text && text.trim().length > 0) {
            rawData = JSON.parse(text);
          }
        }
      } else if (this.workspaceState) {
        rawData = this.workspaceState.get(WORKSPACE_STATE_KEY);
      }
    } catch (_) {
      this.sessions.clear();
      return;
    }

    const list = Array.isArray(rawData)
      ? rawData
      : rawData && typeof rawData === 'object' && Array.isArray(rawData.sessions)
        ? rawData.sessions
        : [];

    let hadStreaming = false;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (
        Array.isArray(item.turns) &&
        item.turns.some((t) => t && t.status === 'streaming')
      ) {
        hadStreaming = true;
      }
      const clean = this._sanitizeSession(item, true);
      this.sessions.set(clean.localId, clean);
    }
    this._prune();
    if (hadStreaming) {
      this._schedulePersist();
    }
  }

  _prune() {
    if (this.sessions.size <= this.maxSessions) return;
    const sorted = Array.from(this.sessions.values()).sort(
      (a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt)
    );
    const keep = new Set(sorted.slice(0, this.maxSessions).map((s) => s.localId));
    for (const key of Array.from(this.sessions.keys())) {
      if (!keep.has(key)) {
        this.sessions.delete(key);
      }
    }
  }

  _schedulePersist() {
    if (!this.storageFilePath && !this.workspaceState) return;
    const payload = {
      version: 1,
      sessions: this.listSessions(),
    };
    if (this.storageFilePath) {
      const targetPath = this.storageFilePath;
      const json = JSON.stringify(payload, null, 2);
      this._writeChain = this._writeChain.then(() => {
        const seq = ++this._writeSeq;
        const tmpPath = `${targetPath}.tmp.${process.pid}.${seq}`;
        try {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(tmpPath, json, 'utf8');
          fs.renameSync(tmpPath, targetPath);
        } catch (_) {
          try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
          } catch (__) {}
        }
      });
    } else if (this.workspaceState) {
      this._writeChain = this._writeChain.then(async () => {
        try {
          await this.workspaceState.update(WORKSPACE_STATE_KEY, payload);
        } catch (_) {}
      });
    }
  }

  listSessions({ workspaceRoot } = {}) {
    const filterRoot = typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0
      ? workspaceRoot.trim()
      : '';
    const all = Array.from(this.sessions.values()).filter((s) => {
      if (!filterRoot) return true;
      return s.workspaceRoot === filterRoot;
    });
    all.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt));
    return this._deepClone(all);
  }

  getSession(localId) {
    if (!localId) return null;
    const found = this.sessions.get(String(localId));
    return found ? this._deepClone(found) : null;
  }

  getLastActiveSession(workspaceRoot) {
    const list = this.listSessions(workspaceRoot ? { workspaceRoot } : {});
    return list.length > 0 ? list[0] : null;
  }

  upsertSession(sessionRecord) {
    const clean = this._sanitizeSession(sessionRecord, false);
    this.sessions.set(clean.localId, clean);
    this._prune();
    this._schedulePersist();
    return this._deepClone(clean);
  }

  deleteSession(localId) {
    const existed = this.sessions.delete(String(localId || ''));
    if (existed) {
      this._schedulePersist();
    }
    return existed;
  }

  buildHandoffContext(sessionRecord, maxTurns = 6) {
    if (!sessionRecord || !Array.isArray(sessionRecord.turns) || sessionRecord.turns.length === 0) {
      return '';
    }
    const count = Math.max(1, Number(maxTurns) || 6);
    const slice = sessionRecord.turns.slice(-count);
    const lines = ['[Previous conversation context]'];
    if (sessionRecord.title) {
      lines.push('Session: ' + redactSensitiveText(sessionRecord.title));
    }
    let hasContent = false;
    for (const turn of slice) {
      if (!turn || typeof turn !== 'object') continue;
      if (turn.userText) {
        lines.push('User: ' + redactSensitiveText(turn.userText).slice(0, 1200));
        hasContent = true;
      }
      if (turn.assistantText) {
        lines.push('Assistant: ' + redactSensitiveText(turn.assistantText).slice(0, 1600));
        hasContent = true;
      } else if (turn.errorText) {
        lines.push('Error: ' + redactSensitiveText(turn.errorText).slice(0, 400));
        hasContent = true;
      }
      if (turn.status === 'interrupted') {
        lines.push('(Previous response was interrupted)');
        hasContent = true;
      }
    }
    if (!hasContent) return '';
    return redactSensitiveText(lines.join('\n'));
  }

  flush() {
    return this._writeChain;
  }
}

class AcpChatViewProvider {
  constructor(options) {
    const opts = options && typeof options === 'object' ? options : {};
    this.reportHostEvent = opts.reportHostEvent || (() => {});
    this.reportHostSpan = opts.reportHostSpan || null;
    this.writeHostClipboard = opts.writeHostClipboard || null;
    this.extensionVersion = (options && options.extensionVersion) || '0.10.7';
    this.promptIdleTimeoutMsOverride =
      typeof opts.promptIdleTimeoutMs === 'number' &&
      Number.isFinite(opts.promptIdleTimeoutMs) &&
      opts.promptIdleTimeoutMs > 0
        ? opts.promptIdleTimeoutMs
        : null;
    this.promptMaxTimeoutMsOverride =
      typeof opts.promptMaxTimeoutMs === 'number' &&
      Number.isFinite(opts.promptMaxTimeoutMs) &&
      opts.promptMaxTimeoutMs > 0
        ? opts.promptMaxTimeoutMs
        : null;
    this.extensionContext = opts.extensionContext || null;
    this.snapshotProvider = opts.snapshotProvider || null;

    const wsRoot = getWorkspaceRoot();
    let storageFilePath = opts.storageFilePath || null;
    let workspaceState = null;
    if (!storageFilePath && this.extensionContext) {
      if (
        this.extensionContext.globalStorageUri &&
        this.extensionContext.globalStorageUri.fsPath
      ) {
        const hash = crypto
          .createHash('sha256')
          .update(String(wsRoot || '/workspace'))
          .digest('hex')
          .slice(0, 12);
        storageFilePath = path.join(
          this.extensionContext.globalStorageUri.fsPath,
          `acp-sessions-${hash}.json`
        );
      } else if (this.extensionContext.workspaceState) {
        workspaceState = this.extensionContext.workspaceState;
      }
    }

    this.sessionStore = new AcpSessionStore({
      storageFilePath,
      workspaceState,
      workspaceRoot: wsRoot,
    });

    this.webviewView = null;
    this.client = null;
    this.activeAgentId = 'antigravity';
    this.permissionMode = 'ask';
    this.pendingPermissions = new Map();
    this.nextPermSeq = 1;
    this.isPrompting = false;
    this.availableCommands = [];
    this.configOptions = [];
    this.modes = null;
    this.sessionTitle = '';
    this.pendingAttachments = [];

    this.sessionGen = 0;
    this.turnGen = 0;
    this.activeTurnId = null;
    this.activeTurnRecord = null;
    this.turnSnapshots = new Map();
    this.toolCallMetadataCache = new Map();
    this.evictedUnsafeToolCallIds = new Set();
    this.evictedUnsafeOverflow = false;
    this.promptQueue = [];
    this.nextQueueSeq = 1;
    this.implicitContextEnabled = true;
    this.implicitContext = null;
    this.currentLocalSessionId = null;
    this.pendingHandoffContext = '';
    this.currentSessionTurns = [];
    this.remoteSessionsCache = new Map();
    this._turnCancelled = false;
  }

  _clearToolCallMetaCache() {
    this.toolCallMetadataCache.clear();
    this.evictedUnsafeToolCallIds.clear();
    this.evictedUnsafeOverflow = false;
  }

  _isUnsafeToolCallMeta(meta) {
    if (!meta || typeof meta !== 'object') return false;
    if (meta._locationsOverflow === true) return true;
    if (inspectToolRawInput(meta.rawInput).hasForbiddenField) return true;
    const kindLower = typeof meta.kind === 'string' ? meta.kind.trim().toLowerCase() : '';
    if (kindLower && (FORBIDDEN_AUTO_KINDS.includes(kindLower) || !SAFE_AUTO_KINDS.includes(kindLower))) {
      return true;
    }
    const hasLocs = Array.isArray(meta.locations) && meta.locations.length > 0;
    const hasRaw = meta.rawInput !== undefined && meta.rawInput !== null && meta.rawInput !== '';
    if (kindLower || hasLocs || hasRaw) {
      const checkKind = kindLower || 'edit';
      return classifyAutoApprove({ toolCall: { ...meta, kind: checkKind } }, getWorkspaceRoot()).allowed !== true;
    }
    return false;
  }

  _getCachedToolCallMeta(toolCallId) {
    if (!toolCallId) return null;
    const key = String(toolCallId);
    if (!this.toolCallMetadataCache.has(key)) return null;
    const val = this.toolCallMetadataCache.get(key);
    this.toolCallMetadataCache.delete(key);
    this.toolCallMetadataCache.set(key, val);
    return val;
  }

  _setCachedToolCallMeta(toolCallId, meta) {
    if (!toolCallId || !meta || typeof meta !== 'object') return;
    const key = String(toolCallId);
    if (this.toolCallMetadataCache.has(key)) {
      this.toolCallMetadataCache.delete(key);
    }
    this.toolCallMetadataCache.set(key, meta);
    while (this.toolCallMetadataCache.size > MAX_TOOL_CALL_CACHE) {
      const oldestKey = this.toolCallMetadataCache.keys().next().value;
      if (oldestKey === undefined) break;
      const evictedMeta = this.toolCallMetadataCache.get(oldestKey);
      this.toolCallMetadataCache.delete(oldestKey);
      if (this._isUnsafeToolCallMeta(evictedMeta)) {
        if (this.evictedUnsafeToolCallIds.size < MAX_EVICTED_UNSAFE_IDS) {
          this.evictedUnsafeToolCallIds.add(oldestKey);
        } else {
          this.evictedUnsafeOverflow = true;
        }
      }
    }
  }

  isViewVisible() {
    return Boolean(this.webviewView && this.webviewView.visible);
  }

  resolveWebviewView(webviewView) {
    this.webviewView = webviewView;
    const cfg = vscode.workspace && typeof vscode.workspace.getConfiguration === 'function'
      ? vscode.workspace.getConfiguration('kucode')
      : null;
    this.activeAgentId = getApplicationSetting(cfg, 'acp.defaultAgent', 'antigravity') || 'antigravity';
    this.permissionMode = normalizePermissionMode(
      getApplicationSetting(cfg, 'acp.permissionMode', 'ask')
    );

    webviewView.webview.options = {
      enableScripts: true,
    };
    webviewView.webview.html = this.buildWebviewHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((msg) => {
      return this._handleWebviewMessage(msg).catch((err) => {
        this._post({ type: 'error', message: err && err.message ? err.message : String(err) });
      });
    });

    webviewView.onDidDispose(() => {
      this.sessionGen += 1;
      this._finalizeActiveTurnAsInterrupted();
      this.promptQueue = [];
      this._cancelAllPendingPermissions();
      this._clearToolCallMetaCache();
      this.modes = null;
      if (this.client) {
        this.client.dispose().catch(() => {});
        this.client = null;
      }
      this.webviewView = null;
    });
  }

  _collectActiveEditorContext() {
    const editor = vscode.window && vscode.window.activeTextEditor;
    if (!editor || !editor.document) return null;
    const doc = editor.document;
    if (doc.uri && doc.uri.scheme && doc.uri.scheme !== 'file') return null;
    const absPath = doc.uri && doc.uri.fsPath ? doc.uri.fsPath : '';
    if (!absPath) return null;
    const root = getWorkspaceRoot();
    let canonicalRoot;
    let safePath;
    try {
      canonicalRoot = fs.realpathSync(root);
      safePath = resolveSafeWorkspacePath(root, absPath);
      if (isSymbolicLinkPath(absPath) || isSymbolicLinkPath(safePath)) {
        return null;
      }
    } catch (_) {
      return null;
    }
    const relPath = path.relative(canonicalRoot, safePath).replace(/\\/g, '/');
    if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath)) {
      return null;
    }
    const sel = editor.selection;
    const hasSelection = Boolean(sel && sel.isEmpty === false);
    const startLine = sel && sel.start ? sel.start.line + 1 : 1;
    const endLine = sel && sel.end ? sel.end.line + 1 : startLine;
    const cursorLine = sel && sel.active ? sel.active.line + 1 : startLine;
    const languageId = doc.languageId || '';
    const label = hasSelection ? `${relPath}:L${startLine}-L${endLine}` : relPath;
    let snippet = '';
    try {
      if (hasSelection && typeof doc.getText === 'function') {
        snippet = String(doc.getText(sel) || '').slice(0, 12 * 1024);
      } else if (typeof doc.getText === 'function') {
        const full = String(doc.getText() || '');
        const lines = full.split(/\r?\n/);
        const from = Math.max(0, cursorLine - 25);
        const to = Math.min(lines.length, cursorLine + 25);
        snippet = lines.slice(from, to).join('\n').slice(0, 8 * 1024);
      }
    } catch (_) {}
    return {
      absPath: safePath,
      relPath,
      languageId,
      hasSelection,
      startLine,
      endLine,
      cursorLine,
      label,
      snippet,
    };
  }

  _collectOpenTabRelPaths() {
    const tabGroups = vscode.window && vscode.window.tabGroups;
    const allGroups = tabGroups && Array.isArray(tabGroups.all) ? tabGroups.all : [];
    if (allGroups.length === 0) return [];
    const root = getWorkspaceRoot();
    let canonicalRoot;
    try {
      canonicalRoot = fs.realpathSync(root);
    } catch (_) {
      return [];
    }
    const rels = [];
    const seen = new Set();
    for (const grp of allGroups) {
      const tabs = grp && Array.isArray(grp.tabs) ? grp.tabs : [];
      for (const tab of tabs) {
        const uri = tab && tab.input && tab.input.uri;
        const fsPath = uri && uri.fsPath ? uri.fsPath : '';
        if (!fsPath) continue;
        if (uri.scheme && uri.scheme !== 'file') continue;
        try {
          const safePath = resolveSafeWorkspacePath(root, fsPath);
          const rel = path.relative(canonicalRoot, safePath).replace(/\\/g, '/');
          if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !seen.has(rel)) {
            seen.add(rel);
            rels.push(rel);
            if (rels.length >= 20) return rels;
          }
        } catch (_) {
          // Ignore tabs outside workspace
        }
      }
    }
    return rels;
  }

  _toPublicImplicitContext(ctx) {
    if (!ctx) return null;
    return {
      relPath: ctx.relPath,
      languageId: ctx.languageId,
      hasSelection: ctx.hasSelection,
      startLine: ctx.startLine,
      endLine: ctx.endLine,
      cursorLine: ctx.cursorLine,
      label: ctx.label,
    };
  }

  pushImplicitContext() {
    const ctx = this._collectActiveEditorContext();
    this.implicitContext = this._toPublicImplicitContext(ctx);
    this._post({
      type: 'implicitContext',
      enabled: this.implicitContextEnabled,
      context: this.implicitContext,
    });
    return this.implicitContext;
  }

  async attachActiveSelection() {
    const editor = vscode.window && vscode.window.activeTextEditor;
    if (!editor || !editor.document) {
      if (vscode.window && typeof vscode.window.showInformationMessage === 'function') {
        vscode.window.showInformationMessage('アクティブなエディタがありません');
      }
      return;
    }
    const doc = editor.document;
    const sel = editor.selection;
    const text = sel && !sel.isEmpty ? doc.getText(sel) : doc.getText();
    const startLine = sel && !sel.isEmpty ? sel.start.line + 1 : 1;
    const endLine = sel && !sel.isEmpty ? sel.end.line + 1 : (doc.lineCount || 1);
    const root = getWorkspaceRoot();
    const rawPath = doc.uri && doc.uri.fsPath ? doc.uri.fsPath : doc.fileName;
    let absPath = rawPath;
    let relPath = path.basename(rawPath || 'untitled');
    if (rawPath && root) {
      try {
        const canonicalRoot = fs.realpathSync(root);
        absPath = resolveSafeWorkspacePath(root, rawPath);
        relPath = path.relative(canonicalRoot, absPath).replace(/\\/g, '/');
      } catch (_) {
        if (vscode.window && typeof vscode.window.showErrorMessage === 'function') {
          vscode.window.showErrorMessage('ワークスペース外のファイルは添付できません');
        }
        return;
      }
    }
    const clipped = text.length > 32 * 1024 ? text.slice(0, 32 * 1024) + '\n...[truncated]' : text;
    const attachment = {
      id: 'att-' + Date.now() + '-' + (++this.nextQueueSeq),
      label: `${relPath}:L${startLine}-L${endLine}`,
      path: absPath,
      startLine,
      endLine,
      text: clipped,
    };
    this.pendingAttachments.push(attachment);
    if (this.webviewView && typeof this.webviewView.show === 'function') {
      this.webviewView.show(true);
    }
    this._post({
      type: 'attachments',
      items: this.pendingAttachments.map(({ id, label }) => ({ id, label })),
    });
  }

  async attachDiagnosticsPrompt(uri, range, diagnostics, options = {}) {
    const root = getWorkspaceRoot();
    const rawPath = uri && uri.fsPath ? uri.fsPath : (typeof uri === 'string' ? uri : '');
    if (!rawPath) return null;
    let canonicalRoot;
    let safePath;
    try {
      canonicalRoot = fs.realpathSync(root);
      safePath = resolveSafeWorkspacePath(root, rawPath);
    } catch (_) {
      this._post({ type: 'error', message: 'ワークスペース外の診断情報は添付できません' });
      return null;
    }
    const relPath = path.relative(canonicalRoot, safePath).replace(/\\/g, '/');
    const list = Array.isArray(diagnostics) ? diagnostics : [];
    const diagLines = [];
    for (const d of list.slice(0, 30)) {
      if (!d) continue;
      const line = d.range && d.range.start ? d.range.start.line + 1 : (range && range.start ? range.start.line + 1 : 1);
      const sev = mapDiagnosticSeverity(d.severity);
      const src = d.source ? `[${d.source}] ` : '';
      diagLines.push(`L${line} (${sev}): ${src}${String(d.message || '')}`);
    }

    let codeContext = '';
    try {
      let fullText = null;
      const openDoc = ((vscode.workspace && vscode.workspace.textDocuments) || []).find(
        (d) => d && d.uri && d.uri.fsPath === safePath
      );
      if (openDoc && typeof openDoc.getText === 'function') {
        fullText = String(openDoc.getText());
      } else {
        try {
          const stat = fs.lstatSync(safePath);
          if (!stat.isSymbolicLink() && stat.isFile() && stat.size <= 512 * 1024) {
            fullText = fs.readFileSync(safePath, 'utf8');
          }
        } catch (err) {
          if (!err || err.code !== 'ENOENT') throw err;
        }
      }
      if (fullText !== null) {
        const lines = fullText.split(/\r?\n/);
        const startLine = range && range.start ? Math.max(1, range.start.line + 1) : 1;
        const endLine = range && range.end ? Math.max(startLine, range.end.line + 1) : startLine;
        const from = Math.max(0, startLine - 11);
        const to = Math.min(lines.length, endLine + 10);
        codeContext = lines.slice(from, to).join('\n').slice(0, 12 * 1024);
      }
    } catch (_) {}

    const parts = [`Diagnostics for ${relPath}:`];
    if (diagLines.length > 0) {
      parts.push(diagLines.join('\n'));
    } else {
      parts.push('(No diagnostic details provided)');
    }
    if (codeContext) {
      parts.push('\nCode context:\n' + codeContext);
    }

    const startLine = range && range.start ? range.start.line + 1 : 1;
    const endLine = range && range.end ? range.end.line + 1 : startLine;
    const attachment = {
      id: 'att-' + Date.now() + '-' + (++this.nextQueueSeq),
      label: `Problems: ${relPath}:L${startLine}`,
      path: safePath,
      startLine,
      endLine,
      text: parts.join('\n'),
    };
    this.pendingAttachments.push(attachment);
    if (this.webviewView && typeof this.webviewView.show === 'function') {
      this.webviewView.show(true);
    }
    this._post({
      type: 'attachments',
      items: this.pendingAttachments.map(({ id, label }) => ({ id, label })),
    });
    const promptText = `Fix the diagnostics in ${relPath}.`;
    if (options && options.autoSend === true) {
      await this._sendPrompt(promptText);
    } else {
      this._post({ type: 'prefillPrompt', text: promptText });
    }
    return attachment;
  }

  async openInTerminal(commandText, name = 'KuCode ACP Setup') {
    if (!vscode.window || typeof vscode.window.createTerminal !== 'function') return;
    const term = vscode.window.createTerminal({ name });
    term.show(false);
    term.sendText(commandText, true);
  }

  async dispose() {
    this.sessionGen += 1;
    this._finalizeActiveTurnAsInterrupted();
    this.promptQueue = [];
    this._cancelAllPendingPermissions();
    this._clearToolCallMetaCache();
    this.modes = null;
    if (this.client) {
      await this.client.dispose();
      this.client = null;
    }
    try {
      await this.sessionStore.flush();
    } catch (_) {}
  }

  _post(payload) {
    if (this.webviewView && this.webviewView.webview) {
      this.webviewView.webview.postMessage(payload);
    }
  }

  _serializeQueue() {
    return this.promptQueue.map((q) => ({
      id: q.id,
      text: q.text,
      attachmentCount: Array.isArray(q.attachments) ? q.attachments.length : 0,
    }));
  }

  _getHistoryItems() {
    const wsRoot = getWorkspaceRoot();
    const sessions = this.sessionStore.listSessions({ workspaceRoot: wsRoot });
    return sessions.map((s) => ({
      localId: s.localId,
      remoteSessionId: s.remoteSessionId || null,
      agentId: s.agentId || 'antigravity',
      title: s.title || '',
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      turnCount: Array.isArray(s.turns) ? s.turns.length : 0,
    }));
  }

  _persistCurrentSession(remoteSessionId) {
    if (!this.currentLocalSessionId) return;
    const now = Date.now();
    const existing = this.sessionStore.getSession(this.currentLocalSessionId);
    this.sessionStore.upsertSession({
      localId: this.currentLocalSessionId,
      remoteSessionId:
        remoteSessionId !== undefined
          ? remoteSessionId
          : (existing && existing.remoteSessionId) || (this.client ? this.client.sessionId : null),
      agentId: this.activeAgentId,
      workspaceRoot: getWorkspaceRoot(),
      title: this.sessionTitle || (existing && existing.title) || '',
      createdAt: (existing && existing.createdAt) || now,
      updatedAt: now,
      turns: this.currentSessionTurns,
    });
  }

  _finalizeActiveTurnAsInterrupted() {
    if (this.activeTurnRecord && this.activeTurnRecord.status === 'streaming') {
      this.activeTurnRecord.status = 'interrupted';
      this.activeTurnRecord.updatedAt = Date.now();
      this._persistCurrentSession(this.client ? this.client.sessionId : null);
    }
    this.activeTurnId = null;
    this.activeTurnRecord = null;
  }

  _pushBootstrapState({ autoRestore = false } = {}) {
    const agentsMap = getConfiguredAgents();
    const agents = Object.values(agentsMap).map((a) => ({
      id: a.id,
      label: a.label,
      command: a.command,
      installed: Boolean(resolveExecutableOnPath(a.command, a.env && a.env.PATH, process.env.HOME)),
      installCommand: a.installCommand || '',
      loginCommand: a.loginCommand || '',
      description: a.description || '',
    }));
    if (!agentsMap[this.activeAgentId] && agents.length > 0) {
      this.activeAgentId = agents[0].id;
    }

    const ctx = this._collectActiveEditorContext();
    this.implicitContext = this._toPublicImplicitContext(ctx);

    const wsRoot = getWorkspaceRoot();
    const historyItems = this._getHistoryItems();
    let restoredSession = null;
    if (this.currentLocalSessionId) {
      restoredSession = this.sessionStore.getSession(this.currentLocalSessionId);
    } else if (autoRestore && this.currentSessionTurns.length === 0) {
      const last = this.sessionStore.getLastActiveSession(wsRoot);
      if (last) {
        this.currentLocalSessionId = last.localId;
        this.currentSessionTurns = Array.isArray(last.turns) ? [...last.turns] : [];
        this.sessionTitle = last.title || '';
        this.pendingHandoffContext = this.sessionStore.buildHandoffContext(last);
        if (last.agentId && agentsMap[last.agentId]) {
          this.activeAgentId = last.agentId;
        }
        restoredSession = last;
      }
    }

    this._post({
      type: 'bootstrap',
      agents,
      activeAgentId: this.activeAgentId,
      permissionMode: this.permissionMode,
      connected: Boolean(this.client && this.client.connected),
      sessionId: this.client ? this.client.sessionId : null,
      agentInfo: this.client ? this.client.agentInfo : null,
      sessionTitle: this.sessionTitle,
      modes: this.modes,
      configOptions: this.configOptions,
      commands: this.availableCommands,
      attachments: this.pendingAttachments.map(({ id, label }) => ({ id, label })),
      implicitContext: this.implicitContext,
      implicitContextEnabled: this.implicitContextEnabled,
      restoredSession,
      historyCount: historyItems.length,
      queue: this._serializeQueue(),
    });
  }

  _buildLoginDetail(spec, rawDetail) {
    const base = rawDetail || '';
    if (spec && spec.id === 'antigravity') {
      const hint = 'ターミナルで "agy acp --login" を実行して Google 認証（または環境変数 GEMINI_API_KEY）を完了後、「再検出して接続」を押してください。';
      return base ? `${base}\n${hint}` : hint;
    }
    return base || 'ターミナルで認証を完了した後、「再検出して接続」を押してください。';
  }

  async _recordPreTurnSnapshot(absPath) {
    if (!this.activeTurnId) return;
    const root = getWorkspaceRoot();
    let canonicalRoot;
    let safePath;
    try {
      canonicalRoot = fs.realpathSync(root);
      safePath = resolveSafeWorkspacePath(root, absPath);
    } catch (_) {
      return;
    }
    let map = this.turnSnapshots.get(this.activeTurnId);
    if (!map) {
      map = new Map();
      this.turnSnapshots.set(this.activeTurnId, map);
      while (this.turnSnapshots.size > MAX_SNAPSHOT_TURNS) {
        const oldestKey = this.turnSnapshots.keys().next().value;
        if (oldestKey === this.activeTurnId) break;
        this.turnSnapshots.delete(oldestKey);
      }
    }
    if (map.has(safePath)) {
      return;
    }
    const openDoc = ((vscode.workspace && vscode.workspace.textDocuments) || []).find(
      (d) => d && d.uri && d.uri.fsPath === safePath
    );
    let existed = false;
    let beforeContent = '';
    if (openDoc && typeof openDoc.getText === 'function') {
      existed = true;
      beforeContent = String(openDoc.getText());
    } else {
      try {
        const stat = fs.lstatSync(safePath);
        if (!stat.isSymbolicLink() && stat.isFile()) {
          existed = true;
          beforeContent = fs.readFileSync(safePath, 'utf8');
        }
      } catch (_) {
        existed = false;
        beforeContent = '';
      }
    }
    const relPath = path.relative(canonicalRoot, safePath).replace(/\\/g, '/');
    map.set(safePath, {
      absPath: safePath,
      relPath,
      existed,
      beforeContent,
      created: !existed,
      undone: false,
    });
  }

  _getTurnChangedFilesSummary(turnId) {
    const map = this.turnSnapshots.get(String(turnId || ''));
    if (!map || map.size === 0) return [];
    return Array.from(map.values()).map((entry) => ({
      path: entry.relPath,
      absPath: entry.absPath,
      relPath: entry.relPath,
      created: entry.created,
      existed: entry.existed,
      undone: entry.undone,
    }));
  }

  async _openTurnDiff(turnId, requestedPath) {
    const root = getWorkspaceRoot();
    const rawReq = String(requestedPath || '');
    let safePath;
    try {
      safePath = resolveSafeWorkspacePath(root, rawReq);
      const rawCandidate = path.isAbsolute(rawReq) ? path.resolve(rawReq) : path.resolve(root, rawReq);
      if (isSymbolicLinkPath(rawCandidate) || isSymbolicLinkPath(safePath)) {
        throw new Error('シンボリックリンクの差分は安全のため開けません: ' + rawReq);
      }
    } catch (err) {
      this._post({ type: 'error', message: '差分を開けませんでした: ' + (err && err.message ? err.message : err) });
      return;
    }
    const map = this.turnSnapshots.get(String(turnId || ''));
    let entry = map ? map.get(safePath) : null;
    if (!entry && map) {
      for (const candidate of map.values()) {
        if (candidate.relPath === requestedPath || candidate.absPath === safePath) {
          entry = candidate;
          break;
        }
      }
    }
    if (
      entry &&
      this.snapshotProvider &&
      typeof this.snapshotProvider.setSnapshot === 'function' &&
      vscode.Uri &&
      typeof vscode.Uri.parse === 'function' &&
      typeof vscode.Uri.file === 'function' &&
      vscode.commands &&
      typeof vscode.commands.executeCommand === 'function'
    ) {
      const uriStr = `kucode-acp-snapshot://${encodeURIComponent(String(turnId))}/${encodeURIComponent(entry.relPath)}`;
      const snapshotUri = vscode.Uri.parse(uriStr);
      this.snapshotProvider.setSnapshot(snapshotUri, entry.beforeContent);
      const rightUri = vscode.Uri.file(safePath);
      const title = `${entry.relPath} (Before ↔ After)`;
      await vscode.commands.executeCommand('vscode.diff', snapshotUri, rightUri, title);
      return;
    }
    await this._openWorkspaceFileLocation(safePath, 1);
  }

  _readCurrentFileContent(safePath) {
    const openDoc = ((vscode.workspace && vscode.workspace.textDocuments) || []).find(
      (d) => d && d.uri && d.uri.fsPath === safePath
    );
    if (openDoc && typeof openDoc.getText === 'function') {
      return String(openDoc.getText());
    }
    let stat = null;
    try {
      stat = fs.lstatSync(safePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error('シンボリックリンクへの操作は安全のため拒否しました: ' + safePath);
    }
    if (!stat.isFile()) return null;
    return fs.readFileSync(safePath, 'utf8');
  }

  _capturePostTurnSnapshots(turnId) {
    const map = this.turnSnapshots.get(String(turnId || ''));
    if (!map || map.size === 0) return;
    for (const entry of map.values()) {
      try {
        entry.afterContent = this._readCurrentFileContent(entry.absPath);
      } catch (_) {
        entry.afterContent = undefined;
      }
    }
  }

  async _undoTurnChanges(turnId) {
    const tid = String(turnId || '');
    const map = this.turnSnapshots.get(tid);
    if (!map || map.size === 0) return;
    if (this.isPrompting) {
      this._post({ type: 'error', message: 'エージェント応答中は元に戻せません' });
      return;
    }
    const root = getWorkspaceRoot();
    const validated = [];
    for (const entry of map.values()) {
      const safePath = resolveSafeWorkspacePath(root, entry.absPath);
      let stat = null;
      try {
        stat = fs.lstatSync(safePath);
      } catch (_) {
        stat = null;
      }
      if (stat && stat.isSymbolicLink()) {
        throw new Error('シンボリックリンクへの Undo は安全のため拒否しました: ' + entry.relPath);
      }
      if (entry.afterContent !== undefined) {
        const currentContent = this._readCurrentFileContent(safePath);
        if (currentContent !== entry.afterContent) {
          this._post({
            type: 'error',
            message: 'ターン終了後にファイルが編集されているため元に戻せませんでした: ' + entry.relPath,
          });
          return;
        }
      }
      validated.push({ entry, safePath, stat });
    }
    for (const { entry, safePath, stat } of validated) {
      if (entry.existed === true) {
        const openDoc = ((vscode.workspace && vscode.workspace.textDocuments) || []).find(
          (d) => d && d.uri && d.uri.fsPath === safePath
        );
        if (
          openDoc &&
          vscode.Range &&
          vscode.WorkspaceEdit &&
          vscode.workspace &&
          typeof vscode.workspace.applyEdit === 'function'
        ) {
          const fullRange = new vscode.Range(
            openDoc.positionAt(0),
            openDoc.positionAt(openDoc.getText().length)
          );
          const edit = new vscode.WorkspaceEdit();
          edit.replace(openDoc.uri, fullRange, entry.beforeContent);
          const applied = await vscode.workspace.applyEdit(edit);
          if (applied && typeof openDoc.save === 'function') {
            await openDoc.save();
          }
          if (!applied) {
            fs.mkdirSync(path.dirname(safePath), { recursive: true });
            fs.writeFileSync(safePath, entry.beforeContent, 'utf8');
          }
        } else {
          fs.mkdirSync(path.dirname(safePath), { recursive: true });
          fs.writeFileSync(safePath, entry.beforeContent, 'utf8');
        }
      } else if (stat) {
        fs.unlinkSync(safePath);
      }
      entry.undone = true;
    }
    const files = this._getTurnChangedFilesSummary(tid);
    const matchingTurn = this.currentSessionTurns.find((t) => t && t.id === tid);
    if (matchingTurn) {
      matchingTurn.changedFiles = files;
      this._persistCurrentSession(this.client ? this.client.sessionId : null);
    }
    this._post({ type: 'turnChanges', turnId: tid, files, undone: true });
  }

  async _handlePickContext(kindRaw) {
    let kind = kindRaw ? String(kindRaw).trim() : '';
    const hasQuickPick = Boolean(vscode.window && typeof vscode.window.showQuickPick === 'function');
    if (!kind) {
      if (!hasQuickPick) return;
      const picked = await vscode.window.showQuickPick(
        [
          { label: '$(file) ファイルを追加 (#file)', description: 'ワークスペース内のファイルを選択', kind: 'file' },
          { label: '$(selection) アクティブな選択範囲 (#selection)', description: '現在選択中のコードを追加', kind: 'selection' },
          { label: '$(error) 診断・問題 (#problems)', description: 'ワークスペースのエラー/警告を追加', kind: 'problems' },
          { label: '$(files) 開いているタブ (#tabs)', description: '開いているエディタタブから選択', kind: 'tabs' },
        ],
        { title: 'コンテキストを追加', placeHolder: '添付するコンテキスト種別を選択してください' }
      );
      if (!picked || !picked.kind) return;
      kind = picked.kind;
    }

    const root = getWorkspaceRoot();
    if (kind === 'selection') {
      await this.attachActiveSelection();
      return;
    }

    if (kind === 'file') {
      if (!vscode.workspace || typeof vscode.workspace.findFiles !== 'function' || !hasQuickPick) return;
      let canonicalRoot;
      try {
        canonicalRoot = fs.realpathSync(root);
      } catch (_) {
        return;
      }
      const uris = (await vscode.workspace.findFiles('**/*', '**/{node_modules,.git}/**', 100)) || [];
      const items = [];
      for (const u of uris) {
        if (!u || !u.fsPath) continue;
        try {
          const safePath = resolveSafeWorkspacePath(root, u.fsPath);
          const relPath = path.relative(canonicalRoot, safePath).replace(/\\/g, '/');
          items.push({ label: relPath, fsPath: safePath, relPath });
        } catch (_) {}
      }
      if (items.length === 0) return;
      const picked = await vscode.window.showQuickPick(items, {
        title: 'ワークスペースファイルを選択',
        placeHolder: '添付するファイルを選択してください',
      });
      if (!picked || !picked.fsPath) return;
      await this._attachWorkspaceFile(picked.fsPath, picked.relPath);
      return;
    }

    if (kind === 'tabs') {
      const rels = this._collectOpenTabRelPaths();
      if (rels.length === 0) return;
      let targetRel = rels[0];
      if (hasQuickPick) {
        const picked = await vscode.window.showQuickPick(
          rels.map((r) => ({ label: r, relPath: r })),
          { title: '開いているタブから選択', placeHolder: '添付するタブを選択してください' }
        );
        if (!picked || !picked.relPath) return;
        targetRel = picked.relPath;
      }
      try {
        const safePath = resolveSafeWorkspacePath(root, targetRel);
        await this._attachWorkspaceFile(safePath, targetRel);
      } catch (_) {}
      return;
    }

    if (kind === 'problems') {
      if (!vscode.languages || typeof vscode.languages.getDiagnostics !== 'function') return;
      let canonicalRoot;
      try {
        canonicalRoot = fs.realpathSync(root);
      } catch (_) {
        return;
      }
      const allDiags = vscode.languages.getDiagnostics() || [];
      const entries = [];
      for (const pair of allDiags) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const [uri, diags] = pair;
        if (!uri || !uri.fsPath || !Array.isArray(diags) || diags.length === 0) continue;
        try {
          const safePath = resolveSafeWorkspacePath(root, uri.fsPath);
          const relPath = path.relative(canonicalRoot, safePath).replace(/\\/g, '/');
          entries.push({
            label: relPath,
            description: `${diags.length} 件`,
            uri,
            diags,
            relPath,
          });
        } catch (_) {}
      }
      if (entries.length === 0) {
        if (vscode.window && typeof vscode.window.showInformationMessage === 'function') {
          vscode.window.showInformationMessage('ワークスペースに診断・問題はありません');
        }
        return;
      }
      let chosen = entries[0];
      if (hasQuickPick) {
        const picked = await vscode.window.showQuickPick(entries, {
          title: '診断・問題を選択',
          placeHolder: '添付するファイルの問題を選択してください',
        });
        if (!picked) return;
        chosen = picked;
      }
      const firstRange = chosen.diags[0] && chosen.diags[0].range ? chosen.diags[0].range : null;
      await this.attachDiagnosticsPrompt(chosen.uri, firstRange, chosen.diags);
    }
  }

  async _attachWorkspaceFile(safePath, relPath) {
    const validated = resolveSafeWorkspacePath(getWorkspaceRoot(), safePath);
    let content = null;
    const openDoc = ((vscode.workspace && vscode.workspace.textDocuments) || []).find(
      (d) => d && d.uri && d.uri.fsPath === validated
    );
    if (openDoc && typeof openDoc.getText === 'function') {
      content = String(openDoc.getText());
    } else {
      const stat = fs.lstatSync(validated);
      if (stat.isSymbolicLink() || !stat.isFile()) return;
      content = fs.readFileSync(validated, 'utf8');
    }
    const clipped = content.length > 32 * 1024 ? content.slice(0, 32 * 1024) + '\n...[truncated]' : content;
    this.pendingAttachments.push({
      id: 'att-' + Date.now() + '-' + (++this.nextQueueSeq),
      label: relPath || path.basename(validated),
      path: validated,
      startLine: 1,
      endLine: clipped.split(/\r?\n/).length,
      text: clipped,
    });
    this._post({
      type: 'attachments',
      items: this.pendingAttachments.map(({ id, label }) => ({ id, label })),
    });
  }

  async _reopenSession(localId, options = {}) {
    const id = String(localId || '');
    const opts = options && typeof options === 'object' ? options : {};
    let record = this.sessionStore.getSession(id);
    if (!record) {
      const remoteCached = this.remoteSessionsCache.get(id);
      if (remoteCached || opts.remoteSessionId) {
        const remoteId = String((remoteCached && remoteCached.remoteSessionId) || opts.remoteSessionId || id);
        record = {
          localId: id || remoteId,
          remoteSessionId: remoteId,
          agentId: String((remoteCached && remoteCached.agentId) || opts.agentId || this.activeAgentId),
          workspaceRoot: getWorkspaceRoot(),
          title: (remoteCached && remoteCached.title) || '',
          createdAt: (remoteCached && remoteCached.createdAt) || Date.now(),
          updatedAt: (remoteCached && remoteCached.updatedAt) || Date.now(),
          turns: [],
        };
      }
    }
    if (!record) {
      this._post({ type: 'error', message: 'セッションが見つかりません: ' + localId });
      return;
    }
    const myGen = ++this.sessionGen;
    this.promptQueue = [];
    this._post({ type: 'queue', items: [] });
    this._clearToolCallMetaCache();
    this.modes = null;
    this.activeAgentId = record.agentId || this.activeAgentId;
    await this._disconnectClient();
    if (myGen !== this.sessionGen) return;

    this.currentLocalSessionId = record.localId;
    this.sessionTitle = record.title || '';
    this.currentSessionTurns = Array.isArray(record.turns) ? [...record.turns] : [];

    let loadedNative = false;
    const agents = getConfiguredAgents();
    const spec = agents[this.activeAgentId];
    const isInstalled = Boolean(
      spec && resolveExecutableOnPath(spec.command, spec.env && spec.env.PATH, process.env.HOME)
    );
    const isTrusted = !vscode.workspace || vscode.workspace.isTrusted !== false;

    if (isTrusted && record.remoteSessionId && isInstalled) {
      const client = await this._ensureConnected(true, {
        resumeSessionId: record.remoteSessionId,
        expectedGen: myGen,
      });
      if (myGen !== this.sessionGen) return;
      if (client && client.loadedSession === true) {
        loadedNative = true;
      }
    }

    if (myGen !== this.sessionGen) return;
    if (!this.sessionTitle && record.title) {
      this.sessionTitle = record.title;
    }
    if (loadedNative) {
      this.pendingHandoffContext = '';
      this._post({ type: 'sessionRestored', session: record, mode: 'native' });
    } else {
      this.pendingHandoffContext = this.sessionStore.buildHandoffContext(record);
      this._post({ type: 'sessionRestored', session: record, mode: 'local_handoff' });
    }
  }

  async _handleWebviewMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (
      vscode.workspace &&
      vscode.workspace.isTrusted === false &&
      [
        'connect',
        'newSession',
        'sendPrompt',
        'runInstall',
        'runLogin',
        'setConfigOption',
        'setMode',
        'switchToAllowAllSession',
        'switchToAutoSession',
      ].includes(msg.type)
    ) {
      this._post({ type: 'error', message: 'Trust this workspace before starting an ACP agent.' });
      return;
    }
    switch (msg.type) {
      case 'ready':
        this._pushBootstrapState({ autoRestore: true });
        return;

      case 'refreshAgents':
        this._pushBootstrapState({ autoRestore: false });
        return;

      case 'selectAgent':
      case 'setAgent': {
        const nextId = String(msg.agentId || msg.id || '').trim();
        let shouldReconnect = false;
        let myGen = this.sessionGen;
        if (nextId && nextId !== this.activeAgentId) {
          const wasConnected = Boolean(this.client && this.client.connected);
          myGen = ++this.sessionGen;
          this.activeAgentId = nextId;
          this.promptQueue = [];
          this._post({ type: 'queue', items: [] });
          this.currentLocalSessionId = null;
          this.pendingHandoffContext = '';
          this.currentSessionTurns = [];
          this._clearToolCallMetaCache();
          this.modes = null;
          await this._disconnectClient();
          if (myGen !== this.sessionGen) return;
          shouldReconnect = wasConnected && (!vscode.workspace || vscode.workspace.isTrusted !== false);
        }
        this._pushBootstrapState({ autoRestore: false });
        if (shouldReconnect) {
          await this._ensureConnected(true, { expectedGen: myGen });
        }
        return;
      }

      case 'setPermissionMode': {
        this.permissionMode = normalizePermissionMode(msg.mode);
        if (msg.persist !== false) {
          try {
            const cfg = vscode.workspace && typeof vscode.workspace.getConfiguration === 'function'
              ? vscode.workspace.getConfiguration('kucode')
              : null;
            if (
              cfg &&
              typeof cfg.update === 'function' &&
              vscode.ConfigurationTarget &&
              vscode.ConfigurationTarget.Global !== undefined
            ) {
              await cfg.update('acp.permissionMode', this.permissionMode, vscode.ConfigurationTarget.Global);
            }
          } catch (_) {}
        }
        this._post({ type: 'permissionMode', mode: this.permissionMode });
        return;
      }

      case 'switchToAutoSession': {
        this.permissionMode = 'auto';
        this._post({ type: 'permissionMode', mode: 'auto' });
        if (msg.permId && msg.optionId) {
          this._resolvePermission(String(msg.permId), String(msg.optionId));
        }
        return;
      }

      case 'switchToAllowAllSession': {
        this.permissionMode = 'allowAll';
        this._post({ type: 'permissionMode', mode: 'allowAll' });
        this.reportHostEvent(
          'INFO',
          'ext.acp',
          'Switched ACP permission mode to allowAll (session-only)'
        );
        if (msg.permId && msg.optionId) {
          this._resolvePermission(String(msg.permId), String(msg.optionId));
        }
        return;
      }

      case 'toggleImplicitContext': {
        this.implicitContextEnabled =
          typeof msg.enabled === 'boolean' ? msg.enabled : !this.implicitContextEnabled;
        this.pushImplicitContext();
        return;
      }

      case 'pickContext': {
        await this._handlePickContext(msg.kind);
        return;
      }

      case 'insertCode': {
        const editor = vscode.window && vscode.window.activeTextEditor;
        if (editor && typeof editor.edit === 'function') {
          const insertText = String(msg.text || '');
          const pos = editor.selection && editor.selection.active ? editor.selection.active : null;
          await editor.edit((eb) => {
            if (pos && typeof eb.insert === 'function') {
              eb.insert(pos, insertText);
            } else if (editor.selection && typeof eb.replace === 'function') {
              eb.replace(editor.selection, insertText);
            }
          });
        }
        return;
      }

      case 'openTurnDiff': {
        await this._openTurnDiff(msg.turnId, msg.path);
        return;
      }

      case 'undoTurnChanges': {
        await this._undoTurnChanges(msg.turnId);
        return;
      }

      case 'setConfigOption': {
        if (!this.client || !this.client.connected) return;
        const configId = String(msg.configId || '').trim();
        if (!configId) return;
        const updated = await this.client.setConfigOption(configId, msg.value, msg.optionType);
        this.configOptions = Array.isArray(updated) ? updated : [];
        this._post({ type: 'configOptions', items: this.configOptions });
        return;
      }

      case 'setMode': {
        if (!this.client || !this.client.connected) return;
        const modeId = String(msg.modeId || '').trim();
        if (!modeId) return;
        const updated = await this.client.setMode(modeId);
        this.modes = updated || null;
        this._post({ type: 'modes', modes: this.modes });
        return;
      }

      case 'connect':
        await this._ensureConnected(true);
        return;

      case 'newSession': {
        const myGen = ++this.sessionGen;
        this.promptQueue = [];
        this._post({ type: 'queue', items: [] });
        this.currentLocalSessionId = null;
        this.pendingHandoffContext = '';
        this.currentSessionTurns = [];
        this._clearToolCallMetaCache();
        this.modes = null;
        await this._disconnectClient();
        if (myGen !== this.sessionGen) return;
        this._post({ type: 'cleared' });
        await this._ensureConnected(true, { expectedGen: myGen });
        return;
      }

      case 'sendPrompt':
        await this._sendPrompt(String(msg.text || ''));
        return;

      case 'removeQueuedPrompt': {
        const targetId = String(msg.id || '');
        this.promptQueue = this.promptQueue.filter((q) => q.id !== targetId);
        this._post({ type: 'queue', items: this._serializeQueue() });
        return;
      }

      case 'clearQueue': {
        this.promptQueue = [];
        this._post({ type: 'queue', items: [] });
        return;
      }

      case 'cancel':
        this._turnCancelled = true;
        this.promptQueue = [];
        this._post({ type: 'queue', items: [] });
        if (this.client) {
          this.client.cancel();
        }
        this._cancelAllPendingPermissions();
        return;

      case 'listHistory':
      case 'openHistory': {
        const items = this._getHistoryItems();
        if (
          this.client &&
          this.client.connected &&
          typeof this.client.supportsListSessions === 'function' &&
          this.client.supportsListSessions()
        ) {
          try {
            const remoteResp = await this.client.listSessions();
            const remoteList = Array.isArray(remoteResp && remoteResp.sessions)
              ? remoteResp.sessions
              : Array.isArray(remoteResp)
                ? remoteResp
                : [];
            const seenRemote = new Set(items.map((i) => i.remoteSessionId).filter(Boolean));
            for (const r of remoteList) {
              if (!r || !r.sessionId || seenRemote.has(String(r.sessionId))) continue;
              const remoteEntry = {
                localId: String(r.sessionId),
                remoteSessionId: String(r.sessionId),
                agentId: this.activeAgentId,
                title: redactSensitiveText(r.title || r.sessionId),
                createdAt: Number(r.createdAt) || Date.now(),
                updatedAt: Number(r.updatedAt) || Date.now(),
                turnCount: 0,
                remoteOnly: true,
              };
              this.remoteSessionsCache.set(remoteEntry.localId, remoteEntry);
              items.push(remoteEntry);
            }
          } catch (_) {}
        }
        this._post({ type: 'historyList', items });
        if (
          msg.type === 'openHistory' &&
          msg.useQuickPick !== false &&
          vscode.window &&
          typeof vscode.window.showQuickPick === 'function'
        ) {
          if (items.length === 0) {
            if (typeof vscode.window.showInformationMessage === 'function') {
              vscode.window.showInformationMessage('保存されたチャット履歴はまだありません');
            }
            return;
          }
          const picked = await vscode.window.showQuickPick(
            items.map((s) => ({
              label: s.title || '(無題のセッション)',
              description: `${s.agentId} · ${s.turnCount} turns`,
              detail: new Date(s.updatedAt || Date.now()).toLocaleString(),
              localId: s.localId,
              remoteSessionId: s.remoteSessionId,
              agentId: s.agentId,
            })),
            { title: 'ACP セッション履歴', placeHolder: '再開するセッションを選択してください' }
          );
          if (picked && picked.localId) {
            await this._reopenSession(picked.localId, {
              remoteSessionId: picked.remoteSessionId,
              agentId: picked.agentId,
            });
          }
        }
        return;
      }

      case 'reopenSession': {
        await this._reopenSession(msg.localId, {
          remoteSessionId: msg.remoteSessionId,
          agentId: msg.agentId,
        });
        return;
      }

      case 'deleteSession': {
        const delId = String(msg.localId || '');
        this.sessionStore.deleteSession(delId);
        this.remoteSessionsCache.delete(delId);
        if (this.currentLocalSessionId === delId) {
          this.currentLocalSessionId = null;
          this.currentSessionTurns = [];
          this.pendingHandoffContext = '';
          this.sessionTitle = '';
        }
        this._post({ type: 'historyList', items: this._getHistoryItems() });
        return;
      }

      case 'permissionDecision':
        this._resolvePermission(String(msg.permId || ''), msg.optionId ? String(msg.optionId) : null);
        return;

      case 'attachSelection':
        await this.attachActiveSelection();
        return;

      case 'removeAttachment':
        this.pendingAttachments = this.pendingAttachments.filter((a) => a.id !== msg.id);
        this._post({
          type: 'attachments',
          items: this.pendingAttachments.map(({ id, label }) => ({ id, label })),
        });
        return;

      case 'runInstall': {
        const agent = getConfiguredAgents()[this.activeAgentId];
        const cmd = (agent && agent.installCommand) || DEFAULT_AGENT_PRESETS.antigravity.installCommand;
        await this.openInTerminal(cmd, 'KuCode: ' + (agent ? agent.label : 'Agent Setup'));
        return;
      }

      case 'runLogin': {
        const agent = getConfiguredAgents()[this.activeAgentId];
        const cmd = (agent && agent.loginCommand) || DEFAULT_AGENT_PRESETS.antigravity.loginCommand;
        await this.openInTerminal(cmd, 'KuCode: ' + (agent ? agent.label : 'Agent Login'));
        return;
      }

      case 'openLocation':
        await this._openWorkspaceFileLocation(String(msg.path || ''), Number(msg.line) || 1);
        return;

      case 'copyText':
        if (typeof this.writeHostClipboard === 'function') {
          await this.writeHostClipboard(String(msg.text || ''));
        } else if (vscode.env && vscode.env.clipboard && typeof vscode.env.clipboard.writeText === 'function') {
          await vscode.env.clipboard.writeText(String(msg.text || ''));
        }
        return;
    }
  }

  async _disconnectClient(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const disconnectGen = this.sessionGen;
    this._finalizeActiveTurnAsInterrupted();
    this._cancelAllPendingPermissions();
    this._clearToolCallMetaCache();
    if (!opts.preservePrompting) {
      this.isPrompting = false;
    }
    this.availableCommands = [];
    this.configOptions = [];
    this.modes = null;
    this.sessionTitle = '';
    if (this.client) {
      const old = this.client;
      this.client = null;
      await old.dispose();
    }
    if (disconnectGen === this.sessionGen) {
      this._post({ type: 'modes', modes: null });
      this._post({ type: 'configOptions', items: [] });
      this._post({ type: 'status', state: 'disconnected', message: '未接続' });
    }
  }

  async _ensureConnected(forceReconnect = false, connectOpts = {}) {
    if (vscode.workspace && vscode.workspace.isTrusted === false) {
      throw new Error('Trust this workspace before starting an ACP agent.');
    }
    if (this.client && this.client.connected && !forceReconnect) {
      return this.client;
    }
    const opts = connectOpts && typeof connectOpts === 'object' ? connectOpts : {};
    const myGen = opts.expectedGen !== undefined ? opts.expectedGen : ++this.sessionGen;

    await this._disconnectClient({ preservePrompting: Boolean(opts.preservePrompting) });
    if (myGen !== this.sessionGen) return null;

    const agents = getConfiguredAgents();
    const spec = agents[this.activeAgentId];
    if (!spec) {
      throw new Error('エージェント設定が見つかりません: ' + this.activeAgentId);
    }

    const resolved = resolveExecutableOnPath(spec.command, spec.env && spec.env.PATH, process.env.HOME);
    if (!resolved) {
      this._post({
        type: 'needsSetup',
        agentId: spec.id,
        label: spec.label,
        command: spec.command,
        installCommand: spec.installCommand || '',
        loginCommand: spec.loginCommand || '',
      });
      return null;
    }

    this._post({ type: 'status', state: 'connecting', message: `${spec.label} へ接続中...` });
    this.reportHostEvent('INFO', 'ext.acp', `Connecting ACP agent=${spec.id} (${spec.command})`);

    const workspaceRoot = getWorkspaceRoot();
    const cfg = vscode.workspace && typeof vscode.workspace.getConfiguration === 'function'
      ? vscode.workspace.getConfiguration('kucode')
      : null;
    const promptIdleTimeoutMs =
      this.promptIdleTimeoutMsOverride !== null
        ? this.promptIdleTimeoutMsOverride
        : getConfiguredPromptIdleTimeoutMs(cfg);
    const promptMaxTimeoutMs =
      this.promptMaxTimeoutMsOverride !== null
        ? this.promptMaxTimeoutMsOverride
        : DEFAULT_PROMPT_MAX_TIMEOUT_MS;
    const client = new AcpSessionClient({
      command: spec.command,
      args: spec.args,
      env: spec.env,
      workspaceRoot,
      clientVersion: this.extensionVersion,
      promptIdleTimeoutMs,
      promptMaxTimeoutMs,
      onPermissionRequest: (params) => this._handlePermissionFromAgent(params),
      onBeforeWriteTextFile: async (absPath) => this._recordPreTurnSnapshot(absPath),
      readOpenEditorText: async (absPath) => {
        const openDoc = ((vscode.workspace && vscode.workspace.textDocuments) || []).find(
          (d) => d && d.uri && d.uri.fsPath === absPath
        );
        return openDoc ? openDoc.getText() : null;
      },
      writeOpenEditorText: async (absPath, content) => {
        const openDoc = ((vscode.workspace && vscode.workspace.textDocuments) || []).find(
          (d) => d && d.uri && d.uri.fsPath === absPath
        );
        if (!openDoc) return false;
        const fullRange = new vscode.Range(
          openDoc.positionAt(0),
          openDoc.positionAt(openDoc.getText().length)
        );
        const edit = new vscode.WorkspaceEdit();
        edit.replace(openDoc.uri, fullRange, content);
        const applied = await vscode.workspace.applyEdit(edit);
        if (applied && typeof openDoc.save === 'function') {
          await openDoc.save();
        }
        return applied;
      },
    });

    client.on('sessionUpdate', (params) => {
      if (this.client !== client) return;
      const update = params && params.update ? params.update : null;
      if (!update) return;

      const updateSessionId = params && params.sessionId ? String(params.sessionId) : '';
      const activeSessionId = client && client.sessionId ? String(client.sessionId) : '';
      const sessionMatches = !updateSessionId || !activeSessionId || updateSessionId === activeSessionId;

      if (update.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
        this.availableCommands = update.availableCommands.map((c) => ({
          name: String(c.name || ''),
          description: String(c.description || ''),
        }));
      } else if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
        this.configOptions = update.configOptions;
      } else if (update.sessionUpdate === 'current_mode_update') {
        if (sessionMatches) {
          const nextModeId = update.currentModeId !== undefined ? update.currentModeId : update.modeId;
          if (nextModeId !== undefined && nextModeId !== null) {
            if (!this.modes || typeof this.modes !== 'object') {
              this.modes = { currentModeId: String(nextModeId), availableModes: [] };
            } else {
              this.modes = { ...this.modes, currentModeId: String(nextModeId) };
            }
            this._post({ type: 'modes', modes: this.modes });
          }
        }
      } else if (update.sessionUpdate === 'session_info_update' && update.title) {
        this.sessionTitle = String(update.title);
        this._persistCurrentSession(client.sessionId);
      } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        if (sessionMatches && update.toolCallId) {
          const cacheId = String(update.toolCallId);
          const prevMeta = this._getCachedToolCallMeta(cacheId);
          const mergedMeta = mergeToolCallMetadata(prevMeta, update);
          this._setCachedToolCallMeta(cacheId, mergedMeta);
        }
        if (this.activeTurnRecord) {
          const tid = String(update.toolCallId || ('tool-' + this.activeTurnRecord.tools.length));
          let existing = this.activeTurnRecord.tools.find((t) => t.id === tid);
          if (!existing) {
            existing = { id: tid, title: '', status: '', summary: '' };
            this.activeTurnRecord.tools.push(existing);
          }
          if (update.title || update.name) existing.title = String(update.title || update.name);
          if (update.status) existing.status = String(update.status);
        }
      } else if (this.activeTurnRecord) {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content) {
          const textChunk = update.content.text || (update.content.resource && update.content.resource.text) || '';
          if (textChunk) {
            this.activeTurnRecord.assistantText += textChunk;
          }
        } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content && update.content.text) {
          this.activeTurnRecord.thoughtText += update.content.text;
        }
      }
      this._post({ type: 'sessionUpdate', update });
    });

    client.on('stderr', (line) => {
      if (this.client !== client) return;
      this._post({ type: 'stderr', text: line });
      if (isAuthRequiredError(line)) {
        this._post({
          type: 'needsLogin',
          agentId: spec.id,
          label: spec.label,
          loginCommand: spec.loginCommand || '',
          detail: this._buildLoginDetail(spec, line),
        });
      }
    });

    client.on('exit', ({ code, signal }) => {
      if (this.client === client) {
        this._finalizeActiveTurnAsInterrupted();
        this.client = null;
        this.isPrompting = false;
        this.configOptions = [];
        this.modes = null;
        this.sessionTitle = '';
        this._cancelAllPendingPermissions();
        this._clearToolCallMetaCache();
        this._post({ type: 'modes', modes: null });
        this._post({ type: 'configOptions', items: [] });
        this._post({
          type: 'status',
          state: 'disconnected',
          message: `切断されました (code=${code}, signal=${signal || 'none'})`,
        });
      }
    });

    client.on('error', (err) => {
      this.reportHostEvent('WARN', 'ext.acp', `ACP error (${spec.id}): ${err && err.message ? err.message : err}`);
    });

    this.client = client;
    try {
      const connectArg = opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {};
      const info = await client.connect(connectArg);
      if (myGen !== this.sessionGen || this.client !== client) {
        await client.dispose().catch(() => {});
        return null;
      }
      client.loadedSession = Boolean(info && info.loadedSession);
      this.modes = info && info.modes ? info.modes : null;
      this.configOptions = Array.isArray(info.configOptions) ? info.configOptions : [];
      const title = (info.agentInfo && (info.agentInfo.title || info.agentInfo.name)) || spec.label;
      const version = info.agentInfo && info.agentInfo.version ? ' v' + info.agentInfo.version : '';
      this._post({
        type: 'status',
        state: 'connected',
        message: `${title}${version}`,
        sessionId: info.sessionId,
      });
      this._post({
        type: 'modes',
        modes: this.modes,
      });
      this._post({
        type: 'configOptions',
        items: this.configOptions,
      });
      return client;
    } catch (err) {
      if (myGen !== this.sessionGen || this.client !== client) {
        await client.dispose().catch(() => {});
        return null;
      }
      await this._disconnectClient();
      const message = err && err.message ? err.message : String(err);
      this._post({ type: 'error', message: `接続失敗: ${message}` });
      if (isAuthRequiredError(err)) {
        this._post({
          type: 'needsLogin',
          agentId: spec.id,
          label: spec.label,
          loginCommand: spec.loginCommand || '',
          authMethods: Array.isArray(err && err.authMethods) ? err.authMethods : [],
          detail: this._buildLoginDetail(spec, message),
        });
      }
      return null;
    }
  }

  _reportTurnSpan({ startMs, endMs, status, statusMessage, agentId, stopReason, attachmentCount }) {
    if (typeof this.reportHostSpan !== 'function') return;
    const payload = {
      name: 'acp.turn',
      kind: 'CLIENT',
      startMs,
      endMs,
      status,
      attributes: {
        'kucode.acp.agent': String(agentId || 'unknown'),
        'kucode.acp.stop_reason': String(stopReason || ''),
        'kucode.acp.attachment_count': Number(attachmentCount) || 0,
      },
    };
    if (statusMessage) {
      payload.statusMessage = statusMessage;
    }
    Promise.resolve(this.reportHostSpan(payload, process.env.TRACEPARENT)).catch(() => {});
  }

  async _sendPrompt(rawText, explicitAttachmentsOverride) {
    const trimmed = String(rawText || '').trim();
    const hasExplicitOverride = Array.isArray(explicitAttachmentsOverride);
    const availableAttachmentCount = hasExplicitOverride
      ? explicitAttachmentsOverride.length
      : this.pendingAttachments.length;
    if (!trimmed && availableAttachmentCount === 0) return;

    if (this.isPrompting) {
      if (this.promptQueue.length >= MAX_QUEUE) {
        this._post({ type: 'error', message: `送信キューが上限 (${MAX_QUEUE}件) に達しました` });
        return;
      }
      const queuedAttachments = hasExplicitOverride
        ? explicitAttachmentsOverride
        : this.pendingAttachments.splice(0, this.pendingAttachments.length);
      this._turnCancelled = false;
      this.promptQueue.push({
        id: 'q-' + Date.now() + '-' + (++this.nextQueueSeq),
        text: trimmed,
        attachments: queuedAttachments,
      });
      if (!hasExplicitOverride) {
        this._post({ type: 'attachments', items: [] });
      }
      this._post({ type: 'queue', items: this._serializeQueue() });
      return;
    }

    const myGen = this.sessionGen;
    this.isPrompting = true;
    this._turnCancelled = false;

    let client = null;
    try {
      client = await this._ensureConnected(false, { expectedGen: myGen, preservePrompting: true });
    } catch (err) {
      if (myGen === this.sessionGen) {
        this.isPrompting = false;
      }
      throw err;
    }
    if (!client || myGen !== this.sessionGen) {
      if (myGen === this.sessionGen) {
        this.isPrompting = false;
      }
      return;
    }
    this.isPrompting = true;

    const attachments = hasExplicitOverride
      ? explicitAttachmentsOverride
      : this.pendingAttachments.splice(0, this.pendingAttachments.length);
    const attachmentCount = attachments.length;
    const agentId = this.activeAgentId;
    this._post({ type: 'attachments', items: [] });

    const blocks = [];
    if (this.pendingHandoffContext) {
      blocks.push({ type: 'text', text: this.pendingHandoffContext });
      this.pendingHandoffContext = '';
    }
    if (trimmed) {
      blocks.push({ type: 'text', text: trimmed });
    }
    for (const att of attachments) {
      blocks.push({
        type: 'text',
        text: `\n[Attached selection: ${att.label}]\n\`\`\`\n${att.text}\n\`\`\``,
      });
    }

    if (this.implicitContextEnabled) {
      const editorCtx = this._collectActiveEditorContext();
      const openTabs = this._collectOpenTabRelPaths();
      if (editorCtx || openTabs.length > 0) {
        const ctxLines = ['<editor_context>'];
        if (editorCtx) {
          ctxLines.push(`activeFile: ${editorCtx.relPath}`);
          if (editorCtx.languageId) ctxLines.push(`language: ${editorCtx.languageId}`);
          if (editorCtx.hasSelection) {
            ctxLines.push(`selection: L${editorCtx.startLine}-L${editorCtx.endLine}`);
          } else {
            ctxLines.push(`cursorLine: ${editorCtx.cursorLine}`);
          }
          if (editorCtx.snippet) {
            ctxLines.push('```' + (editorCtx.languageId || ''));
            ctxLines.push(editorCtx.snippet);
            ctxLines.push('```');
          }
        }
        if (openTabs.length > 0) {
          ctxLines.push('openTabs: ' + openTabs.join(', '));
        }
        ctxLines.push('</editor_context>');
        blocks.push({ type: 'text', text: ctxLines.join('\n') });
      }
    }

    const turnStartMs = Date.now();
    const turnId = 'turn-' + (++this.turnGen);
    this.activeTurnId = turnId;
    if (!this.currentLocalSessionId) {
      this.currentLocalSessionId = 'sess-' + turnStartMs + '-' + crypto.randomBytes(4).toString('hex');
    }
    const turnRecord = {
      id: turnId,
      userText: trimmed,
      assistantText: '',
      thoughtText: '',
      errorText: '',
      attachments: attachments.map((a) => a.label),
      tools: [],
      changedFiles: [],
      status: 'streaming',
      stopReason: '',
      createdAt: turnStartMs,
      updatedAt: turnStartMs,
    };
    this.activeTurnRecord = turnRecord;
    this.currentSessionTurns.push(turnRecord);
    if (!this.sessionTitle && trimmed) {
      this.sessionTitle = redactSensitiveText(trimmed).slice(0, 60);
    }
    this._persistCurrentSession(client.sessionId);

    this._post({
      type: 'turnStart',
      turnId,
      userText: trimmed,
      attachments: attachments.map((a) => a.label),
    });

    try {
      const result = await client.prompt(blocks);
      const stopReason = (result && result.stopReason) || 'end_turn';
      this._capturePostTurnSnapshots(turnId);
      const changedFiles = this._getTurnChangedFilesSummary(turnId);
      turnRecord.status = stopReason === 'cancelled' ? 'interrupted' : 'completed';
      turnRecord.stopReason = stopReason;
      turnRecord.changedFiles = changedFiles;
      turnRecord.updatedAt = Date.now();
      if (myGen === this.sessionGen) {
        this._persistCurrentSession(client.sessionId);
        this._post({
          type: 'turnEnd',
          turnId,
          stopReason,
        });
        if (changedFiles.length > 0) {
          this._post({
            type: 'turnChanges',
            turnId,
            files: changedFiles,
            undone: false,
          });
        }
      }
      this._reportTurnSpan({
        startMs: turnStartMs,
        endMs: Math.max(turnStartMs, Date.now()),
        status: 'OK',
        agentId,
        stopReason,
        attachmentCount,
      });
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      this._capturePostTurnSnapshots(turnId);
      const changedFiles = this._getTurnChangedFilesSummary(turnId);
      turnRecord.status = 'error';
      turnRecord.errorText = message;
      turnRecord.changedFiles = changedFiles;
      turnRecord.updatedAt = Date.now();
      if (myGen === this.sessionGen) {
        this._cancelAllPendingPermissions();
        this._persistCurrentSession(client.sessionId);
        this._post({ type: 'turnError', turnId, message });
        if (changedFiles.length > 0) {
          this._post({
            type: 'turnChanges',
            turnId,
            files: changedFiles,
            undone: false,
          });
        }
      }
      this._reportTurnSpan({
        startMs: turnStartMs,
        endMs: Math.max(turnStartMs, Date.now()),
        status: 'ERROR',
        statusMessage: redactErrorMessage(message),
        agentId,
        stopReason: 'error',
        attachmentCount,
      });
      if (myGen === this.sessionGen && isAuthRequiredError(err)) {
        const spec = getConfiguredAgents()[this.activeAgentId];
        this._post({
          type: 'needsLogin',
          agentId: this.activeAgentId,
          label: (spec && spec.label) || this.activeAgentId,
          loginCommand: (spec && spec.loginCommand) || DEFAULT_AGENT_PRESETS.antigravity.loginCommand,
          detail: this._buildLoginDetail(spec, message),
        });
      }
    } finally {
      if (myGen === this.sessionGen && this.pendingPermissions.size > 0) {
        this._cancelAllPendingPermissions();
      }
      if (this.activeTurnId === turnId) {
        this.activeTurnId = null;
        this.activeTurnRecord = null;
      }
      if (myGen === this.sessionGen) {
        this.isPrompting = false;
      }
    }

    if (
      !this._turnCancelled &&
      myGen === this.sessionGen &&
      this.client === client &&
      client.connected &&
      this.promptQueue.length > 0
    ) {
      const next = this.promptQueue.shift();
      this._post({ type: 'queue', items: this._serializeQueue() });
      if (next) {
        await this._sendPrompt(next.text, next.attachments);
      }
    }
  }

  _handlePermissionFromAgent(params) {
    if (vscode.workspace && vscode.workspace.isTrusted === false) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    }
    const reqSessionId = params && params.sessionId ? String(params.sessionId) : '';
    const activeSessionId = this.client && this.client.sessionId ? String(this.client.sessionId) : '';
    const sessionMatches = !reqSessionId || !activeSessionId || reqSessionId === activeSessionId;
    const rawToolCall = (params && params.toolCall && typeof params.toolCall === 'object') ? params.toolCall : {};
    const toolCallId = rawToolCall.toolCallId ? String(rawToolCall.toolCallId) : '';
    const cachedMeta = sessionMatches && toolCallId ? this._getCachedToolCallMeta(toolCallId) : null;
    const mergedParams = mergeToolCallParams(params, cachedMeta);

    const options = Array.isArray(mergedParams && mergedParams.options) ? mergedParams.options : [];
    const toolCall = (mergedParams && mergedParams.toolCall) || {};
    let autoCheck = classifyAutoApprove(mergedParams, getWorkspaceRoot());
    if (
      sessionMatches &&
      ((toolCallId && this.evictedUnsafeToolCallIds.has(toolCallId)) ||
        (this.evictedUnsafeOverflow && !cachedMeta))
    ) {
      autoCheck = { allowed: false, reason: 'tool_metadata_evicted' };
    }
    const kind = typeof toolCall.kind === 'string' ? toolCall.kind.trim() : '';
    const redactedShortTitle = redactSensitiveText(toolCall.title || toolCall.name || 'ツール実行').slice(0, 120);

    if (this.permissionMode === 'allowAll') {
      const allow = selectAllowOptionForMode(options, 'allowAll');
      if (allow) {
        if (autoCheck.allowed !== true) {
          this.reportHostEvent(
            'INFO',
            'ext.acp',
            `Auto-approved tool permission mode=allowAll kind=${kind || 'unknown'} title=${redactedShortTitle}`
          );
        }
        return Promise.resolve({
          outcome: { outcome: 'selected', optionId: allow.optionId },
        });
      }
    }

    let autoReason = '';
    let autoReasonLabel = '';
    if (this.permissionMode === 'auto') {
      if (autoCheck.allowed === true) {
        const allow = selectAllowOptionForMode(options, 'auto');
        if (allow) {
          return Promise.resolve({
            outcome: { outcome: 'selected', optionId: allow.optionId },
          });
        }
        autoReason = 'no_allow_once_option';
      } else {
        autoReason = autoCheck.reason || 'disallowed_or_unknown_kind';
      }
      autoReasonLabel = formatAutoFallbackReason(autoReason);
      this.reportHostEvent(
        'INFO',
        'ext.acp',
        `Auto mode fallback reason=${autoReason} kind=${kind || 'unknown'} title=${redactedShortTitle}`
      );
    }

    return new Promise((resolve) => {
      const permId = 'perm-' + this.nextPermSeq++;
      this.pendingPermissions.set(permId, resolve);
      this._post({
        type: 'permissionRequest',
        permId,
        title: toolCall.title || toolCall.name || 'ツール実行の承認',
        kind,
        permissionMode: this.permissionMode,
        autoReason,
        autoReasonLabel,
        rawInput:
          toolCall.rawInput !== undefined
            ? JSON.stringify(toolCall.rawInput, null, 2).slice(0, 1200)
            : '',
        autoEligible: Boolean(autoCheck.allowed),
        options: options.map((o) => ({
          optionId: String(o.optionId || ''),
          name: String(o.name || o.optionId || ''),
          kind: String(o.kind || ''),
        })),
      });
    });
  }

  _resolvePermission(permId, optionId) {
    const resolver = this.pendingPermissions.get(permId);
    if (!resolver) return;
    this.pendingPermissions.delete(permId);
    if (optionId) {
      resolver({ outcome: { outcome: 'selected', optionId } });
    } else {
      resolver({ outcome: { outcome: 'cancelled' } });
    }
  }

  _cancelAllPendingPermissions() {
    for (const resolver of this.pendingPermissions.values()) {
      resolver({ outcome: { outcome: 'cancelled' } });
    }
    this.pendingPermissions.clear();
    this._post({ type: 'clearPermissions' });
  }

  async _openWorkspaceFileLocation(rawPath, line) {
    if (!rawPath) return;
    try {
      const safePath = resolveSafeWorkspacePath(getWorkspaceRoot(), rawPath);
      if (
        !vscode.workspace ||
        typeof vscode.workspace.openTextDocument !== 'function' ||
        !vscode.window ||
        typeof vscode.window.showTextDocument !== 'function' ||
        !vscode.Uri ||
        typeof vscode.Uri.file !== 'function'
      ) {
        return;
      }
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(safePath));
      const editor = await vscode.window.showTextDocument(doc, { preview: true });
      if (editor && vscode.Position && vscode.Selection && vscode.Range) {
        const zeroLine = Math.max(0, (line || 1) - 1);
        const pos = new vscode.Position(Math.min(zeroLine, Math.max(0, (doc.lineCount || 1) - 1)), 0);
        editor.selection = new vscode.Selection(pos, pos);
        if (typeof editor.revealRange === 'function') {
          editor.revealRange(new vscode.Range(pos, pos));
        }
      }
    } catch (err) {
      if (vscode.window && typeof vscode.window.showErrorMessage === 'function') {
        vscode.window.showErrorMessage(
          'ファイルを開けませんでした: ' + (err && err.message ? err.message : err)
        );
      }
    }
  }

  buildWebviewHtml(webview) {
    const nonce = createNonce();
    const cspSource = (webview && webview.cspSource) || '';
    return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
  :root {
    --bg: var(--vscode-sideBar-background, #000000);
    --surface: #070a0f;
    --card: #0d1117;
    --bubble: #0d1624;
    --fg: var(--vscode-editor-foreground, #f3f4f6);
    --muted: #9ca3af;
    --border: var(--vscode-panel-border, #1f2937);
    --accent: #38bdf8;
    --ok: #4ade80;
    --warn: #fbbf24;
    --err: #f87171;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    background: var(--bg); color: var(--fg);
    font-family: var(--vscode-font-family, system-ui, sans-serif);
    font-size: 13px; font-weight: 500; line-height: 1.5;
    overflow: hidden;
  }
  .hidden { display: none; }
  .root { display: flex; flex-direction: column; height: 100vh; position: relative; background: var(--bg); }
  .header-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding: 6px 10px; border-bottom: 1px solid var(--border); background: var(--bg);
    min-height: 34px;
  }
  .header-left { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1 1 auto; }
  .header-title {
    font-size: 12px; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .header-actions { display: flex; align-items: center; gap: 2px; flex: none; }
  .icon-btn {
    background: transparent; color: var(--muted); border: 1px solid transparent;
    border-radius: 6px; padding: 4px 5px; font-size: 12px; cursor: pointer;
    line-height: 1; display: inline-flex; align-items: center; justify-content: center;
  }
  .icon-btn:hover { color: var(--fg); background: var(--card); border-color: var(--border); }
  .config-bar, .history-panel {
    display: none; flex-wrap: wrap; gap: 6px; align-items: center;
    padding: 6px 10px; border-bottom: 1px solid var(--border); background: var(--surface);
  }
  .config-bar.visible, .history-panel.visible { display: flex; }
  .history-panel { flex-direction: column; align-items: stretch; max-height: 220px; overflow-y: auto; }
  .history-head { display: flex; justify-content: space-between; align-items: center; font-size: 11px; color: var(--muted); }
  .history-item {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding: 4px 6px; border: 1px solid var(--border); border-radius: 6px; background: var(--card);
  }
  .history-item-btn {
    flex: 1 1 auto; text-align: left; background: transparent; border: none; color: var(--fg);
    font-size: 12px; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0;
  }
  .history-meta { font-size: 10px; color: var(--muted); flex: none; }
  .cfg-item {
    display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--muted);
  }
  .cfg-item select, .composer-box select, .composer-box button, .banner button, .perm-bar button, .changes-bar button, .queue-bar button, .slash-hints button {
    background: var(--card); color: var(--fg); border: 1px solid var(--border);
    border-radius: 6px; padding: 3px 8px; font-size: 11px; font-weight: 500; cursor: pointer;
  }
  button:hover { border-color: var(--accent); }
  button.primary { border-color: var(--accent); color: #ffffff; background: #0c2638; }
  button.danger { border-color: var(--err); color: #fecaca; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); flex: none; }
  .dot.connected { background: var(--ok); }
  .dot.connecting { background: var(--warn); }
  .messages-wrap { flex: 1 1 auto; position: relative; min-height: 0; display: flex; flex-direction: column; }
  .empty-state {
    flex: 1 1 auto; display: flex; flex-direction: column; align-items: center; justify-content: center;
    text-align: center; padding: 24px 16px; gap: 10px;
  }
  #emptyState.hidden { display: none; }
  .empty-hero {
    width: 44px; height: 44px; border-radius: 12px; background: var(--card); border: 1px solid var(--border);
    color: var(--accent); display: flex; align-items: center; justify-content: center;
  }
  .empty-title { font-size: 15px; font-weight: 600; color: var(--fg); }
  .empty-sub { font-size: 12px; color: var(--muted); max-width: 280px; }
  .empty-chips { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; margin-top: 4px; }
  .starter-chip {
    background: var(--card); color: var(--fg); border: 1px solid var(--border);
    border-radius: 14px; padding: 4px 10px; font-size: 11px; cursor: pointer;
  }
  .starter-chip:hover { border-color: var(--accent); color: #ffffff; }
  .messages {
    flex: 1 1 auto; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 12px;
  }
  .jump-latest {
    display: none; position: absolute; right: 12px; bottom: 10px; z-index: 5;
    background: #0c2638; color: #ffffff; border: 1px solid var(--accent);
    border-radius: 14px; padding: 4px 10px; font-size: 11px; cursor: pointer;
  }
  .jump-latest.visible { display: inline-flex; align-items: center; gap: 4px; }
  .msg { word-break: break-word; }
  .msg.user {
    align-self: flex-end; max-width: 92%;
    border: 1px solid #1e293b; border-radius: 10px; padding: 8px 11px; background: var(--bubble);
  }
  .msg.assistant {
    background: transparent; border: none; padding: 2px 0;
  }
  .msg.system {
    border: 1px solid #374151; border-radius: 8px; padding: 7px 10px;
    background: var(--surface); font-size: 12px; color: var(--muted);
  }
  .msg.error {
    border: 1px solid var(--err); border-radius: 8px; padding: 7px 10px;
    background: #1a0707; color: #fecaca;
  }
  .msg-role {
    font-size: 11px; color: var(--accent); margin-bottom: 4px;
    display: flex; justify-content: space-between; align-items: center; font-weight: 600;
  }
  .assistant-head { color: #e2e8f0; }
  .user-atts { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
  .user-att-pill {
    font-size: 10px; color: var(--accent); background: #09131d;
    border: 1px solid #1e3a5f; border-radius: 10px; padding: 1px 7px;
  }
  .msg-body { white-space: pre-wrap; }
  .msg-body h1, .msg-body h2, .msg-body h3 { margin: 6px 0 4px 0; color: #ffffff; line-height: 1.3; }
  .msg-body h1 { font-size: 15px; }
  .msg-body h2 { font-size: 14px; }
  .msg-body h3 { font-size: 13px; }
  .msg-body ul, .msg-body ol { margin: 4px 0; padding-left: 20px; }
  .msg-body li { margin: 2px 0; }
  .msg-body blockquote {
    margin: 6px 0; padding: 4px 10px; border-left: 3px solid var(--accent);
    background: var(--surface); color: #cbd5e1; border-radius: 0 5px 5px 0;
  }
  .msg-body hr { border: none; border-top: 1px solid var(--border); margin: 8px 0; }
  .msg-body a { color: var(--accent); text-decoration: underline; }
  .msg-body code.inline-code {
    background: #000000; border: 1px solid var(--border); border-radius: 4px;
    padding: 0 4px; font-family: var(--vscode-editor-font-family, monospace); font-size: 12px;
  }
  .msg-footer { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
  .msg-footer.hidden { display: none; }
  .footer-btn {
    background: transparent; color: var(--muted); border: 1px solid var(--border);
    border-radius: 5px; padding: 2px 8px; font-size: 11px; cursor: pointer;
  }
  .footer-btn:hover { color: var(--fg); border-color: var(--accent); }
  .thinking-pill {
    display: none; font-size: 11px; color: var(--accent); margin-bottom: 4px;
  }
  .thinking-pill.visible { display: block; }
  .work-timeline {
    margin: 4px 0 6px 0; border: 1px solid var(--border); border-radius: 7px;
    padding: 4px 8px; background: var(--surface);
  }
  .work-timeline.hidden { display: none; }
  .work-summary {
    cursor: pointer; font-size: 11px; color: var(--muted); font-weight: 600;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .work-body { margin-top: 5px; display: flex; flex-direction: column; gap: 4px; }
  .thought-section.hidden { display: none; }
  .thought-body { margin-top: 2px; color: var(--muted); font-size: 12px; }
  .steps-list { display: flex; flex-direction: column; gap: 4px; }
  .step-item {
    border: 1px solid var(--border); border-radius: 5px; padding: 4px 7px; background: var(--card);
  }
  .step-head { display: flex; align-items: center; gap: 6px; font-size: 12px; }
  .step-icon { font-weight: 700; flex: none; }
  .step-icon.step-ok { color: var(--ok); }
  .step-icon.step-run { color: var(--accent); }
  .step-icon.step-err { color: var(--err); }
  .step-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .code-wrap { margin: 6px 0; border: 1px solid var(--border); border-radius: 6px; background: #000000; overflow: hidden; }
  .code-head {
    display: flex; justify-content: space-between; align-items: center; gap: 6px;
    padding: 3px 8px; background: #0c1017; border-bottom: 1px solid var(--border); font-size: 11px; color: var(--muted);
  }
  .code-head-actions { display: flex; gap: 4px; }
  .code-head button {
    background: var(--card); color: var(--fg); border: 1px solid var(--border);
    border-radius: 4px; padding: 1px 6px; font-size: 11px; cursor: pointer;
  }
  .code-wrap pre { margin: 0; padding: 8px; overflow-x: auto; font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; }
  details.thought, details.tool {
    margin-top: 4px; border: 1px solid var(--border); border-radius: 5px; padding: 3px 7px; background: #040609;
  }
  details summary {
    cursor: pointer; font-size: 11px; color: var(--muted);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .tool-status { font-size: 11px; margin-left: 6px; color: var(--accent); }
  .tool-output { white-space: pre-wrap; font-size: 11px; margin: 6px 0 0 0; }
  .tool-loc, .file-link {
    display: inline; font-size: 12px; color: var(--accent);
    text-decoration: underline; cursor: pointer; background: none; border: none; padding: 0; font-family: inherit;
  }
  .tool-loc { display: inline-block; margin: 4px 6px 0 0; font-size: 11px; }
  .banner {
    margin: 6px 8px 0 8px; padding: 8px 10px; border: 1px solid var(--accent);
    border-radius: 8px; background: #061522; display: none; flex-direction: column; gap: 6px;
  }
  .banner.visible { display: flex; }
  .banner-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  #installBtn.hidden, #loginBtn.hidden { display: none; }
  .perm-bar {
    display: none; flex-direction: column; gap: 6px; padding: 8px 10px;
    margin: 0 8px 6px 8px; border: 1px solid var(--warn); border-radius: 8px; background: #141005;
  }
  .perm-bar.visible { display: flex; }
  .perm-header { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
  .perm-kind {
    font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em;
    color: var(--warn); background: #261b04; border: 1px solid var(--warn);
    border-radius: 10px; padding: 1px 7px;
  }
  #permKind.hidden, #permReason.hidden, #permInput.hidden { display: none; }
  .perm-reason {
    font-size: 11px; color: #fde68a; background: #201604;
    border-left: 2px solid var(--warn); padding: 4px 7px; border-radius: 4px;
  }
  .perm-input {
    max-height: 110px; overflow: auto; font-family: monospace; font-size: 11px;
    background: #000000; border: 1px solid var(--border); border-radius: 5px; padding: 6px; white-space: pre-wrap;
  }
  .perm-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .changes-bar {
    display: none; flex-direction: column; gap: 5px;
    margin: 0 8px 6px 8px; padding: 7px 9px;
    border: 1px solid var(--border); border-radius: 8px; background: var(--card); font-size: 11px;
  }
  .changes-bar.visible { display: flex; }
  .changes-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .changes-summary { color: var(--ok); font-weight: 600; }
  .changes-summary.undone { color: var(--muted); }
  .changes-actions { display: flex; gap: 5px; }
  .changes-list { display: flex; flex-direction: column; gap: 3px; }
  .change-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .change-row-left { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1 1 auto; }
  .change-badge {
    font-size: 10px; font-weight: 700; width: 16px; height: 16px; border-radius: 4px;
    display: inline-flex; align-items: center; justify-content: center; flex: none;
  }
  .change-badge.badge-add { color: var(--ok); background: #082914; border: 1px solid #166534; }
  .change-badge.badge-mod { color: var(--warn); background: #261b04; border: 1px solid #854d0e; }
  .change-path {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    color: var(--fg); font-family: var(--vscode-editor-font-family, monospace); font-size: 11px;
  }
  .queue-bar {
    display: none; flex-wrap: wrap; align-items: center; gap: 6px;
    margin: 0 8px 6px 8px; padding: 5px 8px; border: 1px solid var(--border);
    border-radius: 8px; background: var(--surface); font-size: 11px;
  }
  .queue-bar.visible { display: flex; }
  .queue-item {
    display: inline-flex; align-items: center; gap: 4px; background: #0d1522;
    border: 1px solid var(--border); border-radius: 10px; padding: 1px 7px; max-width: 220px;
  }
  .queue-item span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .muted-note { color: var(--muted); font-size: 11px; }
  .slash-hints {
    display: none; flex-direction: column; gap: 2px; padding: 4px;
    margin: 0 8px 4px 8px; border: 1px solid var(--border); border-radius: 8px;
    background: var(--card); max-height: 180px; overflow-y: auto;
  }
  .slash-hints.visible { display: flex; }
  .slash-hint-item {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    width: 100%; text-align: left; background: transparent; border: 1px solid transparent;
    color: var(--fg); padding: 4px 8px; border-radius: 5px;
  }
  .slash-hint-item.active, .slash-hint-item:hover {
    background: #0c2638; border-color: var(--accent); color: #ffffff;
  }
  .slash-hint-desc { color: var(--muted); font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .composer-box {
    margin: 0 8px 8px 8px; border: 1px solid var(--border); border-radius: 10px;
    background: var(--surface); display: flex; flex-direction: column;
  }
  .composer-box:focus-within { border-color: var(--accent); }
  .composer-context-strip {
    display: flex; flex-wrap: wrap; align-items: center; gap: 4px;
    padding: 6px 8px 0 8px;
  }
  .chips { display: inline-flex; flex-wrap: wrap; gap: 4px; }
  .chip {
    display: inline-flex; align-items: center; gap: 5px; font-size: 11px;
    background: #0c2638; border: 1px solid var(--accent); border-radius: 12px; padding: 2px 8px;
  }
  .chip.implicit { background: #09131d; border-color: #334155; cursor: pointer; color: var(--fg); }
  .chip.implicit.disabled { opacity: 0.45; text-decoration: line-through; }
  .chip button { border: none; background: transparent; color: var(--fg); padding: 0 2px; font-size: 12px; cursor: pointer; }
  .ctx-add-btn {
    background: transparent; color: var(--muted); border: 1px dashed var(--border);
    border-radius: 12px; padding: 2px 8px; font-size: 11px; cursor: pointer;
  }
  .composer-box textarea {
    width: 100%; min-height: 44px; max-height: 150px; resize: none;
    background: transparent; color: var(--fg); border: none;
    padding: 7px 10px; font-family: inherit; font-size: 13px; font-weight: 500;
  }
  .composer-box textarea:focus { outline: none; }
  .composer-footer {
    display: flex; gap: 6px; align-items: center; justify-content: space-between; flex-wrap: wrap;
    padding: 4px 8px 7px 8px;
  }
  .composer-left, .composer-right { display: flex; gap: 5px; align-items: center; flex-wrap: wrap; }
  .pill-select {
    max-width: 145px; border-radius: 12px; padding: 3px 7px; font-size: 11px;
    background: var(--card); color: var(--fg); border: 1px solid var(--border);
  }
  #permSelect.perm-bypass {
    border-color: var(--warn); color: var(--warn); background: #261b04; font-weight: 600;
  }
  .circle-btn {
    width: 28px; height: 28px; border-radius: 50%; padding: 0;
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 13px; line-height: 1;
  }
  #setupDesc { font-size: 12px; color: var(--muted); white-space: pre-wrap; }
  #permTitle { color: var(--warn); font-weight: 600; }
  #stopBtn { display: none; }
  #stopBtn.visible { display: inline-block; }
  #implicitChip { display: none; }
  #implicitChip.visible { display: inline-flex; }
  #modeSelect { display: none; }
  #modeSelect.visible { display: inline-block; }
  #modelSelect { display: none; }
  #modelSelect.visible { display: inline-block; }
</style>
</head>
<body>
<div class="root">
  <div class="header-bar">
    <div class="header-left">
      <span id="statusDot" class="dot"></span>
      <span id="statusText" class="header-title">Copilot (ACP)</span>
    </div>
    <div class="header-actions">
      <button id="newBtn" class="icon-btn" title="New Chat (新規セッション)" aria-label="New Chat">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 3v10M3 8h10"/></svg>
      </button>
      <button id="historyBtn" class="icon-btn" title="History (セッション履歴)" aria-label="History">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2.2 1.3"/></svg>
      </button>
      <button id="connectBtn" class="icon-btn" title="Reconnect (エージェント接続 / 再接続)" aria-label="Reconnect">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M13 5.5A5.5 5.5 0 0 0 3.7 4.2M3 2.5v3h3"/><path d="M3 10.5A5.5 5.5 0 0 0 12.3 11.8M13 13.5v-3h-3"/></svg>
      </button>
      <button id="settingsBtn" class="icon-btn" title="Settings (詳細設定・モデルオプション)" aria-label="Settings">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="2.2"/><path d="M8 2.2v1.3M8 12.5v1.3M2.2 8h1.3M12.5 8h1.3M3.9 3.9l.9.9M11.2 11.2l.9.9M12.1 3.9l-.9.9M4.8 11.2l-.9.9"/></svg>
      </button>
    </div>
  </div>
  <div id="configBar" class="config-bar"></div>
  <div id="historyPanel" class="history-panel"></div>
  <div id="setupBanner" class="banner">
    <div id="setupTitle"></div>
    <div id="setupDesc"></div>
    <div class="banner-actions">
      <button id="installBtn" class="primary">ターミナルで自動導入 &amp; ログイン</button>
      <button id="loginBtn">ターミナルでログイン</button>
      <button id="recheckBtn">再検出して接続</button>
    </div>
  </div>
  <div class="messages-wrap">
    <div id="emptyState" class="empty-state">
      <div class="empty-hero" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z"/></svg>
      </div>
      <div class="empty-title">KuCode Copilot Chat</div>
      <div class="empty-sub">Ask questions, fix diagnostics, or edit workspace files with ACP agents.</div>
      <div class="empty-chips">
        <button id="chipExplainBtn" class="starter-chip">Explain active file</button>
        <button id="chipFixDiagBtn" class="starter-chip">Fix diagnostics</button>
        <button id="chipReviewBtn" class="starter-chip">Review changes</button>
      </div>
    </div>
    <div id="messages" class="messages"></div>
    <button id="jumpLatestBtn" class="jump-latest">↓ Latest</button>
  </div>
  <div id="permBar" class="perm-bar">
    <div id="permHeader" class="perm-header">
      <div id="permTitle"></div>
      <span id="permKind" class="perm-kind hidden"></span>
    </div>
    <div id="permReason" class="perm-reason hidden"></div>
    <div id="permInput" class="perm-input"></div>
    <div id="permActions" class="perm-actions"></div>
  </div>
  <div id="changesBar" class="changes-bar"></div>
  <div id="queueBar" class="queue-bar"></div>
  <div id="slashHints" class="slash-hints"></div>
  <div class="composer-box">
    <div class="composer-context-strip">
      <button id="implicitChip" class="chip implicit" title="アクティブエディタの自動コンテキスト切替"></button>
      <div id="chips" class="chips"></div>
      <button id="attachBtn" class="ctx-add-btn" title="コンテキストを追加 (#file / #selection / #problems / #tabs)">+ Context</button>
    </div>
    <textarea id="promptInput" rows="2" placeholder="Ask Copilot or type / for commands, # for context..."></textarea>
    <div class="composer-footer">
      <div class="composer-left">
        <select id="permSelect" class="pill-select" title="ツール権限モード">
          <option value="ask">Ask (都度確認)</option>
          <option value="auto">Auto (読取・編集)</option>
          <option value="allowAll">Bypass (コマンド含む)</option>
        </select>
        <select id="agentSelect" class="pill-select" title="ACP エージェント切替"></select>
        <select id="modeSelect" class="pill-select" title="エージェントモード切替"></select>
        <select id="modelSelect" class="pill-select" title="モデル切替"></select>
      </div>
      <div class="composer-right">
        <button id="stopBtn" class="circle-btn danger" title="停止">■</button>
        <button id="sendBtn" class="circle-btn primary" title="送信 / キュー追加">↑</button>
      </div>
    </div>
  </div>
</div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const agentSelect = document.getElementById('agentSelect');
  const permSelect = document.getElementById('permSelect');
  const modeSelect = document.getElementById('modeSelect');
  const modelSelect = document.getElementById('modelSelect');
  const connectBtn = document.getElementById('connectBtn');
  const newBtn = document.getElementById('newBtn');
  const historyBtn = document.getElementById('historyBtn');
  const settingsBtn = document.getElementById('settingsBtn');
  const configBar = document.getElementById('configBar');
  const historyPanel = document.getElementById('historyPanel');
  const statusDot = document.getElementById('statusDot');
  const statusText = document.getElementById('statusText');
  const setupBanner = document.getElementById('setupBanner');
  const setupTitle = document.getElementById('setupTitle');
  const setupDesc = document.getElementById('setupDesc');
  const installBtn = document.getElementById('installBtn');
  const loginBtn = document.getElementById('loginBtn');
  const recheckBtn = document.getElementById('recheckBtn');
  const emptyState = document.getElementById('emptyState');
  const chipExplainBtn = document.getElementById('chipExplainBtn');
  const chipFixDiagBtn = document.getElementById('chipFixDiagBtn');
  const chipReviewBtn = document.getElementById('chipReviewBtn');
  const messagesEl = document.getElementById('messages');
  const jumpLatestBtn = document.getElementById('jumpLatestBtn');
  const permBar = document.getElementById('permBar');
  const permHeader = document.getElementById('permHeader');
  const permTitle = document.getElementById('permTitle');
  const permKind = document.getElementById('permKind');
  const permReason = document.getElementById('permReason');
  const permInput = document.getElementById('permInput');
  const permActions = document.getElementById('permActions');
  const changesBar = document.getElementById('changesBar');
  const queueBar = document.getElementById('queueBar');
  const slashHints = document.getElementById('slashHints');
  const implicitChip = document.getElementById('implicitChip');
  const chipsEl = document.getElementById('chips');
  const promptInput = document.getElementById('promptInput');
  const attachBtn = document.getElementById('attachBtn');
  const sendBtn = document.getElementById('sendBtn');
  const stopBtn = document.getElementById('stopBtn');

  let currentAssistantCard = null;
  let currentTextBuf = '';
  let currentThoughtBuf = '';
  let toolCards = new Map();
  let availableCommands = [];
  let isComposingIme = false;
  let isPrompting = false;
  let isNearBottom = true;
  let agentsCache = [];
  let configOptionsCache = [];
  let primaryModelConfigId = null;
  let baseStatusText = '';
  let activePermission = null;
  let promptHistory = [];
  let promptHistoryIndex = -1;
  let promptDraft = '';
  let currentUndoBtn = null;
  let currentHintItems = [];
  let activeHintIndex = -1;

  const MENTION_KINDS = [
    { token: '#file', kind: 'file', desc: 'ワークスペースファイル' },
    { token: '#selection', kind: 'selection', desc: '現在の選択範囲' },
    { token: '#problems', kind: 'problems', desc: '診断・エラー' },
    { token: '#tabs', kind: 'tabs', desc: '開いているタブ' },
  ];

  function syncEmptyState() {
    if (!emptyState) return;
    emptyState.classList.toggle('hidden', messagesEl.children.length > 0);
  }

  function applyPermissionModeUi(mode) {
    const nextMode = mode || 'ask';
    permSelect.value = nextMode;
    permSelect.classList.toggle('perm-bypass', nextMode === 'allowAll');
  }

  function scrollBottom(force) {
    if (force || isNearBottom) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
      jumpLatestBtn.classList.remove('visible');
    } else if (isPrompting) {
      jumpLatestBtn.classList.add('visible');
    }
  }

  messagesEl.addEventListener('scroll', () => {
    const distance = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
    isNearBottom = distance < 48;
    if (isNearBottom) {
      jumpLatestBtn.classList.remove('visible');
    }
  });

  jumpLatestBtn.addEventListener('click', () => {
    isNearBottom = true;
    scrollBottom(true);
  });

  function setStatus(state, text) {
    baseStatusText = text || '';
    statusDot.className = 'dot ' + (state || '');
    statusText.textContent = baseStatusText;
  }

  function populateSelectFromConfig(sel, opt) {
    sel.textContent = '';
    const entries = Array.isArray(opt.options) ? opt.options : [];
    for (const item of entries) {
      if (!item) continue;
      if (Array.isArray(item.options)) {
        const grp = document.createElement('optgroup');
        grp.label = item.name || item.group || '';
        for (const sub of item.options) {
          if (!sub) continue;
          const o = document.createElement('option');
          o.value = String(sub.value || '');
          o.textContent = sub.name || sub.value || '';
          if (String(sub.value) === String(opt.currentValue)) o.selected = true;
          grp.appendChild(o);
        }
        sel.appendChild(grp);
      } else {
        const o = document.createElement('option');
        o.value = String(item.value || '');
        o.textContent = item.name || item.value || '';
        if (String(item.value) === String(opt.currentValue)) o.selected = true;
        sel.appendChild(o);
      }
    }
  }

  function renderModes(modesObj) {
    modeSelect.textContent = '';
    const list = modesObj && Array.isArray(modesObj.availableModes) ? modesObj.availableModes : [];
    if (list.length === 0) {
      modeSelect.classList.remove('visible');
      return;
    }
    const cur = modesObj.currentModeId ? String(modesObj.currentModeId) : '';
    for (const m of list) {
      if (!m || !m.id) continue;
      const opt = document.createElement('option');
      opt.value = String(m.id);
      opt.textContent = m.name || m.id;
      if (String(m.id) === cur) opt.selected = true;
      modeSelect.appendChild(opt);
    }
    if (cur) {
      modeSelect.value = cur;
    }
    const count = modeSelect.options ? modeSelect.options.length : modeSelect.children.length;
    modeSelect.classList.toggle('visible', count > 0);
  }

  function renderConfigOptions(items) {
    configOptionsCache = Array.isArray(items) ? items : [];
    configBar.textContent = '';
    primaryModelConfigId = null;
    modelSelect.textContent = '';
    modelSelect.classList.remove('visible');

    if (configOptionsCache.length === 0) {
      configBar.classList.remove('visible');
      return;
    }

    const primaryModel =
      configOptionsCache.find((o) => o && o.type !== 'boolean' && (o.category === 'model' || o.id === 'model')) ||
      configOptionsCache.find((o) => o && o.type !== 'boolean' && Array.isArray(o.options) && o.options.length > 0);
    if (primaryModel) {
      primaryModelConfigId = primaryModel.id;
      populateSelectFromConfig(modelSelect, primaryModel);
      modelSelect.title = primaryModel.name || primaryModel.id;
      modelSelect.classList.add('visible');
    }

    for (const opt of configOptionsCache) {
      if (!opt || !opt.id) continue;
      const wrap = document.createElement('label');
      wrap.className = 'cfg-item';
      if (opt.description) wrap.title = opt.description;
      const lbl = document.createElement('span');
      lbl.textContent = (opt.name || opt.id) + ':';
      wrap.appendChild(lbl);

      if (opt.type === 'boolean') {
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = Boolean(opt.currentValue);
        chk.addEventListener('change', () => {
          vscode.postMessage({
            type: 'setConfigOption',
            configId: opt.id,
            value: chk.checked,
            optionType: 'boolean',
          });
        });
        wrap.appendChild(chk);
      } else {
        const sel = document.createElement('select');
        populateSelectFromConfig(sel, opt);
        sel.addEventListener('change', () => {
          vscode.postMessage({
            type: 'setConfigOption',
            configId: opt.id,
            value: sel.value,
            optionType: 'select',
          });
        });
        wrap.appendChild(sel);
      }
      configBar.appendChild(wrap);
    }
  }

  function appendInlineFormatted(parent, line) {
    const str = String(line || '');
    const tokenRe = /\\[([^\\]]+)\\]\\(((?:[^()\\s]|\\([^()\\s]*\\))+)\\)|(https?:\\/\\/[^\\s)]+)|\`([^\`]+)\`|\\*\\*([^*]+)\\*\\*|\\*([^*]+)\\*|((?:[A-Za-z0-9_.-]+\\/)*[A-Za-z0-9_.-]+\\.(?:js|cjs|mjs|ts|tsx|jsx|kt|kts|java|py|rb|go|rs|c|cc|cpp|h|hpp|sh|bash|zsh|json|yaml|yml|toml|xml|html|css|scss|md|txt|sql|gradle|properties)(?::(\\d+))?)/g;
    let lastIdx = 0;
    let match;
    while ((match = tokenRe.exec(str)) !== null) {
      if (match.index > lastIdx) {
        parent.appendChild(document.createTextNode(str.slice(lastIdx, match.index)));
      }
      if (match[1] !== undefined && match[2] !== undefined) {
        const linkLabel = match[1];
        const linkUrl = match[2];
        if (/^https?:\\/\\//i.test(linkUrl)) {
          const anchor = document.createElement('a');
          anchor.setAttribute('href', linkUrl);
          anchor.setAttribute('rel', 'noopener noreferrer');
          anchor.textContent = linkLabel;
          parent.appendChild(anchor);
        } else {
          parent.appendChild(document.createTextNode(linkLabel + ' (' + linkUrl + ')'));
        }
      } else if (match[3]) {
        parent.appendChild(document.createTextNode(match[3]));
      } else if (match[4] !== undefined) {
        const code = document.createElement('code');
        code.className = 'inline-code';
        code.textContent = match[4];
        parent.appendChild(code);
      } else if (match[5] !== undefined) {
        const strong = document.createElement('strong');
        strong.textContent = match[5];
        parent.appendChild(strong);
      } else if (match[6] !== undefined) {
        const em = document.createElement('em');
        em.textContent = match[6];
        parent.appendChild(em);
      } else if (match[7]) {
        const fullRef = match[7];
        const lineNum = match[8] ? Number(match[8]) : 1;
        const filePath = match[8] ? fullRef.slice(0, -(match[8].length + 1)) : fullRef;
        const btn = document.createElement('button');
        btn.className = 'file-link';
        btn.textContent = fullRef;
        btn.addEventListener('click', () => {
          vscode.postMessage({ type: 'openLocation', path: filePath, line: lineNum });
        });
        parent.appendChild(btn);
      }
      lastIdx = tokenRe.lastIndex;
    }
    if (lastIdx < str.length) {
      parent.appendChild(document.createTextNode(str.slice(lastIdx)));
    }
  }

  function renderMarkdownSegment(container, segment) {
    const lines = String(segment || '').split('\\n');
    let currentList = null;
    let currentQuote = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const hrMatch = /^\\s*(?:-{3,}|\\*{3,}|_{3,})\\s*$/.exec(line);
      const quoteMatch = /^>\\s?(.*)$/.exec(line);
      const olMatch = /^\\s*\\d+\\.\\s+(.*)$/.exec(line);
      const ulMatch = /^\\s*[-*]\\s+(.*)$/.exec(line);
      const headingMatch = /^(#{1,3})\\s+(.*)$/.exec(line);

      if (hrMatch) {
        currentList = null;
        currentQuote = null;
        container.appendChild(document.createElement('hr'));
      } else if (quoteMatch) {
        currentList = null;
        if (!currentQuote) {
          currentQuote = document.createElement('blockquote');
          container.appendChild(currentQuote);
        }
        const qLine = document.createElement('div');
        appendInlineFormatted(qLine, quoteMatch[1]);
        currentQuote.appendChild(qLine);
      } else if (olMatch) {
        currentQuote = null;
        if (!currentList || currentList.type !== 'ol') {
          currentList = { type: 'ol', el: document.createElement('ol') };
          container.appendChild(currentList.el);
        }
        const li = document.createElement('li');
        appendInlineFormatted(li, olMatch[1]);
        currentList.el.appendChild(li);
      } else if (ulMatch) {
        currentQuote = null;
        if (!currentList || currentList.type !== 'ul') {
          currentList = { type: 'ul', el: document.createElement('ul') };
          container.appendChild(currentList.el);
        }
        const li = document.createElement('li');
        appendInlineFormatted(li, ulMatch[1]);
        currentList.el.appendChild(li);
      } else {
        currentList = null;
        currentQuote = null;
        if (headingMatch) {
          const level = headingMatch[1].length;
          const h = document.createElement('h' + level);
          appendInlineFormatted(h, headingMatch[2]);
          container.appendChild(h);
        } else if (line.length === 0) {
          if (i > 0 && i < lines.length - 1) {
            container.appendChild(document.createElement('br'));
          }
        } else {
          const div = document.createElement('div');
          appendInlineFormatted(div, line);
          container.appendChild(div);
        }
      }
    }
  }

  function renderRichContent(container, text) {
    container.textContent = '';
    const parts = String(text || '').split(/(\`\`\`[\\s\\S]*?\`\`\`)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith('\`\`\`') && part.endsWith('\`\`\`') && part.length >= 6) {
        const inner = part.slice(3, -3);
        const firstNl = inner.indexOf('\\n');
        const lang = firstNl >= 0 ? inner.slice(0, firstNl).trim() : '';
        const code = firstNl >= 0 ? inner.slice(firstNl + 1) : inner;
        const wrap = document.createElement('div');
        wrap.className = 'code-wrap';
        const head = document.createElement('div');
        head.className = 'code-head';
        const langSpan = document.createElement('span');
        langSpan.textContent = lang || 'code';
        const actions = document.createElement('div');
        actions.className = 'code-head-actions';
        const copyBtn = document.createElement('button');
        copyBtn.textContent = 'Copy';
        copyBtn.addEventListener('click', () => vscode.postMessage({ type: 'copyText', text: code }));
        const insertBtn = document.createElement('button');
        insertBtn.textContent = 'Insert';
        insertBtn.addEventListener('click', () => vscode.postMessage({ type: 'insertCode', text: code }));
        actions.appendChild(copyBtn);
        actions.appendChild(insertBtn);
        head.appendChild(langSpan);
        head.appendChild(actions);
        const pre = document.createElement('pre');
        const codeEl = document.createElement('code');
        codeEl.textContent = code;
        pre.appendChild(codeEl);
        wrap.appendChild(head);
        wrap.appendChild(pre);
        container.appendChild(wrap);
      } else {
        renderMarkdownSegment(container, part);
      }
    }
  }

  function appendSimpleCard(kind, role, text, attachments) {
    const card = document.createElement('div');
    card.className = 'msg ' + kind;
    if (role) {
      const r = document.createElement('div');
      r.className = 'msg-role';
      r.textContent = role;
      card.appendChild(r);
    }
    if (text) {
      const body = document.createElement('div');
      body.className = 'msg-body';
      renderRichContent(body, text);
      card.appendChild(body);
    }
    if (Array.isArray(attachments) && attachments.length > 0) {
      const attRow = document.createElement('div');
      attRow.className = 'user-atts';
      for (const attLabel of attachments) {
        const pill = document.createElement('span');
        pill.className = 'user-att-pill';
        pill.textContent = '@' + String(attLabel || '');
        attRow.appendChild(pill);
      }
      card.appendChild(attRow);
    }
    messagesEl.appendChild(card);
    syncEmptyState();
    scrollBottom(false);
    return card;
  }

  function setThinkingIndicator(text) {
    if (!currentAssistantCard || !currentAssistantCard.thinkingEl) return;
    if (text) {
      currentAssistantCard.thinkingEl.textContent = text;
      currentAssistantCard.thinkingEl.classList.add('visible');
    } else {
      currentAssistantCard.thinkingEl.textContent = '';
      currentAssistantCard.thinkingEl.classList.remove('visible');
    }
  }

  function updateWorkSummaryText(card, finished) {
    if (!card || !card.workSummary) return;
    const stepCount = toolCards.size;
    if (finished) {
      if (stepCount > 0) {
        card.workSummary.textContent = 'Completed ' + stepCount + (stepCount === 1 ? ' step' : ' steps');
      } else if (currentThoughtBuf) {
        card.workSummary.textContent = 'Thinking (completed)';
      } else {
        card.workSummary.textContent = 'Completed';
      }
    } else if (stepCount > 0) {
      card.workSummary.textContent = 'Thinking · ' + stepCount + (stepCount === 1 ? ' step' : ' steps');
    } else {
      card.workSummary.textContent = 'Thinking...';
    }
  }

  function ensureAssistantCard() {
    if (currentAssistantCard) return currentAssistantCard;
    const card = document.createElement('div');
    card.className = 'msg assistant';

    const role = document.createElement('div');
    role.className = 'msg-role assistant-head';
    const currentAgent = agentsCache.find((a) => a && a.id === agentSelect.value);
    role.textContent = currentAgent ? currentAgent.label : 'Copilot (ACP)';

    const thinkingEl = document.createElement('div');
    thinkingEl.className = 'thinking-pill visible';
    thinkingEl.textContent = 'Thinking...';

    const workTimeline = document.createElement('details');
    workTimeline.className = 'work-timeline hidden';
    workTimeline.open = true;
    const workSummary = document.createElement('summary');
    workSummary.className = 'work-summary';
    workSummary.textContent = 'Thinking...';
    const workBody = document.createElement('div');
    workBody.className = 'work-body';

    const thoughtSection = document.createElement('div');
    thoughtSection.className = 'thought-section hidden';
    const thoughtBody = document.createElement('div');
    thoughtBody.className = 'msg-body thought-body';
    thoughtSection.appendChild(thoughtBody);

    const toolsWrap = document.createElement('div');
    toolsWrap.className = 'steps-list';

    workBody.appendChild(thoughtSection);
    workBody.appendChild(toolsWrap);
    workTimeline.appendChild(workSummary);
    workTimeline.appendChild(workBody);

    const body = document.createElement('div');
    body.className = 'msg-body';

    const footer = document.createElement('div');
    footer.className = 'msg-footer hidden';
    const copyRespBtn = document.createElement('button');
    copyRespBtn.className = 'footer-btn';
    copyRespBtn.textContent = 'Copy';

    const stateObj = {
      card,
      thinkingEl,
      workTimeline,
      workSummary,
      thoughtSection,
      thoughtBody,
      body,
      toolsWrap,
      footer,
      textBuf: '',
    };
    copyRespBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'copyText', text: stateObj.textBuf || '' });
    });
    footer.appendChild(copyRespBtn);

    card.appendChild(role);
    card.appendChild(thinkingEl);
    card.appendChild(workTimeline);
    card.appendChild(body);
    card.appendChild(footer);
    messagesEl.appendChild(card);
    syncEmptyState();
    currentAssistantCard = stateObj;
    currentTextBuf = '';
    currentThoughtBuf = '';
    toolCards = new Map();
    scrollBottom(false);
    return currentAssistantCard;
  }

  function collapseActivePills() {
    if (!currentAssistantCard) return;
    setThinkingIndicator('');
    updateWorkSummaryText(currentAssistantCard, true);
    currentAssistantCard.workTimeline.open = false;
    for (const entry of toolCards.values()) {
      if (entry && entry.details) {
        entry.details.open = false;
      }
    }
  }

  function appendLocButton(locsEl, seenPaths, locPath, line) {
    if (!locPath) return;
    const key = locPath + ':' + (line || 1);
    if (seenPaths.has(key)) return;
    seenPaths.add(key);
    const btn = document.createElement('button');
    btn.className = 'tool-loc';
    btn.textContent = locPath + (line ? ':' + line : '');
    btn.addEventListener('click', () => vscode.postMessage({ type: 'openLocation', path: locPath, line: line || 1 }));
    locsEl.appendChild(btn);
  }

  function upsertToolCall(update) {
    const target = ensureAssistantCard();
    target.workTimeline.classList.remove('hidden');
    const id = String(update.toolCallId || ('tool-' + Date.now()));
    let entry = toolCards.get(id);
    if (!entry) {
      const stepItem = document.createElement('div');
      stepItem.className = 'step-item';
      const stepHead = document.createElement('div');
      stepHead.className = 'step-head';
      const iconSpan = document.createElement('span');
      iconSpan.className = 'step-icon step-run';
      iconSpan.textContent = '⟳';
      const titleSpan = document.createElement('span');
      titleSpan.className = 'step-title';
      const statusSpan = document.createElement('span');
      statusSpan.className = 'tool-status';
      stepHead.appendChild(iconSpan);
      stepHead.appendChild(titleSpan);
      stepHead.appendChild(statusSpan);

      const locs = document.createElement('div');
      const details = document.createElement('details');
      details.className = 'tool hidden';
      const summary = document.createElement('summary');
      summary.textContent = 'Details';
      const out = document.createElement('pre');
      out.className = 'tool-output';
      details.appendChild(summary);
      details.appendChild(out);

      stepItem.appendChild(stepHead);
      stepItem.appendChild(locs);
      stepItem.appendChild(details);
      target.toolsWrap.appendChild(stepItem);
      entry = { stepItem, iconSpan, details, titleSpan, statusSpan, locs, out, seenPaths: new Set() };
      toolCards.set(id, entry);
    }
    const label = String(update.title || update.name || entry.titleSpan.textContent || 'Tool');
    if (update.title || update.name) {
      entry.titleSpan.textContent = label;
    }
    if (update.status) {
      const st = String(update.status);
      entry.statusSpan.textContent = '[' + st + ']';
      if (st === 'completed') {
        entry.iconSpan.textContent = '✓';
        entry.iconSpan.className = 'step-icon step-ok';
        entry.details.open = false;
      } else if (st === 'failed' || st === 'error') {
        entry.iconSpan.textContent = '✕';
        entry.iconSpan.className = 'step-icon step-err';
        entry.details.open = false;
      } else {
        entry.iconSpan.textContent = '⟳';
        entry.iconSpan.className = 'step-icon step-run';
        setThinkingIndicator('実行中: ' + label);
      }
    }
    if (Array.isArray(update.locations) && update.locations.length > 0) {
      entry.locs.textContent = '';
      entry.seenPaths = new Set();
      for (const loc of update.locations) {
        if (!loc || typeof loc !== 'object') continue;
        const p = loc.path || loc.filePath || loc.file_path || loc.file || '';
        if (p) {
          appendLocButton(entry.locs, entry.seenPaths, p, loc.line);
        }
      }
    }
    const textPieces = [];
    if (update.rawInput !== undefined) {
      textPieces.push('input: ' + (typeof update.rawInput === 'string' ? update.rawInput : JSON.stringify(update.rawInput)));
    }
    if (update.rawOutput !== undefined) {
      textPieces.push('output: ' + (typeof update.rawOutput === 'string' ? update.rawOutput : JSON.stringify(update.rawOutput)));
    }
    if (Array.isArray(update.content)) {
      for (const c of update.content) {
        if (!c) continue;
        if (c.type === 'diff') {
          if (c.path) appendLocButton(entry.locs, entry.seenPaths, c.path, 1);
          const diffLines = ['diff: ' + (c.path || '')];
          if (typeof c.oldText === 'string' && c.oldText.length > 0) {
            diffLines.push('- ' + c.oldText.slice(0, 400));
          }
          if (typeof c.newText === 'string' && c.newText.length > 0) {
            diffLines.push('+ ' + c.newText.slice(0, 400));
          }
          textPieces.push(diffLines.join('\\n'));
        } else if (c.type === 'content' && c.content && c.content.text) {
          textPieces.push(c.content.text);
        } else if (c.text) {
          textPieces.push(c.text);
        }
      }
    }
    if (textPieces.length > 0) {
      entry.out.textContent = textPieces.join('\\n').slice(0, 2000);
      entry.details.classList.remove('hidden');
    }
    updateWorkSummaryText(target, false);
    scrollBottom(false);
  }

  function renderImplicitContext(enabled, ctx) {
    if (!ctx || !ctx.label) {
      implicitChip.classList.remove('visible');
      implicitChip.textContent = '';
      return;
    }
    implicitChip.className = 'chip implicit visible' + (enabled ? '' : ' disabled');
    implicitChip.textContent = '👁 ' + ctx.label;
  }

  function renderAttachments(items) {
    chipsEl.textContent = '';
    for (const item of items || []) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      const label = document.createElement('span');
      label.textContent = item.label;
      const rm = document.createElement('button');
      rm.textContent = '×';
      rm.addEventListener('click', () => vscode.postMessage({ type: 'removeAttachment', id: item.id }));
      chip.appendChild(label);
      chip.appendChild(rm);
      chipsEl.appendChild(chip);
    }
  }

  function renderQueue(items) {
    const list = Array.isArray(items) ? items : [];
    queueBar.textContent = '';
    if (list.length === 0) {
      queueBar.classList.remove('visible');
      return;
    }
    const label = document.createElement('span');
    label.className = 'muted-note';
    label.textContent = 'キュー (' + list.length + '):';
    queueBar.appendChild(label);
    for (const q of list) {
      const pill = document.createElement('span');
      pill.className = 'queue-item';
      const txt = document.createElement('span');
      txt.textContent = q.text || '(添付のみ)';
      const rm = document.createElement('button');
      rm.textContent = '×';
      rm.addEventListener('click', () => vscode.postMessage({ type: 'removeQueuedPrompt', id: q.id }));
      pill.appendChild(txt);
      pill.appendChild(rm);
      queueBar.appendChild(pill);
    }
    const clearBtn = document.createElement('button');
    clearBtn.textContent = 'クリア';
    clearBtn.addEventListener('click', () => vscode.postMessage({ type: 'clearQueue' }));
    queueBar.appendChild(clearBtn);
    queueBar.classList.add('visible');
  }

  function renderTurnChanges(turnId, files, undone) {
    const list = Array.isArray(files) ? files : [];
    changesBar.textContent = '';
    currentUndoBtn = null;
    if (list.length === 0) {
      changesBar.classList.remove('visible');
      return;
    }
    const head = document.createElement('div');
    head.className = 'changes-head';

    const summary = document.createElement('span');
    summary.className = undone ? 'changes-summary undone' : 'changes-summary';
    summary.textContent = list.length + ' files changed' + (undone ? ' (Undone)' : '');

    const actions = document.createElement('div');
    actions.className = 'changes-actions';

    const keepBtn = document.createElement('button');
    keepBtn.className = 'changes-keep-btn';
    keepBtn.textContent = 'Keep';
    keepBtn.addEventListener('click', () => {
      changesBar.classList.remove('visible');
      changesBar.textContent = '';
      currentUndoBtn = null;
    });

    const undoBtn = document.createElement('button');
    undoBtn.className = undone ? '' : 'danger';
    undoBtn.setAttribute('data-role', 'undo-btn');
    undoBtn.setAttribute('data-undone', undone ? '1' : '0');
    undoBtn.dataset.role = 'undo-btn';
    undoBtn.dataset.undone = undone ? '1' : '0';
    undoBtn.textContent = undone ? '元に戻しました' : 'Undo';
    undoBtn.disabled = Boolean(undone) || isPrompting;
    undoBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'undoTurnChanges', turnId });
    });
    currentUndoBtn = undoBtn;

    actions.appendChild(keepBtn);
    actions.appendChild(undoBtn);
    head.appendChild(summary);
    head.appendChild(actions);
    changesBar.appendChild(head);

    const fileListEl = document.createElement('div');
    fileListEl.className = 'changes-list';
    for (const f of list) {
      const filePath = f.relPath || f.path || '';
      const row = document.createElement('div');
      row.className = 'change-row';

      const left = document.createElement('div');
      left.className = 'change-row-left';
      const badge = document.createElement('span');
      badge.className = 'change-badge ' + (f.created ? 'badge-add' : 'badge-mod');
      badge.textContent = f.created ? 'A' : 'M';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'change-path';
      nameSpan.textContent = filePath;
      left.appendChild(badge);
      left.appendChild(nameSpan);

      const diffBtn = document.createElement('button');
      diffBtn.className = 'changes-diff-btn';
      diffBtn.textContent = 'Diff';
      diffBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'openTurnDiff', turnId, path: filePath });
      });

      row.appendChild(left);
      row.appendChild(diffBtn);
      fileListEl.appendChild(row);
    }
    changesBar.appendChild(fileListEl);
    changesBar.classList.add('visible');
  }

  function renderHistoryList(items) {
    historyPanel.textContent = '';
    const head = document.createElement('div');
    head.className = 'history-head';
    const title = document.createElement('span');
    title.textContent = 'セッション履歴 (' + (items ? items.length : 0) + ')';
    const closeBtn = document.createElement('button');
    closeBtn.className = 'icon-btn';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => historyPanel.classList.remove('visible'));
    head.appendChild(title);
    head.appendChild(closeBtn);
    historyPanel.appendChild(head);

    const list = Array.isArray(items) ? items : [];
    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted-note';
      empty.textContent = '保存された履歴はまだありません';
      historyPanel.appendChild(empty);
    } else {
      for (const s of list) {
        const row = document.createElement('div');
        row.className = 'history-item';
        const openBtn = document.createElement('button');
        openBtn.className = 'history-item-btn';
        openBtn.textContent = s.title || '(無題のセッション)';
        openBtn.title = (s.agentId || '') + ' · ' + (s.turnCount || 0) + ' turns';
        openBtn.addEventListener('click', () => {
          historyPanel.classList.remove('visible');
          vscode.postMessage({ type: 'reopenSession', localId: s.localId });
        });
        const meta = document.createElement('span');
        meta.className = 'history-meta';
        meta.textContent = (s.agentId || '') + ' (' + (s.turnCount || 0) + ')';
        const delBtn = document.createElement('button');
        delBtn.className = 'icon-btn';
        delBtn.textContent = '×';
        delBtn.title = '削除';
        delBtn.addEventListener('click', () => {
          vscode.postMessage({ type: 'deleteSession', localId: s.localId });
        });
        row.appendChild(openBtn);
        row.appendChild(meta);
        row.appendChild(delBtn);
        historyPanel.appendChild(row);
      }
    }
    historyPanel.classList.add('visible');
  }

  function renderRestoredSession(session, mode) {
    if (!session || typeof session !== 'object') return;
    messagesEl.textContent = '';
    currentAssistantCard = null;
    changesBar.classList.remove('visible');
    if (session.agentId) {
      const opts = agentSelect.options || agentSelect.children || [];
      const hasAgentOption = Array.from(opts).some(
        (opt) => opt && opt.value === session.agentId
      );
      if (hasAgentOption) {
        agentSelect.value = session.agentId;
      }
    }
    if (session.title) {
      statusText.textContent = (baseStatusText ? baseStatusText + ' — ' : '') + session.title;
    }
    const turns = Array.isArray(session.turns) ? session.turns : [];
    for (const t of turns) {
      if (!t) continue;
      if (t.userText || (Array.isArray(t.attachments) && t.attachments.length > 0)) {
        appendSimpleCard('user', 'You', t.userText || '', t.attachments || []);
      }
      if (t.assistantText || t.thoughtText || (Array.isArray(t.tools) && t.tools.length > 0)) {
        const card = document.createElement('div');
        card.className = 'msg assistant';
        const role = document.createElement('div');
        role.className = 'msg-role assistant-head';
        role.textContent = 'Copilot (ACP)';
        card.appendChild(role);
        if (t.thoughtText || (Array.isArray(t.tools) && t.tools.length > 0)) {
          const tl = document.createElement('details');
          tl.className = 'work-timeline';
          const sum = document.createElement('summary');
          sum.className = 'work-summary';
          const toolCount = Array.isArray(t.tools) ? t.tools.length : 0;
          sum.textContent = toolCount > 0
            ? 'Completed ' + toolCount + (toolCount === 1 ? ' step' : ' steps')
            : 'Thinking (completed)';
          const wb = document.createElement('div');
          wb.className = 'work-body';
          if (t.thoughtText) {
            const tb = document.createElement('div');
            tb.className = 'msg-body thought-body';
            tb.textContent = t.thoughtText;
            wb.appendChild(tb);
          }
          if (Array.isArray(t.tools) && t.tools.length > 0) {
            for (const tool of t.tools) {
              const row = document.createElement('div');
              row.className = 'step-item';
              row.textContent = (tool.status === 'failed' ? '✕ ' : '✓ ') + (tool.title || 'Tool');
              wb.appendChild(row);
            }
          }
          tl.appendChild(sum);
          tl.appendChild(wb);
          card.appendChild(tl);
        }
        if (t.assistantText) {
          const body = document.createElement('div');
          body.className = 'msg-body';
          renderRichContent(body, t.assistantText);
          card.appendChild(body);
          const footer = document.createElement('div');
          footer.className = 'msg-footer';
          const copyBtn = document.createElement('button');
          copyBtn.className = 'footer-btn';
          copyBtn.textContent = 'Copy';
          copyBtn.addEventListener('click', () => {
            vscode.postMessage({ type: 'copyText', text: t.assistantText });
          });
          footer.appendChild(copyBtn);
          card.appendChild(footer);
        }
        messagesEl.appendChild(card);
      }
      if (t.errorText) {
        appendSimpleCard('error', 'Error', t.errorText);
      }
      if (t.status === 'interrupted') {
        appendSimpleCard('system', 'Status', '前回の応答は中断されました');
      }
    }
    if (mode === 'local_handoff') {
      appendSimpleCard('system', 'History', 'ローカル履歴を復元しました（次の送信時に文脈を引き継ぎます）');
    } else if (mode === 'native') {
      appendSimpleCard('system', 'History', 'セッションを復元しました');
    }
    syncEmptyState();
    scrollBottom(true);
  }

  function hideInputHints() {
    currentHintItems = [];
    activeHintIndex = -1;
    slashHints.classList.remove('visible');
    slashHints.textContent = '';
  }

  function updateSlashHintHighlight() {
    for (let i = 0; i < currentHintItems.length; i++) {
      const btn = currentHintItems[i].btn;
      if (btn && btn.classList) {
        btn.classList.toggle('active', i === activeHintIndex);
      }
    }
  }

  function resizePromptRows() {
    const lines = String(promptInput.value || '').split('\\n').length;
    const rows = Math.min(6, Math.max(2, lines));
    promptInput.setAttribute('rows', String(rows));
  }

  function renderInputHints() {
    resizePromptRows();
    const val = promptInput.value || '';
    if (val.startsWith('/') && !/\\s/.test(val.slice(1)) && availableCommands.length > 0) {
      const q = val.slice(1).toLowerCase();
      const matches = availableCommands.filter((c) => c.name.toLowerCase().startsWith(q)).slice(0, 8);
      if (matches.length > 0) {
        slashHints.textContent = '';
        currentHintItems = [];
        for (let i = 0; i < matches.length; i++) {
          const cmd = matches[i];
          const btn = document.createElement('button');
          btn.className = 'slash-hint-item' + (i === 0 ? ' active' : '');
          const nameSpan = document.createElement('span');
          nameSpan.textContent = '/' + cmd.name;
          btn.appendChild(nameSpan);
          if (cmd.description) {
            const descSpan = document.createElement('span');
            descSpan.className = 'slash-hint-desc';
            descSpan.textContent = cmd.description;
            btn.appendChild(descSpan);
            btn.title = cmd.description;
          }
          const apply = () => {
            promptInput.value = '/' + cmd.name + ' ';
            promptInput.focus();
            renderInputHints();
          };
          btn.addEventListener('click', apply);
          slashHints.appendChild(btn);
          currentHintItems.push({ btn, apply });
        }
        activeHintIndex = 0;
        slashHints.classList.add('visible');
        return;
      }
    }

    const hashMatch = /(?:^|\\s)(#[a-zA-Z]*)$/.exec(val);
    if (hashMatch) {
      const query = hashMatch[1].toLowerCase();
      const matches = MENTION_KINDS.filter((m) => m.token.startsWith(query));
      if (matches.length > 0) {
        slashHints.textContent = '';
        currentHintItems = [];
        for (let i = 0; i < matches.length; i++) {
          const m = matches[i];
          const btn = document.createElement('button');
          btn.className = 'slash-hint-item' + (i === 0 ? ' active' : '');
          const nameSpan = document.createElement('span');
          nameSpan.textContent = m.token;
          const descSpan = document.createElement('span');
          descSpan.className = 'slash-hint-desc';
          descSpan.textContent = m.desc;
          btn.appendChild(nameSpan);
          btn.appendChild(descSpan);
          btn.title = m.desc;
          const apply = () => {
            promptInput.value = val.slice(0, val.length - hashMatch[1].length);
            promptInput.focus();
            renderInputHints();
            vscode.postMessage({ type: 'pickContext', kind: m.kind });
          };
          btn.addEventListener('click', apply);
          slashHints.appendChild(btn);
          currentHintItems.push({ btn, apply });
        }
        activeHintIndex = 0;
        slashHints.classList.add('visible');
        return;
      }
    }

    hideInputHints();
  }

  function showSetupBanner(title, desc, showInstall, showLogin) {
    setupTitle.textContent = title;
    setupDesc.textContent = desc;
    installBtn.classList.toggle('hidden', !showInstall);
    loginBtn.classList.toggle('hidden', !showLogin);
    setupBanner.classList.add('visible');
  }

  function hideSetupBanner() {
    setupBanner.classList.remove('visible');
  }

  function setPromptingUi(active) {
    isPrompting = active;
    stopBtn.classList.toggle('visible', Boolean(active));
    sendBtn.title = active ? 'キューに追加' : '送信';
    if (currentUndoBtn) {
      currentUndoBtn.disabled = currentUndoBtn.dataset.undone === '1' || active;
    }
  }

  function doSend() {
    const text = promptInput.value;
    if (!text.trim() && chipsEl.children.length === 0) return;
    if (text.trim()) {
      promptHistory.push(text);
      if (promptHistory.length > 50) promptHistory.shift();
    }
    promptHistoryIndex = -1;
    promptDraft = '';
    promptInput.value = '';
    renderInputHints();
    vscode.postMessage({ type: 'sendPrompt', text });
  }

  function sendStarterPrompt(text) {
    promptInput.value = text;
    doSend();
  }

  chipExplainBtn.addEventListener('click', () => sendStarterPrompt('Explain the active file and key logic.'));
  chipFixDiagBtn.addEventListener('click', () => sendStarterPrompt('Fix any diagnostics or errors in the workspace.'));
  chipReviewBtn.addEventListener('click', () => sendStarterPrompt('Review recent changes in this workspace.'));

  promptInput.addEventListener('compositionstart', () => { isComposingIme = true; });
  promptInput.addEventListener('compositionend', () => { isComposingIme = false; });
  promptInput.addEventListener('input', renderInputHints);
  promptInput.addEventListener('keydown', (e) => {
    if (slashHints.classList.contains('visible') && currentHintItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        activeHintIndex = activeHintIndex < 0 ? 0 : (activeHintIndex + 1) % currentHintItems.length;
        updateSlashHintHighlight();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        activeHintIndex = activeHintIndex <= 0 ? currentHintItems.length - 1 : activeHintIndex - 1;
        updateSlashHintHighlight();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideInputHints();
        return;
      }
      if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey && !e.isComposing && !isComposingIme && e.keyCode !== 229) {
        const idx = activeHintIndex >= 0 && activeHintIndex < currentHintItems.length ? activeHintIndex : 0;
        const item = currentHintItems[idx];
        if (item) {
          e.preventDefault();
          item.apply();
          return;
        }
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isComposingIme && e.keyCode !== 229) {
      e.preventDefault();
      doSend();
      return;
    }
    if (e.key === 'ArrowUp' && promptHistory.length > 0) {
      if (promptInput.selectionStart === 0 && promptInput.selectionEnd === 0 && (promptInput.value === '' || promptHistoryIndex !== -1)) {
        e.preventDefault();
        if (promptHistoryIndex === -1) {
          promptDraft = promptInput.value;
          promptHistoryIndex = promptHistory.length - 1;
        } else if (promptHistoryIndex > 0) {
          promptHistoryIndex -= 1;
        }
        promptInput.value = promptHistory[promptHistoryIndex] || '';
        resizePromptRows();
      }
    } else if (e.key === 'ArrowDown' && promptHistoryIndex !== -1) {
      e.preventDefault();
      if (promptHistoryIndex < promptHistory.length - 1) {
        promptHistoryIndex += 1;
        promptInput.value = promptHistory[promptHistoryIndex] || '';
      } else {
        promptHistoryIndex = -1;
        promptInput.value = promptDraft;
      }
      resizePromptRows();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (!activePermission || !permBar.classList.contains('visible')) return;
    if (document.activeElement === promptInput) return;
    if (e.key === 'Enter' && activePermission.firstAllowOptionId) {
      e.preventDefault();
      const p = activePermission;
      activePermission = null;
      permBar.classList.remove('visible');
      vscode.postMessage({ type: 'permissionDecision', permId: p.permId, optionId: p.firstAllowOptionId });
    } else if (e.key === 'Escape') {
      e.preventDefault();
      const p = activePermission;
      activePermission = null;
      permBar.classList.remove('visible');
      vscode.postMessage({ type: 'permissionDecision', permId: p.permId, optionId: null });
    }
  });

  agentSelect.addEventListener('change', () => {
    hideSetupBanner();
    vscode.postMessage({ type: 'selectAgent', agentId: agentSelect.value });
  });
  permSelect.addEventListener('change', () => {
    applyPermissionModeUi(permSelect.value);
    vscode.postMessage({ type: 'setPermissionMode', mode: permSelect.value, persist: true });
  });
  modeSelect.addEventListener('change', () => {
    if (!modeSelect.value) return;
    vscode.postMessage({ type: 'setMode', modeId: modeSelect.value });
  });
  modelSelect.addEventListener('change', () => {
    if (!primaryModelConfigId) return;
    vscode.postMessage({
      type: 'setConfigOption',
      configId: primaryModelConfigId,
      value: modelSelect.value,
      optionType: 'select',
    });
  });
  connectBtn.addEventListener('click', () => {
    hideSetupBanner();
    vscode.postMessage({ type: 'connect' });
  });
  newBtn.addEventListener('click', () => {
    hideSetupBanner();
    historyPanel.classList.remove('visible');
    changesBar.classList.remove('visible');
    vscode.postMessage({ type: 'newSession' });
  });
  historyBtn.addEventListener('click', () => {
    if (historyPanel.classList.contains('visible')) {
      historyPanel.classList.remove('visible');
      return;
    }
    vscode.postMessage({ type: 'listHistory' });
  });
  settingsBtn.addEventListener('click', () => {
    configBar.classList.toggle('visible');
  });
  implicitChip.addEventListener('click', () => {
    vscode.postMessage({ type: 'toggleImplicitContext' });
  });
  attachBtn.addEventListener('click', () => vscode.postMessage({ type: 'pickContext' }));
  sendBtn.addEventListener('click', doSend);
  stopBtn.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  installBtn.addEventListener('click', () => vscode.postMessage({ type: 'runInstall' }));
  loginBtn.addEventListener('click', () => vscode.postMessage({ type: 'runLogin' }));
  recheckBtn.addEventListener('click', () => {
    hideSetupBanner();
    vscode.postMessage({ type: 'refreshAgents' });
    vscode.postMessage({ type: 'connect' });
  });

  function normPermKind(k) {
    return typeof k === 'string' ? k.trim().toLowerCase().replace(/-/g, '_') : '';
  }

  function findSafeAllowOption(opts) {
    const list = Array.isArray(opts) ? opts.filter((o) => o && o.optionId) : [];
    const byKind = (target) => list.find((o) => normPermKind(o.kind) === target);
    const byAbsentKindId = (target) => list.find((o) => !normPermKind(o.kind) && normPermKind(o.optionId) === target);
    return (
      byKind('allow_once') ||
      byAbsentKindId('allow_once') ||
      byKind('allow_always') ||
      byAbsentKindId('allow_always') ||
      byKind('allow') ||
      byAbsentKindId('allow') ||
      list.find((o) => {
        const nk = normPermKind(o.kind);
        if (nk && /^(?:reject|deny|cancel|abort)/.test(nk)) return false;
        const txt = String(o.optionId || '') + ' ' + String(o.name || '');
        if (/\\b(?:reject|deny|cancel|abort|no)\\b/i.test(txt)) return false;
        if (nk && nk.startsWith('allow')) return true;
        return /\\b(?:allow(?:[_-](?:once|always))?|approve|yes|accept|proceed|confirm|run)\\b/i.test(txt);
      }) ||
      null
    );
  }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'bootstrap': {
        agentsCache = msg.agents || [];
        agentSelect.textContent = '';
        for (const a of agentsCache) {
          const opt = document.createElement('option');
          opt.value = a.id;
          opt.textContent = (a.installed ? '● ' : '○ ') + a.label;
          if (a.id === msg.activeAgentId) opt.selected = true;
          agentSelect.appendChild(opt);
        }
        applyPermissionModeUi(msg.permissionMode || 'ask');
        availableCommands = msg.commands || [];
        renderModes(msg.modes || null);
        renderConfigOptions(msg.configOptions || []);
        renderAttachments(msg.attachments || []);
        renderImplicitContext(msg.implicitContextEnabled !== false, msg.implicitContext || null);
        renderQueue(msg.queue || []);
        const current = agentsCache.find((a) => a.id === msg.activeAgentId);
        if (msg.connected) {
          hideSetupBanner();
          const titleSuffix = msg.sessionTitle ? ' — ' + msg.sessionTitle : '';
          setStatus('connected', (current ? current.label : msg.activeAgentId) + titleSuffix);
        } else if (current && !current.installed) {
          setStatus('', current.command + ' 未導入');
          showSetupBanner(
            current.label + ' が未導入です',
            'コマンド "' + current.command + '" が見つかりません。下のボタンからターミナルで自動導入＆ログインできます。',
            Boolean(current.installCommand),
            Boolean(current.loginCommand)
          );
        } else {
          hideSetupBanner();
          setStatus('', (current ? current.label : 'ACP') + (msg.sessionTitle ? ' — ' + msg.sessionTitle : ''));
        }
        if (msg.restoredSession && messagesEl.children.length === 0) {
          renderRestoredSession(msg.restoredSession, '');
        }
        syncEmptyState();
        break;
      }
      case 'permissionMode':
        applyPermissionModeUi(msg.mode || 'ask');
        break;
      case 'modes':
        renderModes(msg.modes || null);
        break;
      case 'implicitContext':
        renderImplicitContext(msg.enabled !== false, msg.context || null);
        break;
      case 'queue':
        renderQueue(msg.items || []);
        break;
      case 'turnChanges':
        renderTurnChanges(msg.turnId, msg.files || [], Boolean(msg.undone));
        break;
      case 'historyList':
        renderHistoryList(msg.items || []);
        break;
      case 'sessionRestored':
        renderRestoredSession(msg.session, msg.mode || '');
        break;
      case 'prefillPrompt':
        promptInput.value = msg.text || '';
        promptInput.focus();
        renderInputHints();
        break;
      case 'configOptions':
        renderConfigOptions(msg.items || []);
        break;
      case 'status':
        setStatus(msg.state, msg.message);
        if (msg.state === 'connected') hideSetupBanner();
        break;
      case 'needsSetup':
        setStatus('', msg.command + ' 未導入');
        showSetupBanner(
          msg.label + ' が未導入です',
          '下のボタンからターミナルで導入・ログイン後、「再検出して接続」を押してください。',
          Boolean(msg.installCommand),
          Boolean(msg.loginCommand)
        );
        break;
      case 'needsLogin':
        showSetupBanner(
          msg.label + ' のログインが必要です',
          msg.detail || 'ターミナルで認証を完了した後、「再検出して接続」を押してください。',
          false,
          true
        );
        break;
      case 'cleared':
        messagesEl.textContent = '';
        currentAssistantCard = null;
        changesBar.classList.remove('visible');
        setPromptingUi(false);
        syncEmptyState();
        break;
      case 'attachments':
        renderAttachments(msg.items || []);
        break;
      case 'turnStart': {
        currentAssistantCard = null;
        appendSimpleCard('user', 'You', msg.userText || '', msg.attachments || []);
        setPromptingUi(true);
        ensureAssistantCard();
        scrollBottom(true);
        break;
      }
      case 'sessionUpdate': {
        const u = msg.update;
        if (!u) break;
        if (u.sessionUpdate === 'agent_message_chunk' && u.content) {
          const textChunk = u.content.text || (u.content.resource && u.content.resource.text) || '';
          if (textChunk) {
            const card = ensureAssistantCard();
            setThinkingIndicator('');
            card.workTimeline.open = false;
            currentTextBuf += textChunk;
            card.textBuf = currentTextBuf;
            renderRichContent(card.body, currentTextBuf);
            card.footer.classList.remove('hidden');
            scrollBottom(false);
          }
        } else if (u.sessionUpdate === 'agent_thought_chunk' && u.content && u.content.text) {
          const card = ensureAssistantCard();
          setThinkingIndicator('Thinking...');
          currentThoughtBuf += u.content.text;
          card.workTimeline.classList.remove('hidden');
          card.thoughtSection.classList.remove('hidden');
          card.thoughtBody.textContent = currentThoughtBuf;
          updateWorkSummaryText(card, false);
          scrollBottom(false);
        } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
          upsertToolCall(u);
        } else if (u.sessionUpdate === 'plan' && Array.isArray(u.entries)) {
          const lines = u.entries.map((e) => '[' + (e.status || 'pending') + '] ' + (e.content || '')).join('\\n');
          appendSimpleCard('system', 'Plan', lines);
        } else if (u.sessionUpdate === 'available_commands_update' && Array.isArray(u.availableCommands)) {
          availableCommands = u.availableCommands;
          renderInputHints();
        } else if (u.sessionUpdate === 'config_option_update' && Array.isArray(u.configOptions)) {
          renderConfigOptions(u.configOptions);
        } else if (u.sessionUpdate === 'current_mode_update') {
          const nextMode = u.currentModeId !== undefined ? u.currentModeId : u.modeId;
          if (nextMode !== undefined && nextMode !== null) {
            modeSelect.value = String(nextMode);
          }
        } else if (u.sessionUpdate === 'session_info_update' && u.title) {
          statusText.textContent = (baseStatusText ? baseStatusText + ' — ' : '') + u.title;
        }
        break;
      }
      case 'turnEnd':
        collapseActivePills();
        if (currentAssistantCard && currentTextBuf) {
          currentAssistantCard.footer.classList.remove('hidden');
        }
        currentAssistantCard = null;
        setPromptingUi(false);
        if (msg.stopReason && msg.stopReason !== 'end_turn') {
          appendSimpleCard('system', 'Status', '停止理由: ' + msg.stopReason);
        }
        break;
      case 'turnError':
        collapseActivePills();
        currentAssistantCard = null;
        setPromptingUi(false);
        appendSimpleCard('error', 'Error', msg.message || '不明なエラー');
        break;
      case 'error':
        appendSimpleCard('error', 'Error', msg.message || 'エラー');
        break;
      case 'permissionRequest': {
        if (permHeader.parentNode !== permBar) permBar.appendChild(permHeader);
        if (permTitle.parentNode !== permHeader) permHeader.appendChild(permTitle);
        if (permKind.parentNode !== permHeader) permHeader.appendChild(permKind);
        if (permReason.parentNode !== permBar) permBar.appendChild(permReason);
        if (permInput.parentNode !== permBar) permBar.appendChild(permInput);
        if (permActions.parentNode !== permBar) permBar.appendChild(permActions);

        permTitle.textContent = '権限承認: ' + (msg.title || 'ツール実行');
        if (msg.kind) {
          permKind.textContent = msg.kind;
          permKind.classList.remove('hidden');
        } else {
          permKind.textContent = '';
          permKind.classList.add('hidden');
        }
        const reasonText = msg.autoReasonLabel || msg.autoReason || '';
        if (reasonText) {
          permReason.textContent = reasonText;
          permReason.classList.remove('hidden');
        } else {
          permReason.textContent = '';
          permReason.classList.add('hidden');
        }
        permInput.textContent = msg.rawInput || '(詳細パラメータなし)';
        permInput.classList.toggle('hidden', !msg.rawInput);
        permActions.textContent = '';
        const opts = Array.isArray(msg.options) ? msg.options : [];
        const firstAllow = findSafeAllowOption(opts);
        activePermission = {
          permId: msg.permId,
          firstAllowOptionId: firstAllow ? firstAllow.optionId : null,
        };
        for (const opt of opts) {
          const btn = document.createElement('button');
          btn.textContent = opt.name;
          const nk = normPermKind(opt.kind);
          if (nk.startsWith('allow')) btn.className = 'primary';
          else if (/^(?:reject|deny|cancel|abort)/.test(nk)) btn.className = 'danger';
          btn.addEventListener('click', () => {
            activePermission = null;
            permBar.classList.remove('visible');
            vscode.postMessage({ type: 'permissionDecision', permId: msg.permId, optionId: opt.optionId });
          });
          permActions.appendChild(btn);
        }
        if (permSelect.value === 'ask' && firstAllow) {
          const autoBtn = document.createElement('button');
          autoBtn.textContent = 'このセッションは Auto';
          autoBtn.addEventListener('click', () => {
            activePermission = null;
            permBar.classList.remove('visible');
            vscode.postMessage({
              type: 'switchToAutoSession',
              permId: msg.permId,
              optionId: firstAllow.optionId,
            });
          });
          permActions.appendChild(autoBtn);
        }
        if ((permSelect.value === 'ask' || permSelect.value === 'auto') && firstAllow) {
          const bypassBtn = document.createElement('button');
          bypassBtn.textContent = 'コマンドも自動承認 (このセッション)';
          bypassBtn.addEventListener('click', () => {
            activePermission = null;
            permBar.classList.remove('visible');
            vscode.postMessage({
              type: 'switchToAllowAllSession',
              permId: msg.permId,
              optionId: firstAllow.optionId,
            });
          });
          permActions.appendChild(bypassBtn);
        }
        const cancelBtn = document.createElement('button');
        cancelBtn.textContent = 'キャンセル';
        cancelBtn.addEventListener('click', () => {
          activePermission = null;
          permBar.classList.remove('visible');
          vscode.postMessage({ type: 'permissionDecision', permId: msg.permId, optionId: null });
        });
        permActions.appendChild(cancelBtn);
        permBar.classList.add('visible');
        break;
      }
      case 'clearPermissions':
        activePermission = null;
        permBar.classList.remove('visible');
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
  }
}

module.exports = {
  AcpChatViewProvider,
  AcpSessionStore,
  getApplicationSetting,
  normalizePromptIdleTimeoutMs,
  getConfiguredPromptIdleTimeoutMs,
  getConfiguredAgents,
  normalizePermissionOptionKind,
  selectAllowOptionForMode,
  formatAutoFallbackReason,
  redactSensitiveText,
  redactErrorMessage,
};
