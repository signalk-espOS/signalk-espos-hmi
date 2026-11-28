import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const page = (name: string): string =>
  fileURLToPath(new URL(`webapp/${name}.html`, import.meta.url));

// Signal K serves public/ at /signalk-espos-hmi/, so every URL in the
// bundle stays relative.
export default defineConfig({
  root: "webapp",
  base: "./",
  build: {
    outDir: "../public",
    emptyOutDir: true,
    target: "es2022",
    // The helm page, and the chartplotter tile with its settings panel.
    rolldownOptions: {
      input: {
        index: page("index"),
        tile: page("tile"),
        "tile-config": page("tile-config"),
      },
    },
  },
  server: {
    proxy: {
      "/signalk": {
        target: process.env.SIGNALK_DEV_URL ?? "http://127.0.0.1:3000",
        ws: true,
      },
      "/plugins": process.env.SIGNALK_DEV_URL ?? "http://127.0.0.1:3000",
    },
  },
});
