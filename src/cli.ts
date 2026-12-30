#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { findXvfbRun, locateGodot } from "./godot/locator.js";
import { getProjectInfo, resolveProjectPath } from "./godot/project.js";
import { createGodotMcpServer, SERVER_VERSION } from "./index.js";
import { runTasFixture } from "./pilot/replay.js";

interface CliArgs {
  command?: "doctor" | "replay";
  fixturePath?: string;
  projectPath?: string;
  godotPath?: string;
  updateBaselines: boolean;
  json: boolean;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { updateBaselines: false, json: false, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (i === 0 && arg === "doctor") {
      out.command = "doctor";
    } else if (i === 0 && arg === "replay") {
      out.command = "replay";
    } else if (arg === "-h" || arg === "--help") {
      out.help = true;
    } else if (arg === "-v" || arg === "--version") {
      out.version = true;
    } else if (arg === "--json") {
      out.json = true;
    } else if (arg === "--update-baselines") {
      out.updateBaselines = true;
    } else if (arg === "--project" || arg.startsWith("--project=")) {
      const val = arg === "--project" ? argv[++i] : arg.slice("--project=".length);
      if (!val) throw new Error("Missing value for --project");
      out.projectPath = val;
    } else if (arg === "--godot-path" || arg.startsWith("--godot-path=")) {
      const val = arg === "--godot-path" ? argv[++i] : arg.slice("--godot-path=".length);
      if (!val) throw new Error("Missing value for --godot-path");
      out.godotPath = val;
    } else if (out.command === "replay" && !arg.startsWith("-") && !out.fixturePath) {
      out.fixturePath = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return out;
}

function printHelp(): void {
  process.stdout.write(
    [
      "Usage: godot-mcp [doctor | replay <fixture.json>] [options]",
      "",
      "Commands:",
      "  doctor                     Check Node.js, Godot 4.x discovery, display, and project health",
      "  replay <fixture.json>      Replay a recorded TAS JSON fixture and verify assertions",
      "",
      "Options:",
      "  --project <path>           Default Godot project directory",
      "  --godot-path <path>        Explicit path to Godot 4.x binary",
      "  --update-baselines         Overwrite image_diff baseline PNGs during replay",
      "  --json                     Output machine-readable JSON (with doctor / replay)",
      "  -v, --version              Print version and exit",
      "  -h, --help                 Show this help message and exit",
      "",
    ].join("\n"),
  );
}

async function runDoctor(cli: CliArgs): Promise<number> {
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= 20;

  let godotReport:
    | { found: true; path: string; version: string; supportsLogger: boolean }
    | { found: false; error: string };
  let godotInfo = null;
  try {
    godotInfo = await locateGodot(cli.godotPath);
    godotReport = {
      found: true,
      path: godotInfo.path,
      version: godotInfo.version.raw,
      supportsLogger: godotInfo.version.supportsLogger,
    };
  } catch (err) {
    godotReport = {
      found: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const isLinux = process.platform === "linux";
  const hasDisplay = !isLinux || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  const xvfbAvailable = isLinux ? findXvfbRun() !== null : false;

  let projectReport:
    | { found: true; projectPath: string; name?: string; mainScene?: string | null; renderer?: string }
    | { found: false; explicit: boolean; error?: string };
  try {
    const resolved = await resolveProjectPath(cli.projectPath);
    if (godotInfo) {
      const info = await getProjectInfo(godotInfo, resolved);
      projectReport = {
        found: true,
        projectPath: resolved,
        name: info.name,
        mainScene: info.mainScene,
        renderer: info.renderer,
      };
    } else {
      projectReport = { found: true, projectPath: resolved };
    }
  } catch (err) {
    projectReport = {
      found: false,
      explicit: Boolean(cli.projectPath),
      error: cli.projectPath ? (err instanceof Error ? err.message : String(err)) : undefined,
    };
  }

  const ok = nodeOk && godotReport.found && (!cli.projectPath || projectReport.found);
  const report = {
    ok,
    version: SERVER_VERSION,
    node: { version: process.versions.node, ok: nodeOk },
    godot: godotReport,
    display: { platform: process.platform, hasDisplay, ...(isLinux ? { xvfbAvailable } : {}) },
    project: projectReport,
  };

  if (cli.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const lines = [
      `godot-mcp ${SERVER_VERSION} doctor`,
      `${nodeOk ? "✓" : "✗"} Node.js: v${process.versions.node}${nodeOk ? "" : " (requires >= 20.0.0)"}`,
      godotReport.found
        ? `✓ Godot: ${godotReport.version} (${godotReport.path}) — ${godotReport.supportsLogger ? "OS.add_logger + ScriptBacktrace enabled" : "stderr fallback (Godot < 4.5)"}`
        : `✗ Godot: ${godotReport.error}`,
      hasDisplay
        ? `✓ Display: ${process.platform} desktop available (live playtesting ready)`
        : xvfbAvailable
          ? `✓ Display: headless Linux with xvfb-run available (game_launch auto-wraps with xvfb-run)`
          : `! Display: no DISPLAY/WAYLAND_DISPLAY or xvfb-run on Linux (install xvfb or pass headless: true with capture: "none")`,
      projectReport.found
        ? `✓ Project: ${projectReport.projectPath}${projectReport.renderer ? ` (renderer=${projectReport.renderer}, main=${projectReport.mainScene ?? "unset"})` : ""}`
        : cli.projectPath
          ? `✗ Project: ${projectReport.error}`
          : `- Project: none in cwd (pass --project <path> or projectPath per tool call)`,
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
  }

  return ok ? 0 : 1;
}

async function runReplay(cli: CliArgs): Promise<number> {
  if (!cli.fixturePath) {
    throw new Error("Usage: godot-mcp replay <fixture.json> [--project <path>] [--update-baselines] [--json]");
  }
  const [godot, projectPath] = await Promise.all([
    locateGodot(cli.godotPath),
    resolveProjectPath(cli.projectPath),
  ]);
  const result = await runTasFixture(
    godot,
    projectPath,
    { fixturePath: cli.fixturePath },
    { updateBaselines: cli.updateBaselines, allowOutsideFixturePath: true },
  );
  if (cli.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const header = `${result.ok ? "✓" : "✗"} TAS replay ${result.name ?? result.fixturePath ?? "fixture"}: ${result.passedSteps}/${result.totalSteps} steps passed, ${result.failedAssertions} failed assertion(s)`;
    const lines = [header];
    for (const s of result.steps) {
      lines.push(`  ${s.ok ? "✓" : "✗"} step ${s.index + 1}${s.name ? ` (${s.name})` : ""}: stoppedBy=${s.stoppedBy}, frames=${s.framesAdvanced}`);
      for (const a of s.assertions) {
        if (!a.ok) lines.push(`      ✗ [${a.type}] ${a.message}`);
      }
    }
    process.stdout.write(`${lines.join("\n")}\n`);
  }
  return result.ok ? 0 : 1;
}

async function main(): Promise<void> {
  const cli = parseArgs(process.argv.slice(2));
  if (cli.help) {
    printHelp();
    return;
  }
  if (cli.version) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }
  if (cli.command === "doctor") {
    const code = await runDoctor(cli);
    process.exit(code);
  }
  if (cli.command === "replay") {
    const code = await runReplay(cli);
    process.exit(code);
  }

  const { server, dispose } = createGodotMcpServer({
    defaultProjectPath: cli.projectPath,
    godotPath: cli.godotPath,
  });
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdownAndExit = (code: number): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void dispose().finally(() => process.exit(code));
  };

  transport.onclose = () => {
    shutdownAndExit(0);
  };
  process.on("SIGINT", () => shutdownAndExit(0));
  process.on("SIGTERM", () => shutdownAndExit(0));

  await server.connect(transport);

  if (process.stdin.readableEnded) {
    shutdownAndExit(0);
  } else {
    process.stdin.once("end", () => shutdownAndExit(0));
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
