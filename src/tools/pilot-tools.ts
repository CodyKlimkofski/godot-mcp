import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  diagnosticItemOutputSchema,
  jsonResult,
  projectPathParamSchema,
  runTool,
  type ToolContext,
} from "./project-tools.js";

const pointSchema = z
  .object({
    x: z.number().describe("Horizontal coordinate in window/viewport pixels."),
    y: z.number().describe("Vertical coordinate in window/viewport pixels."),
  })
  .strict()
  .describe("2D pixel coordinate.");

const pilotActionSchema = z
  .discriminatedUnion("type", [
    z
      .object({
        type: z.literal("key").describe("Synthesize a keyboard key event."),
        keycode: z.string().min(1).describe("Godot key name (for example 'W', 'SPACE', 'ENTER', 'ESCAPE', or 'K')."),
        state: z
          .enum(["tap", "press", "release"])
          .optional()
          .describe("'tap' (default) presses and auto-releases on the next frame; 'press' holds until released; 'release' releases a held key."),
      })
      .strict(),
    z
      .object({
        type: z.literal("mouse_button").describe("Move the pointer to position and synthesize a mouse button event."),
        button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button to press. Defaults to 'left'."),
        position: pointSchema.describe("Target viewport pixel position for the mouse click."),
        state: z
          .enum(["click", "press", "release"])
          .optional()
          .describe("'click' (default) presses and auto-releases; 'press' holds down; 'release' releases."),
      })
      .strict(),
    z
      .object({
        type: z.literal("mouse_move").describe("Synthesize an InputEventMouseMotion to position."),
        position: pointSchema.describe("Target viewport pixel position."),
      })
      .strict(),
    z
      .object({
        type: z.literal("action").describe("Trigger a Godot InputMap action by name."),
        name: z.string().min(1).describe("InputMap action name defined in project.godot (for example 'move_right' or 'jump')."),
        state: z
          .enum(["tap", "press", "release", "hold"])
          .optional()
          .describe("'tap' (default) presses for 1 frame; 'hold' stays pressed for the entire game_step duration then auto-releases; 'press'/'release' persist across steps."),
      })
      .strict(),
    z
      .object({
        type: z.literal("text").describe("Type Unicode text characters into the currently focused Control (for example a LineEdit or TextEdit)."),
        text: z.string().describe("Exact string to type character by character."),
      })
      .strict(),
    z
      .object({
        type: z.literal("click_control").describe("Locate a visible Control by node name, NodePath, or button text and click its screen-transformed center (handles canvas_items stretch scaling)."),
        target: z.string().min(1).describe("Visible Control node name, NodePath, or displayed text label (for example 'StartButton' or 'Play')."),
      })
      .strict(),
    z
      .object({
        type: z.literal("wait").describe("Advance simulation frames or milliseconds between actions within the same game_step call."),
        frames: z.number().int().positive().optional().describe("Number of simulation frames to wait before dispatching subsequent actions."),
        durationMs: z.number().positive().optional().describe("Wall-clock milliseconds to wait before dispatching subsequent actions."),
      })
      .strict(),
  ])
  .describe("Synthetic input or wait action executed during game_step.");

const untilSchema = z
  .object({
    expression: z
      .string()
      .min(1)
      .optional()
      .describe("GDScript expression or block evaluated with `tree: SceneTree` each frame; stepping stops early with stoppedBy='until_expression' as soon as it returns a truthy value."),
    onNewError: z
      .boolean()
      .optional()
      .describe("When true, stops stepping early with stoppedBy='until_error' on the first new runtime error captured by Godot's Logger (Godot >= 4.5)."),
    uiNodeVisible: z
      .string()
      .min(1)
      .optional()
      .describe("Node name or NodePath of a CanvasItem; stops early with stoppedBy='until_ui_visible' once it is visible in tree."),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Upper bound in milliseconds when waiting on an until condition; stops with stoppedBy='timeout' if elapsed first (defaults to 5000 when neither frames nor durationMs is set)."),
  })
  .strict()
  .describe("Early-stop trigger checked every frame during game_step.");

const gameLaunchOutputSchema = z.object({
  ok: z.boolean().describe("True when Godot booted cleanly and the pilot control bridge connected; false on startup crash or timeout."),
  pid: z.number().int().optional().describe("OS process ID of the launched Godot instance."),
  godotVersion: z.string().optional().describe("Running Godot version reported by the game."),
  paused: z.boolean().describe("True when simulation ticks are currently frozen via non-clobbering autopause."),
  scene: z.string().optional().describe("Active res:// scene path loaded at boot."),
  diagnostics: z.array(diagnosticItemOutputSchema).describe("Startup errors, parse failures, or log entries captured during launch."),
});

const gameStepOutputSchema = z.object({
  ok: z.boolean().describe("True when the step completed without bridge or action errors."),
  framesAdvanced: z.number().int().describe("Total simulation frames stepped during this call."),
  elapsedMs: z.number().describe("Elapsed wall-clock milliseconds for the step."),
  stoppedBy: z
    .string()
    .describe("Reason stepping ended: 'completed', 'until_expression', 'until_error', 'until_ui_visible', or 'timeout'."),
  paused: z.boolean().describe("True if the simulation is frozen after the step (controlled by freezeAfter)."),
  width: z.number().int().optional().describe("Captured PNG image width in pixels when capture is 'final' or 'filmstrip'."),
  height: z.number().int().optional().describe("Captured PNG image height in pixels when capture is 'final' or 'filmstrip'."),
  diagnostics: z.array(diagnosticItemOutputSchema).describe("New runtime errors and logs emitted during this step."),
});

const gameScreenshotOutputSchema = z.object({
  width: z.number().int().describe("Captured PNG viewport width in pixels."),
  height: z.number().int().describe("Captured PNG viewport height in pixels."),
});

const gameInspectOutputSchema = z.object({
  scene: z.string().optional().describe("File path of the active current_scene."),
  paused: z.boolean().optional().describe("True when world ticks are frozen by the MCP autopause layer."),
  treePaused: z.boolean().optional().describe("Value of Godot's get_tree().paused."),
  viewport: z
    .object({
      width: z.number().describe("Logical viewport width."),
      height: z.number().describe("Logical viewport height."),
      windowWidth: z.number().describe("OS window width in pixels."),
      windowHeight: z.number().describe("OS window height in pixels."),
    })
    .optional()
    .describe("Active viewport and OS window dimensions."),
  root: z.record(z.string(), z.unknown()).optional().describe("Serialized SceneTree hierarchy starting from rootPath up to maxDepth."),
  controls: z
    .array(
      z.object({
        name: z.string().describe("Control node name."),
        type: z.string().describe("Control class name."),
        path: z.string().describe("NodePath relative to rootPath."),
        visible: z.boolean().describe("Visibility in tree."),
        rect: z
          .object({
            x: z.number().describe("Left edge in screen pixels."),
            y: z.number().describe("Top edge in screen pixels."),
            w: z.number().describe("Width in screen pixels."),
            h: z.number().describe("Height in screen pixels."),
          })
          .describe("Screen-transformed bounding rectangle."),
        center: pointSchema.describe("Center point in screen pixels."),
        text: z.string().optional().describe("Displayed text if the Control has a text property."),
        disabled: z.boolean().optional().describe("Disabled state for BaseButton/Control widgets."),
      }),
    )
    .optional()
    .describe("Visible UI Control metadata when includeControls is true."),
  performance: z
    .object({
      fps: z.number().describe("Frames per second."),
      processTimeSec: z.number().describe("Process frame duration in seconds."),
      physicsTimeSec: z.number().describe("Physics tick duration in seconds."),
      staticMemoryBytes: z.number().describe("Static engine memory usage in bytes."),
      objectCount: z.number().describe("Active Godot Object count."),
      nodeCount: z.number().describe("Active SceneTree Node count."),
      drawCalls: z.number().describe("Render draw calls in the latest frame."),
    })
    .optional()
    .describe("Godot Performance monitor snapshot when includePerformance is true."),
});

const gameEvalOutputSchema = z.object({
  ok: z.boolean().describe("True when the GDScript compiled and ran without throwing or timing out."),
  result: z.unknown().describe("JSON-serialized return value from `return ...` (or null if none)."),
  diagnostics: z.array(diagnosticItemOutputSchema).describe("Compile or runtime diagnostics emitted during evaluation."),
});

const gameLogsOutputSchema = z.object({
  entries: z.array(diagnosticItemOutputSchema).describe("Buffered structured log and error entries matching the filter."),
  dropped: z.number().int().describe("Count of older ring-buffer entries dropped if buffer capacity was exceeded."),
});

const gameStopOutputSchema = z.object({
  ok: z.boolean().describe("True when the game process exited cleanly and transient files were verified removed."),
  exitCode: z.number().int().nullable().describe("Process exit code of the terminated Godot instance, or null if killed by signal."),
  diagnostics: z.array(diagnosticItemOutputSchema).describe("Final collected diagnostics from the session."),
});

export function registerPilotTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "game_launch",
    {
      title: "Launch Live Godot Game Session",
      description:
        "Start a live Godot game window connected to an automated playtest control bridge (temporarily injects a pilot autoload via a self-restoring override.cfg without modifying res://addons/ or leaving files behind). Only one active session runs at a time; launching a new session stops any previous one. Set startPaused=true to freeze simulation ticks on frame 1 (without modifying get_tree().paused) so you can inspect or step deterministically with game_step, game_screenshot, game_inspect, and game_eval. Call game_stop when finished.",
      inputSchema: z
        .object({
          projectPath: projectPathParamSchema,
          scene: z
            .string()
            .min(1)
            .optional()
            .describe("Optional res:// scene path to run instead of the main_scene configured in project.godot."),
          resolution: z
            .object({
              width: z.number().int().positive().describe("Window width in pixels."),
              height: z.number().int().positive().describe("Window height in pixels."),
            })
            .strict()
            .optional()
            .describe("Override initial game window size in pixels (defaults to project.godot display settings)."),
          position: z
            .object({
              x: z.number().int().describe("Window horizontal screen position in pixels."),
              y: z.number().int().describe("Window vertical screen position in pixels."),
            })
            .strict()
            .optional()
            .describe("Optional initial window screen coordinates."),
          startPaused: z
            .boolean()
            .optional()
            .describe("When true, freezes current_scene processing and PhysicsServer2D/3D on frame 1 without setting get_tree().paused. Defaults to false."),
          timeoutMs: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Maximum milliseconds to wait for Godot to boot and connect before failing fast. Defaults to 15000."),
        })
        .strict(),
      outputSchema: gameLaunchOutputSchema,
      annotations: {
        title: "Launch Live Godot Game Session",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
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
      title: "Step Live Godot Simulation with Input & Capture",
      description:
        "Requires an active session started via game_launch. Unfreezes world ticks, dispatches synthetic input actions (keys, mouse, InputMap actions, text, click_control, waits), advances simulation by frames and/or durationMs while checking optional `until` early-stop triggers, captures a PNG ('final' single frame, 'filmstrip' 2D contact sheet, or 'none'), and re-freezes when freezeAfter=true. Returns an image content block (unless capture='none') plus structured metadata and new diagnostics. Prefer game_screenshot to capture the viewport without advancing ticks.",
      inputSchema: z
        .object({
          actions: z
            .array(pilotActionSchema)
            .optional()
            .describe("Ordered list of synthetic input or wait actions executed during the step."),
          durationMs: z
            .number()
            .positive()
            .optional()
            .describe("Wall-clock milliseconds to advance the simulation (can be combined with frames or until)."),
          frames: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Number of simulation frames to advance. Defaults to 1 when neither frames, durationMs, nor until is specified."),
          timeScale: z
            .number()
            .positive()
            .optional()
            .describe("Temporary Engine.time_scale multiplier applied during this step (for example 2.0 for 2x speed), automatically restored afterward."),
          until: untilSchema.optional(),
          capture: z
            .enum(["final", "filmstrip", "none"])
            .optional()
            .describe("'final' (default) returns the ending viewport PNG; 'filmstrip' composites sampled frames into one PNG grid; 'none' skips PNG capture."),
          filmstripFrames: z
            .number()
            .int()
            .min(1)
            .max(9)
            .optional()
            .describe("Number of frames (1–9, default 4) sampled into the contact sheet when capture='filmstrip'."),
          freezeAfter: z
            .boolean()
            .optional()
            .describe("When true (default), freezes world ticks immediately after the step completes without modifying get_tree().paused."),
          timeoutMs: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Bridge RPC timeout in milliseconds before aborting a hung step. Defaults to max(10000, durationMs + 5000)."),
        })
        .strict(),
      outputSchema: gameStepOutputSchema,
      annotations: {
        title: "Step Live Godot Simulation with Input & Capture",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args) =>
      runTool(async () => {
        const { imageBase64, ...meta } = await ctx.session.step(args);
        const content: CallToolResult["content"] = [];
        if (args.capture !== "none" && imageBase64) {
          content.push({ type: "image", data: imageBase64, mimeType: "image/png" });
        }
        content.push({ type: "text", text: JSON.stringify(meta, null, 2) });
        return {
          content,
          structuredContent: meta as Record<string, unknown>,
        };
      }),
  );

  server.registerTool(
    "game_screenshot",
    {
      title: "Capture Live Game Viewport Screenshot",
      description:
        "Read-only PNG snapshot of the active game viewport without advancing simulation ticks or changing pause state. Requires an active session started via game_launch; returns an image/png content block plus `{ width, height }` metadata. Use game_step instead when you want to advance frames, send input, or capture a multi-frame filmstrip.",
      inputSchema: z
        .object({
          maxWidth: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Optional maximum pixel width; downscales proportionally using bilinear filtering when the viewport is wider than maxWidth."),
        })
        .strict(),
      outputSchema: gameScreenshotOutputSchema,
      annotations: {
        title: "Capture Live Game Viewport Screenshot",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) =>
      runTool(async () => {
        const shot = await ctx.session.screenshot(args.maxWidth);
        const meta = { width: shot.width, height: shot.height };
        return {
          content: [
            { type: "image", data: shot.base64, mimeType: "image/png" },
            { type: "text", text: JSON.stringify(meta, null, 2) },
          ],
          structuredContent: meta,
        };
      }),
  );

  server.registerTool(
    "game_inspect",
    {
      title: "Inspect Live Running SceneTree & UI",
      description:
        "Read-only snapshot of the live running game's SceneTree hierarchy, visible Control bounding rects/text/disabled states (useful before calling game_step click_control), and Godot Performance monitors. Requires an active session started via game_launch; prefer scene_inspect to read saved .tscn files on disk without running the game.",
      inputSchema: z
        .object({
          rootPath: z
            .string()
            .min(1)
            .optional()
            .describe("NodePath relative to current_scene (or SceneTree root) to start traversal from. Omit or pass '.' for current_scene."),
          maxDepth: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe("Maximum child tree depth to include (0 returns only rootPath). Defaults to 6."),
          includeControls: z
            .boolean()
            .optional()
            .describe("When true (default), includes screen-space rects, centers, text, and disabled state for all visible Control nodes."),
          includePerformance: z
            .boolean()
            .optional()
            .describe("When true (default), includes FPS, process/physics frame times, memory, object/node counts, and draw calls."),
        })
        .strict(),
      outputSchema: gameInspectOutputSchema,
      annotations: {
        title: "Inspect Live Running SceneTree & UI",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => runTool(async () => jsonResult(await ctx.session.inspect(args))),
  );

  server.registerTool(
    "game_eval",
    {
      title: "Evaluate GDScript Against Live Game",
      description:
        "Execute an arbitrary GDScript expression or statement block (including `await`) inside the live running game's SceneTree, returning the JSON-serialized result and any new diagnostics. Requires an active session started via game_launch. WARNING: Code runs with full live-engine privileges and can mutate game state, scenes, or files; prefer game_inspect for read-only tree queries and run_headless_script for offline batch work without a game window. Rejects with a timeout error if execution exceeds timeoutMs (call game_stop if an infinite loop hangs Godot).",
      inputSchema: z
        .object({
          code: z
            .string()
            .min(1)
            .describe("GDScript expression or multi-line statement block with `get_tree()` and `tree` in scope. Use `return <expr>` to return a JSON-serializable value."),
          timeoutMs: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Maximum milliseconds to wait for evaluation before timing out. Defaults to 5000."),
        })
        .strict(),
      outputSchema: gameEvalOutputSchema,
      annotations: {
        title: "Evaluate GDScript Against Live Game",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    (args) => runTool(async () => jsonResult(await ctx.session.eval(args.code, args.timeoutMs))),
  );

  server.registerTool(
    "game_logs",
    {
      title: "Read or Clear Game Session Diagnostics",
      description:
        "Read buffered structured errors (with ScriptBacktrace on Godot >= 4.5), logs, and stderr diagnostics from the active or most recently stopped game session. Call before game_stop for mid-run inspection or after game_stop to review final logs. CAUTION: Setting clear=true permanently erases buffered logs and stderr for the current session.",
      inputSchema: z
        .object({
          clear: z
            .boolean()
            .optional()
            .describe("When true, clears the buffered logs and stderr after reading (destructive for subsequent game_logs reads). Defaults to false."),
          sinceSeq: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe("Only return logger entries with sequence number strictly greater than sinceSeq (use the highest `seq` from a prior call for incremental polling)."),
          kinds: z
            .array(z.enum(["log", "error"]))
            .optional()
            .describe("Filter entries by kind ('error' for errors/warnings, 'log' for print output). Omit to return both."),
        })
        .strict(),
      outputSchema: gameLogsOutputSchema,
      annotations: {
        title: "Read or Clear Game Session Diagnostics",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args) => runTool(() => jsonResult(ctx.session.getLogs(args))),
  );

  server.registerTool(
    "game_stop",
    {
      title: "Stop Live Godot Game Session",
      description:
        "Gracefully terminate the active Godot game session (escalating to force-kill if hung), verify transient override.cfg cleanup, and return final exitCode and session diagnostics. Call this after finishing game_screenshot, game_inspect, game_step, or game_eval work — or to recover after a game_eval timeout. Calling game_stop when no session is running succeeds cleanly as a no-op with empty diagnostics.",
      inputSchema: z.object({}).strict(),
      outputSchema: gameStopOutputSchema,
      annotations: {
        title: "Stop Live Godot Game Session",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    () => runTool(async () => jsonResult(await ctx.session.stop())),
  );
}
