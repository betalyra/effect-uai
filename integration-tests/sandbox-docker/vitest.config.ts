import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    // The first run pulls the kit, and a cloud sandbox takes a while to boot.
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
})
