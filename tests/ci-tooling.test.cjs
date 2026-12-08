'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const util = require('node:util');
const { execFile, spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const execFileAsync = util.promisify(execFile);

const REPO_ROOT = path.resolve(__dirname, '..');
const BRIDGE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'ci-host-bridge.mjs');
const R8_SCRIPT = path.join(REPO_ROOT, 'scripts', 'verify-r8-dex-symbols.mjs');
const ARM64_SCRIPT = path.join(REPO_ROOT, 'scripts', 'ci-arm64-runtime-e2e.sh');
const TRIAGE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'otlp-triage.mjs');
const MANIFEST_PATH = path.join(REPO_ROOT, 'android/app/src/main/AndroidManifest.xml');
const BOOT_BRIDGE_PATH = path.join(REPO_ROOT, 'android/app/src/main/java/dev/koduki/kucode/BootHostBridge.kt');

async function execFileCollect(cmd, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      ...options,
    });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return {
      status: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || '',
    };
  }
}

function httpRequest(port, { method = 'GET', reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload =
      body === null || body === undefined
        ? null
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(String(body), 'utf8');
    const hdrs = { ...headers };
    if (payload && !Object.keys(hdrs).some((k) => k.toLowerCase() === 'content-length')) {
      hdrs['Content-Length'] = String(payload.length);
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: hdrs,
        timeout: 5000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`Timeout on ${method} ${reqPath}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function writeMinimalZipWithEntries(zipPath, entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');

    let crc = 0xffffffff;
    for (let i = 0; i < dataBuf.length; i += 1) {
      crc ^= dataBuf[i];
      for (let j = 0; j < 8; j += 1) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    crc = (crc ^ 0xffffffff) >>> 0;

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(localHeader, 30);

    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(centralHeader, 46);

    localParts.push(localHeader, dataBuf);
    centralParts.push(centralHeader);
    offset += localHeader.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralBuf.length, 12);
  endRecord.writeUInt32LE(offset, 16);

  fs.writeFileSync(zipPath, Buffer.concat([...localParts, centralBuf, endRecord]));
}

test('ci-host-bridge.mjs enforces loopback security, redaction, span lifecycle, triage compatibility, and CLI signals', async (t) => {
  const syntax = await execFileCollect(process.execPath, ['--check', BRIDGE_SCRIPT], { cwd: REPO_ROOT });
  assert.equal(syntax.status, 0, syntax.stderr);

  const help = await execFileCollect(process.execPath, [BRIDGE_SCRIPT, '--help'], { cwd: REPO_ROOT });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--port/);
  assert.match(help.stdout, /--token-file/);
  assert.match(help.stdout, /--ready-file/);
  assert.match(help.stdout, /--workspace-dir/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-ci-bridge-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const bridgeMod = await import(pathToFileURL(BRIDGE_SCRIPT).href);
  const triageMod = await import(pathToFileURL(TRIAGE_SCRIPT).href);

  const bridge = await bridgeMod.startCiHostBridge({
    port: 0,
    workspaceDir: tmp,
    packageName: 'dev.koduki.kucode.debug',
    appName: 'KuCode Dev',
    buildSha: 'deadbeef',
    runtimeVersion: '0.12.1-ci',
  });
  t.after(async () => {
    await bridge.close();
  });

  // Security headers & token checks
  assert.equal((await httpRequest(bridge.port, { reqPath: '/host-status' })).status, 403);
  assert.equal(
    (await httpRequest(bridge.port, { reqPath: '/host-status', headers: { 'X-KuCode-Token': 'bad' } })).status,
    403
  );
  assert.equal(
    (await httpRequest(bridge.port, {
      reqPath: '/host-status',
      headers: { 'X-KuCode-Token': bridge.token, Origin: 'http://evil.local' },
    })).status,
    403
  );
  assert.equal(
    (await httpRequest(bridge.port, {
      reqPath: '/host-status',
      headers: { 'X-KuCode-Token': bridge.token, 'Sec-Fetch-Site': 'cross-site' },
    })).status,
    403
  );
  assert.equal(
    (await httpRequest(bridge.port, {
      reqPath: '/host-status',
      headers: { 'X-KuCode-Token': bridge.token, Host: `evil.example:${bridge.port}` },
    })).status,
    403
  );
  for (const host of [`127.0.0.1:${bridge.port}`, `localhost:${bridge.port}`, `[::1]:${bridge.port}`]) {
    assert.equal(
      (await httpRequest(bridge.port, {
        reqPath: '/host-status',
        headers: { 'X-KuCode-Token': bridge.token, Host: host },
      })).status,
      200
    );
  }

  // Body limit 1 MiB -> 413
  assert.equal(
    (await httpRequest(bridge.port, {
      method: 'POST',
      reqPath: '/event',
      headers: { 'X-KuCode-Token': bridge.token, 'Content-Type': 'text/plain' },
      body: Buffer.alloc(1024 * 1024 + 1, 'x'),
    })).status,
    413
  );

  // Retired routes -> 404
  assert.equal(
    (await httpRequest(bridge.port, { reqPath: '/diagnostics', headers: { 'X-KuCode-Token': bridge.token } })).status,
    404
  );
  assert.equal(
    (await httpRequest(bridge.port, { reqPath: '/logs', headers: { 'X-KuCode-Token': bridge.token } })).status,
    404
  );

  // Invalid format/granularity/selector validation
  assert.equal(
    (await httpRequest(bridge.port, {
      reqPath: '/sessions/latest?format=xml',
      headers: { 'X-KuCode-Token': bridge.token },
    })).status,
    400
  );
  assert.equal(
    (await httpRequest(bridge.port, {
      reqPath: '/sessions/latest?format=otlp&granularity=invalid',
      headers: { 'X-KuCode-Token': bridge.token },
    })).status,
    400
  );
  assert.equal(
    (await httpRequest(bridge.port, {
      reqPath: '/sessions/nonexistent-session-id',
      headers: { 'X-KuCode-Token': bridge.token },
    })).status,
    404
  );

  // Span validation errors
  assert.equal(
    (await httpRequest(bridge.port, {
      method: 'POST',
      reqPath: '/span',
      headers: { 'X-KuCode-Token': bridge.token },
      body: 'not-json',
    })).status,
    400
  );
  assert.equal(
    (await httpRequest(bridge.port, {
      method: 'POST',
      reqPath: '/span',
      headers: { 'X-KuCode-Token': bridge.token },
      body: JSON.stringify({ phase: 'end', name: 'x' }),
    })).status,
    400
  );
  assert.equal(
    (await httpRequest(bridge.port, {
      method: 'POST',
      reqPath: '/span',
      headers: { 'X-KuCode-Token': bridge.token },
      body: JSON.stringify({ phase: 'end', name: 'x', spanId: '1122334455667788' }),
    })).status,
    404
  );

  // Redaction + span recording + clean triage check
  const fakeGh = ['ghp', '_', 'abcdefghijklmnopqrstuvwxyz'].join('');
  const fakePat = ['github_', 'pat_', 'abcdefghijklmnopqrstuvwxyz'].join('');
  const fakeSk = ['sk-', 'proj-', 'abcdefghijklmnopqrstuvwxyz'].join('');
  const fakeAiza = ['AIza', 'SyTestKey0123456789abcdefghijklmnop'].join('');
  const traceId = '11223344556677889900aabbccddeeff';
  const parentSpanId = '0011223344556677';
  const tp = `00-${traceId}-${parentSpanId}-01`;

  await httpRequest(bridge.port, {
    method: 'POST',
    reqPath: '/event',
    headers: { 'X-KuCode-Token': bridge.token, 'Content-Type': 'application/json', traceparent: tp },
    body: JSON.stringify({
      level: 'INFO',
      source: 'kucode.doctor',
      msg: `Authorization: Bearer secret_bearer_val ?tkn=q1&token=q2&access_token=q3&code=q4 ${fakeGh} ${fakePat} ${fakeSk} ${fakeAiza} ${bridge.token}`,
    }),
  });
  await httpRequest(bridge.port, {
    method: 'POST',
    reqPath: '/span',
    headers: { 'X-KuCode-Token': bridge.token, 'Content-Type': 'application/json', traceparent: tp },
    body: JSON.stringify({
      name: 'kucode.doctor',
      kind: 'INTERNAL',
      startMs: Date.now() - 15,
      endMs: Date.now(),
      status: 'OK',
      attributes: { secret: fakeSk },
    }),
  });

  const aiRes = await httpRequest(bridge.port, {
    reqPath: '/sessions/latest?format=ai',
    headers: { 'X-KuCode-Token': bridge.token },
  });
  assert.equal(aiRes.status, 200);
  const parsedAi = triageMod.parseKuCodeAiMarkdownBundle(aiRes.body, 'bridge-ai');
  assert.equal(parsedAi.abnormal, false);
  assert.ok(parsedAi.spanSummaryRows.some((r) => r.includes('kucode.doctor')));

  const otlpRes = await httpRequest(bridge.port, {
    reqPath: '/sessions/latest?format=otlp&granularity=full',
    headers: { 'X-KuCode-Token': bridge.token },
  });
  assert.equal(otlpRes.status, 200);
  const parsedOtlp = triageMod.parseOtlpJsonBundle(otlpRes.body, 'bridge-otlp');
  assert.equal(parsedOtlp.abnormal, false);
  assert.ok(parsedOtlp.spansSummary.slowestSpans.some((s) => s.name === 'kucode.doctor'));

  for (const leaked of [bridge.token, 'secret_bearer_val', 'q1', 'q2', 'q3', 'q4', fakeGh, fakePat, fakeSk, fakeAiza]) {
    assert.equal(aiRes.body.includes(leaked), false, `AI bundle leaked ${leaked}`);
    assert.equal(otlpRes.body.includes(leaked), false, `OTLP bundle leaked ${leaked}`);
  }

  // Error event + error span sets abnormal === true in otlp-triage
  await httpRequest(bridge.port, {
    method: 'POST',
    reqPath: '/event',
    headers: { 'X-KuCode-Token': bridge.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ level: 'ERROR', source: 'test', msg: 'simulated failure' }),
  });
  await httpRequest(bridge.port, {
    method: 'POST',
    reqPath: '/span',
    headers: { 'X-KuCode-Token': bridge.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'failing.op', status: 'ERROR', statusMessage: 'boom', startMs: 10, endMs: 20 }),
  });
  const aiErr = await httpRequest(bridge.port, {
    reqPath: '/sessions/latest?format=ai',
    headers: { 'X-KuCode-Token': bridge.token },
  });
  assert.equal(triageMod.parseKuCodeAiMarkdownBundle(aiErr.body, 'err').abnormal, true);

  // CLI mode with SIGINT clean shutdown
  const tokenFile = path.join(tmp, 'bridge.token');
  const readyFile = path.join(tmp, 'bridge.ready');
  const proc = spawn(
    process.execPath,
    [BRIDGE_SCRIPT, '--port', '0', '--token-file', tokenFile, '--ready-file', readyFile, '--workspace-dir', tmp],
    { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  t.after(() => {
    try { proc.kill('SIGKILL'); } catch {}
  });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && (!fs.existsSync(readyFile) || !fs.existsSync(tokenFile))) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(fs.existsSync(readyFile), true);
  const cliPort = Number(fs.readFileSync(readyFile, 'utf8').trim());
  const cliTok = fs.readFileSync(tokenFile, 'utf8').trim();
  assert.equal(
    (await httpRequest(cliPort, { reqPath: '/host-status', headers: { 'X-KuCode-Token': cliTok } })).status,
    200
  );
  const exited = new Promise((resolve) => proc.once('exit', (code, signal) => resolve({ code, signal })));
  proc.kill('SIGINT');
  const res = await exited;
  assert.ok(res.code === 0 || res.signal === 'SIGINT');
});

test('verify-r8-dex-symbols.mjs handles manifest resolution, string/comment stripping, multi-dex & inline dexdump formats, and flexible requirements', async (t) => {
  const syntax = await execFileCollect(process.execPath, ['--check', R8_SCRIPT], { cwd: REPO_ROOT });
  assert.equal(syntax.status, 0, syntax.stderr);

  const help = await execFileCollect(process.execPath, [R8_SCRIPT, '--help'], { cwd: REPO_ROOT });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--apk/);

  const mod = await import(pathToFileURL(R8_SCRIPT).href);
  assert.equal(await mod.runCli(['--help']), 0);
  assert.equal(await mod.runCli([]), 1);

  // Real repo files
  const realManifestClasses = mod.parseRequiredManifestClasses(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.deepEqual(
    realManifestClasses.sort(),
    [
      'dev.koduki.kucode.KuCodeApplication',
      'dev.koduki.kucode.KuCodeDocumentsProvider',
      'dev.koduki.kucode.MainActivity',
      'dev.koduki.kucode.ServerKeepAliveService',
    ]
  );

  const realBridgeMethods = mod.parseBootHostBridgeJavascriptMethods(fs.readFileSync(BOOT_BRIDGE_PATH, 'utf8'));
  assert.ok(realBridgeMethods.length >= 15);
  assert.equal(realBridgeMethods.includes('close'), false);

  // Synthetic Kotlin string/comment noise must not create fake methods
  const syntheticKt = `
    package dev.koduki.kucode
    class BootHostBridge {
      // @JavascriptInterface fun commentedOut() {}
      /* @JavascriptInterface fun blockCommented() {} */
      private val text = "@JavascriptInterface fun insideString() {}"
      @android.webkit.JavascriptInterface
      @Suppress("unused")
      public fun realMethod(): String = text
      @JavascriptInterface
      private fun hiddenMethod() {}
    }
  `;
  assert.deepEqual(mod.parseBootHostBridgeJavascriptMethods(syntheticKt), ['realMethod']);

  // Manifest with explicit package attribute & comments
  const syntheticManifest = `
    <manifest xmlns:android="http://schemas.android.com/apk/res/android" package="dev.koduki.kucode">
      <!-- <activity android:name=".CommentedActivity" /> -->
      <application android:name=".AppCls">
        <activity android:name="UnqualifiedAct" />
        <service android:name="dev.koduki.kucode.FullSvc" />
        <provider android:name="androidx.startup.InitializationProvider" />
      </application>
    </manifest>
  `;
  assert.deepEqual(mod.parseRequiredManifestClasses(syntheticManifest), [
    'dev.koduki.kucode.AppCls',
    'dev.koduki.kucode.UnqualifiedAct',
    'dev.koduki.kucode.FullSvc',
  ]);

  // Multi-dex two-block dexdump + inline annotation fallback + flexible requirement keys
  const multiDexDump = [
    "Processing 'classes.dex'...",
    'Class #0 annotations:',
    "Annotations on method #1 'fakeMethod'",
    '  VISIBILITY_RUNTIME Landroid/webkit/JavascriptInterface;',
    '',
    'Class #0            -',
    "  Class descriptor  : 'Ldev/koduki/kucode/Decoy;'",
    '  Virtual methods   -',
    "    #0              : (in Ldev/koduki/kucode/Decoy;)",
    "      name          : 'fakeMethod'",
    '',
    "Processing 'classes2.dex'...",
    'Class #0 annotations:',
    "Annotations on method #1 'getStatus'",
    '  VISIBILITY_RUNTIME Landroid/webkit/JavascriptInterface;',
    '',
    'Class #0            -',
    "  Class descriptor  : 'Ldev/koduki/kucode/BootHostBridge;'",
    '  Virtual methods   -',
    "    #0              : (in Ldev/koduki/kucode/BootHostBridge;)",
    "      name          : 'getStatus'",
    "    #1              : (in Ldev/koduki/kucode/BootHostBridge;)",
    "      name          : 'inlineAnnotMethod'",
    '      VISIBILITY_RUNTIME Landroid/webkit/JavascriptInterface;',
    '',
    'Class #1            -',
    "  Class descriptor  : 'Ldev/koduki/kucode/MainActivity;'",
  ].join('\n');

  const okRes = mod.verifyDexdumpText(multiDexDump, {
    requiredClasses: ['dev.koduki.kucode.MainActivity'],
    bootBridgeClass: 'dev.koduki.kucode.BootHostBridge',
    javascriptInterfaceMethods: ['getStatus', 'inlineAnnotMethod'],
  });
  assert.equal(okRes.ok, true);

  assert.throws(
    () =>
      mod.verifyDexdumpText(multiDexDump, {
        classes: ['dev.koduki.kucode.MissingCls'],
        methods: ['getStatus'],
      }),
    /MissingCls/
  );
  assert.throws(
    () =>
      mod.verifyDexdumpText(multiDexDump, {
        manifestClasses: ['dev.koduki.kucode.MainActivity'],
        javascriptMethods: ['fakeMethod'],
      }),
    /fakeMethod/
  );

  // Temp directory cleanup check on verifyApkR8Symbols
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-r8-unit-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeApk = path.join(tmp, 'test.apk');
  writeMinimalZipWithEntries(fakeApk, [
    { name: 'classes.dex', data: 'dex\n039\0part1' },
    { name: 'classes2.dex', data: 'dex\n039\0part2' },
  ]);

  const fakeDexdump = path.join(tmp, 'dexdump');
  const dumpFile = path.join(tmp, 'dump.txt');
  fs.writeFileSync(
    fakeDexdump,
    `#!/usr/bin/env bash
echo "Processing '$2'..."
cat "${dumpFile}"
`,
    { mode: 0o755 }
  );
  fs.writeFileSync(
    dumpFile,
    [
      'Class #0 annotations:',
      ...realBridgeMethods.map(
        (m, idx) => `Annotations on method #${idx} '${m}'\n  VISIBILITY_RUNTIME Landroid/webkit/JavascriptInterface;`
      ),
      'Class #0            -',
      "  Class descriptor  : 'Ldev/koduki/kucode/BootHostBridge;'",
      '  Virtual methods   -',
      ...realBridgeMethods.map((m) => `      name          : '${m}'`),
      ...realManifestClasses.map((cls, idx) => `Class #${idx + 1}            -\n  Class descriptor  : 'L${cls.replace(/\./g, '/')};'`),
    ].join('\n'),
    'utf8'
  );

  const beforeDirs = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('kucode-r8-dex-'));
  const apkRes = await mod.verifyApkR8Symbols({
    apkPath: fakeApk,
    manifestPath: MANIFEST_PATH,
    bootBridgePath: BOOT_BRIDGE_PATH,
    dexdumpBin: fakeDexdump,
  });
  assert.equal(apkRes.ok, true);
  assert.deepEqual(apkRes.dexFiles, ['classes.dex', 'classes2.dex']);
  const afterDirs = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('kucode-r8-dex-'));
  assert.deepEqual(afterDirs, beforeDirs, 'verifyApkR8Symbols must clean up temp dir in finally');

  // Real javac + d8 + dexdump mini-APK test when $ANDROID_HOME is present (using ANDROID_HOME auto-discovery)
  const androidHome = process.env.ANDROID_HOME;
  const androidJar =
    androidHome &&
    [36, 35, 34].map((v) => path.join(androidHome, `platforms/android-${v}/android.jar`)).find((p) => fs.existsSync(p));
  const buildToolDir =
    androidHome && fs.existsSync(path.join(androidHome, 'build-tools'))
      ? fs
          .readdirSync(path.join(androidHome, 'build-tools'))
          .sort()
          .reverse()
          .map((d) => path.join(androidHome, 'build-tools', d))
          .find((d) => fs.existsSync(path.join(d, 'dexdump')) && fs.existsSync(path.join(d, 'd8')))
      : null;

  if (androidJar && buildToolDir) {
    const mini = path.join(tmp, 'mini');
    const pkgSrc = path.join(mini, 'src/dev/koduki/kucode');
    const clsOut = path.join(mini, 'classes');
    const dexOut = path.join(mini, 'dex');
    fs.mkdirSync(pkgSrc, { recursive: true });
    fs.mkdirSync(clsOut, { recursive: true });
    fs.mkdirSync(dexOut, { recursive: true });

    const manifestPath = path.join(mini, 'AndroidManifest.xml');
    fs.writeFileSync(
      manifestPath,
      '<manifest><application android:name=".MiniApp"><service android:name=".MiniSvc" /></application></manifest>\n',
      'utf8'
    );
    const bridgeKtPath = path.join(mini, 'BootHostBridge.kt');
    fs.writeFileSync(
      bridgeKtPath,
      'package dev.koduki.kucode\nimport android.webkit.JavascriptInterface\nclass BootHostBridge {\n  @JavascriptInterface fun ping(): String = "pong"\n}\n',
      'utf8'
    );
    fs.writeFileSync(path.join(pkgSrc, 'MiniApp.java'), 'package dev.koduki.kucode; public class MiniApp {}\n', 'utf8');
    fs.writeFileSync(path.join(pkgSrc, 'MiniSvc.java'), 'package dev.koduki.kucode; public class MiniSvc {}\n', 'utf8');
    fs.writeFileSync(
      path.join(pkgSrc, 'BootHostBridge.java'),
      'package dev.koduki.kucode;\nimport android.webkit.JavascriptInterface;\npublic class BootHostBridge {\n  @JavascriptInterface public String ping() { return "pong"; }\n}\n',
      'utf8'
    );

    const jc = await execFileCollect('javac', [
      '-cp',
      androidJar,
      '-d',
      clsOut,
      path.join(pkgSrc, 'MiniApp.java'),
      path.join(pkgSrc, 'MiniSvc.java'),
      path.join(pkgSrc, 'BootHostBridge.java'),
    ]);
    assert.equal(jc.status, 0, jc.stderr);
    const d8 = await execFileCollect(path.join(buildToolDir, 'd8'), [
      '--min-api',
      '34',
      '--output',
      dexOut,
      path.join(clsOut, 'dev/koduki/kucode/MiniApp.class'),
      path.join(clsOut, 'dev/koduki/kucode/MiniSvc.class'),
      path.join(clsOut, 'dev/koduki/kucode/BootHostBridge.class'),
    ]);
    assert.equal(d8.status, 0, d8.stderr);

    const miniApk = path.join(mini, 'mini.apk');
    writeMinimalZipWithEntries(miniApk, [{ name: 'classes.dex', data: fs.readFileSync(path.join(dexOut, 'classes.dex')) }]);

    // Verify auto-discovery from ANDROID_HOME (no --dexdump passed)
    const cliPass = await execFileCollect(
      process.execPath,
      [R8_SCRIPT, '--apk', miniApk, '--manifest', manifestPath, '--boot-bridge', bridgeKtPath],
      { cwd: REPO_ROOT }
    );
    assert.equal(cliPass.status, 0, cliPass.stderr);

    // Negative check: drop @JavascriptInterface from ping()
    fs.writeFileSync(
      path.join(pkgSrc, 'BootHostBridge.java'),
      'package dev.koduki.kucode;\npublic class BootHostBridge { public String ping() { return "pong"; } }\n',
      'utf8'
    );
    const badCls = path.join(mini, 'bad-cls');
    const badDex = path.join(mini, 'bad-dex');
    fs.mkdirSync(badCls, { recursive: true });
    fs.mkdirSync(badDex, { recursive: true });
    await execFileCollect('javac', [
      '-cp',
      androidJar,
      '-d',
      badCls,
      path.join(pkgSrc, 'MiniApp.java'),
      path.join(pkgSrc, 'MiniSvc.java'),
      path.join(pkgSrc, 'BootHostBridge.java'),
    ]);
    await execFileCollect(path.join(buildToolDir, 'd8'), [
      '--min-api',
      '34',
      '--output',
      badDex,
      path.join(badCls, 'dev/koduki/kucode/MiniApp.class'),
      path.join(badCls, 'dev/koduki/kucode/MiniSvc.class'),
      path.join(badCls, 'dev/koduki/kucode/BootHostBridge.class'),
    ]);
    const badApk = path.join(mini, 'mini-bad.apk');
    writeMinimalZipWithEntries(badApk, [{ name: 'classes.dex', data: fs.readFileSync(path.join(badDex, 'classes.dex')) }]);
    const cliFail = await execFileCollect(
      process.execPath,
      [R8_SCRIPT, '--apk', badApk, '--manifest', manifestPath, '--boot-bridge', bridgeKtPath],
      { cwd: REPO_ROOT }
    );
    assert.notEqual(cliFail.status, 0);
    assert.match(cliFail.stdout + cliFail.stderr, /ping/);
  }
});

test('ci-arm64-runtime-e2e.sh passes bash -n, --help, rejects unknown flags, and exits 2 on non-ARM64 host', async (t) => {
  const syntax = await execFileCollect('bash', ['-n', ARM64_SCRIPT], { cwd: REPO_ROOT });
  assert.equal(syntax.status, 0, syntax.stderr);

  const help = await execFileCollect('bash', [ARM64_SCRIPT, '--help'], { cwd: REPO_ROOT });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage:/);

  const badArg = await execFileCollect('bash', [ARM64_SCRIPT, '--unknown-flag'], { cwd: REPO_ROOT });
  assert.equal(badArg.status, 1);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-arm64-script-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, 'uname'),
    '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo "x86_64"; else echo "Linux 6.8 x86_64"; fi\n',
    { mode: 0o755 }
  );
  const nonArm = await execFileCollect('bash', [ARM64_SCRIPT], {
    cwd: REPO_ROOT,
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
  });
  assert.equal(nonArm.status, 2);
  assert.match(nonArm.stdout + nonArm.stderr, /NOT RUN/);
});

function encodeUleb128(value) {
  const bytes = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    bytes.push(b);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function buildMinimalDexBuffer({ includeJsAnnotation = true } = {}) {
  // Strings in lexicographical order
  const strings = [
    'Landroid/webkit/JavascriptInterface;',
    'Ldev/koduki/kucode/BootHostBridge;',
    'Ldev/koduki/kucode/MiniApp;',
    'ping',
  ];
  const types = [
    strings.indexOf('Landroid/webkit/JavascriptInterface;'),
    strings.indexOf('Ldev/koduki/kucode/BootHostBridge;'),
    strings.indexOf('Ldev/koduki/kucode/MiniApp;'),
  ];
  const methods = [{ classIdx: 1, protoIdx: 0, nameIdx: strings.indexOf('ping') }];

  const headerSize = 112;
  const stringIdsOff = headerSize;
  const typeIdsOff = stringIdsOff + strings.length * 4;
  const methodIdsOff = typeIdsOff + types.length * 4;
  const classDefsOff = methodIdsOff + methods.length * 8;
  const dataStart = classDefsOff + 2 * 32;

  const dataChunks = [];
  let cursor = dataStart;
  const appendChunk = (buf) => {
    const off = cursor;
    dataChunks.push(buf);
    cursor += buf.length;
    return off;
  };
  const align4 = () => {
    const pad = (4 - (cursor % 4)) % 4;
    if (pad > 0) appendChunk(Buffer.alloc(pad));
  };

  const stringDataOffs = strings.map((s) => {
    const utf8 = Buffer.from(s, 'utf8');
    return appendChunk(Buffer.concat([encodeUleb128(s.length), utf8, Buffer.from([0])]));
  });

  // class_data_item for BootHostBridge: 0 static, 0 instance, 0 direct, 1 virtual (method_idx_diff=0)
  const bridgeClassDataOff = appendChunk(
    Buffer.concat([
      encodeUleb128(0),
      encodeUleb128(0),
      encodeUleb128(0),
      encodeUleb128(1),
      encodeUleb128(0),
      encodeUleb128(1),
      encodeUleb128(0),
    ])
  );

  let bridgeAnnotsDirOff = 0;
  if (includeJsAnnotation) {
    // annotation_item: visibility=1 (VISIBILITY_RUNTIME), type_idx=0 (JavascriptInterface), size=0
    const annItemOff = appendChunk(Buffer.concat([Buffer.from([0x01]), encodeUleb128(0), encodeUleb128(0)]));
    align4();
    const annSetBuf = Buffer.alloc(8);
    annSetBuf.writeUInt32LE(1, 0);
    annSetBuf.writeUInt32LE(annItemOff, 4);
    const annSetOff = appendChunk(annSetBuf);

    const dirBuf = Buffer.alloc(24);
    dirBuf.writeUInt32LE(0, 0); // class_annotations_off
    dirBuf.writeUInt32LE(0, 4); // fields_size
    dirBuf.writeUInt32LE(1, 8); // annotated_methods_size
    dirBuf.writeUInt32LE(0, 12); // annotated_parameters_size
    dirBuf.writeUInt32LE(0, 16); // method_idx = 0 (ping)
    dirBuf.writeUInt32LE(annSetOff, 20);
    bridgeAnnotsDirOff = appendChunk(dirBuf);
  }

  const out = Buffer.alloc(cursor);
  Buffer.from('dex\n035\0', 'ascii').copy(out, 0);
  out.writeUInt32LE(cursor, 32); // file_size
  out.writeUInt32LE(headerSize, 36);
  out.writeUInt32LE(0x12345678, 40); // endian_tag
  out.writeUInt32LE(strings.length, 56);
  out.writeUInt32LE(stringIdsOff, 60);
  out.writeUInt32LE(types.length, 64);
  out.writeUInt32LE(typeIdsOff, 68);
  out.writeUInt32LE(methods.length, 88);
  out.writeUInt32LE(methodIdsOff, 92);
  out.writeUInt32LE(2, 96); // class_defs_size
  out.writeUInt32LE(classDefsOff, 100);

  stringDataOffs.forEach((off, idx) => out.writeUInt32LE(off, stringIdsOff + idx * 4));
  types.forEach((sIdx, idx) => out.writeUInt32LE(sIdx, typeIdsOff + idx * 4));
  methods.forEach((m, idx) => {
    const off = methodIdsOff + idx * 8;
    out.writeUInt16LE(m.classIdx, off);
    out.writeUInt16LE(m.protoIdx, off + 2);
    out.writeUInt32LE(m.nameIdx, off + 4);
  });

  // class_def[0]: MiniApp (classIdx=2)
  out.writeUInt32LE(2, classDefsOff);
  // class_def[1]: BootHostBridge (classIdx=1)
  const bOff = classDefsOff + 32;
  out.writeUInt32LE(1, bOff);
  out.writeUInt32LE(bridgeAnnotsDirOff, bOff + 20);
  out.writeUInt32LE(bridgeClassDataOff, bOff + 24);

  Buffer.concat(dataChunks).copy(out, dataStart);
  return out;
}

test('verify-r8-dex-symbols.mjs falls back to pure-JS DEX parsing when dexdump is a foreign-ABI ELF', async (t) => {
  const mod = await import(pathToFileURL(R8_SCRIPT).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-r8-foreign-elf-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const manifestPath = path.join(tmp, 'AndroidManifest.xml');
  fs.writeFileSync(manifestPath, '<manifest><application android:name=".MiniApp" /></manifest>\n', 'utf8');
  const bridgeKt = path.join(tmp, 'BootHostBridge.kt');
  fs.writeFileSync(
    bridgeKt,
    'package dev.koduki.kucode\nimport android.webkit.JavascriptInterface\nclass BootHostBridge {\n  @JavascriptInterface fun ping(): String = "pong"\n}\n',
    'utf8'
  );

  // Dummy 64-byte ELF header for an opposite-ABI architecture (ARM64=183 on x64, x86-64=62 on arm64)
  const foreignElf = path.join(tmp, 'dexdump');
  const elfHdr = Buffer.alloc(64);
  elfHdr[0] = 0x7f; elfHdr[1] = 0x45; elfHdr[2] = 0x4c; elfHdr[3] = 0x46;
  elfHdr[4] = 2; // 64-bit
  elfHdr[5] = 1; // little-endian
  elfHdr.writeUInt16LE(process.arch === 'arm64' ? 62 : 183, 18);
  fs.writeFileSync(foreignElf, elfHdr, { mode: 0o755 });

  assert.equal(mod.isForeignAbiElf(foreignElf).isElf, true);
  assert.equal(mod.isForeignAbiElf(foreignElf).foreign, true);

  const goodApk = path.join(tmp, 'good.apk');
  writeMinimalZipWithEntries(goodApk, [{ name: 'classes.dex', data: buildMinimalDexBuffer({ includeJsAnnotation: true }) }]);
  const okRes = await mod.verifyApkR8Symbols({
    apkPath: goodApk,
    manifestPath,
    bootBridgePath: bridgeKt,
    dexdumpBin: foreignElf,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.parserMode, 'native-dex-fallback');
  assert.deepEqual(okRes.checkedBootBridgeMethods, ['ping']);

  const badApk = path.join(tmp, 'bad.apk');
  writeMinimalZipWithEntries(badApk, [{ name: 'classes.dex', data: buildMinimalDexBuffer({ includeJsAnnotation: false }) }]);
  await assert.rejects(
    () =>
      mod.verifyApkR8Symbols({
        apkPath: badApk,
        manifestPath,
        bootBridgePath: bridgeKt,
        dexdumpBin: foreignElf,
      }),
    /JavascriptInterface/
  );

  await assert.rejects(
    () =>
      mod.verifyApkR8Symbols({
        apkPath: goodApk,
        manifestPath,
        bootBridgePath: bridgeKt,
        dexdumpBin: path.join(tmp, 'nonexistent-dexdump'),
      }),
    /does not exist/
  );
});

test('otlp-triage.mjs ignores initial IDLE/BOOT session_start srv=false and benign sublog noises while flagging real failures', async () => {
  const { parseKuCodeAiMarkdownBundle } = await import(pathToFileURL(TRIAGE_SCRIPT).href);
  const cleanMd = [
    '# KuCode AI セッション診断バンドル (Flight Recorder)',
    '- Session ID: `20261208-215403124-0001-8c3a`',
    '- Session Status: `RUNNING` (`RUNNING`)',
    '- Exit / State Summary: `active`',
    '- Counters: `totalEvents=150, errors=0, warnings=1, knownBenignFiltered=54`',
    '',
    '## 2. リソース & ヘルスメトリクス推移 (Metrics Timeline)',
    '| Offset | Trigger | Avail/Total RAM | PSS | Guest | Host CPU ms | JVM Heap | Native | FDs | Thr | DiskFree | Thermal | Bat | Net | State / View / Focus |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    '| +00:00.015 | `session_start` | 8325/15519MB | 12MB | - | 97 | 4/256MB | 6MB | 110 | 19 | 411941MB | NONE | 100%+ | WIFI(ok,dns=1) | `IDLE/BOOT/focus=true/srv=false` |',
    '| +00:03.910 | `server_ready` | 8051/15519MB | 12MB | 88MB(3) | 3431 | 22/256MB | 149MB | 278 | 47 | 411941MB | NONE | 100%+ | WIFI(ok,dns=1) | `READY/EDITOR/focus=true/srv=true` |',
    '',
    '## 5. OpenVSCode 内部ログ抜粋 (remoteagent / ptyhost / remoteexthost)',
    '```text',
    '2026-12-08 21:54:06.119 [error] Error: Unable to retrieve mac address (unexpected format)',
    "2026-12-08 21:54:10.817 [error] Error: EEXIST: file already exists, open '/var/lib/kucode-vscode/user/User/workspaceStorage/45460a1e/vscode.lock'",
    '```',
  ].join('\n');

  const cleanParsed = parseKuCodeAiMarkdownBundle(cleanMd, 'clean.md');
  assert.equal(cleanParsed.abnormal, false);
  assert.equal(cleanParsed.anomalousMetricRows.length, 0);
  assert.equal(cleanParsed.vscodeSublogErrors.length, 0);

  const realFailureMd = [
    '# KuCode AI セッション診断バンドル (Flight Recorder)',
    '- Session ID: `20261208-220000000-0001-beef`',
    '- Session Status: `RUNNING` (`RUNNING`)',
    '- Counters: `totalEvents=10, errors=1, warnings=0, knownBenignFiltered=0`',
    '',
    '## 2. リソース & ヘルスメトリクス推移 (Metrics Timeline)',
    '| Offset | Trigger | Avail/Total RAM | PSS | Host CPU ms | JVM Heap | Native | FDs | Thr | DiskFree | Thermal | Bat | Net | State / View / Focus |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    '| +00:00.015 | `session_start` | 8325/15519MB | 12MB | 97 | 4/256MB | 6MB | 110 | 19 | 411941MB | NONE | 100%+ | WIFI(ok,dns=1) | `IDLE/BOOT/focus=true/srv=false` |',
    '| +01:00.000 | `periodic_1m` | 7000/15519MB | 50MB | 1200 | 20/256MB | 25MB | 200 | 30 | 400000MB | NONE | 99% | WIFI(ok,dns=1) | `READY/EDITOR/focus=true/srv=false` |',
    '',
    '## 5. OpenVSCode 内部ログ抜粋 (remoteagent / ptyhost / remoteexthost)',
    '```text',
    '2026-12-08 21:54:06.119 [error] Error: Unable to retrieve mac address (unexpected format)',
    '2026-12-08 21:55:00.000 [error] ERROR ptyhost exited unexpectedly',
    '```',
  ].join('\n');

  const failParsed = parseKuCodeAiMarkdownBundle(realFailureMd, 'fail.md');
  assert.equal(failParsed.abnormal, true);
  assert.equal(failParsed.anomalousMetricRows.length, 1);
  assert.ok(failParsed.anomalousMetricRows[0].includes('periodic_1m'));
  assert.equal(failParsed.vscodeSublogErrors.length, 1);
  assert.ok(failParsed.vscodeSublogErrors[0].includes('ptyhost exited unexpectedly'));
});
