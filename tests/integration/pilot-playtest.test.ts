import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createGodotMcpServer } from "../../src/index.js";
import { locateGodot, resolveGdscriptAssetPath } from "../../src/godot/locator.js";
import { OverrideInjector } from "../../src/pilot/override-injector.js";
import { GameSessionManager } from "../../src/pilot/session-manager.js";
import { createTempGodotProject } from "../helpers/fixture-project.js";

function parsePngDimensions(base64: string): { validHeader: boolean; width: number; height: number } {
  const buf = Buffer.from(base64, "base64");
  const validHeader =
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf.subarray(12, 16).toString("ascii") === "IHDR";
  return {
    validHeader,
    width: buf.length >= 24 ? buf.readUInt32BE(16) : 0,
    height: buf.length >= 24 ? buf.readUInt32BE(20) : 0,
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

describe("Pilot playtest & GameSessionManager (live Godot)", () => {
  it("preserves pre-existing override.cfg byte-for-byte mid-run and after stop (Review Focus #2)", async () => {
    const godot = await locateGodot();
    const originalOverride =
      '[display]\n\nwindow/size/viewport_width=640\n\n[autoload]\n\nUserHelper="*res://helper.gd"\n';

    const proj = await createTempGodotProject({
      "project.godot": [
        "config_version=5",
        "",
        "[application]",
        'config/name="OverridePreserveTest"',
        'run/main_scene="res://main.tscn"',
        "",
        "[rendering]",
        'renderer/rendering_method="gl_compatibility"',
        'renderer/rendering_method.mobile="gl_compatibility"',
        "",
      ].join("\n"),
      "helper.gd": "extends Node\n",
      "main.gd": "extends Node\nvar ready_seen := true\n",
      "main.tscn": [
        "[gd_scene load_steps=2 format=3]",
        '[ext_resource type="Script" path="res://main.gd" id="1"]',
        '[node name="Main" type="Node"]',
        'script = ExtResource("1")',
        "",
      ].join("\n"),
      "override.cfg": originalOverride,
    });
    cleanups.push(proj.cleanup);

    const session = new GameSessionManager();
    cleanups.push(async () => {
      if (session.isRunning()) await session.stop();
    });

    const launchRes = await session.launch(godot, {
      projectPath: proj.dir,
      resolution: { width: 320, height: 240 },
      extraArgs: ["--audio-driver", "Dummy"],
    });
    expect(launchRes.ok).toBe(true);
    expect(launchRes.pid).toBeGreaterThan(0);
    expect(launchRes.scene).toBe("res://main.tscn");
    expect(session.isRunning()).toBe(true);

    // Pre-existing override.cfg must already be restored byte-for-byte while the game is still running.
    const overridePath = path.join(proj.dir, "override.cfg");
    expect(await fsp.readFile(overridePath, "utf8")).toBe(originalOverride);

    // User autoload from pre-existing override.cfg must still have loaded cleanly.
    const hasHelper = await session.eval('return get_tree().root.has_node("UserHelper")');
    expect(hasHelper.ok).toBe(true);
    expect(hasHelper.result).toBe(true);

    const stopRes = await session.stop();
    expect(stopRes.ok).toBe(true);
    expect(session.isRunning()).toBe(false);
    expect(await fsp.readFile(overridePath, "utf8")).toBe(originalOverride);
  });

  it("fails fast on startup syntax error and missing scene with clean override.cfg (Review Focus #1)", async () => {
    const godot = await locateGodot();
    const brokenScriptProj = await createTempGodotProject({
      "project.godot": [
        "config_version=5",
        "",
        "[application]",
        'config/name="StartupCrashTest"',
        'run/main_scene="res://main.tscn"',
        "",
        "[rendering]",
        'renderer/rendering_method="gl_compatibility"',
        'renderer/rendering_method.mobile="gl_compatibility"',
        "",
      ].join("\n"),
      "bad.gd": "extends Node\nfunc broken(\n",
      "main.tscn": [
        "[gd_scene load_steps=2 format=3]",
        '[ext_resource type="Script" path="res://bad.gd" id="1"]',
        '[node name="Main" type="Node"]',
        'script = ExtResource("1")',
        "",
      ].join("\n"),
    });
    cleanups.push(brokenScriptProj.cleanup);

    const session = new GameSessionManager();
    cleanups.push(async () => {
      if (session.isRunning()) await session.stop();
    });

    const t0 = Date.now();
    const res = await session.launch(godot, {
      projectPath: brokenScriptProj.dir,
      timeoutMs: 10_000,
      extraArgs: ["--audio-driver", "Dummy"],
    });
    const elapsed = Date.now() - t0;

    expect(res.ok).toBe(false);
    expect(elapsed).toBeLessThan(6000);
    expect(session.isRunning()).toBe(false);
    expect(fs.existsSync(path.join(brokenScriptProj.dir, "override.cfg"))).toBe(false);
    expect(
      res.diagnostics.some(
        (d) => d.severity === "error" && d.file?.includes("res://bad.gd") && d.line === 2,
      ),
    ).toBe(true);

    // Also verify immediate exit failure when main_scene itself fails to load.
    const missingSceneProj = await createTempGodotProject({
      "project.godot": [
        "config_version=5",
        "",
        "[application]",
        'config/name="MissingSceneTest"',
        'run/main_scene="res://missing.tscn"',
        "",
        "[rendering]",
        'renderer/rendering_method="gl_compatibility"',
        'renderer/rendering_method.mobile="gl_compatibility"',
        "",
      ].join("\n"),
    });
    cleanups.push(missingSceneProj.cleanup);

    const t1 = Date.now();
    const missingRes = await session.launch(godot, {
      projectPath: missingSceneProj.dir,
      timeoutMs: 10_000,
      extraArgs: ["--audio-driver", "Dummy"],
    });
    expect(missingRes.ok).toBe(false);
    expect(Date.now() - t1).toBeLessThan(6000);
    expect(fs.existsSync(path.join(missingSceneProj.dir, "override.cfg"))).toBe(false);
    expect(missingRes.diagnostics.some((d) => d.severity === "error")).toBe(true);
  });

  it("freezes world ticks via startPaused without clobbering get_tree().paused (Review Focus #4)", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "project.godot": [
        "config_version=5",
        "",
        "[application]",
        'config/name="FreezeTest"',
        'run/main_scene="res://main.tscn"',
        "",
        "[rendering]",
        'renderer/rendering_method="gl_compatibility"',
        'renderer/rendering_method.mobile="gl_compatibility"',
        "",
      ].join("\n"),
      "main.gd": [
        "extends Node",
        "var process_ticks := 0",
        "var physics_ticks := 0",
        "func _process(_delta: float) -> void:",
        "\tprocess_ticks += 1",
        "func _physics_process(_delta: float) -> void:",
        "\tphysics_ticks += 1",
        "",
      ].join("\n"),
      "main.tscn": [
        "[gd_scene load_steps=2 format=3]",
        '[ext_resource type="Script" path="res://main.gd" id="1"]',
        '[node name="Main" type="Node"]',
        'script = ExtResource("1")',
        "",
      ].join("\n"),
    });
    cleanups.push(proj.cleanup);

    const session = new GameSessionManager();
    cleanups.push(async () => {
      if (session.isRunning()) await session.stop();
    });

    const launchRes = await session.launch(godot, {
      projectPath: proj.dir,
      startPaused: true,
      resolution: { width: 320, height: 240 },
      extraArgs: ["--audio-driver", "Dummy"],
    });
    expect(launchRes.ok).toBe(true);
    expect(launchRes.paused).toBe(true);
    // Project had no override.cfg originally, so it must already be deleted mid-run.
    expect(fs.existsSync(path.join(proj.dir, "override.cfg"))).toBe(false);

    // Wait briefly and confirm simulation ticks stay frozen while get_tree().paused stays false.
    await new Promise((r) => setTimeout(r, 150));
    const treePaused = await session.eval("return get_tree().paused");
    expect(treePaused.ok).toBe(true);
    expect(treePaused.result).toBe(false);

    const ticksFrozen = await session.eval(
      "return [get_tree().current_scene.process_ticks, get_tree().current_scene.physics_ticks]",
    );
    expect(ticksFrozen.ok).toBe(true);
    expect(ticksFrozen.result).toEqual([0, 0]);

    // Game sets get_tree().paused = true (e.g. its own pause menu); stepping must preserve it.
    const setPaused = await session.eval("get_tree().paused = true");
    expect(setPaused.ok).toBe(true);

    const stepWhileTreePaused = await session.step({ frames: 3, capture: "none", freezeAfter: true });
    expect(stepWhileTreePaused.ok).toBe(true);
    expect(stepWhileTreePaused.paused).toBe(true);

    const treeStillPaused = await session.eval("return get_tree().paused");
    expect(treeStillPaused.ok).toBe(true);
    expect(treeStillPaused.result).toBe(true);

    // Once game unpauses itself, stepping advances simulation ticks cleanly.
    await session.eval("get_tree().paused = false");
    const stepUnpaused = await session.step({ frames: 4, capture: "none", freezeAfter: true });
    expect(stepUnpaused.ok).toBe(true);
    expect(stepUnpaused.framesAdvanced).toBe(4);
    const ticksAfter = await session.eval("return get_tree().current_scene.physics_ticks");
    expect(Number(ticksAfter.result)).toBeGreaterThanOrEqual(4);
  });

  it("supports stretched click_control, held actions, filmstrip capture, until triggers, and Logger telemetry (Review Focus #5)", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "project.godot": [
        "config_version=5",
        "",
        "[application]",
        'config/name="StretchPlaytest"',
        'run/main_scene="res://main.tscn"',
        "",
        "[display]",
        "window/size/viewport_width=320",
        "window/size/viewport_height=240",
        'window/stretch/mode="canvas_items"',
        "",
        "[input]",
        'move_right={\n"deadzone": 0.5,\n"events": []\n}',
        "",
        "[rendering]",
        'renderer/rendering_method="gl_compatibility"',
        'renderer/rendering_method.mobile="gl_compatibility"',
        "",
      ].join("\n"),
      "main.gd": [
        "extends Control",
        "var clicked := false",
        "var emitted_boom := false",
        "func _ready() -> void:",
        "\t$StartButton.pressed.connect(_on_start_pressed)",
        "func _on_start_pressed() -> void:",
        "\tclicked = true",
        "\t$Popup.visible = true",
        "func _physics_process(delta: float) -> void:",
        "\tif Input.is_action_pressed(\"move_right\"):",
        "\t\t$Player.position.x += 120.0 * delta",
        "\tif not emitted_boom and $Player.position.x >= 12.0:",
        "\t\temitted_boom = true",
        '\t\tpush_error("boom")',
        "",
      ].join("\n"),
      "main.tscn": [
        "[gd_scene load_steps=2 format=3]",
        '[ext_resource type="Script" path="res://main.gd" id="1"]',
        '[node name="Main" type="Control"]',
        "layout_mode = 3",
        "anchors_preset = 15",
        "anchor_right = 1.0",
        "anchor_bottom = 1.0",
        'script = ExtResource("1")',
        "",
        '[node name="StartButton" type="Button" parent="."]',
        "offset_left = 100.0",
        "offset_top = 80.0",
        "offset_right = 200.0",
        "offset_bottom = 120.0",
        'text = "Start"',
        "",
        '[node name="Popup" type="Label" parent="."]',
        "visible = false",
        "offset_left = 20.0",
        "offset_top = 20.0",
        "offset_right = 140.0",
        "offset_bottom = 44.0",
        'text = "Started"',
        "",
        '[node name="NameInput" type="LineEdit" parent="."]',
        "offset_left = 20.0",
        "offset_top = 150.0",
        "offset_right = 160.0",
        "offset_bottom = 180.0",
        "",
        '[node name="Player" type="CharacterBody2D" parent="."]',
        "position = Vector2(0, 180)",
        "",
      ].join("\n"),
    });
    cleanups.push(proj.cleanup);

    const session = new GameSessionManager();
    cleanups.push(async () => {
      if (session.isRunning()) await session.stop();
    });

    const launchRes = await session.launch(godot, {
      projectPath: proj.dir,
      resolution: { width: 640, height: 480 },
      startPaused: true,
      extraArgs: ["--audio-driver", "Dummy"],
    });
    expect(launchRes.ok).toBe(true);

    // 1. click_control inside canvas_items stretched viewport (320x240 -> 640x480) + until uiNodeVisible + final PNG capture
    const clickStep = await session.step({
      actions: [{ type: "click_control", target: "Start" }],
      frames: 10,
      until: { uiNodeVisible: "Popup" },
      capture: "final",
    });
    expect(clickStep.ok).toBe(true);
    expect(clickStep.stoppedBy).toBe("until_ui_visible");
    expect(clickStep.paused).toBe(true);
    expect(clickStep.imageBase64).toBeTruthy();
    const finalPng = parsePngDimensions(clickStep.imageBase64!);
    expect(finalPng.validHeader).toBe(true);
    expect(finalPng.width).toBe(clickStep.width);
    expect(finalPng.height).toBe(clickStep.height);

    const clickedEval = await session.eval("return get_tree().current_scene.clicked");
    expect(clickedEval.ok).toBe(true);
    expect(clickedEval.result).toBe(true);

    // Click LineEdit and type text + wait action + async await in eval
    const textStep = await session.step({
      actions: [
        { type: "click_control", target: "NameInput" },
        { type: "wait", frames: 1 },
        { type: "text", text: "Ada" },
      ],
      frames: 3,
      capture: "none",
    });
    expect(textStep.ok).toBe(true);
    const inputTextEval = await session.eval(
      'await get_tree().process_frame\nreturn get_tree().current_scene.get_node("NameInput").text',
    );
    expect(inputTextEval.ok).toBe(true);
    expect(inputTextEval.result).toBe("Ada");

    // Inspect exposes visible controls and performance monitors
    const inspected = (await session.inspect({
      includeControls: true,
      includePerformance: true,
    })) as {
      controls?: Array<{ name: string; text?: string }>;
      performance?: { fps: number };
    };
    expect(inspected.controls?.some((c) => c.name === "StartButton" && c.text === "Start")).toBe(true);
    expect(inspected.controls?.some((c) => c.name === "Popup")).toBe(true);
    expect(typeof inspected.performance?.fps).toBe("number");

    // 2. screenshot(maxWidth) downscales cleanly
    const shot = await session.screenshot(320);
    const shotPng = parsePngDimensions(shot.base64);
    expect(shotPng.validHeader).toBe(true);
    expect(shotPng.width).toBe(320);
    expect(shot.width).toBe(320);

    // 3. Held action + durationMs + 2x2 filmstrip capture + Logger error capture ("boom")
    const filmStep = await session.step({
      actions: [{ type: "action", name: "move_right", state: "hold" }],
      durationMs: 300,
      capture: "filmstrip",
      filmstripFrames: 4,
    });
    expect(filmStep.ok).toBe(true);
    expect(filmStep.imageBase64).toBeTruthy();
    const stripPng = parsePngDimensions(filmStep.imageBase64!);
    expect(stripPng.validHeader).toBe(true);
    expect(stripPng.width).toBe(filmStep.width);
    expect(stripPng.height).toBe(filmStep.height);
    // 2x2 grid preserves single-frame aspect ratio (2*tileW x 2*tileH -> 4:3 for 640x480)
    expect(stripPng.width).toBeGreaterThanOrEqual(640);
    expect(Math.round((stripPng.width / stripPng.height) * 100)).toBe(Math.round((4 / 3) * 100));

    const playerX = await session.eval('return get_tree().current_scene.get_node("Player").position.x');
    expect(Number(playerX.result)).toBeGreaterThan(12);

    const logs = session.getLogs({ kinds: ["error"] });
    const boomLog = logs.entries.find((e) => e.message.includes("boom"));
    expect(boomLog).toBeDefined();
    expect(boomLog?.source).toBe("logger");
    expect(boomLog?.backtrace).toContain("main.gd");

    // 4. until trigger (expression) and until trigger (onNewError)
    const untilStep = await session.step({
      actions: [{ type: "action", name: "move_right", state: "hold" }],
      durationMs: 1000,
      until: { expression: 'return tree.current_scene.get_node("Player").position.x >= 45.0' },
      capture: "none",
    });
    expect(untilStep.ok).toBe(true);
    expect(untilStep.stoppedBy).toBe("until_expression");

    await session.eval('get_tree().current_scene.get_node("Player").position.x = 0.0\nget_tree().current_scene.emitted_boom = false');
    const errUntilStep = await session.step({
      actions: [{ type: "action", name: "move_right", state: "hold" }],
      durationMs: 1000,
      until: { onNewError: true },
      capture: "none",
    });
    expect(errUntilStep.ok).toBe(true);
    expect(errUntilStep.stoppedBy).toBe("until_error");
    expect(errUntilStep.diagnostics.some((d) => d.message.includes("boom"))).toBe(true);
  });

  it("rejects on eval hang deadline and kills hung Godot cleanly on stop (Review Focus #3)", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "project.godot": [
        "config_version=5",
        "",
        "[application]",
        'config/name="HangRecoveryTest"',
        'run/main_scene="res://main.tscn"',
        "",
        "[rendering]",
        'renderer/rendering_method="gl_compatibility"',
        'renderer/rendering_method.mobile="gl_compatibility"',
        "",
      ].join("\n"),
      "main.tscn": '[gd_scene format=3]\n[node name="Main" type="Node"]\n',
    });
    cleanups.push(proj.cleanup);

    const session = new GameSessionManager();
    cleanups.push(async () => {
      if (session.isRunning()) await session.stop();
    });

    const launchRes = await session.launch(godot, {
      projectPath: proj.dir,
      startPaused: true,
      resolution: { width: 320, height: 240 },
      extraArgs: ["--audio-driver", "Dummy"],
    });
    expect(launchRes.ok).toBe(true);

    // Emit a diagnostic before hanging so we verify buffered logs survive stop().
    await session.eval('push_error("pre_hang_error")');

    await expect(session.eval("while true: pass", 400)).rejects.toThrow(/timed out/i);

    const stopRes = await session.stop();
    expect(stopRes.ok).toBe(true);
    expect(session.isRunning()).toBe(false);
    expect(fs.existsSync(path.join(proj.dir, "override.cfg"))).toBe(false);
    expect(stopRes.diagnostics.some((d) => d.message.includes("pre_hang_error"))).toBe(true);
  });

  it("avoids static OS logger calls, re-freezes switched scenes, and merges stderr in step/eval", async () => {
    const pilotSrc = await fsp.readFile(resolveGdscriptAssetPath("pilot.gd"), "utf8");
    expect(pilotSrc).not.toMatch(/\bOS\.(?:add_logger|remove_logger)\b/);

    const godot = await locateGodot();
    const tickScript = [
      "extends Node",
      "var process_ticks := 0",
      "var physics_ticks := 0",
      "var emit_step_err := false",
      "func _process(_delta: float) -> void:",
      "\tprocess_ticks += 1",
      "func _physics_process(_delta: float) -> void:",
      "\tphysics_ticks += 1",
      "\tif emit_step_err:",
      "\t\temit_step_err = false",
      '\t\tpush_error("stderr_step_boom")',
      "",
    ].join("\n");

    const proj = await createTempGodotProject({
      "project.godot": [
        "config_version=5",
        "",
        "[application]",
        'config/name="SceneSwitchAndStderrTest"',
        'run/main_scene="res://main.tscn"',
        "",
        "[rendering]",
        'renderer/rendering_method="gl_compatibility"',
        'renderer/rendering_method.mobile="gl_compatibility"',
        "",
      ].join("\n"),
      "main.gd": tickScript,
      "next.gd": tickScript,
      "main.tscn": [
        "[gd_scene load_steps=2 format=3]",
        '[ext_resource type="Script" path="res://main.gd" id="1"]',
        '[node name="Main" type="Node"]',
        'script = ExtResource("1")',
        "",
      ].join("\n"),
      "next.tscn": [
        "[gd_scene load_steps=2 format=3]",
        '[ext_resource type="Script" path="res://next.gd" id="1"]',
        '[node name="Next" type="Node"]',
        'script = ExtResource("1")',
        "",
      ].join("\n"),
    });
    cleanups.push(proj.cleanup);

    const session = new GameSessionManager();
    cleanups.push(async () => {
      if (session.isRunning()) await session.stop();
    });

    const launchRes = await session.launch(godot, {
      projectPath: proj.dir,
      startPaused: true,
      resolution: { width: 320, height: 240 },
      extraArgs: ["--audio-driver", "Dummy"],
    });
    expect(launchRes.ok).toBe(true);
    expect(launchRes.paused).toBe(true);

    // Switching scenes while frozen must automatically freeze the newly entered current_scene.
    const switchRes = await session.eval('get_tree().change_scene_to_file("res://next.tscn")');
    expect(switchRes.ok).toBe(true);

    await new Promise((r) => setTimeout(r, 150));
    const nextState = await session.eval(
      "var cs = get_tree().current_scene\nreturn [cs.scene_file_path, cs.process_ticks, cs.physics_ticks]",
    );
    expect(nextState.ok).toBe(true);
    expect(nextState.result).toEqual(["res://next.tscn", 0, 0]);

    const stepNext = await session.step({ frames: 3, capture: "none", freezeAfter: true });
    expect(stepNext.ok).toBe(true);
    expect(stepNext.paused).toBe(true);
    const afterStepTicks = await session.eval("return get_tree().current_scene.physics_ticks");
    expect(Number(afterStepTicks.result)).toBeGreaterThanOrEqual(3);

    // Disable Logger to verify Godot 4.0-4.4 stderr fallback in eval() and step().
    await session.eval(
      'var p = get_tree().root.get_node("_GodotMcpPilot")\nif p._logger != null and OS.has_method("remove_logger"):\n\tOS.call("remove_logger", p._logger)\n\tp._logger = null',
    );
    session.getLogs({ clear: true });

    const evalErr = await session.eval('push_error("stderr_eval_boom")');
    expect(evalErr.ok).toBe(true);
    expect(
      evalErr.diagnostics.some(
        (d) => d.source === "stderr" && d.severity === "error" && d.message.includes("stderr_eval_boom"),
      ),
    ).toBe(true);

    await session.eval("get_tree().current_scene.emit_step_err = true");
    const stepErr = await session.step({ frames: 2, capture: "none" });
    expect(stepErr.ok).toBe(true);
    expect(
      stepErr.diagnostics.some(
        (d) => d.source === "stderr" && d.severity === "error" && d.message.includes("stderr_step_boom"),
      ),
    ).toBe(true);

    // Subsequent clean eval must not re-report prior stderr errors.
    const cleanEval = await session.eval("return 42");
    expect(cleanEval.ok).toBe(true);
    expect(cleanEval.result).toBe(42);
    expect(cleanEval.diagnostics).toEqual([]);
  });

  it("cancels an in-flight pre-spawn launch on dispose() before spawning Godot", async () => {
    const proj = await createTempGodotProject();
    cleanups.push(proj.cleanup);

    const { session, dispose } = createGodotMcpServer({ defaultProjectPath: proj.dir });
    let enteredPrepare!: () => void;
    const prepareEntered = new Promise<void>((resolve) => {
      enteredPrepare = resolve;
    });
    let releasePrepare!: () => void;
    const prepareGate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });

    const origPrepare = OverrideInjector.prepare.bind(OverrideInjector);
    const prepareSpy = vi.spyOn(OverrideInjector, "prepare").mockImplementationOnce(async (dir) => {
      enteredPrepare();
      await prepareGate;
      return origPrepare(dir);
    });
    cleanups.push(async () => {
      prepareSpy.mockRestore();
      await dispose();
    });

    const fakeGodot = {
      path: "/nonexistent-godot-should-not-spawn",
      version: { major: 4, minor: 5, patch: 1, status: "stable", raw: "4.5.1.stable", supportsLogger: true },
    };
    const launchPromise = session.launch(fakeGodot, { projectPath: proj.dir });
    await prepareEntered;

    const disposePromise = dispose();
    releasePrepare();
    await disposePromise;

    const launchRes = await launchPromise;
    expect(launchRes.ok).toBe(false);
    expect(session.isRunning()).toBe(false);
    expect(fs.existsSync(path.join(proj.dir, "override.cfg"))).toBe(false);
    expect(launchRes.diagnostics.some((d) => d.message.includes("ENOENT"))).toBe(false);
    await expect(session.launch(fakeGodot, { projectPath: proj.dir })).rejects.toThrow(/disposed/i);
  });

  it("holds action/key tap across a full physics tick and re-centers click_control release against pointer drift", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "project.godot": [
        "config_version=5",
        "",
        "[application]",
        'config/name="TapAndFocusTest"',
        'run/main_scene="res://main.tscn"',
        "",
        "[input]",
        'jump={\n"deadzone": 0.5,\n"events": []\n}',
        "",
        "[rendering]",
        'renderer/rendering_method="gl_compatibility"',
        'renderer/rendering_method.mobile="gl_compatibility"',
        "",
      ].join("\n"),
      "main.gd": [
        "extends Control",
        "var jump_just_pressed := 0",
        "var jump_pressed_ticks := 0",
        "var clicks := 0",
        "func _ready() -> void:",
        "\t$GoBtn.pressed.connect(func(): clicks += 1)",
        "func _physics_process(_delta: float) -> void:",
        '\tif Input.is_action_just_pressed("jump"):',
        "\t\tjump_just_pressed += 1",
        '\tif Input.is_action_pressed("jump"):',
        "\t\tjump_pressed_ticks += 1",
        "",
      ].join("\n"),
      "main.tscn": [
        "[gd_scene load_steps=2 format=3]",
        '[ext_resource type="Script" path="res://main.gd" id="1"]',
        '[node name="Main" type="Control"]',
        "layout_mode = 3",
        "anchors_preset = 15",
        "anchor_right = 1.0",
        "anchor_bottom = 1.0",
        'script = ExtResource("1")',
        "",
        '[node name="GoBtn" type="Button" parent="."]',
        "offset_left = 80.0",
        "offset_top = 80.0",
        "offset_right = 180.0",
        "offset_bottom = 120.0",
        'text = "Go"',
        "",
      ].join("\n"),
    });
    cleanups.push(proj.cleanup);

    const session = new GameSessionManager();
    cleanups.push(async () => {
      if (session.isRunning()) await session.stop();
    });

    const launchRes = await session.launch(godot, {
      projectPath: proj.dir,
      startPaused: true,
      resolution: { width: 320, height: 240 },
      extraArgs: ["--audio-driver", "Dummy"],
    });
    expect(launchRes.ok).toBe(true);

    // A single action tap must be seen inside _physics_process() and then cleanly released.
    const tapRes = await session.step({
      actions: [{ type: "action", name: "jump", state: "tap" }],
      frames: 4,
      capture: "none",
    });
    expect(tapRes.ok).toBe(true);
    const jumpState = await session.eval(
      'return [get_tree().current_scene.jump_just_pressed, get_tree().current_scene.jump_pressed_ticks, Input.is_action_pressed("jump")]',
    );
    expect(jumpState.ok).toBe(true);
    expect(jumpState.result).toEqual([1, 1, false]);

    // click_control must still fire pressed even if stray mouse_move drifts the pointer before release.
    const clickRes = await session.step({
      actions: [
        { type: "click_control", target: "Go" },
        { type: "mouse_move", position: { x: 2, y: 2 } },
      ],
      frames: 4,
      capture: "none",
    });
    expect(clickRes.ok).toBe(true);
    const clickEval = await session.eval("return get_tree().current_scene.clicks");
    expect(clickEval.ok).toBe(true);
    expect(clickEval.result).toBe(1);
  });
});
