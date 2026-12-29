import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  inspectScene,
  patchResource,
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

const vec2InputSchema = z
  .union([
    z.object({ x: z.number(), y: z.number() }).strict(),
    z.tuple([z.number(), z.number()]),
  ])
  .describe("2D coordinates as { x, y } or [x, y].");

const vec3InputSchema = z
  .union([
    z.object({ x: z.number(), y: z.number(), z: z.number() }).strict(),
    z.tuple([z.number(), z.number(), z.number()]),
  ])
  .describe("3D coordinates as { x, y, z } or [x, y, z].");

const themeItemTypeSchema = z
  .enum(["color", "constant", "font_size", "stylebox", "font", "icon"])
  .describe("Godot Theme item category.");

const resourcePatchOpSchema = z
  .discriminatedUnion("op", [
    z
      .object({
        op: z
          .literal("create_resource")
          .describe("Create a new Godot Resource instance (replaces any existing resource in memory before saving)."),
        resourceType: z
          .string()
          .min(1)
          .optional()
          .describe("Godot Resource class name (for example 'StandardMaterial3D', 'ShaderMaterial', 'Theme', 'StyleBoxFlat', or 'Resource')."),
        scriptPath: z
          .string()
          .min(1)
          .optional()
          .describe("Optional res:// GDScript path for a custom Resource subclass."),
        properties: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Property map coerced to Godot Variants (supports nested inline SubResources like { type: 'StyleBoxFlat', properties: { ... } }, ShaderMaterial 'shader_parameter/*', Colors, Vectors, and res:///uid:// paths)."),
        resourceName: z
          .string()
          .optional()
          .describe("Optional Resource.resource_name label."),
        localToScene: z
          .boolean()
          .optional()
          .describe("Optional Resource.resource_local_to_scene flag."),
      })
      .strict(),
    z
      .object({
        op: z
          .literal("set_properties")
          .describe("Update properties, attached script, resource_name, or resource_local_to_scene on an existing Resource."),
        properties: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Property updates coerced to Godot Variants (supports inline SubResources and ShaderMaterial 'shader_parameter/*'; 'shader' is applied first when present)."),
        scriptPath: z
          .string()
          .min(1)
          .nullable()
          .optional()
          .describe("New res:// script path to attach, or null to detach the current script."),
        resourceName: z
          .string()
          .optional()
          .describe("Optional Resource.resource_name update."),
        localToScene: z
          .boolean()
          .optional()
          .describe("Optional Resource.resource_local_to_scene update."),
      })
      .strict(),
    z
      .object({
        op: z
          .literal("set_theme_item")
          .describe("Set or clear an entry on a Theme resource using Godot's Theme API (name, themeType, value)."),
        itemType: themeItemTypeSchema,
        themeType: z
          .string()
          .min(1)
          .describe("Control theme type name (for example 'Button', 'Label', or 'PanelContainer')."),
        name: z
          .string()
          .min(1)
          .describe("Theme item name (for example 'font_color', 'font_size', 'outline_size', or 'normal')."),
        value: z
          .unknown()
          .describe("Item value matching itemType (Color string/object, integer, res:///uid:// path, inline SubResource object like { type: 'StyleBoxFlat', properties: { ... } }), or null to clear."),
      })
      .strict(),
  ])
  .describe("Single atomic resource operation executed in order inside a resource_patch batch.");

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
    z
      .object({
        op: z
          .literal("set_collision_layers")
          .describe("Set, add, or remove 2D/3D physics collision_layer and collision_mask bits using 1-based indices (1..32) or named layers from project.godot."),
        nodePath: z
          .string()
          .min(1)
          .describe("NodePath of the CollisionObject2D/3D, RayCast2D/3D, or ShapeCast node ('.' for root)."),
        layers: z
          .array(z.union([z.number().int().min(1).max(32), z.string().min(1)]))
          .optional()
          .describe("Physics collision layers as 1-based layer numbers (1..32) or project.godot layer names."),
        masks: z
          .array(z.union([z.number().int().min(1).max(32), z.string().min(1)]))
          .optional()
          .describe("Physics collision masks as 1-based layer numbers (1..32) or project.godot layer names."),
        mode: z
          .enum(["replace", "add", "remove"])
          .optional()
          .describe("How to apply layers/masks: 'replace' overwrites (default), 'add' sets bits, 'remove' clears bits."),
      })
      .strict(),
    z
      .object({
        op: z
          .literal("set_tilemap_cells")
          .describe("Paint or erase cells on a TileMapLayer node (and optionally assign its tile_set or clear existing cells first)."),
        nodePath: z
          .string()
          .min(1)
          .describe("NodePath of the TileMapLayer node ('.' for root)."),
        clear: z
          .boolean()
          .optional()
          .describe("When true, clears all existing cells on the TileMapLayer before applying cells."),
        tileSetPath: z
          .string()
          .min(1)
          .optional()
          .describe("Optional res:// or project-relative path to a TileSet .tres/.res resource to assign."),
        cells: z
          .array(
            z
              .object({
                coords: vec2InputSchema,
                sourceId: z
                  .number()
                  .int()
                  .nullable()
                  .optional()
                  .describe("TileSet source ID to place, or null / -1 to erase the cell."),
                atlasCoords: vec2InputSchema.optional(),
                alternativeTile: z
                  .number()
                  .int()
                  .min(0)
                  .optional()
                  .describe("Optional alternative tile ID (defaults to 0)."),
              })
              .strict(),
          )
          .describe("Array of tile cell placements or erasures."),
      })
      .strict(),
    z
      .object({
        op: z
          .literal("set_gridmap_cells")
          .describe("Place or clear cells on a 3D GridMap node (and optionally assign its mesh_library or clear existing cells first)."),
        nodePath: z
          .string()
          .min(1)
          .describe("NodePath of the GridMap node ('.' for root)."),
        clear: z
          .boolean()
          .optional()
          .describe("When true, clears all existing cells on the GridMap before applying cells."),
        meshLibraryPath: z
          .string()
          .min(1)
          .optional()
          .describe("Optional res:// or project-relative path to a MeshLibrary .tres/.res resource to assign."),
        cells: z
          .array(
            z
              .object({
                position: vec3InputSchema,
                item: z
                  .number()
                  .int()
                  .min(-1)
                  .describe("MeshLibrary item index, or -1 (GridMap.INVALID_CELL_ITEM) to clear the cell."),
                orientation: z
                  .number()
                  .int()
                  .min(0)
                  .max(23)
                  .optional()
                  .describe("Optional orthogonal orientation index 0..23 (defaults to 0)."),
              })
              .strict(),
          )
          .describe("Array of 3D grid cell placements or erasures."),
      })
      .strict(),
    z
      .object({
        op: z
          .literal("set_animation")
          .describe("Create, replace, or remove an Animation and its tracks/keyframes inside an AnimationPlayer library."),
        nodePath: z
          .string()
          .min(1)
          .describe("NodePath of the AnimationPlayer node ('.' for root)."),
        library: z
          .string()
          .optional()
          .describe("AnimationLibrary name (omit or '' for the default library)."),
        name: z
          .string()
          .min(1)
          .describe("Animation name to create, replace, or remove."),
        remove: z
          .boolean()
          .optional()
          .describe("When true, removes the named animation from the library instead of creating/replacing it."),
        length: z
          .number()
          .min(0)
          .optional()
          .describe("Animation duration in seconds (defaults to 1.0)."),
        loopMode: z
          .enum(["none", "linear", "pingpong"])
          .optional()
          .describe("Animation loop mode (defaults to 'none')."),
        step: z
          .number()
          .positive()
          .optional()
          .describe("Optional editor snapping step in seconds."),
        tracks: z
          .array(
            z
              .object({
                type: z
                  .enum([
                    "value",
                    "position_3d",
                    "rotation_3d",
                    "scale_3d",
                    "method",
                    "bezier",
                    "audio",
                    "animation",
                  ])
                  .describe("Godot Animation track type."),
                path: z
                  .string()
                  .min(1)
                  .describe("Track NodePath relative to AnimationPlayer.root_node (for example 'Sprite:modulate' or 'Player:position')."),
                interpolation: z
                  .enum(["nearest", "linear", "cubic", "linear_angle", "cubic_angle"])
                  .optional()
                  .describe("Optional track interpolation mode."),
                updateMode: z
                  .enum(["continuous", "discrete", "capture"])
                  .optional()
                  .describe("Optional value track update mode."),
                loopWrap: z
                  .boolean()
                  .optional()
                  .describe("Optional interpolation loop-wrap flag."),
                keys: z
                  .array(
                    z
                      .object({
                        time: z.number().min(0).describe("Keyframe timestamp in seconds."),
                        value: z.unknown().optional().describe("Keyframe value (coerced to target property type for value tracks)."),
                        transition: z.number().optional().describe("Optional easing curve transition value (defaults to 1.0)."),
                        method: z.string().min(1).optional().describe("Method name for 'method' tracks."),
                        args: z.array(z.unknown()).optional().describe("Argument list for 'method' tracks."),
                        inHandle: vec2InputSchema.optional(),
                        outHandle: vec2InputSchema.optional(),
                        stream: z.string().min(1).optional().describe("AudioStream res:// or uid:// path for 'audio' tracks."),
                        startOffset: z.number().optional().describe("Audio clip start offset in seconds."),
                        endOffset: z.number().optional().describe("Audio clip end offset in seconds."),
                      })
                      .strict(),
                  )
                  .describe("Ordered keyframes for this track."),
              })
              .strict(),
          )
          .optional()
          .describe("Tracks and keyframes to add to the animation."),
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
  uid: z.string().optional().describe("Godot uid:// identifier declared by this scene or resource file if present."),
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
  uid: z.string().optional().describe("Preserved or newly assigned uid:// identifier for the saved scene."),
  appliedOps: z.number().int().describe("Number of operations applied (0 when an atomic batch fails and rolls back)."),
  diagnostics: z.array(diagnosticItemOutputSchema).describe("Errors or warnings emitted during patching."),
});

const resourcePatchOutputSchema = z.object({
  ok: z.boolean().describe("True when all ops succeeded and the resource was saved atomically; false if rolled back."),
  resourcePath: z.string().describe("Normalized res:// path of the target .tres/.res resource."),
  resourceType: z.string().optional().describe("Godot class name of the saved Resource."),
  uid: z.string().optional().describe("Preserved or newly assigned uid:// identifier for the saved resource."),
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
        "Mutates or creates a .tscn/.scn file on disk by running an ordered batch of operations (create_scene, add_node, instance_scene, modify_node, remove_node, reparent_node, connect_signal, disconnect_signal, add_collision_shape, set_collision_layers, set_tilemap_cells, set_gridmap_cells, set_animation) in one headless Godot run with inline SubResource coercion and uid://-safe saving. Execution is atomic: if any operation fails, no changes are written to disk and the tool returns ok=false, appliedOps=0, and error diagnostics. Use resource_patch for standalone .tres/.res resources and project_settings_patch for project.godot edits.",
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
    "resource_patch",
    {
      title: "Atomically Create or Patch a Godot Resource",
      description:
        "Creates or modifies a standalone .tres or .res resource file (StandardMaterial3D, ShaderMaterial, Theme, StyleBoxFlat, or custom Resource subclasses) in one headless Godot run with inline SubResource coercion and uid://-safe saving that preserves existing UIDs across edits. Execution is atomic: if any op fails, nothing is written to disk and ok=false with appliedOps=0 is returned. Use scene_inspect to read back .tres contents and scene_patch to reference or embed resources inside .tscn scenes.",
      inputSchema: z
        .object({
          projectPath: projectPathParamSchema,
          resourcePath: z
            .string()
            .min(1)
            .describe("Target .tres or .res file path inside projectPath (accepts 'res://...' or project-relative path; parent directories are created automatically)."),
          ops: z
            .array(resourcePatchOpSchema)
            .min(1)
            .describe("Ordered, non-empty array of resource operations (create_resource, set_properties, set_theme_item) applied atomically."),
        })
        .strict(),
      outputSchema: resourcePatchOutputSchema,
      annotations: {
        title: "Atomically Create or Patch a Godot Resource",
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
        return jsonResult(await patchResource(godot, projectPath, args.resourcePath, args.ops));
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
