import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],

  // Tauri 开发服务器端口固定为 1420
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      // 避免监视 src-tauri 内的 Rust 文件触发重载
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: "es2021",
    outDir: "dist",
  },
});
