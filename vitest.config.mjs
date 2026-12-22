
import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: "./tests/wrangler.d1-test.jsonc"
      }
    })
  ],

  test: {
    include: [
      "tests/**/*.integration.test.mjs"
    ],
    maxWorkers: 1,
    testTimeout: 20000,
    hookTimeout: 20000,
    coverage: {
      provider: "istanbul",
      include: ["worker/**/*.js", "public/js/**/*.js"],
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "./coverage",
      thresholds: {
        statements: 90,
        branches: 90,
        functions: 90,
        lines: 90
      }
    }
  }
});
