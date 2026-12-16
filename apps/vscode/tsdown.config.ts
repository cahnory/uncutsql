import { defineConfig } from "tsdown";
export default defineConfig({
  // jsonc-parser's `main` is a UMD build whose AMD branch requires `./impl/*` at run time; the
  // bundle has no such files, so bundle its ESM entry instead.
  alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
  clean: true,
  deps: { neverBundle: ["vscode"], onlyBundle: ["effect", "import-meta-resolve", "jsonc-parser"] },
  dts: false,
  entry: ["src/extension.ts"],
  format: ["cjs"],
  outExtensions: () => ({ js: ".cjs" }),
  platform: "node",
});
