import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [tailwindcss()],
  server: {
    proxy: {
      "/health": "http://127.0.0.1:9400",
      "/ws": { target: "ws://127.0.0.1:9400", ws: true },
    },
  },
});
