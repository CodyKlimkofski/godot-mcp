# Roadmap

`godot-mcp` is built around a focused design: **a small, orthogonal MCP tool surface, zero required `res://addons/` plugins, and deterministic TAS-style playtesting**. Future releases deepen authoring, playtesting, and ecosystem integration without turning the server into a 100-tool context hog.

> Milestones below are directional and evolve based on user feedback. Open an issue or discussion if something here would unblock your workflow.

---

## `0.1.0` — Initial Public Release *(Shipped)*

- 14 focused MCP tools covering project inspection, ClassDB docs, static diagnostics, scene/settings patching, headless GDScript execution, and live playtesting.
- Zero-footprint transient `pilot.gd` injection via self-restoring `override.cfg` (preserves pre-existing `override.cfg` byte-for-byte).
- Non-clobbering `autopause` (`startPaused` / `freezeAfter`) that leaves `get_tree().paused` intact.
- Native multi-frame PNG filmstrips, `until` stop triggers (`expression`, `onNewError`, `uiNodeVisible`, `timeoutMs`), and Godot `>= 4.5` `OS.add_logger()` + `ScriptBacktrace` diagnostics.
- Published on npm (`npx -y @codyklim/godot-mcp`) and Homebrew (`brew install CodyKlimkofski/tap/godot-mcp`).

---

## `0.2.0` — Polish, Reliability & Zero-Friction Onboarding *(Shipped)*

- **Physics-safe `tap` & pointer-drift-proof `click_control`:** Hold `action`/`key` taps across a full physics tick so `_physics_process()` reliably observes them on >60Hz displays, and re-center pointer coordinates before button-up so desktop cursor movement cannot cancel `click_control`.
- **Instanced sub-scenes (`instance_scene`):** Added `instance_scene` to `scene_patch` with property/group overrides and `editableChildren` support for composable `.tscn` prefab workflows.
- **Setup & diagnostics CLI:** Added `godot-mcp doctor` (`--json` supported) to verify Node.js, Godot discovery, logger capability, display environment, and project detection in one command.
- **Automated release pipeline & visual walkthrough:** Added `--provenance` OIDC publishing, optional automated `CodyKlimkofski/homebrew-tap` SHA-256 updates, full MCP `annotations` + `outputSchema` coverage across all 14 tools, `Dockerfile` for Glama/Docker inspection, and the 3D playtesting demo GIF in `README.md`.

---

## `0.3.0` — Real-World Authoring Depth (Resources & Game Structures) *(Shipped)*

- **Resource & SubResource authoring:** Added `resource_patch` (15 tools total) to create and edit `.tres`/`.res` resources (`StandardMaterial3D`, `ShaderMaterial`, `Theme`, `StyleBoxFlat`, custom `Resource` subclasses), plus recursive inline `SubResource` coercion and `uid://`-safe saving across both `scene_patch` and `resource_patch`.
- **High-leverage game structures:** Added `set_collision_layers` (2D/3D numeric + named layers), `set_tilemap_cells`, `set_gridmap_cells`, and `set_animation` (`value`, `position_3d`, `rotation_3d`, `scale_3d`, `method`, `bezier`, `audio`, `animation` tracks) to `scene_patch`.
- **Richer static diagnostics:** `project_diagnostics` now validates `.tres`/`.res` files, runs Godot with `--debug` to surface GDScript warnings (unused/unsafe when enabled), detects broken/mismatched `uid://` references, and reports `errorCount` / `warningCount` (`includeWarnings` opt-out).

---

## `0.4.0` — Playtesting 2.0 (3D, Full Input & Replayable Regression) *(Shipped)*

- **Expanded input actions:** Added `drag` (interpolated with `button_mask` + guaranteed release), `scroll`, and gamepad (`joypad_button`, `joypad_axis`) actions to `game_step`.
- **Spatial & 3D inspection:** Added `includeSpatial` (screen-projected bounding rects, camera-frustum visibility, and world bounds for `Node2D`/`Node3D`) plus batched 2D/3D physics `raycasts` and `overlaps` to `game_inspect`.
- **Replayable TAS fixtures:** Added `game_replay` (16 tools total) and `godot-mcp replay <fixture.json>` CLI to export session recordings + PNG baselines and replay them deterministically in CI with `stopped_by`, `no_errors`, `eval`, and pure-Node `image_diff` assertions.
- **Godot 4.0–4.4 & headless CI parity:** Real-time stderr-tail fallback for `until.onNewError` when `Logger` is unavailable, automatic `xvfb-run` wrapping on headless Linux, and explicit `headless: true` launch support.

---

## `0.5.0` — Optional Live Editor Sync & C# / .NET

- **Opt-in Editor bridge:** Keep zero-addon mode as the default, while offering an optional companion editor plugin (`godot-mcp editor-plugin`) for live scene reloads, active-selection context, and editor viewport sync.
- **C# / .NET support:** Detect `.csproj`, surface `dotnet build` errors in `project_diagnostics`, and inspect C# exported properties and signals.

---

## `0.6.0`–`0.9.0` — MCP-Native Workflows, Profiling & Hardening

- **MCP Resources & Prompts:** Expose `godot://project/info`, `godot://docs/{class}`, and guided workflow prompts (e.g., `playtest-scene`, `diagnose-crash`).
- **Multi-instance playtesting:** Optional `sessionId` on `game_*` tools to launch a server + multiple clients for `MultiplayerAPI` / RPC testing.
- **Runtime profiling:** Orphan-node / memory-leak tracking across steps, frame-time breakdowns, and draw-call / physics budgets in `game_inspect`.
- **Guarded modes & matrix CI:** `--read-only` / `--no-eval` safety flags and automated CI across macOS, Linux, and Windows on Godot `4.2`, `4.4`, and latest `4.x`.

---

## `1.0.0` — Stability Contract

- Semver-frozen MCP tool schemas, response shapes, and error codes.
- End-to-end cookbook examples (2D platformer, 3D scene, UI-heavy menu).
- Published token-budget and latency benchmarks documenting the lightweight 14-tool design.
