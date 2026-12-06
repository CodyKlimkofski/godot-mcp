#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createGodotMcpServer, SERVER_VERSION } from "./index.js";

interface CliArgs {
  projectPath?: string;
  godotPath?: string;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      out.help = true;
    } else if (arg === "-v" || arg === "--version") {
      out.version = true;
    } else if (arg === "--project" || arg.startsWith("--project=")) {
      const val = arg === "--project" ? argv[++i] : arg.slice("--project=".length);
      if (!val) throw new Error("Missing value for --project");
      out.projectPath = val;
    } else if (arg === "--godot-path" || arg.startsWith("--godot-path=")) {
      const val = arg === "--godot-path" ? argv[++i] : arg.slice("--godot-path=".length);
      if (!val) throw new Error("Missing value for --godot-path");
      out.godotPath = val;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return out;
}

function printHelp(): void {
  process.stdout.write(
    [
      "Usage: godot-mcp [options]",
      "",
      "Options:",
      "  --project <path>     Default Godot project directory",
      "  --godot-path <path>  Explicit path to Godot 4.x binary",
      "  -v, --version        Print version and exit",
      "  -h, --help           Show this help message and exit",
      "",
    ].join("\n"),
  );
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
  process.once("SIGINT", () => shutdownAndExit(0));
  process.once("SIGTERM", () => shutdownAndExit(0));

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
