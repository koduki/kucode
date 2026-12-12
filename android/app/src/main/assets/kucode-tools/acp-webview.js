'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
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
  extractToolCandidatePaths,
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
    case 'overlapping_session_edit':
      return `別セッションが編集中のファイルのため手動承認が必要です (${code})`;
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

function readFileTextNoFollow(safePath) {
  const nofollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  let fd = null;
  try {
    fd = fs.openSync(safePath, fs.constants.O_RDONLY | nofollowFlag);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    return fs.readFileSync(fd, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    if (err && (err.code === 'ELOOP' || err.code === 'ENOTDIR')) {
      throw new Error('シンボリックリンクへの操作は安全のため拒否しました: ' + redactSensitiveText(safePath));
    }
    throw err;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (_) {}
    }
  }
}

function writeFileTextNoFollow(safePath, content) {
  fs.mkdirSync(path.dirname(safePath), { recursive: true });
  const nofollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  let fd = null;
  try {
    fd = fs.openSync(
      safePath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | nofollowFlag,
      0o666
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error('通常ファイル以外への書き込みは安全のため拒否しました: ' + redactSensitiveText(safePath));
    }
    fs.writeFileSync(fd, content, 'utf8');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (_) {}
    }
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
    const rel = redactSensitiveText(String(f.relPath || f.path || ''));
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
      errorText: redactSensitiveText(t.errorText || t.error || ''),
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
    const out = {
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
    if (r.forkedFromLocalId) {
      out.forkedFromLocalId = redactSensitiveText(String(r.forkedFromLocalId));
    }
    if (r.handoffFromLocalId) {
      out.handoffFromLocalId = redactSensitiveText(String(r.handoffFromLocalId));
    }
    if (r.handoffFromAgentId) {
      out.handoffFromAgentId = redactSensitiveText(String(r.handoffFromAgentId));
    }
    if (r.unread === true) {
      out.unread = true;
    }
    return out;
  }

  _load() {
    let rawData = null;
    try {
      if (this.storageFilePath) {
        let stat = null;
        try {
          stat = fs.lstatSync(this.storageFilePath);
        } catch (err) {
          if (!err || err.code !== 'ENOENT') throw err;
        }
        if (stat && !stat.isSymbolicLink() && stat.isFile()) {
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
            fs.unlinkSync(tmpPath);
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

const MUTATING_TOOL_KINDS = new Set(['edit', 'move']);
const ACTIVE_CONFLICT_STATES = new Set(['running', 'awaiting_approval', 'completed_unread']);

function isWorkspaceTrusted() {
  return !vscode.workspace || vscode.workspace.isTrusted !== false;
}

function resolveCanonicalRelPath(workspaceRoot, safePath) {
  try {
    const canonicalRoot = fs.realpathSync(workspaceRoot);
    return path.relative(canonicalRoot, safePath).replace(/\\/g, '/');
  } catch (_) {
    return path.relative(workspaceRoot || '/workspace', safePath).replace(/\\/g, '/');
  }
}

class AcpSessionManager extends EventEmitter {
  constructor(options) {
    super();
    const opts = options && typeof options === 'object' ? options : {};
    this.reportHostEvent = opts.reportHostEvent || (() => {});
    this.reportHostSpan = opts.reportHostSpan || null;
    this.writeHostClipboard = opts.writeHostClipboard || null;
    this.extensionVersion = (options && options.extensionVersion) || '0.13.1';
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

    this.sessionStore =
      opts.sessionStore ||
      new AcpSessionStore({
        storageFilePath,
        workspaceState,
        workspaceRoot: wsRoot,
      });

    this._sessions = new Map();
    this._pathLocks = new Map();
    this._pathWriteHistory = new Map();
    this._pathEvictedActiveRev = new Map();
    this._nextWriteRev = 1;
    this._pendingPermissions = new Map();
    this._remoteSessionsCache = new Map();
    this._focusedSessionId = null;
    this._sidebarVisible = false;
    this._missionControlVisible = false;
    this._missionControlPaneIds = [];
    this._nextPermSeq = 1;
    this._nextTurnGen = 1;
    this._nextQueueSeq = 1;
    this._disposed = false;
  }

  _getDefaultAgentId() {
    const cfg = vscode.workspace && typeof vscode.workspace.getConfiguration === 'function'
      ? vscode.workspace.getConfiguration('kucode')
      : null;
    return getApplicationSetting(cfg, 'acp.defaultAgent', 'antigravity') || 'antigravity';
  }

  _getDefaultPermissionMode() {
    const cfg = vscode.workspace && typeof vscode.workspace.getConfiguration === 'function'
      ? vscode.workspace.getConfiguration('kucode')
      : null;
    return normalizePermissionMode(getApplicationSetting(cfg, 'acp.permissionMode', 'ask'));
  }

  getMaxConcurrentSessions() {
    const cfg = vscode.workspace && typeof vscode.workspace.getConfiguration === 'function'
      ? vscode.workspace.getConfiguration('kucode')
      : null;
    const raw = getApplicationSetting(cfg, 'acp.maxConcurrentSessions', 4);
    if (raw === null || raw === '' || typeof raw === 'boolean') return 4;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return 4;
    return Math.min(8, Math.max(1, Math.trunc(parsed)));
  }

  // Level 3 of Lock DAG: per-canonical-safePath FIFO async write mutex
  async withPathWriteLock(safePath, fn) {
    const key = String(safePath || '');
    const prev = this._pathLocks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this._pathLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._pathLocks.get(key) === chained) {
        this._pathLocks.delete(key);
      }
    }
  }

  _createSessionRecord(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const now = Date.now();
    const localId = opts.localId
      ? String(opts.localId)
      : 'sess-' + now + '-' + crypto.randomBytes(4).toString('hex');
    const wsRoot = opts.workspaceRoot || getWorkspaceRoot();
    const turns = Array.isArray(opts.turns)
      ? opts.turns.map((t) => this.sessionStore._sanitizeTurn(t, false))
      : [];
    return {
      localId,
      remoteSessionId: opts.remoteSessionId ? String(opts.remoteSessionId) : null,
      agentId: String(opts.agentId || this._getDefaultAgentId()),
      workspaceRoot: wsRoot,
      title: redactSensitiveText(opts.title || ''),
      createdAt: Number(opts.createdAt) || now,
      updatedAt: Number(opts.updatedAt) || now,
      lastInteractionAt: Number(opts.lastInteractionAt) || now,
      state: opts.unread ? 'completed_unread' : 'disconnected',
      unread: Boolean(opts.unread),
      client: null,
      slotReserved: false,
      _slotGen: 0,
      _evicting: false,
      _evictPromise: null,
      _connectPromise: null,
      _connectResumeId: '',
      _autoPlaceholder: Boolean(opts._autoPlaceholder),
      permissionMode: opts.permissionMode
        ? normalizePermissionMode(opts.permissionMode)
        : this._getDefaultPermissionMode(),
      isPrompting: false,
      _turnCancelled: false,
      sessionGen: 0,
      activeTurnId: null,
      activeTurnRecord: null,
      turns,
      turnSnapshots: new Map(),
      toolCallMetadataCache: new Map(),
      evictedUnsafeToolCallIds: new Set(),
      evictedUnsafeOverflow: false,
      promptQueue: [],
      pendingAttachments: Array.isArray(opts.pendingAttachments) ? [...opts.pendingAttachments] : [],
      pendingHandoffContext: opts.pendingHandoffContext ? redactSensitiveText(opts.pendingHandoffContext) : '',
      prefillPrompt: opts.prefillPrompt ? redactSensitiveText(opts.prefillPrompt) : '',
      draftText: opts.draftText ? redactSensitiveText(opts.draftText) : '',
      implicitContextEnabled: opts.implicitContextEnabled !== undefined ? Boolean(opts.implicitContextEnabled) : true,
      implicitContext: null,
      modes: null,
      configOptions: [],
      availableCommands: [],
      liveActivity: '',
      lastError: '',
      writtenPaths: new Set(),
      activeMutatingPaths: new Set(),
      overlapFiles: [],
      forkedFromLocalId: opts.forkedFromLocalId ? redactSensitiveText(String(opts.forkedFromLocalId)) : undefined,
      handoffFromLocalId: opts.handoffFromLocalId ? redactSensitiveText(String(opts.handoffFromLocalId)) : undefined,
      handoffFromAgentId: opts.handoffFromAgentId ? redactSensitiveText(String(opts.handoffFromAgentId)) : undefined,
    };
  }

  _getOrHydrateSession(localId) {
    if (!localId) return null;
    const id = String(localId);
    let session = this._sessions.get(id);
    if (session) return session;
    const stored = this.sessionStore.getSession(id);
    if (stored) {
      session = this._createSessionRecord({ ...stored, localId: stored.localId });
      this._sessions.set(id, session);
      return session;
    }
    return null;
  }

  _persistSession(session) {
    if (!session || !session.localId) return;
    const existing = this.sessionStore.getSession(session.localId);
    const now = Date.now();
    const record = {
      localId: session.localId,
      remoteSessionId:
        session.remoteSessionId ||
        (session.client ? session.client.sessionId : null) ||
        (existing && existing.remoteSessionId) ||
        null,
      agentId: session.agentId,
      workspaceRoot: session.workspaceRoot || getWorkspaceRoot(),
      title: session.title || (existing && existing.title) || '',
      createdAt: session.createdAt || (existing && existing.createdAt) || now,
      updatedAt: now,
      turns: session.turns,
      unread: Boolean(session.unread || session.state === 'completed_unread'),
    };
    if (session.forkedFromLocalId) record.forkedFromLocalId = session.forkedFromLocalId;
    if (session.handoffFromLocalId) record.handoffFromLocalId = session.handoffFromLocalId;
    if (session.handoffFromAgentId) record.handoffFromAgentId = session.handoffFromAgentId;
    this.sessionStore.upsertSession(record);
  }

  isSessionVisibleInUi(localId) {
    const id = String(localId || '');
    if (!id) return false;
    if (this._sidebarVisible && this._focusedSessionId === id) return true;
    if (this._missionControlVisible && this._missionControlPaneIds.includes(id)) return true;
    return false;
  }

  _hasPendingPermissionForSession(localId) {
    for (const p of this._pendingPermissions.values()) {
      if (p.localId === localId) return true;
    }
    return false;
  }

  _isSessionProtectedFromEviction(session) {
    if (!session) return true;
    if (session.state === 'running' || session.state === 'awaiting_approval' || session.state === 'connecting') {
      return true;
    }
    if (session.isPrompting) return true;
    if (Array.isArray(session.promptQueue) && session.promptQueue.length > 0) return true;
    if (this._hasPendingPermissionForSession(session.localId)) return true;
    if (this._sidebarVisible && this._focusedSessionId === session.localId) return true;
    if (this._missionControlVisible && this._missionControlPaneIds.includes(session.localId)) return true;
    return false;
  }

  _countOccupiedSlots(excludeIds = new Set()) {
    let count = 0;
    for (const s of this._sessions.values()) {
      if (excludeIds.has(s.localId)) continue;
      if (s._evicting) continue;
      if (s.slotReserved || s.client !== null) {
        count += 1;
      }
    }
    return count;
  }

  _getEvictableSessions(excludeIds = new Set()) {
    const primary = [];
    const errorFallback = [];
    for (const s of this._sessions.values()) {
      if (excludeIds.has(s.localId)) continue;
      if (s._evicting || s.client === null) continue;
      if (this._isSessionProtectedFromEviction(s)) continue;
      if (s.state === 'idle' || s.state === 'completed_unread') {
        primary.push(s);
      } else if (s.state === 'error') {
        errorFallback.push(s);
      }
    }
    const sortByOldest = (a, b) =>
      (a.lastInteractionAt - b.lastInteractionAt) ||
      (a.updatedAt - b.updatedAt) ||
      (a.createdAt - b.createdAt);
    primary.sort(sortByOldest);
    errorFallback.sort(sortByOldest);
    return [...primary, ...errorFallback];
  }

  async _evictSession(session) {
    if (!session) return;
    if (session._evictPromise) {
      return await session._evictPromise;
    }
    const evictGen = ++session.sessionGen;
    session._evicting = true;
    const wasUnread = session.state === 'completed_unread' || Boolean(session.unread);
    session.unread = wasUnread;
    const oldClient = session.client;
    session.client = null;
    session.slotReserved = false;
    session._slotGen = 0;
    this._cancelPendingPermissionsForSession(session.localId);

    if (session.turns.length > 0 || session.title || wasUnread) {
      this._persistSession(session);
    }

    const myEvictPromise = (async () => {
      try {
        try {
          await this.sessionStore.flush();
        } catch (_) {}

        if (oldClient) {
          try {
            if (
              oldClient.connected &&
              oldClient.sessionId &&
              typeof oldClient.supportsCloseSession === 'function' &&
              oldClient.supportsCloseSession()
            ) {
              await Promise.race([
                oldClient.closeSession(oldClient.sessionId).catch(() => {}),
                new Promise((r) => setTimeout(r, 1500)),
              ]);
            }
          } catch (_) {}
          await oldClient.dispose().catch(() => {});
        }

        if (evictGen === session.sessionGen && !this._disposed) {
          session.modes = null;
          session.configOptions = [];
          session.availableCommands = [];
          this._clearToolCallMetaCache(session);
          session.activeMutatingPaths.clear();
          if (!wasUnread) {
            session.writtenPaths.clear();
          }
          session.state = wasUnread ? 'completed_unread' : 'disconnected';
          session.liveActivity = '';
          this._recomputeOverlaps();
          if (session.turns.length > 0 || wasUnread) {
            this._persistSession(session);
          }
          this.emit('modes', { localId: session.localId, modes: null });
          this.emit('configOptions', { localId: session.localId, items: [] });
          this.emit('status', { localId: session.localId, state: 'disconnected', message: 'ハイバネートされました' });
          this.emitFleetChanged();
        }
      } finally {
        if (session._evictPromise === myEvictPromise) {
          session._evicting = false;
          session._evictPromise = null;
        }
      }
    })();

    session._evictPromise = myEvictPromise;
    return await myEvictPromise;
  }

  _reservePoolSlotForSession(session, opts = {}) {
    if (!session) return Promise.resolve();
    if (session.slotReserved || session.client !== null) {
      return Promise.resolve();
    }
    const maxSlots = this.getMaxConcurrentSessions();
    const exclude = new Set([session.localId]);
    const occupied = this._countOccupiedSlots(exclude);
    const neededEvictions = Math.max(0, occupied + 1 - maxSlots);
    const evictables = this._getEvictableSessions(exclude);
    if (neededEvictions > 0 && evictables.length < neededEvictions) {
      const err = new Error(`Concurrent ACP session limit (${maxSlots}) exceeded; all active slots are busy or visible.`);
      err.code = 'POOL_CAPACITY_EXCEEDED';
      throw err;
    }
    const slotGen = opts && opts.slotGen !== undefined ? opts.slotGen : session.sessionGen;
    session.slotReserved = true;
    session._slotGen = slotGen;
    if (neededEvictions > 0) {
      const victims = evictables.slice(0, neededEvictions);
      return Promise.all(victims.map((victim) => this._evictSession(victim)));
    }
    return Promise.resolve();
  }

  _recomputeOverlaps() {
    const wsRoot = getWorkspaceRoot();
    let canonicalRoot = wsRoot;
    try {
      canonicalRoot = fs.realpathSync(wsRoot);
    } catch (_) {}

    const claimsByPath = new Map();
    for (const s of this._sessions.values()) {
      const relevant =
        ACTIVE_CONFLICT_STATES.has(s.state) ||
        s.isPrompting ||
        s.activeMutatingPaths.size > 0 ||
        (s.writtenPaths.size > 0 && s.client !== null);
      if (!relevant) continue;
      for (const sp of s.writtenPaths) {
        if (!claimsByPath.has(sp)) claimsByPath.set(sp, new Set());
        claimsByPath.get(sp).add(s.localId);
      }
      for (const sp of s.activeMutatingPaths) {
        if (!claimsByPath.has(sp)) claimsByPath.set(sp, new Set());
        claimsByPath.get(sp).add(s.localId);
      }
    }

    for (const s of this._sessions.values()) {
      const nextOverlap = [];
      for (const [sp, owners] of claimsByPath.entries()) {
        if (owners.size > 1 && owners.has(s.localId)) {
          const rel = path.relative(canonicalRoot, sp).replace(/\\/g, '/');
          nextOverlap.push(redactSensitiveText(rel || sp));
        }
      }
      nextOverlap.sort();
      s.overlapFiles = nextOverlap;
    }
  }

  _findOverlappingActiveSessions(safePaths, excludeLocalId) {
    const conflicts = [];
    for (const s of this._sessions.values()) {
      if (s.localId === excludeLocalId) continue;
      if (!ACTIVE_CONFLICT_STATES.has(s.state) && !s.isPrompting) continue;
      for (const sp of safePaths) {
        if (s.writtenPaths.has(sp) || s.activeMutatingPaths.has(sp)) {
          conflicts.push({ session: s, safePath: sp });
        }
      }
    }
    return conflicts;
  }

  _clearToolCallMetaCache(session) {
    if (!session) return;
    session.toolCallMetadataCache.clear();
    session.evictedUnsafeToolCallIds.clear();
    session.evictedUnsafeOverflow = false;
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

  _getCachedToolCallMeta(localId, toolCallId) {
    const session = typeof localId === 'object' ? localId : this._sessions.get(String(localId || ''));
    if (!session || !toolCallId) return null;
    const key = String(toolCallId);
    if (!session.toolCallMetadataCache.has(key)) return null;
    const val = session.toolCallMetadataCache.get(key);
    session.toolCallMetadataCache.delete(key);
    session.toolCallMetadataCache.set(key, val);
    return val;
  }

  _setCachedToolCallMeta(localId, toolCallId, meta) {
    const session = typeof localId === 'object' ? localId : this._sessions.get(String(localId || ''));
    if (!session || !toolCallId || !meta || typeof meta !== 'object') return;
    const key = String(toolCallId);
    if (session.toolCallMetadataCache.has(key)) {
      session.toolCallMetadataCache.delete(key);
    }
    session.toolCallMetadataCache.set(key, meta);
    while (session.toolCallMetadataCache.size > MAX_TOOL_CALL_CACHE) {
      const oldestKey = session.toolCallMetadataCache.keys().next().value;
      if (oldestKey === undefined) break;
      const evictedMeta = session.toolCallMetadataCache.get(oldestKey);
      session.toolCallMetadataCache.delete(oldestKey);
      if (this._isUnsafeToolCallMeta(evictedMeta)) {
        if (session.evictedUnsafeToolCallIds.size < MAX_EVICTED_UNSAFE_IDS) {
          session.evictedUnsafeToolCallIds.add(oldestKey);
        } else {
          session.evictedUnsafeOverflow = true;
        }
      }
    }
  }

  async createSession(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const session = this._createSessionRecord(opts);
    this._sessions.set(session.localId, session);
    if (session.turns.length > 0 || session.forkedFromLocalId || session.handoffFromLocalId) {
      this._persistSession(session);
    }
    if (opts.focus === true) {
      await this.setSidebarFocus(session.localId, this._sidebarVisible);
    } else {
      this.emitFleetChanged();
    }
    return this.getSessionSnapshot(session.localId);
  }

  async connectSession(localId, connectOpts = {}) {
    if (!isWorkspaceTrusted()) {
      throw new Error('Trust this workspace before starting an ACP agent.');
    }
    const session = this._getOrHydrateSession(localId);
    if (!session) {
      throw new Error('セッションが見つかりません: ' + localId);
    }
    const opts = connectOpts && typeof connectOpts === 'object' ? connectOpts : {};

    if (opts.expectedGen !== undefined && opts.expectedGen !== session.sessionGen) {
      if (opts.slotPreReserved && session._slotGen === opts.expectedGen) {
        session.slotReserved = false;
        session._slotGen = 0;
      }
      return null;
    }

    if (session.client && session.client.connected && !opts.forceReconnect) {
      return session.client;
    }

    if (session._connectPromise && !opts.forceReconnect) {
      const res = await session._connectPromise;
      if (res && res.error) {
        if (opts.rethrowOnError || res.forceRethrow) {
          throw res.error;
        }
        return null;
      }
      return res ? res.client : null;
    }

    const agents = getConfiguredAgents();
    const spec = agents[session.agentId];
    if (!spec) {
      if (
        opts.slotPreReserved &&
        session._slotGen === (opts.expectedGen !== undefined ? opts.expectedGen : session.sessionGen)
      ) {
        session.slotReserved = false;
        session._slotGen = 0;
      }
      throw new Error('エージェント設定が見つかりません: ' + session.agentId);
    }

    const resolved = resolveExecutableOnPath(spec.command, spec.env && spec.env.PATH, process.env.HOME);
    if (!resolved) {
      if (
        opts.slotPreReserved &&
        session._slotGen === (opts.expectedGen !== undefined ? opts.expectedGen : session.sessionGen)
      ) {
        session.slotReserved = false;
        session._slotGen = 0;
      }
      this.emit('needsSetup', {
        localId: session.localId,
        agentId: spec.id,
        label: spec.label,
        command: spec.command,
        installCommand: spec.installCommand || '',
        loginCommand: spec.loginCommand || '',
      });
      return null;
    }

    const wasConnected = Boolean(session.client && session.client.connected);
    const explicitResumeProvided = Object.prototype.hasOwnProperty.call(opts, 'resumeSessionId');
    const autoRestoreRemote = !opts.freshSession && !(opts.forceReconnect && wasConnected);
    const resumeId = explicitResumeProvided
      ? (opts.resumeSessionId ? String(opts.resumeSessionId) : '')
      : (autoRestoreRemote && session.remoteSessionId ? String(session.remoteSessionId) : '');
    const fallbackToNew = opts.fallbackToNew !== undefined
      ? Boolean(opts.fallbackToNew)
      : !explicitResumeProvided;

    let prevDisconnectPromise = null;
    if (opts.forceReconnect && (session.client || session.slotReserved || session._connectPromise)) {
      prevDisconnectPromise = this.disconnectSession(session.localId, {
        preservePrompting: Boolean(opts.preservePrompting),
      });
    }

    const myGen = opts.expectedGen !== undefined && !prevDisconnectPromise
      ? opts.expectedGen
      : ++session.sessionGen;
    if (opts.slotPreReserved && session.slotReserved) {
      session._slotGen = myGen;
    }
    session._connectResumeId = resumeId;

    let syncVictimEvictionPromise = null;
    if (!opts.slotPreReserved && !prevDisconnectPromise && !session._evictPromise) {
      syncVictimEvictionPromise = this._reservePoolSlotForSession(session, { slotGen: myGen });
      session._autoPlaceholder = false;
      session.state = 'connecting';
      session.lastError = '';
      session.lastInteractionAt = Date.now();
      this.emit('status', { localId: session.localId, state: 'connecting', message: `${spec.label} へ接続中...` });
      this.emitFleetChanged();
    } else if (opts.slotPreReserved) {
      session._autoPlaceholder = false;
      session.state = 'connecting';
      session.lastError = '';
      session.lastInteractionAt = Date.now();
      this.emit('status', { localId: session.localId, state: 'connecting', message: `${spec.label} へ接続中...` });
      this.emitFleetChanged();
    }

    const runConnect = (async () => {
      let client = null;
      try {
        if (prevDisconnectPromise) {
          await prevDisconnectPromise;
        }
        if (session._evictPromise) {
          await session._evictPromise;
        }
        if (myGen !== session.sessionGen || this._disposed) {
          if (session._slotGen === myGen) {
            session.slotReserved = false;
            session._slotGen = 0;
          }
          return { client: null, error: null };
        }

        let victimEvictionPromise = syncVictimEvictionPromise || opts.evictionPromise || null;
        if (!opts.slotPreReserved && !syncVictimEvictionPromise) {
          try {
            victimEvictionPromise = this._reservePoolSlotForSession(session, { slotGen: myGen });
          } catch (capErr) {
            return { client: null, error: capErr, forceRethrow: true };
          }
          session._autoPlaceholder = false;
          session.state = 'connecting';
          session.lastError = '';
          session.lastInteractionAt = Date.now();
          this.emit('status', { localId: session.localId, state: 'connecting', message: `${spec.label} へ接続中...` });
          this.emitFleetChanged();
        }
        if (victimEvictionPromise) {
          await victimEvictionPromise;
        }
        if (myGen !== session.sessionGen || this._disposed) {
          if (session._slotGen === myGen) {
            session.slotReserved = false;
            session._slotGen = 0;
          }
          return { client: null, error: null };
        }
        if (!isWorkspaceTrusted()) {
          throw new Error('Trust this workspace before starting an ACP agent.');
        }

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
        client = new AcpSessionClient({
          command: spec.command,
          args: spec.args,
          env: spec.env,
          workspaceRoot,
          clientVersion: this.extensionVersion,
          promptIdleTimeoutMs,
          promptMaxTimeoutMs,
          isWorkspaceTrusted: () => isWorkspaceTrusted(),
          withWriteLock: (safePath, fn) => this.withPathWriteLock(safePath, fn),
          onPermissionRequest: (params) => this._handlePermissionFromAgent(session.localId, params),
          onBeforeWriteTextFile: async (absPath) => {
            const writeToken = await this._recordPreTurnSnapshot(session.localId, absPath, true);
            try {
              const safePath = resolveSafeWorkspacePath(workspaceRoot, absPath);
              session.writtenPaths.add(safePath);
              this._recomputeOverlaps();
              if (session.overlapFiles.length > 0) {
                this.emit('overlapWarning', { localId: session.localId, files: [...session.overlapFiles] });
              }
              this.emitFleetChanged();
            } catch (_) {}
            return writeToken;
          },
          onAfterWriteTextFile: async (absPath, writtenContent, writeToken) => {
            this._recordPostTurnWrite(session.localId, absPath, writtenContent, writeToken);
          },
          onWriteTextFileAborted: async (absPath, writeToken) => {
            this._abortInFlightTurnWrite(session.localId, absPath, writeToken);
          },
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
            const prevText = String(openDoc.getText());
            const fullRange = new vscode.Range(
              openDoc.positionAt(0),
              openDoc.positionAt(prevText.length)
            );
            const edit = new vscode.WorkspaceEdit();
            edit.replace(openDoc.uri, fullRange, content);
            const applied = await vscode.workspace.applyEdit(edit);
            if (applied && typeof openDoc.save === 'function') {
              try {
                const saved = await openDoc.save();
                if (saved === false) {
                  throw new Error('Failed to save editor document');
                }
              } catch (saveErr) {
                try {
                  const curText = String(openDoc.getText());
                  const rollbackRange = new vscode.Range(
                    openDoc.positionAt(0),
                    openDoc.positionAt(curText.length)
                  );
                  const rollbackEdit = new vscode.WorkspaceEdit();
                  rollbackEdit.replace(openDoc.uri, rollbackRange, prevText);
                  await vscode.workspace.applyEdit(rollbackEdit);
                } catch (_) {}
                throw saveErr;
              }
            }
            return applied;
          },
        });

        client.on('sessionUpdate', (params) => {
          if (session.client !== client) return;
          const update = params && params.update ? params.update : null;
          if (!update) return;

          const updateSessionId = params && params.sessionId ? String(params.sessionId) : '';
          const activeSessionId = client && client.sessionId ? String(client.sessionId) : '';
          const sessionMatches = !updateSessionId || !activeSessionId || updateSessionId === activeSessionId;

          if (update.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
            session.availableCommands = update.availableCommands.map((c) => ({
              name: String(c.name || ''),
              description: String(c.description || ''),
            }));
          } else if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
            session.configOptions = update.configOptions;
          } else if (update.sessionUpdate === 'current_mode_update') {
            if (sessionMatches) {
              const nextModeId = update.currentModeId !== undefined ? update.currentModeId : update.modeId;
              if (nextModeId !== undefined && nextModeId !== null) {
                session.modes = !session.modes || typeof session.modes !== 'object'
                  ? { currentModeId: String(nextModeId), availableModes: [] }
                  : { ...session.modes, currentModeId: String(nextModeId) };
                this.emit('modes', { localId: session.localId, modes: session.modes });
              }
            }
          } else if (update.sessionUpdate === 'session_info_update' && update.title) {
            session.title = redactSensitiveText(String(update.title));
            this._persistSession(session);
            this.emitFleetChanged();
          } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
            let mergedMeta = update;
            if (sessionMatches && update.toolCallId) {
              const cacheId = String(update.toolCallId);
              const prevMeta = this._getCachedToolCallMeta(session, cacheId);
              mergedMeta = mergeToolCallMetadata(prevMeta, update);
              this._setCachedToolCallMeta(session, cacheId, mergedMeta);
            }
            const kindLower = typeof mergedMeta.kind === 'string' ? mergedMeta.kind.trim().toLowerCase() : '';
            if (MUTATING_TOOL_KINDS.has(kindLower)) {
              const st = String(update.status || '').toLowerCase();
              const extracted = extractToolCandidatePaths({ toolCall: mergedMeta }, getWorkspaceRoot());
              if (st === 'completed' || st === 'failed' || st === 'error') {
                for (const sp of extracted.safePaths) {
                  session.activeMutatingPaths.delete(sp);
                }
              } else {
                for (const sp of extracted.safePaths) {
                  session.activeMutatingPaths.add(sp);
                }
              }
              this._recomputeOverlaps();
              this.emitFleetChanged();
            }
            if (session.activeTurnRecord) {
              const tid = String(update.toolCallId || ('tool-' + session.activeTurnRecord.tools.length));
              let existing = session.activeTurnRecord.tools.find((t) => t.id === tid);
              if (!existing) {
                existing = { id: tid, title: '', status: '', summary: '' };
                session.activeTurnRecord.tools.push(existing);
              }
              if (update.title || update.name) existing.title = redactSensitiveText(String(update.title || update.name));
              if (update.status) existing.status = redactSensitiveText(String(update.status));
            }
            if (update.title || update.name) {
              session.liveActivity = redactSensitiveText(String(update.title || update.name)).slice(0, 100);
              this.emitFleetChanged();
            }
          } else if (session.activeTurnRecord) {
            if (update.sessionUpdate === 'agent_message_chunk' && update.content) {
              const textChunk = update.content.text || (update.content.resource && update.content.resource.text) || '';
              if (textChunk) {
                session.activeTurnRecord.assistantText += textChunk;
                const snippet = redactSensitiveText(session.activeTurnRecord.assistantText).replace(/\s+/g, ' ').trim();
                session.liveActivity = snippet.slice(-100);
              }
            } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content && update.content.text) {
              session.activeTurnRecord.thoughtText += update.content.text;
            }
          }
          this.emit('sessionUpdate', { localId: session.localId, update });
        });

        client.on('stderr', (line) => {
          if (session.client !== client) return;
          const safeLine = redactSensitiveText(line);
          this.emit('stderr', { localId: session.localId, text: safeLine });
          if (isAuthRequiredError(line)) {
            this.emit('needsLogin', {
              localId: session.localId,
              agentId: spec.id,
              label: spec.label,
              loginCommand: spec.loginCommand || '',
              detail: this._buildLoginDetail(spec, safeLine),
            });
          }
        });

        client.on('exit', ({ code, signal }) => {
          if (session.client === client) {
            this._finalizeActiveTurnAsInterrupted(session);
            session.client = null;
            session.slotReserved = false;
            session._slotGen = 0;
            session.isPrompting = false;
            session.configOptions = [];
            session.modes = null;
            session.activeMutatingPaths.clear();
            this._cancelPendingPermissionsForSession(session.localId);
            this._clearToolCallMetaCache(session);
            session.state = session.unread ? 'completed_unread' : 'disconnected';
            session.liveActivity = '';
            this._recomputeOverlaps();
            this.emit('modes', { localId: session.localId, modes: null });
            this.emit('configOptions', { localId: session.localId, items: [] });
            this.emit('status', {
              localId: session.localId,
              state: 'disconnected',
              message: `切断されました (code=${code}, signal=${signal || 'none'})`,
            });
            this.emitFleetChanged();
          }
        });

        client.on('error', (err) => {
          const safeMsg = redactErrorMessage(err && err.message ? err.message : err);
          this.reportHostEvent('WARN', 'ext.acp', `ACP error (${spec.id}): ${safeMsg}`);
        });

        session.client = client;
        const connectArg = resumeId
          ? { resumeSessionId: resumeId, fallbackToNew }
          : {};
        const info = await client.connect(connectArg);
        if (myGen !== session.sessionGen || session.client !== client || this._disposed) {
          if (session._slotGen === myGen) {
            session.slotReserved = false;
            session._slotGen = 0;
          }
          if (session.client === client) session.client = null;
          await client.dispose().catch(() => {});
          return { client: null, error: null };
        }
        if (session._slotGen === myGen) {
          session.slotReserved = false;
          session._slotGen = 0;
        }
        client.loadedSession = Boolean(info && info.loadedSession);
        client.resumedMethod = info && info.resumedMethod ? info.resumedMethod : null;
        session.remoteSessionId = info.sessionId;
        if (!opts.freshSession) {
          if (client.loadedSession) {
            session.pendingHandoffContext = '';
          } else if (Array.isArray(session.turns) && session.turns.length > 0 && !session.pendingHandoffContext) {
            session.pendingHandoffContext = this.sessionStore.buildHandoffContext({
              localId: session.localId,
              remoteSessionId: resumeId || session.remoteSessionId,
              agentId: session.agentId,
              title: session.title,
              turns: session.turns,
              createdAt: session.createdAt,
              updatedAt: session.updatedAt,
            });
          }
        }
        session.modes = info && info.modes ? info.modes : null;
        session.configOptions = Array.isArray(info.configOptions) ? info.configOptions : [];
        session.state = session.isPrompting ? 'running' : (session.unread ? 'completed_unread' : 'idle');
        const title = (info.agentInfo && (info.agentInfo.title || info.agentInfo.name)) || spec.label;
        const version = info.agentInfo && info.agentInfo.version ? ' v' + info.agentInfo.version : '';
        this.emit('status', {
          localId: session.localId,
          state: 'connected',
          message: `${title}${version}`,
          sessionId: info.sessionId,
        });
        this.emit('modes', { localId: session.localId, modes: session.modes });
        this.emit('configOptions', { localId: session.localId, items: session.configOptions });
        this.emitFleetChanged();
        return { client, error: null };
      } catch (err) {
        if (session.client === client && client) {
          session.client = null;
        }
        if (client) {
          await client.dispose().catch(() => {});
        }
        if (session._slotGen === myGen) {
          session.slotReserved = false;
          session._slotGen = 0;
        }
        if (myGen === session.sessionGen && !this._disposed) {
          const message = redactErrorMessage(err && err.message ? err.message : String(err));
          session.state = 'error';
          session.lastError = message;
          session.liveActivity = message.slice(0, 100);
          this.emit('error', { localId: session.localId, message: `接続失敗: ${message}` });
          this.emit('status', { localId: session.localId, state: 'error', message: `接続失敗: ${message}` });
          if (isAuthRequiredError(err)) {
            this.emit('needsLogin', {
              localId: session.localId,
              agentId: spec.id,
              label: spec.label,
              loginCommand: spec.loginCommand || '',
              authMethods: Array.isArray(err && err.authMethods) ? err.authMethods : [],
              detail: this._buildLoginDetail(spec, message),
            });
          }
          this.emitFleetChanged();
        }
        return {
          client: null,
          error: err,
          forceRethrow: Boolean(err && err.code === 'POOL_CAPACITY_EXCEEDED'),
        };
      } finally {
        if (session._connectPromise === runConnect) {
          session._connectPromise = null;
          session._connectResumeId = '';
        }
      }
    })();

    session._connectPromise = runConnect;
    const res = await runConnect;
    if (res && res.error) {
      if (opts.rethrowOnError || res.forceRethrow) {
        throw res.error;
      }
      return null;
    }
    return res ? res.client : null;
  }

  async disconnectSession(localId, options = {}) {
    const session = this._sessions.get(String(localId || ''));
    if (!session) return;
    const opts = options && typeof options === 'object' ? options : {};
    const disconnectGen = ++session.sessionGen;
    session._connectPromise = null;
    session._connectResumeId = '';
    this._finalizeActiveTurnAsInterrupted(session);
    this._cancelPendingPermissionsForSession(session.localId);
    this._clearToolCallMetaCache(session);
    session.activeMutatingPaths.clear();
    if (!opts.preserveWrittenPaths) {
      session.writtenPaths.clear();
    }
    if (!opts.preservePrompting) {
      session.isPrompting = false;
    }
    session.availableCommands = [];
    session.configOptions = [];
    session.modes = null;
    session.slotReserved = false;
    session._slotGen = 0;
    if (!opts.preserveTitle) {
      session.title = '';
    }
    if (session._evictPromise) {
      await session._evictPromise.catch(() => {});
    }
    if (session.client) {
      const old = session.client;
      session.client = null;
      await old.dispose().catch(() => {});
    }
    if (disconnectGen === session.sessionGen && !this._disposed) {
      session.state = session.unread ? 'completed_unread' : 'disconnected';
      session.liveActivity = '';
      this._recomputeOverlaps();
      this.emit('modes', { localId: session.localId, modes: null });
      this.emit('configOptions', { localId: session.localId, items: [] });
      this.emit('status', { localId: session.localId, state: 'disconnected', message: '未接続' });
      this.emitFleetChanged();
    }
  }

  async closeAndDisconnectSession(localId) {
    const session = this._sessions.get(String(localId || ''));
    if (!session) return;
    if (
      session.client &&
      session.client.connected &&
      session.client.sessionId &&
      typeof session.client.supportsCloseSession === 'function' &&
      session.client.supportsCloseSession()
    ) {
      try {
        await Promise.race([
          session.client.closeSession(session.client.sessionId).catch(() => {}),
          new Promise((r) => setTimeout(r, 1500)),
        ]);
      } catch (_) {}
    }
    await this.disconnectSession(localId, { preserveTitle: true });
  }

  async deleteSession(localId) {
    const delId = String(localId || '');
    if (!delId) return false;
    const live = this._sessions.get(delId);
    if (live) {
      await this.disconnectSession(delId);
      const ownerPrefix = delId + '\0';
      for (const evState of this._pathEvictedActiveRev.values()) {
        for (const [k, rev] of Array.from(evState.byOwner.entries())) {
          if (k.startsWith(ownerPrefix)) {
            evState.byOwner.delete(k);
            if (rev > evState.permanentMaxRev) {
              evState.permanentMaxRev = rev;
            }
          }
        }
      }
      this._sessions.delete(delId);
    }
    const deleted = this.sessionStore.deleteSession(delId);
    this._remoteSessionsCache.delete(delId);
    if (this._focusedSessionId === delId) {
      this._focusedSessionId = null;
    }
    this._recomputeOverlaps();
    this.emitFleetChanged();
    return Boolean(live || deleted);
  }

  _finalizeActiveTurnAsInterrupted(session) {
    if (!session) return;
    if (session.activeTurnRecord && session.activeTurnRecord.status === 'streaming') {
      session.activeTurnRecord.status = 'interrupted';
      session.activeTurnRecord.updatedAt = Date.now();
      this._persistSession(session);
    }
    session.activeTurnId = null;
    session.activeTurnRecord = null;
  }

  _buildLoginDetail(spec, rawDetail) {
    const base = redactSensitiveText(rawDetail || '');
    if (spec && spec.id === 'antigravity') {
      const hint = 'ターミナルで "agy acp --login" を実行して Google 認証（または環境変数 GEMINI_API_KEY）を完了後、「再検出して接続」を押してください。';
      return base ? `${base}\n${hint}` : hint;
    }
    return base || 'ターミナルで認証を完了した後、「再検出して接続」を押してください。';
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
        } catch (_) {}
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

  _readCurrentFileContent(safePath) {
    const openDoc = ((vscode.workspace && vscode.workspace.textDocuments) || []).find(
      (d) => d && d.uri && d.uri.fsPath === safePath
    );
    if (openDoc && typeof openDoc.getText === 'function') {
      const docText = String(openDoc.getText());
      if (openDoc.isDirty === false) {
        const diskText = readFileTextNoFollow(safePath);
        if (diskText !== docText) {
          return diskText;
        }
      }
      return docText;
    }
    return readFileTextNoFollow(safePath);
  }

  _hasActiveForeignWriteSince(safePath, baseRev, ownerLocalId, ownerTurnId) {
    if (baseRev === undefined || baseRev === null) return false;
    const ownerKey = String(ownerLocalId || '') + '\0' + String(ownerTurnId || '');
    const evState = this._pathEvictedActiveRev.get(safePath);
    if (evState) {
      if (evState.permanentMaxRev > baseRev) {
        return true;
      }
      for (const [k, rev] of evState.byOwner.entries()) {
        if (rev > baseRev && k !== ownerKey) {
          return true;
        }
      }
    }
    const hist = this._pathWriteHistory.get(safePath);
    if (!Array.isArray(hist) || hist.length === 0) return false;
    return hist.some(
      (rec) =>
        !rec.undone &&
        rec.rev > baseRev &&
        (rec.localId !== ownerLocalId || rec.turnId !== ownerTurnId)
    );
  }

  async _recordPreTurnSnapshot(localId, absPath, fromClient = false) {
    const session = this._sessions.get(String(localId || ''));
    if (!session || !session.activeTurnId) return null;
    const turnId = String(session.activeTurnId);
    const root = getWorkspaceRoot();
    let canonicalRoot;
    let safePath;
    try {
      canonicalRoot = fs.realpathSync(root);
      safePath = resolveSafeWorkspacePath(root, absPath);
    } catch (_) {
      return null;
    }
    let map = session.turnSnapshots.get(turnId);
    if (!map) {
      map = new Map();
      session.turnSnapshots.set(turnId, map);
      while (session.turnSnapshots.size > MAX_SNAPSHOT_TURNS) {
        const oldestKey = session.turnSnapshots.keys().next().value;
        if (oldestKey === turnId) break;
        const oldestMap = session.turnSnapshots.get(oldestKey);
        if (oldestMap) {
          const evictedOwnerKey = String(session.localId || '') + '\0' + String(oldestKey || '');
          for (const [evPath, evSnap] of oldestMap.entries()) {
            const evState = this._pathEvictedActiveRev.get(evPath);
            if (evState && evState.byOwner.has(evictedOwnerKey)) {
              const ownerRev = evState.byOwner.get(evictedOwnerKey);
              evState.byOwner.delete(evictedOwnerKey);
              if (evSnap && !evSnap.undone && ownerRev > evState.permanentMaxRev) {
                evState.permanentMaxRev = ownerRev;
              }
            }
          }
        }
        session.turnSnapshots.delete(oldestKey);
      }
    }
    if (map.has(safePath)) {
      const existing = map.get(safePath);
      let interveningWrite = false;
      if (fromClient) {
        existing.fromClient = true;
        existing.inFlightCount = (existing.inFlightCount || 0) + 1;
        if (this._hasActiveForeignWriteSince(safePath, existing.baseRev, session.localId, turnId)) {
          interveningWrite = true;
        } else {
          let currentNow;
          try {
            currentNow = this._readCurrentFileContent(safePath);
          } catch (_) {
            interveningWrite = true;
          }
          if (!interveningWrite) {
            const expected =
              existing.writeCommitted && existing.afterContent !== undefined
                ? existing.afterContent
                : existing.existed
                  ? existing.beforeContent
                  : null;
            if (currentNow !== expected) {
              interveningWrite = true;
            }
          }
        }
      }
      return { turnId, safePath, interveningWrite };
    }

    let existed = false;
    let beforeContent = '';
    try {
      const initialContent = this._readCurrentFileContent(safePath);
      if (initialContent !== null && initialContent !== undefined) {
        existed = true;
        beforeContent = initialContent;
      }
    } catch (_) {
      existed = false;
      beforeContent = '';
    }
    const relPath = path.relative(canonicalRoot, safePath).replace(/\\/g, '/');
    map.set(safePath, {
      absPath: safePath,
      relPath,
      existed,
      beforeContent,
      created: !existed,
      undone: false,
      kept: false,
      fromClient: Boolean(fromClient),
      inFlightCount: fromClient ? 1 : 0,
      writeCommitted: false,
      baseRev: this._nextWriteRev - 1,
      interveningForeignWrite: false,
      writeRev: undefined,
      afterContent: undefined,
    });
    return { turnId, safePath, interveningWrite: false };
  }

  _recordPostTurnWrite(localId, absPath, writtenContent, writeToken = null) {
    const session = this._sessions.get(String(localId || ''));
    const root = getWorkspaceRoot();
    let safePath;
    try {
      safePath = (writeToken && writeToken.safePath) || resolveSafeWorkspacePath(root, absPath);
    } catch (_) {
      return;
    }
    const rev = this._nextWriteRev++;
    let hist = this._pathWriteHistory.get(safePath);
    if (!hist) {
      hist = [];
      this._pathWriteHistory.set(safePath, hist);
    }
    const turnId = writeToken && writeToken.turnId
      ? String(writeToken.turnId)
      : (session && session.activeTurnId ? String(session.activeTurnId) : null);
    hist.push({
      rev,
      localId: String(localId || ''),
      turnId,
      undone: false,
    });
    if (hist.length > 256) {
      const evicted = hist.splice(0, hist.length - 256);
      let evState = this._pathEvictedActiveRev.get(safePath);
      for (const oldRec of evicted) {
        if (oldRec.undone) continue;
        if (!evState) {
          evState = { byOwner: new Map(), permanentMaxRev: 0 };
          this._pathEvictedActiveRev.set(safePath, evState);
        }
        const oldOwnerSession = oldRec.localId ? this._sessions.get(oldRec.localId) : null;
        const oldTurnMap =
          oldOwnerSession && oldRec.turnId ? oldOwnerSession.turnSnapshots.get(oldRec.turnId) : null;
        const oldSnap = oldTurnMap ? oldTurnMap.get(safePath) : null;
        if (oldSnap && !oldSnap.undone) {
          const ownerKey = String(oldRec.localId || '') + '\0' + String(oldRec.turnId || '');
          const prevRev = evState.byOwner.get(ownerKey) || 0;
          if (oldRec.rev > prevRev) {
            evState.byOwner.set(ownerKey, oldRec.rev);
          }
        } else if (oldRec.rev > evState.permanentMaxRev) {
          evState.permanentMaxRev = oldRec.rev;
        }
      }
    }
    if (session && turnId) {
      const map = session.turnSnapshots.get(turnId);
      const entry = map ? map.get(safePath) : null;
      if (entry) {
        entry.inFlightCount = Math.max(0, (entry.inFlightCount || 0) - 1);
        if (writeToken && writeToken.interveningWrite) {
          entry.interveningForeignWrite = true;
        }
        if (
          entry.baseRev !== undefined &&
          this._hasActiveForeignWriteSince(safePath, entry.baseRev, session.localId, turnId)
        ) {
          entry.interveningForeignWrite = true;
        }
        entry.afterContent = String(writtenContent ?? '');
        entry.writeRev = rev;
        entry.writeCommitted = true;
        entry.undone = false;
        if (session.activeTurnId !== turnId) {
          const files = this._getTurnChangedFilesSummary(session, turnId);
          const matchingTurn = session.turns.find((t) => t && t.id === turnId);
          if (matchingTurn) {
            matchingTurn.changedFiles = files;
            this._persistSession(session);
          }
          this.emit('turnChanges', { localId: session.localId, turnId, files, undone: false });
          this.emitFleetChanged();
        }
      }
    }
  }

  _abortInFlightTurnWrite(localId, absPath, writeToken = null) {
    const session = this._sessions.get(String(localId || ''));
    if (!session) return;
    const turnId = writeToken && writeToken.turnId
      ? String(writeToken.turnId)
      : (session.activeTurnId ? String(session.activeTurnId) : null);
    if (!turnId) return;
    let safePath;
    try {
      safePath = (writeToken && writeToken.safePath) || resolveSafeWorkspacePath(getWorkspaceRoot(), absPath);
    } catch (_) {
      return;
    }
    const map = session.turnSnapshots.get(turnId);
    const entry = map ? map.get(safePath) : null;
    if (!entry) return;
    entry.inFlightCount = Math.max(0, (entry.inFlightCount || 0) - 1);
    if (entry.fromClient && !entry.writeCommitted && entry.inFlightCount === 0) {
      map.delete(safePath);
      this._recomputeSessionWrittenPaths(session);
      this.emitFleetChanged();
    }
  }

  _capturePostTurnSnapshots(session, turnId) {
    if (!session) return;
    const map = session.turnSnapshots.get(String(turnId || ''));
    if (!map || map.size === 0) return;
    let deletedAny = false;
    for (const [sp, entry] of Array.from(map.entries())) {
      if (entry.fromClient === true && !entry.writeCommitted && !(entry.inFlightCount > 0)) {
        map.delete(sp);
        deletedAny = true;
        continue;
      }
      if (!entry.writeCommitted && !(entry.inFlightCount > 0) && entry.afterContent === undefined) {
        try {
          entry.afterContent = this._readCurrentFileContent(entry.absPath);
        } catch (_) {
          entry.afterContent = undefined;
        }
      }
    }
    if (deletedAny) {
      this._recomputeSessionWrittenPaths(session);
    }
  }

  _getTurnChangedFilesSummary(session, turnId) {
    if (!session) return [];
    const map = session.turnSnapshots.get(String(turnId || ''));
    if (!map || map.size === 0) return [];
    return Array.from(map.values()).map((entry) => {
      const safeRel = redactSensitiveText(entry.relPath || '');
      return {
        path: safeRel,
        relPath: safeRel,
        created: entry.created,
        existed: entry.existed,
        undone: entry.undone,
      };
    });
  }

  async openTurnDiff(localId, turnId, requestedPath) {
    const session = this._sessions.get(String(localId || ''));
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
      const message = redactErrorMessage('差分を開けませんでした: ' + (err && err.message ? err.message : err));
      this.emit('error', { localId, message });
      return;
    }
    const map = session ? session.turnSnapshots.get(String(turnId || '')) : null;
    let entry = map ? map.get(safePath) : null;
    if (!entry && map) {
      for (const candidate of map.values()) {
        if (
          candidate.relPath === rawReq ||
          redactSensitiveText(candidate.relPath) === rawReq ||
          candidate.absPath === safePath
        ) {
          entry = candidate;
          break;
        }
      }
    }
    let targetPath = safePath;
    if (entry && entry.absPath) {
      try {
        if (isSymbolicLinkPath(entry.absPath)) {
          throw new Error('シンボリックリンクの差分は安全のため開けません');
        }
        targetPath = resolveSafeWorkspacePath(root, entry.absPath);
        if (isSymbolicLinkPath(targetPath)) {
          throw new Error('シンボリックリンクの差分は安全のため開けません');
        }
      } catch (err) {
        const message = redactErrorMessage('差分を開けませんでした: ' + (err && err.message ? err.message : err));
        this.emit('error', { localId, message });
        return;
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
      const displayRel = redactSensitiveText(entry.relPath || '');
      const uriStr = `kucode-acp-snapshot://${encodeURIComponent(String(turnId))}/${encodeURIComponent(displayRel)}`;
      const snapshotUri = vscode.Uri.parse(uriStr);
      this.snapshotProvider.setSnapshot(snapshotUri, entry.beforeContent);
      const rightUri = vscode.Uri.file(targetPath);
      const title = `${displayRel} (Before ↔ After)`;
      await vscode.commands.executeCommand('vscode.diff', snapshotUri, rightUri, title);
      return;
    }
    await this.openWorkspaceFileLocation(targetPath, 1);
  }

  _recomputeSessionWrittenPaths(session) {
    if (!session) return;
    const retained = new Set();
    for (const map of session.turnSnapshots.values()) {
      for (const [sp, entry] of map.entries()) {
        if (!entry.undone && !entry.kept) {
          retained.add(sp);
        }
      }
    }
    session.writtenPaths = retained;
    this._recomputeOverlaps();
  }

  async undoTurnChanges(localId, turnId) {
    const session = this._sessions.get(String(localId || ''));
    if (!session) return;
    const tid = String(turnId || '');
    const map = session.turnSnapshots.get(tid);
    if (!map || map.size === 0) return;
    if (session.isPrompting) {
      throw new Error('エージェント応答中は元に戻せません');
    }
    const root = getWorkspaceRoot();
    const rawEntries = [];
    for (const entry of map.values()) {
      const safeRel = redactSensitiveText(entry.relPath || '');
      if (isSymbolicLinkPath(entry.absPath)) {
        throw new Error('シンボリックリンクへの Undo は安全のため拒否しました: ' + safeRel);
      }
      const safePath = resolveSafeWorkspacePath(root, entry.absPath);
      if (isSymbolicLinkPath(safePath)) {
        throw new Error('シンボリックリンクへの Undo は安全のため拒否しました: ' + safeRel);
      }
      rawEntries.push({ entry, safePath });
    }
    // Acquire Level 3 path write locks in strictly ascending lexicographical safePath order
    rawEntries.sort((a, b) => (a.safePath < b.safePath ? -1 : a.safePath > b.safePath ? 1 : 0));
    const uniquePaths = [];
    for (const item of rawEntries) {
      if (uniquePaths.length === 0 || uniquePaths[uniquePaths.length - 1] !== item.safePath) {
        uniquePaths.push(item.safePath);
      }
    }

    const runUnderLocks = async () => {
      if (session.isPrompting) {
        throw new Error('エージェント応答中は元に戻せません');
      }
      const liveMap = session.turnSnapshots.get(tid);
      const validated = [];
      for (const { entry, safePath } of rawEntries) {
        const safeRel = redactSensitiveText(entry.relPath || '');
        if (isSymbolicLinkPath(entry.absPath)) {
          throw new Error('シンボリックリンクへの Undo は安全のため拒否しました: ' + safeRel);
        }
        const lockedPath = resolveSafeWorkspacePath(root, entry.absPath);
        if (lockedPath !== safePath || isSymbolicLinkPath(lockedPath)) {
          throw new Error('シンボリックリンクへの Undo は安全のため拒否しました: ' + safeRel);
        }
        const liveEntry = liveMap ? liveMap.get(lockedPath) : null;
        if (liveEntry !== entry) {
          if (!entry.writeCommitted) {
            continue;
          }
          throw new Error('スナップショットが古いため元に戻せませんでした: ' + safeRel);
        }
        if (entry.undone === true) {
          continue;
        }
        if (entry.fromClient && (!entry.writeCommitted || (entry.inFlightCount || 0) > 0)) {
          throw new Error('ファイル書き込みが進行中または未完了のため元に戻せませんでした: ' + safeRel);
        }
        let stat = null;
        try {
          stat = fs.lstatSync(lockedPath);
        } catch (err) {
          if (!err || err.code !== 'ENOENT') {
            throw err;
          }
          stat = null;
        }
        if (stat && stat.isSymbolicLink()) {
          throw new Error('シンボリックリンクへの Undo は安全のため拒否しました: ' + safeRel);
        }
        if (entry.interveningForeignWrite === true) {
          throw new Error('ターン中に別セッションまたは外部からファイルが編集されているため元に戻せませんでした: ' + safeRel);
        }
        const checkSinceRev = entry.baseRev !== undefined ? entry.baseRev : entry.writeRev;
        if (
          checkSinceRev !== undefined &&
          this._hasActiveForeignWriteSince(lockedPath, checkSinceRev, session.localId, tid)
        ) {
          throw new Error('ターン開始以降に別セッションでファイルが編集されているため元に戻せませんでした: ' + safeRel);
        }
        if (entry.afterContent !== undefined) {
          const currentContent = this._readCurrentFileContent(lockedPath);
          if (currentContent !== entry.afterContent) {
            throw new Error('ターン終了後にファイルが編集されているため元に戻せませんでした: ' + safeRel);
          }
        }
        validated.push({ entry, safePath: lockedPath, stat });
      }
      if (validated.length === 0) {
        return;
      }
      for (const { entry, safePath } of validated) {
        const safeRel = redactSensitiveText(entry.relPath || '');
        if (isSymbolicLinkPath(entry.absPath)) {
          throw new Error('シンボリックリンクへの Undo は安全のため拒否しました: ' + safeRel);
        }
        const iterPath = resolveSafeWorkspacePath(root, entry.absPath);
        if (iterPath !== safePath || isSymbolicLinkPath(iterPath)) {
          throw new Error('シンボリックリンクへの Undo は安全のため拒否しました: ' + safeRel);
        }
        let curStat = null;
        try {
          curStat = fs.lstatSync(iterPath);
        } catch (err) {
          if (!err || err.code !== 'ENOENT') {
            throw err;
          }
          curStat = null;
        }
        if (curStat && curStat.isSymbolicLink()) {
          throw new Error('シンボリックリンクへの Undo は安全のため拒否しました: ' + safeRel);
        }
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
              if (isSymbolicLinkPath(entry.absPath)) {
                throw new Error(`Refusing undo write through symlink: ${redactSensitiveText(entry.relPath || safePath)}`);
              }
              const postEditPath = resolveSafeWorkspacePath(root, entry.absPath);
              if (!postEditPath || postEditPath !== safePath || isSymbolicLinkPath(postEditPath)) {
                throw new Error(`Undo target changed or escaped workspace root: ${redactSensitiveText(entry.relPath || safePath)}`);
              }
              writeFileTextNoFollow(postEditPath, entry.beforeContent);
            }
          } else {
            writeFileTextNoFollow(safePath, entry.beforeContent);
          }
        } else if (curStat) {
          fs.unlinkSync(safePath);
        }
        entry.undone = true;
        const hist = this._pathWriteHistory.get(iterPath);
        if (Array.isArray(hist)) {
          for (const rec of hist) {
            if (rec.localId === session.localId && rec.turnId === tid) {
              rec.undone = true;
            }
          }
        }
        const evState = this._pathEvictedActiveRev.get(iterPath);
        if (evState) {
          evState.byOwner.delete(String(session.localId || '') + '\0' + tid);
        }
      }
      this._recomputeSessionWrittenPaths(session);
      const files = this._getTurnChangedFilesSummary(session, tid);
      const matchingTurn = session.turns.find((t) => t && t.id === tid);
      if (matchingTurn) {
        matchingTurn.changedFiles = files;
        this._persistSession(session);
      }
      this.emit('turnChanges', { localId: session.localId, turnId: tid, files, undone: true });
      this.emitFleetChanged();
    };

    const acquireNested = async (index) => {
      if (index >= uniquePaths.length) {
        return await runUnderLocks();
      }
      return await this.withPathWriteLock(uniquePaths[index], () => acquireNested(index + 1));
    };
    await acquireNested(0);
  }

  keepTurnChanges(localId, turnId) {
    const session = this._sessions.get(String(localId || ''));
    if (!session) return;
    const tid = String(turnId || '');
    const map = session.turnSnapshots.get(tid);
    if (map) {
      for (const entry of map.values()) {
        entry.kept = true;
      }
    }
    this._recomputeSessionWrittenPaths(session);
    this.emitFleetChanged();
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
      payload.statusMessage = redactErrorMessage(statusMessage);
    }
    Promise.resolve(this.reportHostSpan(payload, process.env.TRACEPARENT)).catch(() => {});
  }

  async sendPrompt(localId, rawText, explicitAttachmentsOverride) {
    if (!isWorkspaceTrusted()) {
      throw new Error('Trust this workspace before starting an ACP agent.');
    }
    const session = this._getOrHydrateSession(localId);
    if (!session) {
      throw new Error('セッションが見つかりません: ' + localId);
    }
    const trimmed = String(rawText || '').trim();
    const hasExplicitOverride = Array.isArray(explicitAttachmentsOverride);
    const availableAttachmentCount = hasExplicitOverride
      ? explicitAttachmentsOverride.length
      : session.pendingAttachments.length;
    if (!trimmed && availableAttachmentCount === 0) return;

    session._autoPlaceholder = false;
    session.lastInteractionAt = Date.now();
    session.unread = false;

    if (session.isPrompting) {
      if (session.promptQueue.length >= MAX_QUEUE) {
        this.emit('error', {
          localId: session.localId,
          message: `送信キューが上限 (${MAX_QUEUE}件) に達しました`,
        });
        return;
      }
      const queuedAttachments = hasExplicitOverride
        ? explicitAttachmentsOverride
        : session.pendingAttachments.splice(0, session.pendingAttachments.length);
      session._turnCancelled = false;
      session.promptQueue.push({
        id: 'q-' + Date.now() + '-' + (++this._nextQueueSeq),
        text: trimmed,
        attachments: queuedAttachments,
      });
      if (!hasExplicitOverride) {
        this.emit('attachments', { localId: session.localId, items: [] });
      }
      this.emit('queue', { localId: session.localId, items: this._serializeQueue(session) });
      this.emitFleetChanged();
      return;
    }

    const myGen = session.sessionGen;
    session.isPrompting = true;
    session._turnCancelled = false;
    session.state = 'running';
    session.prefillPrompt = '';
    this.emitFleetChanged();

    let client = null;
    try {
      client = await this.connectSession(session.localId, { expectedGen: myGen, preservePrompting: true });
    } catch (err) {
      if (myGen === session.sessionGen) {
        session.isPrompting = false;
        session.state = session.client && session.client.connected ? 'idle' : 'error';
        this.emitFleetChanged();
      }
      throw err;
    }
    if (!client || myGen !== session.sessionGen) {
      if (myGen === session.sessionGen) {
        session.isPrompting = false;
        if (session.state === 'running') {
          session.state = session.client && session.client.connected ? 'idle' : 'disconnected';
        }
        this.emitFleetChanged();
      }
      return;
    }
    session.isPrompting = true;
    session.state = 'running';

    const attachments = hasExplicitOverride
      ? explicitAttachmentsOverride
      : session.pendingAttachments.splice(0, session.pendingAttachments.length);
    const attachmentCount = attachments.length;
    const agentId = session.agentId;
    this.emit('attachments', { localId: session.localId, items: [] });

    const blocks = [];
    if (session.pendingHandoffContext) {
      blocks.push({ type: 'text', text: session.pendingHandoffContext });
      session.pendingHandoffContext = '';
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

    if (session.implicitContextEnabled) {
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
    const turnId = 'turn-' + (++this._nextTurnGen);
    session.activeTurnId = turnId;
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
    session.activeTurnRecord = turnRecord;
    session.turns.push(turnRecord);
    if (!session.title && trimmed) {
      session.title = redactSensitiveText(trimmed).slice(0, 60);
    }
    session.liveActivity = redactSensitiveText(trimmed || '実行中...').slice(0, 100);
    this._persistSession(session);

    this.emit('turnStart', {
      localId: session.localId,
      turnId,
      userText: trimmed,
      attachments: attachments.map((a) => a.label),
    });
    this.emitFleetChanged();

    try {
      const result = await client.prompt(blocks);
      const stopReason = (result && result.stopReason) || 'end_turn';
      this._capturePostTurnSnapshots(session, turnId);
      const changedFiles = this._getTurnChangedFilesSummary(session, turnId);
      if (myGen === session.sessionGen) {
        if (turnRecord.status !== 'interrupted') {
          turnRecord.status = stopReason === 'cancelled' ? 'interrupted' : 'completed';
        }
        turnRecord.stopReason = stopReason;
        turnRecord.changedFiles = changedFiles;
        turnRecord.updatedAt = Date.now();
        session.activeMutatingPaths.clear();
        const visible = this.isSessionVisibleInUi(session.localId);
        session.unread = !visible;
        session.state = session.client && session.client.connected
          ? (visible ? 'idle' : 'completed_unread')
          : 'disconnected';
        session.liveActivity = redactSensitiveText(
          turnRecord.assistantText || `完了 (${stopReason})`
        ).replace(/\s+/g, ' ').trim().slice(0, 100);
        this._recomputeOverlaps();
        this._persistSession(session);
        this.emit('turnEnd', { localId: session.localId, turnId, stopReason });
        if (changedFiles.length > 0) {
          this.emit('turnChanges', { localId: session.localId, turnId, files: changedFiles, undone: false });
        }
        this.emitFleetChanged();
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
      const message = redactSensitiveText(err && err.message ? err.message : String(err));
      this._capturePostTurnSnapshots(session, turnId);
      const changedFiles = this._getTurnChangedFilesSummary(session, turnId);
      if (myGen === session.sessionGen) {
        const alreadyInterrupted = turnRecord.status === 'interrupted';
        if (!alreadyInterrupted) {
          turnRecord.status = 'error';
        }
        turnRecord.errorText = message;
        turnRecord.changedFiles = changedFiles;
        turnRecord.updatedAt = Date.now();
        session.activeMutatingPaths.clear();
        if (!alreadyInterrupted || session.state === 'running') {
          session.state = alreadyInterrupted ? 'disconnected' : 'error';
          session.lastError = redactErrorMessage(message);
          session.liveActivity = session.lastError.slice(0, 100);
        }
        this._cancelPendingPermissionsForSession(session.localId);
        this._recomputeOverlaps();
        this._persistSession(session);
        this.emit('turnError', { localId: session.localId, turnId, message });
        if (changedFiles.length > 0) {
          this.emit('turnChanges', { localId: session.localId, turnId, files: changedFiles, undone: false });
        }
        this.emitFleetChanged();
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
      if (myGen === session.sessionGen && isAuthRequiredError(err)) {
        const spec = getConfiguredAgents()[session.agentId];
        this.emit('needsLogin', {
          localId: session.localId,
          agentId: session.agentId,
          label: (spec && spec.label) || session.agentId,
          loginCommand: (spec && spec.loginCommand) || DEFAULT_AGENT_PRESETS.antigravity.loginCommand,
          detail: this._buildLoginDetail(spec, message),
        });
      }
    } finally {
      if (myGen === session.sessionGen) {
        this._cancelPendingPermissionsForSession(session.localId);
      }
      if (session.activeTurnId === turnId) {
        session.activeTurnId = null;
        session.activeTurnRecord = null;
      }
      if (myGen === session.sessionGen) {
        session.isPrompting = false;
      }
    }

    if (
      !session._turnCancelled &&
      myGen === session.sessionGen &&
      session.client === client &&
      client.connected &&
      session.promptQueue.length > 0
    ) {
      const next = session.promptQueue.shift();
      this.emit('queue', { localId: session.localId, items: this._serializeQueue(session) });
      if (next) {
        await this.sendPrompt(session.localId, next.text, next.attachments);
      }
    }
  }

  cancelSession(localId) {
    const session = this._sessions.get(String(localId || ''));
    if (!session) return;
    session._turnCancelled = true;
    session.promptQueue = [];
    this.emit('queue', { localId: session.localId, items: [] });
    if (session.client) {
      session.client.cancel();
    }
    this._cancelPendingPermissionsForSession(session.localId);
    session.activeMutatingPaths.clear();
    this._recomputeOverlaps();
    this.emitFleetChanged();
  }

  _handlePermissionFromAgent(localId, params) {
    if (!isWorkspaceTrusted()) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    }
    const session = this._sessions.get(String(localId || ''));
    if (!session) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    }
    const reqSessionId = params && params.sessionId ? String(params.sessionId) : '';
    const activeSessionId = session.client && session.client.sessionId ? String(session.client.sessionId) : '';
    const sessionMatches = !reqSessionId || !activeSessionId || reqSessionId === activeSessionId;
    const rawToolCall = (params && params.toolCall && typeof params.toolCall === 'object') ? params.toolCall : {};
    const toolCallId = rawToolCall.toolCallId ? String(rawToolCall.toolCallId) : '';
    const cachedMeta = sessionMatches && toolCallId ? this._getCachedToolCallMeta(session, toolCallId) : null;
    const mergedParams = mergeToolCallParams(params, cachedMeta);

    const options = Array.isArray(mergedParams && mergedParams.options) ? mergedParams.options : [];
    const toolCall = (mergedParams && mergedParams.toolCall) || {};
    const workspaceRoot = getWorkspaceRoot();
    let autoCheck = classifyAutoApprove(mergedParams, workspaceRoot);
    if (
      sessionMatches &&
      ((toolCallId && session.evictedUnsafeToolCallIds.has(toolCallId)) ||
        (session.evictedUnsafeOverflow && !cachedMeta))
    ) {
      autoCheck = { allowed: false, reason: 'tool_metadata_evicted' };
    }
    const kind = typeof toolCall.kind === 'string' ? toolCall.kind.trim() : '';
    const kindLower = kind.toLowerCase();
    const redactedShortTitle = redactSensitiveText(toolCall.title || toolCall.name || 'ツール実行').slice(0, 120);

    let permMutatingPaths = [];
    if (MUTATING_TOOL_KINDS.has(kindLower)) {
      const extracted = extractToolCandidatePaths(mergedParams, workspaceRoot);
      if (extracted.hasPathError && autoCheck.allowed === true) {
        autoCheck = { allowed: false, reason: 'path_outside_workspace' };
      }
      permMutatingPaths = extracted.safePaths;
      if (permMutatingPaths.length > 0) {
        const conflicts = this._findOverlappingActiveSessions(permMutatingPaths, session.localId);
        for (const sp of permMutatingPaths) {
          session.activeMutatingPaths.add(sp);
        }
        if (conflicts.length > 0) {
          if (session.permissionMode === 'auto' && autoCheck.allowed === true) {
            autoCheck = { allowed: false, reason: 'overlapping_session_edit' };
          }
          this._recomputeOverlaps();
          if (session.overlapFiles.length > 0) {
            this.emit('overlapWarning', { localId: session.localId, files: [...session.overlapFiles] });
          }
          this.emitFleetChanged();
        }
      }
    }

    if (session.permissionMode === 'allowAll') {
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
    if (session.permissionMode === 'auto') {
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
      const permId = 'perm-' + (this._nextPermSeq++);
      const reqPayload = {
        localId: session.localId,
        agentId: session.agentId,
        sessionTitle: redactSensitiveText(String(session.title || '')),
        permId,
        title: redactSensitiveText(toolCall.title || toolCall.name || 'ツール実行の承認'),
        kind,
        permissionMode: session.permissionMode,
        autoReason,
        autoReasonLabel,
        rawInput:
          toolCall.rawInput !== undefined
            ? redactSensitiveText(JSON.stringify(toolCall.rawInput, null, 2)).slice(0, 1200)
            : '',
        autoEligible: Boolean(autoCheck.allowed),
        options: options.map((o) => ({
          optionId: String(o.optionId || ''),
          name: String(o.name || o.optionId || ''),
          kind: String(o.kind || ''),
        })),
        createdAt: Date.now(),
      };
      this._pendingPermissions.set(permId, {
        localId: session.localId,
        permId,
        resolve,
        requestData: reqPayload,
        mutatingPaths: permMutatingPaths,
      });
      session.state = 'awaiting_approval';
      session.liveActivity = redactSensitiveText('承認待ち: ' + (toolCall.title || toolCall.name || 'Tool')).slice(0, 100);
      this.emitFleetChanged();
      this.emit('permissionRequest', reqPayload);
    });
  }

  resolvePermission(permId, optionId) {
    const id = String(permId || '');
    const entry = this._pendingPermissions.get(id);
    if (!isWorkspaceTrusted()) {
      if (entry) {
        this._pendingPermissions.delete(id);
        const session = this._sessions.get(entry.localId);
        if (session) {
          if (Array.isArray(entry.mutatingPaths) && entry.mutatingPaths.length > 0) {
            for (const sp of entry.mutatingPaths) {
              session.activeMutatingPaths.delete(sp);
            }
            this._recomputeOverlaps();
          }
          if (this._hasPendingPermissionForSession(session.localId)) {
            session.state = 'awaiting_approval';
          } else if (session.isPrompting) {
            session.state = 'running';
            session.liveActivity = '実行中...';
          } else {
            session.state = session.client && session.client.connected ? 'idle' : 'disconnected';
          }
          this.emitFleetChanged();
        }
        entry.resolve({ outcome: { outcome: 'cancelled' } });
      }
      throw new Error('Trust this workspace before starting an ACP agent.');
    }
    if (!entry) return false;
    this._pendingPermissions.delete(id);

    const session = this._sessions.get(entry.localId);
    if (session) {
      const isSelected = Boolean(optionId);
      const selectedOpt = isSelected
        ? (entry.requestData.options || []).find((o) => o.optionId === String(optionId))
        : null;
      const nk = selectedOpt ? normalizePermissionOptionKind(selectedOpt.kind) : '';
      const rejected = !isSelected || /^(?:reject|deny|cancel|abort)/.test(nk);
      if (rejected && Array.isArray(entry.mutatingPaths) && entry.mutatingPaths.length > 0) {
        for (const sp of entry.mutatingPaths) {
          session.activeMutatingPaths.delete(sp);
        }
        this._recomputeOverlaps();
      }
      if (this._hasPendingPermissionForSession(session.localId)) {
        session.state = 'awaiting_approval';
      } else if (session.isPrompting) {
        session.state = 'running';
        session.liveActivity = '実行中...';
      } else {
        session.state = session.client && session.client.connected ? 'idle' : 'disconnected';
      }
      this.emitFleetChanged();
    }

    if (optionId) {
      entry.resolve({ outcome: { outcome: 'selected', optionId: String(optionId) } });
    } else {
      entry.resolve({ outcome: { outcome: 'cancelled' } });
    }
    return true;
  }

  _cancelPendingPermissionsForSession(localId) {
    const targetId = String(localId || '');
    let removed = false;
    for (const [permId, entry] of Array.from(this._pendingPermissions.entries())) {
      if (entry.localId === targetId) {
        this._pendingPermissions.delete(permId);
        entry.resolve({ outcome: { outcome: 'cancelled' } });
        removed = true;
      }
    }
    if (removed) {
      this.emit('clearPermissions', { localId: targetId });
      this.emitFleetChanged();
    }
  }

  async switchPermissionMode(localId, mode, options = {}) {
    const nextMode = normalizePermissionMode(mode);
    if (!isWorkspaceTrusted() && (nextMode === 'allowAll' || nextMode === 'auto')) {
      throw new Error('Trust this workspace before starting an ACP agent.');
    }
    const session = this._getOrHydrateSession(localId);
    if (session) {
      session.permissionMode = nextMode;
    }
    if (options && options.persist === true) {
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
          await cfg.update('acp.permissionMode', nextMode, vscode.ConfigurationTarget.Global);
        }
      } catch (_) {}
    }
    this.emit('permissionMode', { localId, mode: nextMode });
    this.emitFleetChanged();
    return nextMode;
  }

  async setMode(localId, modeId) {
    if (!isWorkspaceTrusted()) {
      throw new Error('Trust this workspace before starting an ACP agent.');
    }
    const session = this._sessions.get(String(localId || ''));
    if (!session || !session.client || !session.client.connected) return null;
    const updated = await session.client.setMode(String(modeId || '').trim());
    session.modes = updated || null;
    this.emit('modes', { localId: session.localId, modes: session.modes });
    return session.modes;
  }

  async setConfigOption(localId, configId, value, optionType) {
    if (!isWorkspaceTrusted()) {
      throw new Error('Trust this workspace before starting an ACP agent.');
    }
    const session = this._sessions.get(String(localId || ''));
    if (!session || !session.client || !session.client.connected) return [];
    const updated = await session.client.setConfigOption(String(configId || '').trim(), value, optionType);
    session.configOptions = Array.isArray(updated) ? updated : [];
    this.emit('configOptions', { localId: session.localId, items: session.configOptions });
    return session.configOptions;
  }

  async setAgentForSwitch(currentLocalId, nextAgentId, options = {}) {
    const nextId = String(nextAgentId || '').trim();
    const current = this._getOrHydrateSession(currentLocalId);
    if (!nextId) {
      return current ? this.getSessionSnapshot(current.localId) : null;
    }
    const isBusy = Boolean(
      current &&
        (current.state === 'running' ||
          current.state === 'awaiting_approval' ||
          current.state === 'connecting' ||
          current.isPrompting ||
          (Array.isArray(current.promptQueue) && current.promptQueue.length > 0))
    );

    if (isBusy) {
      // Leave active session alive in background pool and create/focus new session for nextAgentId
      const created = await this.createSession({
        agentId: nextId,
        permissionMode: current.permissionMode,
        focus: true,
      });
      if (options && options.connect === true && isWorkspaceTrusted()) {
        await this.connectSession(created.localId).catch(() => null);
      }
      return this.getSessionSnapshot(created.localId);
    }

    const wasConnected = Boolean(current && current.client && current.client.connected);
    if (current) {
      current.promptQueue = [];
      this.emit('queue', { localId: current.localId, items: [] });
      await this.disconnectSession(current.localId, { preserveTitle: true });
    }
    const nextSession = await this.createSession({
      agentId: nextId,
      permissionMode: current ? current.permissionMode : undefined,
      focus: true,
    });
    if ((wasConnected || (options && options.connect === true)) && isWorkspaceTrusted()) {
      await this.connectSession(nextSession.localId);
    }
    return this.getSessionSnapshot(nextSession.localId);
  }

  async reopenSession(localId, options = {}) {
    const id = String(localId || '');
    const opts = options && typeof options === 'object' ? options : {};
    let session = this._sessions.get(id);

    if (session && session._evictPromise) {
      await session._evictPromise;
      session = this._sessions.get(id);
    }

    if (session && session.client && session.client.connected && !opts.forceReconnect) {
      if (opts.focus !== false) {
        await this.setSidebarFocus(session.localId, this._sidebarVisible);
      }
      const snap = this.getSessionSnapshot(session.localId);
      this.emit('sessionRestored', { localId: session.localId, session: snap, mode: 'native' });
      return { localId: session.localId, session: snap, mode: 'native', connected: true };
    }

    let record = session ? null : this.sessionStore.getSession(id);
    if (!session && !record) {
      const remoteCached = this._remoteSessionsCache.get(id);
      if (remoteCached || opts.remoteSessionId) {
        const remoteId = String((remoteCached && remoteCached.remoteSessionId) || opts.remoteSessionId || id);
        record = {
          localId: id || remoteId,
          remoteSessionId: remoteId,
          agentId: String((remoteCached && remoteCached.agentId) || opts.agentId || this._getDefaultAgentId()),
          workspaceRoot: getWorkspaceRoot(),
          title: (remoteCached && remoteCached.title) || '',
          createdAt: (remoteCached && remoteCached.createdAt) || Date.now(),
          updatedAt: (remoteCached && remoteCached.updatedAt) || Date.now(),
          turns: [],
        };
      }
    }
    if (!session && !record) {
      const err = new Error('セッションが見つかりません: ' + localId);
      this.emit('error', { localId: id, message: err.message });
      throw err;
    }

    if (!session) {
      session = this._createSessionRecord({ ...record, localId: record.localId });
      this._sessions.set(session.localId, session);
    }

    const desiredResumeId = session.remoteSessionId ? String(session.remoteSessionId) : '';
    if (opts.forceReconnect && (session.client || session.slotReserved || session._connectPromise)) {
      await this.disconnectSession(session.localId, { preserveTitle: true });
      if (session._evictPromise) {
        await session._evictPromise;
      }
    } else if (session._connectPromise && session._connectResumeId !== desiredResumeId) {
      await this.disconnectSession(session.localId, { preserveTitle: true });
      if (session._evictPromise) {
        await session._evictPromise;
      }
    }

    const reusingConnect = Boolean(session._connectPromise);
    const myGen = reusingConnect ? session.sessionGen : ++session.sessionGen;
    if (!reusingConnect) {
      session.promptQueue = [];
      this.emit('queue', { localId: session.localId, items: [] });
      this._clearToolCallMetaCache(session);
      session.modes = null;
    }
    if (opts.focus !== false) {
      await this.setSidebarFocus(session.localId, this._sidebarVisible);
      if (myGen !== session.sessionGen || this._disposed) {
        return this.getSessionSnapshot(session.localId);
      }
    }

    let loadedNative = false;
    const agents = getConfiguredAgents();
    const spec = agents[session.agentId];
    const isInstalled = Boolean(
      spec && resolveExecutableOnPath(spec.command, spec.env && spec.env.PATH, process.env.HOME)
    );
    const trusted = isWorkspaceTrusted();
    const allowFallbackToNew = opts.fallbackToNew !== false;

    if (trusted && session.remoteSessionId && isInstalled) {
      try {
        const client = await this.connectSession(session.localId, {
          resumeSessionId: session.remoteSessionId,
          fallbackToNew: allowFallbackToNew,
          expectedGen: myGen,
          rethrowOnError: true,
          forceReconnect: Boolean(opts.forceReconnect),
        });
        if (myGen !== session.sessionGen || this._disposed) {
          return this.getSessionSnapshot(session.localId);
        }
        if (client && client.loadedSession === true) {
          loadedNative = true;
        }
      } catch (err) {
        if (isAuthRequiredError(err) || (err && Number(err.code) === -32000) || (err && err.code === 'POOL_CAPACITY_EXCEEDED')) {
          throw err;
        }
        if (!allowFallbackToNew) {
          throw err;
        }
        loadedNative = false;
      }
    }

    if (myGen !== session.sessionGen || this._disposed) {
      return this.getSessionSnapshot(session.localId);
    }

    const storeRec = {
      localId: session.localId,
      remoteSessionId: session.remoteSessionId,
      agentId: session.agentId,
      title: session.title,
      turns: session.turns,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
    const mode = loadedNative ? 'native' : 'local_handoff';
    if (loadedNative) {
      session.pendingHandoffContext = '';
    } else {
      session.pendingHandoffContext = this.sessionStore.buildHandoffContext(storeRec);
    }
    const snap = this.getSessionSnapshot(session.localId);
    this.emit('sessionRestored', { localId: session.localId, session: snap, mode });
    this.emitFleetChanged();
    return {
      localId: session.localId,
      session: snap,
      mode,
      connected: Boolean(session.client && session.client.connected),
    };
  }

  async forkSession(sourceLocalId, options = {}) {
    if (!isWorkspaceTrusted()) {
      throw new Error('Trust this workspace before starting an ACP agent.');
    }
    const opts = options && typeof options === 'object' ? options : {};
    const source = this._getOrHydrateSession(sourceLocalId);
    if (!source) {
      throw new Error('セッションが見つかりません: ' + sourceLocalId);
    }
    const targetAgentId = opts.targetAgentId ? String(opts.targetAgentId) : source.agentId;
    const clonedTurns = source.turns.map((t) =>
      this.sessionStore._sanitizeTurn({ ...t, status: t.status === 'streaming' ? 'interrupted' : t.status }, false)
    );
    const titleBase = redactSensitiveText(source.title || source.localId);
    const created = await this.createSession({
      agentId: targetAgentId,
      permissionMode: opts.permissionMode || source.permissionMode,
      title: titleBase ? `${titleBase} (Fork)` : 'Forked Session',
      turns: clonedTurns,
      forkedFromLocalId: source.localId,
      pendingHandoffContext: this.sessionStore.buildHandoffContext({ title: titleBase, turns: clonedTurns }),
      focus: opts.focus === true,
    });
    if (opts.connectNow === true) {
      await this.connectSession(created.localId);
    }
    return this.getSessionSnapshot(created.localId);
  }

  async handoffSession(sourceLocalId, targetAgentId, options = {}) {
    if (!isWorkspaceTrusted()) {
      throw new Error('Trust this workspace before starting an ACP agent.');
    }
    const source = this._getOrHydrateSession(sourceLocalId);
    if (!source) {
      throw new Error('セッションが見つかりません: ' + sourceLocalId);
    }
    const nextAgentId = String(targetAgentId || source.agentId || this._getDefaultAgentId());
    const handoffCtx = this.sessionStore.buildHandoffContext({
      title: source.title,
      turns: source.turns,
    });
    const cleanTitle = redactSensitiveText(source.title || source.localId);
    const prefillPrompt = redactSensitiveText(
      handoffCtx
        ? `[Handoff from ${source.agentId}] Continue task (${cleanTitle}): `
        : `[Handoff from ${source.agentId}] Continue session ${source.localId}.`
    );
    const created = await this.createSession({
      agentId: nextAgentId,
      permissionMode: source.permissionMode,
      title: cleanTitle ? `Handoff: ${cleanTitle}` : `Handoff from ${source.agentId}`,
      handoffFromLocalId: source.localId,
      handoffFromAgentId: source.agentId,
      pendingHandoffContext: handoffCtx,
      prefillPrompt,
      draftText: prefillPrompt,
      focus: options && options.focus === true,
    });
    const snap = this.getSessionSnapshot(created.localId);
    this.emit('prefillPrompt', { localId: created.localId, text: prefillPrompt });
    return {
      ...snap,
      session: snap,
      prefillPrompt,
      handoffContext: handoffCtx,
    };
  }

  async launchParallelTasks(tasks, options = {}) {
    if (!isWorkspaceTrusted()) {
      throw new Error('Trust this workspace before starting an ACP agent.');
    }
    const list = Array.isArray(tasks) ? tasks.filter((t) => t && typeof t === 'object') : [];
    if (list.length === 0) return [];

    // Atomic capacity pre-check and slot reservation BEFORE any await or spawning subprocesses
    const maxSlots = this.getMaxConcurrentSessions();
    const occupied = this._countOccupiedSlots();
    const neededEvictions = Math.max(0, occupied + list.length - maxSlots);
    const evictables = this._getEvictableSessions();
    if (list.length > maxSlots || evictables.length < neededEvictions) {
      const err = new Error(
        `Pool capacity (${maxSlots}) insufficient for ${list.length} parallel tasks (occupied=${occupied}, evictable=${evictables.length}).`
      );
      err.code = 'POOL_CAPACITY_EXCEEDED';
      throw err;
    }

    const createdSessions = [];
    const evictionPromises = [];
    try {
      for (const task of list) {
        const session = this._createSessionRecord({
          agentId: task.agentId || this._getDefaultAgentId(),
          permissionMode: task.permissionMode,
          title: task.title || redactSensitiveText(String(task.prompt || '')).slice(0, 60),
        });
        this._sessions.set(session.localId, session);
        createdSessions.push(session);
        const evictP = this._reservePoolSlotForSession(session, { slotGen: session.sessionGen });
        if (evictP) evictionPromises.push(evictP);
      }
    } catch (err) {
      for (const s of createdSessions) {
        if (s._slotGen === s.sessionGen) {
          s.slotReserved = false;
          s._slotGen = 0;
        }
        this._sessions.delete(s.localId);
      }
      throw err;
    }
    this.emitFleetChanged();

    const combinedEviction = evictionPromises.length > 0 ? Promise.all(evictionPromises) : null;
    try {
      await Promise.all(
        createdSessions.map((s) =>
          this.connectSession(s.localId, {
            expectedGen: s.sessionGen,
            rethrowOnError: true,
            slotPreReserved: true,
            evictionPromise: combinedEviction,
          })
        )
      );
    } catch (err) {
      for (const s of createdSessions) {
        if (!s.client && !s._connectPromise && s._slotGen === s.sessionGen) {
          s.slotReserved = false;
          s._slotGen = 0;
        }
      }
      throw err;
    }

    const promptPromises = createdSessions.map((s, idx) =>
      this.sendPrompt(s.localId, String(list[idx].prompt || ''))
    );
    if (options && options.waitForCompletion === false) {
      for (const p of promptPromises) {
        p.catch(() => {});
      }
      return createdSessions.map((s) => this.getSessionSnapshot(s.localId));
    }
    await Promise.all(promptPromises);
    return createdSessions.map((s) => this.getSessionSnapshot(s.localId));
  }

  setDraftText(localId, text) {
    const session = this._sessions.get(String(localId || ''));
    if (!session) return;
    session.draftText = String(text || '');
    session.prefillPrompt = '';
  }

  async setSidebarFocus(localId, visible) {
    if (visible !== undefined) {
      this._sidebarVisible = Boolean(visible);
    }
    const nextId = localId ? String(localId) : null;
    this._focusedSessionId = nextId;
    if (nextId && this._sidebarVisible) {
      const session = this._getOrHydrateSession(nextId);
      if (session) {
        session.lastInteractionAt = Date.now();
        if (session.unread || session.state === 'completed_unread') {
          session.unread = false;
          if (session.state === 'completed_unread') {
            session.state = session.client && session.client.connected ? 'idle' : 'disconnected';
          }
          if (session.turns.length > 0 || session.title) {
            this._persistSession(session);
          }
        }
      }
    }
    this.emit('focusChanged', { localId: this._focusedSessionId, visible: this._sidebarVisible });
    this.emitFleetChanged();
  }

  setMissionControlVisibility(visible, paneSessionIds) {
    this._missionControlVisible = Boolean(visible);
    this._missionControlPaneIds = this._missionControlVisible && Array.isArray(paneSessionIds)
      ? paneSessionIds.filter(Boolean).map(String)
      : [];
    if (this._missionControlVisible) {
      for (const id of this._missionControlPaneIds) {
        const session = this._sessions.get(id);
        if (!session) continue;
        session.lastInteractionAt = Date.now();
        if (session.unread || session.state === 'completed_unread') {
          session.unread = false;
          if (session.state === 'completed_unread') {
            session.state = session.client && session.client.connected ? 'idle' : 'disconnected';
          }
          if (session.turns.length > 0 || session.title) {
            this._persistSession(session);
          }
        }
      }
    }
    this.emitFleetChanged();
  }

  getWaitingSessions() {
    const list = [];
    for (const entry of this._pendingPermissions.values()) {
      const s = this._sessions.get(entry.localId);
      if (!s) continue;
      list.push({
        ...entry.requestData,
        localId: s.localId,
        agentId: s.agentId,
        sessionTitle: redactSensitiveText(s.title || ''),
        permId: entry.permId,
        id: entry.permId,
      });
    }
    return list;
  }

  getNextWaitingSession(afterLocalId) {
    const waiting = this.getWaitingSessions();
    if (waiting.length === 0) return null;
    if (!afterLocalId) return waiting[0];
    const idx = waiting.findIndex((w) => w.localId === String(afterLocalId));
    if (idx === -1 || idx + 1 >= waiting.length) return waiting[0];
    return waiting[idx + 1];
  }

  _serializeQueue(session) {
    return (session.promptQueue || []).map((q) => ({
      id: q.id,
      text: q.text,
      attachmentCount: Array.isArray(q.attachments) ? q.attachments.length : 0,
    }));
  }

  _buildSummaryFromSession(s, persistedOnly = false) {
    const turns = Array.isArray(s.turns) ? s.turns : [];
    const sanitizedTurns = persistedOnly ? turns : turns.map((t) => this.sessionStore._sanitizeTurn(t, false));
    const lastTurn = sanitizedTurns.length > 0 ? sanitizedTurns[sanitizedTurns.length - 1] : null;
    const latestFiles = lastTurn && Array.isArray(lastTurn.changedFiles) ? lastTurn.changedFiles : [];
    return {
      localId: s.localId,
      remoteSessionId: s.remoteSessionId || null,
      agentId: s.agentId || 'antigravity',
      title: redactSensitiveText(s.title || ''),
      state: persistedOnly ? (s.unread ? 'completed_unread' : 'disconnected') : s.state,
      unread: Boolean(s.unread || s.state === 'completed_unread'),
      connected: persistedOnly ? false : Boolean(s.client && s.client.connected),
      isPrompting: persistedOnly ? false : Boolean(s.isPrompting),
      permissionMode: s.permissionMode || 'ask',
      queueLength: persistedOnly ? 0 : (Array.isArray(s.promptQueue) ? s.promptQueue.length : 0),
      liveActivity: persistedOnly ? '' : redactSensitiveText(s.liveActivity || ''),
      overlapFiles: persistedOnly ? [] : [...(s.overlapFiles || [])],
      turnCount: sanitizedTurns.length,
      latestTurnId: lastTurn ? lastTurn.id : null,
      latestChangedFiles: latestFiles,
      turns: sanitizedTurns,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      lastInteractionAt: s.lastInteractionAt || s.updatedAt,
      persistedOnly: Boolean(persistedOnly),
      forkedFromLocalId: s.forkedFromLocalId,
      handoffFromLocalId: s.handoffFromLocalId,
      handoffFromAgentId: s.handoffFromAgentId,
    };
  }

  listFleetSummaries() {
    const wsRoot = getWorkspaceRoot();
    const out = [];
    const seen = new Set();
    for (const s of this._sessions.values()) {
      seen.add(s.localId);
      out.push(this._buildSummaryFromSession(s, false));
    }
    const stored = this.sessionStore.listSessions({ workspaceRoot: wsRoot });
    for (const st of stored) {
      if (!st || !st.localId || seen.has(st.localId)) continue;
      seen.add(st.localId);
      out.push(this._buildSummaryFromSession(st, true));
    }
    return out;
  }

  getSessionSnapshot(localId) {
    if (!localId) return null;
    const id = String(localId);
    const live = this._sessions.get(id);
    if (!live) {
      const stored = this.sessionStore.getSession(id);
      return stored ? this._buildSummaryFromSession(stored, true) : null;
    }
    const summary = this._buildSummaryFromSession(live, false);
    const pendingList = this.getWaitingSessions().filter((w) => w.localId === id);
    return {
      ...summary,
      draftText: live.draftText || '',
      prefillPrompt: live.prefillPrompt || '',
      queue: this._serializeQueue(live),
      attachments: (live.pendingAttachments || []).map(({ id: attId, label }) => ({ id: attId, label })),
      modes: live.modes || null,
      configOptions: Array.isArray(live.configOptions) ? [...live.configOptions] : [],
      commands: Array.isArray(live.availableCommands) ? [...live.availableCommands] : [],
      implicitContextEnabled: live.implicitContextEnabled !== false,
      implicitContext: live.implicitContext || null,
      pendingPermission: pendingList[0] || null,
      lastError: live.lastError || '',
    };
  }

  getFleetStatusSummary() {
    const sessions = this.listFleetSummaries();
    const waitingSessions = this.getWaitingSessions();
    let liveCount = 0;
    let runningCount = 0;
    let unreadCount = 0;
    let overlapCount = 0;
    for (const s of sessions) {
      if (s.connected) liveCount += 1;
      if (s.state === 'running') runningCount += 1;
      if (s.state === 'completed_unread' || s.unread) unreadCount += 1;
      if (Array.isArray(s.overlapFiles) && s.overlapFiles.length > 0) overlapCount += 1;
    }
    return {
      totalCount: sessions.length,
      liveCount,
      runningCount,
      waitingCount: waitingSessions.length,
      unreadCount,
      overlapCount,
      maxConcurrentSessions: this.getMaxConcurrentSessions(),
      focusedSessionId: this._focusedSessionId,
      waitingSessions,
      waitingItems: waitingSessions,
      sessions,
    };
  }

  emitFleetChanged() {
    if (this._disposed) return;
    this.emit('fleetChanged', this.getFleetStatusSummary());
  }

  async openWorkspaceFileLocation(rawPath, line) {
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

  async dispose() {
    this._disposed = true;
    const disposeTasks = [];
    for (const s of this._sessions.values()) {
      s.sessionGen += 1;
      this._finalizeActiveTurnAsInterrupted(s);
      s.promptQueue = [];
      this._cancelPendingPermissionsForSession(s.localId);
      this._clearToolCallMetaCache(s);
      s.modes = null;
      s.slotReserved = false;
      if (s.client) {
        const c = s.client;
        s.client = null;
        disposeTasks.push(c.dispose().catch(() => {}));
      }
    }
    await Promise.all(disposeTasks);
    this._sessions.clear();
    this._pathWriteHistory.clear();
    this._pathEvictedActiveRev.clear();
    this._pendingPermissions.clear();
    try {
      await this.sessionStore.flush();
    } catch (_) {}
    this.removeAllListeners();
  }
}

class AcpChatViewProvider {
  constructor(options) {
    const opts = options && typeof options === 'object' ? options : {};
    this.reportHostEvent = opts.reportHostEvent || (() => {});
    this.reportHostSpan = opts.reportHostSpan || null;
    this.writeHostClipboard = opts.writeHostClipboard || null;
    this.extensionVersion = (options && options.extensionVersion) || '0.13.1';
    this.extensionContext = opts.extensionContext || null;
    this.snapshotProvider = opts.snapshotProvider || null;

    this.ownsSessionManager = !opts.sessionManager;
    this.sessionManager = opts.sessionManager || new AcpSessionManager(opts);
    this.webviewView = null;
    this.focusedSessionId = this.sessionManager._focusedSessionId || null;
    this._managerListeners = [];
    this._bindSessionManager();
  }

  _bindSessionManager() {
    const bind = (ev, handler) => {
      this.sessionManager.on(ev, handler);
      this._managerListeners.push([ev, handler]);
    };

    const forwardFocused = (type) => (payload) => {
      if (!payload || payload.localId !== this.focusedSessionId) return;
      const { localId: _omit, ...rest } = payload;
      this._post({ type, ...rest });
    };

    for (const ev of [
      'turnStart', 'sessionUpdate', 'turnEnd', 'turnError', 'turnChanges',
      'permissionRequest', 'clearPermissions', 'status', 'modes', 'configOptions',
      'queue', 'attachments', 'cleared', 'error', 'needsSetup', 'needsLogin',
      'stderr', 'prefillPrompt', 'permissionMode', 'implicitContext',
    ]) {
      bind(ev, forwardFocused(ev));
    }

    bind('sessionRestored', (payload) => {
      if (!payload) return;
      if (payload.localId && payload.localId !== this.focusedSessionId) {
        this.focusedSessionId = payload.localId;
      }
      this._post({ type: 'sessionRestored', session: payload.session, mode: payload.mode || '' });
    });

    bind('overlapWarning', (payload) => {
      if (!payload) return;
      this._post({ type: 'overlapWarning', localId: payload.localId, files: payload.files || [] });
    });

    bind('focusChanged', (payload) => {
      if (!payload || !payload.localId) return;
      if (payload.localId !== this.focusedSessionId) {
        this.focusedSessionId = payload.localId;
        this._postSessionFocused(payload.localId);
      }
    });

    bind('fleetChanged', (summary) => {
      if (!summary) return;
      this._post({
        type: 'fleetUpdate',
        ...summary,
        focusedSessionId: this.focusedSessionId,
      });
      this._post({
        type: 'triageUpdate',
        items: summary.waitingSessions || [],
      });
    });
  }

  _ensureFocusedSession(opts = {}) {
    if (this.focusedSessionId) {
      const existing = this.sessionManager._getOrHydrateSession(this.focusedSessionId);
      if (existing) return existing;
    }
    const created = this.sessionManager._createSessionRecord({
      agentId: opts.agentId || this.sessionManager._getDefaultAgentId(),
      permissionMode: opts.permissionMode || this.sessionManager._getDefaultPermissionMode(),
      _autoPlaceholder: Boolean(opts._autoPlaceholder),
    });
    this.sessionManager._sessions.set(created.localId, created);
    this.focusedSessionId = created.localId;
    this.sessionManager._focusedSessionId = created.localId;
    return created;
  }

  _ensureFocusedSessionId() {
    return this._ensureFocusedSession().localId;
  }

  // Legacy compatibility property proxies
  get sessionStore() { return this.sessionManager.sessionStore; }
  get activeAgentId() { return this._ensureFocusedSession().agentId; }
  set activeAgentId(v) {
    const s = this._ensureFocusedSession();
    s._autoPlaceholder = false;
    s.agentId = String(v || 'antigravity');
  }
  get permissionMode() { return this._ensureFocusedSession().permissionMode; }
  set permissionMode(v) {
    const s = this._ensureFocusedSession();
    s._autoPlaceholder = false;
    s.permissionMode = normalizePermissionMode(v);
  }
  get isPrompting() { return this._ensureFocusedSession().isPrompting; }
  set isPrompting(v) {
    const s = this._ensureFocusedSession();
    s._autoPlaceholder = false;
    s.isPrompting = Boolean(v);
  }
  get promptQueue() { return this._ensureFocusedSession().promptQueue; }
  set promptQueue(v) {
    const s = this._ensureFocusedSession();
    s._autoPlaceholder = false;
    s.promptQueue = Array.isArray(v) ? v : [];
  }
  get _turnCancelled() { return this._ensureFocusedSession()._turnCancelled; }
  set _turnCancelled(v) { this._ensureFocusedSession()._turnCancelled = Boolean(v); }
  get activeTurnId() { return this._ensureFocusedSession().activeTurnId; }
  set activeTurnId(v) {
    const s = this._ensureFocusedSession();
    s._autoPlaceholder = false;
    s.activeTurnId = v;
  }
  get activeTurnRecord() { return this._ensureFocusedSession().activeTurnRecord; }
  set activeTurnRecord(v) { this._ensureFocusedSession().activeTurnRecord = v; }
  get turnSnapshots() { return this._ensureFocusedSession().turnSnapshots; }
  get toolCallMetadataCache() { return this._ensureFocusedSession().toolCallMetadataCache; }
  get evictedUnsafeToolCallIds() { return this._ensureFocusedSession().evictedUnsafeToolCallIds; }
  get evictedUnsafeOverflow() { return this._ensureFocusedSession().evictedUnsafeOverflow; }
  set evictedUnsafeOverflow(v) { this._ensureFocusedSession().evictedUnsafeOverflow = Boolean(v); }
  get modes() { return this._ensureFocusedSession().modes; }
  set modes(v) { this._ensureFocusedSession().modes = v; }
  get configOptions() { return this._ensureFocusedSession().configOptions; }
  set configOptions(v) { this._ensureFocusedSession().configOptions = Array.isArray(v) ? v : []; }
  get availableCommands() { return this._ensureFocusedSession().availableCommands; }
  set availableCommands(v) { this._ensureFocusedSession().availableCommands = Array.isArray(v) ? v : []; }
  get sessionTitle() { return this._ensureFocusedSession().title; }
  set sessionTitle(v) { this._ensureFocusedSession().title = redactSensitiveText(String(v || '')); }
  get pendingAttachments() { return this._ensureFocusedSession().pendingAttachments; }
  set pendingAttachments(v) { this._ensureFocusedSession().pendingAttachments = Array.isArray(v) ? v : []; }
  get currentLocalSessionId() { return this.focusedSessionId; }
  set currentLocalSessionId(v) { this.focusedSessionId = v ? String(v) : null; }
  get currentSessionTurns() { return this._ensureFocusedSession().turns; }
  set currentSessionTurns(v) { this._ensureFocusedSession().turns = Array.isArray(v) ? v : []; }
  get client() {
    const s = this.focusedSessionId ? this.sessionManager._sessions.get(this.focusedSessionId) : null;
    return s ? s.client : null;
  }
  set client(v) { this._ensureFocusedSession().client = v; }
  get pendingPermissions() {
    const map = new Map();
    const fid = this.focusedSessionId;
    for (const [k, entry] of this.sessionManager._pendingPermissions.entries()) {
      if (entry.localId === fid) map.set(k, entry.resolve);
    }
    return map;
  }

  // Legacy compatibility internal method proxies
  _handlePermissionFromAgent(params) {
    return this.sessionManager._handlePermissionFromAgent(this._ensureFocusedSessionId(), params);
  }
  _recordPreTurnSnapshot(absPath) {
    return this.sessionManager._recordPreTurnSnapshot(this._ensureFocusedSessionId(), absPath);
  }
  _undoTurnChanges(turnId) {
    return this.sessionManager.undoTurnChanges(this._ensureFocusedSessionId(), turnId);
  }
  _setCachedToolCallMeta(toolCallId, meta) {
    return this.sessionManager._setCachedToolCallMeta(this._ensureFocusedSessionId(), toolCallId, meta);
  }
  _getCachedToolCallMeta(toolCallId) {
    return this.sessionManager._getCachedToolCallMeta(this._ensureFocusedSessionId(), toolCallId);
  }
  _disconnectClient(options) {
    return this.sessionManager.disconnectSession(this._ensureFocusedSessionId(), options);
  }
  _sendPrompt(rawText, explicitAttachmentsOverride) {
    return this.sessionManager.sendPrompt(this._ensureFocusedSessionId(), rawText, explicitAttachmentsOverride);
  }
  _ensureConnected(forceReconnect, connectOpts) {
    return this.sessionManager.connectSession(this._ensureFocusedSessionId(), {
      ...(connectOpts && typeof connectOpts === 'object' ? connectOpts : {}),
      forceReconnect: Boolean(forceReconnect),
    });
  }
  async _reopenSession(localId, options) {
    const targetId = String(localId || '');
    const curId = this.focusedSessionId;
    if (curId && curId !== targetId) {
      const cur = this.sessionManager._sessions.get(curId);
      const isBusy = Boolean(
        cur &&
          (cur.state === 'running' ||
            cur.state === 'awaiting_approval' ||
            cur.state === 'connecting' ||
            cur.isPrompting ||
            (Array.isArray(cur.promptQueue) && cur.promptQueue.length > 0))
      );
      if (cur && cur.client && !isBusy) {
        await this.sessionManager.disconnectSession(curId, { preserveTitle: true });
      }
    }
    return await this.sessionManager.reopenSession(localId, options);
  }
  _openTurnDiff(turnId, requestedPath) {
    return this.sessionManager.openTurnDiff(this._ensureFocusedSessionId(), turnId, requestedPath);
  }

  isViewVisible() {
    return Boolean(this.webviewView && this.webviewView.visible);
  }

  async focusSession(localId) {
    const session = this.sessionManager._getOrHydrateSession(localId);
    if (!session) return null;
    this.focusedSessionId = session.localId;
    await this.sessionManager.setSidebarFocus(session.localId, this.isViewVisible());
    this._postSessionFocused(session.localId);
    return this.sessionManager.getSessionSnapshot(session.localId);
  }

  _postSessionFocused(localId) {
    const snap = this.sessionManager.getSessionSnapshot(localId);
    if (!snap) return;
    this._post({
      type: 'sessionFocused',
      session: snap,
      draftText: snap.draftText || '',
      overlapFiles: snap.overlapFiles || [],
      queue: snap.queue || [],
      attachments: snap.attachments || [],
      modes: snap.modes || null,
      configOptions: snap.configOptions || [],
      permissionMode: snap.permissionMode || 'ask',
      connected: Boolean(snap.connected),
      agentId: snap.agentId,
      sessionTitle: snap.title || '',
      pendingPermission: snap.pendingPermission || null,
    });
  }

  resolveWebviewView(webviewView) {
    this.webviewView = webviewView;
    const cfg = vscode.workspace && typeof vscode.workspace.getConfiguration === 'function'
      ? vscode.workspace.getConfiguration('kucode')
      : null;
    const defaultAgent = getApplicationSetting(cfg, 'acp.defaultAgent', 'antigravity') || 'antigravity';
    const defaultPerm = normalizePermissionMode(getApplicationSetting(cfg, 'acp.permissionMode', 'ask'));
    const focused = this._ensureFocusedSession({
      agentId: defaultAgent,
      permissionMode: defaultPerm,
      _autoPlaceholder: true,
    });
    if (focused._autoPlaceholder) {
      focused.agentId = defaultAgent;
      focused.permissionMode = defaultPerm;
    }
    this.sessionManager.setSidebarFocus(focused.localId, Boolean(webviewView.visible)).catch(() => {});

    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.buildWebviewHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((msg) => {
      return this._handleWebviewMessage(msg).catch((err) => {
        const message = redactErrorMessage(err && err.message ? err.message : String(err));
        this._post({ type: 'error', message });
      });
    });

    if (typeof webviewView.onDidChangeVisibility === 'function') {
      webviewView.onDidChangeVisibility(() => {
        this.sessionManager.setSidebarFocus(this.focusedSessionId, Boolean(webviewView.visible)).catch(() => {});
      });
    }

    webviewView.onDidDispose(() => {
      this.sessionManager.setSidebarFocus(this.focusedSessionId, false).catch(() => {});
      this.webviewView = null;
      if (this.ownsSessionManager) {
        this.sessionManager.dispose().catch(() => {});
      }
    });
  }

  pushImplicitContext() {
    const s = this._ensureFocusedSession();
    const ctx = this.sessionManager._collectActiveEditorContext();
    s.implicitContext = this.sessionManager._toPublicImplicitContext(ctx);
    this._post({
      type: 'implicitContext',
      enabled: s.implicitContextEnabled,
      context: s.implicitContext,
    });
    return s.implicitContext;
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
    const s = this._ensureFocusedSession();
    const clipped = text.length > 32 * 1024 ? text.slice(0, 32 * 1024) + '\n...[truncated]' : text;
    s.pendingAttachments.push({
      id: 'att-' + Date.now() + '-' + (++this.sessionManager._nextQueueSeq),
      label: `${relPath}:L${startLine}-L${endLine}`,
      path: absPath,
      startLine,
      endLine,
      text: clipped,
    });
    if (this.webviewView && typeof this.webviewView.show === 'function') {
      this.webviewView.show(true);
    }
    this._post({
      type: 'attachments',
      items: s.pendingAttachments.map(({ id, label }) => ({ id, label })),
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
    parts.push(diagLines.length > 0 ? diagLines.join('\n') : '(No diagnostic details provided)');
    if (codeContext) {
      parts.push('\nCode context:\n' + codeContext);
    }

    const s = this._ensureFocusedSession();
    const startLine = range && range.start ? range.start.line + 1 : 1;
    const endLine = range && range.end ? range.end.line + 1 : startLine;
    const attachment = {
      id: 'att-' + Date.now() + '-' + (++this.sessionManager._nextQueueSeq),
      label: `Problems: ${relPath}:L${startLine}`,
      path: safePath,
      startLine,
      endLine,
      text: parts.join('\n'),
    };
    s.pendingAttachments.push(attachment);
    if (this.webviewView && typeof this.webviewView.show === 'function') {
      this.webviewView.show(true);
    }
    this._post({
      type: 'attachments',
      items: s.pendingAttachments.map(({ id, label }) => ({ id, label })),
    });
    const promptText = `Fix the diagnostics in ${relPath}.`;
    if (options && options.autoSend === true) {
      await this.sessionManager.sendPrompt(s.localId, promptText);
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
    for (const [ev, handler] of this._managerListeners) {
      this.sessionManager.removeListener(ev, handler);
    }
    this._managerListeners = [];
    this.webviewView = null;
    if (this.ownsSessionManager) {
      await this.sessionManager.dispose();
    } else if (this.sessionManager) {
      await this.sessionManager.setSidebarFocus(this.focusedSessionId, false);
    }
  }

  _post(payload) {
    if (this.webviewView && this.webviewView.webview) {
      this.webviewView.webview.postMessage(payload);
    }
  }

  _getHistoryItems() {
    const wsRoot = getWorkspaceRoot();
    const sessions = this.sessionManager.sessionStore.listSessions({ workspaceRoot: wsRoot });
    return sessions.map((s) => ({
      localId: s.localId,
      remoteSessionId: s.remoteSessionId || null,
      agentId: s.agentId || 'antigravity',
      title: redactSensitiveText(s.title || ''),
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      turnCount: Array.isArray(s.turns) ? s.turns.length : 0,
    }));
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

    let focused = this._ensureFocusedSession({ _autoPlaceholder: true });
    const wsRoot = getWorkspaceRoot();
    let restoredSession = null;

    if (autoRestore && focused._autoPlaceholder && focused.turns.length === 0 && !focused.client) {
      const last = this.sessionManager.sessionStore.getLastActiveSession(wsRoot);
      if (last) {
        const placeholderId = focused.localId;
        this.sessionManager._sessions.delete(placeholderId);
        focused = this.sessionManager._getOrHydrateSession(last.localId);
        focused.pendingHandoffContext = this.sessionManager.sessionStore.buildHandoffContext(last);
        if (last.agentId && agentsMap[last.agentId]) {
          focused.agentId = last.agentId;
        }
        this.focusedSessionId = focused.localId;
        this.sessionManager._focusedSessionId = focused.localId;
        restoredSession = last;
      }
    } else if (focused.turns.length > 0) {
      restoredSession = this.sessionManager.sessionStore.getSession(focused.localId) || this.sessionManager.getSessionSnapshot(focused.localId);
    }

    if (!agentsMap[focused.agentId] && agents.length > 0) {
      focused.agentId = agents[0].id;
    }

    const ctx = this.sessionManager._collectActiveEditorContext();
    focused.implicitContext = this.sessionManager._toPublicImplicitContext(ctx);
    const historyItems = this._getHistoryItems();
    const fleet = this.sessionManager.getFleetStatusSummary();

    this._post({
      type: 'bootstrap',
      agents,
      activeAgentId: focused.agentId,
      permissionMode: focused.permissionMode,
      connected: Boolean(focused.client && focused.client.connected),
      sessionId: focused.client ? focused.client.sessionId : null,
      agentInfo: focused.client ? focused.client.agentInfo : null,
      sessionTitle: focused.title || '',
      modes: focused.modes,
      configOptions: focused.configOptions,
      commands: focused.availableCommands,
      attachments: focused.pendingAttachments.map(({ id, label }) => ({ id, label })),
      implicitContext: focused.implicitContext,
      implicitContextEnabled: focused.implicitContextEnabled,
      restoredSession,
      historyCount: historyItems.length,
      queue: this.sessionManager._serializeQueue(focused),
      focusedSessionId: this.focusedSessionId,
      fleet,
      draftText: focused.draftText || '',
      overlapFiles: focused.overlapFiles || [],
    });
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
      const rels = this.sessionManager._collectOpenTabRelPaths();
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
          entries.push({ label: relPath, description: `${diags.length} 件`, uri, diags, relPath });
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
    const s = this._ensureFocusedSession();
    const clipped = content.length > 32 * 1024 ? content.slice(0, 32 * 1024) + '\n...[truncated]' : content;
    s.pendingAttachments.push({
      id: 'att-' + Date.now() + '-' + (++this.sessionManager._nextQueueSeq),
      label: relPath || path.basename(validated),
      path: validated,
      startLine: 1,
      endLine: clipped.split(/\r?\n/).length,
      text: clipped,
    });
    this._post({
      type: 'attachments',
      items: s.pendingAttachments.map(({ id, label }) => ({ id, label })),
    });
  }

  async _handleWebviewMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (
      !isWorkspaceTrusted() &&
      [
        'connect', 'newSession', 'newParallelSession', 'sendPrompt', 'runInstall', 'runLogin',
        'setConfigOption', 'setMode', 'setPermissionMode', 'switchToAllowAllSession', 'switchToAutoSession',
        'triagePermission', 'permissionDecision', 'reopenSession', 'forkSession', 'handoffSession',
        'launchParallelTasks',
      ].includes(msg.type)
    ) {
      this._post({ type: 'error', message: 'Trust this workspace before starting an ACP agent.' });
      return;
    }

    const fid = this._ensureFocusedSessionId();
    const focused = this.sessionManager._sessions.get(fid);

    switch (msg.type) {
      case 'ready':
        this._pushBootstrapState({ autoRestore: true });
        return;

      case 'refreshAgents':
        this._pushBootstrapState({ autoRestore: false });
        return;

      case 'focusSession': {
        const targetId = String(msg.localId || '');
        if (!targetId) return;
        await this.focusSession(targetId);
        return;
      }

      case 'newParallelSession': {
        const nextAgent = msg.agentId ? String(msg.agentId) : (focused ? focused.agentId : undefined);
        const created = await this.sessionManager.createSession({
          agentId: nextAgent,
          permissionMode: msg.permissionMode || (focused ? focused.permissionMode : undefined),
          focus: true,
        });
        this.focusedSessionId = created.localId;
        this._postSessionFocused(created.localId);
        if (msg.connect === true) {
          await this.sessionManager.connectSession(created.localId);
        }
        return;
      }

      case 'selectAgent':
      case 'setAgent': {
        const nextId = String(msg.agentId || msg.id || '').trim();
        if (nextId && focused && nextId !== focused.agentId) {
          const switched = await this.sessionManager.setAgentForSwitch(focused.localId, nextId, { focus: true });
          if (switched && switched.localId) {
            this.focusedSessionId = switched.localId;
          }
        }
        this._pushBootstrapState({ autoRestore: false });
        return;
      }

      case 'setPermissionMode':
        await this.sessionManager.switchPermissionMode(fid, msg.mode, { persist: msg.persist !== false });
        return;

      case 'switchToAutoSession':
        await this.sessionManager.switchPermissionMode(fid, 'auto', { persist: false });
        if (msg.permId && msg.optionId) {
          this.sessionManager.resolvePermission(String(msg.permId), String(msg.optionId));
        }
        return;

      case 'switchToAllowAllSession':
        await this.sessionManager.switchPermissionMode(fid, 'allowAll', { persist: false });
        this.reportHostEvent('INFO', 'ext.acp', 'Switched ACP permission mode to allowAll (session-only)');
        if (msg.permId && msg.optionId) {
          this.sessionManager.resolvePermission(String(msg.permId), String(msg.optionId));
        }
        return;

      case 'triagePermission': {
        const permId = String(msg.permId || '');
        const entry = this.sessionManager._pendingPermissions.get(permId);
        const targetLocalId = entry ? entry.localId : null;
        this.sessionManager.resolvePermission(permId, msg.optionId ? String(msg.optionId) : null);
        if (msg.jump && targetLocalId) {
          await this.focusSession(targetLocalId);
        }
        return;
      }

      case 'updateDraft':
        this.sessionManager.setDraftText(fid, msg.text || '');
        return;

      case 'toggleImplicitContext':
        if (focused) {
          focused.implicitContextEnabled = typeof msg.enabled === 'boolean' ? msg.enabled : !focused.implicitContextEnabled;
        }
        this.pushImplicitContext();
        return;

      case 'pickContext':
        await this._handlePickContext(msg.kind);
        return;

      case 'insertCode': {
        const editor = vscode.window && vscode.window.activeTextEditor;
        if (editor && typeof editor.edit === 'function') {
          const insertText = String(msg.text || '');
          const pos = editor.selection && editor.selection.active ? editor.selection.active : null;
          await editor.edit((eb) => {
            if (pos && typeof eb.insert === 'function') eb.insert(pos, insertText);
            else if (editor.selection && typeof eb.replace === 'function') eb.replace(editor.selection, insertText);
          });
        }
        return;
      }

      case 'openTurnDiff':
        await this.sessionManager.openTurnDiff(fid, msg.turnId, msg.path);
        return;

      case 'undoTurnChanges':
        await this.sessionManager.undoTurnChanges(fid, msg.turnId);
        return;

      case 'keepTurnChanges':
        this.sessionManager.keepTurnChanges(fid, msg.turnId);
        return;

      case 'setConfigOption':
        await this.sessionManager.setConfigOption(fid, msg.configId, msg.value, msg.optionType);
        return;

      case 'setMode':
        await this.sessionManager.setMode(fid, msg.modeId);
        return;

      case 'connect':
        await this.sessionManager.connectSession(fid, { forceReconnect: true });
        return;

      case 'newSession': {
        const nextAgentId = focused ? focused.agentId : undefined;
        const nextPermMode = focused ? focused.permissionMode : undefined;
        const nextImplicit = focused ? focused.implicitContextEnabled : true;
        if (focused) {
          focused.promptQueue = [];
          this.sessionManager.emit('queue', { localId: fid, items: [] });
          await this.sessionManager.disconnectSession(fid, { preserveTitle: true });
          const mcPinned = (this.sessionManager._missionControlPaneIds || []).includes(fid);
          const isEmptyUnpersisted =
            focused.turns.length === 0 &&
            !focused.title &&
            !focused.forkedFromLocalId &&
            !focused.handoffFromLocalId &&
            !focused.draftText &&
            !mcPinned &&
            !this.sessionManager.sessionStore.getSession(fid);
          if (isEmptyUnpersisted) {
            this.sessionManager._sessions.delete(fid);
          }
        }
        const created = await this.sessionManager.createSession({
          agentId: nextAgentId,
          permissionMode: nextPermMode,
          implicitContextEnabled: nextImplicit,
          focus: false,
        });
        this.focusedSessionId = created.localId;
        await this.sessionManager.setSidebarFocus(created.localId, this.isViewVisible());
        this._postSessionFocused(created.localId);
        this._post({ type: 'cleared' });
        await this.sessionManager.connectSession(created.localId, { forceReconnect: true, freshSession: true });
        return;
      }

      case 'sendPrompt':
        if (focused) focused.draftText = '';
        await this.sessionManager.sendPrompt(fid, String(msg.text || ''));
        return;

      case 'removeQueuedPrompt':
        if (focused) {
          const targetId = String(msg.id || '');
          focused.promptQueue = focused.promptQueue.filter((q) => q.id !== targetId);
          this._post({ type: 'queue', items: this.sessionManager._serializeQueue(focused) });
          this.sessionManager.emitFleetChanged();
        }
        return;

      case 'clearQueue':
        if (focused) {
          focused.promptQueue = [];
          this._post({ type: 'queue', items: [] });
          this.sessionManager.emitFleetChanged();
        }
        return;

      case 'cancel':
        this.sessionManager.cancelSession(fid);
        return;

      case 'stopSession':
        this.sessionManager.cancelSession(String(msg.localId || fid));
        return;

      case 'closeSession':
        await this.sessionManager.closeAndDisconnectSession(String(msg.localId || fid));
        return;

      case 'forkSession': {
        const forked = await this.sessionManager.forkSession(String(msg.localId || fid), {
          targetAgentId: msg.targetAgentId,
          focus: true,
        });
        this.focusedSessionId = forked.localId;
        this._postSessionFocused(forked.localId);
        return;
      }

      case 'handoffSession': {
        const handed = await this.sessionManager.handoffSession(
          String(msg.localId || fid),
          String(msg.targetAgentId || '')
        );
        this.focusedSessionId = handed.localId;
        await this.sessionManager.setSidebarFocus(handed.localId, this.isViewVisible());
        this._postSessionFocused(handed.localId);
        if (handed.prefillPrompt) {
          this._post({ type: 'prefillPrompt', text: handed.prefillPrompt });
        }
        return;
      }

      case 'openMissionControl':
        if (vscode.commands && typeof vscode.commands.executeCommand === 'function') {
          await vscode.commands.executeCommand('kucode.openAgentMissionControl', {
            mode: msg.mode || 'split',
            focusSessionId: msg.focusSessionId || this.focusedSessionId,
          });
        }
        return;

      case 'jumpToWaiting':
        if (vscode.commands && typeof vscode.commands.executeCommand === 'function') {
          await vscode.commands.executeCommand('kucode.jumpToWaitingAcpSession');
        }
        return;

      case 'listHistory':
      case 'openHistory': {
        const items = this._getHistoryItems();
        if (
          focused &&
          focused.client &&
          focused.client.connected &&
          typeof focused.client.supportsListSessions === 'function' &&
          focused.client.supportsListSessions()
        ) {
          try {
            const remoteResp = await focused.client.listSessions();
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
                agentId: focused.agentId,
                title: redactSensitiveText(r.title || r.sessionId),
                createdAt: Number(r.createdAt) || Date.now(),
                updatedAt: Number(r.updatedAt) || Date.now(),
                turnCount: 0,
                remoteOnly: true,
              };
              this.sessionManager._remoteSessionsCache.set(remoteEntry.localId, remoteEntry);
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

      case 'reopenSession':
        await this._reopenSession(msg.localId, {
          remoteSessionId: msg.remoteSessionId,
          agentId: msg.agentId,
        });
        return;

      case 'deleteSession': {
        const delId = String(msg.localId || '');
        await this.sessionManager.deleteSession(delId);
        if (this.focusedSessionId === delId) {
          this.focusedSessionId = null;
        }
        this._post({ type: 'historyList', items: this._getHistoryItems() });
        return;
      }

      case 'permissionDecision':
        this.sessionManager.resolvePermission(String(msg.permId || ''), msg.optionId ? String(msg.optionId) : null);
        return;

      case 'attachSelection':
        await this.attachActiveSelection();
        return;

      case 'removeAttachment':
        if (focused) {
          focused.pendingAttachments = focused.pendingAttachments.filter((a) => a.id !== msg.id);
          this._post({
            type: 'attachments',
            items: focused.pendingAttachments.map(({ id, label }) => ({ id, label })),
          });
        }
        return;

      case 'runInstall': {
        const agent = getConfiguredAgents()[focused ? focused.agentId : 'antigravity'];
        const cmd = (agent && agent.installCommand) || DEFAULT_AGENT_PRESETS.antigravity.installCommand;
        await this.openInTerminal(cmd, 'KuCode: ' + (agent ? agent.label : 'Agent Setup'));
        return;
      }

      case 'runLogin': {
        const agent = getConfiguredAgents()[focused ? focused.agentId : 'antigravity'];
        const cmd = (agent && agent.loginCommand) || DEFAULT_AGENT_PRESETS.antigravity.loginCommand;
        await this.openInTerminal(cmd, 'KuCode: ' + (agent ? agent.label : 'Agent Login'));
        return;
      }

      case 'openLocation':
        await this.sessionManager.openWorkspaceFileLocation(String(msg.path || ''), Number(msg.line) || 1);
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

  buildWebviewHtml(webview) {
    const nonce = createNonce();
    const cspSource = (webview && webview.cspSource) || '';
    const sharedDomHelpers = buildSharedWebviewDomHelpersScript();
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
  ${SHARED_WEBVIEW_CSS}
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
      <button id="missionBtn" class="icon-btn" title="Mission Control (並列エージェント監視)" aria-label="Mission Control">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="2.5" width="5" height="11" rx="1"/><rect x="9" y="2.5" width="5" height="11" rx="1"/></svg>
      </button>
      <button id="historyBtn" class="icon-btn" title="History (セッション履歴 & Hub)" aria-label="History">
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
  <div id="sessionStrip" class="session-strip"></div>
  <div id="triageBar" class="triage-bar"></div>
  <div id="overlapBanner" class="overlap-banner"></div>
  <div id="overviewDrawer" class="overview-drawer"></div>
  <div id="configBar" class="config-bar"></div>
  <div id="historyPanel" class="history-panel">
    <div class="history-head">
      <span id="historyTitle">Sessions Hub</span>
      <button id="historyCloseBtn" class="icon-btn" title="閉じる">×</button>
    </div>
    <div class="history-controls">
      <input id="historySearchInput" class="search-input" type="search" placeholder="Search sessions...">
      <select id="historyAgentFilter" class="pill-select" title="Agent Filter">
        <option value="all">All Agents</option>
      </select>
    </div>
    <div id="historyFilterTabs" class="filter-tabs">
      <button class="filter-tab active" data-filter="all">All</button>
      <button class="filter-tab" data-filter="active">Active</button>
      <button class="filter-tab" data-filter="waiting">Waiting</button>
      <button class="filter-tab" data-filter="unread">Unread</button>
      <button class="filter-tab" data-filter="history">History</button>
    </div>
    <div id="historyListItems" class="history-list-items"></div>
  </div>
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
      <div class="empty-sub">Ask questions, fix diagnostics, or run parallel ACP agents.</div>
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
  const postMsg = (payload) => vscode.postMessage(payload);
  ${sharedDomHelpers}
  const agentSelect = document.getElementById('agentSelect');
  const permSelect = document.getElementById('permSelect');
  const modeSelect = document.getElementById('modeSelect');
  const modelSelect = document.getElementById('modelSelect');
  const connectBtn = document.getElementById('connectBtn');
  const newBtn = document.getElementById('newBtn');
  const missionBtn = document.getElementById('missionBtn');
  const historyBtn = document.getElementById('historyBtn');
  const historyCloseBtn = document.getElementById('historyCloseBtn');
  const settingsBtn = document.getElementById('settingsBtn');
  const sessionStrip = document.getElementById('sessionStrip');
  const triageBar = document.getElementById('triageBar');
  const overlapBanner = document.getElementById('overlapBanner');
  const overviewDrawer = document.getElementById('overviewDrawer');
  const configBar = document.getElementById('configBar');
  const historyPanel = document.getElementById('historyPanel');
  const historyTitle = document.getElementById('historyTitle');
  const historySearchInput = document.getElementById('historySearchInput');
  const historyAgentFilter = document.getElementById('historyAgentFilter');
  const historyFilterTabs = document.getElementById('historyFilterTabs');
  const historyListItems = document.getElementById('historyListItems');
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
  let focusedSessionId = null;
  let fleetSessionsCache = [];
  let historyItemsCache = [];
  let activeHistoryFilter = 'all';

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
    if (isNearBottom) jumpLatestBtn.classList.remove('visible');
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

  function renderOverlapBanner(files) {
    const list = Array.isArray(files) ? files : [];
    overlapBanner.textContent = '';
    if (list.length === 0) {
      overlapBanner.classList.remove('visible');
      return;
    }
    const lbl = document.createElement('span');
    lbl.textContent = '⚠ 複数セッション競合ファイル: ' + list.join(', ');
    const mcLink = document.createElement('button');
    mcLink.textContent = 'Mission Control';
    mcLink.addEventListener('click', () => postMsg({ type: 'openMissionControl', mode: 'split' }));
    overlapBanner.appendChild(lbl);
    overlapBanner.appendChild(mcLink);
    overlapBanner.classList.add('visible');
  }

  function renderSessionStrip(fleet) {
    sessionStrip.textContent = '';
    const sessions = (fleet && Array.isArray(fleet.sessions)) ? fleet.sessions : fleetSessionsCache;
    const stripItems = sessions.filter(
      (s) => s && (s.connected || s.state === 'running' || s.state === 'awaiting_approval' || s.state === 'completed_unread' || s.unread || s.localId === focusedSessionId)
    );
    if (stripItems.length <= 1 && sessions.length <= 1) {
      sessionStrip.classList.remove('visible');
      return;
    }
    const visibleItems = stripItems.length > 0 ? stripItems : sessions.slice(0, 4);
    for (const s of visibleItems) {
      const pill = document.createElement('button');
      pill.className = 'session-pill' + (s.localId === focusedSessionId ? ' active' : '') + (s.unread || s.state === 'completed_unread' ? ' unread' : '');
      pill.dataset.localId = s.localId;
      pill.setAttribute('data-local-id', s.localId);
      const dot = document.createElement('span');
      dot.className = 'state-dot state-' + (s.state || 'disconnected');
      const txt = document.createElement('span');
      const shortTitle = s.title || s.agentId || s.localId;
      const warnMark = Array.isArray(s.overlapFiles) && s.overlapFiles.length > 0 ? ' ⚠' : '';
      txt.textContent = '[' + stateBadgeLabel(s.state, s.unread) + '] ' + shortTitle + warnMark;
      pill.appendChild(dot);
      pill.appendChild(txt);
      pill.addEventListener('click', () => postMsg({ type: 'focusSession', localId: s.localId }));
      sessionStrip.appendChild(pill);
    }
    const addBtn = document.createElement('button');
    addBtn.className = 'session-pill add-pill';
    addBtn.textContent = '+';
    addBtn.title = 'New Parallel Session';
    addBtn.addEventListener('click', () => postMsg({ type: 'newParallelSession', connect: true }));
    sessionStrip.appendChild(addBtn);
    sessionStrip.classList.add('visible');
  }

  function renderTriageBar(items) {
    triageBar.textContent = '';
    const list = (Array.isArray(items) ? items : []).filter((it) => it && it.localId !== focusedSessionId);
    if (list.length === 0) {
      triageBar.classList.remove('visible');
      return;
    }
    for (const item of list) {
      const row = document.createElement('div');
      row.className = 'triage-item';
      const info = document.createElement('span');
      info.className = 'triage-info';
      info.textContent = '⚠ [' + (item.agentId || '') + '] ' + (item.sessionTitle || item.localId) + ': ' + (item.title || 'Approval required');
      const acts = document.createElement('div');
      acts.className = 'triage-actions';
      const jumpBtn = document.createElement('button');
      jumpBtn.textContent = 'Jump';
      jumpBtn.addEventListener('click', () => postMsg({ type: 'focusSession', localId: item.localId }));
      const allowOpt = findOnceAllowOption(item.options);
      const rejectOpt = findRejectOption(item.options);
      const rejectBtn = document.createElement('button');
      rejectBtn.className = 'danger';
      rejectBtn.textContent = 'Reject';
      rejectBtn.addEventListener('click', () => {
        postMsg({ type: 'triagePermission', permId: item.permId, optionId: rejectOpt ? rejectOpt.optionId : null });
      });
      acts.appendChild(jumpBtn);
      if (allowOpt) {
        const allowBtn = document.createElement('button');
        allowBtn.className = 'primary';
        allowBtn.textContent = 'Allow Once';
        allowBtn.addEventListener('click', () => {
          postMsg({ type: 'triagePermission', permId: item.permId, optionId: allowOpt.optionId });
        });
        acts.appendChild(allowBtn);
      }
      acts.appendChild(rejectBtn);
      row.appendChild(info);
      row.appendChild(acts);
      triageBar.appendChild(row);
    }
    triageBar.classList.add('visible');
  }

  function renderOverviewDrawer(fleet) {
    if (!overviewDrawer) return;
    overviewDrawer.textContent = '';
    const f = fleet || {};
    const sessions = Array.isArray(f.sessions) ? f.sessions : fleetSessionsCache;
    if (sessions.length <= 1 && !f.runningCount && !f.waitingCount && !f.unreadCount) {
      overviewDrawer.classList.remove('visible');
      return;
    }
    const meta = document.createElement('span');
    meta.className = 'muted-note';
    meta.textContent = 'Pool ' + (f.liveCount || 0) + '/' + (f.maxConcurrentSessions || 4) +
      ' · Run ' + (f.runningCount || 0) + ' · Wait ' + (f.waitingCount || 0) + ' · Unread ' + (f.unreadCount || 0);
    const acts = document.createElement('div');
    acts.className = 'overview-actions';
    const forkBtn = document.createElement('button');
    forkBtn.textContent = 'Fork';
    forkBtn.addEventListener('click', () => postMsg({ type: 'forkSession', localId: focusedSessionId }));
    const handoffBtn = document.createElement('button');
    handoffBtn.textContent = '↗ Handoff';
    handoffBtn.addEventListener('click', () => {
      const other = agentsCache.find((a) => a && a.id !== agentSelect.value);
      postMsg({ type: 'handoffSession', localId: focusedSessionId, targetAgentId: other ? other.id : agentSelect.value });
    });
    const mcBtn = document.createElement('button');
    mcBtn.textContent = 'Mission Control';
    mcBtn.addEventListener('click', () => postMsg({ type: 'openMissionControl', mode: 'split' }));
    acts.appendChild(forkBtn);
    acts.appendChild(handoffBtn);
    acts.appendChild(mcBtn);
    overviewDrawer.appendChild(meta);
    overviewDrawer.appendChild(acts);
    overviewDrawer.classList.add('visible');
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
    if (cur) modeSelect.value = cur;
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
          postMsg({ type: 'setConfigOption', configId: opt.id, value: chk.checked, optionType: 'boolean' });
        });
        wrap.appendChild(chk);
      } else {
        const sel = document.createElement('select');
        populateSelectFromConfig(sel, opt);
        sel.addEventListener('change', () => {
          postMsg({ type: 'setConfigOption', configId: opt.id, value: sel.value, optionType: 'select' });
        });
        wrap.appendChild(sel);
      }
      configBar.appendChild(wrap);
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
      renderRichContent(body, text, postMsg);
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
      if (stepCount > 0) card.workSummary.textContent = 'Completed ' + stepCount + (stepCount === 1 ? ' step' : ' steps');
      else if (currentThoughtBuf) card.workSummary.textContent = 'Thinking (completed)';
      else card.workSummary.textContent = 'Completed';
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
    const stateObj = { card, thinkingEl, workTimeline, workSummary, thoughtSection, thoughtBody, body, toolsWrap, footer, textBuf: '' };
    copyRespBtn.addEventListener('click', () => postMsg({ type: 'copyText', text: stateObj.textBuf || '' }));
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
      if (entry && entry.details) entry.details.open = false;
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
    btn.addEventListener('click', () => postMsg({ type: 'openLocation', path: locPath, line: line || 1 }));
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
    if (update.title || update.name) entry.titleSpan.textContent = label;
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
        if (p) appendLocButton(entry.locs, entry.seenPaths, p, loc.line);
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
          if (typeof c.oldText === 'string' && c.oldText.length > 0) diffLines.push('- ' + c.oldText.slice(0, 400));
          if (typeof c.newText === 'string' && c.newText.length > 0) diffLines.push('+ ' + c.newText.slice(0, 400));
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
      rm.addEventListener('click', () => postMsg({ type: 'removeAttachment', id: item.id }));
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
      rm.addEventListener('click', () => postMsg({ type: 'removeQueuedPrompt', id: q.id }));
      pill.appendChild(txt);
      pill.appendChild(rm);
      queueBar.appendChild(pill);
    }
    const clearBtn = document.createElement('button');
    clearBtn.textContent = 'クリア';
    clearBtn.addEventListener('click', () => postMsg({ type: 'clearQueue' }));
    queueBar.appendChild(clearBtn);
    queueBar.classList.add('visible');
  }

  function renderTurnChanges(turnId, files, undone) {
    currentUndoBtn = renderChangesWidget(changesBar, turnId, files, undone, isPrompting, postMsg, null);
  }

  function mergeFleetAndHistory() {
    const byId = new Map();
    for (const f of fleetSessionsCache || []) {
      if (f && f.localId) byId.set(f.localId, f);
    }
    for (const h of historyItemsCache || []) {
      if (!h || !h.localId) continue;
      if (!byId.has(h.localId)) {
        byId.set(h.localId, { ...h, state: 'disconnected', connected: false });
      }
    }
    return Array.from(byId.values());
  }

  function renderHistoryList(items) {
    if (Array.isArray(items)) {
      historyItemsCache = items;
    }
    const merged = mergeFleetAndHistory();
    const query = String((historySearchInput && historySearchInput.value) || '').trim().toLowerCase();
    const agentFilter = String((historyAgentFilter && historyAgentFilter.value) || 'all');
    const filtered = merged.filter((s) => {
      if (!s) return false;
      if (agentFilter !== 'all' && s.agentId !== agentFilter) return false;
      if (activeHistoryFilter === 'active' && !s.connected && s.state !== 'running') return false;
      if (activeHistoryFilter === 'waiting' && s.state !== 'awaiting_approval') return false;
      if (activeHistoryFilter === 'unread' && s.state !== 'completed_unread' && !s.unread) return false;
      if (activeHistoryFilter === 'history' && s.connected) return false;
      if (query) {
        const hay = ((s.title || '') + ' ' + (s.agentId || '') + ' ' + (s.liveActivity || '')).toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
    if (historyTitle) {
      historyTitle.textContent = 'Sessions Hub (' + filtered.length + '/' + merged.length + ')';
    }
    if (historyListItems.parentNode !== historyPanel) {
      historyPanel.appendChild(historyListItems);
    }
    historyListItems.textContent = '';
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted-note';
      empty.textContent = '該当するセッションはありません';
      historyListItems.appendChild(empty);
    } else {
      for (const s of filtered) {
        const row = document.createElement('div');
        row.className = 'history-item';
        const dot = document.createElement('span');
        dot.className = 'state-dot state-' + (s.state || 'disconnected');
        const main = document.createElement('div');
        main.className = 'history-item-main';
        const openBtn = document.createElement('button');
        openBtn.className = 'history-item-btn';
        const warnPrefix = Array.isArray(s.overlapFiles) && s.overlapFiles.length > 0 ? '⚠ ' : '';
        openBtn.textContent = warnPrefix + (s.title || '(無題のセッション)');
        openBtn.addEventListener('click', () => {
          historyPanel.classList.remove('visible');
          if (s.connected) postMsg({ type: 'focusSession', localId: s.localId });
          else postMsg({ type: 'reopenSession', localId: s.localId, remoteSessionId: s.remoteSessionId, agentId: s.agentId });
        });
        main.appendChild(openBtn);
        if (s.liveActivity) {
          const act = document.createElement('div');
          act.className = 'history-activity';
          act.textContent = s.liveActivity;
          main.appendChild(act);
        }
        const meta = document.createElement('span');
        meta.className = 'history-meta';
        meta.textContent = (s.agentId || '') + ' · ' + stateBadgeLabel(s.state, s.unread);
        const acts = document.createElement('div');
        acts.className = 'history-row-actions';
        if (s.state === 'running') {
          const stopB = document.createElement('button');
          stopB.className = 'icon-btn';
          stopB.textContent = '■';
          stopB.title = 'Stop';
          stopB.addEventListener('click', () => postMsg({ type: 'stopSession', localId: s.localId }));
          acts.appendChild(stopB);
        }
        if (s.connected) {
          const closeB = document.createElement('button');
          closeB.className = 'icon-btn';
          closeB.textContent = '⏏';
          closeB.title = 'Close';
          closeB.addEventListener('click', () => postMsg({ type: 'closeSession', localId: s.localId }));
          acts.appendChild(closeB);
        }
        const forkB = document.createElement('button');
        forkB.className = 'icon-btn';
        forkB.textContent = '⑂';
        forkB.title = 'Fork';
        forkB.addEventListener('click', () => {
          historyPanel.classList.remove('visible');
          postMsg({ type: 'forkSession', localId: s.localId });
        });
        const delBtn = document.createElement('button');
        delBtn.className = 'icon-btn';
        delBtn.textContent = '×';
        delBtn.title = '削除';
        delBtn.addEventListener('click', () => postMsg({ type: 'deleteSession', localId: s.localId }));
        acts.appendChild(forkB);
        acts.appendChild(delBtn);
        row.appendChild(dot);
        row.appendChild(main);
        row.appendChild(meta);
        row.appendChild(acts);
        historyListItems.appendChild(row);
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
      if (Array.from(opts).some((opt) => opt && opt.value === session.agentId)) {
        agentSelect.value = session.agentId;
      }
    }
    if (session.title) {
      statusText.textContent = (baseStatusText ? baseStatusText + ' — ' : '') + session.title;
    }
    renderTurnCards(messagesEl, session.turns || [], {
      postMsg,
      appendSimpleCard,
      agentLabel: 'Copilot (ACP)',
    });
    if (mode === 'local_handoff') {
      appendSimpleCard('system', 'History', 'ローカル履歴を復元しました（次の送信時に文脈を引き継ぎます）');
    } else if (mode === 'native') {
      appendSimpleCard('system', 'History', 'セッションを復元しました');
    }
    syncEmptyState();
    scrollBottom(true);
  }

  function renderPermissionPrompt(msg) {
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
    const onceAllow = findOnceAllowOption(opts);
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
        postMsg({ type: 'permissionDecision', permId: msg.permId, optionId: opt.optionId });
      });
      permActions.appendChild(btn);
    }
    if (permSelect.value === 'ask' && onceAllow) {
      const autoBtn = document.createElement('button');
      autoBtn.textContent = 'このセッションは Auto';
      autoBtn.addEventListener('click', () => {
        activePermission = null;
        permBar.classList.remove('visible');
        postMsg({ type: 'switchToAutoSession', permId: msg.permId, optionId: onceAllow.optionId });
      });
      permActions.appendChild(autoBtn);
    }
    if ((permSelect.value === 'ask' || permSelect.value === 'auto') && firstAllow) {
      const bypassBtn = document.createElement('button');
      bypassBtn.textContent = 'コマンドも自動承認 (このセッション)';
      bypassBtn.addEventListener('click', () => {
        activePermission = null;
        permBar.classList.remove('visible');
        postMsg({ type: 'switchToAllowAllSession', permId: msg.permId, optionId: firstAllow.optionId });
      });
      permActions.appendChild(bypassBtn);
    }
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = 'キャンセル';
    cancelBtn.addEventListener('click', () => {
      activePermission = null;
      permBar.classList.remove('visible');
      postMsg({ type: 'permissionDecision', permId: msg.permId, optionId: null });
    });
    permActions.appendChild(cancelBtn);
    permBar.classList.add('visible');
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
      if (btn && btn.classList) btn.classList.toggle('active', i === activeHintIndex);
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
            postMsg({ type: 'pickContext', kind: m.kind });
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
    postMsg({ type: 'sendPrompt', text });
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
  promptInput.addEventListener('input', () => {
    renderInputHints();
    postMsg({ type: 'updateDraft', text: promptInput.value });
  });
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
      postMsg({ type: 'permissionDecision', permId: p.permId, optionId: p.firstAllowOptionId });
    } else if (e.key === 'Escape') {
      e.preventDefault();
      const p = activePermission;
      activePermission = null;
      permBar.classList.remove('visible');
      postMsg({ type: 'permissionDecision', permId: p.permId, optionId: null });
    }
  });

  agentSelect.addEventListener('change', () => {
    hideSetupBanner();
    postMsg({ type: 'selectAgent', agentId: agentSelect.value });
  });
  permSelect.addEventListener('change', () => {
    applyPermissionModeUi(permSelect.value);
    postMsg({ type: 'setPermissionMode', mode: permSelect.value, persist: true });
  });
  modeSelect.addEventListener('change', () => {
    if (!modeSelect.value) return;
    postMsg({ type: 'setMode', modeId: modeSelect.value });
  });
  modelSelect.addEventListener('change', () => {
    if (!primaryModelConfigId) return;
    postMsg({ type: 'setConfigOption', configId: primaryModelConfigId, value: modelSelect.value, optionType: 'select' });
  });
  connectBtn.addEventListener('click', () => {
    hideSetupBanner();
    postMsg({ type: 'connect' });
  });
  newBtn.addEventListener('click', () => {
    hideSetupBanner();
    historyPanel.classList.remove('visible');
    changesBar.classList.remove('visible');
    postMsg({ type: 'newSession' });
  });
  missionBtn.addEventListener('click', () => postMsg({ type: 'openMissionControl', mode: 'split' }));
  historyBtn.addEventListener('click', () => {
    if (historyPanel.classList.contains('visible')) {
      historyPanel.classList.remove('visible');
      return;
    }
    renderHistoryList(null);
    postMsg({ type: 'listHistory' });
  });
  if (historyCloseBtn) {
    historyCloseBtn.addEventListener('click', () => historyPanel.classList.remove('visible'));
  }
  if (historySearchInput) {
    historySearchInput.addEventListener('input', () => renderHistoryList(null));
  }
  if (historyAgentFilter) {
    historyAgentFilter.addEventListener('change', () => renderHistoryList(null));
  }
  if (historyFilterTabs) {
    historyFilterTabs.addEventListener('click', (ev) => {
      const t = ev && ev.target;
      if (!t || !t.dataset || !t.dataset.filter) return;
      activeHistoryFilter = t.dataset.filter;
      for (const ch of historyFilterTabs.children) {
        if (ch && ch.classList && ch.dataset) {
          ch.classList.toggle('active', ch.dataset.filter === activeHistoryFilter);
        }
      }
      renderHistoryList(null);
    });
  }
  settingsBtn.addEventListener('click', () => configBar.classList.toggle('visible'));
  implicitChip.addEventListener('click', () => postMsg({ type: 'toggleImplicitContext' }));
  attachBtn.addEventListener('click', () => postMsg({ type: 'pickContext' }));
  sendBtn.addEventListener('click', doSend);
  stopBtn.addEventListener('click', () => postMsg({ type: 'cancel' }));
  installBtn.addEventListener('click', () => postMsg({ type: 'runInstall' }));
  loginBtn.addEventListener('click', () => postMsg({ type: 'runLogin' }));
  recheckBtn.addEventListener('click', () => {
    hideSetupBanner();
    postMsg({ type: 'refreshAgents' });
    postMsg({ type: 'connect' });
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'bootstrap': {
        agentsCache = msg.agents || [];
        agentSelect.textContent = '';
        if (historyAgentFilter) {
          historyAgentFilter.textContent = '';
          const allOpt = document.createElement('option');
          allOpt.value = 'all';
          allOpt.textContent = 'All Agents';
          historyAgentFilter.appendChild(allOpt);
        }
        for (const a of agentsCache) {
          const opt = document.createElement('option');
          opt.value = a.id;
          opt.textContent = (a.installed ? '● ' : '○ ') + a.label;
          if (a.id === msg.activeAgentId) opt.selected = true;
          agentSelect.appendChild(opt);
          if (historyAgentFilter) {
            const fOpt = document.createElement('option');
            fOpt.value = a.id;
            fOpt.textContent = a.label;
            historyAgentFilter.appendChild(fOpt);
          }
        }
        if (msg.focusedSessionId) focusedSessionId = msg.focusedSessionId;
        applyPermissionModeUi(msg.permissionMode || 'ask');
        availableCommands = msg.commands || [];
        renderModes(msg.modes || null);
        renderConfigOptions(msg.configOptions || []);
        renderAttachments(msg.attachments || []);
        renderImplicitContext(msg.implicitContextEnabled !== false, msg.implicitContext || null);
        renderQueue(msg.queue || []);
        if (msg.draftText !== undefined) {
          promptInput.value = msg.draftText || '';
          resizePromptRows();
        }
        renderOverlapBanner(msg.overlapFiles || []);
        if (msg.fleet) {
          fleetSessionsCache = Array.isArray(msg.fleet.sessions) ? msg.fleet.sessions : [];
          if (msg.fleet.focusedSessionId) focusedSessionId = msg.fleet.focusedSessionId;
          renderSessionStrip(msg.fleet);
          renderTriageBar(msg.fleet.waitingItems || msg.fleet.waitingSessions || []);
          renderOverviewDrawer(msg.fleet);
        }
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
      case 'fleetUpdate':
        fleetSessionsCache = Array.isArray(msg.sessions) ? msg.sessions : fleetSessionsCache;
        if (msg.focusedSessionId) focusedSessionId = msg.focusedSessionId;
        renderSessionStrip(msg);
        renderTriageBar(msg.waitingItems || msg.waitingSessions || []);
        renderOverviewDrawer(msg);
        if (focusedSessionId) {
          const curSess = fleetSessionsCache.find((s) => s && s.localId === focusedSessionId);
          if (curSess) renderOverlapBanner(curSess.overlapFiles || []);
        }
        if (historyPanel.classList.contains('visible')) {
          renderHistoryList(null);
        }
        break;
      case 'triageUpdate':
        renderTriageBar(msg.items || []);
        break;
      case 'overlapWarning':
        if (!msg.localId || msg.localId === focusedSessionId) {
          renderOverlapBanner(msg.files || []);
        }
        break;
      case 'sessionFocused': {
        const s = msg.session;
        if (s && s.localId) focusedSessionId = s.localId;
        messagesEl.textContent = '';
        currentAssistantCard = null;
        changesBar.classList.remove('visible');
        permBar.classList.remove('visible');
        activePermission = null;
        if (s && s.agentId) agentSelect.value = s.agentId;
        applyPermissionModeUi(msg.permissionMode || (s && s.permissionMode) || 'ask');
        renderModes(msg.modes || null);
        renderConfigOptions(msg.configOptions || []);
        renderAttachments(msg.attachments || []);
        renderQueue(msg.queue || []);
        renderOverlapBanner(msg.overlapFiles || (s && s.overlapFiles) || []);
        promptInput.value = msg.draftText !== undefined ? (msg.draftText || '') : ((s && s.draftText) || '');
        resizePromptRows();
        const ag = agentsCache.find((a) => a && a.id === (s ? s.agentId : agentSelect.value));
        const lbl = (ag ? ag.label : (s ? s.agentId : 'ACP')) + (msg.sessionTitle ? ' — ' + msg.sessionTitle : '');
        setStatus(msg.connected ? 'connected' : '', lbl);
        setPromptingUi(Boolean(s && s.isPrompting));
        if (s && Array.isArray(s.turns) && s.turns.length > 0) {
          renderTurnCards(messagesEl, s.turns, { postMsg, appendSimpleCard, agentLabel: ag ? ag.label : 'Copilot (ACP)' });
        }
        if (s && s.latestTurnId && Array.isArray(s.latestChangedFiles) && s.latestChangedFiles.length > 0) {
          renderTurnChanges(s.latestTurnId, s.latestChangedFiles, s.latestChangedFiles.every((f) => f.undone));
        }
        if (msg.pendingPermission) {
          renderPermissionPrompt(msg.pendingPermission);
        }
        renderSessionStrip({ sessions: fleetSessionsCache });
        syncEmptyState();
        scrollBottom(true);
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
      case 'turnStart':
        currentAssistantCard = null;
        appendSimpleCard('user', 'You', msg.userText || '', msg.attachments || []);
        setPromptingUi(true);
        ensureAssistantCard();
        scrollBottom(true);
        break;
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
            renderRichContent(card.body, currentTextBuf, postMsg);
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
          if (nextMode !== undefined && nextMode !== null) modeSelect.value = String(nextMode);
        } else if (u.sessionUpdate === 'session_info_update' && u.title) {
          statusText.textContent = (baseStatusText ? baseStatusText + ' — ' : '') + u.title;
        }
        break;
      }
      case 'turnEnd':
        collapseActivePills();
        if (currentAssistantCard && currentTextBuf) currentAssistantCard.footer.classList.remove('hidden');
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
      case 'permissionRequest':
        renderPermissionPrompt(msg);
        break;
      case 'clearPermissions':
        activePermission = null;
        permBar.classList.remove('visible');
        break;
    }
  });

  postMsg({ type: 'ready' });
})();
</script>
</body>
</html>`;
  }
}

class AcpMissionControlPanel {
  constructor(options) {
    const opts = options && typeof options === 'object' ? options : {};
    this.sessionManager = opts.sessionManager || null;
    this.extensionContext = opts.extensionContext || null;
    this.extensionVersion = (options && options.extensionVersion) || '0.13.1';
    this.onFocusSidebarSession = typeof opts.onFocusSidebarSession === 'function' ? opts.onFocusSidebarSession : null;
    this.writeHostClipboard = opts.writeHostClipboard || null;
    this.panel = null;
    this.mode = 'single';
    this.paneCount = 1;
    this.paneSessionIds = [];
    this._managerListeners = [];
    this._disposed = false;
  }

  _activePaneIds() {
    return this.paneSessionIds.slice(0, this.paneCount).filter(Boolean);
  }

  _syncPaneIds(focusSessionId) {
    const summaries = this.sessionManager ? this.sessionManager.listFleetSummaries() : [];
    const existingIds = new Set(summaries.map((s) => s.localId));
    const next = this.paneSessionIds.filter((id) => id && existingIds.has(id));
    if (focusSessionId && existingIds.has(focusSessionId) && !next.includes(focusSessionId)) {
      next.unshift(focusSessionId);
    }
    for (const s of summaries) {
      if (next.length >= this.paneCount) break;
      if (!next.includes(s.localId)) next.push(s.localId);
    }
    this.paneSessionIds = next.slice(0, 2);
  }

  _bindManagerEvents() {
    if (!this.sessionManager || this._managerListeners.length > 0) return;
    const bind = (ev, fn) => {
      this.sessionManager.on(ev, fn);
      this._managerListeners.push([ev, fn]);
    };
    const refresh = () => {
      if (this.panel) this._postState();
    };
    for (const ev of ['fleetChanged', 'turnStart', 'turnEnd', 'turnError', 'turnChanges', 'permissionRequest', 'clearPermissions']) {
      bind(ev, refresh);
    }
    bind('sessionUpdate', (payload) => {
      if (!this.panel || !payload) return;
      if (this._activePaneIds().includes(payload.localId)) {
        this._post({ type: 'paneSessionUpdate', localId: payload.localId, update: payload.update });
      }
    });
    bind('error', (payload) => {
      if (this.panel && payload && payload.message) {
        this._post({ type: 'error', message: redactErrorMessage(payload.message) });
      }
    });
  }

  _unbindManagerEvents() {
    if (!this.sessionManager) return;
    for (const [ev, fn] of this._managerListeners) {
      this.sessionManager.removeListener(ev, fn);
    }
    this._managerListeners = [];
  }

  openOrReveal(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    if (opts.mode === 'split' || opts.mode === 'single') {
      this.mode = opts.mode;
      this.paneCount = opts.mode === 'split' ? 2 : 1;
    }
    if (opts.paneCount === 1 || opts.paneCount === 2) {
      this.paneCount = opts.paneCount;
      this.mode = opts.paneCount === 2 ? 'split' : 'single';
    }
    this._syncPaneIds(opts.focusSessionId || (this.sessionManager && this.sessionManager._focusedSessionId));

    if (this.panel && !this.panel.disposed) {
      if (this.sessionManager) {
        this.sessionManager.setMissionControlVisibility(true, this._activePaneIds());
      }
      const col = (vscode.ViewColumn && vscode.ViewColumn.One) || 1;
      if (typeof this.panel.reveal === 'function') {
        this.panel.reveal(col, false);
      }
      this._postState();
      return this.panel;
    }

    if (!vscode.window || typeof vscode.window.createWebviewPanel !== 'function') {
      return null;
    }

    const col = (vscode.ViewColumn && vscode.ViewColumn.One) || 1;
    this.panel = vscode.window.createWebviewPanel(
      'kucode.agentMissionControl',
      'KuCode: Agent Mission Control',
      col,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    this.panel.webview.options = { enableScripts: true };
    this.panel.webview.html = this.buildMissionControlHtml(this.panel.webview);

    this.panel.webview.onDidReceiveMessage((msg) => {
      return this._handleMessage(msg).catch((err) => {
        const message = redactErrorMessage(err && err.message ? err.message : String(err));
        this._post({ type: 'error', message });
      });
    });

    if (typeof this.panel.onDidChangeViewState === 'function') {
      this.panel.onDidChangeViewState((ev) => {
        const visible = Boolean(ev && ev.webviewPanel ? ev.webviewPanel.visible : (this.panel && this.panel.visible));
        if (this.sessionManager) {
          this.sessionManager.setMissionControlVisibility(visible, this._activePaneIds());
        }
      });
    }

    this.panel.onDidDispose(() => {
      this._unbindManagerEvents();
      this.panel = null;
      if (this.sessionManager) {
        this.sessionManager.setMissionControlVisibility(false, []);
      }
    });

    this._bindManagerEvents();
    if (this.sessionManager) {
      this.sessionManager.setMissionControlVisibility(true, this._activePaneIds());
    }
    return this.panel;
  }

  _post(payload) {
    if (this.panel && this.panel.webview) {
      this.panel.webview.postMessage(payload);
    }
  }

  _postState() {
    if (!this.panel || !this.sessionManager) return;
    this._syncPaneIds(null);
    const activeIds = this._activePaneIds();
    if (this.sessionManager._missionControlVisible) {
      const curIds = this.sessionManager._missionControlPaneIds || [];
      const changed =
        curIds.length !== activeIds.length || curIds.some((id, idx) => id !== activeIds[idx]);
      if (changed) {
        this.sessionManager.setMissionControlVisibility(true, activeIds);
        return;
      }
    }
    const fleet = this.sessionManager.getFleetStatusSummary();
    const agentsMap = getConfiguredAgents();
    const agents = Object.values(agentsMap).map((a) => ({
      id: a.id,
      label: a.label,
      installed: Boolean(resolveExecutableOnPath(a.command, a.env && a.env.PATH, process.env.HOME)),
    }));
    const paneDetails = {};
    for (const id of this._activePaneIds()) {
      const snap = this.sessionManager.getSessionSnapshot(id);
      if (snap) paneDetails[id] = snap;
    }
    this._post({
      type: 'missionControlState',
      mode: this.mode,
      paneCount: this.paneCount,
      paneSessionIds: this._activePaneIds(),
      fleet,
      agents,
      paneDetails,
    });
  }

  async _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (
      !isWorkspaceTrusted() &&
      ['sendPromptToPane', 'launchParallelTasks', 'triagePermission', 'permissionDecision', 'forkSession', 'handoffSession', 'newParallelSession'].includes(msg.type)
    ) {
      this._post({ type: 'error', message: 'Trust this workspace before starting an ACP agent.' });
      return;
    }
    switch (msg.type) {
      case 'ready':
        this._postState();
        return;

      case 'setSplitMode':
        this.paneCount = Number(msg.paneCount) === 2 ? 2 : 1;
        this.mode = this.paneCount === 2 ? 'split' : 'single';
        if (this.sessionManager) {
          this.sessionManager.setMissionControlVisibility(true, this._activePaneIds());
        }
        this._postState();
        return;

      case 'setPaneSession': {
        const idx = Number(msg.paneIndex) === 1 ? 1 : 0;
        const localId = String(msg.localId || '');
        if (localId) {
          this.paneSessionIds[idx] = localId;
          if (this.sessionManager) {
            this.sessionManager.setMissionControlVisibility(true, this._activePaneIds());
          }
        }
        this._postState();
        return;
      }

      case 'focusSidebarSession': {
        const targetId = String(msg.localId || '');
        if (!targetId) return;
        if (this.onFocusSidebarSession) {
          await this.onFocusSidebarSession(targetId);
        } else if (this.sessionManager) {
          await this.sessionManager.setSidebarFocus(targetId, true);
        }
        return;
      }

      case 'newParallelSession': {
        if (!this.sessionManager) return;
        const created = await this.sessionManager.createSession({ agentId: msg.agentId, focus: false });
        this.paneSessionIds[Number(msg.paneIndex) === 1 ? 1 : 0] = created.localId;
        this.sessionManager.setMissionControlVisibility(true, this._activePaneIds());
        this._postState();
        return;
      }

      case 'updateDraft':
        if (this.sessionManager && msg.localId) {
          this.sessionManager.setDraftText(String(msg.localId), String(msg.text || ''));
        }
        return;

      case 'sendPromptToPane':
        if (this.sessionManager && msg.localId) {
          this.sessionManager.setDraftText(String(msg.localId), '');
          await this.sessionManager.sendPrompt(String(msg.localId), String(msg.text || ''));
        }
        return;

      case 'stopSession':
        if (this.sessionManager && msg.localId) {
          this.sessionManager.cancelSession(String(msg.localId));
        }
        return;

      case 'closeSession':
        if (this.sessionManager && msg.localId) {
          await this.sessionManager.closeAndDisconnectSession(String(msg.localId));
        }
        return;

      case 'forkSession':
        if (this.sessionManager && msg.localId) {
          const forked = await this.sessionManager.forkSession(String(msg.localId), {
            targetAgentId: msg.targetAgentId,
          });
          this.paneSessionIds[0] = forked.localId;
          this.sessionManager.setMissionControlVisibility(this.panel ? this.panel.visible !== false : true, this._activePaneIds());
          this._postState();
        }
        return;

      case 'handoffSession':
        if (this.sessionManager && msg.localId) {
          const handed = await this.sessionManager.handoffSession(String(msg.localId), msg.targetAgentId);
          this.paneSessionIds[0] = handed.localId;
          this.sessionManager.setMissionControlVisibility(this.panel ? this.panel.visible !== false : true, this._activePaneIds());
          this._postState();
        }
        return;

      case 'triagePermission':
      case 'permissionDecision':
        if (this.sessionManager) {
          this.sessionManager.resolvePermission(String(msg.permId || ''), msg.optionId ? String(msg.optionId) : null);
        }
        return;

      case 'openTurnDiff':
        if (this.sessionManager && msg.localId) {
          await this.sessionManager.openTurnDiff(String(msg.localId), msg.turnId, msg.path);
        }
        return;

      case 'undoTurnChanges':
        if (this.sessionManager && msg.localId) {
          await this.sessionManager.undoTurnChanges(String(msg.localId), msg.turnId);
        }
        return;

      case 'keepTurnChanges':
        if (this.sessionManager && msg.localId) {
          this.sessionManager.keepTurnChanges(String(msg.localId), msg.turnId);
        }
        return;

      case 'launchParallelTasks':
        if (this.sessionManager) {
          await this.sessionManager.launchParallelTasks(msg.tasks || [], { waitForCompletion: false });
          this._postState();
        }
        return;

      case 'openLocation':
        if (this.sessionManager) {
          await this.sessionManager.openWorkspaceFileLocation(String(msg.path || ''), Number(msg.line) || 1);
        }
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

  dispose() {
    this._disposed = true;
    this._unbindManagerEvents();
    if (this.sessionManager) {
      this.sessionManager.setMissionControlVisibility(false, []);
    }
    if (this.panel && !this.panel.disposed && typeof this.panel.dispose === 'function') {
      this.panel.dispose();
    }
    this.panel = null;
  }

  buildMissionControlHtml(webview) {
    const nonce = createNonce();
    const cspSource = (webview && webview.cspSource) || '';
    const sharedDomHelpers = buildSharedWebviewDomHelpersScript();
    return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
  :root {
    --bg: var(--vscode-editor-background, #000000);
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
  ${SHARED_WEBVIEW_CSS}
</style>
</head>
<body>
<div class="root mc-root">
  <div class="header-bar">
    <div class="header-left">
      <span class="dot connected"></span>
      <span class="header-title">KuCode Agent Mission Control</span>
      <span id="mcPoolStatus" class="muted-note">Pool 0/4</span>
    </div>
    <div class="header-actions">
      <button id="mcSingleBtn" class="filter-tab active">1-Pane</button>
      <button id="mcSplitBtn" class="filter-tab">2-Pane Split</button>
    </div>
  </div>
  <div id="mcTriageBar" class="triage-bar"></div>
  <div id="mcErrorBanner" class="banner"></div>
  <div class="mc-layout">
    <div class="mc-sidebar">
      <div class="mc-section-head">Fleet Inbox</div>
      <input id="mcSearchInput" class="search-input" type="search" placeholder="Search fleet...">
      <div id="mcFilterTabs" class="filter-tabs">
        <button class="filter-tab active" data-filter="all">All</button>
        <button class="filter-tab" data-filter="waiting">Waiting</button>
        <button class="filter-tab" data-filter="running">Running</button>
        <button class="filter-tab" data-filter="unread">Unread</button>
        <button class="filter-tab" data-filter="history">History</button>
      </div>
      <div id="mcFleetList" class="mc-fleet-list"></div>
      <div id="mcLauncherForm" class="mc-launcher">
        <div class="mc-section-head">Parallel Task Launcher</div>
        <div id="mcLaunchList" class="mc-launch-list"></div>
        <div class="mc-launch-actions">
          <button id="mcLaunchAddBtn">+ Task</button>
          <button id="mcLaunchRunBtn" class="primary">Launch Parallel</button>
        </div>
      </div>
    </div>
    <div id="mcPanes" class="mc-panes"></div>
  </div>
</div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const postMsg = (payload) => vscode.postMessage(payload);
  ${sharedDomHelpers}
  const mcTriageBar = document.getElementById('mcTriageBar');
  const mcErrorBanner = document.getElementById('mcErrorBanner');
  const mcPoolStatus = document.getElementById('mcPoolStatus');
  const mcSingleBtn = document.getElementById('mcSingleBtn');
  const mcSplitBtn = document.getElementById('mcSplitBtn');
  const mcSearchInput = document.getElementById('mcSearchInput');
  const mcFilterTabs = document.getElementById('mcFilterTabs');
  const mcFleetList = document.getElementById('mcFleetList');
  const mcLauncherForm = document.getElementById('mcLauncherForm');
  const mcLaunchList = document.getElementById('mcLaunchList');
  const mcLaunchAddBtn = document.getElementById('mcLaunchAddBtn');
  const mcLaunchRunBtn = document.getElementById('mcLaunchRunBtn');
  const mcPanes = document.getElementById('mcPanes');

  let stateCache = { paneCount: 1, paneSessionIds: [], fleet: { sessions: [], waitingItems: [] }, agents: [], paneDetails: {} };
  let activeFilter = 'all';
  let launcherRows = [
    { agentId: 'antigravity', prompt: '', permissionMode: 'ask' },
    { agentId: 'copilot', prompt: '', permissionMode: 'ask' },
  ];
  let lastLauncherSig = '';
  const paneDrafts = new Map();

  function syncPeerSlots(targetId, value, sourceSlot) {
    if (!targetId) return;
    for (const s of paneSlots) {
      if (s !== sourceSlot && s.boundLocalId === targetId && document.activeElement !== s.inputEl) {
        s.inputEl.value = value;
      }
    }
  }

  function createPaneSlot() {
    const paneEl = document.createElement('div');
    paneEl.className = 'mc-pane';
    const bodyEl = document.createElement('div');
    bodyEl.className = 'mc-pane-body';
    const composerEl = document.createElement('div');
    composerEl.className = 'mc-pane-composer hidden';
    const inputEl = document.createElement('input');
    inputEl.className = 'search-input';
    inputEl.value = '';
    const sendBtn = document.createElement('button');
    sendBtn.className = 'primary';
    sendBtn.textContent = 'Send';
    composerEl.appendChild(inputEl);
    composerEl.appendChild(sendBtn);
    paneEl.appendChild(bodyEl);
    paneEl.appendChild(composerEl);

    const slot = { paneEl, bodyEl, composerEl, inputEl, sendBtn, boundLocalId: '' };
    let isComposingIme = false;

    function submitSlotPrompt() {
      const targetId = slot.boundLocalId;
      if (!targetId) return;
      const txt = slot.inputEl.value;
      if (!txt || !txt.trim()) return;
      slot.inputEl.value = '';
      paneDrafts.set(targetId, '');
      syncPeerSlots(targetId, '', slot);
      postMsg({ type: 'sendPromptToPane', localId: targetId, text: txt });
    }

    inputEl.addEventListener('compositionstart', () => { isComposingIme = true; });
    inputEl.addEventListener('compositionend', () => { isComposingIme = false; });
    inputEl.addEventListener('input', () => {
      if (!slot.boundLocalId) return;
      paneDrafts.set(slot.boundLocalId, slot.inputEl.value);
      syncPeerSlots(slot.boundLocalId, slot.inputEl.value, slot);
      postMsg({ type: 'updateDraft', localId: slot.boundLocalId, text: slot.inputEl.value });
    });
    inputEl.addEventListener('keydown', (ev) => {
      if (ev && ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && !isComposingIme && ev.keyCode !== 229) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        submitSlotPrompt();
      }
    });
    sendBtn.addEventListener('click', submitSlotPrompt);
    return slot;
  }

  const paneSlots = [createPaneSlot(), createPaneSlot()];

  function getKnownAgents() {
    if (Array.isArray(stateCache.agents) && stateCache.agents.length > 0) return stateCache.agents;
    const seen = new Set();
    const out = [];
    for (const s of (stateCache.fleet && stateCache.fleet.sessions) || []) {
      if (s && s.agentId && !seen.has(s.agentId)) {
        seen.add(s.agentId);
        out.push({ id: s.agentId, label: s.agentId });
      }
    }
    return out.length > 0 ? out : [{ id: 'antigravity', label: 'Antigravity' }, { id: 'copilot', label: 'Copilot' }];
  }

  function renderTriage() {
    mcTriageBar.textContent = '';
    const fleet = stateCache.fleet || {};
    const items = fleet.waitingItems || fleet.waitingSessions || [];
    if (items.length === 0) {
      mcTriageBar.classList.remove('visible');
      return;
    }
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'triage-item';
      const info = document.createElement('span');
      info.className = 'triage-info';
      info.textContent = '⚠ [' + (item.agentId || '') + '] ' + (item.sessionTitle || item.localId) + ': ' + (item.title || 'Approval');
      const acts = document.createElement('div');
      acts.className = 'triage-actions';
      const allowOpt = findOnceAllowOption(item.options);
      const rejectOpt = findRejectOption(item.options);
      const rejectBtn = document.createElement('button');
      rejectBtn.className = 'danger';
      rejectBtn.textContent = 'Reject';
      rejectBtn.addEventListener('click', () => postMsg({ type: 'triagePermission', permId: item.permId, optionId: rejectOpt ? rejectOpt.optionId : null }));
      const paneBtn = document.createElement('button');
      paneBtn.textContent = 'Open Pane';
      paneBtn.addEventListener('click', () => postMsg({ type: 'setPaneSession', paneIndex: 0, localId: item.localId }));
      acts.appendChild(paneBtn);
      if (allowOpt) {
        const allowBtn = document.createElement('button');
        allowBtn.className = 'primary';
        allowBtn.textContent = 'Allow Once';
        allowBtn.addEventListener('click', () => postMsg({ type: 'triagePermission', permId: item.permId, optionId: allowOpt.optionId }));
        acts.appendChild(allowBtn);
      }
      acts.appendChild(rejectBtn);
      row.appendChild(info);
      row.appendChild(acts);
      mcTriageBar.appendChild(row);
    }
    mcTriageBar.classList.add('visible');
  }

  function renderFleet() {
    mcFleetList.textContent = '';
    const fleet = stateCache.fleet || {};
    const sessions = Array.isArray(fleet.sessions) ? fleet.sessions : [];
    if (mcPoolStatus) {
      mcPoolStatus.textContent = 'Pool ' + (fleet.liveCount || 0) + '/' + (fleet.maxConcurrentSessions || 4) +
        ' · Wait ' + (fleet.waitingCount || 0) + ' · Run ' + (fleet.runningCount || 0);
    }
    const q = String((mcSearchInput && mcSearchInput.value) || '').trim().toLowerCase();
    const rank = { awaiting_approval: 0, running: 1, completed_unread: 2, idle: 3, connecting: 4, error: 5, disconnected: 6 };
    const filtered = sessions.filter((s) => {
      if (!s) return false;
      if (activeFilter === 'waiting' && s.state !== 'awaiting_approval') return false;
      if (activeFilter === 'running' && s.state !== 'running') return false;
      if (activeFilter === 'unread' && s.state !== 'completed_unread' && !s.unread) return false;
      if (activeFilter === 'history' && s.connected) return false;
      if (q) {
        const hay = ((s.title || '') + ' ' + (s.agentId || '') + ' ' + (s.liveActivity || '')).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).sort((a, b) => (rank[a.state] ?? 9) - (rank[b.state] ?? 9));

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted-note';
      empty.textContent = 'セッションはありません';
      mcFleetList.appendChild(empty);
      return;
    }
    for (const s of filtered) {
      const card = document.createElement('div');
      card.className = 'mc-fleet-item';
      const head = document.createElement('div');
      head.className = 'mc-fleet-head';
      const dot = document.createElement('span');
      dot.className = 'state-dot state-' + (s.state || 'disconnected');
      const title = document.createElement('span');
      title.className = 'mc-fleet-title';
      title.textContent = (s.title || s.localId) + (Array.isArray(s.overlapFiles) && s.overlapFiles.length > 0 ? ' ⚠' : '');
      const badge = document.createElement('span');
      badge.className = 'badge-state';
      badge.textContent = (s.agentId || '') + ' · ' + stateBadgeLabel(s.state, s.unread);
      head.appendChild(dot);
      head.appendChild(title);
      head.appendChild(badge);
      card.appendChild(head);
      if (s.liveActivity) {
        const act = document.createElement('div');
        act.className = 'history-activity';
        act.textContent = s.liveActivity;
        card.appendChild(act);
      }
      const acts = document.createElement('div');
      acts.className = 'mc-fleet-actions';
      const p1Btn = document.createElement('button');
      p1Btn.textContent = 'Pane 1';
      p1Btn.addEventListener('click', () => postMsg({ type: 'setPaneSession', paneIndex: 0, localId: s.localId }));
      acts.appendChild(p1Btn);
      if (stateCache.paneCount === 2) {
        const p2Btn = document.createElement('button');
        p2Btn.textContent = 'Pane 2';
        p2Btn.addEventListener('click', () => postMsg({ type: 'setPaneSession', paneIndex: 1, localId: s.localId }));
        acts.appendChild(p2Btn);
      }
      const sbBtn = document.createElement('button');
      sbBtn.textContent = 'Sidebar';
      sbBtn.addEventListener('click', () => postMsg({ type: 'focusSidebarSession', localId: s.localId }));
      acts.appendChild(sbBtn);
      if (s.state === 'running') {
        const stBtn = document.createElement('button');
        stBtn.textContent = 'Stop';
        stBtn.addEventListener('click', () => postMsg({ type: 'stopSession', localId: s.localId }));
        acts.appendChild(stBtn);
      }
      card.appendChild(acts);
      mcFleetList.appendChild(card);
    }
  }

  function renderLauncher(forceRebuild) {
    if (!mcLaunchList) return;
    const agents = getKnownAgents();
    const sig = launcherRows.length + '::' + agents.map((a) => a.id + '=' + a.label).join('|');
    if (!forceRebuild && sig === lastLauncherSig && mcLaunchList.children.length === launcherRows.length) {
      return;
    }
    lastLauncherSig = sig;
    mcLaunchList.textContent = '';
    for (let i = 0; i < launcherRows.length; i++) {
      const rowData = launcherRows[i];
      const row = document.createElement('div');
      row.className = 'mc-launch-row';
      const agSel = document.createElement('select');
      agSel.className = 'pill-select';
      for (const a of agents) {
        const opt = document.createElement('option');
        opt.value = a.id;
        opt.textContent = a.label;
        if (a.id === rowData.agentId) opt.selected = true;
        agSel.appendChild(opt);
      }
      agSel.addEventListener('change', () => { rowData.agentId = agSel.value; });
      const inp = document.createElement('input');
      inp.className = 'search-input';
      inp.placeholder = 'Prompt for task ' + (i + 1);
      inp.value = rowData.prompt || '';
      inp.addEventListener('input', () => { rowData.prompt = inp.value; });
      row.appendChild(agSel);
      row.appendChild(inp);
      mcLaunchList.appendChild(row);
    }
  }

  function renderPanes() {
    const count = stateCache.paneCount === 2 ? 2 : 1;
    if (mcPanes.children.length !== count) {
      mcPanes.textContent = '';
      for (let i = 0; i < count; i++) {
        mcPanes.appendChild(paneSlots[i].paneEl);
      }
    }
    if (count === 1 && paneSlots[1].boundLocalId) {
      paneSlots[1].boundLocalId = '';
      paneSlots[1].inputEl.value = '';
      paneSlots[1].composerEl.classList.add('hidden');
    }
    mcPanes.classList.toggle('split', count === 2);
    if (mcSingleBtn && mcSplitBtn) {
      mcSingleBtn.classList.toggle('active', count === 1);
      mcSplitBtn.classList.toggle('active', count === 2);
    }
    const fleet = stateCache.fleet || {};
    const sessions = Array.isArray(fleet.sessions) ? fleet.sessions : [];
    const details = stateCache.paneDetails || {};
    const paneIds = Array.isArray(stateCache.paneSessionIds) ? stateCache.paneSessionIds : [];

    for (let i = 0; i < count; i++) {
      const sid = paneIds[i] || (sessions[i] && sessions[i].localId) || (sessions[0] && sessions[0].localId) || '';
      const session = (sid && details[sid]) || sessions.find((s) => s && s.localId === sid) || null;
      const slot = paneSlots[i];
      const bodyEl = slot.bodyEl;
      bodyEl.textContent = '';

      const pHead = document.createElement('div');
      pHead.className = 'mc-pane-head';
      const sel = document.createElement('select');
      sel.className = 'pill-select';
      for (const s of sessions) {
        const opt = document.createElement('option');
        opt.value = s.localId;
        opt.textContent = '[' + (s.agentId || '') + '] ' + (s.title || s.localId);
        if (s.localId === sid) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.addEventListener('change', () => postMsg({ type: 'setPaneSession', paneIndex: i, localId: sel.value }));
      pHead.appendChild(sel);

      if (session) {
        const badge = document.createElement('span');
        badge.className = 'badge-state';
        badge.textContent = stateBadgeLabel(session.state, session.unread);
        pHead.appendChild(badge);
        const sb = document.createElement('button');
        sb.textContent = 'Sidebar';
        sb.addEventListener('click', () => postMsg({ type: 'focusSidebarSession', localId: session.localId }));
        pHead.appendChild(sb);
        const fk = document.createElement('button');
        fk.textContent = 'Fork';
        fk.addEventListener('click', () => postMsg({ type: 'forkSession', localId: session.localId }));
        pHead.appendChild(fk);
      }
      bodyEl.appendChild(pHead);

      if (session && Array.isArray(session.overlapFiles) && session.overlapFiles.length > 0) {
        const ov = document.createElement('div');
        ov.className = 'overlap-banner visible';
        ov.textContent = '⚠ Overlap: ' + session.overlapFiles.join(', ');
        bodyEl.appendChild(ov);
      }

      const msgs = document.createElement('div');
      msgs.className = 'mc-pane-messages';
      if (session && Array.isArray(session.turns)) {
        renderTurnCards(msgs, session.turns, { postMsg, agentLabel: session.agentId || 'ACP' });
      }
      bodyEl.appendChild(msgs);

      if (session && session.pendingPermission) {
        const p = session.pendingPermission;
        const pBar = document.createElement('div');
        pBar.className = 'perm-bar visible';
        const pt = document.createElement('div');
        pt.textContent = '権限承認: ' + (p.title || 'Tool');
        const pa = document.createElement('div');
        pa.className = 'perm-actions';
        for (const opt of p.options || []) {
          const b = document.createElement('button');
          b.textContent = opt.name;
          b.addEventListener('click', () => postMsg({ type: 'permissionDecision', permId: p.permId, optionId: opt.optionId }));
          pa.appendChild(b);
        }
        pBar.appendChild(pt);
        pBar.appendChild(pa);
        bodyEl.appendChild(pBar);
      }

      if (session && session.latestTurnId && Array.isArray(session.latestChangedFiles) && session.latestChangedFiles.length > 0) {
        const cBar = document.createElement('div');
        cBar.className = 'changes-bar';
        renderChangesWidget(cBar, session.latestTurnId, session.latestChangedFiles, session.latestChangedFiles.every((f) => f.undone), Boolean(session.isPrompting), postMsg, session.localId);
        bodyEl.appendChild(cBar);
      }

      const nextId = session ? session.localId : '';
      if (!nextId) {
        slot.boundLocalId = '';
        slot.inputEl.value = '';
        slot.composerEl.classList.add('hidden');
      } else {
        slot.composerEl.classList.remove('hidden');
        slot.inputEl.placeholder = 'Send prompt to ' + (session.agentId || session.localId) + '...';
        if (slot.boundLocalId !== nextId) {
          slot.boundLocalId = nextId;
          const restored = paneDrafts.has(nextId)
            ? paneDrafts.get(nextId)
            : String(session.draftText || session.prefillPrompt || '');
          paneDrafts.set(nextId, restored);
          slot.inputEl.value = restored;
        } else if (
          document.activeElement !== slot.inputEl &&
          !slot.inputEl.value &&
          session.draftText
        ) {
          const externalDraft = String(session.draftText);
          paneDrafts.set(nextId, externalDraft);
          slot.inputEl.value = externalDraft;
        }
      }
    }
  }

  if (mcSingleBtn) mcSingleBtn.addEventListener('click', () => postMsg({ type: 'setSplitMode', paneCount: 1 }));
  if (mcSplitBtn) mcSplitBtn.addEventListener('click', () => postMsg({ type: 'setSplitMode', paneCount: 2 }));
  if (mcSearchInput) mcSearchInput.addEventListener('input', renderFleet);
  if (mcFilterTabs) {
    mcFilterTabs.addEventListener('click', (ev) => {
      const t = ev && ev.target;
      if (!t || !t.dataset || !t.dataset.filter) return;
      activeFilter = t.dataset.filter;
      for (const ch of mcFilterTabs.children) {
        if (ch && ch.classList && ch.dataset) ch.classList.toggle('active', ch.dataset.filter === activeFilter);
      }
      renderFleet();
    });
  }
  if (mcLaunchAddBtn) {
    mcLaunchAddBtn.addEventListener('click', () => {
      const agents = getKnownAgents();
      launcherRows.push({ agentId: (agents[0] && agents[0].id) || 'antigravity', prompt: '', permissionMode: 'ask' });
      renderLauncher(true);
    });
  }
  if (mcLaunchRunBtn) {
    mcLaunchRunBtn.addEventListener('click', () => {
      const tasks = launcherRows.filter((r) => r && String(r.prompt || '').trim().length > 0);
      if (tasks.length === 0) return;
      postMsg({ type: 'launchParallelTasks', tasks });
    });
  }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'missionControlState') {
      stateCache = msg;
      renderTriage();
      renderFleet();
      renderLauncher(false);
      renderPanes();
    } else if (msg.type === 'error' && mcErrorBanner) {
      mcErrorBanner.textContent = msg.message || 'Error';
      mcErrorBanner.classList.add('visible');
    }
  });

  postMsg({ type: 'ready' });
})();
</script>
</body>
</html>`;
  }
}

const SHARED_WEBVIEW_CSS = `
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    background: var(--bg); color: var(--fg);
    font-family: var(--vscode-font-family, system-ui, sans-serif);
    font-size: 13px; font-weight: 500; line-height: 1.5; overflow: hidden;
  }
  .hidden { display: none; }
  .root { display: flex; flex-direction: column; height: 100vh; position: relative; background: var(--bg); }
  .header-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding: 6px 10px; border-bottom: 1px solid var(--border); background: var(--bg); min-height: 34px;
  }
  .header-left { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1 1 auto; }
  .header-title { font-size: 12px; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .header-actions { display: flex; align-items: center; gap: 2px; flex: none; }
  .icon-btn {
    background: transparent; color: var(--muted); border: 1px solid transparent; border-radius: 6px;
    padding: 4px 5px; font-size: 12px; cursor: pointer; line-height: 1; display: inline-flex; align-items: center; justify-content: center;
  }
  .icon-btn:hover { color: var(--fg); background: var(--card); border-color: var(--border); }
  .session-strip {
    display: none; align-items: center; gap: 4px; padding: 4px 8px; overflow-x: auto;
    border-bottom: 1px solid var(--border); background: var(--surface);
  }
  .session-strip.visible { display: flex; }
  .session-pill {
    display: inline-flex; align-items: center; gap: 5px; border: 1px solid var(--border); border-radius: 12px;
    background: var(--card); color: var(--muted); padding: 2px 8px; font-size: 11px; cursor: pointer; white-space: nowrap;
  }
  .session-pill.active { border-color: var(--accent); color: var(--fg); background: #0c2638; }
  .session-pill.unread { border-color: var(--ok); color: #bbf7d0; }
  .state-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); flex: none; display: inline-block; }
  .state-dot.state-running { background: var(--accent); }
  .state-dot.state-awaiting_approval { background: var(--warn); }
  .state-dot.state-completed_unread, .state-dot.state-idle { background: var(--ok); }
  .state-dot.state-error { background: var(--err); }
  .triage-bar {
    display: none; flex-direction: column; gap: 4px; padding: 6px 8px;
    border-bottom: 1px solid var(--warn); background: #1a1305;
  }
  .triage-bar.visible { display: flex; }
  .triage-item { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; font-size: 11px; }
  .triage-info { color: #fde68a; font-weight: 600; flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .triage-actions { display: flex; gap: 4px; flex: none; }
  .overlap-banner {
    display: none; align-items: center; justify-content: space-between; gap: 6px; padding: 5px 8px;
    border-bottom: 1px solid var(--warn); background: #1c1406; color: #fde68a; font-size: 11px;
  }
  .overlap-banner.visible { display: flex; }
  .overview-drawer {
    display: none; align-items: center; justify-content: space-between; gap: 6px; padding: 4px 8px;
    border-bottom: 1px solid var(--border); background: var(--surface); flex-wrap: wrap;
  }
  .overview-drawer.visible { display: flex; }
  .overview-actions { display: flex; gap: 4px; }
  .config-bar, .history-panel {
    display: none; flex-wrap: wrap; gap: 6px; align-items: center;
    padding: 6px 10px; border-bottom: 1px solid var(--border); background: var(--surface);
  }
  .config-bar.visible, .history-panel.visible { display: flex; }
  .history-panel { flex-direction: column; align-items: stretch; max-height: 280px; overflow-y: auto; }
  .history-head { display: flex; justify-content: space-between; align-items: center; font-size: 11px; color: var(--muted); }
  .history-controls { display: flex; gap: 6px; align-items: center; }
  .search-input {
    flex: 1 1 auto; min-width: 0; background: var(--card); color: var(--fg); border: 1px solid var(--border);
    border-radius: 6px; padding: 3px 7px; font-size: 11px;
  }
  .filter-tabs { display: flex; gap: 4px; flex-wrap: wrap; }
  .filter-tab {
    background: var(--card); color: var(--muted); border: 1px solid var(--border); border-radius: 10px;
    padding: 2px 7px; font-size: 10px; cursor: pointer;
  }
  .filter-tab.active { border-color: var(--accent); color: #ffffff; background: #0c2638; }
  .history-list-items { display: flex; flex-direction: column; gap: 4px; }
  .history-item {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding: 4px 6px; border: 1px solid var(--border); border-radius: 6px; background: var(--card);
  }
  .history-item-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; }
  .history-item-btn {
    text-align: left; background: transparent; border: none; color: var(--fg);
    font-size: 12px; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0;
  }
  .history-activity { font-size: 10px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .history-meta { font-size: 10px; color: var(--muted); flex: none; }
  .history-row-actions { display: flex; gap: 2px; flex: none; }
  .cfg-item { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--muted); }
  button {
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
  .starter-chip { border-radius: 14px; padding: 4px 10px; font-size: 11px; }
  .messages { flex: 1 1 auto; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 12px; }
  .jump-latest {
    display: none; position: absolute; right: 12px; bottom: 10px; z-index: 5;
    background: #0c2638; color: #ffffff; border: 1px solid var(--accent); border-radius: 14px; padding: 4px 10px;
  }
  .jump-latest.visible { display: inline-flex; align-items: center; gap: 4px; }
  .msg { word-break: break-word; }
  .msg.user { align-self: flex-end; max-width: 92%; border: 1px solid #1e293b; border-radius: 10px; padding: 8px 11px; background: var(--bubble); }
  .msg.assistant { background: transparent; border: none; padding: 2px 0; }
  .msg.system { border: 1px solid #374151; border-radius: 8px; padding: 7px 10px; background: var(--surface); font-size: 12px; color: var(--muted); }
  .msg.error { border: 1px solid var(--err); border-radius: 8px; padding: 7px 10px; background: #1a0707; color: #fecaca; }
  .msg-role { font-size: 11px; color: var(--accent); margin-bottom: 4px; display: flex; justify-content: space-between; align-items: center; font-weight: 600; }
  .assistant-head { color: #e2e8f0; }
  .user-atts { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
  .user-att-pill { font-size: 10px; color: var(--accent); background: #09131d; border: 1px solid #1e3a5f; border-radius: 10px; padding: 1px 7px; }
  .msg-body { white-space: pre-wrap; }
  .msg-body h1, .msg-body h2, .msg-body h3 { margin: 6px 0 4px 0; color: #ffffff; line-height: 1.3; }
  .msg-body h1 { font-size: 15px; } .msg-body h2 { font-size: 14px; } .msg-body h3 { font-size: 13px; }
  .msg-body ul, .msg-body ol { margin: 4px 0; padding-left: 20px; }
  .msg-body blockquote { margin: 6px 0; padding: 4px 10px; border-left: 3px solid var(--accent); background: var(--surface); color: #cbd5e1; }
  .msg-body hr { border: none; border-top: 1px solid var(--border); margin: 8px 0; }
  .msg-body a { color: var(--accent); text-decoration: underline; }
  .msg-body code.inline-code { background: #000000; border: 1px solid var(--border); border-radius: 4px; padding: 0 4px; font-family: monospace; font-size: 12px; }
  .msg-footer { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
  .msg-footer.hidden { display: none; }
  .footer-btn { background: transparent; color: var(--muted); border: 1px solid var(--border); border-radius: 5px; padding: 2px 8px; }
  .thinking-pill { display: none; font-size: 11px; color: var(--accent); margin-bottom: 4px; }
  .thinking-pill.visible { display: block; }
  .work-timeline { margin: 4px 0 6px 0; border: 1px solid var(--border); border-radius: 7px; padding: 4px 8px; background: var(--surface); }
  .work-timeline.hidden { display: none; }
  .work-summary { cursor: pointer; font-size: 11px; color: var(--muted); font-weight: 600; }
  .work-body { margin-top: 5px; display: flex; flex-direction: column; gap: 4px; }
  .thought-section.hidden { display: none; }
  .thought-body { margin-top: 2px; color: var(--muted); font-size: 12px; }
  .steps-list { display: flex; flex-direction: column; gap: 4px; }
  .step-item { border: 1px solid var(--border); border-radius: 5px; padding: 4px 7px; background: var(--card); }
  .step-head { display: flex; align-items: center; gap: 6px; font-size: 12px; }
  .step-icon { font-weight: 700; flex: none; }
  .step-icon.step-ok { color: var(--ok); } .step-icon.step-run { color: var(--accent); } .step-icon.step-err { color: var(--err); }
  .step-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .code-wrap { margin: 6px 0; border: 1px solid var(--border); border-radius: 6px; background: #000000; overflow: hidden; }
  .code-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; padding: 3px 8px; background: #0c1017; border-bottom: 1px solid var(--border); font-size: 11px; color: var(--muted); }
  .code-head-actions { display: flex; gap: 4px; }
  .code-wrap pre { margin: 0; padding: 8px; overflow-x: auto; font-family: monospace; font-size: 12px; }
  details.thought, details.tool { margin-top: 4px; border: 1px solid var(--border); border-radius: 5px; padding: 3px 7px; background: #040609; }
  details summary { cursor: pointer; font-size: 11px; color: var(--muted); }
  .tool-status { font-size: 11px; margin-left: 6px; color: var(--accent); }
  .tool-output { white-space: pre-wrap; font-size: 11px; margin: 6px 0 0 0; }
  .tool-loc, .file-link { display: inline; font-size: 12px; color: var(--accent); text-decoration: underline; cursor: pointer; background: none; border: none; padding: 0; font-family: inherit; }
  .tool-loc { display: inline-block; margin: 4px 6px 0 0; font-size: 11px; }
  .banner { margin: 6px 8px 0 8px; padding: 8px 10px; border: 1px solid var(--accent); border-radius: 8px; background: #061522; display: none; flex-direction: column; gap: 6px; }
  .banner.visible { display: flex; }
  .banner-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  #installBtn.hidden, #loginBtn.hidden { display: none; }
  .perm-bar { display: none; flex-direction: column; gap: 6px; padding: 8px 10px; margin: 0 8px 6px 8px; border: 1px solid var(--warn); border-radius: 8px; background: #141005; }
  .perm-bar.visible { display: flex; }
  .perm-header { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
  .perm-kind { font-size: 10px; text-transform: uppercase; color: var(--warn); background: #261b04; border: 1px solid var(--warn); border-radius: 10px; padding: 1px 7px; }
  #permKind.hidden, #permReason.hidden, #permInput.hidden { display: none; }
  .perm-reason { font-size: 11px; color: #fde68a; background: #201604; border-left: 2px solid var(--warn); padding: 4px 7px; border-radius: 4px; }
  .perm-input { max-height: 110px; overflow: auto; font-family: monospace; font-size: 11px; background: #000000; border: 1px solid var(--border); border-radius: 5px; padding: 6px; white-space: pre-wrap; }
  .perm-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .changes-bar { display: none; flex-direction: column; gap: 5px; margin: 0 8px 6px 8px; padding: 7px 9px; border: 1px solid var(--border); border-radius: 8px; background: var(--card); font-size: 11px; }
  .changes-bar.visible { display: flex; }
  .changes-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .changes-summary { color: var(--ok); font-weight: 600; }
  .changes-summary.undone { color: var(--muted); }
  .changes-actions { display: flex; gap: 5px; }
  .changes-list { display: flex; flex-direction: column; gap: 3px; }
  .change-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .change-row-left { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1 1 auto; }
  .change-badge { font-size: 10px; font-weight: 700; width: 16px; height: 16px; border-radius: 4px; display: inline-flex; align-items: center; justify-content: center; flex: none; }
  .change-badge.badge-add { color: var(--ok); background: #082914; border: 1px solid #166534; }
  .change-badge.badge-mod { color: var(--warn); background: #261b04; border: 1px solid #854d0e; }
  .change-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--fg); font-family: monospace; font-size: 11px; }
  .queue-bar { display: none; flex-wrap: wrap; align-items: center; gap: 6px; margin: 0 8px 6px 8px; padding: 5px 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); font-size: 11px; }
  .queue-bar.visible { display: flex; }
  .queue-item { display: inline-flex; align-items: center; gap: 4px; background: #0d1522; border: 1px solid var(--border); border-radius: 10px; padding: 1px 7px; max-width: 220px; }
  .queue-item span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .muted-note { color: var(--muted); font-size: 11px; }
  .slash-hints { display: none; flex-direction: column; gap: 2px; padding: 4px; margin: 0 8px 4px 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--card); max-height: 180px; overflow-y: auto; }
  .slash-hints.visible { display: flex; }
  .slash-hint-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; text-align: left; background: transparent; border: 1px solid transparent; color: var(--fg); padding: 4px 8px; border-radius: 5px; }
  .slash-hint-item.active, .slash-hint-item:hover { background: #0c2638; border-color: var(--accent); color: #ffffff; }
  .slash-hint-desc { color: var(--muted); font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .composer-box { margin: 0 8px 8px 8px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); display: flex; flex-direction: column; }
  .composer-box:focus-within { border-color: var(--accent); }
  .composer-context-strip { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 6px 8px 0 8px; }
  .chips { display: inline-flex; flex-wrap: wrap; gap: 4px; }
  .chip { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; background: #0c2638; border: 1px solid var(--accent); border-radius: 12px; padding: 2px 8px; }
  .chip.implicit { background: #09131d; border-color: #334155; cursor: pointer; color: var(--fg); }
  .chip.implicit.disabled { opacity: 0.45; text-decoration: line-through; }
  .chip button { border: none; background: transparent; color: var(--fg); padding: 0 2px; font-size: 12px; cursor: pointer; }
  .ctx-add-btn { background: transparent; color: var(--muted); border: 1px dashed var(--border); border-radius: 12px; padding: 2px 8px; font-size: 11px; }
  .composer-box textarea { width: 100%; min-height: 44px; max-height: 150px; resize: none; background: transparent; color: var(--fg); border: none; padding: 7px 10px; font-family: inherit; font-size: 13px; font-weight: 500; }
  .composer-box textarea:focus { outline: none; }
  .composer-footer { display: flex; gap: 6px; align-items: center; justify-content: space-between; flex-wrap: wrap; padding: 4px 8px 7px 8px; }
  .composer-left, .composer-right { display: flex; gap: 5px; align-items: center; flex-wrap: wrap; }
  .pill-select { max-width: 145px; border-radius: 12px; padding: 3px 7px; font-size: 11px; background: var(--card); color: var(--fg); border: 1px solid var(--border); }
  #permSelect.perm-bypass { border-color: var(--warn); color: var(--warn); background: #261b04; font-weight: 600; }
  .circle-btn { width: 28px; height: 28px; border-radius: 50%; padding: 0; display: inline-flex; align-items: center; justify-content: center; font-size: 13px; line-height: 1; }
  .mc-layout { flex: 1 1 auto; display: flex; min-height: 0; }
  .mc-sidebar { width: 290px; min-width: 240px; border-right: 1px solid var(--border); display: flex; flex-direction: column; gap: 6px; padding: 8px; overflow-y: auto; background: var(--surface); }
  .mc-section-head { font-size: 11px; font-weight: 600; color: var(--muted); text-transform: uppercase; }
  .mc-fleet-list { display: flex; flex-direction: column; gap: 5px; flex: 1 1 auto; overflow-y: auto; }
  .mc-fleet-item { border: 1px solid var(--border); border-radius: 6px; padding: 6px; background: var(--card); display: flex; flex-direction: column; gap: 4px; }
  .mc-fleet-head { display: flex; align-items: center; gap: 6px; }
  .mc-fleet-title { flex: 1 1 auto; min-width: 0; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .badge-state { font-size: 10px; color: var(--muted); border: 1px solid var(--border); border-radius: 8px; padding: 1px 5px; }
  .mc-fleet-actions { display: flex; gap: 4px; flex-wrap: wrap; }
  .mc-launcher { border-top: 1px solid var(--border); padding-top: 8px; display: flex; flex-direction: column; gap: 5px; }
  .mc-launch-list { display: flex; flex-direction: column; gap: 4px; }
  .mc-launch-row { display: flex; gap: 4px; align-items: center; }
  .mc-launch-actions { display: flex; justify-content: space-between; gap: 6px; }
  .mc-panes { flex: 1 1 auto; display: grid; grid-template-columns: 1fr; gap: 8px; padding: 8px; min-height: 0; overflow: hidden; }
  .mc-panes.split { grid-template-columns: 1fr 1fr; }
  .mc-pane { border: 1px solid var(--border); border-radius: 8px; background: var(--surface); display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
  .mc-pane-body { flex: 1 1 auto; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
  .mc-pane-head { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-bottom: 1px solid var(--border); background: var(--card); }
  .mc-pane-messages { flex: 1 1 auto; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 8px; }
  .mc-pane-composer { display: flex; gap: 6px; padding: 6px 8px; border-top: 1px solid var(--border); background: var(--card); }
  .mc-pane-composer.hidden { display: none; }
`;

function buildSharedWebviewDomHelpersScript() {
  return `
  function appendInlineFormatted(parent, line, postFn) {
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
          if (postFn) postFn({ type: 'openLocation', path: filePath, line: lineNum });
        });
        parent.appendChild(btn);
      }
      lastIdx = tokenRe.lastIndex;
    }
    if (lastIdx < str.length) {
      parent.appendChild(document.createTextNode(str.slice(lastIdx)));
    }
  }

  function renderMarkdownSegment(container, segment, postFn) {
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
        appendInlineFormatted(qLine, quoteMatch[1], postFn);
        currentQuote.appendChild(qLine);
      } else if (olMatch) {
        currentQuote = null;
        if (!currentList || currentList.type !== 'ol') {
          currentList = { type: 'ol', el: document.createElement('ol') };
          container.appendChild(currentList.el);
        }
        const li = document.createElement('li');
        appendInlineFormatted(li, olMatch[1], postFn);
        currentList.el.appendChild(li);
      } else if (ulMatch) {
        currentQuote = null;
        if (!currentList || currentList.type !== 'ul') {
          currentList = { type: 'ul', el: document.createElement('ul') };
          container.appendChild(currentList.el);
        }
        const li = document.createElement('li');
        appendInlineFormatted(li, ulMatch[1], postFn);
        currentList.el.appendChild(li);
      } else {
        currentList = null;
        currentQuote = null;
        if (headingMatch) {
          const h = document.createElement('h' + headingMatch[1].length);
          appendInlineFormatted(h, headingMatch[2], postFn);
          container.appendChild(h);
        } else if (line.length === 0) {
          if (i > 0 && i < lines.length - 1) container.appendChild(document.createElement('br'));
        } else {
          const div = document.createElement('div');
          appendInlineFormatted(div, line, postFn);
          container.appendChild(div);
        }
      }
    }
  }

  function renderRichContent(container, text, postFn) {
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
        copyBtn.addEventListener('click', () => { if (postFn) postFn({ type: 'copyText', text: code }); });
        const insertBtn = document.createElement('button');
        insertBtn.textContent = 'Insert';
        insertBtn.addEventListener('click', () => { if (postFn) postFn({ type: 'insertCode', text: code }); });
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
        renderMarkdownSegment(container, part, postFn);
      }
    }
  }

  function normPermKind(k) {
    return typeof k === 'string' ? k.trim().toLowerCase().replace(/-/g, '_') : '';
  }

  function findOnceAllowOption(opts) {
    const list = Array.isArray(opts) ? opts.filter((o) => o && o.optionId) : [];
    for (const o of list) {
      const nk = normPermKind(o.kind);
      if (nk) {
        if (nk === 'allow_once') return o;
      } else if (normPermKind(o.optionId) === 'allow_once') {
        return o;
      }
    }
    return null;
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

  function findRejectOption(opts) {
    const list = Array.isArray(opts) ? opts.filter((o) => o && o.optionId) : [];
    return list.find((o) => /^(?:reject|deny|cancel|abort)/.test(normPermKind(o.kind))) || null;
  }

  function stateBadgeLabel(state, unread) {
    if (unread || state === 'completed_unread') return 'DONE';
    if (state === 'awaiting_approval') return 'WAIT';
    if (state === 'running') return 'RUN';
    if (state === 'connecting') return 'CONN';
    if (state === 'idle') return 'IDLE';
    if (state === 'error') return 'ERR';
    return 'OFF';
  }

  function renderTurnCards(container, turns, opts) {
    const postFn = opts && opts.postMsg;
    const addSimple = opts && opts.appendSimpleCard;
    const agentLabel = (opts && opts.agentLabel) || 'Copilot (ACP)';
    for (const t of turns || []) {
      if (!t) continue;
      if (t.userText || (Array.isArray(t.attachments) && t.attachments.length > 0)) {
        if (addSimple) {
          addSimple('user', 'You', t.userText || '', t.attachments || []);
        } else {
          const uCard = document.createElement('div');
          uCard.className = 'msg user';
          const uRole = document.createElement('div');
          uRole.className = 'msg-role';
          uRole.textContent = 'You';
          const uBody = document.createElement('div');
          uBody.className = 'msg-body';
          renderRichContent(uBody, t.userText || '', postFn);
          uCard.appendChild(uRole);
          uCard.appendChild(uBody);
          container.appendChild(uCard);
        }
      }
      if (t.assistantText || t.thoughtText || (Array.isArray(t.tools) && t.tools.length > 0)) {
        const card = document.createElement('div');
        card.className = 'msg assistant';
        const role = document.createElement('div');
        role.className = 'msg-role assistant-head';
        role.textContent = agentLabel;
        card.appendChild(role);
        if (t.thoughtText || (Array.isArray(t.tools) && t.tools.length > 0)) {
          const tl = document.createElement('details');
          tl.className = 'work-timeline';
          const sum = document.createElement('summary');
          sum.className = 'work-summary';
          const toolCount = Array.isArray(t.tools) ? t.tools.length : 0;
          sum.textContent = toolCount > 0 ? 'Completed ' + toolCount + (toolCount === 1 ? ' step' : ' steps') : 'Thinking (completed)';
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
          renderRichContent(body, t.assistantText, postFn);
          card.appendChild(body);
          const footer = document.createElement('div');
          footer.className = 'msg-footer';
          const copyBtn = document.createElement('button');
          copyBtn.className = 'footer-btn';
          copyBtn.textContent = 'Copy';
          copyBtn.addEventListener('click', () => { if (postFn) postFn({ type: 'copyText', text: t.assistantText }); });
          footer.appendChild(copyBtn);
          card.appendChild(footer);
        }
        container.appendChild(card);
      }
      if (t.errorText) {
        if (addSimple) addSimple('error', 'Error', t.errorText);
      }
      if (t.status === 'interrupted') {
        if (addSimple) addSimple('system', 'Status', '前回の応答は中断されました');
      }
    }
  }

  function renderChangesWidget(barEl, turnId, files, undone, isBusy, postFn, localId) {
    const list = Array.isArray(files) ? files : [];
    barEl.textContent = '';
    if (list.length === 0) {
      barEl.classList.remove('visible');
      return null;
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
      barEl.classList.remove('visible');
      barEl.textContent = '';
      if (postFn) postFn({ type: 'keepTurnChanges', turnId, ...(localId ? { localId } : {}) });
    });
    const undoBtn = document.createElement('button');
    undoBtn.className = undone ? '' : 'danger';
    undoBtn.setAttribute('data-role', 'undo-btn');
    undoBtn.setAttribute('data-undone', undone ? '1' : '0');
    undoBtn.dataset.role = 'undo-btn';
    undoBtn.dataset.undone = undone ? '1' : '0';
    undoBtn.textContent = undone ? '元に戻しました' : 'Undo';
    undoBtn.disabled = Boolean(undone) || Boolean(isBusy);
    undoBtn.addEventListener('click', () => {
      if (postFn) postFn({ type: 'undoTurnChanges', turnId, ...(localId ? { localId } : {}) });
    });
    actions.appendChild(keepBtn);
    actions.appendChild(undoBtn);
    head.appendChild(summary);
    head.appendChild(actions);
    barEl.appendChild(head);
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
        if (postFn) postFn({ type: 'openTurnDiff', turnId, path: filePath, ...(localId ? { localId } : {}) });
      });
      row.appendChild(left);
      row.appendChild(diffBtn);
      fileListEl.appendChild(row);
    }
    barEl.appendChild(fileListEl);
    barEl.classList.add('visible');
    return undoBtn;
  }
  `;
}

module.exports = {
  AcpSessionManager,
  AcpChatViewProvider,
  AcpMissionControlPanel,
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
