'use strict';
const vscode = require('vscode');
const http = require('http');
const childProcess = require('child_process');
const acpWebviewModule = require('./acp-webview');
const {
  AcpChatViewProvider,
  AcpSessionManager = null,
  AcpMissionControlPanel = null,
} = acpWebviewModule;
const { parseTraceParent } = require('./acp-client');

const EXTENSION_VERSION = '0.13.0';
const KUCODE_CLI_BIN = '/usr/local/bin/kucode';
const DOCTOR_EXEC_TIMEOUT_MS = 30000;
const DOCTOR_EXEC_MAX_BUFFER = 512 * 1024;
const DOCKED_STATE_KEY = 'kucode.acpChatView.dockedInSecondarySideBar';
const BATTERY_PROMPT_DISMISSED_KEY = 'kucode.batteryPromptDismissed';
const BATTERY_PROMPT_LAST_VERSION_KEY = 'kucode.batteryPromptLastVersion';

let acpProviderInstance = null;
let sessionManagerInstance = null;
let missionControlPanelInstance = null;
let acpStatusItemInstance = null;
let fleetChangedListener = null;
let activeExtensionContext = null;
let snapshotProviderInstance = null;
let dockingPromise = null;
let startupDockTimer = null;
let activationGen = 0;

const OST_COLORS = {
  'editor.background': '#000000',
  'editor.foreground': '#f3f4f6',
  'editorGutter.background': '#000000',
  'editorLineNumber.foreground': '#6b7280',
  'editorLineNumber.activeForeground': '#f9fafb',
  'editorCursor.foreground': '#38bdf8',
  'sideBar.background': '#050505',
  'sideBar.foreground': '#e5e7eb',
  'sideBar.border': '#1f2937',
  'sideBarSectionHeader.background': '#0a0a0c',
  'activityBar.background': '#000000',
  'activityBar.foreground': '#f3f4f6',
  'activityBar.activeBorder': '#38bdf8',
  'panel.background': '#000000',
  'panel.border': '#1f2937',
  'terminal.background': '#000000',
  'terminal.foreground': '#f3f4f6',
  'terminalCursor.foreground': '#38bdf8',
  'titleBar.activeBackground': '#000000',
  'titleBar.inactiveBackground': '#000000',
  'statusBar.background': '#08080a',
  'statusBar.foreground': '#e5e7eb',
  'statusBar.border': '#1f2937',
  'tab.activeBackground': '#0d1117',
  'tab.activeForeground': '#ffffff',
  'tab.activeBorderTop': '#38bdf8',
  'tab.inactiveBackground': '#000000',
  'tab.inactiveForeground': '#9ca3af',
  'editorGroupHeader.tabsBackground': '#000000',
};

const VST_COLORS = {
  'editor.background': '#12141a',
  'editor.foreground': '#f3f4f6',
  'editorGutter.background': '#12141a',
  'editorLineNumber.foreground': '#64748b',
  'editorLineNumber.activeForeground': '#f8fafc',
  'editorCursor.foreground': '#38bdf8',
  'sideBar.background': '#171a22',
  'sideBar.foreground': '#e2e8f0',
  'sideBar.border': '#283040',
  'sideBarSectionHeader.background': '#1c202b',
  'activityBar.background': '#0f1117',
  'activityBar.foreground': '#f1f5f9',
  'activityBar.activeBorder': '#38bdf8',
  'panel.background': '#14171f',
  'panel.border': '#283040',
  'terminal.background': '#12141a',
  'terminal.foreground': '#f3f4f6',
  'terminalCursor.foreground': '#38bdf8',
  'titleBar.activeBackground': '#0f1117',
  'titleBar.inactiveBackground': '#0f1117',
  'statusBar.background': '#171a22',
  'statusBar.foreground': '#e2e8f0',
  'statusBar.border': '#283040',
  'tab.activeBackground': '#1e2430',
  'tab.activeForeground': '#ffffff',
  'tab.activeBorderTop': '#38bdf8',
  'tab.inactiveBackground': '#12141a',
  'tab.inactiveForeground': '#94a3b8',
  'editorGroupHeader.tabsBackground': '#12141a',
};

function callHost(method, path, body, options) {
  return new Promise((resolve, reject) => {
    const port = Number(process.env.KUCODE_ADMIN_PORT || 0);
    const token = process.env.KUCODE_ADMIN_TOKEN || '';
    if (!port) {
      reject(new Error('KUCODE_ADMIN_PORT is not configured'));
      return;
    }
    const opts = options && typeof options === 'object' ? options : {};
    const payload = body !== undefined && body !== null ? Buffer.from(body, 'utf8') : null;
    const headers = { 'X-KuCode-Token': token };
    const parsedTp = parseTraceParent(opts.traceparent || process.env.TRACEPARENT);
    if (parsedTp) {
      headers.traceparent = parsedTp.normalized;
    }
    if (payload) {
      headers['Content-Type'] = opts.contentType || 'text/plain; charset=utf-8';
      headers['Content-Length'] = String(payload.length);
    }
    const timeout = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 60000;
    const req = http.request(
      { hostname: '127.0.0.1', port, path, method, headers, timeout },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(text);
          } else {
            const err = new Error('Host API HTTP ' + res.statusCode + ': ' + text);
            err.statusCode = res.statusCode;
            err.responseText = text;
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Host API timed out'));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function setStatusFeedback(message) {
  if (typeof vscode.window.setStatusBarMessage === 'function') {
    vscode.window.setStatusBarMessage(message, 1800);
  }
}

async function writeHostClipboard(text) {
  let hostOk = false;
  let lastError = null;
  try {
    await callHost('POST', '/copy', text);
    hostOk = true;
  } catch (err) {
    lastError = err;
  }
  let webOk = false;
  try {
    await vscode.env.clipboard.writeText(text);
    webOk = true;
  } catch (err) {
    if (!lastError) lastError = err;
  }
  if (!hostOk && !webOk) {
    throw lastError || new Error('Clipboard write failed');
  }
}

async function readHostClipboard() {
  // Always read via Android host ClipboardManager (`GET /clipboard`) instead of
  // `vscode.env.clipboard.readText()`, which throws NotAllowedError and opens a
  // sticky permission prompt in Android WebView.
  return await callHost('GET', '/clipboard');
}

function getDocumentEol(document) {
  const crlfValue = vscode.EndOfLine ? vscode.EndOfLine.CRLF : 2;
  return document && document.eol === crlfValue ? '\r\n' : '\n';
}

function extractEditorCopyPlan(editor) {
  const document = editor.document;
  const selections = editor.selections || [];
  const eol = getDocumentEol(document);
  const nonEmpty = selections.filter((sel) => !sel.isEmpty);
  if (nonEmpty.length > 0) {
    return {
      text: selections.map((sel) => document.getText(sel)).join(eol),
      deleteRanges: nonEmpty,
      lineCopy: false,
    };
  }
  const lineNums = Array.from(new Set(selections.map((sel) => sel.active.line))).sort((a, b) => a - b);
  const lines = lineNums.map((num) => document.lineAt(num));
  return {
    text: lines.map((line) => line.text + eol).join(''),
    deleteRanges: lines.map((line) => line.rangeIncludingLineBreak),
    lineCopy: true,
  };
}

function normalizeTerminalPasteText(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

async function editorCopyCommand() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage('アクティブなエディタがありません');
    return;
  }
  try {
    const { text } = extractEditorCopyPlan(editor);
    await writeHostClipboard(text);
    setStatusFeedback('$(check) コピーしました');
  } catch (err) {
    vscode.window.showErrorMessage('コピーに失敗しました: ' + err.message);
  }
}

async function editorCutCommand() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage('アクティブなエディタがありません');
    return;
  }
  try {
    const { text, deleteRanges } = extractEditorCopyPlan(editor);
    await writeHostClipboard(text);
    if (deleteRanges.length > 0) {
      await editor.edit((editBuilder) => {
        for (const range of deleteRanges) {
          editBuilder.delete(range);
        }
      });
    }
    setStatusFeedback('$(check) 切り取りました');
  } catch (err) {
    vscode.window.showErrorMessage('切り取りに失敗しました: ' + err.message);
  }
}

async function editorPasteCommand() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    if (vscode.window.activeTerminal) {
      await terminalPasteCommand();
      return;
    }
    vscode.window.showInformationMessage('アクティブなエディタがありません');
    return;
  }
  try {
    const text = await readHostClipboard();
    if (!text) {
      setStatusFeedback('クリップボードは空です');
      return;
    }
    const selections = editor.selections || [];
    const splitLines = selections.length > 1 ? text.split(/\r?\n/) : null;
    const pasteLinePerCursor = Boolean(splitLines && splitLines.length === selections.length);
    await editor.edit((editBuilder) => {
      selections.forEach((sel, idx) => {
        editBuilder.replace(sel, pasteLinePerCursor ? splitLines[idx] : text);
      });
    });
    setStatusFeedback('$(check) 貼り付けました');
  } catch (err) {
    vscode.window.showErrorMessage('貼り付けに失敗しました: ' + err.message);
  }
}

async function terminalCopyCommand() {
  const terminal = vscode.window.activeTerminal;
  if (!terminal) {
    vscode.window.showInformationMessage('アクティブなターミナルがありません');
    return;
  }
  try {
    await vscode.commands.executeCommand('workbench.action.terminal.copySelection');
    setStatusFeedback('$(check) ターミナル選択をコピーしました');
  } catch (err) {
    vscode.window.showErrorMessage('ターミナルのコピーに失敗しました: ' + err.message);
  }
}

async function terminalPasteCommand() {
  const terminal = vscode.window.activeTerminal;
  if (!terminal) {
    vscode.window.showInformationMessage('アクティブなターミナルがありません');
    return;
  }
  try {
    const text = await readHostClipboard();
    if (!text) {
      setStatusFeedback('クリップボードは空です');
      return;
    }
    terminal.sendText(normalizeTerminalPasteText(text), false);
    if (typeof terminal.show === 'function') {
      terminal.show(false);
    }
    setStatusFeedback('$(check) ターミナルへ貼り付けました');
  } catch (err) {
    vscode.window.showErrorMessage('ターミナルへの貼り付けに失敗しました: ' + err.message);
  }
}

async function openTextTabAndCopy(content, language, copiedMessage, options) {
  const preview = Boolean(options && options.preview);
  const doc = await vscode.workspace.openTextDocument({ content, language });
  await vscode.window.showTextDocument(doc, { preview });
  let copied = false;
  try {
    await writeHostClipboard(content);
    copied = true;
  } catch (_) {
    // Ignore when clipboard is unavailable
  }
  if (copied) {
    vscode.window.showInformationMessage(copiedMessage);
  }
}

function redactAdminToken(value) {
  const str = String(value === undefined || value === null ? '' : value);
  const token = process.env.KUCODE_ADMIN_TOKEN || '';
  if (!token) return str;
  return str.split(token).join('[REDACTED]');
}

function execKucodeDoctorMarkdown() {
  return new Promise((resolve, reject) => {
    childProcess.execFile(
      KUCODE_CLI_BIN,
      ['doctor', '--markdown'],
      {
        encoding: 'utf8',
        timeout: DOCTOR_EXEC_TIMEOUT_MS,
        maxBuffer: DOCTOR_EXEC_MAX_BUFFER,
      },
      (err, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : String(stdout || '');
        if (!err || outStr.trim().startsWith('# KuCode')) {
          resolve(redactAdminToken(outStr));
          return;
        }
        const errText = stderr && String(stderr).trim()
          ? (err.message || 'execFile failed') + ': ' + String(stderr).trim()
          : (err.message || String(err));
        reject(new Error(redactAdminToken(errText)));
      }
    );
  });
}

async function runDoctorCommand() {
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'KuCode: 環境 & 実機チェック (kucode doctor) を実行中...',
      cancellable: false,
    },
    async () => {
      try {
        const report = await execKucodeDoctorMarkdown();
        await openTextTabAndCopy(
          report || '(レポート出力なし)',
          'markdown',
          '環境 & 実機チェック (kucode doctor) レポートを開き、クリップボードへコピーしました',
          { preview: true }
        );
      } catch (err) {
        vscode.window.showErrorMessage(
          '環境 & 実機チェック (kucode doctor) に失敗しました: ' + redactAdminToken(err && err.message ? err.message : err)
        );
      }
    }
  );
}

function reportHostEvent(level, source, msg, traceparent) {
  if (!process.env.KUCODE_ADMIN_PORT) return;
  callHost('POST', '/event', JSON.stringify({ level, source, msg }), {
    contentType: 'application/json; charset=utf-8',
    traceparent,
  }).catch(() => {});
}

function reportHostSpan(spanPayload, traceparent) {
  if (!process.env.KUCODE_ADMIN_PORT || !spanPayload || typeof spanPayload !== 'object') {
    return Promise.resolve(null);
  }
  return callHost('POST', '/span', JSON.stringify(spanPayload), {
    contentType: 'application/json; charset=utf-8',
    traceparent,
    timeoutMs: 3000,
  }).catch(() => null);
}

async function openSessionLogsCommand() {
  try {
    const rawJson = await callHost('GET', '/sessions');
    const parsed = JSON.parse(rawJson || '{}');
    const sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
    if (sessions.length === 0) {
      vscode.window.showInformationMessage('記録されたセッション診断履歴がまだありません');
      return;
    }

    const items = [];
    if (parsed.previousAbnormalSessionId) {
      const abn = sessions.find((s) => s.sessionId === parsed.previousAbnormalSessionId);
      if (abn) {
        items.push({
          label: '$(warning) 前回異常終了の AI 診断レポートを開く (' + abn.exitCategory + ')',
          description: abn.sessionId + ' | ' + (abn.durationHuman || ''),
          detail: abn.exitSummary || '',
          selector: abn.sessionId,
          format: 'ai',
        });
      }
    }

    for (const s of sessions) {
      const icon = s.isCurrentSession
        ? '$(record)'
        : s.status === 'ENDED_ABNORMALLY'
          ? '$(error)'
          : '$(pass)';
      const badge = s.isCurrentSession
        ? '現在稼働中'
        : s.status === 'ENDED_ABNORMALLY'
          ? '異常終了: ' + s.exitCategory
          : '正常終了: ' + s.exitCategory;
      items.push({
        label: icon + ' [' + badge + '] ' + s.sessionId,
        description: (s.startedAtUtc || '') + ' | ' + (s.durationHuman || '') + ' | err=' + (s.errorCount || 0) + ' warn=' + (s.warnCount || 0),
        detail: s.exitSummary || '',
        selector: s.sessionId,
        format: 'ai',
      });
    }

    const picked = await vscode.window.showQuickPick(items, {
      title: 'KuCode セッション診断履歴 & AI インプット取得（起動〜終了単位）',
      placeHolder: '閲覧・コピーするセッションを選択してください（Markdown を開きクリップボードへ自動コピーします）',
    });
    if (!picked) return;

    const bundle = await callHost(
      'GET',
      '/sessions/' + encodeURIComponent(picked.selector) + '?format=' + encodeURIComponent(picked.format)
    );
    await openTextTabAndCopy(
      bundle || '(データなし)',
      'markdown',
      'セッション診断レポート (' + picked.selector + ') を開き、AI インプット用にコピーしました'
    );
  } catch (err) {
    vscode.window.showErrorMessage('セッション診断履歴の取得に失敗しました: ' + err.message);
  }
}

async function toggleTerminalCommand() {
  await vscode.commands.executeCommand('workbench.action.terminal.toggleTerminal');
}

async function selectDisplayScaleCommand() {
  const presets = [
    { label: '標準（情報量重視）', description: 'zoom 0 / font 15px', zoom: 0, font: 15, line: 24, term: 14 },
    { label: '大（XREAL AURA 推奨）', description: 'zoom 0.5 / font 16px', zoom: 0.5, font: 16, line: 26, term: 15 },
    { label: '特大（遠距離・高視認性）', description: 'zoom 1.0 / font 18px', zoom: 1.0, font: 18, line: 29, term: 16 },
  ];
  const picked = await vscode.window.showQuickPick(presets, {
    title: 'KuCode 表示サイズ・ズーム',
    placeHolder: 'XR 空間での見やすいサイズを選択してください',
  });
  if (!picked) return;
  const cfg = vscode.workspace.getConfiguration();
  await cfg.update('window.zoomLevel', picked.zoom, vscode.ConfigurationTarget.Global);
  await cfg.update('editor.fontSize', picked.font, vscode.ConfigurationTarget.Global);
  await cfg.update('editor.lineHeight', picked.line, vscode.ConfigurationTarget.Global);
  await cfg.update('terminal.integrated.fontSize', picked.term, vscode.ConfigurationTarget.Global);
  vscode.window.showInformationMessage('表示サイズを「' + picked.label + '」に変更しました');
}

async function selectOpticalThemeCommand() {
  const themes = [
    {
      label: '$(eye) OST 純黒モード（XREAL AURA 光学シースルー向け）',
      description: '#000000 背景透過 + 高コントラスト枠線',
      colors: OST_COLORS,
      name: 'OST 純黒モード',
    },
    {
      label: '$(device-camera-video) VST 暗灰モード（パススルー・暗室向け）',
      description: '#12141a 不透明ダークスレート背景',
      colors: VST_COLORS,
      name: 'VST 暗灰モード',
    },
  ];
  const picked = await vscode.window.showQuickPick(themes, {
    title: 'KuCode 光学テーマ切替',
    placeHolder: 'デバイスの光学方式に合わせて選択してください',
  });
  if (!picked) return;
  const cfg = vscode.workspace.getConfiguration();
  await cfg.update('workbench.colorCustomizations', picked.colors, vscode.ConfigurationTarget.Global);
  vscode.window.showInformationMessage('光学テーマを「' + picked.name + '」に切り替えました');
}

async function openManagerCommand() {
  try {
    await callHost('POST', '/open-boot');
  } catch (err) {
    vscode.window.showErrorMessage('管理画面への切替に失敗しました: ' + err.message);
  }
}

async function requestStorageCommand() {
  try {
    await callHost('POST', '/storage-permission');
    vscode.window.showInformationMessage(
      'Android「Files」アプリの「KuCode」(/workspace) からファイルを直接読み書きできます'
    );
  } catch (err) {
    vscode.window.showErrorMessage('Android Files を開けませんでした: ' + err.message);
  }
}

function resolveTargetFilePath(uri) {
  if (uri && uri.scheme === 'file' && typeof uri.fsPath === 'string' && uri.fsPath.length > 0) {
    return uri.fsPath;
  }
  const editorUri =
    vscode.window &&
    vscode.window.activeTextEditor &&
    vscode.window.activeTextEditor.document &&
    vscode.window.activeTextEditor.document.uri;
  if (
    editorUri &&
    editorUri.scheme === 'file' &&
    typeof editorUri.fsPath === 'string' &&
    editorUri.fsPath.length > 0
  ) {
    return editorUri.fsPath;
  }
  return null;
}

function extractHostErrorMessage(err) {
  const rawText = err && typeof err.responseText === 'string' ? err.responseText : '';
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object' && typeof parsed.message === 'string' && parsed.message.trim()) {
        return redactAdminToken(parsed.message);
      }
    } catch (_) {
      // Non-JSON response body
    }
  }
  const msg = err && err.message ? String(err.message) : String(err || 'Unknown error');
  const httpJsonMatch = /^Host API HTTP \d+:\s*(\{[\s\S]*\})$/.exec(msg);
  if (httpJsonMatch) {
    try {
      const parsed = JSON.parse(httpJsonMatch[1]);
      if (parsed && typeof parsed === 'object' && typeof parsed.message === 'string' && parsed.message.trim()) {
        return redactAdminToken(parsed.message);
      }
    } catch (_) {
      // Non-JSON response body
    }
  }
  return redactAdminToken(msg);
}

async function runHostFileTransfer(config, uri) {
  const targetPath = resolveTargetFilePath(uri);
  if (!targetPath) {
    if (vscode.window && typeof vscode.window.showErrorMessage === 'function') {
      vscode.window.showErrorMessage(config.missingUriMessage);
    }
    return null;
  }

  try {
    const raw = await callHost(
      'POST',
      config.endpoint,
      JSON.stringify({ path: targetPath }),
      { contentType: 'application/json; charset=utf-8', timeoutMs: 120000 }
    );
    let parsed;
    try {
      parsed = JSON.parse(raw || '{}');
    } catch (_) {
      throw new Error('Invalid JSON response from Android host bridge');
    }
    if (!parsed || typeof parsed !== 'object' || parsed.state !== config.expectedState) {
      const failDetail =
        parsed && typeof parsed === 'object' && typeof parsed.message === 'string' && parsed.message.trim()
          ? parsed.message
          : 'Unexpected host response state';
      throw new Error(failDetail);
    }
    const successMessage =
      typeof parsed.message === 'string' && parsed.message.trim()
        ? parsed.message
        : config.defaultSuccessMessage;
    if (vscode.window && typeof vscode.window.showInformationMessage === 'function') {
      vscode.window.showInformationMessage(redactAdminToken(successMessage));
    }
    return parsed;
  } catch (err) {
    const detail = extractHostErrorMessage(err);
    if (vscode.window && typeof vscode.window.showErrorMessage === 'function') {
      vscode.window.showErrorMessage(config.errorPrefix + ': ' + detail);
    }
    return null;
  }
}

async function exportToDownloadsCommand(uri) {
  return await runHostFileTransfer(
    {
      endpoint: '/api/v1/android/export',
      expectedState: 'exported',
      errorPrefix: 'Android Downloads へのエクスポートに失敗しました',
      missingUriMessage: 'エクスポート対象のファイルが見つかりません（Explorer またはエディタでファイルを選択してください）',
      defaultSuccessMessage: 'Exported to Download/KuCode',
    },
    uri
  );
}

async function shareViaAndroidCommand(uri) {
  return await runHostFileTransfer(
    {
      endpoint: '/api/v1/android/share',
      expectedState: 'shared',
      errorPrefix: 'Android での共有に失敗しました',
      missingUriMessage: '共有対象のファイルが見つかりません（Explorer またはエディタでファイルを選択してください）',
      defaultSuccessMessage: 'Opened Android share sheet',
    },
    uri
  );
}

async function openBatterySettingsCommand() {
  try {
    await callHost('POST', '/battery-settings');
  } catch (err) {
    vscode.window.showErrorMessage('バッテリー最適化設定を開けませんでした: ' + err.message);
  }
}

async function maybePromptBatteryOptimization(context, options) {
  const port = Number(process.env.KUCODE_ADMIN_PORT || 0);
  const token = process.env.KUCODE_ADMIN_TOKEN || '';
  if (!Number.isInteger(port) || port <= 0 || !token) {
    return false;
  }
  if (
    !context ||
    !context.globalState ||
    typeof context.globalState.get !== 'function' ||
    typeof context.globalState.update !== 'function'
  ) {
    return false;
  }
  const opts = options && typeof options === 'object' ? options : {};
  const version = typeof opts.version === 'string' && opts.version ? opts.version : EXTENSION_VERSION;
  const hostCall = typeof opts.callHost === 'function' ? opts.callHost : callHost;
  const myGen = activationGen;

  if (context.globalState.get(BATTERY_PROMPT_DISMISSED_KEY) === true) {
    return false;
  }
  if (context.globalState.get(BATTERY_PROMPT_LAST_VERSION_KEY) === version) {
    return false;
  }

  let rawStatus;
  try {
    rawStatus = await hostCall('GET', '/host-status', null, { timeoutMs: 5000 });
  } catch (_) {
    return false;
  }
  if (activationGen !== myGen) {
    return false;
  }

  let status;
  try {
    status = JSON.parse(rawStatus || '{}');
  } catch (_) {
    return false;
  }
  if (!status || typeof status !== 'object' || status.batteryOptIgnored !== false) {
    return false;
  }

  if (
    context.globalState.get(BATTERY_PROMPT_DISMISSED_KEY) === true ||
    context.globalState.get(BATTERY_PROMPT_LAST_VERSION_KEY) === version
  ) {
    return false;
  }

  try {
    await context.globalState.update(BATTERY_PROMPT_LAST_VERSION_KEY, version);
  } catch (_) {
    // Best-effort version persistence
  }
  if (activationGen !== myGen) {
    return false;
  }
  if (!vscode.window || typeof vscode.window.showInformationMessage !== 'function') {
    return false;
  }

  const choice = await vscode.window.showInformationMessage(
    'Android のバッテリー最適化が有効のため、バックグラウンド時に KuCode サーバーが停止される場合があります。最適化から除外することをおすすめします。',
    '設定を開く',
    '今後表示しない'
  );
  if (activationGen !== myGen) {
    return false;
  }
  if (choice === '設定を開く') {
    try {
      await hostCall('POST', '/battery-settings');
    } catch (_) {
      // Best-effort settings launch
    }
  } else if (choice === '今後表示しない') {
    try {
      await context.globalState.update(BATTERY_PROMPT_DISMISSED_KEY, true);
    } catch (_) {
      // Best-effort dismissal persistence
    }
  }
  return true;
}

function createSnapshotContentProvider() {
  const snapshots = new Map();
  const emitter = typeof vscode.EventEmitter === 'function' ? new vscode.EventEmitter() : null;

  function normalizeKey(uriOrString) {
    if (!uriOrString) return '';
    if (typeof uriOrString === 'string') return uriOrString;
    if (typeof uriOrString.toString === 'function') return uriOrString.toString();
    return String(uriOrString);
  }

  return {
    onDidChange: emitter ? emitter.event : undefined,
    setSnapshot(uriString, content) {
      const key = normalizeKey(uriString);
      if (!key) return;
      snapshots.set(key, content === undefined || content === null ? '' : String(content));
      if (emitter && vscode.Uri && typeof vscode.Uri.parse === 'function') {
        try {
          emitter.fire(typeof uriString === 'string' ? vscode.Uri.parse(key) : uriString);
        } catch (_) {
          // Ignore change event errors in minimal mocks
        }
      }
    },
    clearSnapshots() {
      snapshots.clear();
    },
    provideTextDocumentContent(uri) {
      const key = normalizeKey(uri);
      if (snapshots.has(key)) {
        return snapshots.get(key);
      }
      if (uri && typeof uri === 'object' && typeof uri.path === 'string' && snapshots.has(uri.path)) {
        return snapshots.get(uri.path);
      }
      return '';
    },
    dispose() {
      snapshots.clear();
      if (emitter && typeof emitter.dispose === 'function') {
        emitter.dispose();
      }
    },
  };
}

function createCodeActionProvider() {
  function buildAction(title, kind, command) {
    if (typeof vscode.CodeAction === 'function') {
      const action = new vscode.CodeAction(title, kind);
      action.command = command;
      return action;
    }
    return { title, kind, command };
  }

  return {
    provideCodeActions(document, range, actionContext) {
      const actions = [];
      const quickFixKind =
        vscode.CodeActionKind && vscode.CodeActionKind.QuickFix !== undefined
          ? vscode.CodeActionKind.QuickFix
          : 'quickfix';
      const refactorKind =
        vscode.CodeActionKind && vscode.CodeActionKind.Refactor !== undefined
          ? vscode.CodeActionKind.Refactor
          : 'refactor';

      if (actionContext && Array.isArray(actionContext.diagnostics) && actionContext.diagnostics.length > 0) {
        const diagTitle = 'KuCode AI: エラーを修正相談';
        const diagAction = buildAction(diagTitle, quickFixKind, {
          command: 'kucode.askAcpFixDiagnostics',
          title: diagTitle,
          arguments: [document && document.uri, range, actionContext.diagnostics],
        });
        diagAction.diagnostics = actionContext.diagnostics;
        actions.push(diagAction);
      }

      if (range && !range.isEmpty) {
        const explainTitle = 'KuCode AI: 選択範囲を説明 / 相談';
        actions.push(
          buildAction(explainTitle, refactorKind, {
            command: 'kucode.sendSelectionToAcp',
            title: explainTitle,
          })
        );
      }

      return actions;
    },
  };
}

async function ensureDockedInSecondarySideBar(context) {
  if (!context || !context.globalState || typeof context.globalState.get !== 'function') {
    return false;
  }
  if (context.globalState.get(DOCKED_STATE_KEY) === true) {
    return true;
  }
  if (dockingPromise) {
    return await dockingPromise;
  }
  const myGen = activationGen;
  const run = (async () => {
    let focused = false;
    try {
      await vscode.commands.executeCommand('kucode.acpChatView.focus');
      focused = true;
    } catch (_) {
      focused = false;
    }
    if (!focused || activationGen !== myGen) {
      return false;
    }

    let moved = false;
    try {
      await vscode.commands.executeCommand('workbench.action.moveViewToSecondarySideBar');
      moved = true;
    } catch (_) {
      moved = false;
    }
    if (!moved || activationGen !== myGen) {
      return false;
    }

    try {
      await vscode.commands.executeCommand('workbench.view.explorer');
    } catch (_) {
      // Best-effort: keep Explorer on the primary side bar
    }
    try {
      await vscode.commands.executeCommand('kucode.acpChatView.focus');
    } catch (_) {
      // Best-effort: keep ACP Chat focused in the Secondary Side Bar
    }

    if (activationGen !== myGen) {
      return false;
    }
    if (typeof context.globalState.update === 'function') {
      try {
        await context.globalState.update(DOCKED_STATE_KEY, true);
      } catch (_) {
        // Ignore persistence errors in mock environments
      }
    }
    return true;
  })();

  dockingPromise = run;
  try {
    return await run;
  } finally {
    if (dockingPromise === run) {
      dockingPromise = null;
    }
  }
}

async function openAcpChatCommand(contextRef) {
  const ctx =
    contextRef && contextRef.globalState && typeof contextRef.globalState.get === 'function'
      ? contextRef
      : activeExtensionContext;

  if (ctx && ctx.globalState && typeof ctx.globalState.get === 'function') {
    const docked = await ensureDockedInSecondarySideBar(ctx);
    let focused = false;
    try {
      await vscode.commands.executeCommand('kucode.acpChatView.focus');
      focused = true;
    } catch (_) {
      // Ignore when webview view focus command is unavailable
    }
    if (!focused && !docked) {
      try {
        await vscode.commands.executeCommand('workbench.view.extension.kucode');
      } catch (_) {
        // Ignore when workbench view container command is unavailable
      }
      try {
        await vscode.commands.executeCommand('kucode.acpChatView.focus');
      } catch (_) {
        // Ignore when webview view focus command is unavailable
      }
    }
    return;
  }

  try {
    await vscode.commands.executeCommand('workbench.view.extension.kucode');
  } catch (_) {
    // Ignore when workbench view container command is unavailable
  }
  try {
    await vscode.commands.executeCommand('kucode.acpChatView.focus');
  } catch (_) {
    // Ignore when webview view focus command is unavailable
  }
}

async function toggleAcpChatCommand() {
  if (
    acpProviderInstance &&
    typeof acpProviderInstance.isViewVisible === 'function' &&
    acpProviderInstance.isViewVisible() === true
  ) {
    try {
      await vscode.commands.executeCommand('workbench.action.toggleAuxiliaryBar');
    } catch (_) {
      // Ignore when auxiliary bar toggle command is unavailable
    }
    return;
  }
  await openAcpChatCommand();
}

async function sendSelectionToAcpCommand() {
  await openAcpChatCommand();
  if (acpProviderInstance) {
    await acpProviderInstance.attachActiveSelection();
  } else {
    vscode.window.showInformationMessage('AI エージェント (ACP) パネルを初期化中です');
  }
}

async function askAcpFixDiagnosticsCommand(uri, range, diagnostics) {
  await openAcpChatCommand();
  let targetUri = uri;
  let targetRange = range;
  let targetDiagnostics = diagnostics;

  if (!targetUri) {
    const editor = vscode.window && vscode.window.activeTextEditor;
    if (editor && editor.document) {
      targetUri = editor.document.uri;
      if (!targetRange && editor.selection) {
        targetRange = editor.selection;
      }
    }
  }
  if (!Array.isArray(targetDiagnostics) || targetDiagnostics.length === 0) {
    if (targetUri && vscode.languages && typeof vscode.languages.getDiagnostics === 'function') {
      const found = vscode.languages.getDiagnostics(targetUri);
      if (Array.isArray(found)) {
        targetDiagnostics = found;
      }
    }
  }

  if (acpProviderInstance && typeof acpProviderInstance.attachDiagnosticsPrompt === 'function') {
    await acpProviderInstance.attachDiagnosticsPrompt(targetUri, targetRange, targetDiagnostics);
  } else if (!acpProviderInstance) {
    vscode.window.showInformationMessage('AI エージェント (ACP) パネルを初期化中です');
  }
}

async function setupAntigravityCliCommand() {
  if (acpProviderInstance) {
    await acpProviderInstance.openInTerminal('kucode-install-agy && agy acp --login', 'KuCode: Antigravity CLI (agy) Setup');
    return;
  }
  if (typeof vscode.window.createTerminal === 'function') {
    const term = vscode.window.createTerminal({ name: 'KuCode: Antigravity CLI (agy) Setup' });
    term.show(false);
    term.sendText('kucode-install-agy && agy acp --login', true);
  }
}

async function setupCopilotCliCommand() {
  if (acpProviderInstance) {
    await acpProviderInstance.openInTerminal('kucode-install-copilot && copilot login', 'KuCode: Copilot CLI Setup');
    return;
  }
  if (typeof vscode.window.createTerminal === 'function') {
    const term = vscode.window.createTerminal({ name: 'KuCode: Copilot CLI Setup' });
    term.show(false);
    term.sendText('kucode-install-copilot && copilot login', true);
  }
}

function getActiveSessionManager() {
  return sessionManagerInstance || (acpProviderInstance && acpProviderInstance.sessionManager) || null;
}

function updateAcpStatusBar(summaryInput) {
  const item = acpStatusItemInstance;
  if (!item) return;
  const mgr = getActiveSessionManager();
  const hasFullSummary =
    summaryInput &&
    typeof summaryInput === 'object' &&
    typeof summaryInput.waitingCount === 'number' &&
    typeof summaryInput.runningCount === 'number' &&
    typeof summaryInput.unreadCount === 'number';
  const summary = hasFullSummary
    ? summaryInput
    : (mgr && typeof mgr.getFleetStatusSummary === 'function' ? mgr.getFleetStatusSummary() : summaryInput) || null;

  const waitingCount = summary && Number.isFinite(Number(summary.waitingCount)) ? Number(summary.waitingCount) : 0;
  const runningCount = summary && Number.isFinite(Number(summary.runningCount)) ? Number(summary.runningCount) : 0;
  const unreadCount = summary && Number.isFinite(Number(summary.unreadCount)) ? Number(summary.unreadCount) : 0;
  const overlapCount = summary && Number.isFinite(Number(summary.overlapCount)) ? Number(summary.overlapCount) : 0;
  const overlapNote = overlapCount > 0 ? ' | ⚠ Overlap: ' + overlapCount : '';

  if (waitingCount > 0) {
    item.text =
      '$(warning) ACP: ' +
      waitingCount +
      ' approval' +
      (runningCount > 0 ? ' (' + runningCount + ' running)' : '');
    item.tooltip =
      '承認待ちの ACP セッションへ移動 (Alt+J) — waiting=' +
      waitingCount +
      ', running=' +
      runningCount +
      overlapNote;
    item.command = 'kucode.jumpToWaitingAcpSession';
    item.backgroundColor =
      typeof vscode.ThemeColor === 'function'
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
  } else if (runningCount > 0) {
    item.text = '$(hubot) ACP: ' + runningCount + ' running';
    item.tooltip = 'KuCode: Agent Mission Control を開く (Ctrl+Shift+A) — running=' + runningCount + overlapNote;
    item.command = 'kucode.openAgentMissionControl';
    item.backgroundColor = undefined;
  } else if (unreadCount > 0) {
    item.text = '$(check) ACP: ' + unreadCount + ' done';
    item.tooltip = 'KuCode: Agent Mission Control を開く (Ctrl+Shift+A) — completed=' + unreadCount + overlapNote;
    item.command = 'kucode.openAgentMissionControl';
    item.backgroundColor = undefined;
  } else {
    item.text = '$(hubot) ACP';
    item.tooltip = 'KuCode: Agent Mission Control を開く (Ctrl+Shift+A)' + overlapNote;
    item.command = 'kucode.openAgentMissionControl';
    item.backgroundColor = undefined;
  }

  if (typeof item.show === 'function') {
    item.show();
  }
}

async function openAgentMissionControlCommand(args) {
  if (!missionControlPanelInstance || typeof missionControlPanelInstance.openOrReveal !== 'function') {
    if (vscode.window && typeof vscode.window.showInformationMessage === 'function') {
      vscode.window.showInformationMessage('AI エージェント Mission Control を初期化中です');
    }
    return undefined;
  }
  if (!vscode.window || typeof vscode.window.createWebviewPanel !== 'function') {
    if (vscode.window && typeof vscode.window.showInformationMessage === 'function') {
      vscode.window.showInformationMessage('現在のホスト環境では Mission Control Webview パネルを利用できません');
    }
    return undefined;
  }
  const opts =
    args && typeof args === 'object'
      ? args
      : typeof args === 'string' && args
        ? { focusSessionId: args }
        : {};
  try {
    return await missionControlPanelInstance.openOrReveal(opts);
  } catch (err) {
    if (vscode.window && typeof vscode.window.showErrorMessage === 'function') {
      vscode.window.showErrorMessage(
        'Mission Control を開けませんでした: ' + (err && err.message ? err.message : String(err))
      );
    }
    return undefined;
  }
}

async function jumpToWaitingAcpSessionCommand() {
  const mgr = getActiveSessionManager();
  if (!mgr) {
    if (vscode.window && typeof vscode.window.showInformationMessage === 'function') {
      vscode.window.showInformationMessage('AI エージェント (ACP) パネルを初期化中です');
    }
    return null;
  }
  const currentId = acpProviderInstance
    ? acpProviderInstance.focusedSessionId || acpProviderInstance.currentLocalSessionId || null
    : null;
  let waiting = null;
  if (typeof mgr.getNextWaitingSession === 'function') {
    waiting = mgr.getNextWaitingSession(currentId);
  } else if (typeof mgr.getWaitingSessions === 'function') {
    const waitingList = mgr.getWaitingSessions();
    waiting = Array.isArray(waitingList) && waitingList.length > 0 ? waitingList[0] : null;
  }
  const waitingId =
    typeof waiting === 'string'
      ? waiting
      : waiting && waiting.localId
        ? waiting.localId
        : null;
  if (!waitingId) {
    setStatusFeedback('承認待ちの ACP セッションはありません');
    if (vscode.window && typeof vscode.window.showInformationMessage === 'function') {
      vscode.window.showInformationMessage('承認待ちの ACP セッションはありません');
    }
    return null;
  }
  await openAcpChatCommand();
  if (acpProviderInstance && typeof acpProviderInstance.focusSession === 'function') {
    await acpProviderInstance.focusSession(waitingId);
  } else if (typeof mgr.setSidebarFocus === 'function') {
    await mgr.setSidebarFocus(waitingId, true);
  }
  return waitingId;
}

function getCycleSessionCandidates(mgr) {
  if (!mgr || typeof mgr.listFleetSummaries !== 'function') return [];
  const all = mgr.listFleetSummaries();
  if (!Array.isArray(all) || all.length === 0) return [];
  const valid = all.filter((s) => s && typeof s.localId === 'string' && s.localId.length > 0);
  if (valid.length === 0) return [];

  const liveOrUnread = valid.filter(
    (s) => s.connected === true || (s.state && s.state !== 'disconnected')
  );
  let candidates =
    liveOrUnread.length >= 2 || (liveOrUnread.length === 1 && valid.length === 1)
      ? liveOrUnread
      : valid;
  const hasCreatedAt = candidates.every(
    (s) => typeof s.createdAt === 'number' && Number.isFinite(s.createdAt)
  );
  if (hasCreatedAt) {
    candidates = [...candidates].sort(
      (a, b) => a.createdAt - b.createdAt || a.localId.localeCompare(b.localId)
    );
  }
  return candidates;
}

async function cycleAcpSession(delta) {
  const mgr = getActiveSessionManager();
  if (!mgr) {
    if (vscode.window && typeof vscode.window.showInformationMessage === 'function') {
      vscode.window.showInformationMessage('AI エージェント (ACP) パネルを初期化中です');
    }
    return null;
  }
  const candidates = getCycleSessionCandidates(mgr);
  if (candidates.length === 0) {
    setStatusFeedback('切替可能な ACP セッションがありません');
    if (vscode.window && typeof vscode.window.showInformationMessage === 'function') {
      vscode.window.showInformationMessage('切替可能な ACP セッションがありません');
    }
    return null;
  }
  const currentId = acpProviderInstance
    ? acpProviderInstance.focusedSessionId || acpProviderInstance.currentLocalSessionId || null
    : null;
  const currentIdx = currentId ? candidates.findIndex((s) => s.localId === currentId) : -1;
  let nextIdx;
  if (currentIdx === -1) {
    nextIdx = delta >= 0 ? 0 : candidates.length - 1;
  } else {
    nextIdx = (currentIdx + delta + candidates.length) % candidates.length;
  }
  const target = candidates[nextIdx];
  if (!target || !target.localId) return null;

  if (acpProviderInstance && typeof acpProviderInstance.focusSession === 'function') {
    await acpProviderInstance.focusSession(target.localId);
  } else if (typeof mgr.setSidebarFocus === 'function') {
    await mgr.setSidebarFocus(target.localId, true);
  }
  const label = target.title || target.agentId || target.localId;
  setStatusFeedback('$(hubot) ACP: ' + label);
  return target.localId;
}

async function prevAcpSessionCommand() {
  return await cycleAcpSession(-1);
}

async function nextAcpSessionCommand() {
  return await cycleAcpSession(1);
}

async function openMenuCommand() {
  const items = [
    {
      label: '$(comment-discussion) AI エージェント (ACP) チャットを開く',
      description: 'Google Antigravity (agy acp) / Copilot / Gemini / Claude / Codex / OpenCode を OST 純黒チャットで利用',
      action: openAcpChatCommand,
    },
    {
      label: '$(layout) AI エージェント Mission Control を開く',
      description: '複数 ACP セッションの並行実行・承認トリアージ・2ペイン比較 (Ctrl+Shift+A)',
      action: openAgentMissionControlCommand,
    },
    {
      label: '$(rocket) Google Antigravity CLI (agy) をインストール / ログイン',
      description: '統合ターミナルで kucode-install-agy && agy acp --login を実行',
      action: setupAntigravityCliCommand,
    },
    {
      label: '$(sparkle) GitHub Copilot CLI (ACP) をインストール / ログイン',
      description: '統合ターミナルで kucode-install-copilot && copilot login を実行',
      action: setupCopilotCliCommand,
    },
    {
      label: '$(copy) エディタをコピー (Ctrl+C)',
      description: '選択テキストまたは現在行を Android クリップボードへコピー',
      action: editorCopyCommand,
    },
    {
      label: '$(scissors) エディタを切り取り (Ctrl+X)',
      description: '選択テキストまたは現在行をコピーして削除',
      action: editorCutCommand,
    },
    {
      label: '$(clippy) エディタへ貼り付け (Ctrl+V)',
      description: 'Android クリップボードの内容をエディタへ貼り付け',
      action: editorPasteCommand,
    },
    {
      label: '$(copy) ターミナル選択をコピー (Ctrl+Shift+C)',
      description: '統合ターミナルの選択範囲をクリップボードへコピー',
      action: terminalCopyCommand,
    },
    {
      label: '$(terminal) ターミナルへ貼り付け (Ctrl+Shift+V)',
      description: 'Android クリップボードの内容をアクティブなターミナルへ貼り付け',
      action: terminalPasteCommand,
    },
    {
      label: '$(checklist) 環境 & 実機チェック (kucode doctor) を実行',
      description: 'SDK ELF ABI・PRoot・node-pty・watcher・マウント・CA証明書・Host Bridge を一括確認',
      action: runDoctorCommand,
    },
    {
      label: '$(history) セッション診断履歴 & AI レポートを開く（現在・過去・異常終了）',
      description: '起動〜終了単位の全ログ・メトリクス・クラッシュ情報を AI インプット形式で取得',
      action: openSessionLogsCommand,
    },
    {
      label: '$(terminal) 統合ターミナルを開閉',
      description: 'Debian POSIX bash / apt / git / gh（JISキーボード補助）',
      action: toggleTerminalCommand,
    },
    {
      label: '$(zoom-in) 表示サイズ・ズームを変更（標準 / 大 / 特大）',
      description: 'XREAL AURA 70° FOV 向け文字サイズ調整',
      action: selectDisplayScaleCommand,
    },
    {
      label: '$(color-mode) 光学テーマを切替（OST 純黒 / VST 暗灰）',
      description: 'シースルー透過黒と不透明ダークをワンクリック切替',
      action: selectOpticalThemeCommand,
    },
    {
      label: '$(tools) 管理画面を開く（ミニCLI / 再起動）',
      description: '非PTYフォールバックターミナル・進捗・サーバー再起動画面へ切替',
      action: openManagerCommand,
    },
    {
      label: '$(folder-opened) Android Files で /workspace を開く',
      description: 'Android「Files」アプリの KuCode 共有フォルダを開く',
      action: requestStorageCommand,
    },
    {
      label: '$(shield) バッテリー設定を開く（制限なし推奨）',
      description: 'バックグラウンド停止を防ぐためアプリ情報 → バッテリーを「制限なし」に設定',
      action: openBatterySettingsCommand,
    },
  ];
  const picked = await vscode.window.showQuickPick(items, {
    title: 'KuCode 実機チェック & 空間設定メニュー',
    placeHolder: '実行する項目を選択してください',
  });
  if (picked) {
    await picked.action();
  }
}

function createSidebarMenuProvider() {
  const entries = [
    {
      label: 'AI エージェント (ACP)',
      description: 'Antigravity (agy) / Copilot / Gemini',
      icon: 'comment-discussion',
      command: 'kucode.openAcpChat',
    },
    {
      label: 'AI エージェント Mission Control',
      description: '並行セッション・承認トリアージ (Ctrl+Shift+A)',
      icon: 'layout',
      command: 'kucode.openAgentMissionControl',
    },
    {
      label: 'Antigravity (agy) セットアップ',
      description: 'インストール & ログイン',
      icon: 'rocket',
      command: 'kucode.setupAntigravityCli',
    },
    {
      label: 'Copilot CLI セットアップ',
      description: 'インストール & ログイン',
      icon: 'sparkle',
      command: 'kucode.setupCopilotCli',
    },
    {
      label: 'エディタをコピー',
      description: 'Ctrl+C',
      icon: 'copy',
      command: 'kucode.editorCopy',
    },
    {
      label: 'エディタを切り取り',
      description: 'Ctrl+X',
      icon: 'scissors',
      command: 'kucode.editorCut',
    },
    {
      label: 'エディタへ貼り付け',
      description: 'Ctrl+V',
      icon: 'clippy',
      command: 'kucode.editorPaste',
    },
    {
      label: 'ターミナル選択をコピー',
      description: 'Ctrl+Shift+C',
      icon: 'copy',
      command: 'kucode.terminalCopy',
    },
    {
      label: 'ターミナルへ貼り付け',
      description: 'Ctrl+Shift+V',
      icon: 'terminal',
      command: 'kucode.terminalPaste',
    },
    {
      label: '環境 & 実機チェック (kucode doctor)',
      description: 'レポート表示 & 自動コピー',
      icon: 'checklist',
      command: 'kucode.runDoctor',
    },
    {
      label: 'セッション診断履歴 (AI用)',
      description: '現在・過去・異常終了ログ',
      icon: 'history',
      command: 'kucode.openSessionLogs',
    },
    {
      label: 'ターミナル開閉',
      description: 'POSIX bash / gh',
      icon: 'terminal',
      command: 'kucode.toggleTerminal',
    },
    {
      label: '表示サイズ変更',
      description: '標準 / 大 / 特大',
      icon: 'zoom-in',
      command: 'kucode.selectDisplayScale',
    },
    {
      label: '光学テーマ切替',
      description: 'OST 純黒 / VST 暗灰',
      icon: 'color-mode',
      command: 'kucode.selectOpticalTheme',
    },
    {
      label: '管理画面を開く',
      description: 'ミニCLI / 再起動',
      icon: 'tools',
      command: 'kucode.openManager',
    },
    {
      label: 'Android Files で /workspace を開く',
      description: 'KuCode 共有フォルダを開く',
      icon: 'folder-opened',
      command: 'kucode.requestStorage',
    },
    {
      label: 'バッテリー設定を開く',
      description: '制限なし推奨（停止防止）',
      icon: 'shield',
      command: 'kucode.openBatterySettings',
    },
  ];

  return {
    getTreeItem(entry) {
      const item = new vscode.TreeItem(entry.label, vscode.TreeItemCollapsibleState.None);
      item.description = entry.description;
      item.iconPath = new vscode.ThemeIcon(entry.icon);
      item.command = { command: entry.command, title: entry.label };
      return item;
    },
    getChildren(element) {
      return element ? [] : entries;
    },
  };
}

function invokeDisposeSafe(target, disposals) {
  if (!target || typeof target.dispose !== 'function') return;
  try {
    disposals.push(Promise.resolve(target.dispose()).catch(() => {}));
  } catch (_) {
    // Ignore dispose errors during teardown
  }
}

function cleanupExtensionState() {
  activationGen += 1;
  if (startupDockTimer) {
    clearTimeout(startupDockTimer);
    startupDockTimer = null;
  }
  dockingPromise = null;
  activeExtensionContext = null;

  if (sessionManagerInstance && fleetChangedListener) {
    if (typeof sessionManagerInstance.off === 'function') {
      sessionManagerInstance.off('fleetChanged', fleetChangedListener);
    } else if (typeof sessionManagerInstance.removeListener === 'function') {
      sessionManagerInstance.removeListener('fleetChanged', fleetChangedListener);
    }
  }
  fleetChangedListener = null;

  if (acpStatusItemInstance) {
    const statusItem = acpStatusItemInstance;
    acpStatusItemInstance = null;
    if (typeof statusItem.hide === 'function') {
      try {
        statusItem.hide();
      } catch (_) {}
    }
    if (typeof statusItem.dispose === 'function') {
      try {
        statusItem.dispose();
      } catch (_) {}
    }
  }

  if (snapshotProviderInstance) {
    if (typeof snapshotProviderInstance.dispose === 'function') {
      snapshotProviderInstance.dispose();
    } else if (typeof snapshotProviderInstance.clearSnapshots === 'function') {
      snapshotProviderInstance.clearSnapshots();
    }
    snapshotProviderInstance = null;
  }

  const disposals = [];
  if (missionControlPanelInstance) {
    const panel = missionControlPanelInstance;
    missionControlPanelInstance = null;
    invokeDisposeSafe(panel, disposals);
  }
  if (acpProviderInstance) {
    const inst = acpProviderInstance;
    acpProviderInstance = null;
    invokeDisposeSafe(inst, disposals);
  }
  if (sessionManagerInstance) {
    const mgr = sessionManagerInstance;
    sessionManagerInstance = null;
    invokeDisposeSafe(mgr, disposals);
  }

  if (disposals.length > 0) {
    return Promise.all(disposals).then(() => undefined);
  }
  return undefined;
}

function notifyImplicitContextChange() {
  if (acpProviderInstance && typeof acpProviderInstance.pushImplicitContext === 'function') {
    try {
      const res = acpProviderInstance.pushImplicitContext();
      if (res && typeof res.catch === 'function') {
        res.catch(() => {});
      }
    } catch (_) {
      // Ignore implicit context sync errors in minimal mocks
    }
  }
}

function activate(context) {
  const prevCleanup = cleanupExtensionState();
  if (prevCleanup && typeof prevCleanup.catch === 'function') {
    prevCleanup.catch(() => {});
  }
  activationGen += 1;
  if (startupDockTimer) {
    clearTimeout(startupDockTimer);
    startupDockTimer = null;
  }
  dockingPromise = null;
  activeExtensionContext = context || null;

  snapshotProviderInstance = createSnapshotContentProvider();

  if (typeof AcpSessionManager === 'function') {
    sessionManagerInstance = new AcpSessionManager({
      reportHostEvent,
      reportHostSpan,
      writeHostClipboard,
      extensionVersion: '0.13.0',
      extensionContext: context,
      snapshotProvider: snapshotProviderInstance,
    });
  } else {
    sessionManagerInstance = null;
  }

  const providerOptions = {
    reportHostEvent,
    reportHostSpan,
    writeHostClipboard,
    extensionVersion: '0.13.0',
    extensionContext: context,
    snapshotProvider: snapshotProviderInstance,
    onOpenMissionControl: (args) => openAgentMissionControlCommand(args),
  };
  if (sessionManagerInstance) {
    providerOptions.sessionManager = sessionManagerInstance;
  }
  acpProviderInstance = new AcpChatViewProvider(providerOptions);

  if (acpProviderInstance) {
    if (typeof acpProviderInstance.on === 'function') {
      acpProviderInstance.on('openMissionControl', (args) => {
        Promise.resolve(openAgentMissionControlCommand(args)).catch(() => {});
      });
    }
    if (typeof acpProviderInstance.setMissionControlHandler === 'function') {
      acpProviderInstance.setMissionControlHandler((args) => openAgentMissionControlCommand(args));
    } else if (acpProviderInstance.onOpenMissionControl == null) {
      acpProviderInstance.onOpenMissionControl = (args) => openAgentMissionControlCommand(args);
    }
  }

  const activeSessionManager = getActiveSessionManager();
  if (typeof AcpMissionControlPanel === 'function') {
    missionControlPanelInstance = new AcpMissionControlPanel({
      sessionManager: activeSessionManager,
      extensionContext: context,
      extensionVersion: '0.13.0',
      onFocusSidebarSession: async (localId) => {
        await openAcpChatCommand();
        if (acpProviderInstance && typeof acpProviderInstance.focusSession === 'function') {
          await acpProviderInstance.focusSession(localId);
        } else {
          const mgr = getActiveSessionManager();
          if (mgr && typeof mgr.setSidebarFocus === 'function') {
            await mgr.setSidebarFocus(localId, true);
          }
        }
      },
    });
  } else {
    missionControlPanelInstance = null;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('kucode.openAcpChat', openAcpChatCommand),
    vscode.commands.registerCommand('kucode.toggleAcpChat', toggleAcpChatCommand),
    vscode.commands.registerCommand('kucode.openAgentMissionControl', openAgentMissionControlCommand),
    vscode.commands.registerCommand('kucode.jumpToWaitingAcpSession', jumpToWaitingAcpSessionCommand),
    vscode.commands.registerCommand('kucode.prevAcpSession', prevAcpSessionCommand),
    vscode.commands.registerCommand('kucode.nextAcpSession', nextAcpSessionCommand),
    vscode.commands.registerCommand('kucode.sendSelectionToAcp', sendSelectionToAcpCommand),
    vscode.commands.registerCommand('kucode.askAcpFixDiagnostics', askAcpFixDiagnosticsCommand),
    vscode.commands.registerCommand('kucode.setupAntigravityCli', setupAntigravityCliCommand),
    vscode.commands.registerCommand('kucode.setupCopilotCli', setupCopilotCliCommand),
    vscode.commands.registerCommand('kucode.openMenu', openMenuCommand),
    vscode.commands.registerCommand('kucode.editorCopy', editorCopyCommand),
    vscode.commands.registerCommand('kucode.editorCut', editorCutCommand),
    vscode.commands.registerCommand('kucode.editorPaste', editorPasteCommand),
    vscode.commands.registerCommand('kucode.terminalCopy', terminalCopyCommand),
    vscode.commands.registerCommand('kucode.terminalPaste', terminalPasteCommand),
    vscode.commands.registerCommand('kucode.runDoctor', runDoctorCommand),
    vscode.commands.registerCommand('kucode.openSessionLogs', openSessionLogsCommand),
    vscode.commands.registerCommand('kucode.toggleTerminal', toggleTerminalCommand),
    vscode.commands.registerCommand('kucode.selectDisplayScale', selectDisplayScaleCommand),
    vscode.commands.registerCommand('kucode.selectOpticalTheme', selectOpticalThemeCommand),
    vscode.commands.registerCommand('kucode.openManager', openManagerCommand),
    vscode.commands.registerCommand('kucode.requestStorage', requestStorageCommand),
    vscode.commands.registerCommand('kucode.exportToDownloads', exportToDownloadsCommand),
    vscode.commands.registerCommand('kucode.shareViaAndroid', shareViaAndroidCommand),
    vscode.commands.registerCommand('kucode.openBatterySettings', openBatterySettingsCommand),
    vscode.window.registerTreeDataProvider('kucode.menuView', createSidebarMenuProvider()),
    {
      dispose() {
        cleanupExtensionState();
      },
    }
  );

  if (vscode.workspace && typeof vscode.workspace.registerTextDocumentContentProvider === 'function') {
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider('kucode-acp-snapshot', snapshotProviderInstance)
    );
  }

  if (typeof vscode.window.registerWebviewViewProvider === 'function') {
    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider('kucode.acpChatView', acpProviderInstance, {
        webviewOptions: { retainContextWhenHidden: true },
      })
    );
  }

  if (vscode.languages && typeof vscode.languages.registerCodeActionsProvider === 'function') {
    const providedCodeActionKinds = [];
    if (vscode.CodeActionKind && vscode.CodeActionKind.QuickFix !== undefined) {
      providedCodeActionKinds.push(vscode.CodeActionKind.QuickFix);
    }
    if (vscode.CodeActionKind && vscode.CodeActionKind.Refactor !== undefined) {
      providedCodeActionKinds.push(vscode.CodeActionKind.Refactor);
    }
    const metadata = providedCodeActionKinds.length > 0 ? { providedCodeActionKinds } : undefined;
    context.subscriptions.push(
      vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, createCodeActionProvider(), metadata)
    );
  }

  if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(notifyImplicitContextChange));
  }
  if (typeof vscode.window.onDidChangeTextEditorSelection === 'function') {
    context.subscriptions.push(vscode.window.onDidChangeTextEditorSelection(notifyImplicitContextChange));
  }

  if (typeof vscode.window.onDidChangeWindowState === 'function') {
    context.subscriptions.push(
      vscode.window.onDidChangeWindowState((state) => {
        reportHostEvent(
          'INFO',
          'ext.window',
          'VS Code window state: focused=' + Boolean(state && state.focused) + ', active=' + Boolean(state && state.active)
        );
      })
    );
  }
  if (typeof vscode.window.onDidOpenTerminal === 'function') {
    context.subscriptions.push(
      vscode.window.onDidOpenTerminal((term) => {
        reportHostEvent('INFO', 'ext.terminal', 'Terminal opened: ' + ((term && term.name) || 'shell'));
      })
    );
  }
  if (typeof vscode.window.onDidCloseTerminal === 'function') {
    context.subscriptions.push(
      vscode.window.onDidCloseTerminal((term) => {
        const status = term && term.exitStatus;
        const code = status ? status.code : undefined;
        const reason = status ? status.reason : undefined;
        const lvl = typeof code === 'number' && code !== 0 ? 'WARN' : 'INFO';
        reportHostEvent(
          lvl,
          'ext.terminal',
          'Terminal closed: name=' + ((term && term.name) || 'shell') + ', code=' + code + ', reason=' + reason
        );
      })
    );
  }

  const leftAlignment = vscode.StatusBarAlignment ? vscode.StatusBarAlignment.Left : 1;
  const statusItem = vscode.window.createStatusBarItem(leftAlignment, 100);
  statusItem.text = '$(pulse) KuCode';
  statusItem.tooltip = 'KuCode AI エージェント (ACP)・コピー/貼り付け・実機チェック・セッション診断履歴・表示サイズ・光学テーマ・管理画面を開く';
  statusItem.command = 'kucode.openMenu';
  if (typeof statusItem.show === 'function') {
    statusItem.show();
  }
  if (typeof statusItem.dispose === 'function') {
    context.subscriptions.push(statusItem);
  }

  acpStatusItemInstance = vscode.window.createStatusBarItem(leftAlignment, 99);
  updateAcpStatusBar();
  if (acpStatusItemInstance && typeof acpStatusItemInstance.dispose === 'function') {
    context.subscriptions.push(acpStatusItemInstance);
  }

  if (activeSessionManager && typeof activeSessionManager.on === 'function') {
    fleetChangedListener = (summary) => {
      updateAcpStatusBar(summary);
    };
    activeSessionManager.on('fleetChanged', fleetChangedListener);
  }

  if (
    context &&
    context.globalState &&
    typeof context.globalState.get === 'function' &&
    context.globalState.get(DOCKED_STATE_KEY) !== true
  ) {
    const myGen = activationGen;
    startupDockTimer = setTimeout(() => {
      startupDockTimer = null;
      if (activationGen !== myGen) return;
      ensureDockedInSecondarySideBar(context).catch(() => {});
    }, 50);
    if (startupDockTimer && typeof startupDockTimer.unref === 'function') {
      startupDockTimer.unref();
    }
  }

  maybePromptBatteryOptimization(context).catch(() => {});
}

function deactivate() {
  return cleanupExtensionState();
}

module.exports = {
  activate,
  deactivate,
  EXTENSION_VERSION,
  OST_COLORS,
  VST_COLORS,
  AcpChatViewProvider,
  AcpSessionManager,
  AcpMissionControlPanel,
  callHost,
  reportHostEvent,
  reportHostSpan,
  writeHostClipboard,
  readHostClipboard,
  extractEditorCopyPlan,
  normalizeTerminalPasteText,
  createSidebarMenuProvider,
  createSnapshotContentProvider,
  createCodeActionProvider,
  ensureDockedInSecondarySideBar,
  openAcpChatCommand,
  toggleAcpChatCommand,
  askAcpFixDiagnosticsCommand,
  openAgentMissionControlCommand,
  jumpToWaitingAcpSessionCommand,
  prevAcpSessionCommand,
  nextAcpSessionCommand,
  runDoctorCommand,
  exportToDownloadsCommand,
  shareViaAndroidCommand,
  redactAdminToken,
  openBatterySettingsCommand,
  maybePromptBatteryOptimization,
};
