# .agents/skills/ship/workflows/build_and_verify.py
# Antigravity Dynamic Workflow (Desktop App / CLI counterpart to /ship S3a + S3b).
# Dynamically reads `.agents/ship.config.json` (karakuri-harness Core).
# Implements:
# - Phase 1 (S3a): Clean-Room Oracle Test Author (completely separate agent process,
#   spec-only before implementation begins, pre-impl Red check, then lock-oracle)
# - Phase 2/3 (S3b): Bounded parallel Wave 1 (1 file = 1 worker) + sequential Wave 2
#   with locked oracle tests (coding agents cannot edit oracle tests)
# - Phase 4: Serial critical-section verification (guards + oracle + unit tests, max 2 retries)
# - Clean main context: returns ONLY map, changed files, and structured results

import asyncio
import json
from pathlib import Path


def _load_ship_config():
    cfg_path = Path(".agents/ship.config.json")
    if cfg_path.is_file():
        return json.loads(cfg_path.read_text(encoding="utf-8"))
    return {}


_cfg = _load_ship_config()
_project = _cfg.get("project", {})
_project_name = _project.get("name", "Project")
_normative_specs = _project.get("normativeSpecs", ["spec.md"])
_default_spec = _normative_specs[0] if _normative_specs else "spec.md"
_oracle_locs = _cfg.get("oracleTesting", {}).get("locations", {})
_layers = _cfg.get("layers", {})
_wave1_desc = _layers.get("wave1Description", "Independent core/library/module changes with strictly disjoint owned_files.")
_wave2_desc = _layers.get("wave2Description", "Integration / server / host wiring dependent on Wave 1.")
_verification = _cfg.get("verification", {})

MAX_CONCURRENCY = int(_cfg.get("execution", {}).get("concurrency", {}).get("multiLayerMax", 3))
MAX_RETRIES = int(_cfg.get("execution", {}).get("maxRetries", {}).get("impl", 2))

spec_path = args.get("spec_path", _default_spec)
acceptance_path = args.get("acceptance_path", "")
skip_oracle = bool(args.get("oracle_already_locked", False))

_oracle_lines = "\n".join(f"- `{k}`: `{v}`" for k, v in _oracle_locs.items()) or "- `node`: `tests/oracle/<slug>.oracle.test.cjs`"

_verify_cmds = []
for key in ("guards", "oracle", "syntax", "tests", "optional"):
    val = _verification.get(key)
    if isinstance(val, str) and val.strip():
        _verify_cmds.append(f"- `{key}`: `{val}`")
    elif isinstance(val, list):
        for idx, item in enumerate(val, start=1):
            if isinstance(item, str) and item.strip():
                _verify_cmds.append(f"- `{key}[{idx}]`: `{item}`")
_verify_block = "\n".join(_verify_cmds) or "- `guards`: `node scripts/guards/run-all-guards.mjs`\n- `oracle`: `node scripts/guards/run-oracle-tests.mjs`"

oracle_files = []
if not skip_oracle:
    phase("1. S3a Clean-Room Spec-Derived Oracle Test Authoring (Before Implementation)")
    oracle_result = await agent(
        "You are an independent CLEAN-ROOM ORACLE TEST AUTHOR running BEFORE implementation.\n"
        f"Read ONLY `{spec_path}`, `{acceptance_path}`, `AGENTS.md`, `.agents/rules/*.md`, and public contract/test entrypoints.\n"
        "DO NOT plan or modify production code (PreToolUse hook blocks non-oracle edits during S3a).\n"
        "Author behavioral E2E / integration / contract oracle tests strictly from the specification:\n"
        f"{_oracle_lines}\n"
        "Tag each test with its acceptance criterion ID (AC-1, AC-2, ...). Run the new oracle tests to verify "
        "pre-implementation Red failure, then lock them via `node .agents/skills/ship/scripts/state.mjs lock-oracle --files <csv> --red-verified`.",
        schema={
            "type": "object",
            "properties": {
                "oracle_files": {"type": "array", "items": {"type": "string"}},
                "pre_impl_red_verified": {"type": "boolean"},
                "covered_criteria": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["oracle_files", "pre_impl_red_verified", "covered_criteria"],
        },
        role="Clean-Room Oracle Author",
        model="pro",
    )
    oracle_files = oracle_result["oracle_files"]
    log("Oracle tests locked before implementation:", oracle_result)

phase(f"2. Plan {_project_name} Layers & Disjoint File Ownership")
plan = await agent(
    f"Read ONLY `{spec_path}`, `AGENTS.md`, `.agents/ship.config.json`, `.agents/rules/*.md`, and relevant file paths (do not dump full files). "
    f"Decompose the approved contract into {_project_name} implementation layers:\n"
    f"- Wave 1 (parallel, strictly disjoint owned_files): {_wave1_desc}\n"
    f"- Wave 2 (sequential after Wave 1): {_wave2_desc}\n"
    f"NEVER assign locked oracle files ({oracle_files}), contracts, guards, or CI workflows to implementers.",
    schema={
        "type": "object",
        "properties": {
            "wave1": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "layer": {"type": "string"},
                        "owned_files": {"type": "array", "items": {"type": "string"}},
                        "instructions": {"type": "string"},
                    },
                    "required": ["id", "layer", "owned_files", "instructions"],
                },
            },
            "wave2": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "layer": {"type": "string"},
                        "owned_files": {"type": "array", "items": {"type": "string"}},
                        "instructions": {"type": "string"},
                    },
                    "required": ["id", "layer", "owned_files", "instructions"],
                },
            },
        },
        "required": ["wave1", "wave2"],
    },
    role=f"{_project_name} Layer Planner",
    model="pro",
)

# Enforce exclusive file ownership lock: 1 file -> at most 1 Wave 1 worker
ownership_map = {}
for task in plan["wave1"]:
    for f in task["owned_files"]:
        if f in ownership_map:
            raise RuntimeError(f"File ownership conflict in Wave 1: {f} assigned to both {ownership_map[f]} and {task['id']}")
        ownership_map[f] = task["id"]

phase("3. S3b Wave 1 Parallel Implementation (Bounded Concurrency, Oracles Locked)")
sem = asyncio.Semaphore(MAX_CONCURRENCY)
workers = {}


async def run_wave1_worker(task):
    async with sem:
        worker = agent(
            f"Implement task `{task['id']}` ({task['layer']}) strictly following `{spec_path}`, `AGENTS.md`, and `.agents/rules/*.md`.\n"
            f"EXCLUSIVE OWNERSHIP LOCK: Edit ONLY these files: {task['owned_files']}.\n"
            "Do NOT edit locked oracle tests, contracts, CI workflows, or guards.\n"
            f"Instructions:\n{task['instructions']}",
            schema={
                "type": "object",
                "properties": {
                    "task_id": {"type": "string"},
                    "changed_files": {"type": "array", "items": {"type": "string"}},
                    "summary": {"type": "string"},
                },
                "required": ["task_id", "changed_files", "summary"],
            },
            role=f"Wave1: {task['id']}",
        )
        workers[task["id"]] = worker
        return await worker


wave1_results = await parallel(plan["wave1"], run_wave1_worker) if plan["wave1"] else []

phase("4. S3b Wave 2 Sequential Wiring")


async def run_wave2_worker(task):
    worker = agent(
        f"Implement Wave 2 task `{task['id']}` ({task['layer']}) integrating Wave 1 outputs per `{spec_path}`, `AGENTS.md`, and `.agents/rules/*.md`.\n"
        f"EXCLUSIVE OWNERSHIP LOCK: Edit ONLY these files: {task['owned_files']}.\n"
        f"Wave 1 summaries: {[{'id': r['task_id'], 'files': r['changed_files'], 'summary': r['summary']} for r in wave1_results]}\n"
        f"Instructions:\n{task['instructions']}",
        schema={
            "type": "object",
            "properties": {
                "task_id": {"type": "string"},
                "changed_files": {"type": "array", "items": {"type": "string"}},
                "summary": {"type": "string"},
            },
            "required": ["task_id", "changed_files", "summary"],
        },
        role=f"Wave2: {task['id']}",
    )
    workers[task["id"]] = worker
    for f in task["owned_files"]:
        ownership_map[f] = task["id"]
    return await worker


wave2_results = await pipeline(plan["wave2"], run_wave2_worker) if plan["wave2"] else []

all_changed_files = sorted({
    f
    for r in (wave1_results + wave2_results)
    for f in r["changed_files"]
})

phase("5. Serial Critical-Section Verification (Guards + Locked Oracles + Unit Tests, Max 2 Retries)")
verification_verdict = None
for attempt in range(MAX_RETRIES + 1):
    verification_verdict = await agent(
        f"Run {_project_name}'s full local verification suite from `.agents/ship.config.json` ONCE in serial (do NOT edit any code):\n"
        f"{_verify_block}\n"
        f"Known file ownership map: {ownership_map}\n"
        "Record any unexecuted external/JDK/device checks as NOT RUN per AGENTS.md.\n"
        "Return strict JSON with pass/fail, oracle_passed, concise failed_items, responsible_task_id if failed, and external_status.",
        schema={
            "type": "object",
            "properties": {
                "passed": {"type": "boolean"},
                "oracle_passed": {"type": "boolean"},
                "failed_items": {"type": "array", "items": {"type": "string"}},
                "responsible_task_id": {"type": "string"},
                "external_status": {"type": "string"},
            },
            "required": ["passed", "oracle_passed", "failed_items", "external_status"],
        },
        role=f"Serial Verifier #{attempt + 1}",
        model="flash",
    )
    if verification_verdict["passed"] and verification_verdict["oracle_passed"]:
        log(f"Serial verification + locked oracle tests PASSED on attempt {attempt + 1}.")
        break
    if attempt == MAX_RETRIES:
        raise RuntimeError(f"ESCALATE: Verification/Oracle failed after {MAX_RETRIES} retries: {verification_verdict['failed_items']}")

    target_id = verification_verdict.get("responsible_task_id", "")
    target_worker = workers.get(target_id)
    if target_worker is None:
        raise RuntimeError(f"ESCALATE: Could not route failure cleanly ({target_id}): {verification_verdict['failed_items']}")

    log(f"Routing verification failure back to {target_id} (retry {attempt + 1}/{MAX_RETRIES}).")
    await target_worker(
        f"Verification or locked oracle test failed:\n{verification_verdict['failed_items']}\n"
        "Fix ONLY within your owned production files. Locked oracle tests cannot be modified.",
        schema={"type": "string"},
    )

log("BUILD_AND_VERIFY_RESULT", {
    "project": _project_name,
    "spec_path": spec_path,
    "oracle_files": oracle_files,
    "changed_files": all_changed_files,
    "verification": verification_verdict,
})
