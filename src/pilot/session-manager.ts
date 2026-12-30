import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import { buildGodotEnv, resolveGameLaunchCommand } from "../godot/locator.js";
import { resolveProjectPath } from "../godot/project.js";
import { parseGodotStderr } from "../godot/runner.js";
import type {
  DiagnosticItem,
  GodotBinaryInfo,
  OverlapQuery,
  RaycastQuery,
  StepOptions,
  StepResult,
  TasAssertion,
  TasFixture,
  TasFixtureStep,
} from "../types.js";
import { NdjsonBridgeServer } from "./ndjson-server.js";
import { OverrideInjector } from "./override-injector.js";

export interface LaunchOptions {
  projectPath: string;
  scene?: string;
  resolution?: { width: number; height: number };
  position?: { x: number; y: number };
  startPaused?: boolean;
  headless?: boolean;
  disableLogger?: boolean;
  timeoutMs?: number;
  extraArgs?: string[];
}

export interface LaunchResult {
  ok: boolean;
  pid?: number;
  godotVersion?: string;
  paused: boolean;
  displayMode?: "native" | "xvfb" | "headless";
  scene?: string;
  diagnostics: DiagnosticItem[];
}

export interface InspectOptions {
  rootPath?: string;
  maxDepth?: number;
  includeControls?: boolean;
  includeSpatial?: boolean;
  includePerformance?: boolean;
  raycasts?: RaycastQuery[];
  overlaps?: OverlapQuery[];
}

export interface LogFilter {
  clear?: boolean;
  sinceSeq?: number;
  kinds?: Array<"log" | "error">;
}

const FATAL_STARTUP_ERROR_RE =
  /Failed to load script|Failed to instantiate an autoload|Failed loading scene|Failed loading resource|Parse Error/i;

function normalizeSceneArg(scene: string): string {
  const trimmed = scene.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.startsWith("-") || trimmed.split(/[\\/]/).includes("..")) {
    throw new Error(`Invalid scene path: ${scene}`);
  }
  return trimmed;
}

function isFatalStartupDiagnostic(item: DiagnosticItem): boolean {
  return (
    item.severity === "error" &&
    (item.errorType === "script" || FATAL_STARTUP_ERROR_RE.test(item.message) || FATAL_STARTUP_ERROR_RE.test(item.code ?? ""))
  );
}

function mergeDiagnostics(loggerItems: DiagnosticItem[], stderrItems: DiagnosticItem[]): DiagnosticItem[] {
  const merged = [...loggerItems];
  const seen = new Set<string>();
  for (const d of loggerItems) {
    seen.add(`${d.file ?? ""}|${d.line ?? ""}|${d.message}`);
    if (d.code) {
      seen.add(`${d.file ?? ""}|${d.line ?? ""}|${d.code}`);
    }
  }
  for (const item of stderrItems) {
    const key = `${item.file ?? ""}|${item.line ?? ""}|${item.message}`;
    if (seen.has(key)) continue;
    // Prefer richer logger entries when stderr duplicates the same file/line error or unlocated message.
    const dupByLogger = loggerItems.some((l) =>
      item.file && item.line
        ? l.file === item.file && l.line === item.line
        : !item.file && l.message === item.message,
    );
    if (dupByLogger) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

export class GameSessionManager {
  private child: ChildProcess | null = null;
  private server: NdjsonBridgeServer | null = null;
  private projectPath: string | null = null;
  private tempHome: string | undefined;
  private stderrBuffer = "";
  private stderrLineRemainder = "";
  private pilotHasLogger = true;
  private spawnDetached = false;
  private recordedLaunch: TasFixture["launch"] | null = null;
  private recordedSteps: Array<{
    step: StepOptions;
    stoppedBy: string;
    imageBase64?: string;
    diagnostics: DiagnosticItem[];
  }> = [];
  private exitCode: number | null = null;
  private exitPromise: Promise<number | null> | null = null;
  private running = false;
  private paused = false;
  private launching = false;
  private launchCancelled = false;
  private disposed = false;
  private preSpawnPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;

  isRunning(): boolean {
    return this.running;
  }

  markDisposed(): void {
    this.disposed = true;
  }

  async launch(godot: GodotBinaryInfo, opts: LaunchOptions): Promise<LaunchResult> {
    if (this.disposed) {
      throw new Error("Game session manager has been disposed");
    }
    if (this.running || this.launching) {
      throw new Error("A game session is already running");
    }

    this.launching = true;
    this.launchCancelled = false;
    let resolvePreSpawn!: () => void;
    let preSpawnSettled = false;
    const finishPreSpawn = () => {
      if (!preSpawnSettled) {
        preSpawnSettled = true;
        this.launching = false;
        this.preSpawnPromise = null;
        resolvePreSpawn();
      }
    };
    this.preSpawnPromise = new Promise<void>((resolve) => {
      resolvePreSpawn = resolve;
    });

    const abortedResult = (): LaunchResult => ({
      ok: false,
      paused: false,
      diagnostics: [
        {
          kind: "error",
          severity: "error",
          source: "stderr",
          errorType: "error",
          message: "Game launch aborted",
        },
      ],
    });

    try {
      // Reclaim any prior server/tempHome left from a mid-run process crash before starting fresh.
      await this.closeResources();
      if (this.launchCancelled || this.disposed) return abortedResult();

      const resolvedProject = await resolveProjectPath(opts.projectPath);
      if (this.launchCancelled || this.disposed) return abortedResult();

      const timeoutMs = opts.timeoutMs ?? 15_000;

      this.stderrBuffer = "";
      this.stderrLineRemainder = "";
      this.pilotHasLogger = godot.version.supportsLogger && !opts.disableLogger;
      this.spawnDetached = false;
      this.recordedLaunch = null;
      this.recordedSteps = [];
      this.exitCode = null;
      this.projectPath = resolvedProject;
      this.paused = false;

      const server = new NdjsonBridgeServer();
      this.server = server;

      try {
        await OverrideInjector.prepare(resolvedProject);
        if (this.launchCancelled || this.disposed) {
          throw new Error("Game launch aborted");
        }
        const port = await server.start();
        if (this.launchCancelled || this.disposed) {
          throw new Error("Game launch aborted");
        }
        const builtEnv = await buildGodotEnv(process.env);
        this.tempHome = builtEnv.tempHome;
        if (this.launchCancelled || this.disposed) {
          throw new Error("Game launch aborted");
        }

        const godotArgs: string[] = ["--path", resolvedProject, "--windowed"];
        if (opts.resolution) {
          godotArgs.push("--resolution", `${opts.resolution.width}x${opts.resolution.height}`);
        }
        if (opts.position) {
          godotArgs.push("--position", `${opts.position.x},${opts.position.y}`);
        }
        if (opts.scene) {
          godotArgs.push("--scene", normalizeSceneArg(opts.scene));
        }
        if (opts.extraArgs?.length) {
          godotArgs.push(...opts.extraArgs);
        }

        const launchCmd = resolveGameLaunchCommand(godot.path, godotArgs, {
          env: builtEnv.env,
          headless: opts.headless,
          resolution: opts.resolution,
        });
        this.spawnDetached = launchCmd.detached;

        const child = spawn(launchCmd.command, launchCmd.args, {
          env: {
            ...builtEnv.env,
            GODOT_MCP_PORT: String(port),
            GODOT_MCP_START_PAUSED: opts.startPaused ? "1" : "0",
            ...(opts.disableLogger ? { GODOT_MCP_DISABLE_LOGGER: "1" } : {}),
          },
          detached: launchCmd.detached,
          stdio: ["ignore", "pipe", "pipe"],
        });
        this.child = child;
        this.running = true;
        finishPreSpawn();

        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          this.stderrBuffer += chunk;
          const combined = this.stderrLineRemainder + chunk;
          const lines = combined.split(/\r?\n/);
          this.stderrLineRemainder = lines.pop() ?? "";
          if (!this.pilotHasLogger) {
            let errorCount = 0;
            for (const line of lines) {
              const parsed = parseGodotStderr(line);
              for (const item of parsed) {
                if (item.severity === "error") errorCount++;
              }
            }
            if (errorCount > 0) {
              this.server?.notify("stderr_error", { count: errorCount });
            }
          }
        });
        child.stdout.resume();

        let resolveEarlyExit!: (info: { kind: "exit"; code: number | null; err?: Error }) => void;
        const earlyExit = new Promise<{ kind: "exit"; code: number | null; err?: Error }>((resolve) => {
          resolveEarlyExit = resolve;
        });

        this.exitPromise = new Promise<number | null>((resolve) => {
          const finalizeExit = (code: number | null, err?: Error) => {
            this.exitCode = code;
            this.running = false;
            resolveEarlyExit({ kind: "exit", code, err });
            resolve(code);
          };
          child.once("error", (err) => finalizeExit(null, err));
          child.once("close", (code) => finalizeExit(code));
        });

        const raceResult = await Promise.race([
          server.waitForHello(timeoutMs).then((hello) => ({ kind: "hello" as const, hello })),
          earlyExit,
        ]);

        if (raceResult.kind === "exit") {
          await this.cleanupAfterFailedLaunch(resolvedProject);
          const diagnostics = this.collectAllDiagnostics();
          if (!diagnostics.some((d) => d.severity === "error")) {
            diagnostics.push({
              kind: "error",
              severity: "error",
              source: "stderr",
              errorType: "error",
              message: raceResult.err
                ? raceResult.err.message
                : `Godot exited before pilot handshake (code ${raceResult.code})`,
            });
          }
          return { ok: false, paused: false, diagnostics };
        }

        // Allow any parallel stderr pipe data to flush briefly when a script parse error happened on boot.
        await new Promise((r) => setTimeout(r, 25));
        const startupDiagnostics = this.collectAllDiagnostics();
        if (startupDiagnostics.some(isFatalStartupDiagnostic)) {
          await this.stop();
          return { ok: false, paused: false, diagnostics: startupDiagnostics };
        }

        // Belt-and-suspenders check in case pilot._init() could not restore (should already be clean).
        await OverrideInjector.restore(resolvedProject);

        const { hello } = raceResult;
        this.pilotHasLogger = Boolean(hello.hasLogger ?? (godot.version.supportsLogger && !opts.disableLogger));
        this.paused = Boolean(hello.paused ?? opts.startPaused ?? false);
        const activeScene = typeof hello.scene === "string" && hello.scene.length > 0 ? hello.scene : opts.scene;
        this.recordedLaunch = {
          ...(activeScene ? { scene: activeScene } : {}),
          ...(opts.resolution ? { resolution: opts.resolution } : {}),
          ...(opts.position ? { position: opts.position } : {}),
          ...(opts.startPaused !== undefined ? { startPaused: opts.startPaused } : {}),
          ...(opts.headless !== undefined ? { headless: opts.headless } : {}),
        };
        return {
          ok: true,
          pid: typeof hello.pid === "number" ? hello.pid : child.pid,
          godotVersion: typeof hello.godotVersion === "string" ? hello.godotVersion : godot.version.raw,
          paused: this.paused,
          displayMode: launchCmd.displayMode,
          scene: activeScene,
          diagnostics: startupDiagnostics,
        };
      } catch (err) {
        await this.terminateHungChild();
        await this.cleanupAfterFailedLaunch(resolvedProject);
        finishPreSpawn();
        const diagnostics = this.collectAllDiagnostics();
        diagnostics.push({
          kind: "error",
          severity: "error",
          source: "stderr",
          errorType: "error",
          message: err instanceof Error ? err.message : String(err),
        });
        return { ok: false, paused: false, diagnostics };
      }
    } finally {
      finishPreSpawn();
    }
  }

  async step(opts: StepOptions): Promise<StepResult> {
    const server = this.requireActiveServer();
    const beforeSeq = this.latestLoggerSeq();
    const beforeStderrLen = this.stderrBuffer.length;
    const timeoutMs =
      opts.timeoutMs ??
      Math.max(10_000, (opts.durationMs ?? 0) + (opts.until?.timeoutMs ?? 0) + 5_000);

    const res = await server.request<Omit<StepResult, "diagnostics">>(
      "step",
      opts as unknown as Record<string, unknown>,
      timeoutMs,
    );
    this.paused = Boolean(res.paused);
    const stepResult: StepResult = {
      ...res,
      diagnostics: await this.collectDiagnosticsSince(beforeSeq, beforeStderrLen),
    };
    this.recordedSteps.push({
      step: { ...opts },
      stoppedBy: stepResult.stoppedBy,
      imageBase64: stepResult.imageBase64,
      diagnostics: stepResult.diagnostics,
    });
    return stepResult;
  }

  exportRecordedFixture(opts?: {
    name?: string;
    includeAssertions?: boolean;
    baselinePrefix?: string;
    maxDiffRatio?: number;
  }): { fixture: TasFixture; baselines: Array<{ relPath: string; pngBase64: string }> } {
    if (!this.recordedLaunch) {
      throw new Error("No game session has been launched yet to export as a TAS fixture");
    }
    const includeAssertions = opts?.includeAssertions ?? true;
    const prefix = (opts?.baselinePrefix ?? "").replace(/^\/+|\/+$/g, "");
    const maxDiffRatio = opts?.maxDiffRatio ?? 0.01;
    const baselines: Array<{ relPath: string; pngBase64: string }> = [];

    const steps: TasFixtureStep[] = this.recordedSteps.map((rec, idx) => {
      const assertions: TasAssertion[] = [];
      if (includeAssertions) {
        assertions.push({ type: "stopped_by", equals: rec.stoppedBy });
        if (!rec.diagnostics.some((d) => d.severity === "error")) {
          assertions.push({ type: "no_errors" });
        }
        if (rec.imageBase64 && rec.step.capture !== "none") {
          const fileName = `step-${String(idx + 1).padStart(2, "0")}.png`;
          const relPath = prefix ? `${prefix}/${fileName}` : fileName;
          baselines.push({ relPath, pngBase64: rec.imageBase64 });
          assertions.push({
            type: "image_diff",
            baselinePath: relPath,
            maxDiffRatio,
          });
        }
      }
      return {
        name: `step_${idx + 1}`,
        step: rec.step,
        ...(assertions.length > 0 ? { assertions } : {}),
      };
    });

    return {
      fixture: {
        schemaVersion: 1,
        ...(opts?.name ? { name: opts.name } : {}),
        launch: { ...this.recordedLaunch },
        steps,
      },
      baselines,
    };
  }

  async screenshot(maxWidth?: number): Promise<{ base64: string; width: number; height: number }> {
    const server = this.requireActiveServer();
    return server.request<{ base64: string; width: number; height: number }>(
      "screenshot",
      maxWidth !== undefined ? { maxWidth } : {},
      10_000,
    );
  }

  async inspect(opts?: InspectOptions): Promise<unknown> {
    const server = this.requireActiveServer();
    return server.request("inspect", (opts ?? {}) as Record<string, unknown>, 10_000);
  }

  async eval(
    code: string,
    timeoutMs = 5_000,
  ): Promise<{ ok: boolean; result: unknown; diagnostics: DiagnosticItem[] }> {
    const server = this.requireActiveServer();
    const beforeSeq = this.latestLoggerSeq();
    const beforeStderrLen = this.stderrBuffer.length;
    const res = await server.request<{ ok: boolean; result: unknown; error?: string }>(
      "eval",
      { code },
      timeoutMs,
    );
    const diagnostics = await this.collectDiagnosticsSince(beforeSeq, beforeStderrLen);
    if (!res.ok && res.error && !diagnostics.some((d) => d.severity === "error")) {
      diagnostics.push({
        kind: "error",
        severity: "error",
        source: "logger",
        errorType: "script",
        message: res.error,
      });
    }
    return {
      ok: Boolean(res.ok),
      result: res.ok ? (res.result ?? null) : null,
      diagnostics,
    };
  }

  getLogs(opts?: LogFilter): { entries: DiagnosticItem[]; dropped: number } {
    const loggerLogs = this.server ? this.server.getLogs(opts) : { entries: [], dropped: 0 };
    if (opts?.sinceSeq !== undefined) {
      if (opts.clear) {
        this.stderrBuffer = "";
      }
      return loggerLogs;
    }
    const stderrItems = parseGodotStderr(this.stderrBuffer).filter((item) =>
      opts?.kinds ? opts.kinds.includes(item.kind) : true,
    );
    if (opts?.clear) {
      this.stderrBuffer = "";
    }
    return {
      entries: mergeDiagnostics(loggerLogs.entries, stderrItems),
      dropped: loggerLogs.dropped,
    };
  }

  async stop(): Promise<{ ok: boolean; exitCode: number | null; diagnostics: DiagnosticItem[] }> {
    if (this.launching) {
      this.launchCancelled = true;
    }
    if (this.preSpawnPromise) {
      await this.preSpawnPromise;
    }
    if (this.child && this.running) {
      if (this.server) {
        await this.server.request("quit", undefined, 500).catch(() => {});
      }
      const exitedCleanly = await this.waitForExit(800);
      if (!exitedCleanly) {
        await this.terminateHungChild();
      }
    }

    const finalDiagnostics = this.collectAllDiagnostics();
    await this.closeResources();

    return {
      ok: true,
      exitCode: this.exitCode,
      diagnostics: finalDiagnostics,
    };
  }

  private requireActiveServer(): NdjsonBridgeServer {
    if (!this.running || !this.server) {
      throw new Error("No active game session");
    }
    return this.server;
  }

  private latestLoggerSeq(): number {
    if (!this.server) return 0;
    const entries = this.server.getLogs().entries;
    return entries.length ? (entries[entries.length - 1].seq ?? 0) : 0;
  }

  private async collectDiagnosticsSince(
    beforeSeq: number,
    beforeStderrLen: number,
  ): Promise<DiagnosticItem[]> {
    // Let already-written stderr pipe chunks drain in this poll turn before slicing.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const loggerItems = this.server ? this.server.getLogs({ sinceSeq: beforeSeq }).entries : [];
    if (this.stderrBuffer.length <= beforeStderrLen) {
      return loggerItems;
    }
    const stderrItems = parseGodotStderr(this.stderrBuffer.slice(beforeStderrLen));
    return mergeDiagnostics(loggerItems, stderrItems);
  }

  private collectAllDiagnostics(): DiagnosticItem[] {
    const loggerItems = this.server ? this.server.getLogs().entries : [];
    const stderrItems = parseGodotStderr(this.stderrBuffer);
    return mergeDiagnostics(loggerItems, stderrItems);
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    if (!this.exitPromise || !this.running) return true;
    return Promise.race([
      this.exitPromise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
    ]);
  }

  private killChildSignal(signal: NodeJS.Signals): void {
    const child = this.child;
    if (!child) return;
    if (this.spawnDetached && process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // Fall back to killing the direct child handle if process group is already gone.
      }
    }
    child.kill(signal);
  }

  private async terminateHungChild(): Promise<void> {
    const child = this.child;
    if (!child || !this.running) return;
    try {
      this.killChildSignal("SIGTERM");
    } catch {
      return;
    }
    const exitedAfterTerm = await this.waitForExit(1500);
    if (!exitedAfterTerm && this.running) {
      try {
        this.killChildSignal("SIGKILL");
      } catch {
        // Ignore ESRCH if process exited concurrently.
      }
      await this.waitForExit(1000);
    }
  }

  private async cleanupAfterFailedLaunch(resolvedProject: string): Promise<void> {
    await this.closeResources(resolvedProject);
  }

  private async closeResources(explicitProjectPath?: string): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closePromise = (async () => {
      this.running = false;
      this.paused = false;

      if (this.server) {
        const srv = this.server;
        await srv.close().catch(() => {});
        // Retain closed bridge so post-stop getLogs() and failed-launch diagnostics keep buffered entries.
      }

      const projectDir = explicitProjectPath ?? this.projectPath;
      if (projectDir) {
        await OverrideInjector.restore(projectDir).catch(() => {});
      }

      if (this.tempHome) {
        const tmp = this.tempHome;
        this.tempHome = undefined;
        await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
      }

      this.child = null;
      this.exitPromise = null;
    })().finally(() => {
      this.closePromise = null;
    });
    return this.closePromise;
  }
}
