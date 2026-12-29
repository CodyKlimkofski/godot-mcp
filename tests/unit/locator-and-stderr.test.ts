import { describe, it, expect } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseGodotVersion, buildGodotEnv, resolveGdscriptAssetPath, locateGodot } from "../../src/godot/locator.js";
import { parseGodotStderr, runGodotHeadless } from "../../src/godot/runner.js";
import { createTempGodotProject } from "../helpers/fixture-project.js";

describe("parseGodotVersion", () => {
  it("parses standard Godot 4 version strings", () => {
    expect(parseGodotVersion("4.7.2.stable.official.ed1daf0bf")).toEqual({
      major: 4,
      minor: 7,
      patch: 2,
      status: "stable",
      raw: "4.7.2.stable.official.ed1daf0bf",
      supportsLogger: true,
    });
    expect(parseGodotVersion("4.3.stable.official")).toMatchObject({
      major: 4,
      minor: 3,
      patch: 0,
      supportsLogger: false,
    });
    expect(parseGodotVersion("4.5.0.rc1.official")).toMatchObject({
      major: 4,
      minor: 5,
      patch: 0,
      supportsLogger: true,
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
      'ERROR: Condition "ret != noErr" is true. Returning: ""',
      "   at: get_system_ca_certificates (platform/macos/os_macos.mm:1035)",
      'SCRIPT ERROR: Parse Error: Unexpected "Identifier" in class body.',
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

  it("extracts res:// file and line from Godot text-resource invalid UID warnings", () => {
    const sample = [
      "WARNING: res://scenes/main.tscn:2 - ext_resource, invalid UID: uid://bogus99999999 - using text path instead: res://main.gd",
      "     at: load (scene/resources/resource_format_text.cpp:501)",
    ].join("\n");

    const items = parseGodotStderr(sample);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      source: "stderr",
      severity: "warning",
      errorType: "warning",
      file: "res://scenes/main.tscn",
      line: 2,
    });
    expect(items[0].message).toContain("invalid UID");
  });
});

describe("buildGodotEnv & resolveGdscriptAssetPath", () => {
  it("provides a writable HOME/XDG dir when Godot config dir is unwritable", async () => {
    const blockerDir = await fsp.mkdtemp(path.join(os.tmpdir(), "godot-mcp-blocker-"));
    const blockerFile = path.join(blockerDir, "not-a-dir");
    await fsp.writeFile(blockerFile, "x");
    const { env, tempHome } = await buildGodotEnv({
      HOME: blockerFile,
      APPDATA: path.join(blockerFile, "Roaming"),
      XDG_CONFIG_HOME: path.join(blockerFile, "config"),
    });
    try {
      expect(env.HOME).not.toBe(blockerFile);
      expect(fs.existsSync(env.HOME!)).toBe(true);
    } finally {
      if (tempHome) await fsp.rm(tempHome, { recursive: true, force: true });
      await fsp.rm(blockerDir, { recursive: true, force: true });
    }
  });

  it("locates gdscript assets from src/gdscript", () => {
    expect(resolveGdscriptAssetPath("scene_ops.gd")).toMatch(/scene_ops\.gd$/);
  });

  it("locates local godot binary when available", async () => {
    const info = await locateGodot();
    expect(info.version.major).toBe(4);
    expect(fs.existsSync(info.path)).toBe(true);
  });

  it("runs headless godot against a temp fixture project with clean diagnostics", async () => {
    const godot = await locateGodot();
    const proj = await createTempGodotProject({
      "probe.gd": 'extends SceneTree\nfunc _init() -> void:\n\tprint("OK")\n\tquit(0)\n',
    });
    try {
      const res = await runGodotHeadless({
        godot,
        projectPath: proj.dir,
        args: ["-s", "probe.gd"],
        timeoutMs: 15000,
      });
      expect(res.timedOut).toBe(false);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("OK");
      expect(res.diagnostics).toEqual([]);
    } finally {
      await proj.cleanup();
    }
  });
});
