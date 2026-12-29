import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DiagnosticItem, GodotBinaryInfo } from "../types.js";
import { resolveGdscriptAssetPath } from "./locator.js";
import { runGodotHeadless } from "./runner.js";

export interface ProjectAutoload {
  path: string;
  singleton: boolean;
}

export interface ProjectInputAction {
  name: string;
  deadzone?: number;
  events: string[];
}

export interface ProjectInfoResult {
  projectPath: string;
  godotVersion: string;
  name: string;
  mainScene: string | null;
  viewport: { width: number; height: number };
  renderer: string;
  autoloads: Record<string, ProjectAutoload>;
  inputActions: ProjectInputAction[];
  scenes: string[];
  scripts: string[];
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export async function resolveProjectPath(
  explicitPath?: string,
  cwd: string = process.cwd(),
): Promise<string> {
  if (explicitPath) {
    const target = path.resolve(cwd, explicitPath);
    if (path.basename(target) === "project.godot" && (await fileExists(target))) {
      return path.dirname(target);
    }
    if (await fileExists(path.join(target, "project.godot"))) {
      return target;
    }
    throw new Error(`No project.godot found at ${target}`);
  }

  let dir = path.resolve(cwd);
  while (true) {
    if (await fileExists(path.join(dir, "project.godot"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  throw new Error(`No project.godot found in ${cwd} or any parent directory`);
}

function unquote(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function delimiterBalance(text: string): { depth: number; inString: boolean } {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth = Math.max(0, depth - 1);
  }
  return { depth, inString };
}

function parseProjectGodot(content: string): Record<string, Record<string, string>> {
  const sections: Record<string, Record<string, string>> = {};
  let currentSection = "";
  let pendingKey: string | null = null;
  let pendingVal = "";

  const flushPending = () => {
    if (pendingKey === null) return;
    if (!sections[currentSection]) sections[currentSection] = {};
    sections[currentSection][pendingKey] = pendingVal.trim();
    pendingKey = null;
    pendingVal = "";
  };

  for (const rawLine of content.split(/\r?\n/)) {
    if (pendingKey !== null) {
      pendingVal += "\n" + rawLine;
      const state = delimiterBalance(pendingVal);
      if (state.depth === 0 && !state.inString) {
        flushPending();
      }
      continue;
    }

    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith(";") || trimmed.startsWith("#")) {
      continue;
    }

    const sectionMatch = /^\[([^\]]+)\]$/.exec(trimmed);
    if (sectionMatch) {
      currentSection = sectionMatch[1];
      continue;
    }

    const eqIdx = rawLine.indexOf("=");
    if (eqIdx > 0) {
      const key = rawLine.slice(0, eqIdx).trim();
      const val = rawLine.slice(eqIdx + 1).trim();
      const state = delimiterBalance(val);
      if (state.depth > 0 || state.inString) {
        pendingKey = key;
        pendingVal = val;
      } else {
        if (!sections[currentSection]) sections[currentSection] = {};
        sections[currentSection][key] = val;
      }
    }
  }

  flushPending();
  return sections;
}

function splitTopLevelItems(inner: string): string[] {
  const items: string[] = [];
  let start = 0;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      const piece = inner.slice(start, i).trim();
      if (piece) items.push(piece);
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function parseInputAction(name: string, rawVal: string): ProjectInputAction {
  const dzMatch = /"deadzone"\s*:\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/.exec(rawVal);
  const deadzone = dzMatch ? Number(dzMatch[1]) : undefined;
  const eventsMatch = /"events"\s*:\s*\[([\s\S]*)\]/.exec(rawVal);
  const events = eventsMatch ? splitTopLevelItems(eventsMatch[1]) : [];
  return {
    name,
    ...(deadzone !== undefined && Number.isFinite(deadzone) ? { deadzone } : {}),
    events,
  };
}

interface ProjectAssets {
  scenes: string[];
  scripts: string[];
  resources: string[];
  uidSidecars: string[];
}

async function collectProjectAssets(
  rootDir: string,
  relDir = "",
  out: ProjectAssets = { scenes: [], scripts: [], resources: [], uidSidecars: [] },
): Promise<ProjectAssets> {
  const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
  const entries = await fs.readdir(absDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const relPosix = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await collectProjectAssets(rootDir, relPosix, out);
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".tscn") || entry.name.endsWith(".scn")) {
        out.scenes.push(`res://${relPosix}`);
      } else if (entry.name.endsWith(".gd") || entry.name.endsWith(".cs")) {
        out.scripts.push(`res://${relPosix}`);
      } else if (entry.name.endsWith(".tres") || entry.name.endsWith(".res")) {
        out.resources.push(`res://${relPosix}`);
      } else if (entry.name.endsWith(".uid")) {
        out.uidSidecars.push(`res://${relPosix}`);
      }
    }
  }
  out.scenes.sort();
  out.scripts.sort();
  out.resources.sort();
  out.uidSidecars.sort();
  return out;
}

async function runSceneOps<T>(
  godot: GodotBinaryInfo,
  projectPath: string,
  request: Record<string, unknown>,
  timeoutMs = 30_000,
  extraArgs: string[] = [],
): Promise<{ result: T | null; run: Awaited<ReturnType<typeof runGodotHeadless>> }> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "godot-mcp-ops-"));
  const reqFile = path.join(tmpDir, "req.json");
  const resFile = path.join(tmpDir, "res.json");
  try {
    await fs.writeFile(reqFile, JSON.stringify(request), "utf8");
    const run = await runGodotHeadless({
      godot,
      projectPath,
      args: [...extraArgs, "-s", resolveGdscriptAssetPath("scene_ops.gd")],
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

export async function getProjectInfo(
  godot: GodotBinaryInfo,
  projectPath: string,
): Promise<ProjectInfoResult> {
  const resolvedPath = await resolveProjectPath(projectPath);
  const projectGodotRaw = await fs.readFile(path.join(resolvedPath, "project.godot"), "utf8");
  const sections = parseProjectGodot(projectGodotRaw);
  const assets = await collectProjectAssets(resolvedPath);

  const name = unquote(sections.application?.["config/name"]) ?? path.basename(resolvedPath);
  let mainScene = unquote(sections.application?.["run/main_scene"]) ?? null;
  if (mainScene && mainScene.startsWith("uid://")) {
    const { result } = await runSceneOps<{ ok: boolean; resolved?: Record<string, string> }>(
      godot,
      resolvedPath,
      { op: "resolve_uids", uids: [mainScene] },
    );
    mainScene = result?.resolved?.[mainScene] ?? mainScene;
  }

  const widthRaw = Number(sections.display?.["window/size/viewport_width"]);
  const heightRaw = Number(sections.display?.["window/size/viewport_height"]);
  const viewport = {
    width: Number.isFinite(widthRaw) && widthRaw > 0 ? widthRaw : 1152,
    height: Number.isFinite(heightRaw) && heightRaw > 0 ? heightRaw : 648,
  };

  const renderer = unquote(sections.rendering?.["renderer/rendering_method"]) ?? "forward_plus";

  const autoloads: Record<string, ProjectAutoload> = {};
  for (const [key, rawVal] of Object.entries(sections.autoload ?? {})) {
    const val = unquote(rawVal) ?? rawVal;
    const singleton = val.startsWith("*");
    autoloads[key] = {
      path: singleton ? val.slice(1) : val,
      singleton,
    };
  }

  const inputActions: ProjectInputAction[] = Object.entries(sections.input ?? {}).map(
    ([actionName, rawVal]) => parseInputAction(actionName, rawVal),
  );

  return {
    projectPath: resolvedPath,
    godotVersion: godot.version.raw,
    name,
    mainScene,
    viewport,
    renderer,
    autoloads,
    inputActions,
    scenes: assets.scenes,
    scripts: assets.scripts,
  };
}

function dedupeDiagnostics(items: DiagnosticItem[]): DiagnosticItem[] {
  const seen = new Set<string>();
  const out: DiagnosticItem[] = [];
  for (const item of items) {
    const key = `${item.severity}|${item.errorType ?? ""}|${item.file ?? ""}|${item.line ?? ""}|${item.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

interface UidReference {
  uid: string;
  file: string;
  line: number;
}

interface UidScanResult {
  references: UidReference[];
  mismatches: DiagnosticItem[];
}

const HEADER_UID_REGEX = /^\[gd_(?:scene|resource)[^\]]*\buid="(uid:\/\/[^"]+)"/;
const EXT_RESOURCE_UID_PATH_REGEX =
  /^\[ext_resource\b(?=[^\]]*\buid="(uid:\/\/[^"]+)")(?=[^\]]*\bpath="(res:\/\/[^"]+)")/;
const UID_TOKEN_REGEX = /uid:\/\/[a-z0-9]+/g;

function resToAbs(resolvedRoot: string, resPath: string): string {
  return path.join(resolvedRoot, ...resPath.slice("res://".length).split("/"));
}

async function scanProjectUidReferences(
  resolvedPath: string,
  assets: ProjectAssets,
  scriptsOnly: boolean,
): Promise<UidScanResult> {
  const fileToUid = new Map<string, string>();
  const uidToFile = new Map<string, string>();

  // 1. Read declared UIDs from .uid sidecars.
  for (const sidecarRes of assets.uidSidecars) {
    try {
      const uid = (await fs.readFile(resToAbs(resolvedPath, sidecarRes), "utf8")).trim();
      if (uid.startsWith("uid://")) {
        const targetRes = sidecarRes.slice(0, -4);
        fileToUid.set(targetRes, uid);
        uidToFile.set(uid, targetRes);
      }
    } catch {
      // ignore unreadable sidecar
    }
  }

  // 2. Read header UIDs from .tscn / .tres files.
  const textResourceFiles = [...assets.scenes, ...assets.resources].filter(
    (p) => p.endsWith(".tscn") || p.endsWith(".tres"),
  );
  const fileContents = new Map<string, string>();
  for (const resPath of textResourceFiles) {
    try {
      const text = await fs.readFile(resToAbs(resolvedPath, resPath), "utf8");
      fileContents.set(resPath, text);
      const firstLines = text.split(/\r?\n/, 8);
      for (const line of firstLines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const m = HEADER_UID_REGEX.exec(trimmed);
        if (m) {
          fileToUid.set(resPath, m[1]);
          uidToFile.set(m[1], resPath);
        }
        break;
      }
    } catch {
      // ignore unreadable resource
    }
  }

  const references: UidReference[] = [];
  const mismatches: DiagnosticItem[] = [];

  const scanFile = (resPath: string, text: string, isTextResource: boolean) => {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) continue;
      // Skip the file's own declaration header UID line.
      if (isTextResource && i < 8 && (trimmed.startsWith("[gd_scene") || trimmed.startsWith("[gd_resource"))) {
        continue;
      }
      if (isTextResource && trimmed.startsWith("[ext_resource")) {
        const extMatch = EXT_RESOURCE_UID_PATH_REGEX.exec(trimmed);
        if (extMatch) {
          const [, refUid, refPath] = extMatch;
          const declaredUid = fileToUid.get(refPath);
          if (declaredUid && declaredUid !== refUid) {
            mismatches.push({
              kind: "error",
              severity: "warning",
              source: "stderr",
              errorType: "warning",
              code: "broken_uid",
              file: resPath,
              line: i + 1,
              message: `Mismatched UID '${refUid}' for '${refPath}' (expected '${declaredUid}')`,
            });
            continue;
          }
          if (!declaredUid && fileContents.has(refPath)) {
            mismatches.push({
              kind: "error",
              severity: "warning",
              source: "stderr",
              errorType: "warning",
              code: "broken_uid",
              file: resPath,
              line: i + 1,
              message: `Stale or invalid UID '${refUid}' for '${refPath}' (target declares no UID)`,
            });
            continue;
          }
        }
      }
      UID_TOKEN_REGEX.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = UID_TOKEN_REGEX.exec(line)) !== null) {
        references.push({ uid: match[0], file: resPath, line: i + 1 });
      }
    }
  };

  for (const gdPath of assets.scripts.filter((s) => s.endsWith(".gd"))) {
    try {
      const text = await fs.readFile(resToAbs(resolvedPath, gdPath), "utf8");
      scanFile(gdPath, text, false);
    } catch {
      // ignore
    }
  }

  if (!scriptsOnly) {
    for (const [resPath, text] of fileContents.entries()) {
      scanFile(resPath, text, true);
    }
    try {
      const projectGodot = await fs.readFile(path.join(resolvedPath, "project.godot"), "utf8");
      scanFile("res://project.godot", projectGodot, false);
    } catch {
      // ignore
    }
  }

  return { references, mismatches };
}

function isInternalSceneOpsPath(file: string | undefined, sceneOpsPath: string): boolean {
  if (!file) return false;
  const normFile = file.replace(/\\/g, "/");
  const normOps = sceneOpsPath.replace(/\\/g, "/");
  return normFile === normOps || normFile.endsWith("/scene_ops.gd");
}

export async function runProjectDiagnostics(
  godot: GodotBinaryInfo,
  projectPath: string,
  opts?: { runImport?: boolean; scriptsOnly?: boolean; includeWarnings?: boolean },
): Promise<{
  ok: boolean;
  diagnostics: DiagnosticItem[];
  checkedFiles: number;
  errorCount: number;
  warningCount: number;
}> {
  const resolvedPath = await resolveProjectPath(projectPath);
  const includeWarnings = opts?.includeWarnings ?? true;
  const diagnostics: DiagnosticItem[] = [];
  const sceneOpsPath = resolveGdscriptAssetPath("scene_ops.gd");

  let importFailed = false;
  if (opts?.runImport) {
    const importRun = await runGodotHeadless({
      godot,
      projectPath: resolvedPath,
      args: ["--import", "--quit"],
      timeoutMs: 60_000,
    });
    diagnostics.push(...importRun.diagnostics);
    if (importRun.timedOut || importRun.exitCode !== 0) {
      importFailed = true;
      if (!importRun.diagnostics.some((d) => d.severity === "error")) {
        diagnostics.push({
          kind: "error",
          severity: "error",
          source: "stderr",
          errorType: "error",
          message: importRun.timedOut
            ? "Godot --import timed out"
            : `Godot --import exited with code ${importRun.exitCode}`,
        });
      }
    }
  }

  const assets = await collectProjectAssets(resolvedPath);
  const gdScripts = assets.scripts.filter((s) => s.endsWith(".gd"));
  const pathsToCheck = opts?.scriptsOnly ? gdScripts : [...gdScripts, ...assets.scenes, ...assets.resources];

  const uidScan = includeWarnings
    ? await scanProjectUidReferences(resolvedPath, assets, Boolean(opts?.scriptsOnly))
    : { references: [], mismatches: [] };
  const uniqueReferencedUids = [...new Set(uidScan.references.map((r) => r.uid))];

  if (pathsToCheck.length === 0 && uniqueReferencedUids.length === 0) {
    const filtered = includeWarnings ? diagnostics : diagnostics.filter((d) => d.severity !== "warning");
    const deduped = dedupeDiagnostics(filtered);
    const errorCount = deduped.filter((d) => d.severity === "error").length;
    const warningCount = deduped.filter((d) => d.severity === "warning").length;
    return {
      ok: !importFailed && errorCount === 0,
      diagnostics: deduped,
      checkedFiles: 0,
      errorCount,
      warningCount,
    };
  }

  let { result, run } = await runSceneOps<{
    ok: boolean;
    checkedFiles?: number;
    failedPaths?: string[];
    brokenUids?: string[];
    error?: string;
  }>(
    godot,
    resolvedPath,
    {
      op: "diagnostics",
      paths: pathsToCheck,
      ...(includeWarnings && uniqueReferencedUids.length > 0 ? { uids: uniqueReferencedUids } : {}),
    },
    60_000,
    includeWarnings ? ["--debug"] : [],
  );

  // Godot 4.7.x can SIGSEGV when --debug encounters a GDScript parse error during ResourceLoader.load().
  // Retry once without --debug so hard parse errors are reported cleanly with exact file/line.
  if (includeWarnings && (run.stderr.includes("handle_crash:") || (!result && run.exitCode !== 0 && !run.timedOut))) {
    const fallback = await runSceneOps<{
      ok: boolean;
      checkedFiles?: number;
      failedPaths?: string[];
      brokenUids?: string[];
      error?: string;
    }>(
      godot,
      resolvedPath,
      {
        op: "diagnostics",
        paths: pathsToCheck,
        ...(uniqueReferencedUids.length > 0 ? { uids: uniqueReferencedUids } : {}),
      },
      60_000,
      [],
    );
    result = fallback.result;
    run = fallback.run;
  }

  for (const item of run.diagnostics) {
    if (isInternalSceneOpsPath(item.file, sceneOpsPath)) continue;
    diagnostics.push(item);
  }

  for (const failedPath of result?.failedPaths ?? []) {
    if (!diagnostics.some((d) => d.severity === "error" && d.file === failedPath)) {
      diagnostics.push({
        kind: "error",
        severity: "error",
        source: "stderr",
        errorType: failedPath.endsWith(".gd") ? "script" : "error",
        message: `Failed to load resource ${failedPath}`,
        file: failedPath,
      });
    }
  }

  if (includeWarnings) {
    const hasWarningAt = (file: string, line: number) =>
      diagnostics.some((d) => d.severity === "warning" && d.file === file && d.line === line);

    for (const mismatch of uidScan.mismatches) {
      if (mismatch.file && mismatch.line !== undefined && hasWarningAt(mismatch.file, mismatch.line)) {
        continue;
      }
      diagnostics.push(mismatch);
    }

    const brokenUidSet = new Set(result?.brokenUids ?? []);
    for (const ref of uidScan.references) {
      if (!brokenUidSet.has(ref.uid)) continue;
      if (hasWarningAt(ref.file, ref.line)) continue;
      diagnostics.push({
        kind: "error",
        severity: "warning",
        source: "stderr",
        errorType: "warning",
        code: "broken_uid",
        file: ref.file,
        line: ref.line,
        message: `Unresolved or broken UID reference '${ref.uid}'`,
      });
    }
  }

  if ((run.timedOut || run.exitCode !== 0 || !result?.ok) && !diagnostics.some((d) => d.severity === "error")) {
    diagnostics.push({
      kind: "error",
      severity: "error",
      source: "stderr",
      errorType: "error",
      message: result?.error ?? (run.timedOut ? "Godot diagnostics timed out" : `Godot exited with code ${run.exitCode}`),
    });
  }

  const finalItems = includeWarnings ? diagnostics : diagnostics.filter((d) => d.severity !== "warning");
  const deduped = dedupeDiagnostics(finalItems);
  const errorCount = deduped.filter((d) => d.severity === "error").length;
  const warningCount = deduped.filter((d) => d.severity === "warning").length;
  const ok = !importFailed && !run.timedOut && run.exitCode === 0 && errorCount === 0;
  return {
    ok,
    diagnostics: deduped,
    checkedFiles: result?.checkedFiles ?? pathsToCheck.length,
    errorCount,
    warningCount,
  };
}
