import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The sidecar serves dist/ and substitutes __HARNESS_TOKEN__ / __HARNESS_VERSION__
// in index.html. `base: "./"` keeps asset URLs relative so the same build works
// from the HTTP server, a LAN address, or Electron's file:// loader.
export default defineConfig({
  base: "./",
  plugins: [
    react(),
    {
      name: "harness-dev-token",
      transformIndexHtml(html) {
        if (!process.env.HARNESS_DEV_TOKEN) return html;
        return html.replaceAll("__HARNESS_TOKEN__", process.env.HARNESS_DEV_TOKEN).replaceAll("__HARNESS_VERSION__", "dev");
      },
    },
  ],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    cssCodeSplit: true,
    modulePreload: { polyfill: false },
    reportCompressedSize: true,
    chunkSizeWarningLimit: 400,
  },
  server: {
    // `npm run dev:web` against a running sidecar: proxy the API.
    proxy: { "/api": { target: process.env.HARNESS_URL || "http://127.0.0.1:8765", changeOrigin: false } },
  },
});
