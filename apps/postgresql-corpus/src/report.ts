// `report` writes docs/postgresql-corpus-report.md from the corpus; `report --check` exits
// non-zero when the committed report differs. `report --native` first loads every entry into
// native PostgreSQL, extracts those that load, and records the results in the manifest's `native`
// and `extract` fields. `--corpus` and
// `--output` override the paths. Only `--native` loads `pg` and the server helpers.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { Cause, Data, Effect, Exit } from "effect";

import { analyzeEntry } from "./analyze.ts";
import { loadCorpus, writeNativeResults } from "./manifest.ts";
import { extractCell, nativeCell, renderReport, reportCommand } from "./render.ts";

export const defaultCorpus = resolve(import.meta.dirname, "../corpus");
export const defaultOutput = resolve(
  import.meta.dirname,
  "../../../docs/postgresql-corpus-report.md",
);

/** The report text for the corpus at `corpus`. */
export const generateReport = (corpus: string = defaultCorpus) =>
  Effect.map(loadCorpus(corpus), (entries) => renderReport(entries.map(analyzeEntry)));

/** A failure of the native server, its helpers or the native check. */
class NativeError extends Data.TaggedError("NativeError")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

/** `--check` and `--native` were both given. */
class ArgumentConflict extends Data.TaggedError("ArgumentConflict")<{
  readonly message: string;
}> {}

const native = <A>(body: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) =>
      new NativeError({ cause, message: cause instanceof Error ? cause.message : String(cause) }),
    try: body,
  });

/** Loads every entry of `corpus` on the configured server and records the results. */
const recordNative = (corpus: string) =>
  Effect.gen(function* () {
    const { externalCluster, resolveServerConfig, startEmbedded } = yield* native(
      () => import("@uncutsql/postgresql/native-testing"),
    );
    const { validateEntries } = yield* native(() => import("./native.ts"));
    const config = resolveServerConfig(process.env);
    if (config.kind === "off") {
      process.stderr.write(`--native needs a PostgreSQL server: ${config.reason}\n`);
      process.exit(1);
    }
    const entries = yield* loadCorpus(corpus);
    const cluster = yield* native(async () =>
      config.kind === "embedded" ? startEmbedded() : externalCluster(config.url),
    );
    const recorded = yield* Effect.exit(
      Effect.flatMap(
        native(() =>
          validateEntries(cluster, entries, (id, result) => {
            process.stdout.write(
              `${id}: ${nativeCell(result.native)}; extract ${extractCell(result.extract)}\n`,
            );
          }),
        ),
        (results) => writeNativeResults(corpus, results),
      ),
    );
    yield* native(() => cluster.stop());
    return yield* recorded;
  });

const { values } = parseArgs({
  options: {
    check: { default: false, type: "boolean" },
    corpus: { default: defaultCorpus, type: "string" },
    native: { default: false, type: "boolean" },
    output: { default: defaultOutput, type: "string" },
  },
});

const main = Effect.gen(function* () {
  if (values.check && values.native) {
    return yield* new ArgumentConflict({
      message: "--check reads the recorded native field; it cannot be combined with --native",
    });
  }
  if (values.native) {
    yield* recordNative(values.corpus);
  }
  const report = yield* generateReport(values.corpus);
  const shown = relative(process.cwd(), values.output) || values.output;
  if (values.check) {
    if (!existsSync(values.output) || readFileSync(values.output, "utf8") !== report) {
      process.stderr.write(`${shown} is stale; run \`${reportCommand}\` and commit the result.\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write(`${shown} is up to date.\n`);
    }
  } else {
    writeFileSync(values.output, report);
    process.stdout.write(`Wrote ${shown}.\n`);
  }
});

const exit = await Effect.runPromiseExit(main);
if (Exit.isFailure(exit)) {
  const error = Cause.squash(exit.cause);
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
