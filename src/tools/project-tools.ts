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

export const diagnosticItemOutputSchema = z
  .object({
    seq: z.number().int().optional().describe("Monotonic sequence number for logger-sourced diagnostics."),
    timestamp: z.number().optional().describe("Unix epoch timestamp in milliseconds when the diagnostic was captured."),
    kind: z.enum(["error", "log"]).describe("Whether the entry represents an error/warning or standard log output."),
    severity: z.enum(["error", "warning", "info"]).describe("Severity level of the diagnostic."),
    source: z
      .enum(["logger", "stderr", "stdout"])
      .describe("Origin of the diagnostic: Godot Logger (Godot >= 4.5), process stderr, or stdout."),
    errorType: z
      .enum(["error", "warning", "script", "shader"])
      .optional()
      .describe("Godot error category when reported by the engine logger."),
    message: z.string().describe("Human-readable diagnostic message."),
    file: z.string().optional().describe("Project-relative (res://) or filesystem path where the error occurred."),
    line: z.number().int().optional().describe("1-based source line number if available."),
    function: z.string().optional().describe("GDScript or engine function name where the error occurred."),
    code: z.string().optional().describe("Optional error code or parser tag."),
    rationale: z.string().optional().describe("Additional explanation reported by Godot."),
    backtrace: z.string().optional().describe("Formatted GDScript call stack from ScriptBacktrace (Godot >= 4.5)."),
  })
  .describe("Structured diagnostic entry from headless validation or a running Godot session.");

export const projectPathParamSchema = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Absolute or relative path to the Godot project directory (or its project.godot file). Defaults to the --project CLI flag or searches upward from the server working directory.",
  );

export function jsonResult(data: unknown): CallToolResult {
  const result: CallToolResult = {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    result.structuredContent = data as Record<string, unknown>;
  }
  return result;
}

export function runTool(fn: () => Promise<CallToolResult> | CallToolResult): Promise<CallToolResult> {
  return Promise.resolve()
    .then(fn)
    .catch((err) => ({
      content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      isError: true,
    }));
}

const inputEventSchema = z
  .discriminatedUnion("type", [
    z
      .object({
        type: z.literal("key").describe("Keyboard key input binding."),
        keycode: z
          .string()
          .min(1)
          .describe("Godot key name (for example 'SPACE', 'W', 'A', 'D', 'ESCAPE', 'ENTER', or 'UP')."),
        physical: z
          .boolean()
          .optional()
          .describe("When true, binds physical key location instead of layout-mapped keycode. Defaults to false."),
        shift: z.boolean().optional().describe("Require Shift modifier when true."),
        ctrl: z.boolean().optional().describe("Require Ctrl modifier when true."),
        alt: z.boolean().optional().describe("Require Alt modifier when true."),
        meta: z.boolean().optional().describe("Require Meta/Command/Windows modifier when true."),
      })
      .strict()
      .describe("Keyboard InputEventKey definition."),
    z
      .object({
        type: z.literal("mouse_button").describe("Mouse button input binding."),
        button: z
          .union([
            z.enum(["left", "right", "middle", "wheel_up", "wheel_down", "xbutton1", "xbutton2"]),
            z.number().int(),
          ])
          .optional()
          .describe("Mouse button name or Godot MouseButton enum index. Defaults to 'left'."),
        doubleClick: z.boolean().optional().describe("Require a double-click event when true."),
        shift: z.boolean().optional().describe("Require Shift modifier when true."),
        ctrl: z.boolean().optional().describe("Require Ctrl modifier when true."),
        alt: z.boolean().optional().describe("Require Alt modifier when true."),
        meta: z.boolean().optional().describe("Require Meta/Command/Windows modifier when true."),
      })
      .strict()
      .describe("Mouse InputEventMouseButton definition."),
  ])
  .describe("Godot InputEvent specification for an InputMap action.");

const projectInfoOutputSchema = z.object({
  projectPath: z.string().describe("Resolved absolute path to the Godot project root."),
  godotVersion: z.string().describe("Detected local Godot binary version string."),
  name: z.string().describe("Project display name from application/config/name."),
  mainScene: z.string().nullable().describe("Configured res:// main scene path, or null if unset."),
  viewport: z
    .object({
      width: z.number().int().describe("Configured viewport width in pixels."),
      height: z.number().int().describe("Configured viewport height in pixels."),
    })
    .describe("Default display viewport dimensions."),
  renderer: z.string().describe("Configured rendering method (for example 'forward_plus' or 'gl_compatibility')."),
  autoloads: z
    .record(
      z.string(),
      z.object({
        path: z.string().describe("Resource path (res://...) of the autoload script or scene."),
        singleton: z.boolean().describe("True when configured as an enabled autoload singleton (*res://...)."),
      }),
    )
    .describe("Map of autoload names to their paths and singleton flags."),
  inputActions: z
    .array(
      z.object({
        name: z.string().describe("InputMap action name."),
        deadzone: z.number().optional().describe("Configured action deadzone threshold."),
        events: z.array(z.string()).describe("Serialized Godot InputEvent definitions bound to the action."),
      }),
    )
    .describe("Custom InputMap actions defined in project.godot."),
  scenes: z.array(z.string()).describe("List of project-relative .tscn/.scn scene paths."),
  scripts: z.array(z.string()).describe("List of project-relative .gd script paths."),
});

const docsParamOutputSchema = z.object({
  name: z.string().describe("Parameter name."),
  type: z.string().describe("Godot Variant or class type name."),
  default: z.string().optional().describe("Default argument expression if optional."),
});

const godotApiDocsOutputSchema = z.object({
  found: z.boolean().describe("True if at least one matching class or member was found."),
  className: z.string().optional().describe("Matched Godot class name when className was provided."),
  inherits: z.string().optional().describe("Direct parent class in Godot ClassDB."),
  briefDescription: z.string().optional().describe("Summary description of the matched class."),
  matches: z
    .array(
      z.object({
        kind: z
          .enum(["class", "method", "member", "signal", "constant"])
          .describe("Symbol kind in Godot ClassDB."),
        className: z.string().describe("Owning Godot class name."),
        name: z.string().describe("Symbol name."),
        type: z.string().optional().describe("Property type for member matches."),
        returnType: z.string().optional().describe("Return type for method matches."),
        qualifiers: z.string().optional().describe("Method qualifiers such as 'const', 'static', or 'virtual'."),
        params: z.array(docsParamOutputSchema).optional().describe("Parameter list for methods and signals."),
        value: z.string().optional().describe("Constant value when kind is 'constant'."),
        defaultValue: z.string().optional().describe("Default property value when kind is 'member'."),
        enumName: z.string().optional().describe("Enum group name when applicable."),
        description: z.string().optional().describe("ClassDB documentation text."),
      }),
    )
    .describe("Ranked list of matching classes, methods, properties, signals, or constants."),
});

const projectDiagnosticsOutputSchema = z.object({
  ok: z.boolean().describe("True when validation succeeded with zero errors (warnings alone do not fail ok)."),
  diagnostics: z.array(diagnosticItemOutputSchema).describe("Structured script, scene, resource, warning, and broken_uid diagnostics."),
  checkedFiles: z.number().int().describe("Count of scripts, scenes, and resources validated."),
  errorCount: z.number().int().describe("Count of diagnostics with severity 'error'."),
  warningCount: z.number().int().describe("Count of diagnostics with severity 'warning' (including GDScript and broken_uid warnings)."),
});

const projectSettingsPatchOutputSchema = z.object({
  ok: z.boolean().describe("True when project.godot was updated and saved cleanly."),
  changedKeys: z.array(z.string()).describe("List of section/key paths created, updated, or removed."),
});

export function registerProjectTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "project_info",
    {
      title: "Inspect Godot Project Info",
      description:
        "Read-only summary of a Godot 4 project: inspects project.godot metadata, active local Godot version, configured main scene, viewport size, renderer, autoload singletons, custom InputMap actions, and .tscn/.gd file inventory. Call this first to orient yourself in a project; use project_diagnostics to validate scripts/scenes for errors, or scene_inspect to inspect nodes inside a specific .tscn file.",
      inputSchema: z.object({ projectPath: projectPathParamSchema }).strict(),
      outputSchema: projectInfoOutputSchema,
      annotations: {
        title: "Inspect Godot Project Info",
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
        return jsonResult(await getProjectInfo(godot, projectPath));
      }),
  );

  server.registerTool(
    "godot_api_docs",
    {
      title: "Look Up Godot ClassDB API Docs",
      description:
        "Read-only lookup against a cached Godot ClassDB API index generated from the active local Godot binary (version-scoped so signatures match the installed engine). Provide at least one of className, member, or search; passing none returns an error. Passing only className returns a class overview (up to 100 members); adding member narrows to an exact method, property, signal, or constant; passing search runs ranked keyword search (up to 25 matches) globally or within className.",
      inputSchema: z
        .object({
          className: z
            .string()
            .min(1)
            .optional()
            .describe("Exact Godot class name (for example 'CharacterBody3D' or 'Button') to inspect or scope a search."),
          member: z
            .string()
            .min(1)
            .optional()
            .describe("Method, property, signal, or constant name (for example 'move_and_slide' or 'pressed') to look up."),
          search: z
            .string()
            .min(1)
            .optional()
            .describe("Case-insensitive keyword query searched across class names, member names, and descriptions (returns up to 25 ranked matches)."),
        })
        .strict(),
      outputSchema: godotApiDocsOutputSchema,
      annotations: {
        title: "Look Up Godot ClassDB API Docs",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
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
      title: "Validate Godot Project Diagnostics",
      description:
        "Run headless Godot static validation across project .gd scripts, .tscn/.scn scenes, and .tres/.res resources, returning structured file/line errors, GDScript warnings (via --debug), and broken/mismatched uid:// references. Warnings alone keep ok=true and are summarized via errorCount and warningCount. Use this after editing scripts, scenes, or resources before calling game_launch; prefer project_info for metadata inventory and scene_inspect for node hierarchy inspection. Setting runImport to true runs `godot --headless --import` first, which updates the .godot/ import cache.",
      inputSchema: z
        .object({
          projectPath: projectPathParamSchema,
          runImport: z
            .boolean()
            .optional()
            .describe("When true, runs headless `godot --import` before validating so newly added assets and UIDs are imported into .godot/. Defaults to false."),
          scriptsOnly: z
            .boolean()
            .optional()
            .describe("When true, validates only .gd scripts and skips loading .tscn/.scn/.tres files for faster syntax checks. Defaults to false."),
          includeWarnings: z
            .boolean()
            .optional()
            .describe("When true (default), runs Godot with --debug and scans uid:// references to include GDScript and broken_uid warnings alongside errors. Set false to return only errors."),
        })
        .strict(),
      outputSchema: projectDiagnosticsOutputSchema,
      annotations: {
        title: "Validate Godot Project Diagnostics",
        readOnlyHint: false,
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
        return jsonResult(
          await runProjectDiagnostics(godot, projectPath, {
            runImport: args.runImport,
            scriptsOnly: args.scriptsOnly,
            includeWarnings: args.includeWarnings,
          }),
        );
      }),
  );

  server.registerTool(
    "project_settings_patch",
    {
      title: "Patch Godot project.godot Settings",
      description:
        "Mutates project.godot on disk via Godot's ConfigFile API to set arbitrary project keys, add/remove autoload singletons, and configure InputMap actions without corrupting Godot formatting. Pass null as the value for an existing key, autoload, or inputAction to delete it; omit any section you do not want to modify. Prefer scene_patch for editing .tscn scene files and project_info to inspect current project.godot settings first.",
      inputSchema: z
        .object({
          projectPath: projectPathParamSchema,
          set: z
            .record(z.string(), z.unknown())
            .optional()
            .describe("Map of 'section/key' paths (for example 'application/run/main_scene': 'res://main.tscn') to values. Pass null to erase a key."),
          autoloads: z
            .record(
              z.string(),
              z.union([
                z.string().min(1).describe("Project resource path (res://...) registered as an enabled singleton (*res://...)."),
                z
                  .object({
                    path: z.string().min(1).describe("Project resource path (res://...) for the autoload."),
                    singleton: z
                      .boolean()
                      .optional()
                      .describe("When true (default), prefixes with '*' so the autoload is accessible globally as a singleton."),
                  })
                  .strict(),
                z.null().describe("Pass null to remove the autoload entry from project.godot."),
              ]),
            )
            .optional()
            .describe("Map of autoload names to a res:// path, { path, singleton } object, or null to delete."),
          inputActions: z
            .record(
              z.string(),
              z.union([
                z.array(inputEventSchema).describe("List of key or mouse_button events bound to this action (uses default deadzone 0.5)."),
                z
                  .object({
                    deadzone: z.number().optional().describe("Analog deadzone threshold between 0.0 and 1.0 (defaults to 0.5)."),
                    events: z.array(inputEventSchema).describe("List of key or mouse_button events bound to this action."),
                  })
                  .strict(),
                z.null().describe("Pass null to delete the InputMap action from project.godot."),
              ]),
            )
            .optional()
            .describe("Map of InputMap action names to event arrays, { deadzone, events } objects, or null to delete."),
        })
        .strict(),
      outputSchema: projectSettingsPatchOutputSchema,
      annotations: {
        title: "Patch Godot project.godot Settings",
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
