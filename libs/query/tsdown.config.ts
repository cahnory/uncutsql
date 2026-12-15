import { defineConfig } from "tsdown";

export default defineConfig({
  clean: true,
  deps: { neverBundle: true },
  dts: true,
  entry: ["src/index.ts", "src/codegen.ts"],
  // The published ESM and CommonJS exports share a single declaration file.
  format: { cjs: {}, esm: { dts: false } },
  platform: "neutral",
});
