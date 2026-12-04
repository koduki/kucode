#!/usr/bin/env node
/**
 * Antigravity PreToolUse hook for run_command (karakuri-harness Core):
 * blocks destructive git operations, hook bypass flags (--no-verify),
 * root filesystem deletion, secret leaks, and config-driven `commandGuards`
 * defined in `.agents/ship.config.json`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadShipConfig } from "./state.mjs";

const BLOCKED_COMMAND_RULES = [
  {
    id: "no-verify-bypass",
    re: /\bgit\s+(?:commit|push)\b[^\n]*--no-verify\b/,
    reason: "Bypassing git pre-commit guards with --no-verify is forbidden.",
  },
  {
    id: "no-force-push",
    re: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|\s-f\b)/,
    reason: "Force pushing is forbidden; push normal commits or escalate to the human.",
  },
  {
    id: "no-hard-reset-or-clean",
    re: /\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f)/,
    reason: "Destructive git reset/clean commands are blocked to preserve workspace state.",
  },
  {
    id: "no-root-rm",
    re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\s+\/(?:\s|$)/,
    reason: "Destructive root filesystem deletion is blocked.",
  },
  {
    id: "no-secret-echo",
    re: /\b(?:gh\s+auth\s+token|printenv\s+(?:GH_TOKEN|GITHUB_TOKEN|ANDROID_KEYSTORE_BASE64|ANDROID_KEYSTORE_PASSWORD|OPENAI_API_KEY|GEMINI_API_KEY))\b/,
    reason: "Printing authentication tokens or signing secrets is forbidden.",
  },
];

export function evaluateCommand(commandLine, options = {}) {
  const cmd = String(commandLine || "");
  for (const rule of BLOCKED_COMMAND_RULES) {
    if (rule.re.test(cmd)) {
      return {
        decision: "deny",
        reason: `[${rule.id}] ${rule.reason}`,
      };
    }
  }

  const customRules = Array.isArray(options?.config?.commandGuards) ? options.config.commandGuards : [];
  for (const rule of customRules) {
    if (!rule || !rule.pattern) continue;
    let re;
    try {
      re = rule.pattern instanceof RegExp ? rule.pattern : new RegExp(rule.pattern, rule.flags || "");
    } catch {
      continue;
    }
    if (re.test(cmd)) {
      const id = rule.id || "repo-command-guard";
      const reason = rule.reason || "Blocked by repository commandGuards policy.";
      return {
        decision: "deny",
        reason: `[${id}] ${reason}`,
      };
    }
  }

  return { decision: "allow" };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const raw = fs.readFileSync(0, "utf8").trim();
  const payload = raw ? JSON.parse(raw) : {};
  const cmd = payload?.toolCall?.args?.CommandLine ?? "";
  const cwd = payload?.workspacePaths?.[0] || process.cwd();
  const config = loadShipConfig(cwd);
  console.log(JSON.stringify(evaluateCommand(cmd, { config })));
}
