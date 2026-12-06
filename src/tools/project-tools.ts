import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { GodotDocsCache } from "../godot/docs-cache.js";
import { getProjectInfo, runProjectDiagnostics } from "../godot/project.js";
import { patchProjectSettings } from "../scene/scene-service.js";
import type { GameSessionManager } from "../pilot/session-manager.js";
import type { GodotBinaryInfo } from "../types.js";

export interface ToolContext {
  getGodot: () => Promise<GodotBinaryInfo>;
  resolveProject: (projectPath?: string) => Promise<string>;
  docsCache: GodotDocsCache;
  session: GameSessionManager;
}

export function jsonResult(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

export function runTool(fn: () => Promise<CallToolResult> | CallToolResult): Promise<CallToolResult> {
  return Promise.resolve()
    .then(fn)
    .catch((err) => ({
      content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      isError: true,
    }));
}

const inputEventSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("key"),
      keycode: z.string().min(1),
      physical: z.boolean().optional(),
      shift: z.boolean().optional(),
      ctrl: z.boolean().optional(),
      alt: z.boolean().optional(),
      meta: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("mouse_button"),
      button: z
        .union([
          z.enum(["left", "right", "middle", "wheel_up", "wheel_down", "xbutton1", "xbutton2"]),
          z.number().int(),
        ])
        .optional(),
      doubleClick: z.boolean().optional(),
      shift: z.boolean().optional(),
      ctrl: z.boolean().optional(),
      alt: z.boolean().optional(),
      meta: z.boolean().optional(),
    })
    .strict(),
]);

export function registerProjectTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "project_info",
    {
      description:
        "Inspect project.godot metadata, Godot version, resolved main scene, viewport, renderer, autoloads, InputMap actions, and .tscn/.gd inventory.",
      inputSchema: z.object({ projectPath: z.string().min(1).optional() }).strict(),
    },
    (args) =>
      runTool(async () => {
        const [godot, projectPath] = await Promise.all([
          ctx.getGodot(),
          ctx.resolveProject(args.projectPath),
        ]);
        return jsonResult(await getProjectInfo(godot, projectPath));
      }),
  );

  server.registerTool(
    "godot_api_docs",
    {
      description:
        "Look up cached Godot ClassDB API docs (methods, properties, signals, constants) for the active local Godot version.",
      inputSchema: z
        .object({
          className: z.string().min(1).optional(),
          member: z.string().min(1).optional(),
          search: z.string().min(1).optional(),
        })
        .strict(),
    },
    (args) =>
      runTool(async () => {
        if (!args.className && !args.member && !args.search) {
          throw new Error("Provide at least one of className, member, or search");
        }
        const godot = await ctx.getGodot();
        return jsonResult(await ctx.docsCache.lookup(godot, args));
      }),
  );

  server.registerTool(
    "project_diagnostics",
    {
      description:
        "Validate GDScript files and scenes via headless Godot, optionally running --import first, and return structured diagnostics.",
      inputSchema: z
        .object({
          projectPath: z.string().min(1).optional(),
          runImport: z.boolean().optional(),
          scriptsOnly: z.boolean().optional(),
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
          await runProjectDiagnostics(godot, projectPath, {
            runImport: args.runImport,
            scriptsOnly: args.scriptsOnly,
          }),
        );
      }),
  );

  server.registerTool(
    "project_settings_patch",
    {
      description:
        "Patch project.godot keys, autoloads (*res://...), and InputMap actions (Key / MouseButton) using Godot ConfigFile.",
      inputSchema: z
        .object({
          projectPath: z.string().min(1).optional(),
          set: z.record(z.string(), z.unknown()).optional(),
          autoloads: z
            .record(
              z.string(),
              z.union([
                z.string().min(1),
                z.object({ path: z.string().min(1), singleton: z.boolean().optional() }).strict(),
                z.null(),
              ]),
            )
            .optional(),
          inputActions: z
            .record(
              z.string(),
              z.union([
                z.array(inputEventSchema),
                z
                  .object({
                    deadzone: z.number().optional(),
                    events: z.array(inputEventSchema),
                  })
                  .strict(),
                z.null(),
              ]),
            )
            .optional(),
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
          await patchProjectSettings(godot, projectPath, {
            set: args.set,
            autoloads: args.autoloads,
            inputActions: args.inputActions,
          }),
        );
      }),
  );
}
