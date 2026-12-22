import { rmSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const stateDirectory = process.env.PLAYWRIGHT_D1_DIR;
const port = Number(process.env.PLAYWRIGHT_PORT);

function isOwnedStateDirectory(directory) {
  if (!directory || !isAbsolute(directory)) return false;
  const cacheDirectory = resolve(root, ".cache");
  const relativePath = relative(cacheDirectory, directory);
  return relativePath.startsWith("playwright-e2e-") &&
    !relativePath.startsWith(`..${sep}`) &&
    relativePath !== ".." &&
    !relativePath.includes(sep);
}

if (!isOwnedStateDirectory(stateDirectory) || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("Configuração local do Playwright inválida.");
  process.exit(1);
}

const commonArgs = [
  "--config", "wrangler.e2e.jsonc",
  "--local",
  "--persist-to", stateDirectory
];
const migration = spawnSync(process.execPath, [
  wrangler,
  "d1", "migrations", "apply", "DB",
  ...commonArgs,
  "--force"
], { cwd: root, stdio: "inherit", env: process.env });

if (migration.error || migration.status !== 0) {
  rmSync(stateDirectory, { recursive: true, force: true });
  console.error("Falha ao preparar somente a D1 local descartável do Playwright.");
  process.exit(migration.status ?? 1);
}

const server = spawn(process.execPath, [
  wrangler,
  "dev",
  ...commonArgs,
  "--env-file", "tests/e2e.vars",
  "--ip", "127.0.0.1",
  "--port", String(port),
  "--log-level", "error",
  "--show-interactive-dev-session=false"
], { cwd: root, stdio: "inherit", env: process.env });

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    stopping = true;
    server.kill(signal);
  });
}

server.once("error", error => {
  console.error("Falha ao iniciar Wrangler local:", error.message);
  rmSync(stateDirectory, { recursive: true, force: true });
  process.exitCode = 1;
});

server.once("exit", (code, signal) => {
  rmSync(stateDirectory, { recursive: true, force: true });
  if (!stopping) process.exitCode = code ?? (signal ? 1 : 0);
});
