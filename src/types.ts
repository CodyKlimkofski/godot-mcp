export interface GodotVersion {
  major: number;
  minor: number;
  patch: number;
  status: string;
  raw: string;
  supportsLogger: boolean;
}

export interface GodotBinaryInfo {
  path: string;
  version: GodotVersion;
}

export interface DiagnosticItem {
  seq?: number;
  timestamp?: number;
  kind: "error" | "log";
  severity: "error" | "warning" | "info";
  source: "logger" | "stderr" | "stdout";
  errorType?: "error" | "warning" | "script" | "shader";
  message: string;
  file?: string;
  line?: number;
  function?: string;
  code?: string;
  rationale?: string;
  backtrace?: string;
}

export type ScenePatchOp =
  | {
      op: "create_scene";
      rootType: string;
      rootName?: string;
      scriptPath?: string;
    }
  | {
      op: "add_node";
      parentPath: string;
      name: string;
      type: string;
      properties?: Record<string, unknown>;
      scriptPath?: string;
      groups?: string[];
    }
  | {
      op: "modify_node";
      nodePath: string;
      properties?: Record<string, unknown>;
      scriptPath?: string | null;
      groups?: string[];
    }
  | {
      op: "remove_node";
      nodePath: string;
    }
  | {
      op: "reparent_node";
      nodePath: string;
      newParentPath: string;
      newName?: string;
    }
  | {
      op: "connect_signal";
      fromPath: string;
      signal: string;
      toPath: string;
      method: string;
      flags?: number;
    }
  | {
      op: "disconnect_signal";
      fromPath: string;
      signal: string;
      toPath: string;
      method: string;
    }
  | {
      op: "add_collision_shape";
      parentPath: string;
      name?: string;
      shapeType: string;
      shapeParams?: Record<string, unknown>;
      properties?: Record<string, unknown>;
    }
  | {
      op: "instance_scene";
      parentPath: string;
      scenePath: string;
      name?: string;
      properties?: Record<string, unknown>;
      groups?: string[];
      editableChildren?: boolean;
    }
  | {
      op: "set_collision_layers";
      nodePath: string;
      layers?: Array<number | string>;
      masks?: Array<number | string>;
      mode?: "replace" | "add" | "remove";
    }
  | {
      op: "set_tilemap_cells";
      nodePath: string;
      clear?: boolean;
      tileSetPath?: string;
      cells: Array<{
        coords: { x: number; y: number } | [number, number];
        sourceId?: number | null;
        atlasCoords?: { x: number; y: number } | [number, number];
        alternativeTile?: number;
      }>;
    }
  | {
      op: "set_gridmap_cells";
      nodePath: string;
      clear?: boolean;
      meshLibraryPath?: string;
      cells: Array<{
        position: { x: number; y: number; z: number } | [number, number, number];
        item: number;
        orientation?: number;
      }>;
    }
  | {
      op: "set_animation";
      nodePath: string;
      library?: string;
      name: string;
      remove?: boolean;
      length?: number;
      loopMode?: "none" | "linear" | "pingpong";
      step?: number;
      tracks?: Array<{
        type:
          | "value"
          | "position_3d"
          | "rotation_3d"
          | "scale_3d"
          | "method"
          | "bezier"
          | "audio"
          | "animation";
        path: string;
        interpolation?: "nearest" | "linear" | "cubic" | "linear_angle" | "cubic_angle";
        updateMode?: "continuous" | "discrete" | "capture";
        loopWrap?: boolean;
        keys: Array<{
          time: number;
          value?: unknown;
          transition?: number;
          method?: string;
          args?: unknown[];
          inHandle?: { x: number; y: number } | [number, number];
          outHandle?: { x: number; y: number } | [number, number];
          stream?: string;
          startOffset?: number;
          endOffset?: number;
        }>;
      }>;
    };

export type ThemeItemType = "color" | "constant" | "font_size" | "stylebox" | "font" | "icon";

export interface ThemeItemSpec {
  itemType: ThemeItemType;
  themeType: string;
  name: string;
  value: unknown;
}

export type ResourcePatchOp =
  | {
      op: "create_resource";
      resourceType?: string;
      scriptPath?: string;
      properties?: Record<string, unknown>;
      resourceName?: string;
      localToScene?: boolean;
    }
  | {
      op: "set_properties";
      properties?: Record<string, unknown>;
      scriptPath?: string | null;
      resourceName?: string;
      localToScene?: boolean;
    }
  | ({
      op: "set_theme_item";
    } & ThemeItemSpec);

export interface ResourcePatchResult {
  ok: boolean;
  resourcePath: string;
  resourceType?: string;
  uid?: string;
  appliedOps: number;
  diagnostics: DiagnosticItem[];
}

export type PilotAction =
  | { type: "key"; keycode: string; state?: "tap" | "press" | "release" }
  | {
      type: "mouse_button";
      button?: "left" | "right" | "middle";
      position: { x: number; y: number };
      state?: "click" | "press" | "release";
    }
  | { type: "mouse_move"; position: { x: number; y: number } }
  | {
      type: "drag";
      from: { x: number; y: number };
      to: { x: number; y: number };
      button?: "left" | "right" | "middle";
      steps?: number;
    }
  | {
      type: "scroll";
      position: { x: number; y: number };
      direction: "up" | "down" | "left" | "right";
      steps?: number;
      factor?: number;
    }
  | {
      type: "joypad_button";
      button: number | string;
      device?: number;
      state?: "tap" | "press" | "release" | "hold";
    }
  | {
      type: "joypad_axis";
      axis: number | string;
      value: number;
      device?: number;
      hold?: boolean;
    }
  | { type: "action"; name: string; state?: "tap" | "press" | "release" | "hold" }
  | { type: "text"; text: string }
  | { type: "click_control"; target: string }
  | { type: "wait"; frames?: number; durationMs?: number };

export interface Vec2Point {
  x: number;
  y: number;
}

export interface Vec3Point {
  x: number;
  y: number;
  z: number;
}

export interface RaycastQuery {
  dimension: "2d" | "3d";
  from: Vec2Point | Vec3Point;
  to: Vec2Point | Vec3Point;
  collisionMask?: number;
  collideWithAreas?: boolean;
  collideWithBodies?: boolean;
  excludePaths?: string[];
}

export interface OverlapQuery {
  dimension: "2d" | "3d";
  position: Vec2Point | Vec3Point;
  radius?: number;
  collisionMask?: number;
  collideWithAreas?: boolean;
  collideWithBodies?: boolean;
  maxResults?: number;
}

export type TasAssertion =
  | { type: "stopped_by"; equals: string }
  | { type: "no_errors" }
  | { type: "eval"; expression: string; equals?: unknown }
  | {
      type: "image_diff";
      baselinePath: string;
      maxDiffRatio?: number;
      channelTolerance?: number;
    };

export interface TasFixtureStep {
  name?: string;
  step: StepOptions;
  assertions?: TasAssertion[];
}

export interface TasFixture {
  schemaVersion: 1;
  name?: string;
  launch: {
    scene?: string;
    resolution?: { width: number; height: number };
    position?: { x: number; y: number };
    startPaused?: boolean;
    headless?: boolean;
  };
  steps: TasFixtureStep[];
}

export interface TasAssertionResult {
  type: TasAssertion["type"];
  ok: boolean;
  message: string;
  actual?: unknown;
  expected?: unknown;
  diffRatio?: number;
}

export interface TasReplayStepResult {
  index: number;
  name?: string;
  ok: boolean;
  stoppedBy: string;
  framesAdvanced: number;
  elapsedMs: number;
  assertions: TasAssertionResult[];
  diagnostics: DiagnosticItem[];
}

export interface TasReplayResult {
  ok: boolean;
  name?: string;
  fixturePath?: string;
  totalSteps: number;
  passedSteps: number;
  failedAssertions: number;
  steps: TasReplayStepResult[];
  diagnostics: DiagnosticItem[];
}

export interface UntilCondition {
  expression?: string;
  onNewError?: boolean;
  uiNodeVisible?: string;
  timeoutMs?: number;
}

export interface StepOptions {
  actions?: PilotAction[];
  durationMs?: number;
  frames?: number;
  timeScale?: number;
  until?: UntilCondition;
  capture?: "final" | "filmstrip" | "none";
  filmstripFrames?: number;
  freezeAfter?: boolean;
  timeoutMs?: number;
}

export interface StepResult {
  ok: boolean;
  framesAdvanced: number;
  elapsedMs: number;
  stoppedBy: "completed" | "until_expression" | "until_error" | "until_ui_visible" | "timeout" | string;
  paused: boolean;
  imageBase64?: string;
  width?: number;
  height?: number;
  diagnostics: DiagnosticItem[];
}

export type NdjsonMessage =
  | {
      type: "hello";
      godotVersion?: string;
      pid?: number;
      scene?: string;
      [key: string]: unknown;
    }
  | {
      type: "req";
      id: string;
      cmd: string;
      payload?: Record<string, unknown>;
    }
  | {
      type: "res";
      id: string;
      ok: boolean;
      result?: unknown;
      error?: string;
    }
  | {
      type: "error" | "log";
      seq?: number;
      timestamp?: number;
      severity?: "error" | "warning" | "info";
      errorType?: "error" | "warning" | "script" | "shader";
      message: string;
      file?: string;
      line?: number;
      function?: string;
      code?: string;
      rationale?: string;
      backtrace?: string;
    };
