import { readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const files = [];
for (const directory of ["tests", "worker"]) {
  for (const entry of await readdir(new URL(`../${directory}/`, import.meta.url), { recursive: true })) {
    if (
      entry.endsWith(".test.mjs") &&
      !entry.endsWith(".integration.test.mjs") &&
      !entry.endsWith("admin-ui.test.mjs")
    ) {
      files.push(`${directory}/${entry}`);
    }
  }
}
const result = spawnSync(process.execPath, ["--test", ...files.sort()], { cwd: root, stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
