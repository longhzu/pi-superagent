import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Resolve junctions/symlinks so rollup input and outDir share one path base.
export default defineConfig({
  root: realpathSync(fileURLToPath(new URL(".", import.meta.url))),
  plugins: [react()],
  resolve: { dedupe: ["react", "react-dom"] },
  server: { host: "127.0.0.1", port: 5173, proxy: { "/api": process.env.PI_SUPERAGENT_API_ORIGIN ?? "http://127.0.0.1:4317" } },
  build: { target: "es2022" },
  // P0-054: hook tests need one React instance shared with react-dom inside vitest.
  test: {
    server: { deps: { inline: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", /react/] } },
  },
});
