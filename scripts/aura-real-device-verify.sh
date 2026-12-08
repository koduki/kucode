#!/usr/bin/env bash
# Modular, truthful real-device verification harness for XREAL AURA (Epic #17, #18-#27).
# Run inside KuCode's PRoot Debian ARM64 environment (terminal or ACP chat).
#
# Guarantees:
# - Never installs or downloads unreviewed third-party SDK binaries automatically.
# - Never uninstalls, clears, or targets Stable KuCode (dev.koduki.kucode).
# - Never logs KUCODE_ADMIN_TOKEN or connection tokens.
# - Truthfulness invariant (spec.md §5.5): unexecuted checks and all manual XR gates
#   are explicitly recorded as NOT RUN in SUMMARY.md and results.json.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
REPORT_SCRIPT="$ROOT/scripts/aura-verify-report.mjs"

PHASES="all"
OUT_DIR=""
CREATE_SENTINELS=false
VERIFY_SENTINELS=false
INTERACTIVE_INSTALL=false
CONFIRM_FILES_INSTALL=false
SKIP_GRADLE=false
EXPLICIT_AAPT2="${KUCODE_AAPT2:-}"
SENTINEL_MANIFEST="${KUCODE_SENTINEL_MANIFEST:-$HOME/.kucode-accept-sentinel-manifest.json}"
FILES_INSTALL_HANDOFF="${KUCODE_FILES_INSTALL_HANDOFF:-$HOME/.kucode-files-install-handoff.json}"
BUILD_GRADLE_FAILED=false
PRIOR_GRADLE_FAILED=false

usage() {
  cat <<'EOF'
Usage: bash scripts/aura-real-device-verify.sh [options]

Options:
  --phase <list>          Comma-separated phases or 'all' (default: all)
                          Phases: preflight,persistence,build,bridge,languages,observability,arm64-probe
                          (Note: arm64-probe is opt-in only and excluded from default 'all')
  --out <dir>             Output evidence directory
                          (default: $HOME/kucode-self-host-evidence/verify-<UTC>)
  --create-sentinels      Create persistence sentinel files before an APK update (#19)
  --verify-sentinels      Verify existing persistence sentinel files after an APK update (#19)
  --interactive-install   Run interactive Dev APK install + confirmation/Files-app handoff + launch (#22)
  --confirm-files-install Confirm manual Files-app installation completed (2nd step for non-TTY v0.10.6+ runs)
  --skip-gradle           Skip Gradle unit/medium/release tests & assembleDebug (marks NOT RUN)
  --aapt2 <path>          Explicit native aarch64 aapt2 binary path (overrides auto-detection)
  -h, --help              Show this help message

Examples:
  # 1. Before upgrading KuCode Stable APK (records persistence sentinels for #19):
  bash scripts/aura-real-device-verify.sh --phase preflight,persistence --create-sentinels

  # 2. After upgrading KuCode (verifies persistence + full automated suite):
  bash scripts/aura-real-device-verify.sh --verify-sentinels

  # 3. Interactive Dev APK install/launch (TTY confirms install; v0.10.6+ delegates to Android Files):
  bash scripts/aura-real-device-verify.sh --phase bridge --interactive-install

  # 4. Non-TTY (e.g. ACP chat) v0.10.6+ Files-app confirmation step after installing in Android Files:
  bash scripts/aura-real-device-verify.sh --phase bridge --interactive-install --confirm-files-install

  # 5. Standalone minimal ARM64 SDK build/signature/16KB-alignment probe (SH-01):
  bash scripts/aura-real-device-verify.sh --phase arm64-probe
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --phase)
      [[ $# -ge 2 ]] || { echo "ERROR: --phase requires a value" >&2; exit 1; }
      PHASES="$2"
      shift 2
      ;;
    --phase=*)
      PHASES="${1#*=}"
      shift
      ;;
    --out)
      [[ $# -ge 2 ]] || { echo "ERROR: --out requires a value" >&2; exit 1; }
      OUT_DIR="$2"
      shift 2
      ;;
    --out=*)
      OUT_DIR="${1#*=}"
      shift
      ;;
    --create-sentinels)
      CREATE_SENTINELS=true
      shift
      ;;
    --verify-sentinels)
      VERIFY_SENTINELS=true
      shift
      ;;
    --interactive-install)
      INTERACTIVE_INSTALL=true
      shift
      ;;
    --confirm-files-install)
      CONFIRM_FILES_INSTALL=true
      shift
      ;;
    --skip-gradle)
      SKIP_GRADLE=true
      shift
      ;;
    --aapt2)
      [[ $# -ge 2 ]] || { echo "ERROR: --aapt2 requires a value" >&2; exit 1; }
      EXPLICIT_AAPT2="$2"
      shift 2
      ;;
    --aapt2=*)
      EXPLICIT_AAPT2="${1#*=}"
      shift
      ;;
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

if [[ "$CREATE_SENTINELS" == true && "$VERIFY_SENTINELS" == true ]]; then
  echo "ERROR: --create-sentinels and --verify-sentinels are mutually exclusive." >&2
  exit 1
fi

if [[ "$CONFIRM_FILES_INSTALL" == true && "$INTERACTIVE_INSTALL" != true ]]; then
  echo "ERROR: --confirm-files-install requires --interactive-install." >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node is required to run aura-real-device-verify.sh" >&2
  exit 2
fi

if [[ -z "$OUT_DIR" ]]; then
  OUT_DIR="$HOME/kucode-self-host-evidence/verify-$(date -u +%Y%m%dT%H%M%SZ)"
fi
OUT_DIR="$(node -e 'const path=require("node:path"); console.log(path.resolve(process.argv[1]));' "$OUT_DIR")"
mkdir -p "$OUT_DIR/logs" "$OUT_DIR/junit-highlights"

RESULTS_JSONL="$OUT_DIR/results.jsonl"
if [[ -f "$RESULTS_JSONL" ]]; then
  if ! node -e '
    const fs = require("node:fs");
    let failPending = false;
    for (const line of fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const rec = JSON.parse(t);
        if (rec && rec.id === "gradle-build-and-tests") {
          const st = String(rec.status || "").trim().toUpperCase();
          if (st === "FAIL") failPending = true;
          else if (st === "PASS") failPending = false;
        }
      } catch {}
    }
    process.exit(failPending ? 1 : 0);
  ' "$RESULTS_JSONL" 2>/dev/null; then
    PRIOR_GRADLE_FAILED=true
  fi
fi
: > "$RESULTS_JSONL"

OVERALL_FAILED=0

phase_enabled() {
  local target="$1"
  if [[ "$PHASES" == "all" ]]; then
    [[ "$target" != "arm64-probe" ]]
    return $?
  fi
  case ",$PHASES," in
    *",$target,"*) return 0 ;;
    *) return 1 ;;
  esac
}

record_check() {
  local id="$1"
  local phase="$2"
  local issues_csv="$3"
  local status="$4"
  local duration="$5"
  local detail="$6"
  if [[ "$status" == "FAIL" ]]; then
    OVERALL_FAILED=1
  fi
  node -e '
    const fs = require("node:fs");
    const [file, id, phase, issuesCsv, status, duration, detail] = process.argv.slice(1);
    const issues = issuesCsv ? issuesCsv.split(",").map(Number).filter(Number.isFinite) : [];
    const rec = { id, phase, issues, status, durationSec: Number(duration) || 0, detail };
    fs.appendFileSync(file, JSON.stringify(rec) + "\n", "utf8");
  ' "$RESULTS_JSONL" "$id" "$phase" "$issues_csv" "$status" "$duration" "$detail"
  printf '[aura-verify] [%-7s] %-28s (%ss) %s\n' "$status" "$id" "$duration" "$detail"
}

write_meta() {
  local arch="$1"
  local kernel="$2"
  local head_sha="$3"
  node -e '
    const fs = require("node:fs");
    const [file, arch, kernel, gitHead, phasesRequested] = process.argv.slice(1);
    fs.writeFileSync(file, JSON.stringify({ arch, kernel, gitHead, phasesRequested }, null, 2) + "\n", "utf8");
  ' "$OUT_DIR/meta.json" "$arch" "$kernel" "$head_sha" "$PHASES"
}

is_aarch64_elf() {
  local bin="$1"
  [[ -n "$bin" && -x "$bin" && -f "$bin" ]] || return 1
  node -e '
    const fs = require("node:fs");
    try {
      const real = fs.realpathSync(process.argv[1]);
      const fd = fs.openSync(real, "r");
      try {
        const h = Buffer.alloc(20);
        const n = fs.readSync(fd, h, 0, 20, 0);
        if (n === 20 && h[0] === 0x7f && h[1] === 69 && h[2] === 76 && h[3] === 70 && h[4] === 2 && h[5] === 1 && h.readUInt16LE(18) === 183) {
          process.exit(0);
        }
      } finally { fs.closeSync(fd); }
    } catch {}
    process.exit(1);
  ' "$bin"
}

find_native_build_tool() {
  local tool_name="$1"
  local sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
  [[ -d "$sdk/build-tools" ]] || return 1
  local candidate
  while IFS= read -r candidate; do
    if is_aarch64_elf "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done < <(find "$sdk/build-tools" -maxdepth 2 -type f -name "$tool_name" 2>/dev/null | sort -rV)
  return 1
}

ARCH="$(uname -m)"
KERNEL="$(uname -srm)"
GIT_HEAD="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
write_meta "$ARCH" "$KERNEL" "$GIT_HEAD"

echo "[aura-verify] Evidence directory: $OUT_DIR"
echo "[aura-verify] Host: $KERNEL | HEAD: $GIT_HEAD | Phases: $PHASES"

if [[ "$ARCH" != "aarch64" && "$ARCH" != "arm64" ]]; then
  record_check "env-arch" "preflight" "17,18,27" "NOT RUN" 0 "Native ARM64 XREAL AURA required (detected $ARCH)"
  if phase_enabled "arm64-probe"; then
    record_check "arm64-probe" "arm64-probe" "18" "NOT RUN" 0 "Native ARM64 XREAL AURA required (detected $ARCH)"
  fi
  node "$REPORT_SCRIPT" "$OUT_DIR"
  echo "[aura-verify] NOT RUN: Physical XREAL AURA ARM64 environment required (detected $ARCH)."
  exit 2
fi

record_check "env-arch" "preflight" "17,18,27" "PASS" 0 "Running on $KERNEL"

# ---------------------------------------------------------------------------
# Phase 1: preflight (#18, #21, #22)
# ---------------------------------------------------------------------------
CAN_INSTALL="false"
INSTALL_MODE="unknown"
if phase_enabled "preflight"; then
  # 1a. kucode android capabilities
  t0="$SECONDS"
  if command -v kucode >/dev/null 2>&1; then
    if kucode android capabilities > "$OUT_DIR/android-capabilities.json" 2>"$OUT_DIR/logs/capabilities.err"; then
      cap_summary="$(node -e '
        const fs = require("node:fs");
        const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        if (c.version !== 1) process.exit(1);
        const mode = c.installMode || (c.canInstall ? "package_installer" : "unknown");
        console.log(`pkg=${c.packageName} installMode=${mode} canInstall=${c.canInstall} notifications=${c.notifications}`);
      ' "$OUT_DIR/android-capabilities.json" 2>/dev/null)"
      if [[ -n "$cap_summary" ]]; then
        CAN_INSTALL="$(node -e 'const c=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); console.log(c.canInstall===true?"true":"false");' "$OUT_DIR/android-capabilities.json")"
        INSTALL_MODE="$(node -e 'const c=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); console.log(c.installMode||(c.canInstall===true?"package_installer":"unknown"));' "$OUT_DIR/android-capabilities.json")"
        record_check "kucode-capabilities" "preflight" "17,22,24,27" "PASS" "$((SECONDS - t0))" "$cap_summary"
      else
        record_check "kucode-capabilities" "preflight" "17,22,24,27" "FAIL" "$((SECONDS - t0))" "Invalid capabilities JSON (see logs/capabilities.err)"
      fi
    else
      record_check "kucode-capabilities" "preflight" "17,22,24,27" "FAIL" "$((SECONDS - t0))" "kucode android capabilities failed (host bridge unavailable?)"
    fi
  else
    record_check "kucode-capabilities" "preflight" "17,22,24,27" "NOT RUN" 0 "kucode CLI not found on PATH"
  fi

  # 1b. kucode sdk doctor
  t0="$SECONDS"
  if command -v kucode >/dev/null 2>&1; then
    doc_rc=0
    kucode sdk doctor > "$OUT_DIR/sdk-doctor.json" 2>"$OUT_DIR/logs/sdk-doctor.err" || doc_rc=$?
    doc_eval_rc=0
    doc_detail="$(node -e '
      const fs = require("node:fs");
      try {
        const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const nonArm = [...Object.values(d.tools || {}), ...Object.values(d.buildTools || {}).flatMap(v => Object.values(v || {}))]
          .filter(x => x && x.abi === "non-aarch64-elf").length;
        console.log(`arch=${d.architecture} javaHome=${d.javaHome} platforms=${(d.platforms || []).join(",")} nonArm64=${nonArm}`);
        if (d.architecture !== "arm64" || nonArm > 0 || !d.javaHome || d.javaHome === "unknown") process.exit(1);
      } catch (e) { console.log("unparseable sdk-doctor.json"); process.exit(1); }
    ' "$OUT_DIR/sdk-doctor.json")" || doc_eval_rc=$?
    if [[ "$doc_rc" -eq 0 && "$doc_eval_rc" -eq 0 ]]; then
      record_check "sdk-doctor" "preflight" "17,18,21,27" "PASS" "$((SECONDS - t0))" "$doc_detail"
    else
      record_check "sdk-doctor" "preflight" "17,18,21,27" "FAIL" "$((SECONDS - t0))" "exit=$doc_rc ($doc_detail)"
    fi
  else
    record_check "sdk-doctor" "preflight" "17,18,21,27" "NOT RUN" 0 "kucode CLI not found on PATH"
  fi

  # 1c. Login vs non-login shell PATH ordering & JAVA_HOME parity (#21)
  t0="$SECONDS"
  login_env="$(bash -lc 'printf "%s\n%s\n" "${PATH:-}" "${JAVA_HOME:-}"' 2>/dev/null || true)"
  nonlogin_env="$(bash -ic 'printf "%s\n%s\n" "${PATH:-}" "${JAVA_HOME:-}"' 2>/dev/null || true)"
  path_check_out="$(node -e '
    const [loginRaw, nonLoginRaw] = process.argv.slice(1);
    const parse = (raw) => {
      const lines = raw.split(/\r?\n/);
      return { p: lines[0] || "", jh: lines[1] || "" };
    };
    const a = parse(loginRaw);
    const b = parse(nonLoginRaw);
    const checkOrder = (pStr, label) => {
      const parts = pStr.split(":");
      const sysIdx = Math.min(
        parts.indexOf("/usr/local/bin") >= 0 ? parts.indexOf("/usr/local/bin") : Infinity,
        parts.indexOf("/usr/bin") >= 0 ? parts.indexOf("/usr/bin") : Infinity,
      );
      const localIdx = parts.findIndex((x) => x.endsWith("/.local/bin"));
      if (localIdx < 0 || localIdx > sysIdx) return `${label}: ~/.local/bin not ahead of system bin`;
      return "";
    };
    const errs = [checkOrder(a.p, "login"), checkOrder(b.p, "non-login")].filter(Boolean);
    if (errs.length > 0) { console.log("FAIL:" + errs.join("; ")); process.exit(1); }
    console.log(`PASS:loginJavaHome=${a.jh || "unset"} nonLoginJavaHome=${b.jh || "unset"}`);
  ' "$login_env" "$nonlogin_env" 2>&1)"
  if [[ $? -eq 0 ]]; then
    record_check "shell-path-parity" "preflight" "17,21,27" "PASS" "$((SECONDS - t0))" "${path_check_out#PASS:}"
  else
    record_check "shell-path-parity" "preflight" "17,21,27" "FAIL" "$((SECONDS - t0))" "${path_check_out#FAIL:}"
  fi
fi

# ---------------------------------------------------------------------------
# Phase 2: persistence (#19 SH-02)
# ---------------------------------------------------------------------------
if phase_enabled "persistence"; then
  t0="$SECONDS"
  if [[ "$CREATE_SENTINELS" == true ]]; then
    sentinel_res="$(node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const crypto = require("node:crypto");
      const { execSync } = require("node:child_process");
      const [manifestPath] = process.argv.slice(1);
      const home = process.env.HOME || "/root";
      const xdgCache = process.env.XDG_CACHE_HOME || path.join(home, ".cache");
      const token = "kucode-sentinel-" + crypto.randomBytes(8).toString("hex");
      const targets = [
        path.join(home, ".kucode-accept-sentinel"),
        "/workspace/.kucode-accept-sentinel",
        path.join(xdgCache, "kucode-accept-sentinel"),
      ];
      const created = [];
      for (const file of targets) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, token + "\n", "utf8");
        created.push({ path: file, token });
      }
      let dpkgCount = 0;
      try {
        dpkgCount = execSync("dpkg-query -W -f=\"${Package}\\n\" 2>/dev/null | wc -l", { encoding: "utf8" }).trim();
      } catch {}
      const manifest = { createdAtUtc: new Date().toISOString(), token, dpkgCount: Number(dpkgCount) || 0, files: created };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
      console.log(`Created ${created.length} sentinels (dpkgCount=${manifest.dpkgCount}); upgrade APK then re-run with --verify-sentinels`);
    ' "$SENTINEL_MANIFEST" 2>&1)"
    if [[ $? -eq 0 ]]; then
      cp "$SENTINEL_MANIFEST" "$OUT_DIR/persistence-sentinels.json" 2>/dev/null || true
      record_check "persistence-sentinels" "persistence" "17,19,27" "NOT RUN" "$((SECONDS - t0))" "$sentinel_res"
    else
      record_check "persistence-sentinels" "persistence" "17,19,27" "FAIL" "$((SECONDS - t0))" "$sentinel_res"
    fi
  elif [[ "$VERIFY_SENTINELS" == true || -f "$SENTINEL_MANIFEST" ]]; then
    if [[ ! -f "$SENTINEL_MANIFEST" ]]; then
      record_check "persistence-sentinels" "persistence" "17,19,27" "NOT RUN" 0 "No sentinel manifest at $SENTINEL_MANIFEST (run --create-sentinels before APK upgrade)"
    else
      verify_res="$(node -e '
        const fs = require("node:fs");
        const { execSync } = require("node:child_process");
        const [manifestPath] = process.argv.slice(1);
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
          console.log("Sentinel manifest contains no files to verify");
          process.exit(1);
        }
        const missing = [];
        for (const item of manifest.files || []) {
          if (!fs.existsSync(item.path)) { missing.push(item.path + " (missing)"); continue; }
          const actual = fs.readFileSync(item.path, "utf8").trim();
          if (actual !== item.token) missing.push(item.path + " (content mismatch)");
        }
        let dpkgNow = 0;
        try {
          dpkgNow = Number(execSync("dpkg-query -W -f=\"${Package}\\n\" 2>/dev/null | wc -l", { encoding: "utf8" }).trim()) || 0;
        } catch {}
        if (missing.length > 0) {
          console.log("Missing/mismatched sentinels: " + missing.join(", "));
          process.exit(1);
        }
        console.log(`All ${(manifest.files || []).length} sentinels preserved since ${manifest.createdAtUtc} (dpkg ${manifest.dpkgCount} -> ${dpkgNow})`);
      ' "$SENTINEL_MANIFEST" 2>&1)"
      rc=$?
      cp "$SENTINEL_MANIFEST" "$OUT_DIR/persistence-sentinels.json" 2>/dev/null || true
      if [[ "$rc" -eq 0 ]]; then
        record_check "persistence-sentinels" "persistence" "17,19,27" "PASS" "$((SECONDS - t0))" "$verify_res"
      else
        record_check "persistence-sentinels" "persistence" "17,19,27" "FAIL" "$((SECONDS - t0))" "$verify_res"
      fi
    fi
  else
    record_check "persistence-sentinels" "persistence" "17,19,27" "NOT RUN" 0 "Pass --create-sentinels before APK upgrade and --verify-sentinels after"
  fi
fi

# ---------------------------------------------------------------------------
# Phase 3: build (#18, #23, #25, #27)
# ---------------------------------------------------------------------------
BUILT_APK="${KUCODE_VERIFY_APK:-$ROOT/android/app/build/outputs/apk/debug/app-debug.apk}"
if phase_enabled "build"; then
  # 3a. Guards
  t0="$SECONDS"
  if (cd "$ROOT" && node scripts/guards/run-all-guards.mjs) >"$OUT_DIR/logs/guards.log" 2>&1; then
    record_check "guards" "build" "27" "PASS" "$((SECONDS - t0))" "$(tail -n 1 "$OUT_DIR/logs/guards.log")"
  else
    record_check "guards" "build" "27" "FAIL" "$((SECONDS - t0))" "Guard violations detected (see logs/guards.log)"
  fi

  # 3b. Node clean-room oracles
  t0="$SECONDS"
  if (cd "$ROOT" && env -u KUCODE_ADMIN_PORT -u KUCODE_ADMIN_TOKEN -u TRACEPARENT node scripts/guards/run-oracle-tests.mjs --require-non-empty) >"$OUT_DIR/logs/oracles-node.log" 2>&1; then
    record_check "oracles-node" "build" "27" "PASS" "$((SECONDS - t0))" "$(tail -n 1 "$OUT_DIR/logs/oracles-node.log")"
  else
    if compgen -G "$ROOT/tests/oracle/*.oracle.test.cjs" >/dev/null 2>&1; then
      (cd "$ROOT" && env -u KUCODE_ADMIN_PORT -u KUCODE_ADMIN_TOKEN -u TRACEPARENT node --test tests/oracle/*.oracle.test.cjs) >"$OUT_DIR/logs/oracles-node-full.log" 2>&1 || true
      record_check "oracles-node" "build" "27" "FAIL" "$((SECONDS - t0))" "Oracle failures detected (see logs/oracles-node.log and logs/oracles-node-full.log)"
    else
      record_check "oracles-node" "build" "27" "FAIL" "$((SECONDS - t0))" "Oracle failures detected (see logs/oracles-node.log)"
    fi
  fi

  # 3c. Runtime assets lock fetch & verify
  t0="$SECONDS"
  if [[ -f "$ROOT/runtime-assets.lock.json" ]] && command -v python3 >/dev/null 2>&1; then
    cp "$ROOT/runtime-assets.lock.json" "$OUT_DIR/runtime-assets.lock.json"
    if python3 "$ROOT/scripts/runtime-assets.py" fetch --lock "$ROOT/runtime-assets.lock.json" >"$OUT_DIR/logs/runtime-assets.log" 2>&1; then
      record_check "runtime-assets" "build" "18,27" "PASS" "$((SECONDS - t0))" "Verified runtime-assets.lock.json SHA-256 & 16KB ELF alignment"
    else
      record_check "runtime-assets" "build" "18,27" "FAIL" "$((SECONDS - t0))" "runtime-assets fetch failed (see logs/runtime-assets.log)"
    fi
  else
    record_check "runtime-assets" "build" "18,27" "NOT RUN" 0 "runtime-assets.lock.json or python3 missing"
  fi

  # 3d. Python tests
  t0="$SECONDS"
  if command -v python3 >/dev/null 2>&1; then
    if python3 -m unittest discover -s "$ROOT/tests" -p test_runtime_assets.py -v >"$OUT_DIR/logs/python-tests.log" 2>&1; then
      record_check "python-tests" "build" "27" "PASS" "$((SECONDS - t0))" "test_runtime_assets.py passed"
    else
      record_check "python-tests" "build" "27" "FAIL" "$((SECONDS - t0))" "Python tests failed (see logs/python-tests.log)"
    fi
  else
    record_check "python-tests" "build" "27" "NOT RUN" 0 "python3 not found"
  fi

  # 3e. Node tests (strictly serial — never concurrent with Gradle!)
  t0="$SECONDS"
  if (cd "$ROOT" && env -u KUCODE_ADMIN_PORT -u KUCODE_ADMIN_TOKEN -u TRACEPARENT node --test tests/*.test.cjs) >"$OUT_DIR/logs/node-tests.log" 2>&1; then
    record_check "node-tests" "build" "23,27" "PASS" "$((SECONDS - t0))" "tests/*.test.cjs passed"
  else
    record_check "node-tests" "build" "23,27" "FAIL" "$((SECONDS - t0))" "Node tests failed (see logs/node-tests.log)"
  fi

  # 3f. Gradle Debug + Medium + Release unit tests + assembleDebug
  if [[ "$SKIP_GRADLE" == true ]]; then
    record_check "gradle-build-and-tests" "build" "17,18,23,25,27" "NOT RUN" 0 "Skipped via --skip-gradle"
    record_check "apk-verify" "build" "17,18,27" "NOT RUN" 0 "Skipped via --skip-gradle"
  else
    rm -f "$OUT_DIR/apk.sha256"
    t0="$SECONDS"
    AAPT2_BIN=""
    if [[ -n "$EXPLICIT_AAPT2" ]] && is_aarch64_elf "$EXPLICIT_AAPT2"; then
      AAPT2_BIN="$EXPLICIT_AAPT2"
    elif detected="$(find_native_build_tool aapt2)"; then
      AAPT2_BIN="$detected"
    fi

    gradle_args=(:app:testDebugUnitTest :app:testDebugMediumUnitTest :app:testReleaseUnitTest :app:assembleDebug --no-daemon --max-workers=2 --console=plain)
    if [[ -n "$AAPT2_BIN" ]]; then
      gradle_args+=("-Pandroid.aapt2FromMavenOverride=$AAPT2_BIN")
    fi

    gradle_rc=0
    if command -v kucode >/dev/null 2>&1; then
      (cd "$ROOT/android" && kucode build -- ./gradlew "${gradle_args[@]}") >"$OUT_DIR/logs/gradle.log" 2>&1 || gradle_rc=$?
    else
      (cd "$ROOT/android" && ./gradlew "${gradle_args[@]}") >"$OUT_DIR/logs/gradle.log" 2>&1 || gradle_rc=$?
    fi

    # Copy key JUnit XML highlights (BundledArchiveExtractionTest & PosixShellExecutorTest)
    for xml in \
      "$ROOT/android/app/build/test-results/testDebugMediumUnitTest/TEST-dev.koduki.kucode.BundledArchiveExtractionTest.xml" \
      "$ROOT/android/app/build/test-results/testDebugMediumUnitTest/TEST-dev.koduki.kucode.PosixShellExecutorTest.xml" \
      "$ROOT/android/app/build/test-results/testDebugMediumUnitTest/TEST-dev.koduki.kucode.oracle.SelfHostProotAndShellCleanupMediumOracleTest.xml" \
      "$ROOT/android/app/build/test-results/testDebugUnitTest/TEST-dev.koduki.kucode.PosixShellExecutorTest.xml"; do
      if [[ -f "$xml" ]]; then
        base_variant="$(basename "$(dirname "$xml")")"
        cp "$xml" "$OUT_DIR/junit-highlights/${base_variant}-$(basename "$xml")"
      fi
    done

    if [[ "$gradle_rc" -eq 0 && -f "$BUILT_APK" ]]; then
      BUILD_GRADLE_FAILED=false
      PRIOR_GRADLE_FAILED=false
      record_check "gradle-build-and-tests" "build" "17,18,23,25,27" "PASS" "$((SECONDS - t0))" "Debug/Medium/Release tests + assembleDebug passed (aapt2=${AAPT2_BIN:-default})"
    else
      BUILD_GRADLE_FAILED=true
      record_check "gradle-build-and-tests" "build" "17,18,23,25,27" "FAIL" "$((SECONDS - t0))" "Gradle exited $gradle_rc (see logs/gradle.log)"
    fi

    # 3g. APK checksum + 16KB zipalign + apksigner verification
    t0="$SECONDS"
    if [[ "$gradle_rc" -ne 0 ]]; then
      record_check "apk-verify" "build" "17,18,27" "NOT RUN" 0 "Gradle failed before assembleDebug (exit=$gradle_rc); refusing to verify potentially stale APK"
    elif [[ -f "$BUILT_APK" ]]; then
      sha256sum "$BUILT_APK" > "$OUT_DIR/apk.sha256"
      verify_notes=("sha256=$(awk '{print substr($1,1,16)}' "$OUT_DIR/apk.sha256")...")
      apk_failed=false
      apk_incomplete=false

      if zipalign_bin="$(find_native_build_tool zipalign)"; then
        if "$zipalign_bin" -c -P 16 4 "$BUILT_APK" >"$OUT_DIR/logs/zipalign.log" 2>&1; then
          verify_notes+=("zipalign-16KB=PASS")
        else
          verify_notes+=("zipalign-16KB=FAIL")
          apk_failed=true
        fi
      else
        verify_notes+=("zipalign-16KB=NOT_RUN(no aarch64 zipalign)")
        apk_incomplete=true
      fi

      apksigner_bin="$(find "${ANDROID_HOME:-$HOME/Android/Sdk}/build-tools" -maxdepth 2 -type f -name apksigner 2>/dev/null | sort -rV | head -n 1 || true)"
      if [[ -n "$apksigner_bin" && -x "$apksigner_bin" ]]; then
        if "$apksigner_bin" verify --verbose "$BUILT_APK" >"$OUT_DIR/logs/apksigner.log" 2>&1; then
          verify_notes+=("apksigner=PASS")
        else
          verify_notes+=("apksigner=FAIL")
          apk_failed=true
        fi
      else
        verify_notes+=("apksigner=NOT_RUN")
        apk_incomplete=true
      fi

      if [[ "$apk_failed" == true ]]; then
        record_check "apk-verify" "build" "17,18,27" "FAIL" "$((SECONDS - t0))" "${verify_notes[*]}"
      elif [[ "$apk_incomplete" == true ]]; then
        record_check "apk-verify" "build" "17,18,27" "NOT RUN" "$((SECONDS - t0))" "${verify_notes[*]}"
      else
        record_check "apk-verify" "build" "17,18,27" "PASS" "$((SECONDS - t0))" "${verify_notes[*]}"
      fi
    else
      record_check "apk-verify" "build" "17,18,27" "NOT RUN" 0 "Debug APK not found at $BUILT_APK"
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Phase 4: bridge (#22 SH-05, #24 SH-07, #27 SH-10)
# ---------------------------------------------------------------------------
if phase_enabled "bridge"; then
  # 4a. Safe negative boundary check: refuse APK outside /workspace and $HOME
  t0="$SECONDS"
  if command -v kucode >/dev/null 2>&1; then
    refusal_rc=0
    kucode android install /etc/hosts dev.koduki.kucode.debug >"$OUT_DIR/logs/bridge-invalid-path.json" 2>&1 || refusal_rc=$?
    refusal_status="$(node -e '
      const fs = require("node:fs");
      const raw = fs.readFileSync(process.argv[1], "utf8").trim();
      try {
        const j = JSON.parse(raw);
        const msg = String(j.message || "");
        if (/host bridge unavailable|timed out|ECONNREFUSED|ECONNRESET/i.test(msg)) {
          console.log("NOT_RUN:" + msg);
        } else if (j.version === 1 && j.state === "failed") {
          console.log("PASS:" + (msg || "rejected out-of-scope path"));
        } else {
          console.log("FAIL:unexpected response state=" + j.state);
        }
      } catch {
        console.log("NOT_RUN:non-JSON CLI response");
      }
    ' "$OUT_DIR/logs/bridge-invalid-path.json")"
    if [[ "$refusal_rc" -ne 0 && "$refusal_status" == PASS:* ]]; then
      record_check "bridge-invalid-path-refusal" "bridge" "22,27" "PASS" "$((SECONDS - t0))" "Host bridge rejected /etc/hosts (${refusal_status#PASS:})"
    elif [[ "$refusal_status" == NOT_RUN:* ]]; then
      record_check "bridge-invalid-path-refusal" "bridge" "22,27" "NOT RUN" "$((SECONDS - t0))" "Host bridge unavailable (${refusal_status#NOT_RUN:})"
    else
      record_check "bridge-invalid-path-refusal" "bridge" "22,27" "FAIL" "$((SECONDS - t0))" "Expected rejection for /etc/hosts (exit=$refusal_rc, ${refusal_status})"
    fi
  else
    record_check "bridge-invalid-path-refusal" "bridge" "22,27" "NOT RUN" 0 "kucode CLI not found"
  fi

  # 4b. Interactive Dev APK install + Android confirmation/Files app + foreground launch
  launch_dev_and_verify() {
    local attempts="${1:-15}"
    local i
    for i in $(seq 1 "$attempts"); do
      if kucode android launch dev.koduki.kucode.debug >"$OUT_DIR/launch.json" 2>"$OUT_DIR/logs/launch.err"; then
        if node -e '
          try {
            const o = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
            process.exit(o.version === 1 && o.state === "launched" ? 0 : 1);
          } catch { process.exit(1); }
        ' "$OUT_DIR/launch.json"; then
          return 0
        fi
      fi
      sleep 2
    done
    return 1
  }

  results_gradle_failed() {
    [[ -f "$RESULTS_JSONL" ]] || return 1
    ! node -e '
      const fs = require("node:fs");
      let failPending = false;
      for (const line of fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        try {
          const rec = JSON.parse(t);
          if (rec && rec.id === "gradle-build-and-tests") {
            const st = String(rec.status || "").trim().toUpperCase();
            if (st === "FAIL") failPending = true;
            else if (st === "PASS") failPending = false;
          }
        } catch {}
      }
      process.exit(failPending ? 1 : 0);
    ' "$RESULTS_JSONL" 2>/dev/null
  }

  apk_sha_mismatch_detail() {
    [[ -f "$OUT_DIR/apk.sha256" ]] || return 1
    node -e '
      const fs = require("node:fs");
      const crypto = require("node:crypto");
      const [shaFile, apkFile] = process.argv.slice(1);
      try {
        const expected = fs.readFileSync(shaFile, "utf8").trim().split(/\s+/)[0] || "";
        const actual = crypto.createHash("sha256").update(fs.readFileSync(apkFile)).digest("hex");
        if (!expected || expected.toLowerCase() !== actual.toLowerCase()) {
          console.log(`expected=${expected.slice(0, 12) || "empty"} actual=${actual.slice(0, 12)}`);
          process.exit(0);
        }
        process.exit(1);
      } catch {
        console.log("unreadable");
        process.exit(0);
      }
    ' "$OUT_DIR/apk.sha256" "$BUILT_APK"
  }

  newer_android_source() {
    local newer=""
    if [[ -d "$ROOT/android/app/src/main" ]]; then
      newer="$(find "$ROOT/android/app/src/main" \
        -path "$ROOT/android/app/src/main/assets/runtime" -prune -o \
        -type f -newer "$BUILT_APK" -print 2>/dev/null | head -n 1)"
    fi
    if [[ -z "$newer" && -f "$ROOT/android/app/build.gradle.kts" ]]; then
      newer="$(find "$ROOT/android/app/build.gradle.kts" -type f -newer "$BUILT_APK" -print 2>/dev/null | head -n 1)"
    fi
    if [[ -n "$newer" ]]; then
      printf '%s\n' "${newer#"$ROOT"/}"
      return 0
    fi
    return 1
  }

  t0="$SECONDS"
  if [[ "$INTERACTIVE_INSTALL" != true ]]; then
    record_check "bridge-install-launch" "bridge" "17,22,24,27" "NOT RUN" 0 "Re-run with --interactive-install when ready to install Dev APK and launch"
  elif ! command -v kucode >/dev/null 2>&1; then
    record_check "bridge-install-launch" "bridge" "17,22,24,27" "NOT RUN" 0 "kucode CLI not found"
  elif [[ "$BUILD_GRADLE_FAILED" == true || "$PRIOR_GRADLE_FAILED" == true ]] || results_gradle_failed; then
    record_check "bridge-install-launch" "bridge" "17,22,24,27" "NOT RUN" 0 "Gradle build/tests failed (gradle-build-and-tests=FAIL); refusing to install potentially stale APK"
  elif [[ ! -f "$BUILT_APK" ]]; then
    record_check "bridge-install-launch" "bridge" "17,22,24,27" "NOT RUN" 0 "Built Debug APK missing ($BUILT_APK); run --phase build first"
  elif sha_mismatch="$(apk_sha_mismatch_detail)"; then
    record_check "bridge-install-launch" "bridge" "17,22,24,27" "NOT RUN" 0 "APK SHA-256 mismatch against $OUT_DIR/apk.sha256 ($sha_mismatch); refusing stale APK install"
  elif [[ -z "${KUCODE_VERIFY_APK:-}" ]] && { ! phase_enabled "build" || [[ "$SKIP_GRADLE" == true ]]; } && stale_src="$(newer_android_source)"; then
    record_check "bridge-install-launch" "bridge" "17,22,24,27" "NOT RUN" 0 "Built APK ($BUILT_APK) is older than modified Android sources; re-run --phase build first ($stale_src)"
  else
    # Re-check capabilities right before interactive install
    if [[ "$CAN_INSTALL" != "true" && "$INSTALL_MODE" != "files_app" ]] && kucode android capabilities >"$OUT_DIR/android-capabilities-bridge.json" 2>/dev/null; then
      CAN_INSTALL="$(node -e 'const c=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); console.log(c.canInstall===true?"true":"false");' "$OUT_DIR/android-capabilities-bridge.json")"
      INSTALL_MODE="$(node -e 'const c=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); console.log(c.installMode||(c.canInstall===true?"package_installer":"unknown"));' "$OUT_DIR/android-capabilities-bridge.json")"
    fi
    if [[ "$INSTALL_MODE" == "files_app" ]]; then
      built_sha256="$(node -e 'const fs=require("node:fs"), crypto=require("node:crypto"); console.log(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "$BUILT_APK")"
      built_sha_short="${built_sha256:0:12}"

      if [[ "$CONFIRM_FILES_INSTALL" == true ]]; then
        handoff_check="$(node -e '
          const fs = require("node:fs");
          const crypto = require("node:crypto");
          const path = require("node:path");
          const [outOpPath, homeHandoffPath, expectedSha] = process.argv.slice(1);
          const candidates = [outOpPath, homeHandoffPath].filter((p) => p && fs.existsSync(p));
          for (const candidate of candidates) {
            try {
              const rec = JSON.parse(fs.readFileSync(candidate, "utf8"));
              if (rec.version !== 1 || rec.state !== "manual_install_required") continue;
              if (rec.apkSha256 !== expectedSha) continue;
              if (rec.workspacePath) {
                if (fs.existsSync(rec.workspacePath)) {
                  const wsSha = crypto.createHash("sha256").update(fs.readFileSync(rec.workspacePath)).digest("hex");
                  if (wsSha !== expectedSha) {
                    console.log("BAD:workspace APK SHA-256 mismatch");
                    process.exit(0);
                  }
                } else if (fs.existsSync(path.dirname(rec.workspacePath))) {
                  console.log("BAD:exposed workspace APK missing at " + rec.workspacePath);
                  process.exit(0);
                }
              }
              if (candidate !== outOpPath) {
                fs.writeFileSync(outOpPath, JSON.stringify(rec, null, 2) + "\n", "utf8");
              }
              console.log(`OK:${rec.filesAppPath || rec.workspacePath || ""}`);
              process.exit(0);
            } catch {}
          }
          console.log("MISSING:no matching manual_install_required handoff receipt for sha256=" + expectedSha.slice(0, 12));
        ' "$OUT_DIR/install-operation.json" "$FILES_INSTALL_HANDOFF" "$built_sha256")"
        if [[ "$handoff_check" != OK:* ]]; then
          record_check "bridge-install-launch" "bridge" "17,22,24,27" "NOT RUN" "$((SECONDS - t0))" "Cannot confirm Files-app install (${handoff_check}); run --phase bridge --interactive-install first to expose the APK, install it in Android Files, then re-run with --confirm-files-install"
        else
          files_target="${handoff_check#OK:}"
          if launch_dev_and_verify 15; then
            record_check "bridge-install-launch" "bridge" "17,22,24,27" "PASS" "$((SECONDS - t0))" "User confirmed Files-app install (${files_target}, sha256=${built_sha_short}) and launched dev.koduki.kucode.debug"
          else
            record_check "bridge-install-launch" "bridge" "17,22,24,27" "FAIL" "$((SECONDS - t0))" "User confirmed Files-app install (${files_target}, sha256=${built_sha_short}) but foreground launch failed/timed out"
          fi
        fi
      else
        install_rc=0
        op_json="$(kucode android install "$BUILT_APK" dev.koduki.kucode.debug 2>"$OUT_DIR/logs/install.err")" || install_rc=$?
        printf '%s\n' "$op_json" > "$OUT_DIR/install-operation.json"
        files_info="$(node -e '
          const fs = require("node:fs");
          const [raw, outOpPath, homeHandoffPath, apkSha256, builtApk] = process.argv.slice(1);
          try {
            const o = JSON.parse(raw);
            if (o.version === 1 && o.state === "manual_install_required") {
              const receipt = Object.assign({}, o, {
                apkSha256,
                builtApk,
                recordedAtUtc: new Date().toISOString(),
              });
              const serialized = JSON.stringify(receipt, null, 2) + "\n";
              fs.writeFileSync(outOpPath, serialized, "utf8");
              if (homeHandoffPath) fs.writeFileSync(homeHandoffPath, serialized, "utf8");
              console.log(`OK:${o.filesAppPath || o.workspacePath || ""}`);
            } else {
              console.log(`BAD:state=${o.state || "unknown"} msg=${o.message || ""}`);
            }
          } catch { console.log("BAD:non-JSON response"); }
        ' "$op_json" "$OUT_DIR/install-operation.json" "$FILES_INSTALL_HANDOFF" "$built_sha256" "$BUILT_APK")"
        if [[ "$install_rc" -ne 0 || "$files_info" != OK:* ]]; then
          record_check "bridge-install-launch" "bridge" "17,22,24,27" "FAIL" "$((SECONDS - t0))" "files_app handoff failed (exit=$install_rc, $files_info)"
        else
          files_target="${files_info#OK:}"
          echo "[aura-verify] >>> Open Android Files -> ${files_target} (sha256=${built_sha_short}) and tap the APK to install KuCode Dev."
          if [[ -t 0 ]]; then
            confirm_ans=""
            read -r -p "[aura-verify] >>> Confirm you installed this APK (${built_sha_short}) via Android Files and returned focus to Stable KuCode [y/N]: " confirm_ans || confirm_ans=""
            if [[ "$confirm_ans" =~ ^[yY]([eE][sS])?$ ]]; then
              if launch_dev_and_verify 15; then
                record_check "bridge-install-launch" "bridge" "17,22,24,27" "PASS" "$((SECONDS - t0))" "User confirmed Files-app install (${files_target}, sha256=${built_sha_short}) and launched dev.koduki.kucode.debug"
              else
                record_check "bridge-install-launch" "bridge" "17,22,24,27" "FAIL" "$((SECONDS - t0))" "User confirmed Files-app install (${files_target}, sha256=${built_sha_short}) but foreground launch failed/timed out"
              fi
            else
              record_check "bridge-install-launch" "bridge" "17,22,24,27" "NOT RUN" "$((SECONDS - t0))" "APK exposed via Android Files (${files_target}, sha256=${built_sha_short}); installation not confirmed by user"
            fi
          else
            record_check "bridge-install-launch" "bridge" "17,22,24,27" "NOT RUN" "$((SECONDS - t0))" "APK exposed via Android Files (${files_target}, sha256=${built_sha_short}); non-TTY cannot confirm manual install — install in Android Files, return to Stable KuCode, then re-run with --phase bridge --interactive-install --confirm-files-install"
          fi
        fi
      fi
    elif [[ "$CAN_INSTALL" != "true" ]]; then
      record_check "bridge-install-launch" "bridge" "17,22,24,27" "NOT RUN" "$((SECONDS - t0))" "canInstall=false (installMode=$INSTALL_MODE); enable Unknown Apps permission or upgrade to v0.10.6+ files_app mode"
    else
      install_rc=0
      op_json="$(kucode android install "$BUILT_APK" dev.koduki.kucode.debug 2>"$OUT_DIR/logs/install.err")" || install_rc=$?
      printf '%s\n' "$op_json" > "$OUT_DIR/install-operation.json"
      opid="$(node -e 'try{const o=JSON.parse(process.argv[1]); console.log(o.operationId||"");}catch{}' "$op_json")"
      if [[ "$install_rc" -ne 0 || -z "$opid" ]]; then
        record_check "bridge-install-launch" "bridge" "17,22,24,27" "FAIL" "$((SECONDS - t0))" "kucode android install failed (exit=$install_rc)"
      else
        echo "[aura-verify] >>> Approve the Android installation prompt from KuCode's notification (operationId=$opid)..."
        poll_rc=10
        while [[ "$poll_rc" -eq 10 ]]; do
          poll_rc=0
          state_json="$(kucode android operation-status "$opid")" || poll_rc=$?
          printf '%s\n' "$state_json" >> "$OUT_DIR/install-status.jsonl"
          [[ "$poll_rc" -eq 10 ]] && sleep 2
        done
        if [[ "$poll_rc" -ne 0 ]]; then
          record_check "bridge-install-launch" "bridge" "17,22,24,27" "FAIL" "$((SECONDS - t0))" "Install operation did not complete cleanly (exit=$poll_rc, see install-status.jsonl)"
        else
          echo "[aura-verify] >>> Return focus to Stable KuCode to launch KuCode Dev (dev.koduki.kucode.debug)..."
          if launch_dev_and_verify 15; then
            record_check "bridge-install-launch" "bridge" "17,22,24,27" "PASS" "$((SECONDS - t0))" "Installed & launched dev.koduki.kucode.debug (operationId=$opid)"
          else
            record_check "bridge-install-launch" "bridge" "17,22,24,27" "FAIL" "$((SECONDS - t0))" "APK installed (operationId=$opid) but foreground launch timed out"
          fi
        fi
      fi
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Phase 5: languages (#26 SH-09)
# ---------------------------------------------------------------------------
run_embedded_language_smoke() {
  local lang_out="$1"
  mkdir -p "$lang_out"
  local lang_work
  lang_work="$(mktemp -d "$lang_out/work.XXXXXX")"
  local lang_report="$lang_out/results.tsv"
  printf 'test\tresult\tduration_seconds\n' > "$lang_report"
  printf 'utc=%s\narchitecture=%s\n' "$(date -u +%FT%TZ)" "$ARCH" > "$lang_out/environment.txt"

  run_one_lang() {
    local name="$1" tools_csv="$2" start="$SECONDS"
    shift 2
    local IFS=',' tool
    for tool in $tools_csv; do
      if ! command -v "$tool" >/dev/null 2>&1; then
        printf '%s\tNOT RUN\t0\n' "$name" >> "$lang_report"
        printf 'missing required tool: %s\n' "$tool" > "$lang_out/$name.log"
        return 0
      fi
    done
    if (cd "$lang_work" && timeout 180 "$@") >"$lang_out/$name.log" 2>&1; then
      printf '%s\tPASS\t%s\n' "$name" "$((SECONDS - start))" >> "$lang_report"
    else
      printf '%s\tFAIL\t%s\n' "$name" "$((SECONDS - start))" >> "$lang_report"
    fi
  }

  cat > "$lang_work/Main.java" <<'JAVA'
class Main { public static void main(String[] a) { if (6*7!=42) throw new AssertionError(); } }
JAVA
  cat > "$lang_work/Main.kt" <<'KOTLIN'
fun main() { check(6 * 7 == 42) }
KOTLIN
  cat > "$lang_work/check.js" <<'JS'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const cp = require('node:child_process');
assert.equal(cp.execFileSync(process.execPath, ['-p','6*7']).toString().trim(),'42');
fs.writeFileSync('watch.txt','before');
const watcher = fs.watch('watch.txt', () => { clearTimeout(timer); watcher.close(); });
const timer = setTimeout(() => { watcher.close(); process.exitCode = 1; }, 5000);
setTimeout(() => fs.appendFileSync('watch.txt','after'), 100);
JS
  cat > "$lang_work/types.ts" <<'TS'
const answer: number = 6 * 7;
if (answer !== 42) throw new Error('wrong result');
TS
  cat > "$lang_work/check.py" <<'PY'
import os, pty, subprocess, sqlite3, socket, threading
assert sqlite3.connect(':memory:').execute('select 6*7').fetchone()[0] == 42
master, slave = pty.openpty()
p = subprocess.Popen(['sh','-c','printf ok'], stdout=slave)
os.close(slave); assert os.read(master, 10) == b'ok'; os.close(master); assert p.wait() == 0
server = socket.socket(); server.bind(('127.0.0.1', 0)); server.listen(1)
def serve():
    conn, _ = server.accept()
    with conn: conn.sendall(b'ok')
t=threading.Thread(target=serve); t.start()
with socket.create_connection(server.getsockname(), timeout=3) as client:
    assert client.recv(10)==b'ok'
t.join(); server.close()
PY
  cat > "$lang_work/main_test.go" <<'GO'
package smoke
import "testing"
func TestArithmetic(t *testing.T) { if 6*7 != 42 { t.Fatal("wrong result") } }
GO
  cat > "$lang_work/check.rb" <<'RUBY'
require 'openssl'
abort unless 6 * 7 == 42 && OpenSSL::Digest::SHA256.hexdigest('test').length == 64
RUBY
  mkdir -p "$lang_work/rust/src"
  printf '[package]\nname="smoke"\nversion="0.1.0"\nedition="2021"\n' > "$lang_work/rust/Cargo.toml"
  printf '#[test] fn arithmetic() { assert_eq!(6*7,42); }\n' > "$lang_work/rust/src/lib.rs"
  mkdir -p "$lang_work/cmake"
  printf 'cmake_minimum_required(VERSION 3.16)\nproject(smoke C CXX)\nadd_executable(c-check check.c)\nadd_executable(cxx-check check.cpp)\n' > "$lang_work/cmake/CMakeLists.txt"
  printf 'int main(void){return 6*7!=42;}\n' > "$lang_work/cmake/check.c"
  printf 'int main(){return 6*7!=42;}\n' > "$lang_work/cmake/check.cpp"

  run_one_lang java java,javac bash -c 'java -version && javac Main.java && java Main'
  run_one_lang kotlin java,kotlinc bash -c 'kotlinc -version && kotlinc Main.kt -include-runtime -d check.jar && java -jar check.jar'
  run_one_lang javascript node,npm bash -c 'node --version && npm --version && node check.js'
  run_one_lang typescript node,tsc bash -c 'tsc --version && tsc types.ts && node types.js'
  if ! command -v python3 >/dev/null 2>&1; then
    run_one_lang python python3 bash -c 'python3 --version'
  elif ! python3 -c 'import venv, ensurepip' >/dev/null 2>&1; then
    printf 'python\tNOT RUN\t0\n' >> "$lang_report"
    printf 'missing python3-venv / ensurepip (apt-get install -y python3-venv)\n' > "$lang_out/python.log"
  else
    run_one_lang python python3 bash -c 'python3 --version && (command -v uv >/dev/null 2>&1 && uv --version || echo "uv: not installed") && python3 -m venv venv && venv/bin/python check.py'
  fi
  run_one_lang go go bash -c 'go version && GO111MODULE=off go test -v'
  run_one_lang ruby ruby,bundle bash -c 'ruby --version && bundle --version && ruby check.rb'
  run_one_lang rust cargo bash -c 'cargo --version && cd rust && cargo test --offline'
  run_one_lang cpp cmake,cc,c++ bash -c 'cmake --version && cc --version && c++ --version && cmake -S cmake -B build && cmake --build build && ./build/c-check && ./build/cxx-check'
  rm -rf "$lang_work"
  cat "$lang_report"
}

if phase_enabled "languages"; then
  t0="$SECONDS"
  lang_rc=0
  run_embedded_language_smoke "$OUT_DIR/languages" >"$OUT_DIR/logs/languages.log" 2>&1 || lang_rc=$?
  if [[ -f "$OUT_DIR/languages/results.tsv" ]]; then
    lang_summary="$(node -e '
      const fs = require("node:fs");
      const lines = fs.readFileSync(process.argv[1], "utf8").trim().split(/\r?\n/).slice(1);
      let pass = 0, fail = 0, notRun = 0;
      for (const l of lines) {
        const st = (l.split("\t")[1] || "").trim().toUpperCase();
        if (st === "PASS") pass++;
        else if (st === "FAIL") fail++;
        else notRun++;
      }
      console.log(`${pass}/${fail}/${notRun}`);
    ' "$OUT_DIR/languages/results.tsv")"
    IFS='/' read -r lp lf lnr <<< "$lang_summary"
    if [[ "$lf" -gt 0 ]]; then
      record_check "language-smoke" "languages" "17,26,27" "FAIL" "$((SECONDS - t0))" "PASS=$lp FAIL=$lf NOT_RUN=$lnr (see languages/results.tsv)"
    elif [[ "$lnr" -gt 0 ]]; then
      record_check "language-smoke" "languages" "17,26,27" "NOT RUN" "$((SECONDS - t0))" "PASS=$lp FAIL=$lf NOT_RUN=$lnr (missing optional language toolchains)"
    else
      record_check "language-smoke" "languages" "17,26,27" "PASS" "$((SECONDS - t0))" "All $lp language smoke tests passed"
    fi
  else
    record_check "language-smoke" "languages" "17,26,27" "FAIL" "$((SECONDS - t0))" "embedded language smoke exited $lang_rc without results.tsv"
  fi
fi

# ---------------------------------------------------------------------------
# Phase 6: observability (#25 SH-08)
# ---------------------------------------------------------------------------
if phase_enabled "observability"; then
  t0="$SECONDS"
  if command -v kucode >/dev/null 2>&1; then
    obs_ok=true
    doc_json_rc=0
    kucode doctor --json >"$OUT_DIR/logs/kucode-doctor.json" 2>"$OUT_DIR/logs/observability-doctor.err" || doc_json_rc=$?
    if [[ ! -s "$OUT_DIR/logs/kucode-doctor.json" ]]; then
      obs_ok=false
    fi
    kucode logs list --json >"$OUT_DIR/flight-recorder-sessions.json" 2>"$OUT_DIR/logs/observability-list.err" || obs_ok=false
    kucode logs show latest --ai --summary >"$OUT_DIR/flight-recorder-latest-ai.md" 2>"$OUT_DIR/logs/observability-show.err" || obs_ok=false
    if [[ "$obs_ok" == true && -s "$OUT_DIR/flight-recorder-latest-ai.md" ]]; then
      has_build_span="$(grep -Eq 'proot\.command|selfhost\.build|kucode\.doctor' "$OUT_DIR/flight-recorder-latest-ai.md" && echo yes || echo no)"
      record_check "flight-recorder-export" "observability" "17,25,27" "PASS" "$((SECONDS - t0))" "Exported redacted Flight Recorder AI summary & kucode doctor report (doctorExit=$doc_json_rc, buildSpanOrEvent=$has_build_span)"
    else
      record_check "flight-recorder-export" "observability" "17,25,27" "FAIL" "$((SECONDS - t0))" "kucode logs list/show or kucode doctor failed (see logs/observability-*.err)"
    fi
  else
    record_check "flight-recorder-export" "observability" "17,25,27" "NOT RUN" 0 "kucode CLI not found on PATH"
  fi
fi

# ---------------------------------------------------------------------------
# Phase 7: arm64-probe (#18 SH-01 — opt-in only, excluded from default 'all')
# ---------------------------------------------------------------------------
run_embedded_arm64_probe() {
  local probe_out="$1"
  mkdir -p "$probe_out"
  echo "Evidence: $probe_out"
  echo "UTC: $(date -u +%FT%TZ)"
  echo "Host: $(uname -sm)"
  echo "HEAD: $GIT_HEAD"
  local sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
  local api_level="${KUCODE_PROBE_COMPILE_SDK:-}"
  if [[ -z "$api_level" ]]; then
    if [[ -n "$sdk" && -f "$sdk/platforms/android-36/android.jar" ]]; then
      api_level="36"
    elif [[ -n "$sdk" && -f "$sdk/platforms/android-37/android.jar" ]]; then
      api_level="37"
    fi
  fi
  if [[ -z "$sdk" || -z "$api_level" || ! -f "$sdk/platforms/android-${api_level}/android.jar" ]]; then
    echo "FAIL: Android platform SDK not found (expected ANDROID_HOME/platforms/android-36/android.jar or android-37/android.jar)"
    return 1
  fi
  export ANDROID_HOME="$sdk"

  local bt_ver="${KUCODE_BUILD_TOOLS:-}"
  if [[ -z "$bt_ver" ]]; then
    if [[ -d "$sdk/build-tools/35.0.0" ]]; then
      bt_ver="35.0.0"
    elif [[ -d "$sdk/build-tools/36.0.0" ]]; then
      bt_ver="36.0.0"
    fi
  fi
  if [[ -z "$bt_ver" || ! -d "$sdk/build-tools/${bt_ver}" ]]; then
    echo "FAIL: Android build-tools not found (expected ANDROID_HOME/build-tools/35.0.0 or 36.0.0)"
    return 1
  fi

  local tools="$sdk/build-tools/${bt_ver}"
  local aapt="${EXPLICIT_AAPT2:-${KUCODE_AAPT2:-$tools/aapt2}}"
  local zipalign_bin="$tools/zipalign"
  local apksigner_bin="$tools/apksigner"

  local agp_ver="${KUCODE_PROBE_AGP:-}"
  if [[ -z "$agp_ver" ]]; then
    if [[ "$api_level" == "37" ]] && { [[ -n "${KUCODE_GRADLE:-}" ]] || command -v gradle >/dev/null 2>&1; }; then
      agp_ver="9.5.1"
    else
      agp_ver="8.9.1"
    fi
  fi

  local gradle_bin="${KUCODE_GRADLE:-}"
  if [[ -z "$gradle_bin" ]]; then
    if [[ "$agp_ver" == "8.9.1" && -x "$ROOT/android/gradlew" ]]; then
      gradle_bin="$ROOT/android/gradlew"
    else
      gradle_bin="gradle"
    fi
  fi

  if ! command -v java >/dev/null 2>&1; then
    echo "FAIL: required command not found: java"
    return 1
  fi
  if ! command -v "$gradle_bin" >/dev/null 2>&1 && [[ ! -x "$gradle_bin" ]]; then
    echo "FAIL: required command not found: $gradle_bin"
    return 1
  fi
  java -version
  "$gradle_bin" --version
  if command -v android >/dev/null 2>&1; then android --version || true; fi
  local bin
  for bin in "$aapt" "$zipalign_bin"; do
    if [[ ! -x "$bin" ]]; then
      echo "FAIL: missing executable $bin"
      return 1
    fi
    if command -v file >/dev/null 2>&1; then file -L "$bin" || true; fi
    if ! is_aarch64_elf "$bin"; then
      echo "FAIL: expected native Linux AArch64 ELF for $bin"
      return 1
    fi
  done
  if [[ ! -x "$apksigner_bin" ]]; then
    echo "FAIL: missing executable $apksigner_bin"
    return 1
  fi
  "$aapt" version
  "$apksigner_bin" version
  if [[ ! -d "$ROOT/tests/fixtures/android-arm64" ]]; then
    echo "FAIL: fixture directory missing at $ROOT/tests/fixtures/android-arm64"
    return 1
  fi
  local fixture
  fixture="$(mktemp -d "$probe_out/fixture.XXXXXX")"
  cp -R "$ROOT/tests/fixtures/android-arm64/." "$fixture/"
  local rc=0
  "$gradle_bin" -p "$fixture" --no-daemon --max-workers=2 \
    "-Pandroid.aapt2FromMavenOverride=$aapt" \
    "-PprobeAgpVersion=$agp_ver" \
    "-PprobeCompileSdk=$api_level" \
    "-PprobeBuildTools=$bt_ver" \
    :app:testDebugUnitTest :app:assembleDebug --stacktrace || rc=$?
  if [[ "$rc" -ne 0 ]]; then
    rm -rf "$fixture"
    echo "FAIL: fixture Gradle build exited $rc"
    return 1
  fi
  local apk="$fixture/app/build/outputs/apk/debug/app-debug.apk"
  if [[ ! -f "$apk" ]]; then
    rm -rf "$fixture"
    echo "FAIL: built fixture APK missing at $apk"
    return 1
  fi
  if ! "$apksigner_bin" verify --verbose "$apk"; then
    rm -rf "$fixture"
    echo "FAIL: apksigner verify failed"
    return 1
  fi
  if ! "$zipalign_bin" -c -P 16 -v 4 "$apk"; then
    rm -rf "$fixture"
    echo "FAIL: zipalign 16KB verification failed"
    return 1
  fi
  sha256sum "$apk" "$aapt" "$zipalign_bin" > "$probe_out/checksums.txt"
  rm -rf "$fixture"
  echo "PASS: minimal native ARM64 Android build/signature/alignment; KuCode build and AURA E2E NOT RUN by this phase"
  return 0
}

if phase_enabled "arm64-probe"; then
  t0="$SECONDS"
  mkdir -p "$OUT_DIR/arm64-probe"
  if run_embedded_arm64_probe "$OUT_DIR/arm64-probe" >"$OUT_DIR/arm64-probe/probe.log" 2>&1; then
    cp "$OUT_DIR/arm64-probe/probe.log" "$OUT_DIR/logs/arm64-probe.log" 2>/dev/null || true
    record_check "arm64-probe" "arm64-probe" "18" "PASS" "$((SECONDS - t0))" "Minimal ARM64 fixture build, apksigner & 16KB zipalign verified (see arm64-probe/checksums.txt)"
  else
    cp "$OUT_DIR/arm64-probe/probe.log" "$OUT_DIR/logs/arm64-probe.log" 2>/dev/null || true
    probe_err="$(tail -n 1 "$OUT_DIR/arm64-probe/probe.log" 2>/dev/null || echo "arm64-probe failed")"
    record_check "arm64-probe" "arm64-probe" "18" "FAIL" "$((SECONDS - t0))" "$probe_err"
  fi
fi

# Generate master SUMMARY.md & results.json
node "$REPORT_SCRIPT" "$OUT_DIR"
echo ""
echo "[aura-verify] Summary written to: $OUT_DIR/SUMMARY.md"
echo "[aura-verify] JSON written to:    $OUT_DIR/results.json"
exit "$OVERALL_FAILED"
