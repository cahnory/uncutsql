// `report` writes docs/postgresql-corpus-report.md from the corpus; `report --check` exits
// non-zero when the committed report differs. `report --native` first loads every entry into
// native PostgreSQL, extracts those that load, and records the results in the manifest's `native`
// and `extract` fields. `--corpus` and
// `--output` override the paths. Only `--native` loads `pg` and the server helpers.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { analyzeEntry } from "./analyze.ts";
import { loadCorpus, writeNativeResults } from "./manifest.ts";
import { extractCell, nativeCell, renderReport, reportCommand } from "./render.ts";

const root = resolve(import.meta.dirname, "../../..");
export const defaultCorpus = resolve(import.meta.dirname, "../corpus");
export const defaultOutput = resolve(root, "docs/postgresql-corpus-report.md");

/** The report text for the corpus at `corpus`. */
export const generateReport = (corpus: string = defaultCorpus): string =>
  renderReport(loadCorpus(corpus).map(analyzeEntry));

/** Loads every entry of `corpus` on the configured server and records the results. */
const recordNative = async (corpus: string): Promise<void> => {
  const { externalCluster, resolveServerConfig, startEmbedded } =
    await import("@uncutsql/postgresql/native-testing");
  const { validateEntries } = await import("./native.ts");
  const config = resolveServerConfig(process.env);
  if (config.kind === "off") {
    process.stderr.write(`--native needs a PostgreSQL server: ${config.reason}\n`);
    process.exit(1);
  }
  const entries = loadCorpus(corpus);
  const cluster = config.kind === "embedded" ? await startEmbedded() : externalCluster(config.url);
  try {
    const results = await validateEntries(cluster, entries, (id, result) => {
      process.stdout.write(
        `${id}: ${nativeCell(result.native)}; extract ${extractCell(result.extract)}\n`,
      );
    });
    writeNativeResults(corpus, results);
  } finally {
    await cluster.stop();
  }
};

const { values } = parseArgs({
  options: {
    check: { default: false, type: "boolean" },
    corpus: { default: defaultCorpus, type: "string" },
    native: { default: false, type: "boolean" },
    output: { default: defaultOutput, type: "string" },
  },
});
if (values.check && values.native) {
  throw new Error("--check reads the recorded native field; it cannot be combined with --native");
}
if (values.native) {
  await recordNative(values.corpus);
}
const report = generateReport(values.corpus);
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
