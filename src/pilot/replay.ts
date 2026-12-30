import fs from "node:fs/promises";
import path from "node:path";
import { resolveProjectPath } from "../godot/project.js";
import type {
  DiagnosticItem,
  GodotBinaryInfo,
  TasAssertion,
  TasAssertionResult,
  TasFixture,
  TasReplayResult,
  TasReplayStepResult,
} from "../types.js";
import { comparePngBuffers } from "./png-diff.js";
import { GameSessionManager } from "./session-manager.js";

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

export async function resolveProjectRelativePath(
  projectDir: string,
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
    absTarget = path.resolve(projectDir, rel);
  } else if (path.isAbsolute(trimmed)) {
    absTarget = path.resolve(trimmed);
  } else {
    absTarget = path.resolve(projectDir, slashNormalized);
  }

  const relFromRoot = path.relative(projectDir, absTarget);
  if (!relFromRoot || relFromRoot === "." || escapesRoot(relFromRoot)) {
    throw new Error(`${label} resolves outside project directory: ${inputPath}`);
  }

  let probe = absTarget;
  while (!(await pathExists(probe))) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const [realRoot, realAncestor] = await Promise.all([
    fs.realpath(projectDir),
    fs.realpath(probe),
  ]);
  const realRel = path.relative(realRoot, realAncestor);
  if (escapesRoot(realRel)) {
    throw new Error(`${label} resolves outside project directory: ${inputPath}`);
  }

  return absTarget;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a === "number" && typeof b === "number") {
    return Math.abs(a - b) <= 1e-6;
  }
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    if (ka.length !== kb.length) return false;
    return ka.every((k) =>
      Object.prototype.hasOwnProperty.call(b, k) &&
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

export async function exportSessionFixtureToDisk(
  session: GameSessionManager,
  projectPath: string,
  opts: {
    name?: string;
    fixturePath?: string;
    baselinesDir?: string;
    maxDiffRatio?: number;
    includeAssertions?: boolean;
  } = {},
): Promise<{
  fixture: TasFixture;
  fixturePath?: string;
  savedBaselines: string[];
}> {
  const resolvedProject = await resolveProjectPath(projectPath);
  const absFixturePath = opts.fixturePath
    ? await resolveProjectRelativePath(resolvedProject, opts.fixturePath, "fixturePath")
    : undefined;

  let baselinePrefix = "";
  let absBaselinesDir: string | undefined;
  if (opts.baselinesDir) {
    absBaselinesDir = await resolveProjectRelativePath(resolvedProject, opts.baselinesDir, "baselinesDir");
    baselinePrefix = path.relative(resolvedProject, absBaselinesDir).split(path.sep).join("/");
  } else if (absFixturePath) {
    absBaselinesDir = path.join(path.dirname(absFixturePath), "baselines");
    baselinePrefix = path.relative(resolvedProject, absBaselinesDir).split(path.sep).join("/");
  }

  const exported = session.exportRecordedFixture({
    name: opts.name,
    includeAssertions: opts.includeAssertions,
    baselinePrefix,
    maxDiffRatio: opts.maxDiffRatio,
  });

  const savedBaselines: string[] = [];
  if (absBaselinesDir && exported.baselines.length > 0) {
    await fs.mkdir(absBaselinesDir, { recursive: true });
    for (const b of exported.baselines) {
      const targetAbs = await resolveProjectRelativePath(resolvedProject, b.relPath, "baselinePath");
      await fs.mkdir(path.dirname(targetAbs), { recursive: true });
      await fs.writeFile(targetAbs, Buffer.from(b.pngBase64, "base64"));
      savedBaselines.push(b.relPath);
    }
  }

  let savedFixturePath: string | undefined;
  if (absFixturePath) {
    await fs.mkdir(path.dirname(absFixturePath), { recursive: true });
    await fs.writeFile(absFixturePath, `${JSON.stringify(exported.fixture, null, 2)}\n`, "utf8");
    savedFixturePath = path.relative(resolvedProject, absFixturePath).split(path.sep).join("/");
  }

  return {
    fixture: exported.fixture,
    ...(savedFixturePath ? { fixturePath: savedFixturePath } : {}),
    savedBaselines,
  };
}

function validateFixture(raw: unknown): TasFixture {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("TAS fixture must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new Error(`Unsupported TAS fixture schemaVersion: ${String(obj.schemaVersion)} (expected 1)`);
  }
  if (!obj.launch || typeof obj.launch !== "object" || Array.isArray(obj.launch)) {
    throw new Error("TAS fixture missing 'launch' object");
  }
  if (!Array.isArray(obj.steps)) {
    throw new Error("TAS fixture 'steps' must be an array");
  }
  return raw as TasFixture;
}

export async function runTasFixture(
  godot: GodotBinaryInfo,
  projectPath: string,
  source: { fixture?: TasFixture; fixturePath?: string },
  opts?: { updateBaselines?: boolean; allowOutsideFixturePath?: boolean },
): Promise<TasReplayResult> {
  const resolvedProject = await resolveProjectPath(projectPath);
  let fixture: TasFixture;
  let displayFixturePath: string | undefined;

  if (source.fixturePath) {
    const absFixture = opts?.allowOutsideFixturePath
      ? path.resolve(source.fixturePath)
      : await resolveProjectRelativePath(resolvedProject, source.fixturePath, "fixturePath");
    const rawText = await fs.readFile(absFixture, "utf8");
    fixture = validateFixture(JSON.parse(rawText));
    const rel = path.relative(resolvedProject, absFixture);
    displayFixturePath = escapesRoot(rel) ? absFixture : rel.split(path.sep).join("/");
  } else if (source.fixture) {
    fixture = validateFixture(source.fixture);
  } else {
    throw new Error("Provide either fixture or fixturePath to run a TAS replay");
  }

  const session = new GameSessionManager();
  const diagnostics: DiagnosticItem[] = [];
  const stepResults: TasReplayStepResult[] = [];
  let failedAssertions = 0;

  try {
    const launchRes = await session.launch(godot, {
      projectPath: resolvedProject,
      scene: fixture.launch.scene,
      resolution: fixture.launch.resolution,
      position: fixture.launch.position,
      startPaused: fixture.launch.startPaused ?? true,
      headless: fixture.launch.headless,
    });
    diagnostics.push(...launchRes.diagnostics);
    if (!launchRes.ok) {
      return {
        ok: false,
        ...(fixture.name ? { name: fixture.name } : {}),
        ...(displayFixturePath ? { fixturePath: displayFixturePath } : {}),
        totalSteps: fixture.steps.length,
        passedSteps: 0,
        failedAssertions: 1,
        steps: [],
        diagnostics,
      };
    }

    for (let i = 0; i < fixture.steps.length; i++) {
      const fStep = fixture.steps[i];
      const stepRes = await session.step(fStep.step);
      diagnostics.push(...stepRes.diagnostics);

      const assertions: TasAssertionResult[] = [];
      for (const assertion of fStep.assertions ?? []) {
        const evaluated = await evaluateAssertion(
          session,
          resolvedProject,
          assertion,
          stepRes.stoppedBy,
          stepRes.imageBase64,
          stepRes.diagnostics,
          Boolean(opts?.updateBaselines),
        );
        if (!evaluated.ok) failedAssertions++;
        assertions.push(evaluated);
      }

      const stepOk = stepRes.ok && assertions.every((a) => a.ok);
      stepResults.push({
        index: i,
        ...(fStep.name ? { name: fStep.name } : {}),
        ok: stepOk,
        stoppedBy: stepRes.stoppedBy,
        framesAdvanced: stepRes.framesAdvanced,
        elapsedMs: stepRes.elapsedMs,
        assertions,
        diagnostics: stepRes.diagnostics,
      });
    }
  } finally {
    const stopRes = await session.stop().catch(() => null);
    if (stopRes?.diagnostics.length) {
      diagnostics.push(...stopRes.diagnostics);
    }
  }

  const passedSteps = stepResults.filter((s) => s.ok).length;
  return {
    ok: failedAssertions === 0 && passedSteps === fixture.steps.length,
    ...(fixture.name ? { name: fixture.name } : {}),
    ...(displayFixturePath ? { fixturePath: displayFixturePath } : {}),
    totalSteps: fixture.steps.length,
    passedSteps,
    failedAssertions,
    steps: stepResults,
    diagnostics,
  };
}

async function evaluateAssertion(
  session: GameSessionManager,
  resolvedProject: string,
  assertion: TasAssertion,
  stoppedBy: string,
  imageBase64: string | undefined,
  stepDiagnostics: DiagnosticItem[],
  updateBaselines: boolean,
): Promise<TasAssertionResult> {
  switch (assertion.type) {
    case "stopped_by": {
      const ok = stoppedBy === assertion.equals;
      return {
        type: "stopped_by",
        ok,
        actual: stoppedBy,
        expected: assertion.equals,
        message: ok
          ? `stoppedBy matched '${assertion.equals}'`
          : `Expected stoppedBy '${assertion.equals}', got '${stoppedBy}'`,
      };
    }
    case "no_errors": {
      const errors = stepDiagnostics.filter((d) => d.severity === "error");
      const ok = errors.length === 0;
      return {
        type: "no_errors",
        ok,
        actual: errors.length,
        expected: 0,
        message: ok
          ? "No runtime errors during step"
          : `Expected 0 errors, got ${errors.length}: ${errors[0].message}`,
      };
    }
    case "eval": {
      const expr = assertion.expression.includes("\n") || assertion.expression.includes("return ")
        ? assertion.expression
        : `return (${assertion.expression})`;
      const evalRes = await session.eval(expr);
      if (!evalRes.ok) {
        return {
          type: "eval",
          ok: false,
          message: `Eval failed: ${evalRes.diagnostics[0]?.message ?? "unknown error"}`,
        };
      }
      if ("equals" in assertion && assertion.equals !== undefined) {
        const ok = deepEqual(evalRes.result, assertion.equals);
        return {
          type: "eval",
          ok,
          actual: evalRes.result,
          expected: assertion.equals,
          message: ok
            ? `Eval matched expected value`
            : `Eval mismatch: expected ${JSON.stringify(assertion.equals)}, got ${JSON.stringify(evalRes.result)}`,
        };
      }
      const ok = Boolean(evalRes.result);
      return {
        type: "eval",
        ok,
        actual: evalRes.result,
        expected: true,
        message: ok
          ? `Eval returned truthy value`
          : `Eval returned falsy value: ${JSON.stringify(evalRes.result)}`,
      };
    }
    case "image_diff": {
      if (!imageBase64) {
        return {
          type: "image_diff",
          ok: false,
          message: "image_diff assertion requires step capture ('final' or 'filmstrip')",
        };
      }
      const absBaseline = await resolveProjectRelativePath(
        resolvedProject,
        assertion.baselinePath,
        "baselinePath",
      );
      const actualBuf = Buffer.from(imageBase64, "base64");
      if (updateBaselines) {
        await fs.mkdir(path.dirname(absBaseline), { recursive: true });
        await fs.writeFile(absBaseline, actualBuf);
        return {
          type: "image_diff",
          ok: true,
          diffRatio: 0,
          message: `Updated baseline image '${assertion.baselinePath}'`,
        };
      }
      let expectedBuf: Buffer;
      try {
        expectedBuf = await fs.readFile(absBaseline);
      } catch {
        return {
          type: "image_diff",
          ok: false,
          message: `Baseline PNG not found: '${assertion.baselinePath}'`,
        };
      }
      const diff = comparePngBuffers(actualBuf, expectedBuf, {
        channelTolerance: assertion.channelTolerance ?? 4,
      });
      const maxRatio = assertion.maxDiffRatio ?? 0.01;
      const ok = !diff.dimensionMismatch && diff.diffRatio <= maxRatio;
      return {
        type: "image_diff",
        ok,
        actual: diff.diffRatio,
        expected: maxRatio,
        diffRatio: diff.diffRatio,
        message: diff.dimensionMismatch
          ? `Image dimensions differ: actual ${diff.width}x${diff.height}, baseline ${diff.expectedWidth}x${diff.expectedHeight}`
          : ok
            ? `image_diff passed (${(diff.diffRatio * 100).toFixed(2)}% <= ${(maxRatio * 100).toFixed(2)}%)`
            : `image_diff exceeded threshold: ${(diff.diffRatio * 100).toFixed(2)}% > ${(maxRatio * 100).toFixed(2)}%`,
      };
    }
  }
}
