#!/usr/bin/env node
/**
 * Config-driven clean-room oracle test discoverer and runner (karakuri-harness Core).
 * Reads `oracleTesting.discovery` and `oracleTesting.locations` from `.agents/ship.config.json`
 * (falling back to the host repository's `.agents/ship.config.json` when invoked on minimal
 * temp fixture directories that omit `.agents/ship.config.json`).
 *
 * Options:
 *   --require-non-empty : fail if zero oracle test files exist (used after S3a).
 *   --json              : print machine-readable summary.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOST_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function loadShipConfigWithFallback(repoRoot) {
  const cfgPath = path.join(repoRoot, ".agents", "ship.config.json");
  if (fs.existsSync(cfgPath)) {
    try {
      return JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch {
      return {};
    }
  }
  const hostCfgPath = path.join(HOST_REPO_ROOT, ".agents", "ship.config.json");
  if (fs.existsSync(hostCfgPath)) {
    try {
      return JSON.parse(fs.readFileSync(hostCfgPath, "utf8"));
    } catch {
      return {};
    }
  }
  return {};
}

function inferJvmDirsFromLocations(locations = {}) {
  const inferred = [];
  for (const [key, pattern] of Object.entries(locations || {})) {
    if (typeof pattern !== "string") continue;
    const clean = pattern.replace(/\\/g, "/");
    if (clean.endsWith("OracleTest.java") || clean.endsWith("OracleTest.kt")) {
      const dir = path.posix.dirname(clean);
      const suffix = clean.endsWith(".kt") ? "OracleTest.kt" : "OracleTest.java";
      if (dir && dir !== ".") {
        inferred.push({
          key,
          dir,
          suffix,
          note: `JVM oracle tests under ${dir} execute via the repository's Gradle/JVM test runner.`,
        });
      }
    }
  }
  return inferred;
}

export function discoverOracleTests(repoRoot) {
  const cfg = loadShipConfigWithFallback(repoRoot);
  const discovery = cfg?.oracleTesting?.discovery || {};
  const nodeDirRel = discovery.nodeDir || "tests/oracle";
  const pythonDirRel = discovery.pythonDir || "tests/oracle";

  const nodeFiles = [];
  const pythonFiles = [];
  const jvmFiles = [];
  const jvmNotes = [];
  const javaNotes = [];
  const kotlinNotes = [];

  const nodeDirAbs = path.join(repoRoot, nodeDirRel);
  if (fs.existsSync(nodeDirAbs)) {
    for (const entry of fs.readdirSync(nodeDirAbs, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".oracle.test.cjs")) {
        nodeFiles.push(path.posix.join(nodeDirRel.replace(/\\/g, "/"), entry.name));
      }
    }
  }

  const pythonDirAbs = path.join(repoRoot, pythonDirRel);
  if (fs.existsSync(pythonDirAbs)) {
    for (const entry of fs.readdirSync(pythonDirAbs, { withFileTypes: true })) {
      if (entry.isFile() && /^test_.*_oracle\.py$/.test(entry.name)) {
        pythonFiles.push(path.posix.join(pythonDirRel.replace(/\\/g, "/"), entry.name));
      }
    }
  }

  const jvmDirs = Array.isArray(discovery.jvmDirs)
    ? discovery.jvmDirs
    : inferJvmDirsFromLocations(cfg?.oracleTesting?.locations);

  const seenJvm = new Set();
  for (const spec of jvmDirs) {
    if (!spec?.dir) continue;
    const suffix = spec.suffix || "OracleTest.java";
    const absDir = path.join(repoRoot, spec.dir);
    let foundInDir = 0;
    if (fs.existsSync(absDir)) {
      for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(suffix)) {
          const rel = path.relative(repoRoot, path.join(absDir, entry.name)).replace(/\\/g, "/");
          if (!seenJvm.has(rel)) {
            seenJvm.add(rel);
            jvmFiles.push(rel);
            foundInDir += 1;
          }
        }
      }
    }
    if (foundInDir > 0 && spec.note) {
      jvmNotes.push(spec.note);
      if (suffix.endsWith(".java")) javaNotes.push(spec.note);
      if (suffix.endsWith(".kt")) kotlinNotes.push(spec.note);
    }
  }

  const sortedJvm = jvmFiles.sort();
  const javaFiles = sortedJvm.filter((f) => f.endsWith(".java"));
  const kotlinFiles = sortedJvm.filter((f) => f.endsWith(".kt"));

  return {
    nodeFiles: nodeFiles.sort(),
    pythonFiles: pythonFiles.sort(),
    jvmFiles: sortedJvm,
    javaFiles,
    kotlinFiles,
    jvmNotes,
    javaNotes,
    kotlinNotes,
    pythonDir: pythonDirRel,
    total: nodeFiles.length + pythonFiles.length + sortedJvm.length,
  };
}

export function runOracleSuites(repoRoot, options = {}) {
  const { requireNonEmpty = false } = options;
  const discovered = discoverOracleTests(repoRoot);
  const runs = [];
  let passed = true;

  if (requireNonEmpty && discovered.total === 0) {
    return {
      passed: false,
      discovered,
      runs,
      error: "No oracle test files found in configured oracle directories despite --require-non-empty.",
    };
  }

  if (discovered.nodeFiles.length > 0) {
    const res = spawnSync(process.execPath, ["--test", ...discovered.nodeFiles], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    runs.push({
      runner: "node",
      files: discovered.nodeFiles,
      exitCode: res.status ?? 1,
      output: `${res.stdout || ""}\n${res.stderr || ""}`.trim().slice(-2000),
    });
    if (res.status !== 0) passed = false;
  }

  if (discovered.pythonFiles.length > 0) {
    const res = spawnSync("python3", ["-m", "unittest", "discover", "-s", discovered.pythonDir, "-p", "test_*_oracle.py", "-v"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    runs.push({
      runner: "python",
      files: discovered.pythonFiles,
      exitCode: res.status ?? 1,
      output: `${res.stdout || ""}\n${res.stderr || ""}`.trim().slice(-2000),
    });
    if (res.status !== 0) passed = false;
  }

  return {
    passed,
    discovered,
    jvmNote: discovered.jvmNotes.length > 0 ? discovered.jvmNotes.join(" ") : null,
    javaNote:
      discovered.javaFiles.length > 0
        ? discovered.javaNotes.join(" ") || "Java oracle tests execute via Gradle."
        : null,
    kotlinNote:
      discovered.kotlinFiles.length > 0
        ? discovered.kotlinNotes.join(" ") || "Kotlin oracle tests execute via Gradle."
        : null,
    runs,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const result = runOracleSuites(process.cwd(), {
    requireNonEmpty: args.has("--require-non-empty"),
  });

  if (args.has("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.passed) {
    console.log(
      `OK: Oracle test runner passed (node=${result.discovered.nodeFiles.length}, python=${result.discovered.pythonFiles.length}, jvm=${result.discovered.jvmFiles.length}).`,
    );
  } else {
    console.error("ORACLE TESTS FAILED:");
    if (result.error) console.error(result.error);
    for (const r of result.runs) {
      if (r.exitCode !== 0) {
        console.error(`[${r.runner}] exit=${r.exitCode}\n${r.output}`);
      }
    }
  }
  process.exit(result.passed ? 0 : 1);
}
