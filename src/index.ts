import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import pkg from "../package.json" with { type: "json" };
import { GodotDocsCache } from "./godot/docs-cache.js";
import { locateGodot } from "./godot/locator.js";
import { resolveProjectPath } from "./godot/project.js";
import { GameSessionManager } from "./pilot/session-manager.js";
import { registerPilotTools } from "./tools/pilot-tools.js";
import { registerProjectTools, type ToolContext } from "./tools/project-tools.js";
import { registerSceneTools } from "./tools/scene-tools.js";
import type { GodotBinaryInfo } from "./types.js";

export const SERVER_VERSION = pkg.version;

export function createGodotMcpServer(opts?: {
  defaultProjectPath?: string;
  godotPath?: string;
}): {
  server: McpServer;
  session: GameSessionManager;
  dispose: () => Promise<void>;
} {
  const server = new McpServer({ name: "godot-mcp", version: SERVER_VERSION });
  const docsCache = new GodotDocsCache();
  const session = new GameSessionManager();

  let godotPromise: Promise<GodotBinaryInfo> | null = null;
  const getGodot = (): Promise<GodotBinaryInfo> => {
    if (!godotPromise) {
      godotPromise = locateGodot(opts?.godotPath).catch((err) => {
        // Clear cached rejection so transient lookup failures can retry.
        godotPromise = null;
        throw err;
      });
    }
    return godotPromise;
  };

  const ctx: ToolContext = {
    getGodot,
    resolveProject: (projectPath?: string) => resolveProjectPath(projectPath ?? opts?.defaultProjectPath),
    docsCache,
    session,
  };

  registerProjectTools(server, ctx);
  registerSceneTools(server, ctx);
  registerPilotTools(server, ctx);

  let disposePromise: Promise<void> | null = null;
  const dispose = (): Promise<void> => {
    if (!disposePromise) {
      disposePromise = (async () => {
        if (session.isRunning()) {
          await session.stop().catch(() => {});
        }
        await server.close().catch(() => {});
      })();
    }
    return disposePromise;
  };

  return { server, session, dispose };
}
