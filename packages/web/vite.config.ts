import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      { find: "@", replacement: path.resolve(__dirname, "./src") },
      // The shared package's source, not its CommonJS build: the page imports
      // code from it (the search operators), and Vite serves only ES modules.
      { find: /^@theaiinc\/missive-core$/, replacement: path.resolve(__dirname, "../core/src/index.ts") },
    ],
  },
  server: {
    port: 5173,
    proxy: {
      "/auth": { target: "http://localhost:4000" },
      // The edge Worker serves /avatar in production (packages/edge/src/avatar.ts); in dev, straight to Gravatar.
      "^/avatar/": {
        target: "https://gravatar.com",
        changeOrigin: true,
        rewrite: (path) => `${path}?s=96&d=404&r=g`,
      },
      "/api": {
        target: "http://localhost:4000",
        changeOrigin: true,
        timeout: 120000,
        proxyTimeout: 120000,
      },
    },
  },
});