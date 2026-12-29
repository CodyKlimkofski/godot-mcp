import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import type { DiagnosticItem, GodotBinaryInfo } from "../types.js";
import { buildGodotEnv } from "./locator.js";

const BENIGN_NOISE_PATTERNS = [
  "NSXPCSharedListener",
  "get_system_ca_certificates",
  "IOSurfaceSharedEventAddEventListener",
  "com.apple.hiservices-xpcservice",
];

const HEADER_REGEX =
  /^(SCRIPT ERROR|SHADER ERROR|USER ERROR|USER WARNING|ERROR|WARNING):\s*(.+)$/;
const AT_REGEX = /^\s+at:\s+(.+?)\s+\((.+):(\d+)\)\s*$/;
const RES_PREFIX_REGEX = /^(res:\/\/[^:\s]+):(\d+)\s*[-:]/;

function isNoise(text: string): boolean {
  return BENIGN_NOISE_PATTERNS.some((pattern) => text.includes(pattern));
}

export function parseGodotStderr(stderr: string): DiagnosticItem[] {
  const lines = stderr.split(/\r?\n/);
  const items: DiagnosticItem[] = [];
  let current: { item: DiagnosticItem; rawBlock: string } | null = null;

  const flushCurrent = () => {
    if (!current) return;
    if (!isNoise(current.rawBlock)) {
      items.push(current.item);
    }
    current = null;
  };

  for (const line of lines) {
    const headerMatch = HEADER_REGEX.exec(line);
    if (headerMatch) {
      flushCurrent();
      const prefix = headerMatch[1];
      const message = headerMatch[2].trim();
      const isWarning = prefix.includes("WARNING");
      const errorType: DiagnosticItem["errorType"] =
        prefix === "SCRIPT ERROR"
          ? "script"
          : prefix === "SHADER ERROR"
            ? "shader"
            : isWarning
              ? "warning"
              : "error";

      const resMatch = RES_PREFIX_REGEX.exec(message);
      current = {
        item: {
          kind: "error",
          severity: isWarning ? "warning" : "error",
          source: "stderr",
          errorType,
          message,
          ...(resMatch ? { file: resMatch[1], line: Number(resMatch[2]) } : {}),
        },
        rawBlock: line,
      };
      continue;
    }

    if (current) {
      const atMatch = AT_REGEX.exec(line);
      if (atMatch) {
        current.rawBlock += `\n${line}`;
        if (!current.item.file) {
          current.item.function = atMatch[1].trim();
          current.item.file = atMatch[2].trim();
          current.item.line = Number(atMatch[3]);
        }
        continue;
      }
      if (/^\s+/.test(line) && line.trim().length > 0) {
        current.rawBlock += `\n${line}`;
        continue;
      }
      flushCurrent();
    }
  }

  flushCurrent();
  return items;
}

export interface RunGodotHeadlessOptions {
  godot: GodotBinaryInfo;
  projectPath?: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
}

export interface RunGodotHeadlessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  diagnostics: DiagnosticItem[];
  timedOut: boolean;
}

export async function runGodotHeadless(
  opts: RunGodotHeadlessOptions,
): Promise<RunGodotHeadlessResult> {
  const { env, tempHome } = await buildGodotEnv(
    opts.env ? { ...process.env, ...opts.env } : process.env,
  );
  const fullArgs = [
    "--headless",
    ...(opts.projectPath ? ["--path", opts.projectPath] : []),
    ...opts.args,
  ];
  const timeoutMs = opts.timeoutMs ?? 30_000;

  try {
    return await new Promise<RunGodotHeadlessResult>((resolve, reject) => {
      const child = spawn(opts.godot.path, fullArgs, {
        env,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let closed = false;
      let killTimer: NodeJS.Timeout | undefined;

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          // child.killed is true once SIGTERM is sent, so track close state explicitly.
          if (!closed) {
            child.kill("SIGKILL");
          }
        }, 1500);
        killTimer.unref();
      }, timeoutMs);

      child.on("error", (err) => {
        closed = true;
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        reject(err);
      });

      child.on("close", (code) => {
        closed = true;
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        resolve({
          exitCode: code ?? (timedOut ? 124 : 1),
          stdout,
          stderr,
          diagnostics: parseGodotStderr(stderr),
          timedOut,
        });
      });
    });
  } finally {
    if (tempHome) {
      await fs.rm(tempHome, { recursive: true, force: true }).catch(() => {});
    }
  }
}
