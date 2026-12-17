import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/fastify.ts", "src/express.ts"],
    format: ["esm"],
    dts: false,
    clean: true,
  },
});
