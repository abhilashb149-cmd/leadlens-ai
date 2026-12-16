import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

// `npm run build:demo` produces one self-contained HTML file (dist-demo/index.html) for the hosted demo.
export default defineConfig(({ mode }) => ({
  plugins: mode === "demo" ? [react(), viteSingleFile({ removeViteModuleLoader: true })] : [react()],
  build: mode === "demo" ? { outDir: "dist-demo" } : {},
  server: { proxy: { "/api": "http://localhost:8000" } },
}));
