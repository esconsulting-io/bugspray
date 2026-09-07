import react from "@vitejs/plugin-react";
import path from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  root: "apps/web",
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "apps/web/src"),
      "@shared": path.resolve(import.meta.dirname, "apps/shared")
    }
  },
  build: {
    outDir: "../../dist/web",
    emptyOutDir: true
  },
  server: {
    host: "127.0.0.1",
    hmr: process.env.VITE_HMR_PORT ? { port: Number(process.env.VITE_HMR_PORT) } : undefined,
    port: 3737
  }
});
