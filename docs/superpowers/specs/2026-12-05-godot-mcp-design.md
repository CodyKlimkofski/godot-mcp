# `godot-mcp` Design Specification

**Date:** 2026-12-05  
**Status:** Draft for Execution  
**Target:** Open-source Godot 4.x MCP server (`npx` + Homebrew)

---

## 1. Intent & Why

AI coding assistants already write and refactor GDScript well, yet Godot development still stalls on three friction points:
1. **Per-project setup tax:** Existing Godot MCP servers force developers to copy and enable `addons/` editor plugins in every game repository, polluting version control and breaking instant adoption.
2. **Brittle text-only scene edits:** Treating `.tscn` / `.tres` / `project.godot` files as raw text frequently breaks `uid://` references, sub-resources, and Godot serialization invariants.
3. **Blind or desynchronized runtime playtesting:** Leaving a real-time 60fps game running while an LLM takes 1–4 seconds per turn causes missed jump arcs, stale screenshots, and characters walking off cliffs—while scraping raw console logs loses structured stack traces.

`godot-mcp` solves all three with a **single-install, zero-per-project-setup** Model Context Protocol (MCP) server that gives AI assistants a complete **author → validate → launch → pilot → see → fix** feedback loop on any Godot 4.x project.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Zero per-project setup:** Works immediately on any Godot 4.x repository with clean `git status` before, during, and after runs—no `res://addons/` files or manual Project Settings toggles.
- **One-command global installation:** Installable and runnable via `npx -y godot-mcp` and `brew install <owner>/tap/godot-mcp`.
- **14 high-leverage composable tools:** Cover project/ClassDB truth, engine-backed `.tscn`/`.tres`/`project.godot` authoring, static diagnostics, and interactive game-window piloting without bloating LLM context.
- **Deterministic AI playtesting:** Provide **Auto-Freeze Between Turns (`autopause`)**, **Run-Until (`until`) triggers**, **60fps live GDScript probes (`game_eval`)**, and **native Godot `Image.blit_rect` filmstrip contact-sheet PNGs** so LLM thinking latency never desyncs physics or animations.
- **Sandbox & CI resilient:** Operate cleanly inside sandboxed AI coding agents (Claude Code, Cursor, Antigravity, Codex) and headless CI runners.

### Non-Goals
- Controlling unsaved open tabs, node selections, or 2D/3D viewport gizmos inside an already-open Godot Editor UI (Godot Editor hot-reloads saved disk edits automatically; controlling unsaved editor state would mandate an `EditorPlugin`).
- Mid-function C++ debugger breakpoint stepping and stack-local inspection (we trade breakpoint pauses for version-proof public engine APIs).
- Wrapping ordinary file reads/writes of `.gd` scripts that coding agents already perform directly.

### Anti-Goals (Failure even if technically working)
- Leaving untracked `override.cfg` or helper scripts in a project's repository root, or overwriting/corrupting a developer's pre-existing `override.cfg`.
- Depending on native Node.js C++ addons (`sharp`, `canvas`, `better-sqlite3`, etc.) that break `npx` with `node-gyp` / Python build failures.
- Exposing 50–100+ redundant per-node-type micro-tools that degrade LLM tool selection accuracy.
- Leaving a launched game running unpaused between LLM turns by default.

---

## 3. Environment & Technical Constraints

- **Node.js Runtime:** Node.js `>= 20.0.0`, ESM TypeScript bundled via `tsup`.
- **Runtime Dependencies:** Strictly limited to `@modelcontextprotocol/sdk` and `zod` (zero native C++ addons).
- **Godot Support Floor:** Godot `>= 4.0` (verified locally on `4.7.2.stable.official`).
  - Auto-discovered in order: explicit `--godot-path` / `GODOT_PATH` env var → `PATH` (`godot`, `godot4`) → platform defaults (`/opt/homebrew/bin/godot`, `/Applications/Godot*.app/Contents/MacOS/Godot`, `/usr/local/bin/godot`, Windows standard paths).
  - On Godot `>= 4.5`, structured `OS.add_logger(Logger)` + `ScriptBacktrace` telemetry is dynamically compiled and enabled automatically.
  - On Godot `4.0–4.4`, and for pre-boot syntax/parse crashes before autoloads initialize, diagnostics fall back cleanly to `stderr` parsing.
- **Sandbox Resilience (`buildGodotEnv`):** Before spawning Godot, check whether Godot's OS config/cache directory (`~/Library/Application Support/Godot` on macOS, `~/.config/godot` on Linux) is writable. If blocked (e.g., inside an agent sandbox), create and inject a writable temporary `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, and `XDG_CACHE_HOME` directory under `os.tmpdir()` into child `env` so Godot's `EditorPaths` initializes cleanly.
- **macOS Noise Filtering:** Filter known harmless macOS sandbox/system stderr lines (`NSXPCSharedListener`, `get_system_ca_certificates`, `IOSurfaceSharedEventAddEventListener`, `com.apple.hiservices-xpcservice`) so `DiagnosticItem[]` stays free of false positives.
- **Asset Resolution:** `resolveGdscriptAssetPath(filename)` must resolve `.gd` helper assets reliably both when running TypeScript source directly via Vitest (`src/gdscript/*.gd`) and when running the bundled CLI (`dist/gdscript/*.gd`).

---

## 4. Approaches Considered & Architectural Choice

| Approach | Summary | Verdict & Reason |
| --- | --- | --- |
| **1. `--remote-debug` Binary `Variant` Multiplexer** | Speak Godot's C++ remote debugger TCP binary protocol (`encode_variant` / `decode_variant`). | **Rejected.** Minor Godot releases add new `Variant` header flags (e.g., typed collections in 4.4) and internal debugger array packet indices are undocumented private C++ internals. |
| **2. Persistent Headless Daemon + Pilot** | Keep a background `godot --headless` process alive per project for sub-10ms scene edits. | **Rejected.** Contends with an open Godot Editor over `.godot/uid_cache.bin` and class caches, and risks orphaned zombie processes. |
| **3. Outbound Ephemeral NDJSON Socket + `OS.add_logger()` + `stderr` Pipe + Batched One-Shot Headless CLI** | Outbound `StreamPeerTCP` NDJSON connection on `127.0.0.1:0` (`GODOT_MCP_PORT`), public `OS.add_logger()` + `stderr` diagnostics, and batched `godot --headless` edits. | **Selected.** 100% public Godot APIs, zero port collisions, zero macOS incoming-firewall popups on Godot, no `.godot/` lock contention, and clean stateless idle footprint. |

---

## 5. Core Runtime & Playtesting Mechanics

### 5.1 100ms Self-Cleaning `override.cfg` Bootstrap
1. **Staging directory:** `<project>/.godot/mcp/` holds staged runtime files (`pilot.gd`, and `override.cfg.bak` if the project already had an `override.cfg`). Godot's standard `.gitignore` ignores `.godot/`, and `EditorFileSystem` skips scanning `.godot/` while `ResourceLoader` still loads `res://.godot/mcp/pilot.gd`.
2. **Injection (`OverrideInjector`):** Before spawning the game, back up any existing `<project>/override.cfg` to `<project>/.godot/mcp/override.cfg.bak` (byte-for-byte copy), then write `<project>/override.cfg` preserving original contents and appending:
   ```ini
   # __GODOT_MCP_TRANSIENT__
   [autoload]
   _GodotMcpPilot="*res://.godot/mcp/pilot.gd"
   ```
   *(If `[autoload]` already exists in the user's `override.cfg`, append `_GodotMcpPilot` under `[autoload]` cleanly without duplicating sections.)*
3. **Self-Cleanup in `pilot.gd._init()`:** Approximately 80–100ms after process start—immediately after C++ `ProjectSettings` reads `override.cfg`—`pilot.gd._init()` restores `override.cfg.bak` to `override.cfg` (or deletes `override.cfg` if no backup existed). Thus `git status` is clean *while* the game runs and remains clean even if the host MCP server receives `SIGKILL`.
4. **Host Recovery:** `OverrideInjector.restore()` also runs in `finally` on game exit/launch failure, and `recoverStale()` cleans up any leftover transient `override.cfg` / `.bak` from a prior crashed boot before launching a new session.

### 5.2 Non-Pause-Clobbering World Freeze (`autopause`)
Toggling `get_tree().paused = true` interferes with games that have their own Pause Menu logic. Instead, `pilot.gd` freezes the game world via:
- Tracking `get_tree().current_scene`: saving its original `process_mode` (default `PROCESS_MODE_INHERIT`) and setting `current_scene.process_mode = Node.PROCESS_MODE_DISABLED`.
- Calling `PhysicsServer2D.set_active(false)` and `PhysicsServer3D.set_active(false)`.
- Running `_GodotMcpPilot` itself with `process_mode = Node.PROCESS_MODE_ALWAYS`.
- On unfreeze/step: restoring `current_scene`'s original `process_mode` and reactivating both physics servers, while leaving `get_tree().paused` completely untouched.

### 5.3 Thread-Safe Structured Telemetry (`OS.add_logger`)
- When `ClassDB.class_exists("Logger")` (Godot `>= 4.5`), `pilot.gd._init()` dynamically compiles an internal `GDScript` subclass extending `Logger` via `GDScript.new()` + `reload()` (avoiding compile errors when parsed on Godot `4.0–4.4`).
- Because Godot invokes `_log_error()` and `_log_message()` from background/worker threads, the logger pushes structured entries (`kind`, `errorType`, `file`, `line`, `function`, `code`, `rationale`, `backtrace` via `ScriptBacktrace.format()`) into a `Mutex`-guarded array, which `pilot.gd._process()` drains and emits over NDJSON on the main thread.
- Host `GameSessionManager` merges NDJSON `error`/`log` events with `stderr` diagnostics so startup parse failures and older Godot versions (`4.0–4.4`) still report structured `DiagnosticItem` records.

### 5.4 TAS `game_step`, `click_control`, & Native Filmstrip Stitching
- **Handshake:** Server binds `127.0.0.1:0` (`NdjsonBridgeServer`), passes `GODOT_MCP_PORT` to Godot, and waits for `hello`. If the child exits before `hello`, `GameSessionManager` fails fast immediately and returns parsed `stderr` diagnostics.
- **Action Execution:** `game_step` accepts `actions[]` (`key`, `mouse_button`, `mouse_move`, `action`, `text`, `click_control`, `wait`), `frames` or `durationMs`, `timeScale`, `until` stop triggers (`expression`, `onNewError`, `uiNodeVisible`, `timeoutMs`), `capture` (`"final" | "filmstrip" | "none"`), `filmstripFrames`, and `freezeAfter` (default `true`).
- **UI Control Clicking (`click_control`):** Resolves the target `Control` node by path/name, maps its center to viewport coordinates using `control.get_global_transform_with_canvas() * (control.size * 0.5)` (accurate under `canvas_items` / `viewport` stretch modes), emits `InputEventMouseButton` `pressed = true`, advances a frame, and emits `pressed = false` so Godot `BaseButton.pressed` fires reliably.
- **Capture & Filmstrip Stitching:** Waits for `await RenderingServer.frame_post_draw`, reads `get_viewport().get_texture().get_image()`, and either encodes that PNG (`Marshalls.raw_to_base64(img.save_png_to_buffer())`) or samples `filmstripFrames` across the step and composites them inside GDScript via `Image.resize` + `Image.blit_rect` into a 2×2, 3×2, or 3×3 grid PNG—zero npm image dependencies.
- **Timeout & Hang Recovery:** Every NDJSON command carries a deadline (`timeoutMs`). If game code hits an infinite `while true:` loop, the request rejects cleanly on timeout and `stop()` terminates via `SIGTERM` followed by `SIGKILL` after 1500ms while preserving buffered logs.

---

## 6. Complete 14-Tool Surface Specification

| # | Tool Name | Category | Purpose & Key Inputs | Output Payload |
| --- | --- | --- | --- | --- |
| 1 | `project_info` | Discovery | Inspect `project.godot`, Godot version, main scene (`uid://` resolved), viewport, renderer, autoloads, InputMap actions, `.tscn`/`.gd` inventory. Input: `{ projectPath? }` | JSON metadata summary |
| 2 | `godot_api_docs` | Discovery | Look up cached `doctool` ClassDB docs for exact local Godot version. Input: `{ className?, member?, search? }` | JSON class/member/search docs |
| 3 | `project_diagnostics` | Validation | Validate `.gd` scripts and `.tscn` scenes via headless Godot (`--check-only` / `ResourceLoader`), optionally run `--import`. Input: `{ projectPath?, runImport?, scriptsOnly? }` | `{ ok, diagnostics: DiagnosticItem[] }` |
| 4 | `project_settings_patch` | Authoring | Set `project.godot` keys, register/remove `*res://...` autoloads, configure InputMap actions (`Key`, `MouseButton`) via `ConfigFile`. Input: `{ projectPath?, set?, autoloads?, inputActions? }` | `{ ok, changedKeys }` |
| 5 | `scene_inspect` | Authoring | Inspect `.tscn`/`.tres` structure (nodes, types, scripts, non-default properties, groups, signal connections, ext resources). Input: `{ projectPath?, scenePath, maxDepth? }` | Structured scene JSON |
| 6 | `scene_patch` | Authoring | Apply batched atomic ops (`create_scene`, `add_node`, `modify_node`, `remove_node`, `reparent_node`, `connect_signal`, `disconnect_signal`, `add_collision_shape`) in one headless Godot run; sets `owner` recursively and saves via `PackedScene` + `ResourceSaver`. Input: `{ projectPath?, scenePath, ops[] }` | `{ ok, appliedOps, scenePath }` |
| 7 | `run_headless_script` | Escape Hatch | Run an arbitrary GDScript snippet `run(tree: SceneTree)` headlessly for procedural setups (tilemaps, animations, batch assets). Input: `{ projectPath?, code, timeoutMs? }` | `{ ok, result, diagnostics }` |
| 8 | `game_launch` | Pilot | Stage `.godot/mcp/pilot.gd` + transient `override.cfg`, launch game window (`--windowed`), connect NDJSON, optionally freeze on frame 1 (`startPaused`). Input: `{ projectPath?, scene?, resolution?, position?, startPaused?, timeoutMs? }` | `{ ok, pid, godotVersion, paused, scene, diagnostics }` |
| 9 | `game_step` | Pilot / Playtest | Unfreeze, execute `actions[]` (keys, mouse, actions, text, `click_control`, waits), advance `frames`/`durationMs` at optional `timeScale`, evaluate `until` trigger, capture `"final"` PNG or `"filmstrip"` grid, re-freeze if `freezeAfter`. Input: `{ actions?, durationMs?, frames?, timeScale?, until?, capture?, filmstripFrames?, freezeAfter?, timeoutMs? }` | Image (`image/png`, unless `capture: "none"`) + JSON `StepResult` |
| 10 | `game_screenshot` | Pilot | Capture current viewport PNG (without advancing game ticks if frozen). Input: `{ maxWidth? }` | Image (`image/png`) + `{ width, height }` |
| 11 | `game_inspect` | Pilot | Query live `SceneTree` nodes, visible `Control` rects/text/disabled states, and `Performance` FPS/memory/draw-call monitors. Input: `{ rootPath?, maxDepth?, includeControls?, includePerformance? }` | Live tree + controls + metrics JSON |
| 12 | `game_eval` | Pilot | Evaluate a GDScript expression or statement block against the live `SceneTree` (e.g., 60fps in-engine probes, state inspection). Input: `{ code, timeoutMs? }` | `{ ok, result, diagnostics }` |
| 13 | `game_logs` | Pilot | Read and optionally drain buffered structured `error` / `log` / `stderr` diagnostics from the running or last game session. Input: `{ clear?, sinceSeq?, kinds? }` | `{ entries: DiagnosticItem[], dropped }` |
| 14 | `game_stop` | Pilot | Gracefully quit (`quit` command -> `SIGTERM` -> `SIGKILL` fallback), verify `override.cfg` clean, return final buffered diagnostics. Input: `{}` | `{ ok, exitCode, diagnostics }` |

---

## 7. Distribution & Packaging

- **`npx` (Primary):** Published to npm as `godot-mcp` (`type: "module"`, `"bin": { "godot-mcp": "./dist/cli.js" }`). `tsup` bundles TypeScript into ESM `dist/cli.js` and `dist/index.js` and copies `src/gdscript/*.gd` into `dist/gdscript/`. Packed tarball size stays `< 100 KB` with zero build scripts or native addons.
- **Homebrew Tap:** `Formula/godot-mcp.rb` declaring `depends_on "node"` and installing via `Language::Node.std_npm_install_args(libexec)` + `bin.install_symlink`.
- **CI / Release:** GitHub Actions `ci.yml` runs typecheck, unit tests, and Godot integration tests on Node 22 + Godot 4 (headless / `xvfb-run`), and `release.yml` publishes to npm on version tags and computes the tarball SHA-256 for Homebrew tap updates.
