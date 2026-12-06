import { defineConfig } from "tsup";
import fs from "node:fs/promises";
import path from "node:path";

export default defineConfig({
  entry: ["src/cli.ts", "src/index.ts"],
  format: ["esm"],
  clean: true,
  dts: true,
  async onSuccess() {
    const srcDir = path.resolve("src/gdscript");
    const destDir = path.resolve("dist/gdscript");
    await fs.mkdir(destDir, { recursive: true });
    const entries = await fs.readdir(srcDir).catch(() => [] as string[]);
    await Promise.all(
      entries
        .filter((f) => f.endsWith(".gd"))
        .map((f) => fs.copyFile(path.join(srcDir, f), path.join(destDir, f))),
    );
  },
});
