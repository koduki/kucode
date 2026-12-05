## KuCode Verification & Truthfulness Rules
- Execute `verification.gradle` when Kotlin/Gradle files changed and Android SDK is present.
- Always include `"physical_device_status": "NOT RUN"` in the structured report whenever XREAL AURA real-device checks were not executed on hardware.
- **Strictly Serial Verification**: Execute verification suites strictly sequentially (never run `node --test` concurrently with Gradle, oracle, or Python suites) to prevent CPU-contention timing flakes.
