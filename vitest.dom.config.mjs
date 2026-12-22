import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/admin-ui.test.mjs"],
    environment: "node",
    coverage: {
      provider: "istanbul",
      include: ["public/admin/admin.js"],
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "./coverage/admin-ui",
      thresholds: {
        statements: 90,
        branches: 90,
        functions: 90,
        lines: 90
      }
    }
  }
});
