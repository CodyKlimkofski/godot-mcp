import { describe, it, expect, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { locateGodot } from "../../src/godot/locator.js";
import { getProjectInfo, resolveProjectPath, runProjectDiagnostics } from "../../src/godot/project.js";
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

    // Fresh instance reads the cached JSON index and supports ranked search without className.
    const cache2 = new GodotDocsCache(cacheDir);
    const searchRes = await cache2.lookup(godot, { search: "move_and_slide" });
    expect(searchRes.found).toBe(true);
    expect(searchRes.matches.some((m) => m.className === "CharacterBody2D" && m.name === "move_and_slide")).toBe(true);

    const missingSearchRes = await cache2.lookup(godot, { className: "Node2D", search: "nonexistent_xyz" });
    expect(missingSearchRes.found).toBe(false);
    expect(missingSearchRes.matches).toEqual([]);
  });

  it("reads project_info and reports ok=true on valid project, exact file/line error on broken script", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "main.gd": "extends Node\nfunc _ready() -> void:\n\tpass\n",
      "main.tscn": '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      "project.godot": 'config_version=5\n\n[application]\nconfig/name="FixtureGame"\nrun/main_scene="res://main.tscn"\n\n[autoload]\nGameState="*res://main.gd"\n\n[input]\njump={ "deadzone": 0.5, "events": [] }\n\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
    });
    cleanups.push(proj.cleanup);

    const nestedDir = path.join(proj.dir, "scenes", "levels");
    await fs.mkdir(nestedDir, { recursive: true });
    expect(await resolveProjectPath(undefined, nestedDir)).toBe(proj.dir);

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

    await fs.rm(path.join(proj.dir, "broken.gd"));
    await fs.writeFile(
      path.join(proj.dir, "broken.tscn"),
      '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://missing.gd" id="1"]\n[node name="Broken" type="Node"]\nscript = ExtResource("1")\n',
      "utf8",
    );
    const badSceneDiag = await runProjectDiagnostics(godot, proj.dir);
    expect(badSceneDiag.ok).toBe(false);

    const scriptsOnlyDiag = await runProjectDiagnostics(godot, proj.dir, { scriptsOnly: true });
    expect(scriptsOnlyDiag.ok).toBe(true);
  });

  it("deduplicates concurrent cold-cache lookups, isolates cwd from ambient project.godot, and fails ok when runImport exits non-zero", async () => {
    const godot = await locateGodot();
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "godot-docs-concurrent-"));
    cleanups.push(() => fs.rm(cacheDir, { recursive: true, force: true }));

    const ambientProj = await createTempGodotProject({
      "project.godot": 'config_version=5\n[application]\nconfig/name="Ambient"\n[autoload]\nBad="*res://missing.gd"\n',
    });
    cleanups.push(ambientProj.cleanup);

    const cache = new GodotDocsCache(cacheDir);
    const buildSpy = vi.spyOn(cache as unknown as { loadOrBuildIndex: (...args: unknown[]) => Promise<unknown> }, "loadOrBuildIndex");

    const prevCwd = process.cwd();
    process.chdir(ambientProj.dir);
    try {
      const [r1, r2, r3] = await Promise.all([
        cache.lookup(godot, { className: "CharacterBody2D", member: "move_and_slide" }),
        cache.lookup(godot, { className: "Node2D", member: "position" }),
        cache.lookup(godot, { search: "CharacterBody2D" }),
      ]);
      expect(r1.found).toBe(true);
      expect(r2.found).toBe(true);
      expect(r3.found).toBe(true);
    } finally {
      process.chdir(prevCwd);
    }

    expect(buildSpy).toHaveBeenCalledTimes(1);
    const versionDir = path.join(cacheDir, godot.version.raw);
    expect(await fs.readdir(versionDir)).toEqual(["api-index.json"]);
    const parsed = JSON.parse(await fs.readFile(path.join(versionDir, "api-index.json"), "utf8")) as {
      classes: Record<string, unknown>;
    };
    expect(Object.keys(parsed.classes).length).toBeGreaterThan(100);
    await expect(fs.stat(path.join(ambientProj.dir, ".godot"))).rejects.toThrow();

    const emptyProj = await createTempGodotProject({});
    cleanups.push(emptyProj.cleanup);
    const failingImportDiag = await runProjectDiagnostics(
      { path: process.execPath, version: godot.version },
      emptyProj.dir,
      { runImport: true },
    );
    expect(failingImportDiag.ok).toBe(false);
    expect(failingImportDiag.diagnostics.some((d) => d.severity === "error" && d.message.includes("--import"))).toBe(true);
  });
});
