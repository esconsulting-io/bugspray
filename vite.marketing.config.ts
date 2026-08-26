import path from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  root: "apps/marketing",
  publicDir: path.resolve(import.meta.dirname, "apps/web/public"),
  build: {
    outDir: "../../dist/marketing",
    emptyOutDir: true
  },
  server: {
    host: "127.0.0.1",
    port: 4173
  }
});
