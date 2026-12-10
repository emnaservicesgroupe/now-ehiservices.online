import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "tests/unit/**/*.test.ts"],
    fileParallelism: false, // DB roles are cluster-wide; DB-backed suites must not interleave
    environment: "node",
  },
});
