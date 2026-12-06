import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DEFAULT_PROJECT_GODOT = `config_version=5

[application]

config/name="FixtureProject"
config/features=PackedStringArray("4.3", "GL Compatibility")

[rendering]

renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
`;

export async function createTempGodotProject(
  files: Record<string, string> = {},
): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "godot-mcp-fixture-"));
  const mergedFiles: Record<string, string> = {
    "project.godot": DEFAULT_PROJECT_GODOT,
    ...files,
  };

  for (const [relPath, content] of Object.entries(mergedFiles)) {
    const absPath = path.join(dir, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content, "utf8");
  }

  return {
    dir,
    cleanup: async () => {
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}
