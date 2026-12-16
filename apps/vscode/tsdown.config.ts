import { defineConfig } from "tsdown";
export default defineConfig({
  clean: true,
  deps: { neverBundle: ["vscode"], onlyBundle: ["effect", "import-meta-resolve", "jsonc-parser"] },
  dts: false,
  entry: ["src/extension.ts"],
  format: ["cjs"],
  outExtensions: () => ({ js: ".cjs" }),
  platform: "node",
});
