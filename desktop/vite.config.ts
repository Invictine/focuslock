import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    fs: { allow: [".."] },
    watch: {
      // Cargo and Tauri write here during development. Watching either path
      // reloads the page before Clerk can finish establishing a session.
      ignored: ["**/src-tauri/target/**", "**/src-tauri/gen/**"],
    },
  },
  envPrefix: ["VITE_"],
  build: {
    target: "es2021",
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        blocked: resolve(__dirname, "blocked.html"),
        "browser-repair": resolve(__dirname, "browser-repair.html"),
      },
      output: {
        manualChunks(id) {
          if (id.includes("targetIcons.json")) return "target-icons";
          if (id.includes("node_modules/@clerk/")) return "vendor-clerk";
          if (id.includes("node_modules/convex/")) return "vendor-convex";
          if (id.includes("node_modules/react/") || id.includes("node_modules/react-dom/")) return "vendor-react";
        },
      },
    },
  },
});
