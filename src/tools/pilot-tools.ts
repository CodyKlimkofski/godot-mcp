import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { jsonResult, runTool, type ToolContext } from "./project-tools.js";

const pointSchema = z.object({ x: z.number(), y: z.number() }).strict();

const pilotActionSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("key"),
      keycode: z.string().min(1),
      state: z.enum(["tap", "press", "release"]).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("mouse_button"),
      button: z.enum(["left", "right", "middle"]).optional(),
      position: pointSchema,
      state: z.enum(["click", "press", "release"]).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("mouse_move"),
      position: pointSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("action"),
      name: z.string().min(1),
      state: z.enum(["tap", "press", "release", "hold"]).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("text"),
      text: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("click_control"),
      target: z.string().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("wait"),
      frames: z.number().int().positive().optional(),
      durationMs: z.number().positive().optional(),
    })
    .strict(),
]);

const untilSchema = z
  .object({
    expression: z.string().min(1).optional(),
    onNewError: z.boolean().optional(),
    uiNodeVisible: z.string().min(1).optional(),
    timeoutMs: z.number().int().positive().optional(),
  })
  .strict();

export function registerPilotTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "game_launch",
    {
      description:
        "Launch the Godot game window with zero-footprint transient pilot injection, optionally frozen on frame 1 (startPaused).",
      inputSchema: z
        .object({
          projectPath: z.string().min(1).optional(),
          scene: z.string().min(1).optional(),
          resolution: z
            .object({
              width: z.number().int().positive(),
              height: z.number().int().positive(),
            })
            .strict()
            .optional(),
          position: z
            .object({
              x: z.number().int(),
              y: z.number().int(),
            })
            .strict()
            .optional(),
          startPaused: z.boolean().optional(),
          timeoutMs: z.number().int().positive().optional(),
        })
        .strict(),
    },
    (args) =>
      runTool(async () => {
        const [godot, projectPath] = await Promise.all([
          ctx.getGodot(),
          ctx.resolveProject(args.projectPath),
        ]);
        return jsonResult(
          await ctx.session.launch(godot, {
            projectPath,
            scene: args.scene,
            resolution: args.resolution,
            position: args.position,
            startPaused: args.startPaused,
            timeoutMs: args.timeoutMs,
          }),
        );
      }),
  );

  server.registerTool(
    "game_step",
    {
      description:
        "Unfreeze and advance simulation frames/duration with optional input actions, until trigger, final or filmstrip PNG capture, and auto-freeze.",
      inputSchema: z
        .object({
          actions: z.array(pilotActionSchema).optional(),
          durationMs: z.number().positive().optional(),
          frames: z.number().int().positive().optional(),
          timeScale: z.number().positive().optional(),
          until: untilSchema.optional(),
          capture: z.enum(["final", "filmstrip", "none"]).optional(),
          filmstripFrames: z.number().int().min(1).max(9).optional(),
          freezeAfter: z.boolean().optional(),
          timeoutMs: z.number().int().positive().optional(),
        })
        .strict(),
    },
    (args) =>
      runTool(async () => {
        const { imageBase64, ...meta } = await ctx.session.step(args);
        const content: CallToolResult["content"] = [];
        if (args.capture !== "none" && imageBase64) {
          content.push({ type: "image", data: imageBase64, mimeType: "image/png" });
        }
        content.push({ type: "text", text: JSON.stringify(meta, null, 2) });
        return { content };
      }),
  );

  server.registerTool(
    "game_screenshot",
    {
      description: "Capture the current game viewport as a PNG image without advancing simulation ticks.",
      inputSchema: z
        .object({
          maxWidth: z.number().int().positive().optional(),
        })
        .strict(),
    },
    (args) =>
      runTool(async () => {
        const shot = await ctx.session.screenshot(args.maxWidth);
        return {
          content: [
            { type: "image", data: shot.base64, mimeType: "image/png" },
            { type: "text", text: JSON.stringify({ width: shot.width, height: shot.height }, null, 2) },
          ],
        };
      }),
  );

  server.registerTool(
    "game_inspect",
    {
      description:
        "Inspect the live SceneTree nodes, visible Control rects/text/disabled states, and Performance monitors.",
      inputSchema: z
        .object({
          rootPath: z.string().min(1).optional(),
          maxDepth: z.number().int().min(0).optional(),
          includeControls: z.boolean().optional(),
          includePerformance: z.boolean().optional(),
        })
        .strict(),
    },
    (args) => runTool(async () => jsonResult(await ctx.session.inspect(args))),
  );

  server.registerTool(
    "game_eval",
    {
      description:
        "Evaluate a GDScript expression or statement block against the live SceneTree and return the result and diagnostics.",
      inputSchema: z
        .object({
          code: z.string().min(1),
          timeoutMs: z.number().int().positive().optional(),
        })
        .strict(),
    },
    (args) => runTool(async () => jsonResult(await ctx.session.eval(args.code, args.timeoutMs))),
  );

  server.registerTool(
    "game_logs",
    {
      description:
        "Read and optionally clear buffered structured error/log/stderr diagnostics from the running or last game session.",
      inputSchema: z
        .object({
          clear: z.boolean().optional(),
          sinceSeq: z.number().int().min(0).optional(),
          kinds: z.array(z.enum(["log", "error"])).optional(),
        })
        .strict(),
    },
    (args) => runTool(() => jsonResult(ctx.session.getLogs(args))),
  );

  server.registerTool(
    "game_stop",
    {
      description: "Stop the active Godot game session cleanly, verify override.cfg cleanup, and return final diagnostics.",
      inputSchema: z.object({}).strict(),
    },
    () => runTool(async () => jsonResult(await ctx.session.stop())),
  );
}
