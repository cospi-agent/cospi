import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: here("."),
  base: "/panel/",
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": here("./src") } },
  build: { outDir: here("../dist"), emptyOutDir: true },
  server: {
    // dev 时直连 daemon 数据面(prod 由 daemon 同源托管,无需代理)
    proxy: {
      "/v1/auth": "http://127.0.0.1:3470",
      "/panel/state": "http://127.0.0.1:3470",
      "/panel/events": "http://127.0.0.1:3470",
      "/panel/audit": "http://127.0.0.1:3470",
    },
  },
});
