import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.e2e.ts"],
    testTimeout: 45_000,
    // Vitest gives up after a second, which a sign-in can take on a busy machine. As long as the pages' own limit; a poll
    // still ends the moment its condition holds.
    expect: { poll: { timeout: 8_000 } },
  },
});
