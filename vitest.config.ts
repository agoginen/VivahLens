import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const pkg = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@vivahlens/core": pkg("core"),
      "@vivahlens/ingest": pkg("ingest"),
      "@vivahlens/render": pkg("render"),
      "@vivahlens/delivery": pkg("delivery"),
      "@vivahlens/rekognition": pkg("rekognition"),
      "@vivahlens/llm": pkg("llm"),
      "@vivahlens/imagen": pkg("imagen"),
      "@vivahlens/adobe": pkg("adobe"),
      "@vivahlens/app": pkg("app"),
    },
  },
  test: { include: ["packages/*/src/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 30_000 },
});