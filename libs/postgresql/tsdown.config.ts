import { defineConfig } from "tsdown";

export default defineConfig({
  clean: true,
  deps: { neverBundle: true },
  dts: true,
  entry: ["src/index.ts", "src/tokens.ts", "src/language-service.ts"],
  exports: {
    // The native test harness is a development-only export for the driver's tests; it is never
    // published.
    customExports: (exports, { isPublish }) =>
      isPublish ? exports : { ...exports, "./native-testing": "./tests/native/server.ts" },
    devExports: true,
  },
  format: ["cjs", "esm"],
  platform: "neutral",
});
