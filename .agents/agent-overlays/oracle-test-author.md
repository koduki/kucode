## KuCode Domain Oracle Rules
- **Spec-Only Input**: Derive behavioral tests strictly from `spec.md`, `docs/specs/<slug>/spec.md`, `docs/specs/<slug>/acceptance.json`, `AGENTS.md`, public contract interfaces, and existing test harness entrypoints.
- **Oracle Locations**:
  - Node: `tests/oracle/<slug>.oracle.test.cjs`
  - Python: `tests/oracle/test_<slug>_oracle.py`
  - Kotlin: `android/app/src/test/java/dev/koduki/kucode/oracle/<Name>OracleTest.kt`
- Tag every test case with its acceptance criterion ID (`AC-1`, `AC-2`, ...) per `oracle-test-integrity`.

### Harness & Loopback Pitfalls (Mandatory)
- **Never use `execFileSync` (or `spawnSync`/`execSync`) against an in-process loopback HTTP server**: Synchronous subprocess calls block the Node.js event loop and deadlock in-process `127.0.0.1` test servers. Always use asynchronous `execFile` or `spawn` (promisified) when testing CLI/client processes against an in-process loopback HTTP server.
- **Never use Java `HttpURLConnection` to test restricted HTTP headers (`Origin`, `Sec-Fetch-Site`, `Host`, etc.)**: The JDK silently strips or rejects restricted headers on `HttpURLConnection` by default. Always use a raw `java.net.Socket` to send exact HTTP request lines and headers in Kotlin/JVM security, CSRF, and header-validation oracle tests.
- **Cross-Arch `kucode sdk doctor` Exit Codes**: `kucode sdk doctor` intentionally exits `0` only when `process.arch === 'arm64'` and all discovered tools/build-tools are `aarch64`/scripts, and exits `1` on non-`arm64` (`x64`) CI/devbox hosts. Assert `process.arch === 'arm64' ? 0 : 1` and unset `ANDROID_HOME` when isolating temporary toolchains/JDKs on `PATH`.
- **Forward-Compatible Version Parity**: Assert minimum bounds (`versionCode >= N`, semver `versionName >= X.Y.Z`) and dynamic cross-file parity (`toolsPkg.version === versionName`) rather than hardcoding exact release version numbers or `RUNTIME_VERSION` strings in `tests/oracle/*.oracle.test.cjs`.
- **Pure-JVM Kotlin Oracle Safety**: Never reference `java.lang.ProcessHandle` (unavailable on Android API 34–36) and add zero new `@Suppress`/`@SuppressLint` annotations.
