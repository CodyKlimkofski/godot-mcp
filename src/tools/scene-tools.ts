import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  inspectScene,
  patchScene,
  runHeadlessScript,
} from "../scene/scene-service.js";
import { jsonResult, runTool, type ToolContext } from "./project-tools.js";

const scenePatchOpSchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("create_scene"),
      rootType: z.string().min(1),
      rootName: z.string().min(1).optional(),
      scriptPath: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("add_node"),
      parentPath: z.string().min(1),
      name: z.string().min(1),
      type: z.string().min(1),
      properties: z.record(z.string(), z.unknown()).optional(),
      scriptPath: z.string().min(1).optional(),
      groups: z.array(z.string()).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("modify_node"),
      nodePath: z.string().min(1),
      properties: z.record(z.string(), z.unknown()).optional(),
      scriptPath: z.string().min(1).nullable().optional(),
      groups: z.array(z.string()).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("remove_node"),
      nodePath: z.string().min(1),
    })
    .strict(),
  z
    .object({
      op: z.literal("reparent_node"),
      nodePath: z.string().min(1),
      newParentPath: z.string().min(1),
      newName: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("connect_signal"),
      fromPath: z.string().min(1),
      signal: z.string().min(1),
      toPath: z.string().min(1),
      method: z.string().min(1),
      flags: z.number().int().optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("disconnect_signal"),
      fromPath: z.string().min(1),
      signal: z.string().min(1),
      toPath: z.string().min(1),
      method: z.string().min(1),
    })
    .strict(),
  z
    .object({
      op: z.literal("add_collision_shape"),
      parentPath: z.string().min(1),
      name: z.string().min(1).optional(),
      shapeType: z.string().min(1),
      shapeParams: z.record(z.string(), z.unknown()).optional(),
      properties: z.record(z.string(), z.unknown()).optional(),
    })
    .strict(),
]);

export function registerSceneTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "scene_inspect",
    {
      description:
        "Inspect a .tscn/.scn/.tres scene structure: node hierarchy, scripts, non-default properties, groups, signal connections, and external resources.",
      inputSchema: z
        .object({
          projectPath: z.string().min(1).optional(),
          scenePath: z.string().min(1),
          maxDepth: z.number().int().min(0).optional(),
        })
        .strict(),
    },
    (args) =>
      runTool(async () => {
        const [godot, projectPath] = await Promise.all([
          ctx.getGodot(),
          ctx.resolveProject(args.projectPath),
        ]);
        return jsonResult(await inspectScene(godot, projectPath, args.scenePath, args.maxDepth));
      }),
  );

  server.registerTool(
    "scene_patch",
    {
      description:
        "Apply batched atomic scene operations (create_scene, add_node, modify_node, remove_node, reparent_node, connect_signal, disconnect_signal, add_collision_shape) in one headless Godot run.",
      inputSchema: z
        .object({
          projectPath: z.string().min(1).optional(),
          scenePath: z.string().min(1),
          ops: z.array(scenePatchOpSchema).min(1),
        })
        .strict(),
    },
    (args) =>
      runTool(async () => {
        const [godot, projectPath] = await Promise.all([
          ctx.getGodot(),
          ctx.resolveProject(args.projectPath),
        ]);
        return jsonResult(await patchScene(godot, projectPath, args.scenePath, args.ops));
      }),
  );

  server.registerTool(
    "run_headless_script",
    {
      description:
        "Execute a GDScript body inside func run(tree: SceneTree) headlessly against the project for procedural asset/scene generation.",
      inputSchema: z
        .object({
          projectPath: z.string().min(1).optional(),
          code: z.string().min(1),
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
        return jsonResult(await runHeadlessScript(godot, projectPath, args.code, args.timeoutMs));
      }),
  );
}
