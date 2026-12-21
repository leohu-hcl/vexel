import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const repoRoot = resolve(__dirname, "../..");

export default defineConfig({
  plugins: [react(), tailwindcss()],
  optimizeDeps: {
    exclude: [
      "@vexel/sdk",
      "@vexel/contracts",
      "@vexel/ui-kit",
      "@vexel/plugin-workspace-local",
      "@vexel/plugin-workspace-nas",
      "@vexel/plugin-versioning",
      "@vexel/plugin-viewer-image-diff",
      "@vexel/plugin-viewer-spine",
      "@vexel/plugin-viewer-rich-formats",
      "@vexel/plugin-tools-canvas",
      "@vexel/plugin-tools-diagnostics",
      "@vexel/plugin-workflow-review",
      "@vexel/plugin-workflow-agent",
    ],
  },
  server: {
    port: 1422,
    strictPort: true,
    fs: {
      allow: [repoRoot],
    },
    watch: {
      ignored: ["!**/plugins/**", "!**/packages/**"],
    },
  },
});
