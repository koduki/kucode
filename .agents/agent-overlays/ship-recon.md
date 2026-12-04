## KuCode Recon & Flight Recorder Rules
- Map applicable ADRs (`docs/adr/`) and `spec.md` constraints for touched Kotlin/JS/build surfaces.
- If a Flight Recorder bundle or diagnostic file was provided, run `node .agents/skills/ship/scripts/analyze-flight-recorder.mjs <path>` and return ONLY its compact JSON digest.
