import { defineConfig } from "vitest/config";

// A test ends when what it waits for has happened. The limit only ends one that hangs, so it leaves room for a machine
// that is busy with other work or whose disk is slow: many tests start programs of their own or wait for a sync.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 30_000 },
});
