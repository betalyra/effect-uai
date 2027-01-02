import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    // The first run pulls the sandbox image.
    testTimeout: 300_000,
    hookTimeout: 60_000,
  },
})
