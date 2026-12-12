'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const util = require('node:util');
const { execFile, spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const execFileAsync = util.promisify(execFile);

const REPO_ROOT = path.resolve(__dirname, '../..');
const ASSETS_DIR = path.join(REPO_ROOT, 'android/app/src/main/assets');
const CLI_PATH = path.join(ASSETS_DIR, 'kucode-cli.cjs');
const TOOLS_DIR = path.join(ASSETS_DIR, 'kucode-tools');
const CI_HOST_BRIDGE_PATH = path.join(REPO_ROOT, 'scripts/ci-host-bridge.mjs');
const CI_ARM64_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/ci-arm64-runtime-e2e.sh');
const VERIFY_R8_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/verify-r8-dex-symbols.mjs');
const VERIFY_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/aura-real-device-verify.sh');
const TRIAGE_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/otlp-triage.mjs');
const CI_WORKFLOW_PATH = path.join(REPO_ROOT, '.github/workflows/ci.yml');
const MANIFEST_PATH = path.join(REPO_ROOT, 'android/app/src/main/AndroidManifest.xml');
const BOOT_BRIDGE_PATH = path.join(REPO_ROOT, 'android/app/src/main/java/dev/koduki/kucode/BootHostBridge.kt');

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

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
      error: err,
    };
  }
}

async function withEnv(overrides, fn) {
  const entries = Object.entries(overrides);
  const hasNul = entries.some(([, v]) => v !== undefined && v !== null && String(v).includes('\0'));
  if (hasNul) {
    const desc = Object.getOwnPropertyDescriptor(process, 'env');
    const nextEnv = { ...(desc && 'value' in desc ? desc.value : process.env) };
    for (const [k, v] of entries) {
      if (v === undefined || v === null) delete nextEnv[k];
      else nextEnv[k] = String(v);
    }
    Object.defineProperty(process, 'env', {
      value: nextEnv,
      configurable: true,
      writable: true,
      enumerable: desc ? desc.enumerable : true,
    });
    try {
      return await fn();
    } finally {
      if (desc) Object.defineProperty(process, 'env', desc);
      else delete process.env;
    }
  }

  const prev = {};
  for (const [k, v] of entries) {
    prev[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function buildCleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const k of [
    'KUCODE_ADMIN_PORT',
    'KUCODE_ADMIN_TOKEN',
    'TRACEPARENT',
    'KUCODE_OPENVSCODE_DIR',
    'KUCODE_WORKSPACE_DIR',
    'KUCODE_MOUNT_DIRS',
    'KUCODE_LOGS_FALLBACK_PATH',
  ]) {
    delete env[k];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined || v === null) delete env[k];
    else env[k] = String(v);
  }
  return env;
}

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function createIsolatedPosixBin(binDir, extraTools = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const utils = [
    'bash',
    'sh',
    'cat',
    'cp',
    'date',
    'dirname',
    'basename',
    'mkdir',
    'mktemp',
    'printf',
    'realpath',
    'rm',
    'tee',
    'timeout',
    'tr',
    'awk',
    'grep',
    'find',
    'sort',
    'head',
    'tail',
    'sha256sum',
    'wc',
    'seq',
    'sleep',
    'mv',
    'env',
    'chmod',
    'sed',
  ];
  for (const u of utils) {
    for (const dir of ['/usr/bin', '/bin']) {
      const target = path.join(dir, u);
      if (fs.existsSync(target)) {
        const dest = path.join(binDir, u);
        if (!fs.existsSync(dest)) fs.symlinkSync(target, dest);
        break;
      }
    }
  }
  for (const [name, content] of Object.entries(extraTools)) {
    writeExecutable(path.join(binDir, name), content);
  }
}

function httpRequest(port, { method = 'GET', reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null || body === undefined
      ? null
      : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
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
    req.on('timeout', () => req.destroy(new Error(`HTTP timeout on ${method} ${reqPath}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function getUnusedPort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function writeMinimalZipWithEntry(zipPath, entryName, contentBytes) {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const dataBuf = Buffer.isBuffer(contentBytes) ? contentBytes : Buffer.from(contentBytes);

  // CRC32
  let crc = 0xffffffff;
  for (let i = 0; i < dataBuf.length; i++) {
    crc ^= dataBuf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  crc = (crc ^ 0xffffffff) >>> 0;

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(0, 8);
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(dataBuf.length, 18);
  localHeader.writeUInt32LE(dataBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const centralOffset = localHeader.length + dataBuf.length;
  const centralHeader = Buffer.alloc(46 + nameBuf.length);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 8);
  centralHeader.writeUInt16LE(0, 10);
  centralHeader.writeUInt16LE(0, 12);
  centralHeader.writeUInt16LE(0, 14);
  centralHeader.writeUInt32LE(crc, 16);
  centralHeader.writeUInt32LE(dataBuf.length, 20);
  centralHeader.writeUInt32LE(dataBuf.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt16LE(0, 34);
  centralHeader.writeUInt16LE(0, 36);
  centralHeader.writeUInt32LE(0, 38);
  centralHeader.writeUInt32LE(0, 42);
  nameBuf.copy(centralHeader, 46);

  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(1, 8);
  endRecord.writeUInt16LE(1, 10);
  endRecord.writeUInt32LE(centralHeader.length, 12);
  endRecord.writeUInt32LE(centralOffset, 16);
  endRecord.writeUInt16LE(0, 20);

  fs.writeFileSync(zipPath, Buffer.concat([localHeader, dataBuf, centralHeader, endRecord]));
}

// ---------------------------------------------------------------------------
// [AC-2] Confined, Backward-Compatible Environment Overrides in kucode-cli.cjs
// ---------------------------------------------------------------------------
test('[AC-2] kucode-cli.cjs honors confined KUCODE_* env overrides, enforces precedence/symlink/NUL rules, redacts fallback tokens, and sends User-Agent >= 0.12.1', async (t) => {
  const cli = require(CLI_PATH);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-e2e-ac2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Generate ephemeral TLS cert for User-Agent & system-ca verification
  const certKey = path.join(tmp, 'srv.key');
  const certPem = path.join(tmp, 'srv.crt');
  const opensslRes = await execFileCollect('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', certKey, '-out', certPem,
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ]);
  assert.equal(opensslRes.status, 0, opensslRes.stderr);

  const seenUserAgents = [];
  const httpsServer = https.createServer(
    { key: fs.readFileSync(certKey), cert: fs.readFileSync(certPem) },
    (req, res) => {
      seenUserAgents.push(String(req.headers['user-agent'] || ''));
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    }
  );
  await new Promise((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => httpsServer.close(resolve)));
  const httpsPort = httpsServer.address().port;

  // Build valid staged OpenVSCode tree (without optional native modules first)
  const ovMinimal = path.join(tmp, 'ov-minimal');
  writeExecutable(path.join(ovMinimal, 'bin/openvscode-server'), '#!/usr/bin/env sh\nexit 0\n');
  const wsDir = path.join(tmp, 'workspace');
  const mntA = path.join(tmp, 'mnt-a');
  const mntB = path.join(tmp, 'mnt-b');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(mntA, { recursive: true });
  fs.mkdirSync(mntB, { recursive: true });

  // 1. Valid KUCODE_OPENVSCODE_DIR without node_modules/{node-pty,@parcel/watcher}, KUCODE_WORKSPACE_DIR, KUCODE_MOUNT_DIRS + User-Agent check
  const cliRuntimeRes = await execFileCollect(
    process.execPath,
    [CLI_PATH, 'doctor', '--runtime-only', '--json'],
    {
      cwd: tmp,
      env: buildCleanEnv({
        HOME: mntA,
        SSL_CERT_FILE: certPem,
        KUCODE_OPENVSCODE_DIR: ovMinimal,
        KUCODE_WORKSPACE_DIR: wsDir,
        KUCODE_MOUNT_DIRS: ` ${mntA} ${path.delimiter} ${path.delimiter} ${mntB} `,
      }),
    }
  );
  assert.equal(cliRuntimeRes.status, 0, `Expected runtime-only exit 0: ${cliRuntimeRes.stderr}`);
  const minReport = JSON.parse(cliRuntimeRes.stdout);
  assert.equal(minReport.ok, true);
  assert.equal(minReport.checks.find((c) => c.id === 'runtime-binaries')?.status, 'PASS');
  assert.match(minReport.checks.find((c) => c.id === 'runtime-binaries')?.detail || '', new RegExp(ovMinimal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(minReport.checks.find((c) => c.id === 'pty')?.status, 'NOT RUN', 'pty must be NOT RUN when node_modules/node-pty is absent under valid KUCODE_OPENVSCODE_DIR');
  assert.equal(minReport.checks.find((c) => c.id === 'watcher')?.status, 'NOT RUN', 'watcher must be NOT RUN when node_modules/@parcel/watcher is absent under valid KUCODE_OPENVSCODE_DIR');
  assert.equal(minReport.checks.find((c) => c.id === 'bind-mounts')?.status, 'PASS');
  assert.deepEqual(fs.readdirSync(mntA), []);
  assert.deepEqual(fs.readdirSync(mntB), []);

  // Verify User-Agent >= 0.12.1 via live HTTPS check
  await withEnv({ SSL_CERT_FILE: certPem }, async () => {
    const netReport = await cli.doctor(['--runtime-only', '--network'], {
      openvscodeBin: path.join(ovMinimal, 'bin/openvscode-server'),
      ptyModule: {
        spawn() {
          let cb = null;
          return {
            onData(fn) { cb = fn; return { dispose() {} }; },
            resize() {},
            write(s) {
              const m = String(s).match(/(__kucode[^\s'";&|]*)/);
              if (cb) setTimeout(() => { cb('30 100\r\n'); if (m) cb(`${m[1]}\r\n`); }, 5);
            },
            kill() {},
          };
        },
      },
      watcherModule: {
        async subscribe(dir, cb) {
          const iv = setInterval(() => {
            const hit = fs.readdirSync(dir).find((f) => f.startsWith('.kucode-watch-'));
            if (hit) { clearInterval(iv); cb(null, [{ type: 'create', path: path.join(dir, hit) }]); }
          }, 10);
          return { async unsubscribe() { clearInterval(iv); } };
        },
      },
      workspaceDir: wsDir,
      mountDirs: [mntA],
      caCertPath: certPem,
      networkUrls: [`https://127.0.0.1:${httpsPort}/`],
    });
    assert.equal(netReport.checks.find((c) => c.id === 'network-ca')?.status, 'PASS');
  });
  assert.ok(seenUserAgents.length >= 1, 'Expected HTTPS server to receive User-Agent header');
  const uaMatch = seenUserAgents[0].match(/^KuCode-Doctor\/(\d+)\.(\d+)\.(\d+)$/);
  assert.ok(uaMatch, `Expected KuCode-Doctor/<semver> User-Agent, got '${seenUserAgents[0]}'`);
  assert.ok(
    compareSemver([Number(uaMatch[1]), Number(uaMatch[2]), Number(uaMatch[3])], [0, 12, 1]) >= 0,
    `Expected KuCode-Doctor User-Agent >= 0.12.1, got '${seenUserAgents[0]}'`
  );

  // 2. Valid KUCODE_OPENVSCODE_DIR WITH node_modules/node-pty and node_modules/@parcel/watcher uses KUCODE_WORKSPACE_DIR
  const ovFull = path.join(tmp, 'ov-full');
  writeExecutable(path.join(ovFull, 'bin/openvscode-server'), '#!/usr/bin/env sh\nexit 0\n');
  fs.mkdirSync(path.join(ovFull, 'node_modules/node-pty'), { recursive: true });
  fs.mkdirSync(path.join(ovFull, 'node_modules/@parcel/watcher'), { recursive: true });
  fs.writeFileSync(
    path.join(ovFull, 'node_modules/node-pty/index.js'),
    `'use strict';
module.exports = {
  spawn() {
    let listener = null;
    return {
      onData(cb) { listener = cb; return { dispose() {} }; },
      resize() {},
      write(input) {
        const m = String(input || '').match(/(__kucode[^\\s'";&|]*)/);
        if (listener) setTimeout(() => { listener('30 100\\r\\n'); if (m) listener(m[1] + '\\r\\n'); }, 5);
      },
      kill() {},
    };
  },
};
`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(ovFull, 'node_modules/@parcel/watcher/index.js'),
    `'use strict';
const fs = require('node:fs');
const path = require('node:path');
module.exports = {
  async subscribe(dir, cb) {
    const iv = setInterval(() => {
      const hit = fs.readdirSync(dir).find((f) => f.startsWith('.kucode-watch-'));
      if (hit) { clearInterval(iv); cb(null, [{ type: 'create', path: path.join(dir, hit) }]); }
    }, 10);
    return { async unsubscribe() { clearInterval(iv); } };
  },
};
`,
    'utf8'
  );
  const dedicatedWs = path.join(tmp, 'dedicated-workspace');
  fs.mkdirSync(dedicatedWs, { recursive: true });
  const cliFullRes = await execFileCollect(
    process.execPath,
    [CLI_PATH, 'doctor', '--runtime-only', '--json'],
    {
      cwd: tmp,
      env: buildCleanEnv({
        SSL_CERT_FILE: certPem,
        KUCODE_OPENVSCODE_DIR: ovFull,
        KUCODE_WORKSPACE_DIR: dedicatedWs,
        KUCODE_MOUNT_DIRS: mntA,
      }),
    }
  );
  assert.equal(cliFullRes.status, 0, cliFullRes.stderr);
  const fullReport = JSON.parse(cliFullRes.stdout);
  assert.equal(fullReport.checks.find((c) => c.id === 'runtime-binaries')?.status, 'PASS');
  assert.equal(fullReport.checks.find((c) => c.id === 'pty')?.status, 'PASS');
  const watcherPass = fullReport.checks.find((c) => c.id === 'watcher');
  assert.equal(watcherPass?.status, 'PASS');
  assert.ok(watcherPass?.detail.includes(dedicatedWs), `Expected watcher to use KUCODE_WORKSPACE_DIR (${dedicatedWs}), got: ${watcherPass?.detail}`);

  // 3. Precedence: options.* overrides KUCODE_* even when KUCODE_* points to invalid/symlinked paths
  const symlinkDir = path.join(tmp, 'symlink-dir');
  fs.symlinkSync(ovFull, symlinkDir);
  await withEnv({
    KUCODE_OPENVSCODE_DIR: symlinkDir,
    KUCODE_WORKSPACE_DIR: 'relative/workspace',
    KUCODE_MOUNT_DIRS: 'relative/mount',
    SSL_CERT_FILE: certPem,
  }, async () => {
    const precReport = await cli.doctor(['--runtime-only'], {
      openvscodeBin: path.join(ovFull, 'bin/openvscode-server'),
      ptyModule: require(path.join(ovFull, 'node_modules/node-pty')),
      watcherModule: require(path.join(ovFull, 'node_modules/@parcel/watcher')),
      workspaceDir: wsDir,
      mountDirs: [mntA],
      caCertPath: certPem,
    });
    assert.equal(precReport.ok, true, `options.* must take precedence over invalid KUCODE_* env vars: ${JSON.stringify(precReport.checks)}`);
    assert.equal(precReport.checks.find((c) => c.id === 'runtime-binaries')?.status, 'PASS');
    assert.equal(precReport.checks.find((c) => c.id === 'pty')?.status, 'PASS');
    assert.equal(precReport.checks.find((c) => c.id === 'watcher')?.status, 'PASS');
    assert.equal(precReport.checks.find((c) => c.id === 'bind-mounts')?.status, 'PASS');
  });

  // 4. Backward compatibility: empty KUCODE_* behaves identically to unset KUCODE_*
  const baselineUnset = await withEnv({
    KUCODE_OPENVSCODE_DIR: undefined,
    KUCODE_WORKSPACE_DIR: undefined,
    KUCODE_MOUNT_DIRS: undefined,
    SSL_CERT_FILE: certPem,
  }, () => cli.doctor(['--runtime-only'], { caCertPath: certPem }));
  const emptyOverrides = await withEnv({
    KUCODE_OPENVSCODE_DIR: '',
    KUCODE_WORKSPACE_DIR: '',
    KUCODE_MOUNT_DIRS: '',
    SSL_CERT_FILE: certPem,
  }, () => cli.doctor(['--runtime-only'], { caCertPath: certPem }));
  for (const id of ['runtime-binaries', 'pty', 'watcher', 'bind-mounts']) {
    assert.equal(
      emptyOverrides.checks.find((c) => c.id === id)?.status,
      baselineUnset.checks.find((c) => c.id === id)?.status,
      `Empty KUCODE_* must match unset behavior for ${id}`
    );
  }

  // 5. Confinement rejections for KUCODE_OPENVSCODE_DIR (symlink, relative, missing, file, NUL) -> FAIL (never NOT RUN)
  const regularFile = path.join(tmp, 'not-a-dir.txt');
  fs.writeFileSync(regularFile, 'file\n', 'utf8');
  for (const badOv of [
    symlinkDir,
    'relative/openvscode',
    path.join(tmp, 'does-not-exist-ov'),
    regularFile,
    `${ovFull}\0evil`,
  ]) {
    const badOvReport = await withEnv({
      KUCODE_OPENVSCODE_DIR: badOv,
      KUCODE_WORKSPACE_DIR: wsDir,
      KUCODE_MOUNT_DIRS: mntA,
      SSL_CERT_FILE: certPem,
    }, () => cli.doctor(['--runtime-only'], { caCertPath: certPem }));
    assert.equal(badOvReport.ok, false);
    for (const id of ['runtime-binaries', 'pty', 'watcher']) {
      assert.equal(
        badOvReport.checks.find((c) => c.id === id)?.status,
        'FAIL',
        `Bad KUCODE_OPENVSCODE_DIR (${JSON.stringify(badOv)}) must make '${id}' FAIL`
      );
    }
  }

  // Valid KUCODE_OPENVSCODE_DIR but missing bin/openvscode-server -> runtime-binaries FAIL
  const ovNoBin = path.join(tmp, 'ov-no-bin');
  fs.mkdirSync(ovNoBin, { recursive: true });
  const ovNoBinReport = await withEnv({
    KUCODE_OPENVSCODE_DIR: ovNoBin,
    KUCODE_WORKSPACE_DIR: wsDir,
    KUCODE_MOUNT_DIRS: mntA,
    SSL_CERT_FILE: certPem,
  }, () => cli.doctor(['--runtime-only'], { caCertPath: certPem }));
  assert.equal(ovNoBinReport.checks.find((c) => c.id === 'runtime-binaries')?.status, 'FAIL');

  // 6. Confinement rejections for KUCODE_WORKSPACE_DIR (even when @parcel/watcher is absent!) -> watcher FAIL
  const wsSymlink = path.join(tmp, 'ws-symlink');
  fs.symlinkSync(wsDir, wsSymlink);
  for (const badWs of [
    wsSymlink,
    'relative/ws',
    path.join(tmp, 'missing-ws'),
    regularFile,
    `${wsDir}\0evil`,
  ]) {
    const badWsReport = await withEnv({
      KUCODE_OPENVSCODE_DIR: ovMinimal,
      KUCODE_WORKSPACE_DIR: badWs,
      KUCODE_MOUNT_DIRS: mntA,
      SSL_CERT_FILE: certPem,
    }, () => cli.doctor(['--runtime-only'], { caCertPath: certPem }));
    assert.equal(
      badWsReport.checks.find((c) => c.id === 'watcher')?.status,
      'FAIL',
      `Invalid KUCODE_WORKSPACE_DIR (${JSON.stringify(badWs)}) must fail watcher BEFORE skipping absent @parcel/watcher`
    );
  }

  // 7. Confinement & mount-probe rejections for KUCODE_MOUNT_DIRS
  const mntSymlink = path.join(tmp, 'mnt-symlink');
  fs.symlinkSync(mntA, mntSymlink);
  const seventeenDirs = Array.from({ length: 17 }, (_, i) => {
    const d = path.join(tmp, `m17-${i}`);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }).join(path.delimiter);
  const badMountSpecs = [
    mntSymlink,
    'relative/mount',
    path.join(tmp, 'missing-mount'),
    regularFile,
    `${mntA}\0evil`,
    ` ${path.delimiter} ${path.delimiter} `,
    seventeenDirs,
  ];
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const roDir = path.join(tmp, 'readonly-mount');
    fs.mkdirSync(roDir, { mode: 0o555 });
    fs.chmodSync(roDir, 0o555);
    t.after(() => { try { fs.chmodSync(roDir, 0o755); } catch {} });
    badMountSpecs.push(roDir);
  }
  for (const badMount of badMountSpecs) {
    const badMountReport = await withEnv({
      KUCODE_OPENVSCODE_DIR: ovMinimal,
      KUCODE_WORKSPACE_DIR: wsDir,
      KUCODE_MOUNT_DIRS: badMount,
      SSL_CERT_FILE: certPem,
    }, () => cli.doctor(['--runtime-only'], { caCertPath: certPem }));
    assert.equal(
      badMountReport.checks.find((c) => c.id === 'bind-mounts')?.status,
      'FAIL',
      `Invalid/unwritable KUCODE_MOUNT_DIRS (${JSON.stringify(badMount)}) must make bind-mounts FAIL`
    );
  }

  // 8. KUCODE_LOGS_FALLBACK_PATH confinement, precedence, and redactAdminToken
  const deadPort = await getUnusedPort();
  const secretToken = 'fallback-secret-admin-tok-887766';
  const fallbackMd = path.join(tmp, 'fallback-latest.md');
  const otherFallbackMd = path.join(tmp, 'other-fallback.md');
  fs.writeFileSync(fallbackMd, `# Offline AI Report\nleaked=${secretToken}\n`, 'utf8');
  fs.writeFileSync(otherFallbackMd, `# Options Precedence Report\ntok=${secretToken}\n`, 'utf8');

  // Precedence: options.offlineFallbackPath wins over KUCODE_LOGS_FALLBACK_PATH
  await withEnv({
    KUCODE_ADMIN_PORT: String(deadPort),
    KUCODE_ADMIN_TOKEN: secretToken,
    KUCODE_LOGS_FALLBACK_PATH: fallbackMd,
  }, async () => {
    const res = await cli.runLogs(['show', 'latest', '--ai'], { offlineFallbackPath: otherFallbackMd });
    assert.match(res, /Options Precedence Report/);
    assert.equal(res.includes(secretToken), false, 'Fallback output must redact KUCODE_ADMIN_TOKEN');
    assert.match(res, /\[REDACTED\]/);
  });

  // Env override works via CLI subprocess and export, redacting token
  const exportFallbackOut = path.join(tmp, 'exported-fallback.md');
  const cliFallbackRes = await execFileCollect(
    process.execPath,
    [CLI_PATH, 'logs', 'export', 'latest', exportFallbackOut, '--ai'],
    {
      cwd: tmp,
      env: buildCleanEnv({
        KUCODE_ADMIN_PORT: String(deadPort),
        KUCODE_ADMIN_TOKEN: secretToken,
        KUCODE_LOGS_FALLBACK_PATH: fallbackMd,
      }),
    }
  );
  assert.equal(cliFallbackRes.status, 0, cliFallbackRes.stderr);
  const exportedText = fs.readFileSync(exportFallbackOut, 'utf8');
  assert.match(exportedText, /Offline AI Report/);
  assert.equal(exportedText.includes(secretToken), false, 'Exported fallback file must redact KUCODE_ADMIN_TOKEN');
  assert.match(exportedText, /\[REDACTED\]/);

  // Reject symlink, relative, missing, directory, and NUL KUCODE_LOGS_FALLBACK_PATH (rethrow connection error)
  const fallbackSymlink = path.join(tmp, 'fallback-symlink.md');
  fs.symlinkSync(fallbackMd, fallbackSymlink);
  for (const badFallback of [
    fallbackSymlink,
    'relative/fallback.md',
    path.join(tmp, 'missing-fallback.md'),
    wsDir,
    `${fallbackMd}\0evil`,
  ]) {
    await withEnv({
      KUCODE_ADMIN_PORT: String(deadPort),
      KUCODE_ADMIN_TOKEN: secretToken,
      KUCODE_LOGS_FALLBACK_PATH: badFallback,
    }, async () => {
      await assert.rejects(
        () => cli.runLogs(['show', 'latest', '--ai']),
        /ECONNREFUSED|connect|unavailable|timeout/i,
        `Invalid KUCODE_LOGS_FALLBACK_PATH (${JSON.stringify(badFallback)}) must rethrow connection error`
      );
    });
  }

  // Non-latest or non-ai format must NOT use fallback
  await withEnv({
    KUCODE_ADMIN_PORT: String(deadPort),
    KUCODE_ADMIN_TOKEN: secretToken,
    KUCODE_LOGS_FALLBACK_PATH: fallbackMd,
  }, async () => {
    await assert.rejects(() => cli.runLogs(['show', 'prev', '--ai']));
    await assert.rejects(() => cli.runLogs(['show', 'latest', '--otlp']));
  });
});

// ---------------------------------------------------------------------------
// [AC-3] Loopback CI Host Bridge & aura-real-device-verify.sh Phase 6 Ordering
// ---------------------------------------------------------------------------
test('[AC-3] scripts/ci-host-bridge.mjs implements LocalDiagnosticsServer security/bundle parity + otlp-triage compatibility, and aura-real-device-verify.sh Phase 6 runs doctor before logs', async (t) => {
  assert.equal(fs.existsSync(CI_HOST_BRIDGE_PATH), true, 'scripts/ci-host-bridge.mjs must exist');
  const syntaxBridge = await execFileCollect(process.execPath, ['--check', CI_HOST_BRIDGE_PATH], { cwd: REPO_ROOT });
  assert.equal(syntaxBridge.status, 0, syntaxBridge.stderr);

  const helpRes = await execFileCollect(process.execPath, [CI_HOST_BRIDGE_PATH, '--help'], { cwd: REPO_ROOT });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout + helpRes.stderr, /--port/);
  assert.match(helpRes.stdout + helpRes.stderr, /--token-file/);
  assert.match(helpRes.stdout + helpRes.stderr, /--ready-file/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-e2e-ac3-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const bridgeMod = await import(pathToFileURL(CI_HOST_BRIDGE_PATH).href);
  assert.equal(typeof bridgeMod.startCiHostBridge, 'function', 'ci-host-bridge.mjs must export startCiHostBridge');
  const triageMod = await import(pathToFileURL(TRIAGE_SCRIPT_PATH).href);

  // 1. Start programmatic CI host bridge and exercise full security + telemetry + CLI + triage round-trip
  const bridgeWs = path.join(tmp, 'ws');
  fs.mkdirSync(bridgeWs, { recursive: true });
  const bridge = await bridgeMod.startCiHostBridge({
    port: 0,
    workspaceDir: bridgeWs,
    packageName: 'dev.koduki.kucode.debug',
    appName: 'KuCode Dev',
    buildSha: 'ac3sha99',
    runtimeVersion: '0.12.1-ci',
  });
  t.after(async () => {
    try { await bridge.close(); } catch {}
  });

  assert.ok(Number.isInteger(bridge.port) && bridge.port > 0);
  assert.ok(typeof bridge.token === 'string' && bridge.token.length >= 16);
  assert.ok(typeof bridge.sessionId === 'string' && bridge.sessionId.length > 0);

  // Security parity: missing/wrong token -> 403
  assert.equal((await httpRequest(bridge.port, { reqPath: '/host-status' })).status, 403);
  assert.equal((await httpRequest(bridge.port, { reqPath: '/host-status', headers: { 'X-KuCode-Token': 'wrong-token' } })).status, 403);
  assert.equal((await httpRequest(bridge.port, { reqPath: '/sessions', headers: { 'X-KuCode-Token': 'wrong-token' } })).status, 403);

  // Origin / Sec-Fetch-Site -> 403 even with valid token
  assert.equal(
    (await httpRequest(bridge.port, {
      reqPath: '/host-status',
      headers: { 'X-KuCode-Token': bridge.token, Origin: 'https://evil.example' },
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

  // Non-loopback Host -> 403; loopback hosts allowed
  assert.equal(
    (await httpRequest(bridge.port, {
      reqPath: '/host-status',
      headers: { 'X-KuCode-Token': bridge.token, Host: `attacker.example:${bridge.port}` },
    })).status,
    403
  );
  assert.equal(
    (await httpRequest(bridge.port, {
      reqPath: '/host-status',
      headers: { 'X-KuCode-Token': bridge.token, Host: `localhost:${bridge.port}` },
    })).status,
    200
  );

  // 1 MiB body cap -> 413
  const oversized = Buffer.alloc(1024 * 1024 + 1, 'a');
  const oversizeRes = await httpRequest(bridge.port, {
    method: 'POST',
    reqPath: '/event',
    headers: { 'X-KuCode-Token': bridge.token, 'Content-Type': 'application/json' },
    body: oversized,
  });
  assert.equal(oversizeRes.status, 413);

  // Retired /diagnostics and /logs -> 404
  assert.equal((await httpRequest(bridge.port, { reqPath: '/diagnostics', headers: { 'X-KuCode-Token': bridge.token } })).status, 404);
  assert.equal((await httpRequest(bridge.port, { reqPath: '/logs', headers: { 'X-KuCode-Token': bridge.token } })).status, 404);

  // Functional routes: /host-status and /api/v1/android/capabilities
  const hostStatus = await httpRequest(bridge.port, { reqPath: '/host-status', headers: { 'X-KuCode-Token': bridge.token } });
  assert.equal(hostStatus.status, 200);
  assert.ok(JSON.parse(hostStatus.body).state);

  const capsRes = await httpRequest(bridge.port, { reqPath: '/api/v1/android/capabilities', headers: { 'X-KuCode-Token': bridge.token } });
  assert.equal(capsRes.status, 200);
  const caps = JSON.parse(capsRes.body);
  assert.equal(caps.version, 1);
  assert.equal(caps.canInstall, false);
  assert.equal(caps.installMode, 'files_app');
  assert.equal(caps.notifications, true);
  assert.equal(caps.packageName, 'dev.koduki.kucode.debug');

  // Event & span trace propagation + secret redaction
  const traceId = '9bf92f3577b34da6a3ce929d0e0e4736';
  const parentSpanId = '33f067aa0ba902b7';
  const tp = `00-${traceId}-${parentSpanId}-01`;
  const fakeGh = ['ghp', '_', '1234567890abcdefghijklmnop'].join('');
  const fakePat = ['github_', 'pat_', '1234567890abcdefghijklmnop'].join('');
  const fakeSk = ['sk-', 'proj-', 'abcdefghijklmnopqrstuvwx'].join('');
  const fakeGoogle = ['AIza', 'SyDummyKey1234567890abcdefghijklmno'].join('');
  const fakeBearer = 'Bearer tok_bridge_secret_abcdef';
  const secretUrl = 'https://example.com/cb?tkn=qtok123&token=qtok456&access_token=qtok789&code=oauthcode1';

  const evJsonRes = await httpRequest(bridge.port, {
    method: 'POST',
    reqPath: '/event',
    headers: { 'X-KuCode-Token': bridge.token, 'Content-Type': 'application/json', traceparent: tp },
    body: JSON.stringify({
      level: 'INFO',
      source: 'ac3.event',
      msg: `bridgeToken=${bridge.token} ${fakeBearer} ${fakeGh} ${fakePat} ${fakeSk} ${fakeGoogle} ${secretUrl}`,
    }),
  });
  assert.equal(evJsonRes.status, 200);

  const evTextRes = await httpRequest(bridge.port, {
    method: 'POST',
    reqPath: '/event',
    headers: { 'X-KuCode-Token': bridge.token, 'Content-Type': 'text/plain', traceparent: tp },
    body: `plain event secret ${bridge.token}`,
  });
  assert.equal(evTextRes.status, 200);

  // POST /span: start + end lifecycle AND single-shot complete span
  const spanStartRes = await httpRequest(bridge.port, {
    method: 'POST',
    reqPath: '/span',
    headers: { 'X-KuCode-Token': bridge.token, 'Content-Type': 'application/json', traceparent: tp },
    body: JSON.stringify({
      phase: 'start',
      name: 'ac3.phased_span',
      kind: 'CLIENT',
      attributes: { leaked_secret: fakeSk },
    }),
  });
  assert.equal(spanStartRes.status, 200);
  const startedSpan = JSON.parse(spanStartRes.body);
  assert.equal(startedSpan.ok, true);
  assert.equal(startedSpan.traceId, traceId);
  assert.ok(startedSpan.spanId && startedSpan.spanId !== parentSpanId);

  const spanEndRes = await httpRequest(bridge.port, {
    method: 'POST',
    reqPath: '/span',
    headers: { 'X-KuCode-Token': bridge.token, 'Content-Type': 'application/json', traceparent: tp },
    body: JSON.stringify({
      phase: 'end',
      name: 'ac3.phased_span',
      spanId: startedSpan.spanId,
      status: 'OK',
      attributes: { token_attr: bridge.token },
    }),
  });
  assert.equal(spanEndRes.status, 200);

  const spanSingleRes = await httpRequest(bridge.port, {
    method: 'POST',
    reqPath: '/span',
    headers: { 'X-KuCode-Token': bridge.token, 'Content-Type': 'application/json', traceparent: tp },
    body: JSON.stringify({
      name: 'kucode.doctor',
      kind: 'INTERNAL',
      startMs: Date.now() - 20,
      endMs: Date.now(),
      status: 'OK',
      attributes: { 'kucode.doctor.pass_count': 8 },
    }),
  });
  assert.equal(spanSingleRes.status, 200);

  // Verify GET /sessions and GET /sessions/latest?format=ai|raw|json|otlp + secret redaction + otlp-triage.mjs
  const sessListRes = await httpRequest(bridge.port, { reqPath: '/sessions', headers: { 'X-KuCode-Token': bridge.token } });
  assert.equal(sessListRes.status, 200);
  const sessList = JSON.parse(sessListRes.body);
  assert.ok(Array.isArray(sessList.sessions) && sessList.sessions.some((s) => s.sessionId === bridge.sessionId));

  for (const fmt of ['ai', 'raw', 'json', 'otlp']) {
    const q = fmt === 'otlp' ? '?format=otlp&granularity=full' : `?format=${fmt}`;
    const bRes = await httpRequest(bridge.port, { reqPath: `/sessions/latest${q}`, headers: { 'X-KuCode-Token': bridge.token } });
    assert.equal(bRes.status, 200, `GET /sessions/latest${q} failed`);
    for (const secret of [bridge.token, 'tok_bridge_secret_abcdef', fakeGh, fakePat, fakeSk, fakeGoogle, 'qtok123', 'qtok456', 'qtok789', 'oauthcode1']) {
      assert.equal(bRes.body.includes(secret), false, `Format '${fmt}' must redact secret '${secret}'`);
    }
    if (fmt === 'ai') {
      assert.match(bRes.body, /^# KuCode AI セッション診断バンドル \(Flight Recorder\)/m);
      const aiFile = path.join(tmp, 'bridge-ai.md');
      fs.writeFileSync(aiFile, bRes.body, 'utf8');
      const triageAi = await execFileCollect(process.execPath, [TRIAGE_SCRIPT_PATH, aiFile], { cwd: REPO_ROOT });
      assert.equal(triageAi.status, 0, triageAi.stderr);
      const parsedAi = JSON.parse(triageAi.stdout);
      assert.equal(parsedAi.untrustedData, true);
      assert.equal(parsedAi.readOnly, true);
      assert.equal(parsedAi.abnormal, false);
      assert.ok(parsedAi.spanSummaryRows.some((r) => r.includes('kucode.doctor')));
      assert.ok(parsedAi.spanSummaryRows.some((r) => r.includes('ac3.phased_span')));
    }
    if (fmt === 'otlp') {
      const otlpFile = path.join(tmp, 'bridge-otlp.json');
      fs.writeFileSync(otlpFile, bRes.body, 'utf8');
      const triageOtlp = await execFileCollect(process.execPath, [TRIAGE_SCRIPT_PATH, otlpFile], { cwd: REPO_ROOT });
      assert.equal(triageOtlp.status, 0, triageOtlp.stderr);
      const parsedOtlp = JSON.parse(triageOtlp.stdout);
      assert.equal(parsedOtlp.untrustedData, true);
      assert.equal(parsedOtlp.readOnly, true);
      assert.equal(parsedOtlp.abnormal, false);
      assert.ok(parsedOtlp.spansSummary.total >= 2);
      const memParsed = triageMod.parseOtlpJsonBundle(bRes.body, 'ci-host-bridge');
      assert.equal(memParsed.abnormal, false);
    }
  }

  // POST /otlp/flush
  const flushRes = await httpRequest(bridge.port, {
    method: 'POST',
    reqPath: '/otlp/flush',
    headers: { 'X-KuCode-Token': bridge.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ selector: 'latest' }),
  });
  assert.equal(flushRes.status, 200);
  assert.equal(typeof JSON.parse(flushRes.body).ok, 'boolean');

  // 2. Standalone CLI mode with --port 0 --token-file --ready-file --workspace-dir + SIGTERM
  const tokenFile = path.join(tmp, 'cli-bridge.token');
  const readyFile = path.join(tmp, 'cli-bridge.ready');
  const cliBridgeProc = spawn(
    process.execPath,
    [CI_HOST_BRIDGE_PATH, '--port', '0', '--token-file', tokenFile, '--ready-file', readyFile, '--workspace-dir', bridgeWs],
    { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  t.after(() => {
    try { cliBridgeProc.kill('SIGKILL'); } catch {}
  });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && (!fs.existsSync(readyFile) || !fs.existsSync(tokenFile))) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(readyFile), true, 'Expected --ready-file to be written');
  assert.equal(fs.existsSync(tokenFile), true, 'Expected --token-file to be written');
  const readyRaw = fs.readFileSync(readyFile, 'utf8').trim();
  const cliToken = fs.readFileSync(tokenFile, 'utf8').trim();
  let cliPort = Number(readyRaw);
  if (!Number.isInteger(cliPort)) {
    try { cliPort = Number(JSON.parse(readyRaw).port); } catch {}
  }
  assert.ok(Number.isInteger(cliPort) && cliPort > 0, `Expected valid port in --ready-file, got: ${readyRaw}`);
  const pingCliBridge = await httpRequest(cliPort, { reqPath: '/host-status', headers: { 'X-KuCode-Token': cliToken } });
  assert.equal(pingCliBridge.status, 200);

  const exitPromise = new Promise((resolve) => cliBridgeProc.once('exit', (code, signal) => resolve({ code, signal })));
  cliBridgeProc.kill('SIGTERM');
  const termResult = await Promise.race([
    exitPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('ci-host-bridge CLI did not exit on SIGTERM')), 3000)),
  ]);
  assert.ok(termResult.code === 0 || termResult.signal === 'SIGTERM', `Unexpected SIGTERM outcome: ${JSON.stringify(termResult)}`);

  // 3. aura-real-device-verify.sh Phase 6 (observability) runs kucode doctor --json BEFORE kucode logs list/show
  const obsBin = path.join(tmp, 'obs-bin');
  const obsCalls = path.join(tmp, 'obs-calls.log');
  const obsStateFile = path.join(tmp, 'obs-doctor-ran.flag');
  createIsolatedPosixBin(obsBin, {
    uname: '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo "aarch64"; else echo "Linux 6.1 aarch64"; fi\n',
    git: '#!/usr/bin/env bash\necho "deadbeef"\n',
    kucode: `#!/usr/bin/env bash
echo "$*" >> "${obsCalls}"
if [[ "$1" == "doctor" ]]; then
  echo "ran" > "${obsStateFile}"
  echo '{"version":1,"ok":true,"architecture":"arm64","summary":{"pass":1,"fail":0,"notRun":0},"checks":[]}'
  exit 0
fi
if [[ "$1" == "logs" && "$2" == "list" ]]; then
  echo '{"schemaVersion":"kucode-session-v1","sessions":[{"sessionId":"20261208-000000-ac3"}]}'
  exit 0
fi
if [[ "$1" == "logs" && "$2" == "show" ]]; then
  if [[ -f "${obsStateFile}" ]]; then
    echo '# KuCode AI Session Bundle'
    echo '| \`kucode.doctor\` | 1 | 1 | 0 | 0 | 5 | 5 |'
  else
    echo '# KuCode AI Session Bundle'
    echo '(no kucode.doctor yet)'
  fi
  exit 0
fi
exit 1
`,
  });
  fs.symlinkSync(process.execPath, path.join(obsBin, 'node'));

  const outObs = path.join(tmp, 'out-obs');
  const verifyObs = await execFileCollect('bash', [VERIFY_SCRIPT_PATH, '--phase', 'observability', '--out', outObs], {
    cwd: REPO_ROOT,
    env: { HOME: tmp, PATH: obsBin },
  });
  assert.equal(verifyObs.status, 0, verifyObs.stderr);

  const recordedLines = fs.readFileSync(obsCalls, 'utf8').trim().split(/\r?\n/);
  const doctorIdx = recordedLines.findIndex((l) => l === 'doctor --json');
  const logsListIdx = recordedLines.findIndex((l) => l === 'logs list --json');
  const logsShowIdx = recordedLines.findIndex((l) => l === 'logs show latest --ai --summary');
  assert.ok(doctorIdx >= 0, `Expected 'doctor --json' in calls:\n${recordedLines.join('\n')}`);
  assert.ok(logsListIdx > doctorIdx, `Expected 'logs list --json' AFTER 'doctor --json':\n${recordedLines.join('\n')}`);
  assert.ok(logsShowIdx > doctorIdx, `Expected 'logs show latest --ai --summary' AFTER 'doctor --json':\n${recordedLines.join('\n')}`);

  assert.equal(fs.existsSync(path.join(outObs, 'logs/kucode-doctor.json')), true);
  assert.equal(fs.existsSync(path.join(outObs, 'flight-recorder-sessions.json')), true);
  assert.equal(fs.existsSync(path.join(outObs, 'flight-recorder-latest-ai.md')), true);
  const obsReport = JSON.parse(fs.readFileSync(path.join(outObs, 'results.json'), 'utf8'));
  const frCheck = obsReport.checks.find((c) => c.id === 'flight-recorder-export');
  assert.equal(frCheck?.status, 'PASS');
  assert.match(frCheck?.detail || '', /buildSpanOrEvent=yes/);
});

// ---------------------------------------------------------------------------
// [AC-4] Native ARM64 Bundled Runtime E2E & CI Workflow Hardening
// ---------------------------------------------------------------------------
test('[AC-4] scripts/ci-arm64-runtime-e2e.sh enforces --help, non-ARM64 exit 2 NOT RUN, ARM64 bwrap E2E contracts, and ci.yml wires x64 smoke, R8 check, ARM64 job, and release gating', async (t) => {
  assert.equal(fs.existsSync(CI_ARM64_SCRIPT_PATH), true, 'scripts/ci-arm64-runtime-e2e.sh must exist');
  const bashSyntax = await execFileCollect('bash', ['-n', CI_ARM64_SCRIPT_PATH], { cwd: REPO_ROOT });
  assert.equal(bashSyntax.status, 0, bashSyntax.stderr);

  const helpRes = await execFileCollect('bash', [CI_ARM64_SCRIPT_PATH, '--help'], { cwd: REPO_ROOT });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout + helpRes.stderr, /arm64|Usage/i);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-e2e-ac4-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Non-ARM64 simulated host (and native if host is non-ARM64) must print NOT RUN and exit 2
  const nonArmBin = path.join(tmp, 'x64-bin');
  createIsolatedPosixBin(nonArmBin, {
    uname: '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo "x86_64"; else echo "Linux 6.8 x86_64"; fi\n',
  });
  const nonArmRes = await execFileCollect('bash', [CI_ARM64_SCRIPT_PATH], {
    cwd: REPO_ROOT,
    env: { HOME: tmp, PATH: nonArmBin },
  });
  assert.equal(nonArmRes.status, 2, `Expected exit 2 on non-ARM64 host, got ${nonArmRes.status}: ${nonArmRes.stderr}`);
  assert.match(nonArmRes.stdout + nonArmRes.stderr, /NOT RUN/i);

  // Verify ARM64 script contracts
  const arm64Src = fs.readFileSync(CI_ARM64_SCRIPT_PATH, 'utf8');
  assert.match(arm64Src, /runtime-assets\.lock\.json/);
  assert.match(arm64Src, /runtime-assets\.py\s+fetch/);
  assert.match(arm64Src, /runtime-assets\.py\s+verify/);
  assert.match(arm64Src, /debian-arm64-rootfs\.tgz/);
  assert.match(arm64Src, /openvscode-server-linux-arm64\.tgz/);
  assert.match(arm64Src, /kucode-tools/);
  assert.match(arm64Src, /kucode-android/);
  assert.match(arm64Src, /\/usr\/local\/bin\/kucode/);
  assert.match(arm64Src, /\/etc\/profile\.d\/kucode-env\.sh/);
  assert.match(arm64Src, /\/etc\/bash\.bashrc/);
  assert.match(arm64Src, /scripts\/ci-host-bridge\.mjs/);
  assert.match(arm64Src, /sudo\s+bwrap/);
  assert.match(arm64Src, /--dev\s+\/dev/);
  assert.match(arm64Src, /--proc\s+\/proc/);
  assert.match(arm64Src, /--tmpfs\s+\/dev\/shm/);
  assert.match(arm64Src, /--tmpfs\s+\/tmp/);
  assert.match(arm64Src, /\/etc\/ssl\/certs\/ca-certificates\.crt/);
  assert.match(arm64Src, /--extensions-dir/);
  assert.match(arm64Src, /remoteagent\.log/);
  assert.match(arm64Src, /kucode\s+doctor[\s\S]{0,60}--network[\s\S]{0,40}--json|doctor[\s\S]{0,60}--network[\s\S]{0,40}--json/);
  assert.match(arm64Src, /aura-real-device-verify\.sh[\s\S]{0,160}--phase[=\s]+preflight,observability/);
  assert.match(arm64Src, /otlp-triage\.mjs/);
  assert.match(arm64Src, /trap\s+[^\n]*EXIT/);

  // Verify .github/workflows/ci.yml contracts
  const ciYml = fs.readFileSync(CI_WORKFLOW_PATH, 'utf8');
  assert.match(ciYml, /scripts\/ci-host-bridge\.mjs/);
  assert.match(ciYml, /scripts\/verify-r8-dex-symbols\.mjs/);
  assert.match(ciYml, /bash\s+-n[^\n]*scripts\/ci-arm64-runtime-e2e\.sh/);
  assert.match(ciYml, /\$smoke_dir\/extensions/);
  assert.match(ciYml, /kucode-tools/);
  assert.match(ciYml, /kucode-android/);
  assert.match(ciYml, /kucode-cli\.cjs\s+doctor\s+--runtime-only/);
  assert.match(ciYml, /KUCODE_OPENVSCODE_DIR=/);
  assert.match(ciYml, /KUCODE_WORKSPACE_DIR=/);
  assert.match(ciYml, /KUCODE_MOUNT_DIRS=/);
  assert.match(ciYml, /verify-r8-dex-symbols\.mjs[\s\S]{0,120}--apk\s+"\$RELEASE_APK"/);

  // Parallel arm64-runtime-e2e job
  assert.match(ciYml, /^\s{2}arm64-runtime-e2e:/m);
  assert.match(ciYml, /runs-on:\s*ubuntu-24\.04-arm/);
  assert.match(ciYml, /hashFiles\('runtime-assets\.lock\.json'\)\s*!=\s*''/);
  assert.match(ciYml, /bash\s+scripts\/ci-arm64-runtime-e2e\.sh/);

  // Release job gating & preserved release steps
  assert.match(ciYml, /^\s{2}release:[\s\S]*?needs:\s*\[android-apk,\s*arm64-runtime-e2e\]/m);
  assert.match(ciYml, /needs\.android-apk\.result\s*==\s*'success'\s*&&\s*\(\s*needs\.arm64-runtime-e2e\.result\s*==\s*'success'\s*\|\|\s*needs\.arm64-runtime-e2e\.result\s*==\s*'skipped'\s*\)/);
  assert.match(ciYml, /-\s*name:\s*Publish GitHub Release on v\* tag/);
  assert.match(ciYml, /-\s*name:\s*Publish pinned runtime assets \(never clobber\)/);
  assert.match(ciYml, /gh release upload "\$TAG" "\$f" --repo "\$GH_REPO" --clobber/);
});

// ---------------------------------------------------------------------------
// [AC-5] Release APK R8 DEX Symbol & @JavascriptInterface Retention Verifier
// ---------------------------------------------------------------------------
test('[AC-5] scripts/verify-r8-dex-symbols.mjs parses AndroidManifest & BootHostBridge, validates two-block dexdump -a output, and verifies compiled mini-APKs', async (t) => {
  assert.equal(fs.existsSync(VERIFY_R8_SCRIPT_PATH), true, 'scripts/verify-r8-dex-symbols.mjs must exist');
  const syntaxRes = await execFileCollect(process.execPath, ['--check', VERIFY_R8_SCRIPT_PATH], { cwd: REPO_ROOT });
  assert.equal(syntaxRes.status, 0, syntaxRes.stderr);

  const helpRes = await execFileCollect(process.execPath, [VERIFY_R8_SCRIPT_PATH, '--help'], { cwd: REPO_ROOT });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout + helpRes.stderr, /--apk/);

  const missingApkRes = await execFileCollect(process.execPath, [VERIFY_R8_SCRIPT_PATH], { cwd: REPO_ROOT });
  assert.notEqual(missingApkRes.status, 0, 'Missing --apk must exit non-zero');

  const r8Mod = await import(pathToFileURL(VERIFY_R8_SCRIPT_PATH).href);
  for (const fnName of [
    'parseRequiredManifestClasses',
    'parseBootHostBridgeJavascriptMethods',
    'verifyDexdumpText',
    'verifyApkR8Symbols',
    'runCli',
  ]) {
    assert.equal(typeof r8Mod[fnName], 'function', `verify-r8-dex-symbols.mjs must export ${fnName}`);
  }

  // 1. Parse real AndroidManifest.xml and BootHostBridge.kt
  const manifestXml = fs.readFileSync(MANIFEST_PATH, 'utf8');
  const bootBridgeKt = fs.readFileSync(BOOT_BRIDGE_PATH, 'utf8');

  const manifestClasses = Array.from(r8Mod.parseRequiredManifestClasses(manifestXml));
  for (const expectedCls of [
    'KuCodeApplication',
    'MainActivity',
    'KuCodeDocumentsProvider',
    'ServerKeepAliveService',
  ]) {
    assert.ok(
      manifestClasses.some((c) => String(c).includes(expectedCls)),
      `parseRequiredManifestClasses must include ${expectedCls}, got: ${JSON.stringify(manifestClasses)}`
    );
  }
  assert.equal(
    manifestClasses.some((c) => String(c).includes('FileProvider')),
    false,
    'parseRequiredManifestClasses must only include dev.koduki.kucode.* components'
  );

  const jsMethods = Array.from(r8Mod.parseBootHostBridgeJavascriptMethods(bootBridgeKt));
  assert.ok(jsMethods.length >= 15, `Expected >= 15 @JavascriptInterface methods, got ${jsMethods.length}`);
  for (const expectedMethod of [
    'getStatus',
    'listSessions',
    'loadSessionReport',
    'exportSessionReportWithFormat',
    'getOtlpConfig',
    'saveOtlpConfig',
    'flushOtlpOutbox',
    'shareDiagnostic',
    'readLicenseAsset',
    'startCommand',
    'copyToClipboard',
  ]) {
    assert.ok(jsMethods.includes(expectedMethod), `Missing @JavascriptInterface method '${expectedMethod}'`);
  }
  assert.equal(jsMethods.includes('close'), false, 'Non-@JavascriptInterface close() must not be included');

  // 2. Synthetic dexdump -a two-block fixture tests via verifyApkR8Symbols & CLI
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-e2e-ac5-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const syntheticApk = path.join(tmp, 'synthetic.apk');
  writeMinimalZipWithEntry(syntheticApk, 'classes.dex', Buffer.from('dex\n039\0synthetic', 'utf8'));

  function buildDexdumpFixture({
    omitClass = null,
    omitMethod = null,
    omitJsAnnotationOn = null,
    putFakeDecoyClassFirst = true,
  } = {}) {
    const lines = ["Processing 'classes.dex'...", "Opened 'classes.dex', DEX version '039'"];
    let classIdx = 0;

    if (putFakeDecoyClassFirst) {
      lines.push(`Class #${classIdx} annotations:`);
      lines.push("Annotations on method #1 'decoyMethod'");
      lines.push('  VISIBILITY_RUNTIME Landroid/webkit/JavascriptInterface;');
      if (omitJsAnnotationOn) {
        // Put the annotation on a decoy class to verify parser scopes annotation checks to BootHostBridge!
        lines.push(`Annotations on method #2 '${omitJsAnnotationOn}'`);
        lines.push('  VISIBILITY_RUNTIME Landroid/webkit/JavascriptInterface;');
      }
      lines.push('');
      lines.push(`Class #${classIdx}            -`);
      lines.push("  Class descriptor  : 'Ldev/koduki/kucode/DecoyBridge;'");
      lines.push('  Virtual methods   -');
      lines.push("    #0              : (in Ldev/koduki/kucode/DecoyBridge;)");
      lines.push("      name          : 'decoyMethod'");
      lines.push('');
      classIdx++;
    }

    const compNames = ['KuCodeApplication', 'MainActivity', 'KuCodeDocumentsProvider', 'ServerKeepAliveService'];
    for (const cls of compNames) {
      if (omitClass === cls) continue;
      lines.push(`Class #${classIdx}            -`);
      lines.push(`  Class descriptor  : 'Ldev/koduki/kucode/${cls};'`);
      lines.push('  Virtual methods   -');
      lines.push('');
      classIdx++;
    }

    if (omitClass !== 'BootHostBridge') {
      const keptMethods = jsMethods.filter((m) => m !== omitMethod);
      lines.push(`Class #${classIdx} annotations:`);
      keptMethods.forEach((m, idx) => {
        if (m === omitJsAnnotationOn) return;
        lines.push(`Annotations on method #${idx + 1} '${m}'`);
        lines.push('  VISIBILITY_RUNTIME Landroid/webkit/JavascriptInterface;');
      });
      lines.push('');
      lines.push(`Class #${classIdx}            -`);
      lines.push("  Class descriptor  : 'Ldev/koduki/kucode/BootHostBridge;'");
      lines.push('  Virtual methods   -');
      keptMethods.forEach((m, idx) => {
        lines.push(`    #${idx}              : (in Ldev/koduki/kucode/BootHostBridge;)`);
        lines.push(`      name          : '${m}'`);
        lines.push("      type          : '()V'");
      });
      lines.push('');
    }
    return lines.join('\n');
  }

  const fakeDexdumpOutFile = path.join(tmp, 'dexdump-output.txt');
  const fakeDexdumpBin = path.join(tmp, 'fake-dexdump');
  writeExecutable(
    fakeDexdumpBin,
    `#!/usr/bin/env bash
cat "${fakeDexdumpOutFile}"
`
  );

  // 2a. Valid two-block output passes
  fs.writeFileSync(fakeDexdumpOutFile, buildDexdumpFixture(), 'utf8');
  const passRes = await r8Mod.verifyApkR8Symbols({
    apkPath: syntheticApk,
    manifestPath: MANIFEST_PATH,
    bootBridgePath: BOOT_BRIDGE_PATH,
    dexdumpBin: fakeDexdumpBin,
  });
  if (passRes && typeof passRes === 'object' && 'ok' in passRes) {
    assert.equal(passRes.ok, true);
  }
  const cliPass = await execFileCollect(
    process.execPath,
    [VERIFY_R8_SCRIPT_PATH, '--apk', syntheticApk, '--manifest', MANIFEST_PATH, '--boot-bridge', BOOT_BRIDGE_PATH, '--dexdump', fakeDexdumpBin],
    { cwd: REPO_ROOT }
  );
  assert.equal(cliPass.status, 0, cliPass.stderr);

  // 2b. Missing Manifest class fails clearly
  fs.writeFileSync(fakeDexdumpOutFile, buildDexdumpFixture({ omitClass: 'KuCodeDocumentsProvider' }), 'utf8');
  const failManifestCli = await execFileCollect(
    process.execPath,
    [VERIFY_R8_SCRIPT_PATH, '--apk', syntheticApk, '--manifest', MANIFEST_PATH, '--boot-bridge', BOOT_BRIDGE_PATH, '--dexdump', fakeDexdumpBin],
    { cwd: REPO_ROOT }
  );
  assert.notEqual(failManifestCli.status, 0);
  assert.match(failManifestCli.stdout + failManifestCli.stderr, /KuCodeDocumentsProvider/);

  // 2c. Missing BootHostBridge class fails clearly
  fs.writeFileSync(fakeDexdumpOutFile, buildDexdumpFixture({ omitClass: 'BootHostBridge' }), 'utf8');
  const failBridgeCli = await execFileCollect(
    process.execPath,
    [VERIFY_R8_SCRIPT_PATH, '--apk', syntheticApk, '--manifest', MANIFEST_PATH, '--boot-bridge', BOOT_BRIDGE_PATH, '--dexdump', fakeDexdumpBin],
    { cwd: REPO_ROOT }
  );
  assert.notEqual(failBridgeCli.status, 0);
  assert.match(failBridgeCli.stdout + failBridgeCli.stderr, /BootHostBridge/);

  // 2d. Missing @JavascriptInterface method fails clearly
  fs.writeFileSync(fakeDexdumpOutFile, buildDexdumpFixture({ omitMethod: 'listSessions' }), 'utf8');
  const failMethodCli = await execFileCollect(
    process.execPath,
    [VERIFY_R8_SCRIPT_PATH, '--apk', syntheticApk, '--manifest', MANIFEST_PATH, '--boot-bridge', BOOT_BRIDGE_PATH, '--dexdump', fakeDexdumpBin],
    { cwd: REPO_ROOT }
  );
  assert.notEqual(failMethodCli.status, 0);
  assert.match(failMethodCli.stdout + failMethodCli.stderr, /listSessions/);

  // 2e. Stripped JavascriptInterface annotation (even when decoy class has it) fails clearly
  fs.writeFileSync(fakeDexdumpOutFile, buildDexdumpFixture({ omitJsAnnotationOn: 'listSessions' }), 'utf8');
  const failAnnotCli = await execFileCollect(
    process.execPath,
    [VERIFY_R8_SCRIPT_PATH, '--apk', syntheticApk, '--manifest', MANIFEST_PATH, '--boot-bridge', BOOT_BRIDGE_PATH, '--dexdump', fakeDexdumpBin],
    { cwd: REPO_ROOT }
  );
  assert.notEqual(failAnnotCli.status, 0);
  assert.match(failAnnotCli.stdout + failAnnotCli.stderr, /listSessions|JavascriptInterface/);

  // 3. Real mini-APK test compiled via javac + d8 + dexdump when $ANDROID_HOME tools exist
  const isHostCompatibleElf = (binPath) => {
    try {
      fs.accessSync(binPath, fs.constants.X_OK);
      if (!fs.statSync(binPath).isFile()) return false;
      const expected = { arm64: 183, x64: 62, arm: 40, ia32: 3, riscv64: 243 }[process.arch];
      if (!expected || process.platform !== 'linux') return true;
      const fd = fs.openSync(binPath, 'r');
      try {
        const hdr = Buffer.alloc(20);
        const n = fs.readSync(fd, hdr, 0, 20, 0);
        if (n >= 20 && hdr[0] === 0x7f && hdr[1] === 0x45 && hdr[2] === 0x4c && hdr[3] === 0x46) {
          return (hdr[5] !== 2 ? hdr.readUInt16LE(18) : hdr.readUInt16BE(18)) === expected;
        }
        return true;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return false;
    }
  };
  const androidHome = process.env.ANDROID_HOME;
  const androidJar = androidHome && [36, 35, 34].map((v) => path.join(androidHome, `platforms/android-${v}/android.jar`)).find((p) => fs.existsSync(p));
  const buildToolDir = androidHome && fs.existsSync(path.join(androidHome, 'build-tools'))
    ? fs.readdirSync(path.join(androidHome, 'build-tools')).sort().reverse().map((d) => path.join(androidHome, 'build-tools', d)).find((d) => fs.existsSync(path.join(d, 'd8')))
    : null;
  const hostDexdumpBin =
    (buildToolDir && isHostCompatibleElf(path.join(buildToolDir, 'dexdump')) ? path.join(buildToolDir, 'dexdump') : null) ||
    (process.env.PATH || '').split(path.delimiter).map((dir) => (dir ? path.join(dir, 'dexdump') : '')).find((p) => p && isHostCompatibleElf(p)) ||
    null;
  if (androidJar && buildToolDir && hostDexdumpBin) {
    const miniDir = path.join(tmp, 'mini-apk');
    const srcPkgDir = path.join(miniDir, 'src/dev/koduki/kucode');
    const classesDir = path.join(miniDir, 'classes');
    const dexOutDir = path.join(miniDir, 'dex');
    fs.mkdirSync(srcPkgDir, { recursive: true });
    fs.mkdirSync(classesDir, { recursive: true });
    fs.mkdirSync(dexOutDir, { recursive: true });

    const miniManifest = path.join(miniDir, 'AndroidManifest.xml');
    fs.writeFileSync(
      miniManifest,
      `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MiniApp">
    <activity android:name=".MiniActivity" />
  </application>
</manifest>\n`,
      'utf8'
    );
    const miniBootKt = path.join(miniDir, 'BootHostBridge.kt');
    fs.writeFileSync(
      miniBootKt,
      `package dev.koduki.kucode
import android.webkit.JavascriptInterface
class BootHostBridge {
  @JavascriptInterface
  fun getStatus(): String = "{}"
  @JavascriptInterface
  fun listSessions(): String = "{}"
}
`,
      'utf8'
    );

    fs.writeFileSync(path.join(srcPkgDir, 'MiniApp.java'), 'package dev.koduki.kucode; public class MiniApp {}\n', 'utf8');
    fs.writeFileSync(path.join(srcPkgDir, 'MiniActivity.java'), 'package dev.koduki.kucode; public class MiniActivity {}\n', 'utf8');
    fs.writeFileSync(
      path.join(srcPkgDir, 'BootHostBridge.java'),
      `package dev.koduki.kucode;
import android.webkit.JavascriptInterface;
public class BootHostBridge {
  @JavascriptInterface
  public String getStatus() { return "{}"; }
  @JavascriptInterface
  public String listSessions() { return "{}"; }
}
`,
      'utf8'
    );

    const javacPass = await execFileCollect('javac', [
      '-cp', androidJar,
      '-d', classesDir,
      path.join(srcPkgDir, 'MiniApp.java'),
      path.join(srcPkgDir, 'MiniActivity.java'),
      path.join(srcPkgDir, 'BootHostBridge.java'),
    ]);
    assert.equal(javacPass.status, 0, javacPass.stderr);
    const d8Pass = await execFileCollect(path.join(buildToolDir, 'd8'), [
      '--min-api', '34',
      '--output', dexOutDir,
      path.join(classesDir, 'dev/koduki/kucode/MiniApp.class'),
      path.join(classesDir, 'dev/koduki/kucode/MiniActivity.class'),
      path.join(classesDir, 'dev/koduki/kucode/BootHostBridge.class'),
    ]);
    assert.equal(d8Pass.status, 0, d8Pass.stderr);

    const realMiniApk = path.join(miniDir, 'mini-pass.apk');
    writeMinimalZipWithEntry(realMiniApk, 'classes.dex', fs.readFileSync(path.join(dexOutDir, 'classes.dex')));

    const realCliPass = await execFileCollect(
      process.execPath,
      [
        VERIFY_R8_SCRIPT_PATH,
        '--apk', realMiniApk,
        '--manifest', miniManifest,
        '--boot-bridge', miniBootKt,
        '--dexdump', hostDexdumpBin,
      ],
      { cwd: REPO_ROOT }
    );
    assert.equal(realCliPass.status, 0, `Real mini-APK verification should pass:\n${realCliPass.stdout}\n${realCliPass.stderr}`);

    // Negative real mini-APK: remove @JavascriptInterface from listSessions in compiled Java
    fs.writeFileSync(
      path.join(srcPkgDir, 'BootHostBridge.java'),
      `package dev.koduki.kucode;
import android.webkit.JavascriptInterface;
public class BootHostBridge {
  @JavascriptInterface
  public String getStatus() { return "{}"; }
  public String listSessions() { return "{}"; }
}
`,
      'utf8'
    );
    const badClassesDir = path.join(miniDir, 'bad-classes');
    const badDexDir = path.join(miniDir, 'bad-dex');
    fs.mkdirSync(badClassesDir, { recursive: true });
    fs.mkdirSync(badDexDir, { recursive: true });
    const javacFail = await execFileCollect('javac', [
      '-cp', androidJar,
      '-d', badClassesDir,
      path.join(srcPkgDir, 'MiniApp.java'),
      path.join(srcPkgDir, 'MiniActivity.java'),
      path.join(srcPkgDir, 'BootHostBridge.java'),
    ]);
    assert.equal(javacFail.status, 0, javacFail.stderr);
    const d8Fail = await execFileCollect(path.join(buildToolDir, 'd8'), [
      '--min-api', '34',
      '--output', badDexDir,
      path.join(badClassesDir, 'dev/koduki/kucode/MiniApp.class'),
      path.join(badClassesDir, 'dev/koduki/kucode/MiniActivity.class'),
      path.join(badClassesDir, 'dev/koduki/kucode/BootHostBridge.class'),
    ]);
    assert.equal(d8Fail.status, 0, d8Fail.stderr);

    const realMiniFailApk = path.join(miniDir, 'mini-fail.apk');
    writeMinimalZipWithEntry(realMiniFailApk, 'classes.dex', fs.readFileSync(path.join(badDexDir, 'classes.dex')));
    const realCliFail = await execFileCollect(
      process.execPath,
      [
        VERIFY_R8_SCRIPT_PATH,
        '--apk', realMiniFailApk,
        '--manifest', miniManifest,
        '--boot-bridge', miniBootKt,
        '--dexdump', hostDexdumpBin,
      ],
      { cwd: REPO_ROOT }
    );
    assert.notEqual(realCliFail.status, 0, 'Real mini-APK missing @JavascriptInterface on listSessions must fail');
    assert.match(realCliFail.stdout + realCliFail.stderr, /listSessions/);
  }
});

// ---------------------------------------------------------------------------
// [AC-6] Forward-Compatible >= 0.12.1 (versionCode >= 21) Parity & Truthfulness Invariant
// ---------------------------------------------------------------------------
test('[AC-6] All 6 production version targets + kucode-cli.cjs maintain >= 0.12.1 (versionCode >= 21) cross-file parity and aura-self-host-acceptance.md preserves NOT RUN', () => {
  const acceptanceDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs/aura-self-host-acceptance.md'), 'utf8');
  assert.match(acceptanceDoc, /\*\*Status:\s*NOT RUN on XREAL AURA\.\*\*/);
  const manualGatesMatch = acceptanceDoc.match(/## Manual gates\s+([\s\S]*?)(?:\n## |\n$|$)/);
  assert.ok(manualGatesMatch, 'docs/aura-self-host-acceptance.md must retain ## Manual gates');
  const rows = manualGatesMatch[1]
    .split('\n')
    .filter((l) => l.trim().startsWith('|') && !/^\|\s*Gate\s*\|/.test(l) && !/^\|\s*---/.test(l));
  assert.ok(rows.length >= 10);
  for (const row of rows) {
    assert.match(row, /\|\s*NOT RUN\s*\|\s*$/, `Manual gate must remain NOT RUN: ${row}`);
    assert.equal(/\|\s*PASS\s*\|/i.test(row), false);
  }

  // Dynamic lower-bound & cross-file parity (no hardcoded exact-release literals per repo-guards)
  const buildGradle = fs.readFileSync(path.join(REPO_ROOT, 'android/app/build.gradle.kts'), 'utf8');
  const vcMatch = buildGradle.match(/\bversionCode\s*=\s*(\d+)\b/);
  assert.ok(vcMatch, 'build.gradle.kts must define integer versionCode');
  const versionCode = Number(vcMatch[1]);
  assert.ok(versionCode >= 21, `build.gradle.kts versionCode must be >= 21, got ${versionCode}`);

  const vnMatch = buildGradle.match(/\bversionName\s*=\s*"(\d+)\.(\d+)\.(\d+)"/);
  assert.ok(vnMatch, 'build.gradle.kts must define semver versionName');
  const parsedSemver = [Number(vnMatch[1]), Number(vnMatch[2]), Number(vnMatch[3])];
  const versionName = parsedSemver.join('.');
  assert.ok(
    compareSemver(parsedSemver, [0, 12, 1]) >= 0,
    `build.gradle.kts versionName must be >= 0.12.1, got ${versionName}`
  );

  const escapedVersion = versionName.replace(/\./g, '\\.');

  const posixKt = fs.readFileSync(path.join(REPO_ROOT, 'android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt'), 'utf8');
  assert.match(
    posixKt,
    new RegExp(`const val RUNTIME_VERSION\\s*=\\s*"${escapedVersion}-debian12-openvscode-[^"]+"`),
    `PosixRuntimeConfig.RUNTIME_VERSION must match "${versionName}-debian12-openvscode-*"`
  );

  const toolsPkg = JSON.parse(fs.readFileSync(path.join(TOOLS_DIR, 'package.json'), 'utf8'));
  assert.equal(toolsPkg.version, versionName, `kucode-tools/package.json version must match ${versionName}`);

  const extensionJs = fs.readFileSync(path.join(TOOLS_DIR, 'extension.js'), 'utf8');
  assert.match(
    extensionJs,
    new RegExp(`EXTENSION_VERSION\\s*=\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/extension.js EXTENSION_VERSION must match '${versionName}'`
  );
  assert.match(
    extensionJs,
    new RegExp(`extensionVersion\\s*:\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/extension.js extensionVersion option must match '${versionName}'`
  );

  const acpWebviewJs = fs.readFileSync(path.join(TOOLS_DIR, 'acp-webview.js'), 'utf8');
  assert.match(
    acpWebviewJs,
    new RegExp(`this\\.extensionVersion\\s*=\\s*(?:\\(\\s*options\\s*&&\\s*options\\.extensionVersion\\s*\\)|options\\.extensionVersion)\\s*\\|\\|\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/acp-webview.js extensionVersion fallback must match '${versionName}'`
  );

  const acpClientJs = fs.readFileSync(path.join(TOOLS_DIR, 'acp-client.js'), 'utf8');
  assert.match(
    acpClientJs,
    new RegExp(`this\\.clientVersion\\s*=\\s*(?:\\(\\s*options\\s*&&\\s*options\\.clientVersion\\s*\\)|options\\.clientVersion)\\s*\\|\\|\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/acp-client.js clientVersion fallback must match '${versionName}'`
  );

  const cliSrc = fs.readFileSync(CLI_PATH, 'utf8');
  assert.match(
    cliSrc,
    new RegExp(`['"]KuCode-Doctor/${escapedVersion}['"]`),
    `kucode-cli.cjs User-Agent must match 'KuCode-Doctor/${versionName}'`
  );
});
