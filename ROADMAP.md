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

## `0.2.0` — Polish, Reliability & Zero-Friction Onboarding

- **Focus-proof synthetic input:** Harden `click_control` and pointer actions against host desktop focus/cursor interference on macOS and Windows.
- **Setup & diagnostics CLI:** Add `godot-mcp doctor` to verify Node, Godot discovery, renderer, and display environment in one command.
- **Automated release pipeline:** GitHub Actions OIDC npm publishing with provenance (`--provenance`), automated `CodyKlimkofski/homebrew-tap` SHA-256 updates, and MCP Registry publishing via `server.json`.
- **README visual walkthrough:** End-to-end demo GIF showing scene authoring, filmstrip playtesting, `ScriptBacktrace` error capture, and fix verification.

---

## `0.3.0` — Real-World Authoring Depth (Prefabs & Resources)

- **Instanced sub-scenes:** Add `instance_scene` to `scene_patch` with editable-child property overrides for prefab-based Godot workflows.
- **Resource & SubResource authoring:** Create and edit `.tres` resources (`StandardMaterial3D`, `ShaderMaterial`, `Theme`, `StyleBoxFlat`, custom `Resource` subclasses) and inline `SubResource` properties with `uid://`-safe linking.
- **High-leverage game structures:** Structured authoring support for `TileMapLayer`, `GridMap`, collision layers/masks, and `AnimationPlayer` tracks without tool bloat.
- **Richer static diagnostics:** Surface GDScript warnings (unused variables, unsafe lines, broken `uid://` references) alongside hard errors in `project_diagnostics`.

---

## `0.4.0` — Playtesting 2.0 (3D, Full Input & Replayable Regression)

- **Expanded input actions:** Add `drag`, `scroll`, and gamepad (`joypad_button`, `joypad_axis`) actions to `game_step`.
- **Spatial & 3D inspection:** Screen-projected bounding boxes, camera-frustum visibility, and optional raycast/overlap checks for `Node2D`/`Node3D` in `game_inspect`.
- **Replayable TAS fixtures:** Record/export `game_step` runs as JSON fixtures and replay them deterministically in CI with state assertions or image-diff thresholds.
- **Godot 4.0–4.4 & headless CI parity:** Stderr-tail fallback for `until.onNewError` on Godot 4.0–4.4 and automatic `xvfb-run` / headless display handling on Linux CI.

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
