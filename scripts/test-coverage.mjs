import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const commands = [
  ["run", "--coverage"],
  ["run", "--config", "vitest.dom.config.mjs", "--coverage"]
];
let failed = false;

for (const args of commands) {
  const result = spawnSync(process.execPath, [vitest, ...args], {
    cwd: process.cwd(),
    stdio: "inherit"
  });
  if (result.error) {
    console.error("Falha ao iniciar a suite de cobertura:", result.error.message);
    failed = true;
  } else if (result.status !== 0) {
    failed = true;
  }
}

process.exitCode = failed ? 1 : 0;
