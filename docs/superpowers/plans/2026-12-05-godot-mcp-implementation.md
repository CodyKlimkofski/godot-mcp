# Godot MCP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `godot-mcp`, a lightweight, zero-per-project-setup Godot 4.x MCP server installable via `npx` and Homebrew, giving AI coding assistants engine-backed scene/settings authoring, cached ClassDB docs, structured error capture, and deterministic TAS-style game piloting with screenshots and filmstrips.

**Architecture:** TypeScript ESM MCP server (`@modelcontextprotocol/sdk` + `zod`) driving one-shot `godot --headless` scripts (`scene_ops.gd`) for authoring/validation/doctool indexing and a self-cleaning `.godot/mcp/pilot.gd` runtime autoload connected back over an ephemeral localhost NDJSON TCP socket (`GODOT_MCP_PORT`) with `OS.add_logger()` (`>= 4.5`) + `stderr` diagnostics.

**Tech Stack:** TypeScript 5.x, Node.js >= 20 (ESM), `@modelcontextprotocol/sdk`, `zod`, `tsup`, `vitest`, Godot Engine >= 4.0 (GDScript).

**Spec:** `docs/superpowers/specs/2026-12-05-godot-mcp-design.md`

---

## Global Constraints

- **Node & Module Format:** Node.js `>= 20.0.0`, `"type": "module"`, TypeScript strict mode, bundled via `tsup` to `dist/cli.js` and `dist/index.js`.
- **Zero Native Dependencies:** Runtime `dependencies` strictly limited to `@modelcontextprotocol/sdk` and `zod` (no `sharp`, `canvas`, `better-sqlite3`, or `node-gyp` packages).
- **Godot Compatibility Floor:** Supports Godot `>= 4.0`; `OS.add_logger(Logger)` + `ScriptBacktrace` are compiled dynamically via `GDScript.new()` only when `ClassDB.class_exists("Logger")` (`>= 4.5`), falling back cleanly to `stderr` parsing on `4.0–4.4` and for pre-boot parse errors.
- **Sandbox-Safe Child Env:** `buildGodotEnv()` checks whether Godot's OS config directory (`~/Library/Application Support/Godot` on macOS, `~/.config/godot` on Linux) is writable; if not, it injects a writable temporary `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, and `XDG_CACHE_HOME` under `os.tmpdir()` so `EditorPaths` initializes cleanly inside sandboxes.
- **Clean `stderr` Diagnostics:** `parseGodotStderr()` filters known benign macOS sandbox/system noise (`NSXPCSharedListener`, `get_system_ca_certificates`, `IOSurfaceSharedEventAddEventListener`, `com.apple.hiservices-xpcservice`).
- **Zero Repo Pollution:** Temporary runtime files live only under `<project>/.godot/mcp/`; `<project>/override.cfg` is restored from backup (or deleted) inside `pilot.gd._init()` ~100ms after boot and verified/recovered by `OverrideInjector` on exit and startup.
- **Non-Pause-Clobbering Freeze:** World freeze sets `current_scene.process_mode = Node.PROCESS_MODE_DISABLED` and `PhysicsServer2D/3D.set_active(false)` while `_GodotMcpPilot` stays `Node.PROCESS_MODE_ALWAYS`; `get_tree().paused` is never mutated.
- **Dual-Mode Asset Resolution:** `resolveGdscriptAssetPath(filename)` resolves `src/gdscript/<filename>` under Vitest/tsx and `dist/gdscript/<filename>` in bundled `tsup` output.

### Ponytail Engineering Contract (`full` mode — mandatory for coordinator & all subagents)
- **Smallest complete change:** Solve the whole task (including tests, exports, and callers) with the least new code. No unrequested options, wrappers, abstractions, or "for later" hooks; name anything intentionally skipped in 1 line in your report.
- **Stdlib & engine built-ins first:** Use Node built-ins and Godot 4 built-ins (`ConfigFile`, `PackedScene`, `ResourceSaver`, `Image.resize`/`blit_rect`, `StreamPeerTCP`, `JSON`, `OS.add_logger`). Never add dependencies beyond `@modelcontextprotocol/sdk` and `zod`.
- **Comments & shortcuts:** Comment *only* the `why` the code cannot show, in one line. Any deliberate shortcut with a known limit MUST carry `// shortcut: <the limit>, <when to upgrade>` (TS) or `# shortcut: <the limit>, <when to upgrade>` (GDScript).
- **Never cut:** Trust-boundary validation (`zod`, path checks), `127.0.0.1`-only socket binding, `override.cfg` backup/restore safety, process/socket timeouts, and required tests.
- **Report footer:** End every subagent report with 1–2 lines: what you skipped or did not check, and any risk the controller/user must know.

## Review Focus

1. **Fatal GDScript syntax error in main scene/Autoload at `game_launch`:** Launch must fail fast on child exit instead of waiting for the full handshake timeout, restore `override.cfg`, and return exact `res://` file/line parse diagnostics from `stderr` (pinned in Task 5).
2. **Pre-existing user `override.cfg` in project root:** Custom user settings must survive `OverrideInjector.inject()`, `pilot.gd._init()` self-cleanup, normal `game_stop`, and simulated host crash recovery byte-for-byte without losing keys or leaving `_GodotMcpPilot` behind (pinned in Tasks 4 & 5).
3. **Infinite `while true:` main-thread hang during `game_step` / `game_eval`:** Pending NDJSON request must reject cleanly on deadline (`timeoutMs`), `GameSessionManager.stop()` must escalate `SIGTERM` -> `SIGKILL` after 1500ms, and buffered logs up to the hang must still be returned (pinned in Tasks 4 & 5).
4. **World freeze (`startPaused` / `freezeAfter`) alongside game's own `get_tree().paused` Pause Menu:** Freezing and stepping must disable `current_scene` + `PhysicsServer2D/3D` without altering `get_tree().paused` (`false` stays `false`, `true` stays `true`) (pinned in Task 5).
5. **UI `Button` inside a stretched/scaled viewport (`canvas_items` stretch mode):** `click_control` must transform coordinates via `get_global_transform_with_canvas()` and split `pressed = true` / `pressed = false` across frames so `BaseButton.pressed` fires reliably (pinned in Task 5).

---

## Subagent Execution Strategy

This plan is structured for `superpowers:subagent-driven-development`:
- Work happens in an isolated git worktree branch (never directly on `main` without explicit consent).
- Each task touches a focused set of 2–4 files and exposes explicit `Consumes` / `Produces` TypeScript & protocol contracts so a fresh implementer subagent needs only its extracted task brief (`scripts/task-brief`), never accumulated session history.
- Every task passes a two-part Task Reviewer gate (Spec Compliance + Code Quality) before the next task starts.
- Both the coordinator and all implementer/reviewer subagents operate under `ponytail` (`full` mode): reviewers treat unrequested abstractions, extra wrappers, or config bloat as Spec Compliance `Extra` findings while honoring documented `shortcut:` comments that satisfy spec requirements.

| Task | Scope | Depends On | Recommended Implementer Model | Reviewer Model |
| --- | --- | --- | --- | --- |
| **Task 1** | Package scaffolding, shared types, `locator`, `runner`, fixture helper | None | `flash` | `pro` / `inherit` |
| **Task 2** | `project_info`, `docs-cache` (`--doctool`), static `project_diagnostics` | Task 1 | `flash` | `pro` / `inherit` |
| **Task 3** | `scene_ops.gd` + `SceneService` (`inspect`, batched `patch`, settings, `run_headless_script`) | Task 1 | `inherit` / `pro` | `pro` / `inherit` |
| **Task 4** | `OverrideInjector` + `NdjsonBridgeServer` | Task 1 | `flash` | `pro` / `inherit` |
| **Task 5** | `pilot.gd` (Logger Mutex, TAS freeze, `click_control`, filmstrip) + `GameSessionManager` | Task 1, Task 4 | `inherit` / `pro` | `pro` / `inherit` |
| **Task 6** | 14 MCP tool schemas, `createGodotMcpServer`, `cli.ts`, stdio E2E test | Tasks 2, 3, 5 | `flash` | `pro` / `inherit` |
| **Task 7** | `Formula/godot-mcp.rb`, CI/Release workflows, `README.md`, `LICENSE`, `npm pack` check | Task 6 | `flash` | `pro` / `inherit` |
| **Final** | Whole-branch review against `docs/superpowers/specs/2026-12-05-godot-mcp-design.md` | Task 7 | — | `pro` / `inherit` |

*(Note: Under `superpowers:subagent-driven-development`, implementers are dispatched sequentially to avoid git working-tree conflicts, though Tasks 2, 3, and 4 touch disjoint files and share only Task 1's interfaces.)*

---

## File Structure

- `package.json`: Package manifest (`godot-mcp`), ESM config, bin entrypoint (`./dist/cli.js`), scripts, `@modelcontextprotocol/sdk` + `zod` runtime deps.
- `tsconfig.json`: Strict TypeScript config targeting ES2022 / NodeNext ESM.
- `tsup.config.ts`: Bundles `src/cli.ts` and `src/index.ts` to `dist/` and copies `src/gdscript/*.gd` to `dist/gdscript/`.
- `vitest.config.ts`: Vitest configuration with clean test timeouts for live Godot integration tests.
- `.gitignore`: Ignores `node_modules/`, `dist/`, `.superpowers/`, coverage, and temp artifacts.
- `src/types.ts`: Shared interfaces for Godot binaries, diagnostics, scene ops, pilot actions, step options/results, and NDJSON frames.
- `src/godot/locator.ts`: Discovers Godot >= 4.0 binary, parses versions, builds sandbox-safe `env`, resolves `.gd` asset paths.
- `src/godot/runner.ts`: Runs headless Godot processes with timeouts and parses/filters `stderr` diagnostics.
- `src/godot/project.ts`: Resolves `project.godot` root, extracts `project_info`, and runs static/import diagnostics.
- `src/godot/docs-cache.ts`: Runs `--doctool` once per Godot version, indexes XML into cached JSON, and serves `godot_api_docs`.
- `src/gdscript/scene_ops.gd`: Headless `SceneTree` script performing `inspect_scene`, batched `patch_scene`, `patch_project_settings`, `diagnostics`, and `run_headless_script`.
- `src/scene/scene-service.ts`: TypeScript wrapper invoking `scene_ops.gd` via JSON request/response temp files.
- `src/pilot/override-injector.ts`: Stages `.godot/mcp/pilot.gd`, backs up/merges/restores `override.cfg`, recovers stale backups.
- `src/pilot/ndjson-server.ts`: Ephemeral `127.0.0.1:0` TCP server framing NDJSON requests, responses, logs, and errors.
- `src/gdscript/pilot.gd`: Self-cleaning autoload hook providing `Logger` telemetry, non-pause world freeze, input injection, `click_control`, `until` triggers, PNG/filmstrip capture, `inspect`, and `eval`.
- `src/pilot/session-manager.ts`: Supervises the running game window process, handshake, timeouts, kill recovery, and merged diagnostics.
- `src/tools/project-tools.ts`: Registers `project_info`, `godot_api_docs`, `project_diagnostics`, `project_settings_patch`.
- `src/tools/scene-tools.ts`: Registers `scene_inspect`, `scene_patch`, `run_headless_script`.
- `src/tools/pilot-tools.ts`: Registers `game_launch`, `game_step`, `game_screenshot`, `game_inspect`, `game_eval`, `game_logs`, `game_stop`.
- `src/index.ts`: Exports `createGodotMcpServer(options)` wiring all 14 tools and session lifecycle.
- `src/cli.ts`: `#!/usr/bin/env node` CLI parsing `--project`, `--godot-path`, `--version`, `--help` and serving `StdioServerTransport`.
- `tests/helpers/fixture-project.ts`: Creates isolated temp Godot 4 projects configured with `gl_compatibility` for fast tests.
- `tests/unit/*.test.ts`: Unit tests for locator/stderr, override-injector, and ndjson-server.
- `tests/integration/*.test.ts`: Live Godot 4 integration tests for docs/diagnostics, scene/settings, pilot playtesting, and stdio MCP E2E.
- `Formula/godot-mcp.rb`: Homebrew formula depending on `node`.
- `.github/workflows/ci.yml` & `.github/workflows/release.yml`: CI verification and npm/Homebrew release automation.
- `README.md` & `LICENSE`: Documentation and MIT license.

---

### Task 1: Project Scaffolding, Godot Locator, Sandbox-Safe Runner & Test Fixtures

**Files:**
- Create: `package.json`, `tsconfig.json`, `tsup.config.ts`, `vitest.config.ts`, `.gitignore`
- Create: `src/types.ts`
- Create: `src/godot/locator.ts`
- Create: `src/godot/runner.ts`
- Create: `tests/helpers/fixture-project.ts`
- Test: `tests/unit/locator-and-stderr.test.ts`

**Interfaces:**
- Consumes: Node built-ins (`node:child_process`, `node:fs/promises`, `node:path`, `node:os`), `vitest`, `tsup`, `typescript`.
- Produces:
  - `src/types.ts`: `GodotVersion`, `GodotBinaryInfo`, `DiagnosticItem`, `ScenePatchOp`, `PilotAction`, `UntilCondition`, `StepOptions`, `StepResult`, `NdjsonMessage`
  - `src/godot/locator.ts`:
    - `parseGodotVersion(raw: string): GodotVersion`
    - `locateGodot(explicitPath?: string): Promise<GodotBinaryInfo>`
    - `buildGodotEnv(baseEnv?: NodeJS.ProcessEnv): Promise<{ env: NodeJS.ProcessEnv; tempHome?: string }>`
    - `resolveGdscriptAssetPath(filename: string): string`
  - `src/godot/runner.ts`:
    - `parseGodotStderr(stderr: string): DiagnosticItem[]`
    - `runGodotHeadless(opts: { godot: GodotBinaryInfo; projectPath?: string; args: string[]; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string; diagnostics: DiagnosticItem[]; timedOut: boolean }>`
  - `tests/helpers/fixture-project.ts`:
    - `createTempGodotProject(files?: Record<string, string>): Promise<{ dir: string; cleanup: () => Promise<void> }>`

- [ ] **Step 1: Initialize `package.json`, TypeScript/Vitest/tsup configs, `.gitignore`, and `src/types.ts`**

Create `package.json` with:
- `"name": "godot-mcp"`, `"version": "0.1.0"`, `"type": "module"`, `"bin": { "godot-mcp": "./dist/cli.js" }`, `"main": "./dist/index.js"`
- `"files": ["dist", "README.md", "LICENSE"]`, `"engines": { "node": ">=20.0.0" }`
- `"scripts": { "build": "tsup", "typecheck": "tsc --noEmit", "test": "vitest run" }`
- `"dependencies": { "@modelcontextprotocol/sdk": "^1.24.3", "zod": "^3.25.0" }`
- `"devDependencies": { "@types/node": "^22.15.0", "tsup": "^8.5.0", "typescript": "^5.8.0", "vitest": "^3.2.0" }`

Install dependencies (`npm install`) and create `tsconfig.json` (`module: "NodeNext"`, `moduleResolution: "NodeNext"`, `target: "ES2022"`, `strict: true`), `tsup.config.ts` (entries `src/cli.ts`, `src/index.ts`, format `["esm"]`, `clean: true`, `dts: true`, `onSuccess` copying `src/gdscript/*.gd` to `dist/gdscript/`), `vitest.config.ts` (`testTimeout: 30000`), `.gitignore` (preserving existing entries including `.worktrees/` and `.superpowers/`), and `src/types.ts` defining all shared types verbatim:
- `GodotVersion`: `{ major: number; minor: number; patch: number; status: string; raw: string; supportsLogger: boolean }`
- `GodotBinaryInfo`: `{ path: string; version: GodotVersion }`
- `DiagnosticItem`: `{ seq?: number; timestamp?: number; kind: "error" | "log"; severity: "error" | "warning" | "info"; source: "logger" | "stderr" | "stdout"; errorType?: "error" | "warning" | "script" | "shader"; message: string; file?: string; line?: number; function?: string; code?: string; rationale?: string; backtrace?: string }`
- `ScenePatchOp`: discriminated union for `create_scene`, `add_node`, `modify_node`, `remove_node`, `reparent_node`, `connect_signal`, `disconnect_signal`, `add_collision_shape`
- `PilotAction`: discriminated union for `{ type: "key", keycode: string, state?: "tap" | "press" | "release" }`, `{ type: "mouse_button", button?: "left" | "right" | "middle", position: { x: number; y: number }, state?: "click" | "press" | "release" }`, `{ type: "mouse_move", position: { x: number; y: number } }`, `{ type: "action", name: string, state?: "tap" | "press" | "release" | "hold" }`, `{ type: "text", text: string }`, `{ type: "click_control", target: string }`, `{ type: "wait", frames?: number, durationMs?: number }`
- `UntilCondition`, `StepOptions`, `StepResult`, `NdjsonMessage`

- [ ] **Step 2: Write the failing unit test `tests/unit/locator-and-stderr.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import { parseGodotVersion, buildGodotEnv, resolveGdscriptAssetPath, locateGodot } from "../../src/godot/locator.js";
import { parseGodotStderr } from "../../src/godot/runner.js";

describe("parseGodotVersion", () => {
  it("parses standard Godot 4 version strings", () => {
    expect(parseGodotVersion("4.7.2.stable.official.ed1daf0bf")).toEqual({
      major: 4, minor: 7, patch: 2, status: "stable", raw: "4.7.2.stable.official.ed1daf0bf", supportsLogger: true,
    });
    expect(parseGodotVersion("4.3.stable.official")).toMatchObject({
      major: 4, minor: 3, patch: 0, supportsLogger: false,
    });
    expect(parseGodotVersion("4.5.0.rc1.official")).toMatchObject({
      major: 4, minor: 5, patch: 0, supportsLogger: true,
    });
  });

  it("rejects Godot 3.x", () => {
    expect(() => parseGodotVersion("3.5.3.stable.official")).toThrow(/Godot 4/);
  });
});

describe("parseGodotStderr", () => {
  it("extracts script/parse errors and drops macOS sandbox noise", () => {
    const sample = [
      "2026-12-05 23:20:37.995 godot[82109] +[NSXPCSharedListener endpointForReply:]: Connection invalid",
      "ERROR: Condition \"ret != noErr\" is true. Returning: \"\"",
      "   at: get_system_ca_certificates (platform/macos/os_macos.mm:1035)",
      "SCRIPT ERROR: Parse Error: Unexpected \"Identifier\" in class body.",
      "   at: GDScript::reload (res://scripts/player.gd:14)",
      "ERROR: Failed to instantiate an autoload, can't load from path: res://bad.gd.",
    ].join("\n");

    const items = parseGodotStderr(sample);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      source: "stderr",
      severity: "error",
      file: "res://scripts/player.gd",
      line: 14,
    });
    expect(items[1].message).toContain("Failed to instantiate an autoload");
  });
});

describe("buildGodotEnv & resolveGdscriptAssetPath", () => {
  it("provides a writable HOME/XDG dir when Godot config dir is unwritable", async () => {
    const { env } = await buildGodotEnv({ HOME: "/nonexistent_readonly_home_12345" });
    expect(env.HOME).not.toBe("/nonexistent_readonly_home_12345");
    expect(fs.existsSync(env.HOME!)).toBe(true);
  });

  it("locates gdscript assets from src/gdscript", () => {
    expect(resolveGdscriptAssetPath("scene_ops.gd")).toMatch(/scene_ops\.gd$/);
  });

  it("locates local godot binary when available", async () => {
    const info = await locateGodot();
    expect(info.version.major).toBe(4);
    expect(fs.existsSync(info.path)).toBe(true);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run tests/unit/locator-and-stderr.test.ts`
Expected: FAIL with module not found (`src/godot/locator.js`).

- [ ] **Step 4: Implement `src/godot/locator.ts`, `src/godot/runner.ts`, and `tests/helpers/fixture-project.ts`**

- In `src/godot/locator.ts`:
  - `parseGodotVersion(raw)`: extracts `major`, `minor`, `patch`, `status`; sets `supportsLogger = major > 4 || (major === 4 && minor >= 5)`; throws explicit error if `major < 4`.
  - `locateGodot(explicitPath?)`: checks `explicitPath`, `process.env.GODOT_PATH`, `which`/`where` on `godot` and `godot4`, and standard macOS/Linux/Windows install paths; validates with `--version` and returns `GodotBinaryInfo`.
  - `buildGodotEnv(baseEnv?)`: checks writability of Godot's config dir (`~/Library/Application Support/Godot` on `darwin`, `XDG_CONFIG_HOME/godot` or `~/.config/godot` on `linux`); if creation/access probe fails, provisions `fs.mkdtemp(path.join(os.tmpdir(), "godot-mcp-home-"))` and sets `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` inside returned `env`.
  - `resolveGdscriptAssetPath(filename)`: checks `path.resolve(__dirname, "gdscript", filename)`, `path.resolve(__dirname, "../gdscript", filename)`, and `path.resolve(__dirname, "../../src/gdscript", filename)`.
- In `src/godot/runner.ts`:
  - `parseGodotStderr(stderr)`: pairs `ERROR:` / `WARNING:` / `SCRIPT ERROR:` / `USER ERROR:` lines with indented `at: <fn> (<file>:<line>)` lines, drops macOS `NSXPCSharedListener`, `get_system_ca_certificates`, `IOSurfaceSharedEventAddEventListener`, and `com.apple.hiservices-xpcservice` noise.
  - `runGodotHeadless(opts)`: spawns Godot with `--headless`, optional `--path <projectPath>`, `buildGodotEnv()`, timeout cancellation (`SIGTERM` -> `SIGKILL`), and returns parsed `diagnostics`.
- In `tests/helpers/fixture-project.ts`:
  - `createTempGodotProject(files?)`: creates a temp dir containing a minimal Godot 4 `project.godot` (`config/features=PackedStringArray("4.3", "GL Compatibility")`, `rendering/renderer/rendering_method="gl_compatibility"`, `rendering/renderer/rendering_method.mobile="gl_compatibility"`), merges any caller `files`, and returns `{ dir, cleanup }`.

- [ ] **Step 5: Run tests & typecheck**

Run: `npx vitest run tests/unit/locator-and-stderr.test.ts && npm run typecheck`
Expected: PASS (all assertions green, 0 TS errors).

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json tsconfig.json tsup.config.ts vitest.config.ts .gitignore src/types.ts src/godot/locator.ts src/godot/runner.ts tests/helpers/fixture-project.ts tests/unit/locator-and-stderr.test.ts
git commit -m "feat: add project scaffolding, godot locator, sandbox runner, and test fixtures"
```

---

### Task 2: Project Metadata, Cached ClassDB API Docs & Static Diagnostics

**Files:**
- Create: `src/godot/project.ts`
- Create: `src/godot/docs-cache.ts`
- Create: `src/gdscript/scene_ops.gd` (initial `diagnostics` & `resolve_uids` mode; expanded in Task 3)
- Test: `tests/integration/docs-and-diagnostics.test.ts`

**Interfaces:**
- Consumes: `GodotBinaryInfo`, `DiagnosticItem`, `locateGodot`, `runGodotHeadless`, `resolveGdscriptAssetPath`, `createTempGodotProject` (from Task 1).
- Produces:
  - `src/godot/project.ts`:
    - `export interface ProjectInfoResult` (`name`, `mainScene`, `viewport`, `renderer`, `autoloads`, `inputActions`, `scenes`, `scripts`)
    - `resolveProjectPath(explicitPath?: string, cwd?: string): Promise<string>`
    - `getProjectInfo(godot: GodotBinaryInfo, projectPath: string): Promise<ProjectInfoResult>`
    - `runProjectDiagnostics(godot: GodotBinaryInfo, projectPath: string, opts?: { runImport?: boolean; scriptsOnly?: boolean }): Promise<{ ok: boolean; diagnostics: DiagnosticItem[]; checkedFiles: number }>`
  - `src/godot/docs-cache.ts`:
    - `export interface DocsLookupResult` (`found`, `className?`, `inherits?`, `briefDescription?`, `matches`)
    - `GodotDocsCache.lookup(godot: GodotBinaryInfo, query: { className?: string; member?: string; search?: string; cacheDir?: string }): Promise<DocsLookupResult>`

- [ ] **Step 1: Write the failing integration test `tests/integration/docs-and-diagnostics.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { locateGodot } from "../../src/godot/locator.js";
import { getProjectInfo, runProjectDiagnostics } from "../../src/godot/project.js";
import { GodotDocsCache } from "../../src/godot/docs-cache.js";
import { createTempGodotProject } from "../helpers/fixture-project.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

describe("docs cache & static diagnostics", () => {
  it("generates/caches doctool XML index and resolves CharacterBody2D.move_and_slide", async () => {
    const godot = await locateGodot();
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "godot-docs-cache-"));
    cleanups.push(() => fs.rm(cacheDir, { recursive: true, force: true }));

    const cache = new GodotDocsCache(cacheDir);
    const res = await cache.lookup(godot, { className: "CharacterBody2D", member: "move_and_slide" });
    expect(res.found).toBe(true);
    expect(res.className).toBe("CharacterBody2D");
    expect(res.matches[0].name).toBe("move_and_slide");

    const indexPath = path.join(cacheDir, godot.version.raw, "api-index.json");
    const stat = await fs.stat(indexPath);
    expect(stat.size).toBeGreaterThan(10000);
  });

  it("reads project_info and reports ok=true on valid project, exact file/line error on broken script", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "main.gd": "extends Node\nfunc _ready() -> void:\n\tpass\n",
      "main.tscn": '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      "project.godot": 'config_version=5\n\n[application]\nconfig/name="FixtureGame"\nrun/main_scene="res://main.tscn"\n\n[autoload]\nGameState="*res://main.gd"\n\n[input]\njump={ "deadzone": 0.5, "events": [] }\n\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
    });
    cleanups.push(proj.cleanup);

    const info = await getProjectInfo(godot, proj.dir);
    expect(info.name).toBe("FixtureGame");
    expect(info.mainScene).toBe("res://main.tscn");
    expect(info.autoloads).toHaveProperty("GameState");
    expect(info.inputActions.map((a) => a.name)).toContain("jump");

    const cleanDiag = await runProjectDiagnostics(godot, proj.dir);
    expect(cleanDiag.ok).toBe(true);

    await fs.writeFile(path.join(proj.dir, "broken.gd"), "extends Node\nfunc bad(\n", "utf8");
    const badDiag = await runProjectDiagnostics(godot, proj.dir);
    expect(badDiag.ok).toBe(false);
    expect(badDiag.diagnostics.some((d) => d.file?.includes("broken.gd"))).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/integration/docs-and-diagnostics.test.ts`
Expected: FAIL (missing `src/godot/project.js`, `src/godot/docs-cache.js`).

- [ ] **Step 3: Implement `src/godot/project.ts`, `src/godot/docs-cache.ts`, and `diagnostics` mode in `src/gdscript/scene_ops.gd`**

- `src/godot/docs-cache.ts`:
  - Checks `<cacheDir>/<godot.version.raw>/api-index.json` (defaulting to `~/.cache/godot-mcp`, falling back to `os.tmpdir()` if `~/.cache` is unwritable).
  - On miss, spawns `godot --headless --doctool <tmpXmlDir> --no-docbase` (or full `--doctool` so `Node` / `Object` / `CharacterBody2D` are present), parses `<class name="..." inherits="...">`, `<brief_description>`, `<method>`, `<member>`, `<signal>`, `<constant>` tags cleanly without external XML packages, writes `api-index.json`, and cleans up `<tmpXmlDir>`.
  - Supports `className`, `member` (exact/substring match on methods/members/signals/constants), and `search` (ranked search across classes/descriptions).
- `src/godot/project.ts`:
  - `resolveProjectPath()`: searches `explicitPath` or `cwd` upward for `project.godot`.
  - `getProjectInfo()`: parses `project.godot` INI sections (`[application]`, `[display]`, `[autoload]`, `[input]`, `[rendering]`) and inventories `.tscn` / `.gd` / `.cs` files (ignoring `.godot/`).
  - `runProjectDiagnostics()`: optionally runs `godot --headless --import --path <projectPath> --quit`, then checks `.gd` scripts (`--check-only -s <file>`) and validates `.tscn` resources via `scene_ops.gd` `diagnostics` mode (`GODOT_MCP_REQ_FILE` / `GODOT_MCP_RES_FILE`).
- `src/gdscript/scene_ops.gd`: implement `SceneTree` runner reading `GODOT_MCP_REQ_FILE` JSON, dispatching `"diagnostics"` (iterating requested `.tscn`/`.gd` paths with `ResourceLoader.load` + `Script.reload` error capture via `stderr`), writing JSON to `GODOT_MCP_RES_FILE`, and calling `quit(0)`.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run tests/integration/docs-and-diagnostics.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/godot/project.ts src/godot/docs-cache.ts src/gdscript/scene_ops.gd tests/integration/docs-and-diagnostics.test.ts
git commit -m "feat: add project metadata, cached ClassDB docs, and static diagnostics"
```

---

### Task 3: Engine-Backed Scene Authoring, Settings Patcher & Headless Script Escape Hatch

**Files:**
- Modify: `src/gdscript/scene_ops.gd`
- Create: `src/scene/scene-service.ts`
- Test: `tests/integration/scene-and-settings.test.ts`

**Interfaces:**
- Consumes: `GodotBinaryInfo`, `ScenePatchOp`, `runGodotHeadless`, `resolveGdscriptAssetPath`, `createTempGodotProject` (from Task 1).
- Produces:
  - `src/scene/scene-service.ts`:
    - `export interface SceneInspectResult` (`scenePath`, `root`, `connections`, `extResources`)
    - `export interface ProjectSettingsPatch` (`set?`, `autoloads?`, `inputActions?`)
    - `inspectScene(godot: GodotBinaryInfo, projectPath: string, scenePath: string, maxDepth?: number): Promise<SceneInspectResult>`
    - `patchScene(godot: GodotBinaryInfo, projectPath: string, scenePath: string, ops: ScenePatchOp[]): Promise<{ ok: boolean; scenePath: string; appliedOps: number; diagnostics: DiagnosticItem[] }>`
    - `patchProjectSettings(godot: GodotBinaryInfo, projectPath: string, patch: ProjectSettingsPatch): Promise<{ ok: boolean; changedKeys: string[] }>`
    - `runHeadlessScript(godot: GodotBinaryInfo, projectPath: string, code: string, timeoutMs?: number): Promise<{ ok: boolean; result: unknown; stdout: string; diagnostics: DiagnosticItem[] }>`

- [ ] **Step 1: Write the failing integration test `tests/integration/scene-and-settings.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { locateGodot } from "../../src/godot/locator.js";
import { inspectScene, patchScene, patchProjectSettings, runHeadlessScript } from "../../src/scene/scene-service.js";
import { createTempGodotProject } from "../helpers/fixture-project.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

describe("SceneService (headless Godot backed)", () => {
  it("creates a scene with nodes, properties, collision shape, signal, and inspects it back", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "handler.gd": "extends Node2D\nvar clicked := false\nfunc _on_btn_pressed() -> void:\n\tclicked = true\n",
    });
    cleanups.push(proj.cleanup);

    const patchRes = await patchScene(godot, proj.dir, "res://scenes/menu.tscn", [
      { op: "create_scene", rootType: "Node2D", rootName: "Menu", scriptPath: "res://handler.gd" },
      { op: "add_node", parentPath: ".", name: "StartButton", type: "Button", properties: { text: "Play", position: { x: 40, y: 50 }, size: { x: 120, y: 40 } } },
      { op: "add_node", parentPath: ".", name: "Body", type: "CharacterBody2D" },
      { op: "add_collision_shape", parentPath: "Body", name: "Hitbox", shapeType: "RectangleShape2D", shapeParams: { size: { x: 32, y: 48 } } },
      { op: "connect_signal", fromPath: "StartButton", signal: "pressed", toPath: ".", method: "_on_btn_pressed" },
    ]);
    expect(patchRes.ok).toBe(true);
    expect(patchRes.appliedOps).toBe(5);

    const inspected = await inspectScene(godot, proj.dir, "res://scenes/menu.tscn");
    expect(inspected.root.name).toBe("Menu");
    expect(inspected.root.children.map((c) => c.name)).toEqual(["StartButton", "Body"]);
    const body = inspected.root.children.find((c) => c.name === "Body")!;
    expect(body.children[0].type).toBe("CollisionShape2D");
    expect(inspected.connections).toEqual(
      expect.arrayContaining([expect.objectContaining({ from: "StartButton", signal: "pressed", method: "_on_btn_pressed" })]),
    );

    const rawTscn = await fs.readFile(path.join(proj.dir, "scenes/menu.tscn"), "utf8");
    expect(rawTscn).toContain('text = "Play"');
  });

  it("patches project.godot autoloads/InputMap and runs arbitrary headless GDScript", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "state.gd": "extends Node\n",
    });
    cleanups.push(proj.cleanup);

    const settingsRes = await patchProjectSettings(godot, proj.dir, {
      set: { "application/run/main_scene": "res://scenes/menu.tscn" },
      autoloads: { GlobalState: "res://state.gd" },
      inputActions: { jump: [{ type: "key", keycode: "SPACE" }] },
    });
    expect(settingsRes.ok).toBe(true);

    const rawCfg = await fs.readFile(path.join(proj.dir, "project.godot"), "utf8");
    expect(rawCfg).toContain('GlobalState="*res://state.gd"');
    expect(rawCfg).toContain("jump=");

    const evalRes = await runHeadlessScript(
      godot,
      proj.dir,
      'return { "sum": 2 + 3, "has_jump": InputMap.has_action("jump") }',
    );
    expect(evalRes.ok).toBe(true);
    expect(evalRes.result).toEqual({ sum: 5, has_jump: true });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/integration/scene-and-settings.test.ts`
Expected: FAIL (missing `src/scene/scene-service.js`).

- [ ] **Step 3: Implement `src/gdscript/scene_ops.gd` ops and `src/scene/scene-service.ts`**

- In `src/gdscript/scene_ops.gd`:
  - Recursively set `node.owner = scene_root` for newly added or reparented subtrees before `PackedScene.pack(root)` + `ResourceSaver.save()` (and ensure parent directories are created via `DirAccess.make_dir_recursive_absolute()`).
  - Coerce JSON values accurately by inspecting target property type (`node.get_property_list()` / `typeof(node.get(prop))`): `{x, y}` -> `Vector2` / `Vector2i`, `{x, y, z}` -> `Vector3` / `Vector3i`, `{x, y, w, h}` -> `Rect2`, `#rrggbbaa` -> `Color`, `"res://..."` -> `ResourceLoader.load(...)`.
  - Support `create_scene`, `add_node`, `modify_node`, `remove_node`, `reparent_node`, `connect_signal`, `disconnect_signal`, and `add_collision_shape` (`RectangleShape2D`, `CircleShape2D`, `CapsuleShape2D`, `BoxShape3D`, `SphereShape3D`, `CapsuleShape3D`).
  - Support `patch_project_settings` using `ConfigFile` (`load("res://project.godot")`, setting keys, formatting `*res://...` autoloads, building `InputEventKey` with `OS.find_keycode_from_string()` and `InputEventMouseButton`, and saving `res://project.godot`).
  - Support `run_headless_script` by wrapping the user body into a dynamic `GDScript` with `func run(tree: SceneTree) -> Variant:`, checking `reload() == OK`, instantiating, and returning JSON-safe result.
- In `src/scene/scene-service.ts`: serialize request JSON to a temp file, invoke `runGodotHeadless` with `GODOT_MCP_REQ_FILE` / `GODOT_MCP_RES_FILE` and `-s <scene_ops.gd>`, parse result JSON, and clean up temp files in `finally`.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run tests/integration/scene-and-settings.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/gdscript/scene_ops.gd src/scene/scene-service.ts tests/integration/scene-and-settings.test.ts
git commit -m "feat: add engine-backed scene authoring, settings patcher, and headless script runner"
```

---

### Task 4: Transient `override.cfg` Injector & Ephemeral NDJSON Bridge Server

**Files:**
- Create: `src/pilot/override-injector.ts`
- Create: `src/pilot/ndjson-server.ts`
- Test: `tests/unit/override-injector.test.ts`
- Test: `tests/unit/ndjson-server.test.ts`

**Interfaces:**
- Consumes: `NdjsonMessage`, `DiagnosticItem`, `resolveGdscriptAssetPath` (from Task 1).
- Produces:
  - `src/pilot/override-injector.ts`:
    - `TRANSIENT_MARKER = "# __GODOT_MCP_TRANSIENT__"`
    - `OverrideInjector.prepare(projectPath: string): Promise<void>`
    - `OverrideInjector.restore(projectPath: string): Promise<void>`
    - `OverrideInjector.recoverStale(projectPath: string): Promise<void>`
  - `src/pilot/ndjson-server.ts`:
    - `NdjsonBridgeServer`: `start(): Promise<number>`, `waitForHello(timeoutMs: number): Promise<Record<string, unknown>>`, `request<T = unknown>(cmd: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<T>`, `getLogs(opts?: { clear?: boolean; sinceSeq?: number; kinds?: Array<"log" | "error"> }): { entries: DiagnosticItem[]; dropped: number }`, `close(): Promise<void>`

- [ ] **Step 1: Write failing unit tests `tests/unit/override-injector.test.ts` and `tests/unit/ndjson-server.test.ts`**

- `tests/unit/override-injector.test.ts`:
  - Stages `pilot.gd` into `<project>/.godot/mcp/pilot.gd`.
  - **Review Focus #2 pin:** Given a project with an existing `override.cfg` containing `[display]\nwindow/size/viewport_width=1920\n` and `[autoload]\nUserFoo="*res://foo.gd"\n`, `prepare()` backs it up, writes `_GodotMcpPilot="*res://.godot/mcp/pilot.gd"` without duplicating `[autoload]`, and `restore()` restores the original file **byte-for-byte**. Also verifies `recoverStale()` recovers after a simulated crash when `.godot/mcp/override.cfg.bak` exists or removes a transient-marked `override.cfg` with no backup.
- `tests/unit/ndjson-server.test.ts`:
  - Connects a raw `net.Socket` client to `NdjsonBridgeServer`, sends `hello`, receives `req`, replies with `res` split across two TCP chunks (verifying line buffering), pushes `error`/`log` frames into the ring buffer, and verifies **Review Focus #3** timeout rejection when a silent client fails to answer within `timeoutMs: 100`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/unit/override-injector.test.ts tests/unit/ndjson-server.test.ts`
Expected: FAIL (missing modules).

- [ ] **Step 3: Implement `src/pilot/override-injector.ts` and `src/pilot/ndjson-server.ts`**

- `OverrideInjector`:
  - `recoverStale(projectPath)`: if `<project>/.godot/mcp/override.cfg.bak` exists, atomically restores it to `<project>/override.cfg`; else if `<project>/override.cfg` contains `TRANSIENT_MARKER`, deletes `<project>/override.cfg`.
  - `prepare(projectPath)`: calls `recoverStale()`, creates `<project>/.godot/mcp/`, copies `resolveGdscriptAssetPath("pilot.gd")` to `.godot/mcp/pilot.gd`, backs up any existing `<project>/override.cfg` to `.godot/mcp/override.cfg.bak`, and writes merged `override.cfg` (injecting `_GodotMcpPilot="*res://.godot/mcp/pilot.gd"` into existing `[autoload]` section if present, or appending `[autoload]`).
  - `restore(projectPath)`: idempotently restores backup or deletes transient `override.cfg`.
- `NdjsonBridgeServer`:
  - Binds `net.createServer()` on `127.0.0.1:0`, sets `socket.setNoDelay(true)`, tracks monotonic `seq` numbers, maintains a bounded `DiagnosticItem[]` ring buffer (max 1,000 entries, tracking `dropped`), resolves `waitForHello`, rejects all pending requests immediately if socket closes/errors or on `timeoutMs`.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run tests/unit/override-injector.test.ts tests/unit/ndjson-server.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/pilot/override-injector.ts src/pilot/ndjson-server.ts tests/unit/override-injector.test.ts tests/unit/ndjson-server.test.ts
git commit -m "feat: add transient override.cfg injector and ephemeral NDJSON bridge server"
```

---

### Task 5: Runtime Pilot GDScript Hook (`pilot.gd`) & Playtest `GameSessionManager`

**Files:**
- Create: `src/gdscript/pilot.gd`
- Create: `src/pilot/session-manager.ts`
- Test: `tests/integration/pilot-playtest.test.ts`

**Interfaces:**
- Consumes: `PilotAction`, `StepOptions`, `StepResult`, `DiagnosticItem`, `GodotBinaryInfo`, `buildGodotEnv`, `parseGodotStderr` (Task 1), `OverrideInjector`, `NdjsonBridgeServer` (Task 4).
- Produces:
  - `src/gdscript/pilot.gd`: autoload script handling `hello`, `freeze`, `unfreeze`, `step`, `screenshot`, `inspect`, `eval`, `quit`.
  - `src/pilot/session-manager.ts`:
    - `export interface LaunchOptions` (`projectPath`, `scene?`, `resolution?`, `position?`, `startPaused?`, `timeoutMs?`, `extraArgs?`)
    - `export interface LaunchResult` (`ok`, `pid?`, `godotVersion?`, `paused`, `scene?`, `diagnostics`)
    - `export interface InspectOptions` (`rootPath?`, `maxDepth?`, `includeControls?`, `includePerformance?`)
    - `export interface LogFilter` (`clear?`, `sinceSeq?`, `kinds?`)
    - `GameSessionManager`: `launch(godot: GodotBinaryInfo, opts: LaunchOptions): Promise<LaunchResult>`, `step(opts: StepOptions): Promise<StepResult>`, `screenshot(maxWidth?: number): Promise<{ base64: string; width: number; height: number }>`, `inspect(opts?: InspectOptions): Promise<unknown>`, `eval(code: string, timeoutMs?: number): Promise<{ ok: boolean; result: unknown; diagnostics: DiagnosticItem[] }>`, `getLogs(opts?: LogFilter): { entries: DiagnosticItem[]; dropped: number }`, `stop(): Promise<{ ok: boolean; exitCode: number | null; diagnostics: DiagnosticItem[] }>`, `isRunning(): boolean`

- [ ] **Step 1: Write the failing integration test `tests/integration/pilot-playtest.test.ts`**

Write tests pinning every playtesting behavior and all 5 `Review Focus` cases against real Godot 4.7:
1. **Clean `override.cfg` mid-run & pre-existing `override.cfg` preservation (Review Focus #2):** Project has custom `override.cfg`; after `launch()` resolves, `override.cfg` on disk already matches the original user content byte-for-byte while the game is still running, and stays clean after `stop()`.
2. **Startup parse crash fast-fail (Review Focus #1):** Launch a project whose main scene script has a syntax error; `launch()` rejects/returns failure immediately on process exit (well under a 10s handshake timeout), `override.cfg` is clean, and `diagnostics` includes the `res://` file and line number.
3. **TAS `autopause` preserving `get_tree().paused` (Review Focus #4):** Launch with `startPaused: true`, assert `game_eval("return get_tree().paused")` is `false` while simulation ticks are frozen, and verify setting `get_tree().paused = true` in game code is preserved across `game_step`.
4. **Stretched UI `click_control` + `until` + PNG/filmstrip capture (Review Focus #5):** Project uses `display/window/stretch/mode="canvas_items"`, viewport `320x240`, launched at `640x480` with a `Button` (`text = "Start"`) and a `CharacterBody2D` moving on `"move_right"`. Call `step({ actions: [{ type: "click_control", target: "Start" }], frames: 4, capture: "final" })` -> verifies button `pressed` fired and PNG header (`89 50 4E 47`) is valid. Then call `step({ actions: [{ type: "action", name: "move_right", state: "hold" }], durationMs: 300, capture: "filmstrip", filmstripFrames: 4 })` -> verifies 2×2 filmstrip PNG is valid, plus runtime `push_error("boom")` is captured with structured `Logger` metadata.
5. **Infinite `while true:` hang timeout + `stop()` kill recovery (Review Focus #3):** `eval("while true: pass", 400)` rejects cleanly on deadline and `stop()` terminates the hung Godot process cleanly.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/integration/pilot-playtest.test.ts`
Expected: FAIL (missing `pilot.gd`, `session-manager.js`).

- [ ] **Step 3: Implement `src/gdscript/pilot.gd` and `src/pilot/session-manager.ts`**

- In `src/gdscript/pilot.gd`:
  - `_init()`: immediately restore `.godot/mcp/override.cfg.bak` -> `res://override.cfg` or delete `res://override.cfg`; set `process_mode = Node.PROCESS_MODE_ALWAYS`; if `ClassDB.class_exists("Logger")`, compile dynamic `Logger` subclass via `GDScript.new()` with a `Mutex`-protected queue capturing `_log_error` + `ScriptBacktrace.format()`, and register via `OS.add_logger()`.
  - `_ready()`: connect `StreamPeerTCP` to `127.0.0.1:int(OS.get_environment("GODOT_MCP_PORT"))`, emit `hello`, pause world if `OS.get_environment("GODOT_MCP_START_PAUSED") == "1"` once `current_scene` enters.
  - World freeze helpers: track `current_scene` and store/restore its original `process_mode` without touching `get_tree().paused`; toggle `PhysicsServer2D.set_active()` and `PhysicsServer3D.set_active()`.
  - `step`: execute `PilotAction[]` (`key`, `mouse_button`, `mouse_move`, `action`, `text`, `click_control` using `get_global_transform_with_canvas() * (size * 0.5)` with press/next-frame release, `wait`), honor `timeScale`, evaluate `until` triggers (`expression`, `onNewError`, `uiNodeVisible`, `timeoutMs`) per physics frame, capture `"final"` PNG via `await RenderingServer.frame_post_draw` or `"filmstrip"` contact-sheet PNG via `Image.resize` + `Image.blit_rect`, re-freeze if `freezeAfter`.
  - `inspect`: walk `SceneTree`, emit node summaries + visible `Control` rects + `Performance.get_monitor()` FPS/memory/draw-call metrics.
  - `eval`: compile dynamic `GDScript` (`func run(tree: SceneTree) -> Variant:`) supporting multi-line bodies and `await`, returning JSON-safe serialized values.
- In `src/pilot/session-manager.ts`:
  - `launch()`: prepare `OverrideInjector`, start `NdjsonBridgeServer`, spawn windowed Godot (`--windowed`, optional `--scene`, `--resolution`, `--position`, `extraArgs`), race `waitForHello(timeoutMs)` against child `exit` event so startup syntax crashes fail fast, buffer `stderr` diagnostics alongside NDJSON logs, and guarantee `OverrideInjector.restore()` on error or exit.
  - `stop()`: send `quit` NDJSON command (with short timeout), escalate `SIGTERM` -> 1500ms -> `SIGKILL`, verify `OverrideInjector.restore()`, return merged final diagnostics.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run tests/integration/pilot-playtest.test.ts && npm run typecheck`
Expected: PASS (all 5 Review Focus pins + filmstrip + logger assertions green).

- [ ] **Step 5: Commit**

```bash
git add src/gdscript/pilot.gd src/pilot/session-manager.ts tests/integration/pilot-playtest.test.ts
git commit -m "feat: add runtime GDScript pilot hook and GameSessionManager"
```

---

### Task 6: MCP Server Tool Registration, CLI Entrypoint & Stdio E2E Verification

**Files:**
- Create: `src/tools/project-tools.ts`
- Create: `src/tools/scene-tools.ts`
- Create: `src/tools/pilot-tools.ts`
- Create: `src/index.ts`
- Create: `src/cli.ts`
- Test: `tests/integration/mcp-e2e.test.ts`

**Interfaces:**
- Consumes: all services from Tasks 1–5 (`locateGodot`, `resolveProjectPath`, `getProjectInfo`, `runProjectDiagnostics`, `GodotDocsCache`, `inspectScene`, `patchScene`, `patchProjectSettings`, `runHeadlessScript`, `GameSessionManager`), `@modelcontextprotocol/sdk/server/mcp.js`, `@modelcontextprotocol/sdk/server/stdio.js`, `zod`.
- Produces:
  - `src/index.ts`: `createGodotMcpServer(opts?: { defaultProjectPath?: string; godotPath?: string }): { server: McpServer; session: GameSessionManager; dispose: () => Promise<void> }`
  - `src/cli.ts`: executable `dist/cli.js` entrypoint (`--project`, `--godot-path`, `--version`, `--help`)

- [ ] **Step 1: Write the failing stdio E2E test `tests/integration/mcp-e2e.test.ts`**

Connect an official `@modelcontextprotocol/sdk/client/index.js` `Client` + `StdioClientTransport` to `node dist/cli.js --project <tempDir>`:
1. Call `client.listTools()` and assert exact 14 tool names: `project_info`, `godot_api_docs`, `project_diagnostics`, `project_settings_patch`, `scene_inspect`, `scene_patch`, `run_headless_script`, `game_launch`, `game_step`, `game_screenshot`, `game_inspect`, `game_eval`, `game_logs`, `game_stop`.
2. Call `scene_patch` to create a playable UI scene with a `Button` + script, `project_settings_patch` to set `main_scene`, `project_diagnostics` (`ok: true`), `game_launch`, `game_step` (`click_control` + `capture: "filmstrip"` returning an `image` content block + text JSON), `game_logs`, and `game_stop`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/integration/mcp-e2e.test.ts`
Expected: FAIL (`dist/cli.js` missing).

- [ ] **Step 3: Implement tool modules, `src/index.ts`, and `src/cli.ts`, then build**

- Register all 14 tools with strict `zod` schemas, helpful `tool` descriptions, and clean `isError: true` handling on exceptions so MCP clients never crash on malformed paths or failed Godot invocations.
- Ensure `game_screenshot` and `game_step` (when `capture !== "none"`) return MCP `{ type: "image", data: base64, mimeType: "image/png" }` followed by `{ type: "text", text: JSON.stringify(...) }`.
- Wire `SIGINT` / `SIGTERM` and transport `onclose` in `src/cli.ts` to call `dispose()` (stopping any active game session and restoring `override.cfg`).
- Run `npm run build` (`tsup`) and verify `dist/cli.js`, `dist/index.js`, `dist/gdscript/pilot.gd`, and `dist/gdscript/scene_ops.gd` exist.

- [ ] **Step 4: Run full test suite (`npm test && npm run typecheck`)**

Run: `npm run build && npm run typecheck && npm test`
Expected: PASS across all unit, integration, and stdio E2E suites.

- [ ] **Step 5: Commit**

```bash
git add src/tools/project-tools.ts src/tools/scene-tools.ts src/tools/pilot-tools.ts src/index.ts src/cli.ts tests/integration/mcp-e2e.test.ts
git commit -m "feat: wire 14 MCP tools, CLI entrypoint, and stdio E2E tests"
```

---

### Task 7: `npx` & Homebrew Packaging, GitHub Actions CI/Release & Documentation

**Files:**
- Create: `Formula/godot-mcp.rb`
- Create: `.github/workflows/ci.yml`
- Create: `.github/workflows/release.yml`
- Create: `LICENSE`
- Create: `README.md`

**Interfaces:**
- Consumes: `package.json`, `dist/` build output from Task 6.
- Produces: Publishable npm tarball (`npm pack --dry-run`), valid Homebrew Ruby formula, GitHub CI + release pipelines, MIT `LICENSE`, and user-facing `README.md`.

- [ ] **Step 1: Create `LICENSE`, `Formula/godot-mcp.rb`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, and `README.md`**

- `Formula/godot-mcp.rb`: Homebrew formula using `depends_on "node"` and `Language::Node.std_npm_install_args(libexec)` + `bin.install_symlink Dir["#{libexec}/bin/*"]`.
- `.github/workflows/ci.yml`: runs `npm ci`, `npm run typecheck`, `npm run build`, and `npm test` (installing Godot 4 + `xvfb-run` on Linux).
- `.github/workflows/release.yml`: triggered on `v*` tags, builds, verifies `npm test`, runs `npm publish`, and outputs the npm tarball SHA-256 for Homebrew formula bumps.
- `README.md`: includes one-line `npx -y godot-mcp` and `brew install` instructions, ready-to-paste client configs (Claude Code, Cursor, Antigravity, Codex), TAS playtesting workflow explanation, and the 14-tool reference table.

- [ ] **Step 2: Validate packaging, formula syntax, build, and full test suite**

Run:
```bash
ruby -c Formula/godot-mcp.rb
npm run build
npm pack --dry-run
npm run typecheck
npm test
```
Expected:
- `Formula/godot-mcp.rb` outputs `Syntax OK`
- `npm pack --dry-run` includes `dist/cli.js`, `dist/index.js`, `dist/gdscript/pilot.gd`, `dist/gdscript/scene_ops.gd`, `README.md`, `LICENSE` and excludes `src/` / `tests/` / `.superpowers/`, with packed size `< 100 KB`
- `npm run typecheck` and `npm test` pass cleanly.

- [ ] **Step 3: Commit**

```bash
git add Formula/godot-mcp.rb .github/workflows/ci.yml .github/workflows/release.yml LICENSE README.md
git commit -m "chore: add npx/Homebrew packaging, CI workflows, license, and README"
```
