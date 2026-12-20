import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Baseline adjustment (P0-001 evidence): the 20s default times out under
    // parallel load on slow Windows hosts (migration/fence/harness tests).
    testTimeout: 60000,
    hookTimeout: 60000,
  },
});
