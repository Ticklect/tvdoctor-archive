import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["fixtures/deep-qa/*.test.ts"],
    maxWorkers: 1,
    testTimeout: 30_000,
  },
});
