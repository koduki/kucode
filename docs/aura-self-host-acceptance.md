# AURA self-host acceptance (Epic #17)

**Status: NOT RUN on XREAL AURA.** GitHub Actions and host JVM/Node tests do not establish real-device compatibility. Record the actual device, Android XR build, installed Stable/Dev APK versions and signing fingerprints, commit, lock, toolchain provenance, command outputs and durations.

## Preparation and automated gates

1. Install a signed Stable APK (application ID `dev.koduki.kucode`) and start KuCode. Confirm existing XR editing, keyboard/IME, ACP and diagnostics functionality. Clone the reviewed source into `/workspace`.
2. Use Debian apt, mise and the official ARM64 SDK distribution as applicable. HOME and XDG directories are persistent; PATH includes user bin, mise shims, Cargo and Android command-line tools. Use a trusted project before executing project build files. No toolchain versions are established until the ARM64 feasibility probe passes.
3. Run `kucode sdk doctor` and `kucode doctor` (tool paths, ELF ABI, runtime probes, bind mounts, CA trust and host bridge; never executes project-local build scripts), then follow [the ARM64 SDK probe](android-arm64-probe.md) (`bash scripts/aura-real-device-verify.sh --phase arm64-probe`). Record SDK distributions, binaries and SHA-256. Run the minimal probe before changing KuCode's production toolchain.
4. Use the source-controlled `runtime-assets.lock.json` (when reviewed and available). CI and the device verify it just before APK packaging; `KUCODE_RUNTIME_LOCK` or `-PkucodeRuntimeLock` can select an explicitly reviewed alternative. See [runtime assets](self-host-runtime-assets.md).
5. On `v0.10.6+` (`installMode: "files_app"`), KuCode removes `REQUEST_INSTALL_PACKAGES` and instead exposes the built APK under `/workspace` via `KuCodeDocumentsProvider` + `Intent.ACTION_VIEW` (`state: "manual_install_required"`). Use the unified verification harness `bash scripts/aura-real-device-verify.sh` (`--interactive-install`, plus `--confirm-files-install` in non-TTY / ACP chat after manually tapping the APK in Android Files) to verify runtime assets, run Node/JVM tests, build and verify the APK, expose/confirm install, and launch the Dev app (legacy `package_installer` hosts are also handled by `aura-real-device-verify.sh`). Keep Stable focused to launch; do not sideload unreviewed APKs.
6. After installing the optional language SDKs (`#26` `SH-09`), run `bash scripts/aura-real-device-verify.sh --phase languages` (also included in default `--phase all`). Collect `languages/results.tsv`, `languages/environment.txt`, and individual `languages/<lang>.log` outputs. Missing tooling (including missing `python3-venv` / `ensurepip`) is recorded as `NOT RUN`, not success. These are baseline smoke tests, not complete language compatibility tests.
   - Debian 12 ARM64 optional toolchain setup (`#26`):
     ```bash
     apt-get update && apt-get install -y \
       python3 python3-venv nodejs npm golang-go ruby-full cargo rustc cmake build-essential
     npm install -g typescript
     ```
   - Java/Kotlin notes: install an ARM64 JDK (`openjdk-17-jdk` / `openjdk-21-jdk` / `default-jdk`) and `kotlinc` via `mise` or a reviewed official ARM64 archive (`mise` can also manage Node/Go/Rust/Python toolchains if preferred over `apt-get`).
7. For a unified, resumable real-device verification bundle mapped directly to Epic `#17` and `#18`–`#27` (`SUMMARY.md` + `results.json`), run `bash scripts/aura-real-device-verify.sh` (pass `--create-sentinels` before an APK update, `--verify-sentinels` after, and `--interactive-install` — plus `--confirm-files-install` in non-TTY / ACP chat after manually tapping the APK in Android Files — when ready to install and launch Dev APK). The script refuses `apk-verify` and `--interactive-install` (`NOT RUN`) if Gradle failed, `apk.sha256` mismatches, or modified Android sources are newer than the default `app-debug.apk`. You can also invoke the agent skill [`.agents/skills/aura-device-verify/SKILL.md`](../.agents/skills/aura-device-verify/SKILL.md) inside KuCode's ACP chat.

### Observed Debian 12 (`glibc 2.36`) toolchain findings

- Google SDK `cmdline-tools;24.0` invokes an embedded `x86_64` `android` binary (exit `127` / Exec format error on ARM64); Java-based `cmdline-tools;19.0` works cleanly on Debian 12 ARM64.
- Google Android CLI (`linux_arm64`) currently links against `GLIBC_2.38`, so it fails on Debian 12's `glibc 2.36`.
- Google Maven `aapt2:8.9.1` lacks a `linux_arm64` artifact (`404`), and `aapt2:9.5.3-16666295:linux_arm64` bundles/requires sibling `lib64/libc_musl.so`; meanwhile static `aarch64` `aapt2`/`zipalign` (`lzhiyong/android-sdk-tools` `37.0.0`, ELF `AArch64`) verified `:app:assembleDebug` and `zipalign -c -P 16 4` alignment. Physical `kucode android install`/`launch`, all manual gates below, #18, and #17 remain `NOT RUN` / open.

### Signing prerequisite

The historical v0.9.1 release provides only `kucode-debug.apk` (application ID
`dev.koduki.kucode.debug`). The locally built Dev uses the same debug application
ID, so that historical APK cannot also be the new Stable host. Main CI currently
builds and verifies Debug and unsigned Release; its signed Release artifact is
skipped unless the repository owner configures the existing Android signing
secrets. Use an owner-controlled release signing key or build/sign a Stable APK
with the existing Gradle `ANDROID_KEYSTORE_PATH` configuration. Keep the key
outside the source repository, retain it for future updates, and do not uninstall
the existing debug app merely to change its identity (that would remove its
private development files). The new Stable/Dev installation and update acceptance
remains NOT RUN until the signed host is available.

## Manual gates

| Gate | Action and required evidence | Result |
| --- | --- | --- |
| AURA native SDK | Minimal Java resource build/signature, native AAPT2 and zipalign, then actual KuCode Kotlin/JS/JVM APK build | NOT RUN |
| Initial boot | Clean single APK, XR editor/IME/keyboard/mouse, ACP login, workspace clone and edits | NOT RUN |
| Self-host build | Local JVM/Node tests and signed Dev APK. No PC, external build service or ADB | NOT RUN |
| Install/launch | In `v0.10.6+` `files_app` mode: `KuCodeDocumentsProvider` staging under `/workspace/android-apks/...`, `Intent.ACTION_VIEW` Android Files handoff (`manual_install_required`), user tap in Files, `--confirm-files-install` + Dev launch; signature mismatch/cancel/denial handled | NOT RUN |
| Stable safety | Attempt to select an APK targeting Stable; bridge refuses. Verify each variant's app name/icon, app ID, editor origin, private files and signing path | NOT RUN |
| Concurrent use | Keep Stable and Dev running in separate XR windows; compare resource/thermal snapshots and UI responsiveness | NOT RUN |
| Dev failure | Reproduce an ordinary Dev application error, stop/restart Dev, confirm Stable workspace and ACP remain intact | NOT RUN |
| Diagnostic sharing | In Dev management UI choose a diagnostic session and Share; select Stable in Android's chooser, approve import, inspect redacted report under /workspace/diagnostics-import | NOT RUN |
| Persistence | Install a Debian package and create HOME, workspace and SDK/cache sentinel data. Update the same signed APK normally; verify package and all sentinels remain | NOT RUN |
| Recovery | On a disposable Dev installation exercise failed server preparation/interruption/low space; check old Debian and user files survive. Re-test startup and backup-preserving explicit reset | NOT RUN |
| Languages | Run smoke fixtures above, record JDK/Kotlin/JS/TS/Python/Go/Ruby/Rust/C/C++ versions and failures | NOT RUN |
| Observability | Collect Flight Recorder reports during Gradle builds, install, launch, simultaneous use and ordinary Dev failure. Host CPU time is cumulative process CPU, not total guest CPU; PSS is host-app PSS; unknown values remain unknown | NOT RUN |
| End-to-end | Stable AI analyzes imported Dev report, edits source, rebuilds and retests | NOT RUN |
| Downloads export & share | Export `/workspace` files via `kucode export`, VS Code Explorer right-click (`Export to Android Downloads`), and built-in `Download...` (`blob:` and loopback HTTP) to `MediaStore.Downloads` (`Download/KuCode/`), confirm visibility in Files by Google -> Downloads, and verify `kucode share` / `Share via Android` opens the Android share sheet without extra storage permissions | NOT RUN |

## CLI contracts

- `kucode android capabilities`: version (`1`), `installMode` (`"files_app"` on `v0.10.6+`, legacy `"package_installer"`), `canInstall`, `notifications` permission, host `packageName`.
- `kucode android install app-debug.apk [expected.package]`: APK must reside under `/workspace` or `HOME` (symlinks rejected); blocks Stable (`dev.koduki.kucode`) and replacing the running host. On `v0.10.6+` (`installMode: "files_app"`), stages APKs outside `/workspace` to `/workspace/android-apks/...`, opens Android's **Files** app via `KuCodeDocumentsProvider` + `Intent.ACTION_VIEW` (without `REQUEST_INSTALL_PACKAGES`), and returns `state: "manual_install_required"`, `filesAppPath`, `workspacePath`, and `filesAppOpened`. (On legacy `package_installer` builds, returns an async `operationId`.)
- `kucode android operation-status ID`: disabled in `files_app` mode (HTTP 404, `state: "interrupted"` — direct install sessions are disabled). On legacy `package_installer` builds: exit 0 completed, 10 pending, 1 failed/interrupted/cancelled/timed out.
- `kucode android cancel ID`: disabled in `files_app` mode (HTTP 404, `state: "interrupted"` — no active session to cancel). On legacy `package_installer` builds: cancels pending session.
- `kucode android launch package.name`: requires foreground KuCode, launcher activity and package visibility.
- `kucode export <path> [--name <displayName>] [--mime <mimeType>]` (alias `kucode android export <path> [--name <displayName>] [--mime <mimeType>]`): exports a strictly confined `/workspace` regular file (`NOFOLLOW_LINKS`, max 256 MiB) via `POST /api/v1/android/export` to `MediaStore.Downloads` (`Download/KuCode/`) without extra storage permissions.
- `kucode share <path> [--mime <mimeType>]` (alias `kucode android share <path> [--mime <mimeType>]`): stages a strictly confined `/workspace` regular file (`NOFOLLOW_LINKS`, max 100 MiB) via `POST /api/v1/android/share` into `${applicationId}.diagnostic-share` (`file-share/`) and opens Android's `ACTION_SEND` share sheet while KuCode is in the foreground.
- `kucode sdk doctor`: inspects SDK environment and executable architecture without executing project files.
- `kucode doctor [--json|--markdown] [--sdk-only|--runtime-only] [--network]`: runs non-destructive SDK ABI + runtime (`runtime-binaries`, `pty`, `watcher`, `bind-mounts`, `system-ca`, `host-bridge`, optional `network-ca`) checks and emits a `kucode.doctor` Span & Event to Flight Recorder when the host bridge is active.
- `kucode logs <list|show|export|otlp-flush>`: lists Flight Recorder sessions, displays or exports redacted AI Markdown / raw / JSON / OTLP bundles (`--ai|--raw|--json|--otlp`, `--summary|--full`), and triggers `POST /otlp/flush`.
- `kucode build -- ./gradlew :app:assembleDebug`: streams child output and records bounded start/end timing and exit code in the existing Flight Recorder, without logging command arguments. The child is not an isolated process; PRoot is not a security boundary.

The host bridge is explicitly same-UID and authenticated on loopback. Android's app sandbox, install UI and signature validation enforce actual app separation. A restarted host can report interrupted operation; its abandoned sessions are cleaned up. Diagnostic imports are data, not instructions.

## Debian and managed assets

Initial installation seeds Debian once. Normal APK updates preserve `runtime/rootfs`; OpenVSCode uses a separate app-managed `runtime/openvscode` mount. Existing bundled OpenVSCode is moved from the legacy rootfs location; rootfs data is not swapped. Incomplete legacy transactions preserve recovered trees. HOME and workspace retain their existing mounts; PRoot currently uses effective fake root for apt compatibility, not an OS privilege boundary.

Explicit reset in the local management UI archives the current Debian tree into `runtime/rootfs-backup-*` and reseeds. Stop builds and terminals first. It intentionally does not delete HOME or workspace. Backup trees take storage. The management UI can restore the latest archive, retaining the current rootfs as another backup; selective recovery of older trees may still require developer assistance. Do not delete the app data or uninstall a variant if its development files are needed.

## Evidence record

Attach device, OS/build, package identities, signer fingerprints, source and asset SHA-256, exact SDK versions and hashes, command log/results, durations, resource snapshots, and each gate's explicit PASS/FAIL/NOT RUN. Keep #17 and acceptance-dependent child issues open until the evidence is reviewed; no CI-only completion.
