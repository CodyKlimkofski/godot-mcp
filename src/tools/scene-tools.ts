import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  inspectScene,
  patchScene,
  runHeadlessScript,
} from "../scene/scene-service.js";
import {
  diagnosticItemOutputSchema,
  jsonResult,
  projectPathParamSchema,
  runTool,
  type ToolContext,
} from "./project-tools.js";

const scenePatchOpSchema = z
  .discriminatedUnion("op", [
    z
      .object({
        op: z.literal("create_scene").describe("Create a new PackedScene root (replaces any existing scene in memory before saving)."),
        rootType: z.string().min(1).describe("Godot Node class name for the scene root (for example 'Node2D', 'Node3D', or 'Control')."),
        rootName: z.string().min(1).optional().describe("Name of the root node. Defaults to rootType."),
        scriptPath: z.string().min(1).optional().describe("Optional res:// path to a GDScript file to attach to the root node."),
      })
      .strict(),
    z
      .object({
        op: z.literal("add_node").describe("Instantiate a child node under parentPath. Fails if a sibling with the same name already exists."),
        parentPath: z.string().min(1).describe("NodePath relative to scene root (use '.' for root, or 'Parent/Child')."),
        name: z.string().min(1).describe("Unique name for the new child node."),
        type: z.string().min(1).describe("Godot Node class name to instantiate (for example 'Button', 'CharacterBody3D', 'Camera3D')."),
        properties: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Property map coerced to Godot Variants (supports Vector2 {x,y}, Vector3 {x,y,z}, Rect2 {x,y,w,h}, Color '#rrggbbaa', and res:// resource paths)."),
        scriptPath: z.string().min(1).optional().describe("Optional res:// path to attach a GDScript to the new node."),
        groups: z.array(z.string()).optional().describe("Optional list of Godot scene groups to add the node to."),
      })
      .strict(),
    z
      .object({
        op: z.literal("modify_node").describe("Update properties, attached script, or groups on an existing node."),
        nodePath: z.string().min(1).describe("NodePath relative to scene root (use '.' for root)."),
        properties: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Property updates coerced to Godot Variants (Vector2/3, Rect2, Color, res:// resource paths, primitives)."),
        scriptPath: z
          .string()
          .min(1)
          .nullable()
          .optional()
          .describe("New res:// script path to attach, or null to detach the current script."),
        groups: z
          .array(z.string())
          .optional()
          .describe("Replaces the node's persistent scene groups with this list when provided."),
      })
      .strict(),
    z
      .object({
        op: z.literal("remove_node").describe("Remove an existing non-root node and its subtree from the scene."),
        nodePath: z.string().min(1).describe("NodePath of the node to delete (cannot be '.')."),
      })
      .strict(),
    z
      .object({
        op: z.literal("reparent_node").describe("Move an existing node under newParentPath while preserving subtree scene ownership."),
        nodePath: z.string().min(1).describe("Current NodePath of the node to move."),
        newParentPath: z.string().min(1).describe("Destination parent NodePath (use '.' for scene root)."),
        newName: z.string().min(1).optional().describe("Optional new node name after reparenting."),
      })
      .strict(),
    z
      .object({
        op: z.literal("connect_signal").describe("Persist a Godot signal connection between two nodes in the scene."),
        fromPath: z.string().min(1).describe("NodePath of the signal emitter node ('.' for root)."),
        signal: z.string().min(1).describe("Signal name on the emitter (for example 'pressed' or 'timeout')."),
        toPath: z.string().min(1).describe("NodePath of the target receiver node ('.' for root)."),
        method: z.string().min(1).describe("Method name on the target node to invoke when emitted."),
        flags: z.number().int().optional().describe("Optional Godot Object.ConnectFlags bitmask (defaults to CONNECT_PERSIST)."),
      })
      .strict(),
    z
      .object({
        op: z.literal("disconnect_signal").describe("Remove a persisted signal connection between two nodes."),
        fromPath: z.string().min(1).describe("NodePath of the signal emitter node."),
        signal: z.string().min(1).describe("Signal name to disconnect."),
        toPath: z.string().min(1).describe("NodePath of the target receiver node."),
        method: z.string().min(1).describe("Connected method name to remove."),
      })
      .strict(),
    z
      .object({
        op: z.literal("add_collision_shape").describe("Add a CollisionShape2D or CollisionShape3D child with an instantiated Shape2D/Shape3D resource."),
        parentPath: z.string().min(1).describe("Parent PhysicsBody or Area NodePath ('.' for root)."),
        name: z
          .string()
          .min(1)
          .optional()
          .describe("Unique node name for the collision shape. Defaults to 'CollisionShape2D' or 'CollisionShape3D' based on shapeType."),
        shapeType: z
          .string()
          .min(1)
          .describe("Godot Shape2D or Shape3D class name (for example 'RectangleShape2D', 'CircleShape2D', 'BoxShape3D', or 'CapsuleShape3D')."),
        shapeParams: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Properties applied to the Shape resource (for example { size: { x: 32, y: 48 } } or { radius: 0.4, height: 1.2 })."),
        properties: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Properties applied to the CollisionShape2D/3D node itself (for example position or disabled)."),
      })
      .strict(),
    z
      .object({
        op: z.literal("instance_scene").describe("Instance an existing .tscn/.scn prefab scene as a child under parentPath, preserving PackedScene link."),
        parentPath: z.string().min(1).describe("NodePath relative to scene root (use '.' for root, or 'Parent/Child')."),
        scenePath: z
          .string()
          .min(1)
          .describe("Project-relative or res:// path to the .tscn/.scn prefab scene to instance (cannot be the target scene itself)."),
        name: z
          .string()
          .min(1)
          .optional()
          .describe("Optional unique node name for the instanced root. Defaults to the prefab root's name."),
        properties: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Optional property overrides applied to the instanced root node (for example position or @export variables)."),
        groups: z.array(z.string()).optional().describe("Optional persistent scene groups to add to the instanced root node."),
        editableChildren: z
          .boolean()
          .optional()
          .describe("When true, enables editable children on the instance so subsequent modify_node ops can override properties on its internal child nodes."),
      })
      .strict(),
  ])
  .describe("Single atomic scene operation executed in order inside a scene_patch batch.");

const sceneInspectNodeOutputSchema = z.object({
  name: z.string().describe("Node or resource name."),
  type: z.string().describe("Godot class name."),
  path: z.string().describe("NodePath relative to scene root ('.' for root)."),
  script: z.string().optional().describe("Attached res:// script path if present."),
  groups: z.array(z.string()).describe("Persistent Godot groups assigned to this node."),
  properties: z.record(z.string(), z.unknown()).describe("Non-default serialized properties on the node or resource."),
  sceneFilePath: z.string().optional().describe("Source res:// scene path if this node is an instanced sub-scene."),
  children: z.array(z.record(z.string(), z.unknown())).describe("Recursive child node entries up to maxDepth."),
});

const sceneInspectOutputSchema = z.object({
  scenePath: z.string().describe("Normalized res:// path of the inspected scene or resource."),
  root: sceneInspectNodeOutputSchema.describe("Root node hierarchy (or top-level resource for .tres files)."),
  connections: z
    .array(
      z.object({
        from: z.string().describe("Emitter NodePath."),
        signal: z.string().describe("Signal name."),
        to: z.string().describe("Receiver NodePath."),
        method: z.string().describe("Target method name."),
        flags: z.number().int().describe("Godot connection flags bitmask."),
      }),
    )
    .describe("Persisted signal connections defined in the scene."),
  extResources: z
    .array(
      z.object({
        path: z.string().describe("External resource res:// path."),
        uid: z.string().optional().describe("Godot uid:// identifier if present."),
        type: z.string().optional().describe("Godot resource class name."),
      }),
    )
    .describe("External resources referenced by the scene."),
});

const scenePatchOutputSchema = z.object({
  ok: z.boolean().describe("True when all ops succeeded and the scene was saved atomically; false if rolled back."),
  scenePath: z.string().describe("Normalized res:// path of the target scene."),
  appliedOps: z.number().int().describe("Number of operations applied (0 when an atomic batch fails and rolls back)."),
  diagnostics: z.array(diagnosticItemOutputSchema).describe("Errors or warnings emitted during patching."),
});

const runHeadlessScriptOutputSchema = z.object({
  ok: z.boolean().describe("True when the script compiled, executed without timeout, and exited cleanly."),
  result: z.unknown().describe("JSON-serialized value returned by `return ...`, or null if nothing was returned."),
  stdout: z.string().describe("Captured stdout printed by the script."),
  diagnostics: z.array(diagnosticItemOutputSchema).describe("Compile errors, runtime errors, or timeout diagnostics."),
});

export function registerSceneTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "scene_inspect",
    {
      title: "Inspect Godot Scene or Resource File",
      description:
        "Read-only headless inspection of a saved .tscn, .scn, or .tres file on disk, returning its node tree, attached scripts, non-default properties, groups, signal connections, and external resources. Use this before calling scene_patch to inspect disk structure; prefer game_inspect to inspect a live running game's SceneTree, and project_diagnostics to validate all project files for errors.",
      inputSchema: z
        .object({
          projectPath: projectPathParamSchema,
          scenePath: z
            .string()
            .min(1)
            .describe("Project-relative or res:// path to the .tscn, .scn, or .tres file inside projectPath (path traversal outside the project is rejected)."),
          maxDepth: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe("Maximum child tree depth to traverse (0 returns only the root node). Omit to inspect the full tree."),
        })
        .strict(),
      outputSchema: sceneInspectOutputSchema,
      annotations: {
        title: "Inspect Godot Scene or Resource File",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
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
      title: "Atomically Patch a Godot Scene",
      description:
        "Mutates or creates a .tscn/.scn file on disk by running an ordered batch of operations (create_scene, add_node, instance_scene, modify_node, remove_node, reparent_node, connect_signal, disconnect_signal, add_collision_shape) in one headless Godot run. Execution is atomic: if any operation fails (for example duplicate node name, missing parent, or invalid Variant type), no changes are written to disk and the tool returns ok=false, appliedOps=0, and error diagnostics. Use project_settings_patch for project.godot edits and run_headless_script for procedural resource generation beyond these ops.",
      inputSchema: z
        .object({
          projectPath: projectPathParamSchema,
          scenePath: z
            .string()
            .min(1)
            .describe("Target .tscn/.scn file path inside projectPath (accepts 'res://...' or project-relative path; parent directories are created automatically)."),
          ops: z
            .array(scenePatchOpSchema)
            .min(1)
            .describe("Ordered, non-empty array of scene operations applied sequentially and committed atomically."),
        })
        .strict(),
      outputSchema: scenePatchOutputSchema,
      annotations: {
        title: "Atomically Patch a Godot Scene",
        readOnlyHint: false,
        destructiveHint: true,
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
        return jsonResult(await patchScene(godot, projectPath, args.scenePath, args.ops));
      }),
  );

  server.registerTool(
    "run_headless_script",
    {
      title: "Run Headless GDScript Snippet",
      description:
        "Execute arbitrary GDScript code inside `func run(tree: SceneTree)` in a fresh headless Godot process against the project (for procedural scene/resource generation or offline queries). WARNING: Arbitrary GDScript has full filesystem and project write access and can mutate files on disk; prefer scene_patch or project_settings_patch for standard edits, and prefer game_eval when inspecting or mutating a live running game launched via game_launch. If execution exceeds timeoutMs, the process is terminated and ok=false with a timeout diagnostic is returned.",
      inputSchema: z
        .object({
          projectPath: projectPathParamSchema,
          code: z
            .string()
            .min(1)
            .describe("GDScript function body executed inside `func run(tree: SceneTree)`. Use `return <value>` to return JSON-serializable data, or `print(...)` to emit stdout."),
          timeoutMs: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Maximum execution duration in milliseconds before killing the headless Godot process. Defaults to 30000."),
        })
        .strict(),
      outputSchema: runHeadlessScriptOutputSchema,
      annotations: {
        title: "Run Headless GDScript Snippet",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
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
