#!/usr/bin/env node
/**
 * Karakuri Harness unified synchronous guard runner (pre-commit, PostToolUse hook, and CI).
 * Executes immutable Core guards (`core-guards.mjs`) and, if present, loads
 * repository-specific Overlay guards from `scripts/guards/repo-guards.mjs` (or `.cjs`),
 * falling back to the host repo's sibling `repo-guards.mjs` when running against minimal
 * fixture directories unless disabled via `skipRepoGuards: true` / `useHostRepoGuards: false`.
 *
 * Design principles:
 * - Zero external dependencies (runs on standard Node 22+).
 * - Synchronous `runGuards(...)` API compatible with both sync and `await` callers.
 * - Cannot be bypassed with inline ignore comments.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  isTextCodeFile,
  listTrackedFiles,
  loadShipConfigSafe,
  runCoreGuards,
} from "./core-guards.mjs";

const req = createRequire(import.meta.url);
const HOST_GUARDS_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveRepoGuardsPath(resolvedRoot, options = {}) {
  if (options.skipRepoGuards === true) return null;

  for (const name of ["repo-guards.mjs", "repo-guards.cjs"]) {
    const candidate = path.join(resolvedRoot, "scripts", "guards", name);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  if (options.useHostRepoGuards !== false) {
    for (const name of ["repo-guards.mjs", "repo-guards.cjs"]) {
      const sibling = path.join(HOST_GUARDS_DIR, name);
      if (fs.existsSync(sibling)) {
        return sibling;
      }
    }
  }

  return null;
}

export function runGuards(repoRoot, options = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const { changedOnly = false } = options;
  const config = options.config || loadShipConfigSafe(resolvedRoot);
  const files = options.files || listTrackedFiles(resolvedRoot, changedOnly);
  const violations = [];

  runCoreGuards(resolvedRoot, {
    changedOnly,
    config,
    files,
    violations,
  });

  const shouldCheck = (targetRel) => !changedOnly || files.includes(targetRel);
  const addViolation = (ruleId, file, line, detail, remediation) => {
    violations.push({ ruleId, file, line, detail, remediation });
  };
  const readText = (rel) => fs.readFileSync(path.join(resolvedRoot, rel), "utf8");

  const repoGuardsAbs = resolveRepoGuardsPath(resolvedRoot, options);
  if (repoGuardsAbs) {
    try {
      const resolvedPlugin = req.resolve(repoGuardsAbs);
      if (repoGuardsAbs.endsWith(".cjs")) {
        delete req.cache[resolvedPlugin];
      }
      const plugin = req(resolvedPlugin);
      if (typeof plugin.runRepoGuards === "function") {
        const res = plugin.runRepoGuards({
          repoRoot: resolvedRoot,
          files,
          changedOnly,
          config,
          shouldCheck,
          addViolation,
          readText,
          isTextCodeFile,
        });
        if (res && typeof res.then === "function") {
          throw new Error("repo-guards.mjs runRepoGuards() must be synchronous (returned a Promise).");
        }
      }
    } catch (err) {
      addViolation(
        "repo-guards-load-error",
        "scripts/guards/repo-guards.mjs",
        1,
        `Failed to execute repo-guards plugin: ${err.message}`,
        "Fix syntax or runtime errors in scripts/guards/repo-guards.mjs (ensure runRepoGuards is synchronous).",
      );
    }
  }

  return {
    passed: violations.length === 0,
    checkedFiles: files.length,
    changedOnly,
    violationCount: violations.length,
    violations,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const changedOnly = args.has("--changed-only");
  const asJson = args.has("--json");
  const repoRoot = process.cwd();
  const cfg = loadShipConfigSafe(repoRoot);
  const projectName = cfg?.project?.name || "Karakuri";
  const report = runGuards(repoRoot, { changedOnly, config: cfg });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.passed) {
    console.log(
      `OK: ${projectName} non-ignorable guards passed (${report.checkedFiles} files checked${changedOnly ? ", changed-only" : ""}).`,
    );
  } else {
    console.error(`GUARD FAILED (${report.violationCount} violation(s)):`);
    for (const v of report.violations) {
      console.error(`- ${v.file}:${v.line} [${v.ruleId}] ${v.detail}`);
      console.error(`  Remediation: ${v.remediation}`);
    }
  }
  process.exit(report.passed ? 0 : 1);
}
