import { defineConfig } from "tsdown";

export default defineConfig({
  clean: true,
  deps: { neverBundle: true },
  dts: true,
  entry: ["src/index.ts", "src/tokens.ts", "src/language-service.ts"],
  exports: {
    // The conformance corpus and the native test harness are development-only exports for the
    // tests. tsdown regenerates the exports from the entries on every build, which would prune
    // them, so they are added back here — and only outside publish, never in publishConfig.
    customExports: (exports, { isPublish }) =>
      isPublish
        ? exports
        : {
            ...exports,
            "./conformance": "./tests/conformance/corpus.ts",
            "./native-testing": "./tests/native/server.ts",
          },
    devExports: true,
  },
  format: ["cjs", "esm"],
  platform: "neutral",
});
