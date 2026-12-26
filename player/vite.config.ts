import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { licences } from "../scripts/licences/vite.ts";

// The player's SPA (docs/player.md §2.9): a second Vite root next to web/. `pnpm dev:player` proxies the API and the
// media prefix to a running `loge player` (LOGE_PLAYER_URL, default the public listener on 8090).
const root = fileURLToPath(new URL(".", import.meta.url));
const target = process.env.LOGE_PLAYER_URL ?? "http://127.0.0.1:8090";

export default defineConfig({
  root,
  plugins: [
    tanstackRouter({
      target: "react",
      autoCodeSplitting: true,
      routesDirectory: `${root}src/routes`,
      generatedRouteTree: `${root}src/routeTree.gen.ts`,
    }),
    react(),
    tailwindcss(),
    licences("Loge player"),
  ],
  build: {
    outDir: `${root}dist`,
    emptyOutDir: true,
    // No data: URIs for fonts or images: everything stays under the CSP's 'self'.
    assetsInlineLimit: 0,
  },
  server: {
    port: 5174,
    strictPort: true,
    proxy: { "/api": { target }, "/jf": { target } },
  },
});
