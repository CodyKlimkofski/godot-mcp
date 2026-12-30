import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { GodotBinaryInfo, GodotVersion } from "../types.js";

const execFileAsync = promisify(execFile);
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export function parseGodotVersion(raw: string): GodotVersion {
  const trimmed = raw.trim();
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?(?:\.([A-Za-z0-9_-]+))?/.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid Godot version string (Godot 4.x required): "${raw}"`);
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] !== undefined ? Number(match[3]) : 0;
  const status = match[4] ?? "unknown";

  if (major < 4) {
    throw new Error(`Godot 4.0+ is required, found Godot ${major}.${minor}.${patch} ("${trimmed}")`);
  }

  return {
    major,
    minor,
    patch,
    status,
    raw: trimmed,
    supportsLogger: major > 4 || (major === 4 && minor >= 5),
  };
}

function getGodotConfigDir(env: NodeJS.ProcessEnv): string {
  const homeDir = env.HOME || os.homedir();
  if (process.platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Godot");
  }
  if (process.platform === "win32") {
    const appData = env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "Godot");
  }
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
  return path.join(xdgConfig, "godot");
}

async function isDirWritable(dir: string): Promise<boolean> {
  try {
    await fs.mkdir(dir, { recursive: true });
    // Probe with an actual file write because fs.access(W_OK) can miss sandbox restrictions.
    const probe = path.join(dir, `.godot-mcp-probe-${process.pid}-${Math.random().toString(36).slice(2)}`);
    await fs.writeFile(probe, "");
    await fs.unlink(probe);
    return true;
  } catch {
    return false;
  }
}

export async function buildGodotEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<{ env: NodeJS.ProcessEnv; tempHome?: string }> {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const configDir = getGodotConfigDir(env);

  if (await isDirWritable(configDir)) {
    return { env };
  }

  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "godot-mcp-home-"));
  const xdgConfigHome = path.join(tempHome, ".config");
  const xdgDataHome = path.join(tempHome, ".local", "share");
  const xdgCacheHome = path.join(tempHome, ".cache");

  await Promise.all([
    fs.mkdir(path.join(xdgConfigHome, "godot"), { recursive: true }),
    fs.mkdir(path.join(xdgDataHome, "godot"), { recursive: true }),
    fs.mkdir(path.join(xdgCacheHome, "godot"), { recursive: true }),
    process.platform === "darwin"
      ? fs.mkdir(path.join(tempHome, "Library", "Application Support", "Godot"), { recursive: true })
      : Promise.resolve(),
  ]);

  env.HOME = tempHome;
  env.XDG_CONFIG_HOME = xdgConfigHome;
  env.XDG_DATA_HOME = xdgDataHome;
  env.XDG_CACHE_HOME = xdgCacheHome;
  if (process.platform === "win32") {
    env.APPDATA = path.join(tempHome, "AppData", "Roaming");
    env.LOCALAPPDATA = path.join(tempHome, "AppData", "Local");
  }

  return { env, tempHome };
}

export function findXvfbRun(env: NodeJS.ProcessEnv = process.env): string | null {
  const pathVal = env.PATH ?? "";
  for (const rawDir of pathVal.split(path.delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const candidate = path.join(dir, "xvfb-run");
    try {
      fsSync.accessSync(candidate, fsSync.constants.X_OK);
      const st = fsSync.statSync(candidate);
      if (st.isFile()) return candidate;
    } catch {
      // keep searching PATH
    }
  }
  return null;
}

export interface GameLaunchCommand {
  command: string;
  args: string[];
  displayMode: "native" | "xvfb" | "headless";
  detached: boolean;
}

export function resolveGameLaunchCommand(
  godotPath: string,
  godotArgs: string[],
  opts: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    headless?: boolean;
    resolution?: { width: number; height: number };
    xvfbPath?: string | null;
  } = {},
): GameLaunchCommand {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;

  if (opts.headless) {
    const hasHeadless = godotArgs.includes("--headless");
    const args = godotArgs.filter((a) => a !== "--windowed");
    if (!hasHeadless) args.unshift("--headless");
    return { command: godotPath, args, displayMode: "headless", detached: false };
  }

  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    const xvfb = opts.xvfbPath !== undefined ? opts.xvfbPath : findXvfbRun(env);
    if (!xvfb) {
      throw new Error(
        "No DISPLAY or WAYLAND_DISPLAY found on Linux and xvfb-run is not installed. Install xvfb (e.g. `apt-get install xvfb`), set DISPLAY, or pass headless: true (with capture: \"none\").",
      );
    }
    const w = Math.max(1280, opts.resolution?.width ?? 1280);
    const h = Math.max(720, opts.resolution?.height ?? 720);
    return {
      command: xvfb,
      args: ["-a", "-s", `-screen 0 ${w}x${h}x24`, godotPath, ...godotArgs],
      displayMode: "xvfb",
      detached: true,
    };
  }

  return { command: godotPath, args: godotArgs, displayMode: "native", detached: false };
}

export function resolveGdscriptAssetPath(filename: string): string {
  const candidates = [
    path.resolve(MODULE_DIR, "gdscript", filename),
    path.resolve(MODULE_DIR, "../gdscript", filename),
    path.resolve(MODULE_DIR, "../../src/gdscript", filename),
  ];
  return candidates.find((candidate) => fsSync.existsSync(candidate)) ?? candidates[1];
}

async function resolveFromPath(binName: string): Promise<string[]> {
  const cmd = process.platform === "win32" ? "where" : "which";
  try {
    const { stdout } = await execFileAsync(cmd, [binName], { timeout: 3000 });
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function collectMacAppBinaries(appsDir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(appsDir);
    return entries
      .filter((entry) => /^Godot.*\.app$/i.test(entry))
      .sort()
      .map((entry) => path.join(appsDir, entry, "Contents", "MacOS", "Godot"));
  } catch {
    return [];
  }
}

async function probeGodotBinary(binaryPath: string): Promise<GodotBinaryInfo> {
  const { stdout } = await execFileAsync(binaryPath, ["--version"], { timeout: 5000 });
  const versionLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .pop();
  if (!versionLine) {
    throw new Error(`"${binaryPath} --version" produced empty output`);
  }
  return {
    path: binaryPath,
    version: parseGodotVersion(versionLine),
  };
}

export async function locateGodot(explicitPath?: string): Promise<GodotBinaryInfo> {
  if (explicitPath) {
    return probeGodotBinary(explicitPath);
  }

  const candidates: string[] = [];
  if (process.env.GODOT_PATH) {
    candidates.push(process.env.GODOT_PATH);
  }

  const [fromWhichGodot, fromWhichGodot4] = await Promise.all([
    resolveFromPath("godot"),
    resolveFromPath("godot4"),
  ]);
  candidates.push(...fromWhichGodot, ...fromWhichGodot4);

  if (process.platform === "darwin") {
    candidates.push(
      "/opt/homebrew/bin/godot",
      "/usr/local/bin/godot",
      ...(await collectMacAppBinaries("/Applications")),
      ...(await collectMacAppBinaries(path.join(os.homedir(), "Applications"))),
    );
  } else if (process.platform === "linux") {
    candidates.push(
      "/usr/bin/godot",
      "/usr/bin/godot4",
      "/usr/local/bin/godot",
      "/usr/local/bin/godot4",
      "/snap/bin/godot4",
    );
  } else if (process.platform === "win32") {
    candidates.push(
      "C:\\Program Files\\Godot\\Godot.exe",
      path.join(os.homedir(), "scoop", "apps", "godot", "current", "godot.exe"),
    );
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, "Programs", "Godot", "Godot.exe"));
    }
  }

  const seen = new Set<string>();
  const errors: string[] = [];
  for (const rawCandidate of candidates) {
    let candidate = rawCandidate;
    if (process.platform === "win32" && /_console\.exe$/i.test(candidate)) {
      // Prefer the direct Godot binary over the console wrapper so spawn() tracks the real PID.
      const direct = candidate.replace(/_console\.exe$/i, ".exe");
      if (fsSync.existsSync(direct)) {
        candidate = direct;
      }
    }
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (!fsSync.existsSync(candidate)) continue;
    try {
      return await probeGodotBinary(candidate);
    } catch (err) {
      errors.push(`${candidate}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const details = errors.length ? `\nProbed failures:\n- ${errors.join("\n- ")}` : "";
  throw new Error(
    `Could not locate a Godot 4.0+ binary. Set GODOT_PATH or pass --godot-path.${details}`,
  );
}
