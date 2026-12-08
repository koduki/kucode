#!/usr/bin/env bash
# Native ARM64 bundled runtime E2E verification script (ubuntu-24.04-arm).
# Materializes runtime-assets.lock.json, stages the Debian ARM64 rootfs +
# openvscode-server + built-in extensions + kucode CLI, boots the loopback CI
# host bridge, and exercises OpenVSCode, kucode doctor --network --json,
# aura-real-device-verify.sh (preflight,observability), and otlp-triage.mjs
# inside an isolated bubblewrap (bwrap) guest container.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

usage() {
  cat <<'EOF'
Usage: bash scripts/ci-arm64-runtime-e2e.sh [options]

Options:
  -h, --help    Show this help message

Runs native ARM64 bundled runtime E2E checks inside bubblewrap (bwrap).
Exits 2 (NOT RUN) when invoked on a non-ARM64 host.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

ARCH="$(uname -m)"
if [[ "$ARCH" != "aarch64" && "$ARCH" != "arm64" ]]; then
  echo "[ci-arm64-e2e] NOT RUN: Native ARM64 Linux host (aarch64/arm64) required (detected: $ARCH)."
  exit 2
fi

LOCK_FILE="$ROOT/runtime-assets.lock.json"
if [[ ! -f "$LOCK_FILE" ]]; then
  echo "ERROR: $LOCK_FILE not found." >&2
  exit 1
fi

WORK_DIR=""
BRIDGE_PID=""
cleanup() {
  local rc=$?
  if [[ -n "${BRIDGE_PID:-}" ]]; then
    kill "$BRIDGE_PID" 2>/dev/null || true
    wait "$BRIDGE_PID" 2>/dev/null || true
  fi
  if [[ -n "${WORK_DIR:-}" && -d "$WORK_DIR" ]]; then
    rm -rf "$WORK_DIR" 2>/dev/null || sudo rm -rf "$WORK_DIR" 2>/dev/null || true
  fi
  exit "$rc"
}
trap cleanup EXIT

echo "[ci-arm64-e2e] 1/4 Materializing and verifying runtime-assets.lock.json..."
(cd "$ROOT" && python3 scripts/runtime-assets.py fetch --lock "$LOCK_FILE")
(cd "$ROOT" && python3 scripts/runtime-assets.py verify --lock "$LOCK_FILE")

ROOTFS_TGZ="$ROOT/android/app/src/main/assets/runtime/debian-arm64-rootfs.tgz"
OPENVSCODE_TGZ="$ROOT/android/app/src/main/assets/runtime/openvscode-server-linux-arm64.tgz"
if [[ ! -f "$ROOTFS_TGZ" || ! -f "$OPENVSCODE_TGZ" ]]; then
  echo "ERROR: Materialized runtime archives missing under android/app/src/main/assets/runtime/" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d "${RUNNER_TEMP:-/tmp}/kucode-arm64-e2e.XXXXXX")"
ROOTFS="$WORK_DIR/rootfs"
OPENVSCODE="$WORK_DIR/openvscode"
HOME_DIR="$WORK_DIR/home"
REPO_COPY="$WORK_DIR/workspace"
DIAG_DIR="$WORK_DIR/diagnostics"
EXT_DIR="$WORK_DIR/extensions"
VSCODE_DATA="$WORK_DIR/vscode-data"

mkdir -p \
  "$ROOTFS" \
  "$OPENVSCODE" \
  "$HOME_DIR/.local/bin" \
  "$REPO_COPY" \
  "$DIAG_DIR" \
  "$EXT_DIR" \
  "$VSCODE_DATA/user/Machine"

echo "[ci-arm64-e2e] 2/4 Staging Debian ARM64 rootfs, OpenVSCode, extensions, and kucode CLI..."
tar -xzf "$ROOTFS_TGZ" -C "$ROOTFS"
tar -xzf "$OPENVSCODE_TGZ" -C "$OPENVSCODE" --strip-components=1

mkdir -p \
  "$ROOTFS/opt/openvscode-server" \
  "$ROOTFS/opt/kucode-extensions" \
  "$ROOTFS/workspace" \
  "$ROOTFS/root" \
  "$ROOTFS/var/log/kucode" \
  "$ROOTFS/var/lib/kucode-vscode" \
  "$ROOTFS/usr/lib/jvm/default-java" \
  "$ROOTFS/usr/local/bin" \
  "$ROOTFS/usr/local/lib" \
  "$ROOTFS/etc/profile.d" \
  "$ROOTFS/etc/ssl/certs" \
  "$ROOTFS/dev/shm" \
  "$ROOTFS/tmp" \
  "$ROOTFS/proc"
chmod 1777 "$ROOTFS/tmp" "$ROOTFS/dev/shm"

cp -R "$ROOT/android/app/src/main/assets/kucode-tools" "$EXT_DIR/kucode-tools"
cp -R "$ROOT/android/app/src/main/assets/kucode-android" "$EXT_DIR/kucode-android"

cp "$ROOT/android/app/src/main/assets/kucode-cli.cjs" "$ROOTFS/usr/local/bin/kucode"
chmod 0755 "$ROOTFS/usr/local/bin/kucode"
ln -sf /opt/openvscode-server/node "$ROOTFS/usr/local/bin/node"

cat > "$ROOTFS/etc/profile.d/kucode-env.sh" <<'EOF'
# KuCode CI guest PATH & JAVA_HOME configuration
export HOME="${HOME:-/root}"
if [ -d /usr/lib/jvm/default-java ] && [ -x /usr/lib/jvm/default-java/bin/java ]; then
  export JAVA_HOME="${JAVA_HOME:-/usr/lib/jvm/default-java}"
  case ":$PATH:" in
    *":$JAVA_HOME/bin:"*) ;;
    *) export PATH="$JAVA_HOME/bin:$PATH" ;;
  esac
fi
_kucode_new_path="$HOME/.local/bin"
_kucode_old_ifs="$IFS"
IFS=:
for _kucode_p in $PATH; do
  if [ -n "$_kucode_p" ] && [ "$_kucode_p" != "$HOME/.local/bin" ]; then
    _kucode_new_path="$_kucode_new_path:$_kucode_p"
  fi
done
IFS="$_kucode_old_ifs"
export PATH="$_kucode_new_path"
unset _kucode_new_path _kucode_old_ifs _kucode_p
EOF
chmod 0644 "$ROOTFS/etc/profile.d/kucode-env.sh"

touch "$ROOTFS/etc/bash.bashrc"
if ! grep -q '/etc/profile.d/kucode-env.sh' "$ROOTFS/etc/bash.bashrc" 2>/dev/null; then
  cat >> "$ROOTFS/etc/bash.bashrc" <<'EOF'
if [ -r /etc/profile.d/kucode-env.sh ]; then
  . /etc/profile.d/kucode-env.sh
fi
EOF
fi

cat > "$HOME_DIR/.bashrc" <<'EOF'
if [ -r /etc/profile.d/kucode-env.sh ]; then
  . /etc/profile.d/kucode-env.sh
fi
EOF
cat > "$HOME_DIR/.profile" <<'EOF'
if [ -n "${BASH_VERSION:-}" ] && [ -f "$HOME/.bashrc" ]; then
  . "$HOME/.bashrc"
elif [ -r /etc/profile.d/kucode-env.sh ]; then
  . /etc/profile.d/kucode-env.sh
fi
EOF

CA_BUNDLE="$(readlink -f /etc/ssl/certs/ca-certificates.crt)"
if [[ ! -f "$CA_BUNDLE" ]]; then
  echo "ERROR: Host CA bundle missing at /etc/ssl/certs/ca-certificates.crt" >&2
  exit 1
fi
rm -f "$ROOTFS/etc/ssl/certs/ca-certificates.crt"
touch "$ROOTFS/etc/ssl/certs/ca-certificates.crt"

rm -f "$ROOTFS/etc/resolv.conf"
if [[ -r /etc/resolv.conf ]] && grep -qE '^\s*nameserver\s+' /etc/resolv.conf 2>/dev/null; then
  cp -L /etc/resolv.conf "$ROOTFS/etc/resolv.conf"
else
  printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n' > "$ROOTFS/etc/resolv.conf"
fi

if [[ ! -f "$ROOTFS/etc/hosts" ]] || ! grep -q 'localhost' "$ROOTFS/etc/hosts" 2>/dev/null; then
  printf '127.0.0.1 localhost\n::1 localhost\n' >> "$ROOTFS/etc/hosts"
fi

HOST_JAVA_HOME="${JAVA_HOME:-}"
if [[ -z "$HOST_JAVA_HOME" || ! -x "$HOST_JAVA_HOME/bin/java" ]]; then
  java_bin="$(command -v javac || command -v java || true)"
  if [[ -n "$java_bin" ]]; then
    HOST_JAVA_HOME="$(dirname "$(dirname "$(readlink -f "$java_bin")")")"
  fi
fi
if [[ -z "$HOST_JAVA_HOME" || ! -x "$HOST_JAVA_HOME/bin/java" ]]; then
  echo "ERROR: ARM64 JAVA_HOME not found on host" >&2
  exit 1
fi

tar -C "$ROOT" \
  --exclude='./android/.gradle' \
  --exclude='./android/app/build' \
  --exclude='./android/build' \
  --exclude='./android/app/src/main/assets/runtime' \
  --exclude='./android/app/src/main/jniLibs' \
  -cf - . | tar -C "$REPO_COPY" -xf -

echo "[ci-arm64-e2e] 3/4 Starting loopback CI Host Bridge via ARM64 Node..."
BRIDGE_TOKEN_FILE="$WORK_DIR/bridge.token"
BRIDGE_READY_FILE="$WORK_DIR/bridge.ready"
BRIDGE_LOG="$WORK_DIR/bridge.log"
BUILD_SHA="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo ci)"

"$OPENVSCODE/node" "$ROOT/scripts/ci-host-bridge.mjs" \
  --port 0 \
  --token-file "$BRIDGE_TOKEN_FILE" \
  --ready-file "$BRIDGE_READY_FILE" \
  --workspace-dir "$REPO_COPY" \
  --build-sha "$BUILD_SHA" \
  >"$BRIDGE_LOG" 2>&1 &
BRIDGE_PID=$!

for _ in $(seq 1 100); do
  if [[ -s "$BRIDGE_READY_FILE" && -s "$BRIDGE_TOKEN_FILE" ]]; then
    break
  fi
  if ! kill -0 "$BRIDGE_PID" 2>/dev/null; then
    cat "$BRIDGE_LOG" >&2 || true
    echo "ERROR: scripts/ci-host-bridge.mjs exited unexpectedly" >&2
    exit 1
  fi
  sleep 0.1
done
if [[ ! -s "$BRIDGE_READY_FILE" || ! -s "$BRIDGE_TOKEN_FILE" ]]; then
  cat "$BRIDGE_LOG" >&2 || true
  echo "ERROR: scripts/ci-host-bridge.mjs failed to become ready" >&2
  exit 1
fi

BRIDGE_PORT="$(tr -d '[:space:]' < "$BRIDGE_READY_FILE")"
BRIDGE_TOKEN="$(tr -d '[:space:]' < "$BRIDGE_TOKEN_FILE")"

if ! command -v bwrap >/dev/null 2>&1; then
  echo "[ci-arm64-e2e] Installing bubblewrap..."
  sudo apt-get update
  sudo apt-get install -y bubblewrap
fi

cat > "$ROOTFS/usr/local/lib/kucode-guest-e2e.sh" <<'GUEST_EOF'
#!/usr/bin/env bash
set -euo pipefail

echo "[guest-e2e] (a) Booting ARM64 openvscode-server with kucode-tools & kucode-android..."
mkdir -p /var/lib/kucode-vscode/user/Machine /root/.local/bin
printf '{"chat.disableAIFeatures":true,"security.workspace.trust.enabled":true}\n' > /var/lib/kucode-vscode/user/Machine/settings.json
printf 'kucode-ci-arm64-token\n' > /var/lib/kucode-vscode/.editor-token

/opt/openvscode-server/bin/openvscode-server \
  --host 127.0.0.1 \
  --port 19877 \
  --connection-token-file /var/lib/kucode-vscode/.editor-token \
  --accept-server-license-terms \
  --telemetry-level off \
  --without-browser-env-var \
  --default-folder /workspace \
  --server-data-dir /var/lib/kucode-vscode \
  --user-data-dir /var/lib/kucode-vscode/user \
  --extensions-dir /opt/kucode-extensions \
  >/tmp/openvscode-stdout.log 2>&1 &
OVS_PID=$!

if ! /opt/openvscode-server/node -e '
  const fs = require("node:fs");
  const http = require("node:http");
  const path = require("node:path");
  function httpGetStatus(reqPath, cookie) {
    return new Promise((resolve) => {
      const headers = cookie ? { Cookie: cookie } : {};
      const req = http.get(
        { host: "127.0.0.1", port: 19877, path: reqPath, headers, timeout: 1500 },
        (res) => { res.resume(); resolve(res.statusCode || 0); }
      );
      req.on("timeout", () => { req.destroy(); resolve(0); });
      req.on("error", () => resolve(0));
    });
  }
  function hasRemoteAgentLog(dir) {
    if (!fs.existsSync(dir)) return false;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory() && hasRemoteAgentLog(full)) return true;
      if (ent.isFile() && ent.name === "remoteagent.log") return true;
    }
    return false;
  }
  (async () => {
    let lastState = {};
    let httpAndLogPolls = 0;
    for (let i = 0; i < 60; i += 1) {
      const unauth = await httpGetStatus("/", "");
      const tkn = await httpGetStatus("/?tkn=kucode-ci-arm64-token", "");
      const authed = await httpGetStatus("/", "vscode-tkn=kucode-ci-arm64-token");
      const hasLog = hasRemoteAgentLog("/var/lib/kucode-vscode/user/logs");
      const stdout = fs.existsSync("/tmp/openvscode-stdout.log")
        ? fs.readFileSync("/tmp/openvscode-stdout.log", "utf8")
        : "";
      const extInit = stdout.includes("Completed initializing default profile extensions");
      const httpOk = unauth === 403 && (tkn === 200 || tkn === 302) && authed === 200;
      lastState = { unauth, tkn, authed, hasLog, extInit };
      if (httpOk && hasLog) {
        httpAndLogPolls += 1;
        if (extInit || httpAndLogPolls >= 4) process.exit(0);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    console.error("Readiness timeout lastState:", JSON.stringify(lastState));
    process.exit(1);
  })();
'; then
  cat /tmp/openvscode-stdout.log >&2 || true
  kill "$OVS_PID" 2>/dev/null || true
  wait "$OVS_PID" 2>/dev/null || true
  echo "ERROR: ARM64 openvscode-server failed HTTP readiness check" >&2
  exit 1
fi

kill "$OVS_PID" 2>/dev/null || true
wait "$OVS_PID" 2>/dev/null || true

if ! find /var/lib/kucode-vscode/user/logs -name 'remoteagent.log' | grep -q 'remoteagent.log'; then
  cat /tmp/openvscode-stdout.log >&2 || true
  echo "ERROR: remoteagent.log was not created by ARM64 openvscode-server" >&2
  exit 1
fi

/opt/openvscode-server/node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const logs = ["/tmp/openvscode-stdout.log"];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(".log")) logs.push(full);
    }
  }
  walk("/var/lib/kucode-vscode/user/logs");
  const errRe = /(Activating extension .* failed|Manifest.*(?:invalid|error)|Extension.*activation.*failed|Cannot read.*package\.json|kucode-(?:tools|android).*(?:SyntaxError|Cannot find module|Error:|failed))/i;
  const bad = [];
  for (const f of logs) {
    if (!fs.existsSync(f)) continue;
    const text = fs.readFileSync(f, "utf8");
    for (const line of text.split(/\r?\n/)) {
      if (errRe.test(line)) bad.push(`${f}: ${line}`);
    }
  }
  if (bad.length > 0) {
    console.error("Extension activation/manifest errors detected:\n" + bad.join("\n"));
    process.exit(1);
  }
'

echo "[guest-e2e] (b) Running kucode doctor --network --json..."
kucode doctor --network --json > /tmp/doctor.json
/opt/openvscode-server/node -e '
  const fs = require("node:fs");
  const report = JSON.parse(fs.readFileSync("/tmp/doctor.json", "utf8"));
  if (report.version !== 1 || report.ok !== true || report.summary.fail !== 0 || report.summary.notRun !== 0) {
    console.error("kucode doctor summary failed:", JSON.stringify(report, null, 2));
    process.exit(1);
  }
  const required = ["sdk-abi", "runtime-binaries", "pty", "watcher", "bind-mounts", "system-ca", "host-bridge", "network-ca"];
  for (const id of required) {
    const chk = (report.checks || []).find((c) => c.id === id);
    if (!chk || chk.status !== "PASS") {
      console.error(`Expected check ${id} PASS, got:`, chk);
      process.exit(1);
    }
  }
  console.log("[guest-e2e] kucode doctor --network: all 8 checks PASS");
'

echo "[guest-e2e] (c) Running aura-real-device-verify.sh (preflight,observability) & otlp-triage.mjs..."
bash /workspace/scripts/aura-real-device-verify.sh --phase preflight,observability --out /tmp/aura-ci-verify

kucode logs export latest /tmp/session-otlp.json --otlp --full
node /workspace/scripts/otlp-triage.mjs /tmp/aura-ci-verify/flight-recorder-latest-ai.md > /tmp/triage-ai.json
node /workspace/scripts/otlp-triage.mjs /tmp/session-otlp.json > /tmp/triage-otlp.json

/opt/openvscode-server/node -e '
  const fs = require("node:fs");
  const results = JSON.parse(fs.readFileSync("/tmp/aura-ci-verify/results.json", "utf8"));
  for (const id of ["env-arch", "kucode-capabilities", "sdk-doctor", "shell-path-parity", "flight-recorder-export"]) {
    const chk = (results.checks || []).find((c) => c.id === id);
    if (!chk || chk.status !== "PASS") {
      console.error(`Expected ${id} PASS in results.json, got:`, chk);
      process.exit(1);
    }
    if (id === "flight-recorder-export" && !/buildSpanOrEvent=yes/.test(chk.detail || "")) {
      console.error("Expected buildSpanOrEvent=yes in flight-recorder-export detail:", chk.detail);
      process.exit(1);
    }
  }
  for (const gate of results.manualGates || []) {
    if (gate.status !== "NOT RUN") {
      console.error("Manual gate must stay NOT RUN:", gate);
      process.exit(1);
    }
  }

  const aiTriage = JSON.parse(fs.readFileSync("/tmp/triage-ai.json", "utf8"));
  if (aiTriage.untrustedData !== true || aiTriage.readOnly !== true || aiTriage.abnormal !== false) {
    console.error("Unexpected AI triage output:", aiTriage);
    process.exit(1);
  }
  if (!(aiTriage.spanSummaryRows || []).some((r) => r.includes("kucode.doctor"))) {
    console.error("Expected kucode.doctor span in AI triage spanSummaryRows:", aiTriage.spanSummaryRows);
    process.exit(1);
  }

  const otlpRaw = fs.readFileSync("/tmp/session-otlp.json", "utf8");
  const otlpObj = JSON.parse(otlpRaw);
  const otlpTriage = JSON.parse(fs.readFileSync("/tmp/triage-otlp.json", "utf8"));
  if (otlpTriage.untrustedData !== true || otlpTriage.readOnly !== true || otlpTriage.abnormal !== false) {
    console.error("Unexpected OTLP triage output:", otlpTriage);
    process.exit(1);
  }
  const hasDoctorSpan = (otlpObj.resourceSpans || []).some((rs) =>
    (rs.scopeSpans || []).some((ss) =>
      (ss.spans || []).some((sp) => sp.name === "kucode.doctor")
    )
  );
  if (!hasDoctorSpan || (otlpTriage.spansSummary?.total || 0) < 2) {
    console.error("Expected kucode.doctor span in OTLP bundle:", otlpTriage);
    process.exit(1);
  }

  const adminToken = process.env.KUCODE_ADMIN_TOKEN || "";
  const filesToCheck = [
    "/tmp/aura-ci-verify/flight-recorder-latest-ai.md",
    "/tmp/aura-ci-verify/results.json",
    "/tmp/session-otlp.json",
    "/tmp/triage-ai.json",
    "/tmp/triage-otlp.json",
  ];
  for (const f of filesToCheck) {
    const content = fs.readFileSync(f, "utf8");
    if (adminToken && content.includes(adminToken)) {
      console.error(`Admin token leaked in ${f}`);
      process.exit(1);
    }
  }
  console.log("[guest-e2e] aura-real-device-verify + otlp-triage.mjs verified cleanly");
'
GUEST_EOF
chmod 0755 "$ROOTFS/usr/local/lib/kucode-guest-e2e.sh"

echo "[ci-arm64-e2e] 4/4 Running isolated ARM64 guest verification inside sudo bwrap..."
sudo bwrap \
  --die-with-parent \
  --clearenv \
  --bind "$ROOTFS" / \
  --ro-bind "$OPENVSCODE" /opt/openvscode-server \
  --bind "$HOME_DIR" /root \
  --bind "$REPO_COPY" /workspace \
  --bind "$DIAG_DIR" /var/log/kucode \
  --bind "$EXT_DIR" /opt/kucode-extensions \
  --bind "$VSCODE_DATA" /var/lib/kucode-vscode \
  --proc /proc \
  --dev /dev \
  --tmpfs /dev/shm \
  --tmpfs /tmp \
  --ro-bind "$CA_BUNDLE" /etc/ssl/certs/ca-certificates.crt \
  --ro-bind "$HOST_JAVA_HOME" /usr/lib/jvm/default-java \
  --chdir /workspace \
  --setenv HOME /root \
  --setenv USER root \
  --setenv TERM xterm-256color \
  --setenv LANG C.UTF-8 \
  --setenv LC_ALL C.UTF-8 \
  --setenv JAVA_HOME /usr/lib/jvm/default-java \
  --setenv PATH "/root/.local/bin:/usr/lib/jvm/default-java/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  --setenv SSL_CERT_FILE /etc/ssl/certs/ca-certificates.crt \
  --setenv SSL_CERT_DIR /etc/ssl/certs \
  --setenv CURL_CA_BUNDLE /etc/ssl/certs/ca-certificates.crt \
  --setenv KUCODE_NETWORK_URLS "https://deb.debian.org/,https://github.com/robots.txt" \
  --setenv KUCODE_ADMIN_PORT "$BRIDGE_PORT" \
  --setenv KUCODE_ADMIN_TOKEN "$BRIDGE_TOKEN" \
  /bin/bash /usr/local/lib/kucode-guest-e2e.sh

echo "[ci-arm64-e2e] PASS: Native ARM64 bundled runtime E2E verified."
