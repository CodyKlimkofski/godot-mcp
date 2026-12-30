import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createTempGodotProject } from "../helpers/fixture-project.js";

const EXPECTED_TOOLS = [
  "project_info",
  "godot_api_docs",
  "project_diagnostics",
  "project_settings_patch",
  "scene_inspect",
  "scene_patch",
  "resource_patch",
  "run_headless_script",
  "game_launch",
  "game_step",
  "game_screenshot",
  "game_inspect",
  "game_eval",
  "game_logs",
  "game_replay",
  "game_stop",
];

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/cli.js");

function parseJsonText(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const blocks = result.content as Array<{ type: string; text?: string }>;
  const textBlock = blocks.find((b) => b.type === "text");
  expect(textBlock?.text).toBeTruthy();
  return JSON.parse(textBlock!.text!) as Record<string, unknown>;
}

function hasPngHeader(base64: string): boolean {
  const buf = Buffer.from(base64, "base64");
  return (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

async function connectE2eClient(
  projectDir: string,
): Promise<{ client: Client; transport: StdioClientTransport }> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI_PATH, "--project", projectDir],
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "mcp-e2e-client", version: "1.0.0" });
  cleanups.push(async () => {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  });
  await client.connect(transport);
  return { client, transport };
}

describe("MCP Server Stdio E2E", () => {
  it("lists exact 16 tools, handles errors cleanly, and runs author -> validate -> launch -> step -> logs -> stop", async () => {
    const proj = await createTempGodotProject({
      "ui.gd": [
        "extends Control",
        "var clicks := 0",
        "func _on_play_pressed() -> void:",
        "\tclicks += 1",
        '\tprint("PLAY_CLICKED")',
        "",
      ].join("\n"),
    });
    cleanups.push(proj.cleanup);

    const { client } = await connectE2eClient(proj.dir);

    const listed = await client.listTools();
    const toolNames = listed.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([...EXPECTED_TOOLS].sort());
    expect(listed.tools).toHaveLength(16);
    for (const tool of listed.tools) {
      expect(tool.description?.length).toBeGreaterThan(40);
      expect(tool.annotations).toMatchObject({
        readOnlyHint: expect.any(Boolean),
        destructiveHint: expect.any(Boolean),
        idempotentHint: expect.any(Boolean),
        openWorldHint: expect.any(Boolean),
      });
      expect(tool.outputSchema).toBeDefined();
      const props = (tool.inputSchema?.properties ?? {}) as Record<string, { description?: string }>;
      for (const [paramName, paramSchema] of Object.entries(props)) {
        expect(paramSchema.description, `${tool.name}.${paramName} missing description`).toBeTruthy();
      }
    }

    // Invalid path returns isError: true without crashing the MCP server.
    const badInspect = await client.callTool({
      name: "scene_inspect",
      arguments: { scenePath: "../outside.tscn" },
    });
    expect(badInspect.isError).toBe(true);

    // Author a UI scene with a Button and signal connection.
    const patchRes = parseJsonText(
      await client.callTool({
        name: "scene_patch",
        arguments: {
          scenePath: "res://main.tscn",
          ops: [
            { op: "create_scene", rootType: "Control", rootName: "Main", scriptPath: "res://ui.gd" },
            {
              op: "add_node",
              parentPath: ".",
              name: "PlayBtn",
              type: "Button",
              properties: {
                text: "Play",
                position: { x: 40, y: 40 },
                size: { x: 140, y: 48 },
              },
            },
            {
              op: "connect_signal",
              fromPath: "PlayBtn",
              signal: "pressed",
              toPath: ".",
              method: "_on_play_pressed",
            },
          ],
        },
      }),
    );
    expect(patchRes.ok).toBe(true);
    expect(patchRes.appliedOps).toBe(3);

    const settingsRes = parseJsonText(
      await client.callTool({
        name: "project_settings_patch",
        arguments: {
          set: { "application/run/main_scene": "res://main.tscn" },
        },
      }),
    );
    expect(settingsRes.ok).toBe(true);

    const infoRes = parseJsonText(
      await client.callTool({
        name: "project_info",
        arguments: {},
      }),
    );
    expect(infoRes.mainScene).toBe("res://main.tscn");

    const inspected = parseJsonText(
      await client.callTool({
        name: "scene_inspect",
        arguments: { scenePath: "res://main.tscn" },
      }),
    );
    expect((inspected.root as { name: string }).name).toBe("Main");

    const resPatch = parseJsonText(
      await client.callTool({
        name: "resource_patch",
        arguments: {
          resourcePath: "res://materials/accent.tres",
          ops: [
            {
              op: "create_resource",
              resourceType: "StandardMaterial3D",
              properties: { albedo_color: "#33aaeeff", roughness: 0.35 },
            },
          ],
        },
      }),
    );
    expect(resPatch.ok).toBe(true);
    expect(resPatch.resourceType).toBe("StandardMaterial3D");
    expect(String(resPatch.uid ?? "")).toMatch(/^uid:\/\//);

    const resInspected = parseJsonText(
      await client.callTool({
        name: "scene_inspect",
        arguments: { scenePath: "res://materials/accent.tres" },
      }),
    );
    expect(resInspected.uid).toBe(resPatch.uid);
    expect((resInspected.root as { type: string }).type).toBe("StandardMaterial3D");

    const headlessRes = parseJsonText(
      await client.callTool({
        name: "run_headless_script",
        arguments: { code: "return 40 + 2" },
      }),
    );
    expect(headlessRes.ok).toBe(true);
    expect(headlessRes.result).toBe(42);

    const docsRes = parseJsonText(
      await client.callTool({
        name: "godot_api_docs",
        arguments: { className: "Button", member: "pressed" },
      }),
    );
    expect(docsRes.found).toBe(true);

    const diagRes = parseJsonText(
      await client.callTool({
        name: "project_diagnostics",
        arguments: {},
      }),
    );
    expect(diagRes.ok).toBe(true);

    const launchRes = parseJsonText(
      await client.callTool({
        name: "game_launch",
        arguments: {
          resolution: { width: 320, height: 240 },
          startPaused: true,
        },
      }),
    );
    expect(launchRes.ok).toBe(true);
    expect(launchRes.paused).toBe(true);

    // Verify override.cfg stays absent while game runs.
    await expect(fs.access(path.join(proj.dir, "override.cfg"))).rejects.toThrow();

    const shotCall = await client.callTool({
      name: "game_screenshot",
      arguments: { maxWidth: 320 },
    });
    const shotBlocks = shotCall.content as Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
    expect(shotBlocks[0]?.type).toBe("image");
    expect(shotBlocks[0]?.mimeType).toBe("image/png");
    expect(hasPngHeader(shotBlocks[0]?.data ?? "")).toBe(true);
    const shotMeta = parseJsonText(shotCall);
    expect(shotMeta.width).toBeGreaterThan(0);

    const stepCall = await client.callTool({
      name: "game_step",
      arguments: {
        actions: [{ type: "click_control", target: "PlayBtn" }],
        frames: 4,
        capture: "filmstrip",
        filmstripFrames: 4,
      },
    });
    const stepBlocks = stepCall.content as Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
    expect(stepBlocks[0]?.type).toBe("image");
    expect(stepBlocks[0]?.mimeType).toBe("image/png");
    expect(hasPngHeader(stepBlocks[0]?.data ?? "")).toBe(true);
    const stepMeta = parseJsonText(stepCall);
    expect(stepMeta.ok).toBe(true);
    expect(stepMeta.paused).toBe(true);
    expect(stepMeta.framesAdvanced).toBeGreaterThanOrEqual(4);

    const evalRes = parseJsonText(
      await client.callTool({
        name: "game_eval",
        arguments: { code: "return get_tree().current_scene.clicks" },
      }),
    );
    expect(evalRes.ok).toBe(true);
    expect(evalRes.result).toBe(1);

    const liveInspect = parseJsonText(
      await client.callTool({
        name: "game_inspect",
        arguments: { includeControls: true, includePerformance: true },
      }),
    );
    expect(liveInspect).toHaveProperty("controls");
    expect(liveInspect).toHaveProperty("performance");

    // Unknown schema argument returns clean isError: true without crashing.
    const badSchema = await client.callTool({
      name: "game_logs",
      arguments: { unknownField: true },
    });
    expect(badSchema.isError).toBe(true);

    const logsRes = parseJsonText(
      await client.callTool({
        name: "game_logs",
        arguments: {},
      }),
    );
    const entries = logsRes.entries as Array<{ message: string }>;
    expect(entries.some((e) => e.message.includes("PLAY_CLICKED"))).toBe(true);

    const stopRes = parseJsonText(
      await client.callTool({
        name: "game_stop",
        arguments: {},
      }),
    );
    expect(stopRes.ok).toBe(true);
    await expect(fs.access(path.join(proj.dir, "override.cfg"))).rejects.toThrow();

    // Export the recorded session as a TAS fixture and replay it via MCP game_replay and CLI `replay`.
    const exportRes = parseJsonText(
      await client.callTool({
        name: "game_replay",
        arguments: {
          mode: "export",
          name: "e2e_play_button",
          fixturePath: "fixtures/play.json",
          maxDiffRatio: 0.05,
        },
      }),
    );
    expect(exportRes.ok).toBe(true);
    expect(exportRes.fixturePath).toBe("fixtures/play.json");
    expect((exportRes.savedBaselines as string[]).length).toBeGreaterThanOrEqual(1);

    const replayRes = parseJsonText(
      await client.callTool({
        name: "game_replay",
        arguments: {
          mode: "run",
          fixturePath: "fixtures/play.json",
        },
      }),
    );
    expect(replayRes.ok).toBe(true);
    expect(replayRes.passedSteps).toBe(replayRes.totalSteps);

    const execFileAsync = promisify(execFile);
    const { stdout: cliReplayOut } = await execFileAsync(process.execPath, [
      CLI_PATH,
      "replay",
      path.join(proj.dir, "fixtures/play.json"),
      "--project",
      proj.dir,
      "--json",
    ]);
    const cliReplay = JSON.parse(cliReplayOut) as { ok: boolean; failedAssertions: number };
    expect(cliReplay.ok).toBe(true);
    expect(cliReplay.failedAssertions).toBe(0);

    // Failing fixture assertion exits CLI with code 1.
    const badFixturePath = path.join(proj.dir, "fixtures/bad.json");
    await fs.writeFile(
      badFixturePath,
      JSON.stringify({
        schemaVersion: 1,
        launch: { scene: "res://main.tscn", resolution: { width: 320, height: 240 }, startPaused: true },
        steps: [
          {
            step: { frames: 2, capture: "none" },
            assertions: [{ type: "eval", expression: "1 + 1", equals: 99 }],
          },
        ],
      }),
      "utf8",
    );
    await expect(
      execFileAsync(process.execPath, [CLI_PATH, "replay", badFixturePath, "--project", proj.dir, "--json"]),
    ).rejects.toMatchObject({ code: 1 });
  }, 60_000);

  it("disposes active game session and exits promptly on stdin EOF without game_stop", async () => {
    const proj = await createTempGodotProject({
      "main.tscn": '[gd_scene format=3]\n\n[node name="Root" type="Node2D"]\n',
    });
    cleanups.push(proj.cleanup);

    const { client, transport } = await connectE2eClient(proj.dir);
    const cliPid = transport.pid;
    expect(cliPid).toBeTypeOf("number");

    const launchRes = parseJsonText(
      await client.callTool({
        name: "game_launch",
        arguments: {
          scene: "res://main.tscn",
          resolution: { width: 320, height: 240 },
          startPaused: true,
        },
      }),
    );
    expect(launchRes.ok).toBe(true);
    expect(launchRes.scene).toBe("res://main.tscn");
    const godotPid = launchRes.pid as number;
    expect(godotPid).toBeTypeOf("number");

    // Closing the transport closes stdin without calling game_stop or sending SIGTERM first;
    // StdioClientTransport waits 2000ms before escalating to SIGTERM, so <1500ms proves EOF cleanup.
    const t0 = Date.now();
    await client.close();
    const closeMs = Date.now() - t0;

    expect(closeMs).toBeLessThan(1500);
    const waitExited = async (pid: number) => {
      const deadline = Date.now() + 500;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch {
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(() => process.kill(pid, 0)).toThrow();
    };
    await waitExited(cliPid!);
    await waitExited(godotPid);
    await expect(fs.access(path.join(proj.dir, "override.cfg"))).rejects.toThrow();
  }, 30_000);

  it("runs godot-mcp doctor --json and reports healthy environment or non-zero on bad project", async () => {
    const execFileAsync = promisify(execFile);
    const proj = await createTempGodotProject();
    cleanups.push(proj.cleanup);

    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, "doctor", "--json", "--project", proj.dir]);
    const report = JSON.parse(stdout) as {
      ok: boolean;
      node: { ok: boolean };
      godot: { found: boolean; version?: string };
      project: { found: boolean; projectPath?: string };
    };
    expect(report.ok).toBe(true);
    expect(report.node.ok).toBe(true);
    expect(report.godot.found).toBe(true);
    expect(report.project.found).toBe(true);
    expect(report.project.projectPath).toBe(proj.dir);

    await expect(
      execFileAsync(process.execPath, [CLI_PATH, "doctor", "--json", "--project", path.join(proj.dir, "missing")]),
    ).rejects.toMatchObject({ code: 1 });
  }, 15_000);
});
