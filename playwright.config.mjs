import { createServer } from "node:net";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { defineConfig } from "@playwright/test";

async function availablePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const { port } = server.address();
  await new Promise((resolveClose, reject) => {
    server.close(error => error ? reject(error) : resolveClose());
  });
  return port;
}

const port = process.env.PLAYWRIGHT_PORT
  ? Number(process.env.PLAYWRIGHT_PORT)
  : await availablePort();
const stateDirectory = process.env.PLAYWRIGHT_D1_DIR ||
  resolve(".cache", `playwright-e2e-${randomUUID()}`);
const baseURL = `http://127.0.0.1:${port}`;

process.env.PLAYWRIGHT_D1_DIR = stateDirectory;
process.env.PLAYWRIGHT_PORT = String(port);

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [
    ["list"],
    ["html", { outputFolder: "playwright-report", open: "never" }]
  ],
  outputDir: "test-results",
  use: {
    baseURL,
    browserName: "chromium",
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure"
  },
  webServer: {
    command: "node scripts/playwright-server.mjs",
    url: `${baseURL}/api/plans`,
    timeout: 120_000,
    reuseExistingServer: false,
    env: {
      PLAYWRIGHT_D1_DIR: stateDirectory,
      PLAYWRIGHT_PORT: String(port)
    },
    stdout: "pipe",
    stderr: "pipe"
  }
});
