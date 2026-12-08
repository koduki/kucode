# AURA Android ARM64 probe (SH-01)

Status: NOT RUN on AURA. This is a minimal SDK compatibility experiment, not a KuCode production toolchain upgrade.

Candidate matrix (2026-11-25):
- AGP 9.5.1, Gradle 9.6.0, compile SDK 37, Build Tools 36.0.0 (AGP 9.5 compatibility table: https://developer.android.com/build/releases/agp-9-5-0-release-notes).
- JDK 25 LTS candidate; record actual distribution and version (AGP minimum 17).
- Google Android CLI Linux ARM64 1.1.16919734 (https://developer.android.com/tools/agents/android-cli/release-notes, https://developer.android.com/tools/agents/android-cli/download).
- Native ARM64 aapt2 and zipalign; Android CLI availability does not establish availability of its SDK payloads. Use independently verified upstream artifacts, and document source/version/hash for any fallback. Do not use x86 emulation.

Install SDK/JDK/Gradle using reviewed official distributions (or a reviewed ARM64 fallback), set ANDROID_HOME and optionally KUCODE_AAPT2 and KUCODE_GRADLE, then run inside AURA's Linux environment:

```bash
bash scripts/aura-real-device-verify.sh --phase arm64-probe
```

The probe checks host ABI and actual ELF headers, compiles a resource-bearing Java app with AGP 9.5.1, runs a JVM test, produces a signed debug APK, verifies signature/alignment and records checksums and logs. The fixture is separate from production KuCode; successful results do not prove Kotlin/PRoot/native runtime packaging compatibility. Record AURA model, Android build, runtime version, SDK download provenance and exact tool hashes with the report. Redact credentials before sharing logs.

Next gates: Kotlin compilation, Gradle daemon/child processes/file watching, actual KuCode build using #20 assets, then #27 E2E. Do not mark #18 done before real AURA evidence. No ADB required.

## Verified Debian 12 (`glibc 2.36`) XREAL AURA toolchain findings

Partial diagnostics observed in KuCode's Debian 12 (`glibc 2.36`) ARM64 PRoot environment (full SH-01 probe checklist and #18 remain open / `NOT RUN` pending complete evidence):
- Google SDK `cmdline-tools;24.0` invokes an embedded `x86_64` `android` binary (exit `127` / Exec format error on ARM64); Java-based `cmdline-tools;19.0` works cleanly on Debian 12 ARM64.
- Google Android CLI (`linux_arm64`) currently links against `GLIBC_2.38`, so it fails on Debian 12's `glibc 2.36`.
- Google Maven `aapt2:8.9.1` lacks a `linux_arm64` artifact (`404`), and `aapt2:9.5.3-16666295:linux_arm64` bundles/requires sibling `lib64/libc_musl.so`; meanwhile static `aarch64` `aapt2`/`zipalign` (`lzhiyong/android-sdk-tools` `37.0.0`, ELF `AArch64`) verified `:app:assembleDebug` and `zipalign -c -P 16 4` alignment. Physical `kucode android install`/`launch` and #18 acceptance remain `NOT RUN`.

### Adopted Debian 12 ARM64 matrix auto-detection

`--phase arm64-probe` auto-detects the verified Debian 12 ARM64 adopted set (`compileSdk=36`, `build-tools/35.0.0`, AGP `8.9.1`, `android/gradlew` `8.11.1`) when present, and supports `KUCODE_PROBE_COMPILE_SDK`, `KUCODE_BUILD_TOOLS`, `KUCODE_PROBE_AGP`, and `KUCODE_GRADLE` overrides (such as testing the API 37 / AGP 9.5.1 / Build Tools 36.0.0 candidate matrix).
