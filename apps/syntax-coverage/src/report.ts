// `report` writes docs/syntax-coverage/<dialect>.md from the probe catalogs; `--check` exits non-zero
// when a committed report differs. SQLite probes run on node:sqlite on every run. `--native` runs
// the PostgreSQL probes on a PostgreSQL server and records the catalog digest it checked in
// catalogs/postgresql/native.json. `--output` overrides the report directory (used by tests).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { postgresqlCatalog } from "../catalogs/postgresql/index.ts";
import { sqliteCatalog } from "../catalogs/sqlite/index.ts";
import { analyzeCatalog } from "./analyze.ts";
import type { Catalog } from "./catalog.ts";
import { catalogProblems } from "./catalog.ts";
import { renderReport } from "./render.ts";
import { sqliteFailures } from "./sqlite-native.ts";

const command = "pnpm coverage:syntax";
const defaultOutput = resolve(import.meta.dirname, "../../../docs/syntax-coverage");
const nativeRecord = resolve(import.meta.dirname, "../catalogs/postgresql/native.json");

interface NativeRecord {
  readonly digest: string;
  readonly server: string;
}

const digest = (catalog: Catalog) =>
  createHash("sha256").update(JSON.stringify(catalog)).digest("hex");

const skipped = (catalog: Catalog) =>
  catalog.sections
    .flatMap((section) => section.items)
    .filter((item) => item.skipNative !== undefined)
    .reduce((sum, item) => sum + item.probes.length + (item.rejects?.length ?? 0), 0);

const except = (catalog: Catalog) => {
  const count = skipped(catalog);
  return count === 0
    ? ""
    : `, except ${count} probe${count === 1 ? "" : "s"} that cannot run there (see \`skipNative\` in the catalog)`;
};

const readRecord = (): NativeRecord | undefined =>
  existsSync(nativeRecord)
    ? (JSON.parse(readFileSync(nativeRecord, "utf8")) as NativeRecord)
    : undefined;

const nativeSentence = (catalog: Catalog): string => {
  if (catalog.dialect === "sqlite") {
    return `Every report run checks the probes on node:sqlite${except(catalog)}.`;
  }
  const record = readRecord();
  return record?.digest === digest(catalog)
    ? `The probes were checked on PostgreSQL ${record.server}${except(catalog)}.`
    : `The probes changed since the last check on PostgreSQL: run \`${command} --native\`.`;
};

const fail = (lines: readonly string[]): never => {
  process.stderr.write(`${lines.join("\n")}\n`);
  return process.exit(1);
};

const runNative = async (catalog: Catalog) => {
  const { embeddedCheck } = await import("./postgresql-native.ts");
  const check = await embeddedCheck(catalog, (done, total) => {
    if (done % 50 === 0 || done === total) {
      process.stdout.write(`checked ${done} of ${total} forms\n`);
    }
  });
  if (check.failures.length > 0) {
    fail([
      `${check.failures.length} probes fail the check on PostgreSQL ${check.server}:`,
      ...check.failures,
    ]);
  }
  const record: NativeRecord = { digest: digest(catalog), server: check.server };
  writeFileSync(nativeRecord, `${JSON.stringify(record, null, 2)}\n`);
};

const { values } = parseArgs({
  options: {
    check: { default: false, type: "boolean" },
    native: { default: false, type: "boolean" },
    output: { default: defaultOutput, type: "string" },
  },
});

const catalogs = [sqliteCatalog, postgresqlCatalog];
const problems = catalogs.flatMap((catalog) =>
  catalogProblems(catalog).map((problem) => `${catalog.dialect}: ${problem}`),
);
if (problems.length > 0) {
  fail(["The probe catalogs have mistakes:", ...problems]);
}
const invalid = sqliteFailures(sqliteCatalog);
if (invalid.length > 0) {
  fail([`${invalid.length} SQLite probes fail the check on node:sqlite:`, ...invalid]);
}
if (values.native) {
  if (values.check) {
    fail(["--check reads the recorded native check; it cannot be combined with --native"]);
  }
  await runNative(postgresqlCatalog);
}

const stale: string[] = [];
for (const catalog of catalogs) {
  const text = renderReport(catalog, analyzeCatalog(catalog), nativeSentence(catalog), command);
  const path = join(values.output, `${catalog.dialect}.md`);
  if (values.check) {
    if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
      stale.push(`${relative(process.cwd(), path)} is stale; run \`${command}\``);
    }
  } else {
    mkdirSync(values.output, { recursive: true });
    writeFileSync(path, text);
    process.stdout.write(`wrote ${relative(process.cwd(), path)}\n`);
  }
}
if (stale.length > 0) {
  fail(stale);
}
