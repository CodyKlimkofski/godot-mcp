import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { locateGodot } from "../../src/godot/locator.js";
import {
  inspectScene,
  patchResource,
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

  it("creates and patches .tres resources with uid:// preservation, ShaderMaterial ordering, Theme items, and custom Resource scripts", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "tint.gdshader": "shader_type spatial;\nuniform float strength = 0.5;\nvoid fragment() {\n\tALBEDO = vec3(strength);\n}\n",
      "stats.gd": "extends Resource\nclass_name ItemStats\n@export var power := 10\n@export var title := \"Sword\"\n",
    });
    cleanups.push(proj.cleanup);

    // StandardMaterial3D: UID assigned on create and preserved across edits.
    const matCreate = await patchResource(godot, proj.dir, "res://mats/hero.tres", [
      {
        op: "create_resource",
        resourceType: "StandardMaterial3D",
        resourceName: "HeroMat",
        properties: { albedo_color: "#2288eeff", roughness: 0.3 },
      },
    ]);
    expect(matCreate.ok).toBe(true);
    expect(matCreate.resourceType).toBe("StandardMaterial3D");
    expect(matCreate.uid).toMatch(/^uid:\/\//);

    const matEdit = await patchResource(godot, proj.dir, "res://mats/hero.tres", [
      { op: "set_properties", properties: { metallic: 0.75 } },
    ]);
    expect(matEdit.ok).toBe(true);
    expect(matEdit.uid).toBe(matCreate.uid);

    const matInspected = await inspectScene(godot, proj.dir, "res://mats/hero.tres");
    expect(matInspected.uid).toBe(matCreate.uid);
    expect(matInspected.root.properties.metallic).toBe(0.75);
    expect(matInspected.root.properties.roughness).toBeCloseTo(0.3, 5);

    // ShaderMaterial: shader_parameter/* works even when listed before shader in JSON object.
    const shaderMat = await patchResource(godot, proj.dir, "res://mats/glow.tres", [
      {
        op: "create_resource",
        resourceType: "ShaderMaterial",
        properties: {
          "shader_parameter/strength": 0.9,
          shader: "res://tint.gdshader",
        },
      },
    ]);
    expect(shaderMat.ok).toBe(true);
    const shaderCheck = await runHeadlessScript(
      godot,
      proj.dir,
      'var m := ResourceLoader.load("res://mats/glow.tres") as ShaderMaterial\nreturn m.get("shader_parameter/strength")',
    );
    expect(shaderCheck.ok).toBe(true);
    expect(shaderCheck.result).toBeCloseTo(0.9, 5);

    // Theme with inline StyleBoxFlat, color, constant, font_size, plus clearing with null.
    const themeRes = await patchResource(godot, proj.dir, "res://ui/theme.tres", [
      { op: "create_resource", resourceType: "Theme" },
      {
        op: "set_theme_item",
        itemType: "stylebox",
        themeType: "Button",
        name: "normal",
        value: { type: "StyleBoxFlat", properties: { bg_color: "#112233ff", corner_radius_top_left: 6 } },
      },
      { op: "set_theme_item", itemType: "color", themeType: "Button", name: "font_color", value: "#ffffffff" },
      { op: "set_theme_item", itemType: "constant", themeType: "Button", name: "outline_size", value: 3 },
      { op: "set_theme_item", itemType: "font_size", themeType: "Button", name: "font_size", value: 20 },
    ]);
    expect(themeRes.ok).toBe(true);
    expect(themeRes.appliedOps).toBe(5);

    const themeCheck = await runHeadlessScript(
      godot,
      proj.dir,
      [
        'var t := ResourceLoader.load("res://ui/theme.tres") as Theme',
        'var sb := t.get_stylebox("normal", "Button") as StyleBoxFlat',
        'return { "radius": sb.corner_radius_top_left, "font_size": t.get_font_size("font_size", "Button"), "outline": t.get_constant("outline_size", "Button") }',
      ].join("\n"),
    );
    expect(themeCheck.ok).toBe(true);
    expect(themeCheck.result).toEqual({ radius: 6, font_size: 20, outline: 3 });

    const themeClear = await patchResource(godot, proj.dir, "res://ui/theme.tres", [
      { op: "set_theme_item", itemType: "constant", themeType: "Button", name: "outline_size", value: null },
    ]);
    expect(themeClear.ok).toBe(true);
    const themeRawAfter = await fs.readFile(path.join(proj.dir, "ui/theme.tres"), "utf8");
    expect(themeRawAfter).not.toContain("outline_size");

    // Custom Resource subclass via scriptPath.
    const customRes = await patchResource(godot, proj.dir, "res://data/sword.tres", [
      {
        op: "create_resource",
        scriptPath: "res://stats.gd",
        properties: { power: 42, title: "Excalibur" },
      },
    ]);
    expect(customRes.ok).toBe(true);
    const customInspect = await inspectScene(godot, proj.dir, "res://data/sword.tres");
    expect(customInspect.root.script).toBe("res://stats.gd");
    expect(customInspect.root.properties.power).toBe(42);
    expect(customInspect.root.properties.title).toBe("Excalibur");

    // Atomic failure leaves disk untouched; invalid extension and traversal rejected.
    const beforeHero = await fs.readFile(path.join(proj.dir, "mats/hero.tres"), "utf8");
    const badRes = await patchResource(godot, proj.dir, "res://mats/hero.tres", [
      { op: "set_properties", properties: { roughness: 0.99 } },
      { op: "set_properties", properties: { nonexistent_prop: 123 } },
    ]);
    expect(badRes.ok).toBe(false);
    expect(badRes.appliedOps).toBe(0);
    expect(await fs.readFile(path.join(proj.dir, "mats/hero.tres"), "utf8")).toBe(beforeHero);

    await expect(
      patchResource(godot, proj.dir, "res://mats/hero.tscn", [{ op: "create_resource", resourceType: "Resource" }]),
    ).rejects.toThrow(/\.tres/i);
    await expect(
      patchResource(godot, proj.dir, "../outside.tres", [{ op: "create_resource", resourceType: "Resource" }]),
    ).rejects.toThrow(/project/i);
  });

  it("supports inline SubResources in scene_patch, collision layers, TileMapLayer, GridMap, and AnimationPlayer", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "project.godot": [
        "config_version=5",
        "[application]",
        'config/name="Structs030"',
        "[layer_names]",
        '2d_physics/layer_1="world"',
        '2d_physics/layer_2="player"',
        '2d_physics/layer_3="enemies"',
        '3d_physics/layer_1="terrain"',
        '3d_physics/layer_4="projectiles"',
        "",
      ].join("\n"),
    });
    cleanups.push(proj.cleanup);

    // Inline SubResource (nested BoxMesh -> StandardMaterial3D) + theme_override_styles/normal inline StyleBoxFlat.
    const matRes = await patchResource(godot, proj.dir, "res://shared_mat.tres", [
      { op: "create_resource", resourceType: "StandardMaterial3D", properties: { albedo_color: "#ff5500ff" } },
    ]);
    expect(matRes.ok).toBe(true);

    const inlineScene = await patchScene(godot, proj.dir, "res://inline.tscn", [
      { op: "create_scene", rootType: "Node3D", rootName: "Root" },
      {
        op: "add_node",
        parentPath: ".",
        name: "Box",
        type: "MeshInstance3D",
        properties: {
          mesh: {
            type: "BoxMesh",
            properties: {
              size: { x: 2, y: 1, z: 3 },
              material: { type: "StandardMaterial3D", properties: { roughness: 0.15 } },
            },
          },
          material_override: "res://shared_mat.tres",
        },
      },
      {
        op: "add_node",
        parentPath: ".",
        name: "Btn",
        type: "Button",
        properties: {
          text: "Go",
          "theme_override_styles/normal": {
            type: "StyleBoxFlat",
            properties: { bg_color: "#334455ff" },
          },
        },
      },
    ]);
    expect(inlineScene.ok).toBe(true);
    expect(inlineScene.uid).toMatch(/^uid:\/\//);

    const rawInlineTscn = await fs.readFile(path.join(proj.dir, "inline.tscn"), "utf8");
    expect(rawInlineTscn).toContain(`uid="${matRes.uid}"`);
    const inlineCheck = await runHeadlessScript(
      godot,
      proj.dir,
      [
        'var s := (ResourceLoader.load("res://inline.tscn") as PackedScene).instantiate()',
        'var box := s.get_node("Box") as MeshInstance3D',
        'var bm := box.mesh as BoxMesh',
        'var btn := s.get_node("Btn") as Button',
        'var sb := btn.get_theme_stylebox("normal") as StyleBoxFlat',
        'var out := { "size_z": bm.size.z, "roughness": (bm.material as StandardMaterial3D).roughness, "bg": sb.bg_color.to_html(true) }',
        's.free()',
        'return out',
      ].join("\n"),
    );
    expect(inlineCheck.ok).toBe(true);
    expect(inlineCheck.result).toMatchObject({ size_z: 3, bg: "334455ff" });
    expect((inlineCheck.result as { roughness: number }).roughness).toBeCloseTo(0.15, 5);

    // Collision layers (2D & 3D, numeric + named, replace/add/remove, RayCast2D mask-only).
    const layersScene = await patchScene(godot, proj.dir, "res://layers.tscn", [
      { op: "create_scene", rootType: "Node", rootName: "Root" },
      { op: "add_node", parentPath: ".", name: "Player", type: "CharacterBody2D" },
      { op: "set_collision_layers", nodePath: "Player", layers: ["player"], masks: [1, "enemies"] },
      { op: "set_collision_layers", nodePath: "Player", layers: [4], mode: "add" },
      { op: "set_collision_layers", nodePath: "Player", masks: ["world"], mode: "remove" },
      { op: "add_node", parentPath: ".", name: "Ray", type: "RayCast2D" },
      { op: "set_collision_layers", nodePath: "Ray", masks: ["enemies"] },
      { op: "add_node", parentPath: ".", name: "Body3D", type: "RigidBody3D" },
      { op: "set_collision_layers", nodePath: "Body3D", layers: ["projectiles"], masks: ["terrain", 2] },
    ]);
    expect(layersScene.ok).toBe(true);

    const layersCheck = await runHeadlessScript(
      godot,
      proj.dir,
      [
        'var s := (ResourceLoader.load("res://layers.tscn") as PackedScene).instantiate()',
        'var p := s.get_node("Player") as CharacterBody2D',
        'var r := s.get_node("Ray") as RayCast2D',
        'var b := s.get_node("Body3D") as RigidBody3D',
        'var out := { "p_layer": p.collision_layer, "p_mask": p.collision_mask, "r_mask": r.collision_mask, "b_layer": b.collision_layer, "b_mask": b.collision_mask }',
        's.free()',
        'return out',
      ].join("\n"),
    );
    expect(layersCheck.ok).toBe(true);
    expect(layersCheck.result).toEqual({ p_layer: 10, p_mask: 4, r_mask: 4, b_layer: 8, b_mask: 3 });

    // Unknown layer name / out-of-range index fails atomically.
    const badLayer = await patchScene(godot, proj.dir, "res://layers.tscn", [
      { op: "set_collision_layers", nodePath: "Player", layers: ["nope"] },
    ]);
    expect(badLayer.ok).toBe(false);
    expect(badLayer.appliedOps).toBe(0);

    // TileMapLayer + GridMap + AnimationPlayer.
    const tsRes = await patchResource(godot, proj.dir, "res://tiles.tres", [
      { op: "create_resource", resourceType: "TileSet" },
    ]);
    expect(tsRes.ok).toBe(true);
    const mlRes = await patchResource(godot, proj.dir, "res://meshes.tres", [
      { op: "create_resource", resourceType: "MeshLibrary" },
    ]);
    expect(mlRes.ok).toBe(true);

    const structsScene = await patchScene(godot, proj.dir, "res://structs.tscn", [
      { op: "create_scene", rootType: "Node3D", rootName: "Structs" },
      { op: "add_node", parentPath: ".", name: "Ground", type: "TileMapLayer" },
      {
        op: "set_tilemap_cells",
        nodePath: "Ground",
        clear: true,
        tileSetPath: "res://tiles.tres",
        cells: [
          { coords: { x: 1, y: 2 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
          { coords: [3, 4], sourceId: 0, atlasCoords: [1, 0] },
          { coords: [3, 4], sourceId: -1 },
        ],
      },
      { op: "add_node", parentPath: ".", name: "Grid", type: "GridMap" },
      {
        op: "set_gridmap_cells",
        nodePath: "Grid",
        clear: true,
        meshLibraryPath: "res://meshes.tres",
        cells: [
          { position: { x: 1, y: 0, z: 2 }, item: 0, orientation: 10 },
          { position: [2, 0, 2], item: 1, orientation: 0 },
          { position: [2, 0, 2], item: -1 },
        ],
      },
      { op: "add_node", parentPath: ".", name: "Anim", type: "AnimationPlayer" },
      {
        op: "set_animation",
        nodePath: "Anim",
        name: "bounce",
        length: 1.5,
        loopMode: "linear",
        tracks: [
          {
            type: "value",
            path: "Ground:modulate",
            keys: [
              { time: 0.0, value: "#ffffffff" },
              { time: 1.5, value: "#ff0000ff" },
            ],
          },
          {
            type: "position_3d",
            path: "Grid",
            keys: [
              { time: 0.0, value: { x: 0, y: 0, z: 0 } },
              { time: 1.0, value: [0, 2, 0] },
            ],
          },
          {
            type: "rotation_3d",
            path: "Grid",
            keys: [{ time: 0.0, value: [0, 0, 0, 1] }],
          },
          {
            type: "method",
            path: ".",
            keys: [{ time: 0.5, method: "print", args: ["ping"] }],
          },
          {
            type: "bezier",
            path: "Grid:position:y",
            keys: [{ time: 0.0, value: 0.0, inHandle: [-0.2, 0], outHandle: [0.2, 0.5] }],
          },
        ],
      },
      {
        op: "set_animation",
        nodePath: "Anim",
        library: "fx",
        name: "temp_fx",
        tracks: [],
      },
    ]);
    expect(structsScene.ok).toBe(true);

    const structsCheck = await runHeadlessScript(
      godot,
      proj.dir,
      [
        'var s := (ResourceLoader.load("res://structs.tscn") as PackedScene).instantiate()',
        'var g := s.get_node("Ground")',
        'var gm := s.get_node("Grid")',
        'var ap := s.get_node("Anim") as AnimationPlayer',
        'var anim := ap.get_animation("bounce")',
        'var out := {',
        '\t"tile_kept": g.call("get_cell_source_id", Vector2i(1, 2)),',
        '\t"tile_erased": g.call("get_cell_source_id", Vector2i(3, 4)),',
        '\t"grid_item": gm.call("get_cell_item", Vector3i(1, 0, 2)),',
        '\t"grid_orient": gm.call("get_cell_item_orientation", Vector3i(1, 0, 2)),',
        '\t"grid_erased": gm.call("get_cell_item", Vector3i(2, 0, 2)),',
        '\t"anim_tracks": anim.get_track_count(),',
        '\t"anim_len": anim.length,',
        '\t"has_fx": ap.has_animation("fx/temp_fx"),',
        '}',
        's.free()',
        'return out',
      ].join("\n"),
    );
    expect(structsCheck.ok).toBe(true);
    expect(structsCheck.result).toEqual({
      tile_kept: 0,
      tile_erased: -1,
      grid_item: 0,
      grid_orient: 10,
      grid_erased: -1,
      anim_tracks: 5,
      anim_len: 1.5,
      has_fx: true,
    });

    // Remove animation from named library & guard wrong node types atomically.
    const removeAnim = await patchScene(godot, proj.dir, "res://structs.tscn", [
      { op: "set_animation", nodePath: "Anim", library: "fx", name: "temp_fx", remove: true },
    ]);
    expect(removeAnim.ok).toBe(true);
    const fxGone = await runHeadlessScript(
      godot,
      proj.dir,
      'var s := (ResourceLoader.load("res://structs.tscn") as PackedScene).instantiate()\nvar has := (s.get_node("Anim") as AnimationPlayer).has_animation("fx/temp_fx")\ns.free()\nreturn has',
    );
    expect(fxGone.result).toBe(false);

    for (const badOp of [
      { op: "set_tilemap_cells" as const, nodePath: "Grid", cells: [] },
      { op: "set_gridmap_cells" as const, nodePath: "Ground", cells: [] },
      { op: "set_animation" as const, nodePath: "Ground", name: "x" },
    ]) {
      const badRes = await patchScene(godot, proj.dir, "res://structs.tscn", [badOp]);
      expect(badRes.ok).toBe(false);
      expect(badRes.appliedOps).toBe(0);
    }
  });
});
