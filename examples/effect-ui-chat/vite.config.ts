import { defineConfig } from "vite"

// The page on :4340, server.ts on :4345 (off the other examples' ports); the page proxies to it.
export default defineConfig({
  server: {
    port: 4340,
    proxy: { "/api": "http://localhost:4345" },
    // Follow the `link:`ed packages out of this folder.
    fs: { allow: ["../.."] },
  },
})
