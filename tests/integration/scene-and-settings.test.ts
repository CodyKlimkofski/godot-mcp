import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { locateGodot } from "../../src/godot/locator.js";
import {
  inspectScene,
  patchScene,
  patchProjectSettings,
  runHeadlessScript,
} from "../../src/scene/scene-service.js";
import { createTempGodotProject } from "../helpers/fixture-project.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("SceneService (headless Godot backed)", () => {
  it("creates a scene with nodes, properties, collision shape, signal, and inspects it back", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "handler.gd": "extends Node2D\nvar clicked := false\nfunc _on_btn_pressed() -> void:\n\tclicked = true\n",
    });
    cleanups.push(proj.cleanup);

    const patchRes = await patchScene(godot, proj.dir, "res://scenes/menu.tscn", [
      { op: "create_scene", rootType: "Node2D", rootName: "Menu", scriptPath: "res://handler.gd" },
      {
        op: "add_node",
        parentPath: ".",
        name: "StartButton",
        type: "Button",
        properties: { text: "Play", position: { x: 40, y: 50 }, size: { x: 120, y: 40 } },
      },
      { op: "add_node", parentPath: ".", name: "Body", type: "CharacterBody2D" },
      {
        op: "add_collision_shape",
        parentPath: "Body",
        name: "Hitbox",
        shapeType: "RectangleShape2D",
        shapeParams: { size: { x: 32, y: 48 } },
      },
      {
        op: "connect_signal",
        fromPath: "StartButton",
        signal: "pressed",
        toPath: ".",
        method: "_on_btn_pressed",
      },
    ]);
    expect(patchRes.ok).toBe(true);
    expect(patchRes.appliedOps).toBe(5);
    expect(patchRes.scenePath).toBe("res://scenes/menu.tscn");

    const inspected = await inspectScene(godot, proj.dir, "res://scenes/menu.tscn");
    expect(inspected.scenePath).toBe("res://scenes/menu.tscn");
    expect(inspected.root.name).toBe("Menu");
    expect(inspected.root.script).toBe("res://handler.gd");
    expect(inspected.root.children.map((c) => c.name)).toEqual(["StartButton", "Body"]);
    const body = inspected.root.children.find((c) => c.name === "Body")!;
    expect(body.children[0].type).toBe("CollisionShape2D");
    expect(inspected.connections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from: "StartButton", signal: "pressed", to: ".", method: "_on_btn_pressed" }),
      ]),
    );
    expect(inspected.extResources.some((r) => r.path === "res://handler.gd")).toBe(true);

    const shallow = await inspectScene(godot, proj.dir, "res://scenes/menu.tscn", 1);
    expect(shallow.root.children).toHaveLength(2);
    expect(shallow.root.children.find((c) => c.name === "Body")!.children).toEqual([]);

    const rawTscn = await fs.readFile(path.join(proj.dir, "scenes/menu.tscn"), "utf8");
    expect(rawTscn).toContain('text = "Play"');
  });

  it("supports modify, reparent with owner preservation, remove, disconnect, 3D collision shape, Variant coercion, and atomic failure", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "extra.gd": "extends Node3D\n@export var label := \"init\"\n",
      "mat.tres": '[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\nroughness = 0.25\n',
    });
    cleanups.push(proj.cleanup);

    const createRes = await patchScene(godot, proj.dir, "res://world.tscn", [
      { op: "create_scene", rootType: "Node3D", rootName: "World" },
      { op: "add_node", parentPath: ".", name: "GroupA", type: "Node3D" },
      { op: "add_node", parentPath: ".", name: "GroupB", type: "Node3D" },
      {
        op: "add_node",
        parentPath: "GroupA",
        name: "Prop",
        type: "Node3D",
        scriptPath: "res://extra.gd",
        groups: ["actors"],
        properties: { position: { x: 1, y: 2, z: 3 }, label: "updated" },
      },
      {
        op: "add_collision_shape",
        parentPath: "GroupA/Prop",
        name: "BoxCol",
        shapeType: "BoxShape3D",
        shapeParams: { size: { x: 2, y: 4, z: 6 } },
      },
      {
        op: "add_node",
        parentPath: ".",
        name: "Mesh",
        type: "MeshInstance3D",
        properties: { material_override: "res://mat.tres" },
      },
      {
        op: "add_node",
        parentPath: ".",
        name: "Sprite",
        type: "Sprite2D",
        properties: { region_enabled: true, region_rect: { x: 2, y: 4, w: 16, h: 24 } },
      },
      {
        op: "add_node",
        parentPath: ".",
        name: "Tint",
        type: "ColorRect",
        properties: { color: "#ff3366cc" },
      },
      {
        op: "add_node",
        parentPath: ".",
        name: "SubView",
        type: "SubViewport",
        properties: { size: { x: 320, y: 240 } },
      },
      {
        op: "add_node",
        parentPath: ".",
        name: "Trigger",
        type: "Timer",
      },
      {
        op: "connect_signal",
        fromPath: "Trigger",
        signal: "timeout",
        toPath: ".",
        method: "queue_free",
      },
    ]);
    expect(createRes.ok).toBe(true);

    const mutateRes = await patchScene(godot, proj.dir, "res://world.tscn", [
      {
        op: "modify_node",
        nodePath: "GroupA/Prop",
        properties: { position: { x: 7, y: 8, z: 9 } },
        groups: ["moved"],
      },
      { op: "reparent_node", nodePath: "GroupA/Prop", newParentPath: "GroupB", newName: "MovedProp" },
      { op: "disconnect_signal", fromPath: "Trigger", signal: "timeout", toPath: ".", method: "queue_free" },
      { op: "remove_node", nodePath: "Trigger" },
    ]);
    expect(mutateRes.ok).toBe(true);
    expect(mutateRes.appliedOps).toBe(4);

    const inspected = await inspectScene(godot, proj.dir, "res://world.tscn");
    expect(inspected.root.children.map((c) => c.name)).toEqual([
      "GroupA",
      "GroupB",
      "Mesh",
      "Sprite",
      "Tint",
      "SubView",
    ]);
    const groupB = inspected.root.children.find((c) => c.name === "GroupB")!;
    expect(groupB.children).toHaveLength(1);
    const movedProp = groupB.children[0];
    expect(movedProp.name).toBe("MovedProp");
    expect(movedProp.groups).toEqual(["moved"]);
    expect(movedProp.properties.label).toBe("updated");
    expect(movedProp.properties.transform).toMatchObject({ origin: { x: 7, y: 8, z: 9 } });
    // Subtree child must still have owner=scene_root after reparenting.
    expect(movedProp.children.map((c) => c.name)).toEqual(["BoxCol"]);
    expect(movedProp.children[0].type).toBe("CollisionShape3D");
    const mesh = inspected.root.children.find((c) => c.name === "Mesh")!;
    expect(mesh.properties.material_override).toBe("res://mat.tres");
    const sprite = inspected.root.children.find((c) => c.name === "Sprite")!;
    expect(sprite.properties.region_rect).toEqual({ x: 2, y: 4, w: 16, h: 24 });
    const tint = inspected.root.children.find((c) => c.name === "Tint")!;
    expect(tint.properties?.color).toBe("#ff3366cc");
    const subView = inspected.root.children.find((c) => c.name === "SubView")!;
    expect(subView.properties.size).toEqual({ x: 320, y: 240 });
    expect(inspected.connections).toEqual([]);

    // Also inspect a .tres resource directly.
    const matInspected = await inspectScene(godot, proj.dir, "res://mat.tres");
    expect(matInspected.root.type).toBe("StandardMaterial3D");
    expect(matInspected.root.properties.roughness).toBe(0.25);

    // Atomic batch: an invalid op must fail without writing partial mutations to disk.
    const beforeFailed = await fs.readFile(path.join(proj.dir, "world.tscn"), "utf8");
    const failRes = await patchScene(godot, proj.dir, "res://world.tscn", [
      { op: "add_node", parentPath: ".", name: "ShouldNotPersist", type: "Node" },
      { op: "add_node", parentPath: "MissingParent", name: "Bad", type: "Node" },
    ]);
    expect(failRes.ok).toBe(false);
    expect(failRes.appliedOps).toBe(0);
    expect(failRes.diagnostics.some((d) => d.severity === "error")).toBe(true);
    const afterFailed = await fs.readFile(path.join(proj.dir, "world.tscn"), "utf8");
    expect(afterFailed).toBe(beforeFailed);

    // Duplicate child name fails cleanly rather than silently renaming.
    const dupRes = await patchScene(godot, proj.dir, "res://world.tscn", [
      { op: "add_node", parentPath: ".", name: "Tint", type: "Node" },
    ]);
    expect(dupRes.ok).toBe(false);

    // Path traversal outside the project must be rejected before running Godot.
    await expect(inspectScene(godot, proj.dir, "res://../outside.tscn")).rejects.toThrow(/project/i);
    await expect(patchScene(godot, proj.dir, "/tmp/outside.tscn", [])).rejects.toThrow(/project/i);

    // Leading ".." in a filename must not be treated as parent-directory traversal.
    const dotdotRes = await patchScene(godot, proj.dir, "res://..notes.tscn", [
      { op: "create_scene", rootType: "Node", rootName: "Notes" },
    ]);
    expect(dotdotRes.ok).toBe(true);
    const dotdotInspected = await inspectScene(godot, proj.dir, "..notes.tscn");
    expect(dotdotInspected.scenePath).toBe("res://..notes.tscn");
    expect(dotdotInspected.root.name).toBe("Notes");
  });

  it("rejects malformed vector/rect/transform properties and duplicate add_collision_shape names atomically", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject();
    cleanups.push(proj.cleanup);

    const baseRes = await patchScene(godot, proj.dir, "res://guards.tscn", [
      { op: "create_scene", rootType: "Node2D", rootName: "Root" },
      { op: "add_node", parentPath: ".", name: "Body", type: "CharacterBody2D" },
      { op: "add_node", parentPath: ".", name: "Sprite", type: "Sprite2D" },
      { op: "add_node", parentPath: ".", name: "Line", type: "Line2D" },
      { op: "add_collision_shape", parentPath: "Body", shapeType: "RectangleShape2D", shapeParams: { size: { x: 10, y: 10 } } },
    ]);
    expect(baseRes.ok).toBe(true);
    const beforeScene = await fs.readFile(path.join(proj.dir, "guards.tscn"), "utf8");

    // Malformed Vector2, malformed Rect2 (nested invalid position), malformed Transform2D, null Vector2, and invalid PackedVector2Array.
    for (const badProps of [
      { nodePath: "Body", properties: { position: "10,20" } },
      { nodePath: "Body", properties: { position: [10] } },
      { nodePath: "Body", properties: { position: null } },
      { nodePath: "Sprite", properties: { region_rect: { position: "bad", size: { x: 1, y: 1 } } } },
      { nodePath: "Body", properties: { transform: { origin: "bad" } } },
      { nodePath: "Line", properties: { points: ["bad"] } },
    ] as const) {
      const res = await patchScene(godot, proj.dir, "res://guards.tscn", [
        { op: "modify_node", ...badProps },
      ]);
      expect(res.ok).toBe(false);
      expect(res.appliedOps).toBe(0);
      expect(res.diagnostics.some((d) => d.severity === "error")).toBe(true);
    }

    // Duplicate add_collision_shape with omitted name (collides on default "CollisionShape2D") and explicit duplicate name.
    const dupDefaultCol = await patchScene(godot, proj.dir, "res://guards.tscn", [
      { op: "add_collision_shape", parentPath: "Body", shapeType: "CircleShape2D" },
    ]);
    expect(dupDefaultCol.ok).toBe(false);
    expect(dupDefaultCol.appliedOps).toBe(0);

    const dupNamedCol = await patchScene(godot, proj.dir, "res://guards.tscn", [
      { op: "add_collision_shape", parentPath: ".", name: "Body", shapeType: "CircleShape2D" },
    ]);
    expect(dupNamedCol.ok).toBe(false);
    expect(dupNamedCol.appliedOps).toBe(0);

    // Scene on disk must remain untouched after all rejected patches.
    const afterScene = await fs.readFile(path.join(proj.dir, "guards.tscn"), "utf8");
    expect(afterScene).toBe(beforeScene);
  });

  it("patches project.godot autoloads/InputMap and runs arbitrary headless GDScript", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "state.gd": "extends Node\n",
    });
    cleanups.push(proj.cleanup);

    const settingsRes = await patchProjectSettings(godot, proj.dir, {
      set: {
        "application/run/main_scene": "res://scenes/menu.tscn",
        "custom/next_scene": "res://scenes/nonexistent.tscn",
      },
      autoloads: { GlobalState: "res://state.gd" },
      inputActions: {
        jump: [{ type: "key", keycode: "SPACE" }],
        fire: [{ type: "mouse_button", button: "left" }],
      },
    });
    expect(settingsRes.ok).toBe(true);
    expect(settingsRes.changedKeys).toEqual(
      expect.arrayContaining([
        "application/run/main_scene",
        "custom/next_scene",
        "autoload/GlobalState",
        "input/jump",
        "input/fire",
      ]),
    );

    const rawCfg = await fs.readFile(path.join(proj.dir, "project.godot"), "utf8");
    expect(rawCfg).toContain('GlobalState="*res://state.gd"');
    expect(rawCfg).toContain('next_scene="res://scenes/nonexistent.tscn"');
    expect(rawCfg).toContain("jump=");
    expect(rawCfg).toContain("fire=");

    const evalRes = await runHeadlessScript(
      godot,
      proj.dir,
      'return { "sum": 2 + 3, "has_jump": InputMap.has_action("jump"), "has_fire": InputMap.has_action("fire") }',
    );
    expect(evalRes.ok).toBe(true);
    expect(evalRes.result).toEqual({ sum: 5, has_jump: true, has_fire: true });

    // Multi-line space-indented script and print-only script (no return) both work.
    const printEval = await runHeadlessScript(
      godot,
      proj.dir,
      'var n := 3\nif n > 1:\n  print("hello_stdout")',
    );
    expect(printEval.ok).toBe(true);
    expect(printEval.result).toBeNull();
    expect(printEval.stdout).toContain("hello_stdout");

    // Remove autoload & input action via null.
    const removeSettingsRes = await patchProjectSettings(godot, proj.dir, {
      autoloads: { GlobalState: null },
      inputActions: { fire: null },
    });
    expect(removeSettingsRes.ok).toBe(true);
    const rawCfgAfter = await fs.readFile(path.join(proj.dir, "project.godot"), "utf8");
    expect(rawCfgAfter).not.toContain("GlobalState=");
    expect(rawCfgAfter).not.toContain("fire=");

    // Syntax error in headless script returns ok=false with error diagnostics.
    const badEval = await runHeadlessScript(godot, proj.dir, "var broken = (");
    expect(badEval.ok).toBe(false);
    expect(badEval.diagnostics.some((d) => d.severity === "error")).toBe(true);

    // Infinite loop hits timeout cleanly.
    const timeoutEval = await runHeadlessScript(godot, proj.dir, "while true:\n\tpass", 400);
    expect(timeoutEval.ok).toBe(false);
    expect(timeoutEval.diagnostics.some((d) => d.severity === "error")).toBe(true);
  });

  it("instances prefab scenes with property/group overrides, editableChildren, and atomic error guards", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "enemy.gd": 'extends Node2D\n@export var speed := 50\n',
    });
    cleanups.push(proj.cleanup);

    // Author a prefab scene first.
    const prefabRes = await patchScene(godot, proj.dir, "res://prefabs/enemy.tscn", [
      { op: "create_scene", rootType: "Node2D", rootName: "Enemy", scriptPath: "res://enemy.gd" },
      { op: "add_node", parentPath: ".", name: "Tag", type: "Label", properties: { text: "Default" } },
    ]);
    expect(prefabRes.ok).toBe(true);

    // Instance the prefab into a level scene with overrides and editable children.
    const levelRes = await patchScene(godot, proj.dir, "res://level.tscn", [
      { op: "create_scene", rootType: "Node2D", rootName: "Level" },
      {
        op: "instance_scene",
        parentPath: ".",
        scenePath: "res://prefabs/enemy.tscn",
        name: "Boss",
        properties: { position: { x: 120, y: 40 }, speed: 200 },
        groups: ["enemies"],
        editableChildren: true,
      },
      {
        op: "modify_node",
        nodePath: "Boss/Tag",
        properties: { text: "BossLabel" },
      },
    ]);
    expect(levelRes.ok).toBe(true);
    expect(levelRes.appliedOps).toBe(3);

    const inspected = await inspectScene(godot, proj.dir, "res://level.tscn");
    const boss = inspected.root.children.find((c) => c.name === "Boss");
    expect(boss).toBeDefined();
    expect(boss?.sceneFilePath).toBe("res://prefabs/enemy.tscn");
    expect(boss?.groups).toEqual(["enemies"]);
    expect(boss?.properties.speed).toBe(200);
    expect(boss?.properties.position).toEqual({ x: 120, y: 40 });

    const rawLevel = await fs.readFile(path.join(proj.dir, "level.tscn"), "utf8");
    expect(rawLevel).toContain('path="res://prefabs/enemy.tscn"');
    expect(rawLevel).toContain('text = "BossLabel"');

    // Duplicate name, missing prefab, and self-instancing fail atomically without modifying level.tscn.
    const dupRes = await patchScene(godot, proj.dir, "res://level.tscn", [
      { op: "instance_scene", parentPath: ".", scenePath: "res://prefabs/enemy.tscn", name: "Boss" },
    ]);
    expect(dupRes.ok).toBe(false);
    expect(dupRes.appliedOps).toBe(0);

    const missingRes = await patchScene(godot, proj.dir, "res://level.tscn", [
      { op: "instance_scene", parentPath: ".", scenePath: "res://prefabs/nope.tscn" },
    ]);
    expect(missingRes.ok).toBe(false);

    const selfCycleRes = await patchScene(godot, proj.dir, "res://level.tscn", [
      { op: "instance_scene", parentPath: ".", scenePath: "res://level.tscn", name: "Self" },
    ]);
    expect(selfCycleRes.ok).toBe(false);

    // Path traversal rejected before running Godot.
    await expect(
      patchScene(godot, proj.dir, "res://level.tscn", [
        { op: "instance_scene", parentPath: ".", scenePath: "../outside.tscn" },
      ]),
    ).rejects.toThrow(/project/i);

    expect(await fs.readFile(path.join(proj.dir, "level.tscn"), "utf8")).toBe(rawLevel);
  });
});
