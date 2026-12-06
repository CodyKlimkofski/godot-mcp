import { describe, it, expect } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { OverrideInjector, TRANSIENT_MARKER } from "../../src/pilot/override-injector.js";
import { createTempGodotProject } from "../helpers/fixture-project.js";

describe("OverrideInjector", () => {
  it("stages pilot.gd, creates transient override.cfg when none exists, and restores idempotently", async () => {
    const proj = await createTempGodotProject();
    try {
      await OverrideInjector.prepare(proj.dir);

      const stagedPilot = path.join(proj.dir, ".godot", "mcp", "pilot.gd");
      const overridePath = path.join(proj.dir, "override.cfg");
      const backupPath = path.join(proj.dir, ".godot", "mcp", "override.cfg.bak");

      expect(fs.existsSync(stagedPilot)).toBe(true);
      expect(fs.existsSync(backupPath)).toBe(false);

      const overrideText = await fsp.readFile(overridePath, "utf8");
      expect(overrideText).toContain(TRANSIENT_MARKER);
      expect(overrideText).toContain("[autoload]");
      expect(overrideText).toContain('_GodotMcpPilot="*res://.godot/mcp/pilot.gd"');

      await OverrideInjector.restore(proj.dir);
      expect(fs.existsSync(overridePath)).toBe(false);

      // Idempotent second restore
      await OverrideInjector.restore(proj.dir);
      expect(fs.existsSync(overridePath)).toBe(false);
    } finally {
      await proj.cleanup();
    }
  });

  it("preserves existing override.cfg with [autoload] without duplicating [autoload] and restores byte-for-byte", async () => {
    const originalContent =
      "[display]\nwindow/size/viewport_width=1920\n\n[autoload]\nUserFoo=\"*res://foo.gd\"\n";
    const proj = await createTempGodotProject({
      "override.cfg": originalContent,
    });
    try {
      await OverrideInjector.prepare(proj.dir);

      const overridePath = path.join(proj.dir, "override.cfg");
      const backupPath = path.join(proj.dir, ".godot", "mcp", "override.cfg.bak");

      expect(fs.existsSync(backupPath)).toBe(true);
      expect(await fsp.readFile(backupPath, "utf8")).toBe(originalContent);

      const injected = await fsp.readFile(overridePath, "utf8");
      expect(injected).toContain(TRANSIENT_MARKER);
      expect(injected).toContain('UserFoo="*res://foo.gd"');
      expect(injected).toContain('_GodotMcpPilot="*res://.godot/mcp/pilot.gd"');
      expect(injected.match(/^\[autoload\]$/gm)).toHaveLength(1);

      await OverrideInjector.restore(proj.dir);
      expect(fs.existsSync(backupPath)).toBe(false);
      expect(await fsp.readFile(overridePath, "utf8")).toBe(originalContent);

      // Idempotent second restore does not alter original file
      await OverrideInjector.restore(proj.dir);
      expect(await fsp.readFile(overridePath, "utf8")).toBe(originalContent);
    } finally {
      await proj.cleanup();
    }
  });

  it("appends [autoload] when existing override.cfg lacks it and restores byte-for-byte", async () => {
    const originalContent = "[display]\nwindow/size/viewport_width=1280";
    const proj = await createTempGodotProject({
      "override.cfg": originalContent,
    });
    try {
      await OverrideInjector.prepare(proj.dir);

      const injected = await fsp.readFile(path.join(proj.dir, "override.cfg"), "utf8");
      expect(injected).toContain("window/size/viewport_width=1280");
      expect(injected).toContain("[autoload]");
      expect(injected).toContain('_GodotMcpPilot="*res://.godot/mcp/pilot.gd"');

      await OverrideInjector.restore(proj.dir);
      expect(await fsp.readFile(path.join(proj.dir, "override.cfg"), "utf8")).toBe(originalContent);
    } finally {
      await proj.cleanup();
    }
  });

  it("recovers stale state from backup or deletes transient override.cfg with no backup", async () => {
    const originalContent = '[display]\nwindow/size/viewport_width=1920\n\n[autoload]\nUserFoo="*res://foo.gd"\n';
    const projWithBackup = await createTempGodotProject({
      "override.cfg": originalContent,
    });
    const projNoBackup = await createTempGodotProject();

    try {
      // Simulate crash after prepare() on project with pre-existing override.cfg
      await OverrideInjector.prepare(projWithBackup.dir);
      await OverrideInjector.recoverStale(projWithBackup.dir);

      expect(fs.existsSync(path.join(projWithBackup.dir, ".godot", "mcp", "override.cfg.bak"))).toBe(false);
      expect(await fsp.readFile(path.join(projWithBackup.dir, "override.cfg"), "utf8")).toBe(originalContent);

      // Simulate crash after prepare() on project with no pre-existing override.cfg
      await OverrideInjector.prepare(projNoBackup.dir);
      await OverrideInjector.recoverStale(projNoBackup.dir);
      expect(fs.existsSync(path.join(projNoBackup.dir, "override.cfg"))).toBe(false);

      // Non-transient user override.cfg without backup is untouched by recoverStale()
      const userCfg = '[display]\nwindow/size/viewport_width=800\n';
      await fsp.writeFile(path.join(projNoBackup.dir, "override.cfg"), userCfg, "utf8");
      await OverrideInjector.recoverStale(projNoBackup.dir);
      expect(await fsp.readFile(path.join(projNoBackup.dir, "override.cfg"), "utf8")).toBe(userCfg);
    } finally {
      await projWithBackup.cleanup();
      await projNoBackup.cleanup();
    }
  });
});
