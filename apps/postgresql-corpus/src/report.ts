// `report` writes docs/postgresql-corpus-report.md from the corpus; `report --check` exits
// non-zero when the committed report differs. `--corpus` and `--output` override the paths.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { analyzeEntry } from "./analyze.ts";
import { loadCorpus } from "./manifest.ts";
import { renderReport, reportCommand } from "./render.ts";

const root = resolve(import.meta.dirname, "../../..");
export const defaultCorpus = resolve(import.meta.dirname, "../corpus");
export const defaultOutput = resolve(root, "docs/postgresql-corpus-report.md");

/** The report text for the corpus at `corpus`. */
export const generateReport = (corpus: string = defaultCorpus): string =>
  renderReport(loadCorpus(corpus).map(analyzeEntry));

const { values } = parseArgs({
  options: {
    check: { default: false, type: "boolean" },
    corpus: { default: defaultCorpus, type: "string" },
    output: { default: defaultOutput, type: "string" },
  },
});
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
