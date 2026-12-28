// `report` writes docs/syntax-coverage/<dialect>.md from the probe catalogs; `--check` exits non-zero
// when a committed report differs. SQLite probes run on node:sqlite on every run. `--native` runs the
// registered server catalogs and records each catalog digest in catalogs/<dialect>/native.json.
// `--dialect` restricts only that native run; `--output` overrides the report directory (used by tests).
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";

import { mysqlCatalog } from "../catalogs/mysql/index.ts";
import { postgresqlCatalog } from "../catalogs/postgresql/index.ts";
import { sqliteCatalog } from "../catalogs/sqlite/index.ts";
import { analyzeCatalog } from "./analyze.ts";
import type { SectionResult } from "./analyze.ts";
import type { Catalog } from "./catalog.ts";
import { catalogProblems, splitSections } from "./catalog.ts";
import {
  digest,
  nativeRecordPath,
  nativeSentence,
  readNativeRecord,
  selectNativeCatalogs,
} from "./native-record.ts";
import type { NativeRecord, ServerDialect } from "./native-record.ts";
import type { PostgresqlWorkerData } from "./postgresql-worker.ts";
import { renderReport } from "./render.ts";
import type { SqliteWorkerData, SqliteWorkerMessage } from "./sqlite-worker.ts";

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

const sentenceOf = (catalog: Catalog) =>
  nativeSentence(
    catalog,
    catalog.dialect === "sqlite" ? undefined : readNativeRecord(catalog.dialect),
    command,
  );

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

const problems = [sqliteCatalog, postgresqlCatalog, mysqlCatalog].flatMap((catalog) =>
  catalogProblems(catalog).map((problem) => `${catalog.dialect}: ${problem}`),
);
if (problems.length > 0) {
  fail(["The probe catalogs have mistakes:", ...problems]);
}

/** Starts the worker `file` and resolves to the one message it posts; a failed worker rejects. */
const startWorker = async <Message>(
  file: string,
  name: string,
  workerData: unknown,
): Promise<Message> => {
  const worker = new Worker(new URL(file, import.meta.url), { workerData });
  // Both reject on the worker's `error`; a message is always delivered before `exit`.
  const [message] = (await Promise.race([
    once(worker, "message"),
    once(worker, "exit").then(() => []),
  ])) as [Message?];
  return message ?? fail([`The ${name} worker exited without a result`]);
};

// The SQLite half runs in a worker, beside the PostgreSQL half.
const startSqlite = async (): Promise<string> => {
  const workerData: SqliteWorkerData = {
    command,
    nativeSentence: sentenceOf(sqliteCatalog),
  };
  const message = await startWorker<SqliteWorkerMessage>(
    "./sqlite-worker.ts",
    "SQLite",
    workerData,
  );
  return "failures" in message
    ? fail([
        `${message.failures.length} SQLite probes fail the check on node:sqlite:`,
        ...message.failures,
      ])
    : message.text;
};

/** Threads that share the PostgreSQL analysis: this one and `postgresqlParts - 1` workers. */
const postgresqlParts = 2;

const analyzePostgresql = async (): Promise<SectionResult[]> => {
  const parts = splitSections(postgresqlCatalog.sections, postgresqlParts);
  // This thread takes the last part, the slowest one: its modules are loaded, while a worker first
  // loads its own. Workers start before this thread's analysis, which is synchronous.
  const workers = parts.slice(0, -1).map((_, part) => {
    const workerData: PostgresqlWorkerData = { part, parts: postgresqlParts };
    return startWorker<SectionResult[]>("./postgresql-worker.ts", "PostgreSQL", workerData);
  });
  const own = analyzeCatalog({ ...postgresqlCatalog, sections: parts.at(-1)! });
  return [...(await Promise.all(workers)), own].flat();
};

const renderPostgresql = async () => {
  const results = await analyzePostgresql();
  return renderReport(postgresqlCatalog, results, sentenceOf(postgresqlCatalog), command);
};

const renderMysql = () =>
  renderReport(mysqlCatalog, analyzeCatalog(mysqlCatalog), sentenceOf(mysqlCatalog), command);

const sqlite = startSqlite();
if (values.native) {
  // A SQLite failure stops the run before the native check, whose record the sentence reads.
  await sqlite;
  if (values.check) {
    fail(["--check reads the recorded native check; it cannot be combined with --native"]);
  }
  const selection = selectNativeCatalogs([postgresqlCatalog, mysqlCatalog], values.dialect);
  const selected = "error" in selection ? fail([selection.error]) : selection.catalogs;
  for (const catalog of selected) {
    await runNative(catalog);
  }
} else if (values.dialect !== undefined) {
  fail(["--dialect requires --native"]);
}
const postgresqlText = await renderPostgresql();
const reports = [
  { dialect: sqliteCatalog.dialect, text: await sqlite },
  { dialect: postgresqlCatalog.dialect, text: postgresqlText },
  { dialect: mysqlCatalog.dialect, text: renderMysql() },
];

const stale: string[] = [];
for (const { dialect, text } of reports) {
  const path = join(values.output, `${dialect}.md`);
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
