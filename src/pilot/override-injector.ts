import fs from "node:fs/promises";
import path from "node:path";
import { resolveGdscriptAssetPath } from "../godot/locator.js";

// Godot's ConfigFile/ProjectSettings parser only treats ';' as a comment; '#' aborts override.cfg parsing at line 1.
export const TRANSIENT_MARKER = "; __GODOT_MCP_TRANSIENT__";
const PILOT_AUTOLOAD_ENTRY = '_GodotMcpPilot="*res://.godot/mcp/pilot.gd"';

function getPaths(projectPath: string) {
  const mcpDir = path.join(projectPath, ".godot", "mcp");
  return {
    mcpDir,
    pilotDest: path.join(mcpDir, "pilot.gd"),
    overridePath: path.join(projectPath, "override.cfg"),
    backupPath: path.join(mcpDir, "override.cfg.bak"),
  };
}

function injectAutoload(existing: string): string {
  const lines = existing.split(/\r?\n/);
  const autoloadIdx = lines.findIndex((line) => /^\s*\[autoload\]\s*$/.test(line));

  let body: string;
  if (autoloadIdx !== -1) {
    // Strip any stale _GodotMcpPilot entry inside [autoload] before inserting ours.
    let sectionEnd = lines.length;
    for (let i = autoloadIdx + 1; i < lines.length; i++) {
      if (/^\s*\[[^\]]+\]\s*$/.test(lines[i])) {
        sectionEnd = i;
        break;
      }
    }
    const filteredSection = lines
      .slice(autoloadIdx + 1, sectionEnd)
      .filter((line) => !/^\s*_GodotMcpPilot\s*=/.test(line));
    const mergedLines = [
      ...lines.slice(0, autoloadIdx + 1),
      PILOT_AUTOLOAD_ENTRY,
      ...filteredSection,
      ...lines.slice(sectionEnd),
    ];
    body = mergedLines.join("\n");
  } else {
    const suffix = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
    body = `${existing}${suffix}\n[autoload]\n${PILOT_AUTOLOAD_ENTRY}\n`;
  }

  return body.includes(TRANSIENT_MARKER) ? body : `${TRANSIENT_MARKER}\n${body}`;
}

export class OverrideInjector {
  static async recoverStale(projectPath: string): Promise<void> {
    const { overridePath, backupPath } = getPaths(projectPath);

    try {
      await fs.rename(backupPath, overridePath);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    try {
      const content = await fs.readFile(overridePath, "utf8");
      if (content.includes(TRANSIENT_MARKER) || content.includes("# __GODOT_MCP_TRANSIENT__")) {
        await fs.rm(overridePath, { force: true });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  static async prepare(projectPath: string): Promise<void> {
    await OverrideInjector.recoverStale(projectPath);
    const { mcpDir, pilotDest, overridePath, backupPath } = getPaths(projectPath);

    await fs.mkdir(mcpDir, { recursive: true });
    await fs.copyFile(resolveGdscriptAssetPath("pilot.gd"), pilotDest);

    let existingBytes: Buffer | null = null;
    try {
      existingBytes = await fs.readFile(overridePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    if (existingBytes !== null) {
      await fs.writeFile(backupPath, existingBytes);
      await fs.writeFile(overridePath, injectAutoload(existingBytes.toString("utf8")), "utf8");
    } else {
      await fs.writeFile(
        overridePath,
        `${TRANSIENT_MARKER}\n[autoload]\n${PILOT_AUTOLOAD_ENTRY}\n`,
        "utf8",
      );
    }
  }

  static async restore(projectPath: string): Promise<void> {
    await OverrideInjector.recoverStale(projectPath);
  }
}
