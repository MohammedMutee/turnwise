import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: { "/api": { target: "http://localhost:3001", changeOrigin: true } },
  },
  optimizeDeps: { exclude: ["@ricky0123/vad-web", "onnxruntime-web"] },
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
