// `report` writes docs/syntax-coverage/<dialect>.md from the probe catalogs; `--check` exits non-zero
// when a committed report differs. SQLite probes run on node:sqlite on every run. `--native` runs the
// registered server catalogs and records each catalog digest in catalogs/<dialect>/native.json.
// `--dialect` restricts only that native run; `--output` overrides the report directory (used by tests).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { mysqlCatalog } from "../catalogs/mysql/index.ts";
import { postgresqlCatalog } from "../catalogs/postgresql/index.ts";
import { sqliteCatalog } from "../catalogs/sqlite/index.ts";
import { analyzeCatalog } from "./analyze.ts";
import type { Catalog } from "./catalog.ts";
import { catalogProblems } from "./catalog.ts";
import {
  digest,
  nativeRecordPath,
  nativeSentence,
  readNativeRecord,
  selectNativeCatalogs,
} from "./native-record.ts";
import type { NativeRecord, ServerDialect } from "./native-record.ts";
import { renderReport } from "./render.ts";
import { sqliteFailures } from "./sqlite-native.ts";

const command = "pnpm coverage:syntax";
const defaultOutput = resolve(import.meta.dirname, "../../../docs/syntax-coverage");

interface NativeCheck {
  readonly failures: readonly string[];
  readonly server: string;
}

type EmbeddedCheck = (
  catalog: Catalog,
  progress: (done: number, total: number) => void,
) => Promise<NativeCheck>;

const loaders: Readonly<Record<ServerDialect, () => Promise<{ embeddedCheck: EmbeddedCheck }>>> = {
  mysql: () => import("./mysql-native.ts"),
  postgresql: () => import("./postgresql-native.ts"),
};

const engineName = (dialect: ServerDialect) => (dialect === "mysql" ? "MySQL" : "PostgreSQL");

const fail = (lines: readonly string[]): never => {
  process.stderr.write(`${lines.join("\n")}\n`);
  return process.exit(1);
};

const runNative = async (catalog: Catalog) => {
  if (catalog.dialect === "sqlite") {
    return fail(["SQLite has no separate native record"]);
  }
  const { embeddedCheck } = await loaders[catalog.dialect]();
  const check = await embeddedCheck(catalog, (done, total) => {
    if (done % 50 === 0 || done === total) {
      process.stdout.write(`checked ${done} of ${total} forms\n`);
    }
  });
  if (check.failures.length > 0) {
    fail([
      `${check.failures.length} probes fail the check on ${engineName(catalog.dialect)} ${check.server}:`,
      ...check.failures,
    ]);
  }
  const record: NativeRecord = { digest: digest(catalog), server: check.server };
  const path = nativeRecordPath(catalog.dialect);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
};

const { values } = parseArgs({
  options: {
    check: { default: false, type: "boolean" },
    dialect: { type: "string" },
    native: { default: false, type: "boolean" },
    output: { default: defaultOutput, type: "string" },
  },
});

const catalogs = [sqliteCatalog, postgresqlCatalog];
// MSC-07 adds mysqlCatalog to the report catalogs above.
const nativeCatalogs = [postgresqlCatalog, mysqlCatalog];
const problems = [sqliteCatalog, postgresqlCatalog, mysqlCatalog].flatMap((catalog) =>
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
  const selection = selectNativeCatalogs(nativeCatalogs, values.dialect);
  const selected = "error" in selection ? fail([selection.error]) : selection.catalogs;
  for (const catalog of selected) {
    await runNative(catalog);
  }
} else if (values.dialect !== undefined) {
  fail(["--dialect requires --native"]);
}

const stale: string[] = [];
for (const catalog of catalogs) {
  const record = catalog.dialect === "sqlite" ? undefined : readNativeRecord(catalog.dialect);
  const text = renderReport(
    catalog,
    analyzeCatalog(catalog),
    nativeSentence(catalog, record, command),
    command,
  );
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
