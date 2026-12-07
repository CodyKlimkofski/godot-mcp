import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DiagnosticItem, GodotBinaryInfo, ScenePatchOp } from "../types.js";
import { resolveGdscriptAssetPath } from "../godot/locator.js";
import { resolveProjectPath } from "../godot/project.js";
import { runGodotHeadless } from "../godot/runner.js";

export interface SceneInspectNode {
  name: string;
  type: string;
  path: string;
  script?: string;
  groups: string[];
  properties: Record<string, unknown>;
  sceneFilePath?: string;
  children: SceneInspectNode[];
}

export interface SceneInspectConnection {
  from: string;
  signal: string;
  to: string;
  method: string;
  flags: number;
}

export interface SceneExtResource {
  path: string;
  uid?: string;
  type?: string;
}

export interface SceneInspectResult {
  scenePath: string;
  root: SceneInspectNode;
  connections: SceneInspectConnection[];
  extResources: SceneExtResource[];
}

export type InputEventSpec =
  | {
      type: "key";
      keycode: string;
      physical?: boolean;
      shift?: boolean;
      ctrl?: boolean;
      alt?: boolean;
      meta?: boolean;
    }
  | {
      type: "mouse_button";
      button?: "left" | "right" | "middle" | "wheel_up" | "wheel_down" | "xbutton1" | "xbutton2" | number;
      doubleClick?: boolean;
      shift?: boolean;
      ctrl?: boolean;
      alt?: boolean;
      meta?: boolean;
    };

export type InputActionPatchValue =
  | InputEventSpec[]
  | { deadzone?: number; events: InputEventSpec[] }
  | null;

export interface ProjectSettingsPatch {
  set?: Record<string, unknown>;
  autoloads?: Record<string, string | { path: string; singleton?: boolean } | null>;
  inputActions?: Record<string, InputActionPatchValue>;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

function escapesRoot(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

async function resolveProjectResourcePath(
  resolvedProjectDir: string,
  inputPath: string,
  label = "path",
): Promise<string> {
  if (!inputPath || !inputPath.trim() || inputPath.includes("\0")) {
    throw new Error(`${label} must be a non-empty path inside the project`);
  }

  const trimmed = inputPath.trim();
  const slashNormalized = trimmed.replace(/\\/g, "/");
  let absTarget: string;

  if (slashNormalized.startsWith("res://")) {
    const rel = slashNormalized.slice("res://".length).replace(/^\/+/, "");
    if (!rel || rel.split("/").includes("..")) {
      throw new Error(`${label} escapes project root: ${inputPath}`);
    }
    absTarget = path.resolve(resolvedProjectDir, rel);
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(slashNormalized)) {
    throw new Error(`${label} must use res:// or a path inside the project: ${inputPath}`);
  } else if (path.isAbsolute(trimmed)) {
    absTarget = path.resolve(trimmed);
  } else {
    absTarget = path.resolve(resolvedProjectDir, slashNormalized);
  }

  const relFromRoot = path.relative(resolvedProjectDir, absTarget);
  if (!relFromRoot || relFromRoot === "." || escapesRoot(relFromRoot)) {
    throw new Error(`${label} resolves outside project directory: ${inputPath}`);
  }

  // Resolve symlinks via deepest existing ancestor so new files cannot escape via a symlinked parent dir.
  let probe = absTarget;
  while (!(await pathExists(probe))) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const [realRoot, realAncestor] = await Promise.all([
    fs.realpath(resolvedProjectDir),
    fs.realpath(probe),
  ]);
  const realRel = path.relative(realRoot, realAncestor);
  if (escapesRoot(realRel)) {
    throw new Error(`${label} resolves outside project directory: ${inputPath}`);
  }

  return `res://${relFromRoot.split(path.sep).join("/")}`;
}

async function runSceneOps<T extends { ok: boolean; error?: string }>(
  godot: GodotBinaryInfo,
  projectPath: string,
  request: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<{ result: T | null; run: Awaited<ReturnType<typeof runGodotHeadless>> }> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "godot-mcp-scene-"));
  const reqFile = path.join(tmpDir, "req.json");
  const resFile = path.join(tmpDir, "res.json");
  try {
    await fs.writeFile(reqFile, JSON.stringify(request), "utf8");
    const run = await runGodotHeadless({
      godot,
      projectPath,
      args: ["-s", resolveGdscriptAssetPath("scene_ops.gd")],
      env: {
        GODOT_MCP_REQ_FILE: reqFile,
        GODOT_MCP_RES_FILE: resFile,
      },
      timeoutMs,
    });

    let result: T | null = null;
    try {
      const raw = await fs.readFile(resFile, "utf8");
      result = JSON.parse(raw) as T;
    } catch {
      result = null;
    }
    return { result, run };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function collectDiagnostics(
  run: Awaited<ReturnType<typeof runGodotHeadless>>,
  fallbackError?: string,
  timeoutLabel = "Godot operation timed out",
): DiagnosticItem[] {
  const diagnostics = [...run.diagnostics];
  if (!diagnostics.some((d) => d.severity === "error") && (run.timedOut || run.exitCode !== 0 || fallbackError)) {
    diagnostics.push({
      kind: "error",
      severity: "error",
      source: "stderr",
      errorType: "error",
      message: run.timedOut
        ? timeoutLabel
        : (fallbackError ?? `Godot exited with code ${run.exitCode}`),
    });
  }
  return diagnostics;
}

export async function inspectScene(
  godot: GodotBinaryInfo,
  projectPath: string,
  scenePath: string,
  maxDepth?: number,
): Promise<SceneInspectResult> {
  const resolvedProject = await resolveProjectPath(projectPath);
  const resScenePath = await resolveProjectResourcePath(resolvedProject, scenePath, "scenePath");

  const { result, run } = await runSceneOps<SceneInspectResult & { ok: boolean; error?: string }>(
    godot,
    resolvedProject,
    {
      op: "inspect_scene",
      scenePath: resScenePath,
      ...(maxDepth !== undefined ? { maxDepth } : {}),
    },
  );

  if (run.timedOut || run.exitCode !== 0 || !result?.ok) {
    const diagnostics = collectDiagnostics(run, result?.error, "Scene inspect timed out");
    const msg = result?.error ?? diagnostics.find((d) => d.severity === "error")?.message ?? "Failed to inspect scene";
    throw new Error(msg);
  }

  return {
    scenePath: result.scenePath,
    root: result.root,
    connections: result.connections ?? [],
    extResources: result.extResources ?? [],
  };
}

export async function patchScene(
  godot: GodotBinaryInfo,
  projectPath: string,
  scenePath: string,
  ops: ScenePatchOp[],
): Promise<{ ok: boolean; scenePath: string; appliedOps: number; diagnostics: DiagnosticItem[] }> {
  const resolvedProject = await resolveProjectPath(projectPath);
  const resScenePath = await resolveProjectResourcePath(resolvedProject, scenePath, "scenePath");

  const normalizedOps: ScenePatchOp[] = [];
  for (const op of ops) {
    if ("scriptPath" in op && typeof op.scriptPath === "string" && op.scriptPath.length > 0) {
      normalizedOps.push({
        ...op,
        scriptPath: await resolveProjectResourcePath(resolvedProject, op.scriptPath, "scriptPath"),
      });
    } else if (op.op === "instance_scene") {
      normalizedOps.push({
        ...op,
        scenePath: await resolveProjectResourcePath(resolvedProject, op.scenePath, "scenePath"),
      });
    } else {
      normalizedOps.push(op);
    }
  }

  const { result, run } = await runSceneOps<{
    ok: boolean;
    scenePath?: string;
    appliedOps?: number;
    error?: string;
  }>(godot, resolvedProject, {
    op: "patch_scene",
    scenePath: resScenePath,
    ops: normalizedOps,
  });

  const failed = run.timedOut || run.exitCode !== 0 || !result?.ok;
  const diagnostics = collectDiagnostics(run, failed ? result?.error : undefined, "Scene patch timed out");
  const ok = !failed && !diagnostics.some((d) => d.severity === "error");

  return {
    ok,
    scenePath: result?.scenePath ?? resScenePath,
    appliedOps: ok ? (result?.appliedOps ?? ops.length) : 0,
    diagnostics,
  };
}

export async function patchProjectSettings(
  godot: GodotBinaryInfo,
  projectPath: string,
  patch: ProjectSettingsPatch,
): Promise<{ ok: boolean; changedKeys: string[] }> {
  const resolvedProject = await resolveProjectPath(projectPath);

  if (
    !Object.keys(patch.set ?? {}).length &&
    !Object.keys(patch.autoloads ?? {}).length &&
    !Object.keys(patch.inputActions ?? {}).length
  ) {
    return { ok: true, changedKeys: [] };
  }

  let normalizedAutoloads: ProjectSettingsPatch["autoloads"] | undefined;
  if (patch.autoloads) {
    normalizedAutoloads = {};
    for (const [name, entry] of Object.entries(patch.autoloads)) {
      if (entry === null) {
        normalizedAutoloads[name] = null;
      } else if (typeof entry === "string") {
        const stripped = entry.startsWith("*") ? entry.slice(1) : entry;
        const norm = await resolveProjectResourcePath(resolvedProject, stripped, `autoloads.${name}`);
        normalizedAutoloads[name] = norm;
      } else {
        const stripped = entry.path.startsWith("*") ? entry.path.slice(1) : entry.path;
        const norm = await resolveProjectResourcePath(resolvedProject, stripped, `autoloads.${name}`);
        normalizedAutoloads[name] = { path: norm, singleton: entry.singleton };
      }
    }
  }

  const { result, run } = await runSceneOps<{
    ok: boolean;
    changedKeys?: string[];
    error?: string;
  }>(godot, resolvedProject, {
    op: "patch_project_settings",
    ...(patch.set ? { set: patch.set } : {}),
    ...(normalizedAutoloads ? { autoloads: normalizedAutoloads } : {}),
    ...(patch.inputActions ? { inputActions: patch.inputActions } : {}),
  });

  if (run.timedOut || run.exitCode !== 0 || !result?.ok) {
    const diagnostics = collectDiagnostics(run, result?.error, "Project settings patch timed out");
    const msg =
      result?.error ??
      diagnostics.find((d) => d.severity === "error")?.message ??
      "Failed to patch project settings";
    throw new Error(msg);
  }

  return {
    ok: true,
    changedKeys: result.changedKeys ?? [],
  };
}

export async function runHeadlessScript(
  godot: GodotBinaryInfo,
  projectPath: string,
  code: string,
  timeoutMs = 30_000,
): Promise<{ ok: boolean; result: unknown; stdout: string; diagnostics: DiagnosticItem[] }> {
  const resolvedProject = await resolveProjectPath(projectPath);

  const { result, run } = await runSceneOps<{
    ok: boolean;
    result?: unknown;
    error?: string;
  }>(
    godot,
    resolvedProject,
    {
      op: "run_headless_script",
      code,
    },
    timeoutMs,
  );

  const failed = run.timedOut || run.exitCode !== 0 || !result?.ok;
  const diagnostics = collectDiagnostics(
    run,
    failed ? result?.error : undefined,
    `Headless script timed out after ${timeoutMs}ms`,
  );
  const ok = !failed && !diagnostics.some((d) => d.severity === "error");

  return {
    ok,
    result: ok ? (result?.result ?? null) : null,
    stdout: run.stdout,
    diagnostics,
  };
}
