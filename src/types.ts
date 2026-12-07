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
    };

export type PilotAction =
  | { type: "key"; keycode: string; state?: "tap" | "press" | "release" }
  | {
      type: "mouse_button";
      button?: "left" | "right" | "middle";
      position: { x: number; y: number };
      state?: "click" | "press" | "release";
    }
  | { type: "mouse_move"; position: { x: number; y: number } }
  | { type: "action"; name: string; state?: "tap" | "press" | "release" | "hold" }
  | { type: "text"; text: string }
  | { type: "click_control"; target: string }
  | { type: "wait"; frames?: number; durationMs?: number };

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
