// The apply-loop external checks (ADR 0038 Decisions 2 and 3, adapted to MySQL) against a
// statement-recording fake connection, provided through the internal ConnectionOpener seam
// (connection-opener.ts, relatively imported and not package-exported): the whole executor runs
// without a server, and every statement the loop issues is recorded and asserted in order. No
// native test runs here.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { dialect } from "@uncutsql/mysql";

import { ConnectionOpener } from "../src/connection-opener.ts";
import type { MysqlConnection, MysqlSessionSettings, MysqlTarget } from "../src/connection.ts";
import { lowerCaseNamesMessage, sessionSqlMode } from "../src/connection.ts";
import { connectionCatalogIdentityQuery } from "../src/connection.ts";
import { MysqlExecutionError } from "../src/error.ts";
import { mysqlExternalCatalogQueries } from "../src/externals.ts";
import { mysqlExecutor, mysqlProfile } from "../src/index.ts";
import { databaseList } from "../src/inspect.ts";

type Row = Readonly<Record<string, unknown>>;

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (ast) => dialect.toDatabaseSchema(ast)));

const TARGET = "mysql://app@localhost/shop?socket=%2Ftmp%2Ffake.sock";
const SECRET_TARGET = "mysql://app:secret@localhost/shop?socket=%2Ftmp%2Ffake.sock";

// ---------------------------------------------------------------------------
// Catalog-row fixtures in the proven INFORMATION_SCHEMA shapes.

const tableRow = (over: Readonly<Record<string, unknown>> = {}): Row => ({
  db: "ext_words",
  engine: "InnoDB",
  name: "p",
  options: "",
  type: "BASE TABLE",
  ...over,
});

const liveColumn = (db: string, tbl: string, name: string, type: string): Row => ({
  charset: null,
  collation: null,
  db,
  name,
  nullable: "NO",
  tbl,
  type,
});

const liveStat = (db: string, tbl: string, name: string, position: number, col: string): Row => ({
  col,
  db,
  expression: null,
  name,
  nonUnique: 0,
  position,
  subPart: null,
  tbl,
});

// ---------------------------------------------------------------------------
// The statement-recording fake server. Core statements (session, identity, locks, history and
// progress reads and writes, introspection and fingerprint reads) are answered here; anything
// else — the external catalog reads and the migration DDL — defers to the test's `answer`, which
// returns undefined for statements it does not know (then the fake throws).

const historyColumns: readonly (readonly [string, string])[] = [
  ["id", "int"],
  ["sha256", "char(64)"],
  ["dialect", "varchar(64)"],
  ["format_version", "int"],
  ["database_json", "longtext"],
  ["catalog_json", "longtext"],
  ["server_version", "varchar(64)"],
  ["applied_at", "datetime(6)"],
];

const progressColumns: readonly (readonly [string, string])[] = [
  ["id", "int"],
  ["sha256", "char(64)"],
  ["direction", "varchar(4)"],
  ["statements_total", "int"],
  ["statements_done", "int"],
  ["database_json", "longtext"],
  ["catalog_json", "longtext"],
  ["last_error", "text"],
  ["updated_at", "datetime(6)"],
];

const validationRows = (table: string): Row[] =>
  (table === "__uncutsql_migrations" ? historyColumns : progressColumns).map(
    ([name, type], index) => ({
      col_key: index === 0 ? "PRI" : "",
      coll: /^(char|varchar|text|longtext)\b/.test(type) ? "utf8mb4_bin" : null,
      dflt: null,
      extra: "",
      generation: "",
      name,
      nullable: name === "last_error" ? "YES" : "NO",
      type,
    }),
  );

const unquote = (value: string): string => value.replaceAll("''", "'").replaceAll("\\\\", "\\");

const EMPTY_SNAPSHOT = JSON.stringify({ namespaces: [], tables: [] });

/** A scripted history row of `migration`, as the history table writes it. */
const historyRow = (migration: MigrationSource): Row => ({
  catalog_json: "{}",
  database_json: EMPTY_SNAPSHOT,
  dialect: "mysql",
  format_version: 1,
  id: migration.id,
  server_version: "8.4.13",
  sha256: migration.sha256,
});

/** A scripted progress row of `migration` in `direction` after `done` of `total` statements. */
const progressRow = (
  migration: MigrationSource,
  direction: "down" | "up",
  done: number,
  total: number,
): Row => ({
  catalog_json: "{}",
  database_json: EMPTY_SNAPSHOT,
  direction,
  id: migration.id,
  last_error: null,
  sha256: migration.sha256,
  statements_done: done,
  statements_total: total,
});

interface FakeServer {
  readonly connection: MysqlConnection;
  readonly existingTables: Set<string>;
  readonly historyRows: Row[];
  readonly openerCalls: { settings: MysqlSessionSettings | undefined; target: MysqlTarget }[];
  progressRow: Row | undefined;
  readonly statements: string[];
}

const fakeServer = (
  answer: (sql: string, statements: readonly string[]) => readonly Row[] | undefined,
  init: {
    catalogIdentityRows?: Row[];
    connectionDb?: string;
    existingTables?: string[];
    historyRows?: Row[];
    lowerCaseTableNames?: number;
    managedDatabases?: string[];
    progressRow?: Row;
  } = {},
): FakeServer => {
  const statements: string[] = [];
  const openerCalls: { settings: MysqlSessionSettings | undefined; target: MysqlTarget }[] = [];
  const historyRows = [...(init.historyRows ?? [])];
  const existingTables = new Set(init.existingTables ?? []);
  let currentProgress = init.progressRow;
  // The introspection and fingerprint statements for the managed databases only: by default the
  // connection database `shop` and the desired namespace `app`; an external-only desired model
  // introspects just the connection database. The external database must never appear.
  const managed = databaseList(init.managedDatabases ?? ["shop", "app"]);
  const introspection = new Map(
    Object.entries(mysqlProfile.introspection.queries(managed)).map(([key, sql]) => [sql, key]),
  );
  const fingerprint = new Set(Object.values(mysqlProfile.fingerprint(managed)));
  const connection: MysqlConnection = {
    close: async () => {},
    destroy: () => {},
    query: async (sql) => {
      statements.push(sql);
      // Session setup, version, identity and locks.
      if (sql === "SELECT @@SESSION.lock_wait_timeout AS lock_wait_timeout") {
        return [{ lock_wait_timeout: 31536000 }];
      }
      if (sql.startsWith("SELECT @@SESSION.character_set_client")) {
        return [
          {
            character_set_client: "utf8mb4",
            character_set_connection: "utf8mb4",
            character_set_results: "utf8mb4",
            collation_connection: "utf8mb4_0900_ai_ci",
            foreign_key_checks: 1,
            lock_wait_timeout: 5,
            sql_mode: sessionSqlMode,
          },
        ];
      }
      if (sql.startsWith("SET ")) {
        return [];
      }
      if (sql === "SELECT VERSION() AS version") {
        return [{ version: "8.4.13" }];
      }
      if (
        sql === "SELECT DATABASE() AS db, @@GLOBAL.lower_case_table_names AS lower_case_table_names"
      ) {
        return [
          {
            db: init.connectionDb ?? "shop",
            lower_case_table_names: init.lowerCaseTableNames ?? 0,
          },
        ];
      }
      if (sql === connectionCatalogIdentityQuery) {
        // The catalog spellings, read independently of DATABASE(): by default the connection
        // database `shop` is flagged current alongside the managed `app` and external
        // `ext_words` schemas; tests script other spellings through init.catalogIdentityRows.
        return (
          init.catalogIdentityRows ?? [
            { is_current: 0, name: "app" },
            { is_current: 0, name: "ext_words" },
            { is_current: 1, name: init.connectionDb ?? "shop" },
          ]
        );
      }
      if (sql.startsWith("SELECT GET_LOCK(")) {
        return [{ acquired: 1 }];
      }
      if (sql.startsWith("SELECT RELEASE_LOCK(")) {
        return [];
      }
      // Introspection and fingerprint of the managed databases.
      if (sql === "SELECT DATABASE() AS db") {
        return [{ db: "shop" }];
      }
      if (
        sql ===
        "SELECT DATABASE() AS db, @@character_set_server AS charset, @@collation_server AS coll"
      ) {
        return [{ charset: "utf8mb4", coll: "utf8mb4_0900_ai_ci", db: "shop" }];
      }
      const introspected = introspection.get(sql);
      if (introspected !== undefined) {
        return introspected === "schemata"
          ? [{ charset: "utf8mb4", coll: "utf8mb4_0900_ai_ci", name: "shop" }]
          : [];
      }
      if (fingerprint.has(sql)) {
        return [];
      }
      // History and progress table validation, reads and writes.
      if (sql.startsWith("SELECT TABLE_TYPE AS type FROM INFORMATION_SCHEMA.TABLES")) {
        const table = /TABLE_NAME = '([^']+)'/.exec(sql)?.[1] ?? "";
        return existingTables.has(table) ? [{ type: "BASE TABLE" }] : [];
      }
      if (
        sql.includes("GENERATION_EXPRESSION AS generation") &&
        sql.includes("TABLE_SCHEMA = DATABASE()")
      ) {
        const table = /TABLE_NAME = '([^']+)'/.exec(sql)?.[1] ?? "";
        return existingTables.has(table) ? validationRows(table) : [];
      }
      const historyRead = /FROM `__uncutsql_migrations` ORDER BY id DESC LIMIT (\d+)/.exec(sql);
      if (historyRead) {
        return [...historyRows].reverse().slice(0, Number(historyRead[1]));
      }
      if (sql.includes("FROM `__uncutsql_progress` ORDER BY id")) {
        return currentProgress === undefined ? [] : [currentProgress];
      }
      if (sql.startsWith("CREATE TABLE IF NOT EXISTS `__uncutsql_migrations`")) {
        existingTables.add("__uncutsql_migrations");
        return [];
      }
      if (sql.startsWith("CREATE TABLE IF NOT EXISTS `__uncutsql_progress`")) {
        existingTables.add("__uncutsql_progress");
        return [];
      }
      if (sql === "START TRANSACTION" || sql === "COMMIT" || sql === "ROLLBACK") {
        return [];
      }
      const progressInsert =
        /INSERT INTO `__uncutsql_progress`[\s\S]*?VALUES \(\s*(\d+),\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*(\d+),\s*(\d+),\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*NULL,\s*UTC_TIMESTAMP\(6\)\s*\)/.exec(
          sql,
        );
      if (progressInsert) {
        currentProgress = {
          catalog_json: unquote(progressInsert[7]!),
          database_json: unquote(progressInsert[6]!),
          direction: unquote(progressInsert[3]!),
          id: Number(progressInsert[1]),
          last_error: null,
          sha256: unquote(progressInsert[2]!),
          statements_done: Number(progressInsert[5]),
          statements_total: Number(progressInsert[4]),
        };
        return [];
      }
      const progressUpdate = /UPDATE `__uncutsql_progress` SET statements_done = (\d+)/.exec(sql);
      if (progressUpdate) {
        if (currentProgress !== undefined) {
          currentProgress = { ...currentProgress, statements_done: Number(progressUpdate[1]) };
        }
        return [];
      }
      if (sql.startsWith("UPDATE `__uncutsql_progress` SET last_error")) {
        return [];
      }
      const historyInsert =
        /INSERT INTO `__uncutsql_migrations`[\s\S]*?VALUES \(\s*(\d+),\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*1,\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*UTC_TIMESTAMP\(6\)\s*\)/.exec(
          sql,
        );
      if (historyInsert) {
        historyRows.push({
          catalog_json: unquote(historyInsert[5]!),
          database_json: unquote(historyInsert[4]!),
          dialect: unquote(historyInsert[3]!),
          format_version: 1,
          id: Number(historyInsert[1]),
          server_version: unquote(historyInsert[6]!),
          sha256: unquote(historyInsert[2]!),
        });
        return [];
      }
      if (sql.startsWith("DELETE FROM `__uncutsql_progress`")) {
        currentProgress = undefined;
        return [];
      }
      const historyDelete = /DELETE FROM `__uncutsql_migrations` WHERE id = (\d+)/.exec(sql);
      if (historyDelete) {
        const id = Number(historyDelete[1]);
        const index = historyRows.findIndex((row) => row["id"] === id);
        if (index >= 0) {
          historyRows.splice(index, 1);
        }
        return [];
      }
      const answered = answer(sql, statements);
      if (answered === undefined) {
        throw new Error(`unexpected statement: ${sql}`);
      }
      return answered;
    },
  };
  return {
    connection,
    existingTables,
    historyRows,
    openerCalls,
    get progressRow() {
      return currentProgress;
    },
    set progressRow(row: Row | undefined) {
      currentProgress = row;
    },
    statements,
  };
};

// ---------------------------------------------------------------------------
// The run helpers and the shared model.

const desired = modelOf(`
  CREATE DATABASE app;
  DECLARE EXTERNAL TABLE ext_words.p (a INT NOT NULL, PRIMARY KEY (a));
`);

const verify = () => Effect.void;

const opener = (server: FakeServer) => (target: MysqlTarget, settings?: MysqlSessionSettings) => {
  server.openerCalls.push({ settings, target });
  return Effect.succeed(server.connection);
};

const apply = (
  server: FakeServer,
  migrations: readonly MigrationSource[],
  target = TARGET,
  model: DatabaseSchema = desired,
) =>
  Effect.runPromise(
    mysqlExecutor(mysqlProfile)
      .apply(target, migrations, model, verify)
      .pipe(Effect.provideService(ConnectionOpener, opener(server))),
  );

const rollback = (
  server: FakeServer,
  migrations: readonly MigrationSource[],
  target = TARGET,
  model: DatabaseSchema = desired,
) =>
  Effect.runPromise(
    mysqlExecutor(mysqlProfile)
      .rollback(target, migrations, model, verify)
      .pipe(Effect.provideService(ConnectionOpener, opener(server))),
  );

const flip = async (promise: Promise<unknown>): Promise<MysqlExecutionError> => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof MysqlExecutionError);
    return error;
  }
  assert.fail("expected the run to fail");
};

/** The external catalog answers: a matching ext_words.p, or a missing one. */
const externalAnswers =
  (matching: boolean) =>
  (sql: string): readonly Row[] | undefined => {
    if (sql === mysqlExternalCatalogQueries.tables()) {
      return matching ? [tableRow()] : [];
    }
    if (sql === mysqlExternalCatalogQueries.columns("ext_words", "p")) {
      return matching ? [liveColumn("ext_words", "p", "a", "int")] : [];
    }
    if (sql === mysqlExternalCatalogQueries.statistics("ext_words", "p")) {
      return matching ? [liveStat("ext_words", "p", "PRIMARY", 1, "a")] : [];
    }
    return undefined;
  };

const TABLES_READ = mysqlExternalCatalogQueries.tables();

/** External answers plus a successful answer for the migration DDL itself. */
const withDdl =
  (external: (sql: string) => readonly Row[] | undefined) =>
  (sql: string): readonly Row[] | undefined =>
    external(sql) ??
    (sql.startsWith("CREATE TABLE app.") || sql.startsWith("DROP TABLE app.") ? [] : undefined);

const countReads = (statements: readonly string[], sql: string): number =>
  statements.filter((statement) => statement === sql).length;

const countContaining = (statements: readonly string[], fragment: string): number =>
  statements.filter((statement) => statement.includes(fragment)).length;

const indexOf = (statements: readonly string[], fragment: string): number =>
  statements.findIndex((statement) => statement.includes(fragment));

const assertBefore = (statements: readonly string[], earlier: string, later: string): void => {
  const a = indexOf(statements, earlier);
  const b = indexOf(statements, later);
  assert.ok(a >= 0, `missing statement containing ${earlier}`);
  assert.ok(b >= 0, `missing statement containing ${later}`);
  assert.ok(a < b, `expected ${earlier} before ${later}`);
};

const WRITES = /^(CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|RENAME)/;

const m1 = migrationSource({
  down: "DROP TABLE app.t1",
  id: 1,
  up: "CREATE TABLE app.t1 (a INT NOT NULL)",
});
const m2 = migrationSource({
  down: "DROP TABLE app.t2; DROP TABLE app.t3",
  id: 2,
  up: "CREATE TABLE app.t2 (a INT NOT NULL); CREATE TABLE app.t3 (b INT NOT NULL)",
});

// ---------------------------------------------------------------------------
// Fresh preflight: order, headers and no writes on failure.

test("fresh up preflight: external reads after the history and progress reads, before all writes", async () => {
  const server = fakeServer(externalAnswers(false));
  const error = await flip(apply(server, [m1]));
  // The fresh range header and attribution of ADR 0038 Decision 2.
  assert.ok(
    error.message.startsWith(
      "External objects are not compatible with the migrations to apply; nothing was applied:",
    ),
    error.message,
  );
  assert.match(error.message, /table ext_words\.p is missing: needed by migration 1/);
  assert.equal(error.migrationId, 1, "the preflight failure carries the current migration");
  assert.deepEqual(error.appliedIds, []);
  // The opener received the parsed target and the active profile's session settings.
  assert.equal(server.openerCalls.length, 1);
  const call = server.openerCalls[0]!;
  assert.equal(call.target.database, "shop");
  assert.equal(call.target.host, "localhost");
  assert.equal(call.target.socket, "/tmp/fake.sock");
  assert.equal(call.settings, mysqlProfile.session, "the active profile's session settings");
  // Order: the validation reads, then the external read, and no write at all.
  assertBefore(server.statements, "SELECT TABLE_TYPE AS type", TABLES_READ);
  assert.equal(countReads(server.statements, TABLES_READ), 1);
  assert.ok(
    server.statements.every((sql) => !WRITES.test(sql.trimStart())),
    `a preflight failure writes nothing: ${server.statements.join(" | ")}`,
  );
});

test("fresh up run: the repeat check runs after checkScript and before createTables, startProgress and every statement", async () => {
  const b1 = migrationSource({
    down: "DROP TABLE app.t1; DROP TABLE app.t2",
    id: 1,
    up: "CREATE TABLE app.t1 (a INT NOT NULL); CREATE TABLE app.t2 (b INT NOT NULL)",
  });
  const server = fakeServer((sql) => {
    const external = externalAnswers(true)(sql);
    if (external !== undefined) {
      return external;
    }
    if (sql === "CREATE TABLE app.t2 (b INT NOT NULL)") {
      // Statement 2 fails with a cause that carries the target password: redaction must hide it.
      throw new Error("Access denied for user 'app' (using password: secret)");
    }
    return sql.startsWith("CREATE TABLE app.") ? [] : undefined;
  });
  const error = await flip(apply(server, [b1], SECRET_TARGET));
  // Truthful committed-DDL wording and redaction.
  assert.match(error.message, /^Migration 1 stopped at statement 2 of 2 \(/);
  assert.match(error.message, /Statement 1 is committed, because MySQL commits each DDL statement/);
  assert.match(error.message, /run apply again to resume at statement 2/);
  assert.ok(!error.message.includes("secret"), error.message);
  assert.match(error.message, /\*\*\*/);
  assert.equal(error.statementNumber, 2);
  assert.equal(error.statementCount, 2);
  assert.equal(error.migrationId, 1);
  assert.deepEqual(error.appliedIds, []);
  // Order: preflight read, then the repeat read, then the writes and statements.
  assert.equal(countReads(server.statements, TABLES_READ), 2, "preflight and repeat reads");
  const [preflightRead, repeatRead] = [
    server.statements.indexOf(TABLES_READ),
    server.statements.lastIndexOf(TABLES_READ),
  ];
  const createTables = indexOf(
    server.statements,
    "CREATE TABLE IF NOT EXISTS `__uncutsql_migrations`",
  );
  const startProgress = indexOf(server.statements, "INSERT INTO `__uncutsql_progress`");
  const statement1 = indexOf(server.statements, "CREATE TABLE app.t1 (a INT NOT NULL)");
  assert.ok(preflightRead < repeatRead && repeatRead < createTables);
  assert.ok(createTables < startProgress && startProgress < statement1);
  assertBefore(
    server.statements,
    "CREATE TABLE app.t1 (a INT NOT NULL)",
    "CREATE TABLE app.t2 (b INT NOT NULL)",
  );
});

// ---------------------------------------------------------------------------
// Resumption validation before any external preflight (review reproductions).

test("down with an up-progress migration refuses partly-applied before any external read", async () => {
  const server = fakeServer(externalAnswers(false), {
    existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
    historyRows: [historyRow(m1)],
    progressRow: progressRow(m2, "up", 1, 2),
  });
  const error = await flip(rollback(server, [m1, m2]));
  assert.equal(
    error.message,
    "Migration 2 is partly applied (statement 1 of 2); run apply to complete it before rolling back",
  );
  assert.equal(
    countReads(server.statements, TABLES_READ),
    0,
    "no external read before the refusal",
  );
  assert.ok(server.statements.every((sql) => !WRITES.test(sql.trimStart())));
});

test("up with a down-progress migration refuses the unfinished rollback before any external read", async () => {
  const server = fakeServer(externalAnswers(false), {
    existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
    historyRows: [historyRow(m1), historyRow(m2)],
    progressRow: progressRow(m2, "down", 1, 2),
  });
  const error = await flip(apply(server, [m1, m2]));
  assert.equal(
    error.message,
    "The rollback of migration 2 stopped at statement 2 of 2; run down again to complete it",
  );
  assert.equal(
    countReads(server.statements, TABLES_READ),
    0,
    "no external read before the refusal",
  );
  assert.ok(server.statements.every((sql) => !WRITES.test(sql.trimStart())));
});

test("valid up resumption: a preflight failure uses truthful non-fresh wording with the current migration", async () => {
  const server = fakeServer(externalAnswers(false), {
    existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
    historyRows: [historyRow(m1)],
    progressRow: progressRow(m2, "up", 1, 2),
  });
  const error = await flip(apply(server, [m1, m2]));
  // Statement 1 of migration 2 committed in a previous run: the report must not claim nothing
  // was applied, and attributes to the resumed migration.
  assert.ok(
    error.message.startsWith(
      "External objects are not compatible with migration 2; no further statement was run:",
    ),
    error.message,
  );
  assert.ok(!error.message.includes("nothing was applied"), error.message);
  assert.match(error.message, /table ext_words\.p is missing: needed by migration 2/);
  assert.equal(error.migrationId, 2);
  assert.deepEqual(error.appliedIds, []);
  // The validation reads precede the external read; no write follows.
  assertBefore(server.statements, "FROM `__uncutsql_progress` ORDER BY id", TABLES_READ);
  assert.ok(server.statements.every((sql) => !WRITES.test(sql.trimStart())));
});

test("valid up resumption succeeds: repeat before createTables and the remaining statements, no startProgress", async () => {
  const server = fakeServer(withDdl(externalAnswers(true)), {
    existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
    historyRows: [historyRow(m1)],
    progressRow: progressRow(m2, "up", 1, 2),
  });
  const result = await apply(server, [m1, m2]);
  assert.deepEqual(result.appliedIds, [2]);
  assert.equal(result.lastAppliedId, 2);
  // Three external reads: the non-fresh preflight, the repeat, and the no-op recheck.
  assert.equal(countReads(server.statements, TABLES_READ), 3);
  const [preflightRead, repeatRead] = [
    server.statements.indexOf(TABLES_READ),
    server.statements.indexOf(TABLES_READ, server.statements.indexOf(TABLES_READ) + 1),
  ];
  // Validation reads first, then the preflight, then the repeat before any write.
  assertBefore(server.statements, "FROM `__uncutsql_migrations` ORDER BY id DESC", TABLES_READ);
  assertBefore(server.statements, "FROM `__uncutsql_progress` ORDER BY id", TABLES_READ);
  const createTables = indexOf(
    server.statements,
    "CREATE TABLE IF NOT EXISTS `__uncutsql_migrations`",
  );
  assert.ok(preflightRead < createTables && repeatRead < createTables);
  // Resumption: no startProgress insert, statement 1 is not re-run, statement 2 runs once.
  assert.equal(indexOf(server.statements, "INSERT INTO `__uncutsql_progress`"), -1);
  assert.equal(indexOf(server.statements, "CREATE TABLE app.t2 (a INT NOT NULL)"), -1);
  assert.equal(countReads(server.statements, "CREATE TABLE app.t3 (b INT NOT NULL)"), 1);
  assertBefore(
    server.statements,
    "CREATE TABLE app.t3 (b INT NOT NULL)",
    "UPDATE `__uncutsql_progress` SET statements_done = 2",
  );
  assertBefore(
    server.statements,
    "UPDATE `__uncutsql_progress` SET statements_done = 2",
    "INSERT INTO `__uncutsql_migrations`",
  );
  // The no-op recheck runs after the finished migration, before the run returns.
  assert.ok(
    server.statements.lastIndexOf(TABLES_READ) >
      indexOf(server.statements, "INSERT INTO `__uncutsql_migrations`"),
    "the no-op recheck reads after the finished migration",
  );
  // The external database stays out of the managed introspection and fingerprint statements.
  // Positively: every managed read ran for the managed databases (shop, app) — the test cannot
  // pass by omitting all managed reads — and none of them names the external database.
  const managed = databaseList(["shop", "app"]);
  const managedReads = [
    ...Object.values(mysqlProfile.introspection.queries(managed)),
    ...Object.values(mysqlProfile.fingerprint(managed)),
  ];
  assert.ok(managedReads.length >= 10, "introspection and fingerprint query sets");
  for (const sql of managedReads) {
    assert.ok(server.statements.includes(sql), `a managed read ran: ${sql.slice(0, 72)}`);
    assert.ok(!sql.includes("ext_words"), sql);
    assert.match(sql, /'shop', 'app'/, "the managed databases only");
  }
  for (const sql of server.statements) {
    if (sql.includes(" IN (")) {
      assert.ok(!sql.includes("ext_words"), sql);
    }
  }
  // Retained positive external reads: the broad candidate read and both follow-ups.
  assert.ok(server.statements.includes(TABLES_READ));
  assert.ok(server.statements.includes(mysqlExternalCatalogQueries.columns("ext_words", "p")));
  assert.ok(server.statements.includes(mysqlExternalCatalogQueries.statistics("ext_words", "p")));
});

// ---------------------------------------------------------------------------
// No-op recheck, prior committed migrations, and the down-tip preflight.

test("no-op apply rechecks the desired externals with the desired-model wording", async () => {
  const mismatching = fakeServer(externalAnswers(false), {
    existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
    historyRows: [historyRow(m1)],
  });
  const error = await flip(apply(mismatching, [m1]));
  assert.ok(
    error.message.startsWith(
      "External objects are not compatible with the desired model; no further statement was run:",
    ),
    error.message,
  );
  assert.match(
    error.message,
    /table ext_words\.p is missing: declared in the lock; no migration to apply relies on it/,
  );
  assert.equal(error.migrationId, undefined);
  assert.ok(mismatching.statements.every((sql) => !WRITES.test(sql.trimStart())));
  // A compatible catalog passes and returns the unchanged tip.
  const passing = fakeServer(externalAnswers(true), {
    existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
    historyRows: [historyRow(m1)],
  });
  const result = await apply(passing, [m1]);
  assert.deepEqual(result.appliedIds, []);
  assert.equal(result.lastAppliedId, 1);
  assert.equal(countReads(passing.statements, TABLES_READ), 1, "the no-op recheck reads once");
});

test("a repeat failure after a committed migration keeps appliedIds and the committed wording", async () => {
  // The external table changes after migration 1 commits: the preflight and migration 1's repeat
  // pass, and migration 2's repeat fails.
  const server = fakeServer((sql, statements) => {
    const committed = statements.some((statement) =>
      statement.startsWith("INSERT INTO `__uncutsql_migrations`"),
    );
    return withDdl(externalAnswers(!committed))(sql);
  });
  const error = await flip(apply(server, [m1, m2]));
  assert.ok(
    error.message.startsWith(
      "External objects are not compatible with migration 2; no further statement was run:",
    ),
    error.message,
  );
  assert.ok(!error.message.includes("nothing was applied"), error.message);
  assert.match(error.message, /Migration 1 was committed before this failure\./);
  assert.deepEqual(error.appliedIds, [1]);
  assert.equal(error.migrationId, 2);
  // Migration 2 never started: only migration 1's progress insert exists.
  assert.equal(countContaining(server.statements, "INSERT INTO `__uncutsql_progress`"), 1);
  assert.equal(countContaining(server.statements, "CREATE TABLE app.t2 (a INT NOT NULL)"), 0);
});

test("down-tip preflight: non-fresh wording before any write", async () => {
  const externals = desired.externals;
  assert.ok(externals !== undefined);
  const withDown = migrationSource({
    down: "DROP TABLE app.t1",
    downExternals: externals,
    id: 1,
    up: "CREATE TABLE app.t1 (a INT NOT NULL)",
  });
  const server = fakeServer(externalAnswers(false), {
    existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
    historyRows: [historyRow(withDown)],
  });
  const error = await flip(rollback(server, [withDown]));
  // A rollback always has prior DDL (its history tip): the truthful non-fresh wording.
  assert.ok(
    error.message.startsWith(
      "External objects are not compatible with the rollback of migration 1; no further statement was run:",
    ),
    error.message,
  );
  assert.ok(!error.message.includes("nothing was rolled back"), error.message);
  assert.match(error.message, /needed by the down script of migration 1/);
  assert.equal(error.migrationId, 1);
  assert.equal(indexOf(server.statements, "DELETE FROM `__uncutsql_migrations`"), -1);
  assert.ok(server.statements.every((sql) => !WRITES.test(sql.trimStart())));
});

test("a fresh no-op apply rechecks once with the desired-model wording, and no externals read nothing", async () => {
  // Nothing pending on a genuinely fresh database: no range to attribute, so the single check is
  // the no-op recheck with the truthful desired-model wording.
  const noop = fakeServer(externalAnswers(false));
  const error = await flip(apply(noop, []));
  assert.ok(
    error.message.startsWith(
      "External objects are not compatible with the desired model; no further statement was run:",
    ),
    error.message,
  );
  assert.equal(countReads(noop.statements, TABLES_READ), 1, "exactly one broad TABLES read");
  assert.equal(
    countReads(noop.statements, connectionCatalogIdentityQuery),
    1,
    "exactly one catalog identity read",
  );
  assert.ok(noop.statements.every((sql) => !WRITES.test(sql.trimStart())));
  // A desired model without externals issues no external catalog statement at all, fresh or
  // not — counting EVERY statement, not only the broad TABLES read.
  const plain = modelOf("CREATE DATABASE app;");
  const clean = fakeServer(withDdl(externalAnswers(true)));
  const result = await apply(clean, [m1], TARGET, plain);
  assert.deepEqual(result.appliedIds, [1]);
  assert.equal(
    countReads(clean.statements, connectionCatalogIdentityQuery),
    0,
    `no SCHEMATA read without externals: ${clean.statements.join(" | ")}`,
  );
  assert.equal(countReads(clean.statements, TABLES_READ), 0, "no external read without externals");
  assert.ok(
    !clean.statements.some((sql) => /WHERE TABLE_SCHEMA = '[^']+' AND TABLE_NAME = '/.test(sql)),
    "no external follow-up reads without externals",
  );
});

test("an external report failure redacts the target password directly", async () => {
  // The declared external table is named after the target password, so the report message itself
  // carries the secret: redaction must hide it on the external path, not only on statement
  // failures.
  const secretDesired = modelOf(`
    CREATE DATABASE app;
    DECLARE EXTERNAL TABLE ext_words.s3cret (a INT NOT NULL);
  `);
  const server = fakeServer((sql) => {
    if (sql === TABLES_READ) {
      return []; // the external table is missing
    }
    return sql.startsWith("CREATE TABLE app.") ? [] : undefined;
  });
  const error = await flip(
    apply(
      server,
      [m1],
      "mysql://app:s3cret@localhost/shop?socket=%2Ftmp%2Ffake.sock",
      secretDesired,
    ),
  );
  assert.match(error.message, /table ext_words\.\*\*\* is missing/, error.message);
  assert.ok(!error.message.includes("s3cret"), error.message);
  // The opener captured the parsed target, which holds no password.
  assert.equal(server.openerCalls.length, 1);
  const call = server.openerCalls[0]!;
  assert.ok(!JSON.stringify(call.target).includes("s3cret"));
  assert.match(call.target.redacted, /\*\*\*/);
  assert.equal(call.settings, mysqlProfile.session);
});

// ---------------------------------------------------------------------------
// External names reach the lower_case_table_names case rule, and broad-read counts.

/** External catalog answers matching a table of any spelling, plus successful migration DDL. */
const externalMatchFor =
  (db: string, name: string) =>
  (sql: string): readonly Row[] | undefined => {
    if (sql === TABLES_READ) {
      return [tableRow({ db, name })];
    }
    if (sql === mysqlExternalCatalogQueries.columns(db, name)) {
      return [liveColumn(db, name, "a", "int")];
    }
    if (sql === mysqlExternalCatalogQueries.statistics(db, name)) {
      return [liveStat(db, name, "PRIMARY", 1, "a")];
    }
    return undefined;
  };

const upperDesired = (table: string, schema = "ext_words"): DatabaseSchema =>
  modelOf(`
    CREATE DATABASE app;
    DECLARE EXTERNAL TABLE ${schema}.${table} (a INT NOT NULL, PRIMARY KEY (a));
  `);

test("setting 1 refuses an uppercase external table name before any lock or catalog read", async () => {
  const server = fakeServer(withDdl(externalMatchFor("ext_words", "P")), {
    lowerCaseTableNames: 1,
  });
  const error = await flip(apply(server, [m1], TARGET, upperDesired("P")));
  assert.equal(error.message, `${lowerCaseNamesMessage} ("P")`);
  // Counting ALL statements: the basic identity read happened (it always does, first), and the
  // case rule refuses after it — before the lock and before ANY catalog read, SCHEMATA included.
  assert.equal(
    countReads(
      server.statements,
      "SELECT DATABASE() AS db, @@GLOBAL.lower_case_table_names AS lower_case_table_names",
    ),
    1,
    "the basic identity read still runs first",
  );
  assert.equal(
    countReads(server.statements, connectionCatalogIdentityQuery),
    0,
    "no SCHEMATA read",
  );
  assert.equal(countReads(server.statements, TABLES_READ), 0);
  assert.equal(indexOf(server.statements, "SELECT GET_LOCK("), -1);
  assert.ok(server.statements.every((sql) => !WRITES.test(sql.trimStart())));
  assert.ok(
    server.statements.every(
      (sql) => !sql.includes("INFORMATION_SCHEMA") || sql === connectionCatalogIdentityQuery,
    ),
    `no catalog read at all: ${server.statements.join(" | ")}`,
  );
});

test("a run without externals issues no external catalog statements at all, counting every statement", async () => {
  // The desired model carries no externals: the whole run — preflight position included — must
  // issue neither the SCHEMATA catalog identity read nor the broad TABLES read.
  const server = fakeServer(withDdl(() => undefined));
  const result = await apply(server, [m1], TARGET, modelOf("CREATE DATABASE app;"));
  assert.deepEqual(result.appliedIds, [1]);
  assert.equal(
    countReads(server.statements, connectionCatalogIdentityQuery),
    0,
    `no SCHEMATA read: ${server.statements.join(" | ")}`,
  );
  assert.equal(countReads(server.statements, TABLES_READ), 0, "no broad TABLES read");
  // External follow-ups carry literal WHERE TABLE_SCHEMA = '...' AND TABLE_NAME = '...'; the
  // managed introspection reads use DATABASE() / IN (...) forms and are not external reads.
  assert.ok(
    !server.statements.some((sql) => /WHERE TABLE_SCHEMA = '[^']+' AND TABLE_NAME = '/.test(sql)),
    `no external follow-up reads: ${server.statements.join(" | ")}`,
  );
});

test("setting 1 refuses an uppercase external database name, and managed names still refuse", async () => {
  const schema = fakeServer(withDdl(externalMatchFor("Ext_words", "p")), {
    lowerCaseTableNames: 1,
  });
  const schemaError = await flip(apply(schema, [m1], TARGET, upperDesired("p", "Ext_words")));
  assert.equal(schemaError.message, `${lowerCaseNamesMessage} ("Ext_words")`);
  assert.equal(countReads(schema.statements, TABLES_READ), 0);
  // Managed behavior is unchanged: an uppercase managed database name still refuses at setting 1.
  const managed = fakeServer(withDdl(externalAnswers(true)), { lowerCaseTableNames: 1 });
  const managedError = await flip(apply(managed, [m1], TARGET, modelOf("CREATE DATABASE App;")));
  assert.equal(managedError.message, `${lowerCaseNamesMessage} ("App")`);
});

test("settings 0 and 2 accept uppercase external names, with identity versus fold resolution", async () => {
  // Setting 0 is identity: the declaration must match the catalog spelling exactly.
  const exact = fakeServer(withDdl(externalMatchFor("ext_words", "P")), {
    lowerCaseTableNames: 0,
  });
  const exactResult = await apply(exact, [m1], TARGET, upperDesired("P"));
  assert.deepEqual(exactResult.appliedIds, [1]);
  assert.equal(countReads(exact.statements, TABLES_READ), 3, "preflight + repeat + no-op recheck");
  // Setting 2 keeps declared spelling but resolves through the fold: declared P matches live p.
  const folded = fakeServer(withDdl(externalMatchFor("ext_words", "p")), {
    lowerCaseTableNames: 2,
  });
  const foldedResult = await apply(folded, [m1], TARGET, upperDesired("P"));
  assert.deepEqual(foldedResult.appliedIds, [1]);
  // Setting 1 accepts an all-lowercase external declaration (valid control).
  const lower = fakeServer(withDdl(externalAnswers(true)), { lowerCaseTableNames: 1 });
  const lowerResult = await apply(lower, [m1]);
  assert.deepEqual(lowerResult.appliedIds, [1]);
});

test("successful fresh up runs read the broad TABLES statement N+2 times for N pending migrations", async () => {
  // Planner counts, verified against the control flow: range preflight (1) + one repeat per
  // pending migration (N) + the final no-op recheck (1). Pure proof only; no latency threshold.
  const two = fakeServer(withDdl(externalAnswers(true)));
  const twoResult = await apply(two, [m1, m2]);
  assert.deepEqual(twoResult.appliedIds, [1, 2]);
  assert.equal(countReads(two.statements, TABLES_READ), 4, "N=2: preflight + 2 repeats + recheck");
  const one = fakeServer(withDdl(externalAnswers(true)));
  const oneResult = await apply(one, [m1]);
  assert.deepEqual(oneResult.appliedIds, [1]);
  assert.equal(countReads(one.statements, TABLES_READ), 3, "N=1: preflight + repeat + recheck");
  // N=0 (nothing pending): the preflight is skipped and the no-op recheck reads once.
  const zero = fakeServer(withDdl(externalAnswers(true)));
  const zeroResult = await apply(zero, []);
  assert.deepEqual(zeroResult.appliedIds, []);
  assert.equal(countReads(zero.statements, TABLES_READ), 1, "N=0: the no-op recheck only");
});

test("successful down runs read the broad TABLES statement twice with relied externals, never without", async () => {
  const externals = desired.externals;
  assert.ok(externals !== undefined);
  const relied = migrationSource({
    down: "DROP TABLE app.t1",
    downExternals: externals,
    id: 1,
    up: "CREATE TABLE app.t1 (a INT NOT NULL)",
  });
  // With relied-on externals: the down preflight and the repeat each read once (2 total); a
  // rollback returns after its single migration, so there is no final no-op recheck.
  const withRelied = fakeServer(withDdl(externalAnswers(true)), {
    existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
    historyRows: [historyRow(relied)],
  });
  const rolledBack = await rollback(withRelied, [relied]);
  assert.equal(rolledBack.rolledBackId, 1);
  assert.equal(rolledBack.lastAppliedId, 0);
  assert.equal(countReads(withRelied.statements, TABLES_READ), 2, "preflight + repeat");
  // Without relied-on externals both down checks read nothing, even with desired externals.
  const withoutRelied = fakeServer(withDdl(externalAnswers(true)), {
    existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
    historyRows: [historyRow(m1)],
  });
  const plain = await rollback(withoutRelied, [m1]);
  assert.equal(plain.rolledBackId, 1);
  assert.equal(
    countReads(withoutRelied.statements, TABLES_READ),
    0,
    "no relied externals, no reads",
  );
});

// ---------------------------------------------------------------------------
// Reliance identities reach the case rule before locking (reviewer reproduction).

test("setting 1 refuses an uppercase down-reliance identity before lockName/GET_LOCK", async () => {
  // Reviewer reproduction: desired declares only lowercase ext_words.p; the valid rollback source
  // independently declares uppercase Ext_words.Q in its down.externals, absent from desired. The
  // catalog would match through the fold, so only the case rule stops the run — before locking.
  const upperReliance = modelOf(
    "DECLARE EXTERNAL TABLE Ext_words.Q (a INT NOT NULL, PRIMARY KEY (a))",
  ).externals;
  assert.ok(upperReliance !== undefined);
  const relied = migrationSource({
    down: "DROP TABLE app.t1",
    downExternals: upperReliance,
    id: 1,
    up: "CREATE TABLE app.t1 (a INT NOT NULL)",
  });
  const server = fakeServer(withDdl(externalMatchFor("ext_words", "q")), {
    existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
    historyRows: [historyRow(relied)],
    lowerCaseTableNames: 1,
  });
  const error = await flip(rollback(server, [relied]));
  assert.equal(error.message, `${lowerCaseNamesMessage} ("Ext_words", "Q")`);
  assert.equal(indexOf(server.statements, "SELECT GET_LOCK("), -1, "refused before GET_LOCK");
  assert.equal(
    countReads(server.statements, TABLES_READ),
    0,
    "no external read before the refusal",
  );
  assert.ok(
    server.statements.every((sql) => !WRITES.test(sql.trimStart())),
    `no history/progress/DDL writes: ${server.statements.join(" | ")}`,
  );
});

test("setting 1 refuses an uppercase up-reliance identity before locking (both directions)", async () => {
  const upperReliance = modelOf(
    "DECLARE EXTERNAL TABLE Ext_words.Q (a INT NOT NULL, PRIMARY KEY (a))",
  ).externals;
  assert.ok(upperReliance !== undefined);
  const relying = migrationSource({
    down: "DROP TABLE app.t1",
    externals: upperReliance,
    id: 1,
    up: "CREATE TABLE app.t1 (a INT NOT NULL)",
  });
  const server = fakeServer(withDdl(externalMatchFor("ext_words", "q")), {
    lowerCaseTableNames: 1,
  });
  const error = await flip(apply(server, [relying]));
  assert.equal(error.message, `${lowerCaseNamesMessage} ("Ext_words", "Q")`);
  assert.equal(indexOf(server.statements, "SELECT GET_LOCK("), -1, "refused before GET_LOCK");
  assert.equal(countReads(server.statements, TABLES_READ), 0);
  assert.ok(server.statements.every((sql) => !WRITES.test(sql.trimStart())));
});

test("setting 1 still runs a lowercase reliance identity absent from desired (inclusive, not over-refusing)", async () => {
  // The inclusive case check adds reliance identities but refuses only uppercase ones: a lowercase
  // down reliance outside the desired lock set still rolls back, with the down count pins intact.
  const lowerReliance = modelOf(
    "DECLARE EXTERNAL TABLE ext_words.q (a INT NOT NULL, PRIMARY KEY (a))",
  ).externals;
  assert.ok(lowerReliance !== undefined);
  const relied = migrationSource({
    down: "DROP TABLE app.t1",
    downExternals: lowerReliance,
    id: 1,
    up: "CREATE TABLE app.t1 (a INT NOT NULL)",
  });
  const server = fakeServer(withDdl(externalMatchFor("ext_words", "q")), {
    existingTables: ["__uncutsql_migrations", "__uncutsql_progress"],
    historyRows: [historyRow(relied)],
    lowerCaseTableNames: 1,
  });
  const result = await rollback(server, [relied]);
  assert.equal(result.rolledBackId, 1);
  assert.equal(result.lastAppliedId, 0);
  assert.equal(countReads(server.statements, TABLES_READ), 2, "down preflight + repeat unchanged");
});

// ---------------------------------------------------------------------------
// Non-ASCII external identities through the whole executor (decision item 11,
// fail-closed non-ASCII): the dedicated diagnostics, the ordinary-missing
// controls and the connection-ownership wiring, at every setting.

const ALIAS = "unproven non-ASCII alias";
const OWNERSHIP = "unproven connection-database ownership";

const nonAsciiDesired = (schema: string, table: string): DatabaseSchema =>
  modelOf(`
    CREATE DATABASE app;
    DECLARE EXTERNAL TABLE ${schema}.${table} (a INT NOT NULL, PRIMARY KEY (a));
  `);

/**
 * A hand-built desired model for identities the model layer refuses at build time (a non-ASCII
 * external schema): the same shape modelOf produces for the ASCII form, with only the external
 * identity swapped. Isolates the driver's ownership proof from the concurrent model workstream;
 * parser-level integration is retained by nonAsciiDesired for the forms the model accepts.
 */
const handDesired = (schema: string, table: string): DatabaseSchema => ({
  externals: {
    tables: [
      {
        columns: [
          {
            constraints: [{ kind: "NotNull", properties: {} }],
            dataType: { name: "int" },
            key: "a",
            name: "a",
          },
        ],
        constraints: [{ kind: "PrimaryKey", properties: { columns: ["a"] } }],
        identity: { name: table, schema },
        name: table,
        options: {},
      },
    ],
  },
  namespaces: [{ identity: { name: "app" }, name: "app", options: {} }],
  tables: [],
});

test("executor refuses an unproven non-ASCII alias at settings 1 and 2, ordinarily missing at setting 0", async () => {
  for (const setting of [1, 2] as const) {
    // Stored οσ; the declaration ος is a lowercase non-ASCII alias. At setting 1 the unchanged
    // uppercase policy does not mask the external check (ος carries no upper-case letter), so
    // the dedicated diagnostic proves the checker itself refuses.
    const server = fakeServer(withDdl(externalMatchFor("ext_words", "οσ")), {
      lowerCaseTableNames: setting,
    });
    const error = await flip(apply(server, [m1], TARGET, nonAsciiDesired("ext_words", "ος")));
    assert.ok(error.message.includes(ALIAS), error.message);
    assert.ok(error.message.includes("cannot rule out"), error.message);
    assert.deepEqual(error.appliedIds, []);
    // The fresh preflight read the broad statement once and wrote nothing.
    assert.equal(countReads(server.statements, TABLES_READ), 1);
    assert.ok(server.statements.every((sql) => !WRITES.test(sql.trimStart())));
  }
  // Setting 0 is exact: the same kind of pair is an ordinary missing, not the dedicated
  // diagnostic — aliasing is ruled out by exact identity.
  const exact = fakeServer(withDdl(externalMatchFor("ext_words", "οσ")), {
    lowerCaseTableNames: 0,
  });
  const exactError = await flip(apply(exact, [m1], TARGET, nonAsciiDesired("ext_words", "ΟΣ")));
  assert.ok(exactError.message.includes("is missing"), exactError.message);
  assert.ok(!exactError.message.includes(ALIAS), exactError.message);
  assert.deepEqual(exactError.appliedIds, []);
});

test("executor accepts exact non-ASCII spellings at settings 0, 1 and 2 with stored-spelling follow-ups", async () => {
  for (const setting of [0, 1, 2] as const) {
    const server = fakeServer(withDdl(externalMatchFor("ext_words", "οσ")), {
      lowerCaseTableNames: setting,
    });
    const result = await apply(server, [m1], TARGET, nonAsciiDesired("ext_words", "οσ"));
    assert.deepEqual(result.appliedIds, [1]);
    assert.equal(countReads(server.statements, TABLES_READ), 3, "preflight + repeat + recheck");
    assert.ok(
      server.statements.includes(mysqlExternalCatalogQueries.columns("ext_words", "οσ")),
      "COLUMNS used the actual stored spelling",
    );
    assert.ok(
      server.statements.includes(mysqlExternalCatalogQueries.statistics("ext_words", "οσ")),
      "STATISTICS used the actual stored spelling",
    );
  }
});

test("executor refuses a connection-owned non-ASCII schema by its catalog spelling before any read", async () => {
  // The reproduced setting-2 wiring end to end: DATABASE() returns i, the catalog flags İ as the
  // connection database's own row, and the declaration İ.own is refused as connection-owned
  // before the broad TABLES read — exact non-ASCII acceptance does not bypass ownership.
  const server = fakeServer(withDdl(externalAnswers(true)), {
    catalogIdentityRows: [
      { is_current: 0, name: "other" },
      { is_current: 1, name: "İ" },
    ],
    connectionDb: "i",
    lowerCaseTableNames: 2,
  });
  const error = await flip(apply(server, [m1], TARGET, handDesired("İ", "own")));
  assert.ok(error.message.includes("is in the connection database"), error.message);
  assert.deepEqual(error.appliedIds, []);
  // Counting ALL statements: the refusal follows the catalog identity read and precedes any
  // TABLES read, follow-up or write.
  assert.equal(countReads(server.statements, connectionCatalogIdentityQuery), 1);
  assert.equal(countReads(server.statements, TABLES_READ), 0, "refused before any TABLES read");
  assert.ok(
    !server.statements.some((sql) => /WHERE TABLE_SCHEMA = '[^']+' AND TABLE_NAME = '/.test(sql)),
    "no external follow-up reads",
  );
  assert.ok(server.statements.every((sql) => !WRITES.test(sql.trimStart())));
  // Distinct-database control through the same wiring: an all-ASCII schema proven distinct from
  // the connection database proceeds to the catalog and ordinarily misses there.
  const distinct = fakeServer(withDdl(externalAnswers(false)), {
    catalogIdentityRows: [
      { is_current: 0, name: "other" },
      { is_current: 1, name: "İ" },
    ],
    connectionDb: "i",
    lowerCaseTableNames: 2,
  });
  const distinctError = await flip(apply(distinct, [m1], TARGET, nonAsciiDesired("other", "q")));
  assert.ok(distinctError.message.includes("is missing"), distinctError.message);
  assert.ok(!distinctError.message.includes(OWNERSHIP), distinctError.message);
  assert.equal(countReads(distinct.statements, TABLES_READ), 1);
  // Unresolved ownership fails closed through the wiring: no SCHEMATA row is flagged current,
  // so the catalog spelling is unresolved and the non-ASCII declaration is refused before reads.
  const unresolved = fakeServer(withDdl(externalAnswers(true)), {
    catalogIdentityRows: [{ is_current: 0, name: "i" }],
    connectionDb: "i",
    lowerCaseTableNames: 2,
  });
  const unresolvedError = await flip(apply(unresolved, [m1], TARGET, handDesired("İ", "own")));
  assert.ok(unresolvedError.message.includes(OWNERSHIP), unresolvedError.message);
  assert.equal(countReads(unresolved.statements, connectionCatalogIdentityQuery), 1);
  assert.equal(countReads(unresolved.statements, TABLES_READ), 0);
  assert.ok(unresolved.statements.every((sql) => !WRITES.test(sql.trimStart())));
  // Tightened fail-closed ownership (review turn 17 blocker 3): no clearance rule infers
  // distinctness from a relation-matching catalog row — that would assume the server refuses
  // every fold-duplicate schema name, proven for ASCII pairs only — so a distinct exact
  // non-ASCII schema at settings 1/2 is refused as unresolved before the broad TABLES read. This
  // is the ownership-versus-exact-acceptance tension reported for a user-contract decision.
  const nonAsciiSchema = fakeServer(withDdl(externalAnswers(true)), {
    catalogIdentityRows: [
      { is_current: 0, name: "öther" },
      { is_current: 1, name: "shop" },
    ],
    lowerCaseTableNames: 2,
  });
  const nonAsciiSchemaError = await flip(
    apply(nonAsciiSchema, [m1], TARGET, handDesired("öther", "x")),
  );
  assert.ok(nonAsciiSchemaError.message.includes(OWNERSHIP), nonAsciiSchemaError.message);
  assert.deepEqual(nonAsciiSchemaError.appliedIds, []);
  assert.equal(countReads(nonAsciiSchema.statements, connectionCatalogIdentityQuery), 1);
  assert.equal(
    countReads(nonAsciiSchema.statements, TABLES_READ),
    0,
    "refused before any TABLES read",
  );
  assert.ok(nonAsciiSchema.statements.every((sql) => !WRITES.test(sql.trimStart())));
});

test("setting 0 accepts an exact non-ASCII external schema end to end with an external-only model", async () => {
  // Review turn 18 blocker 4: the model workstream's canonicalization refusal is CONDITIONAL,
  // not universal — probed: an external-only `DECLARE EXTERNAL TABLE öther.x …` parses and
  // builds fine (namespaces: [], tables: []), while the same declaration plus a managed
  // `CREATE DATABASE app` is refused with UnprovenCaseAlias (the schema may alias the managed
  // namespace). The earlier universal claim is narrowed to that reproduced case, and the
  // setting-0 whole-loop acceptance control below uses a valid external-only desired model.
  const externalOnly = (schema: string, table: string): DatabaseSchema =>
    modelOf(`DECLARE EXTERNAL TABLE ${schema}.${table} (a INT NOT NULL, PRIMARY KEY (a));`);
  const server = fakeServer(withDdl(externalMatchFor("öther", "x")), {
    catalogIdentityRows: [
      { is_current: 0, name: "öther" },
      { is_current: 1, name: "shop" },
    ],
    lowerCaseTableNames: 0,
    managedDatabases: ["shop"],
  });
  const result = await apply(server, [m1], TARGET, externalOnly("öther", "x"));
  assert.deepEqual(result.appliedIds, [1]);
  // Preflight + per-migration repeat + final no-op recheck, all against the stored spelling.
  assert.equal(countReads(server.statements, TABLES_READ), 3, "preflight + repeat + recheck");
  assert.ok(
    server.statements.includes(mysqlExternalCatalogQueries.columns("öther", "x")),
    "COLUMNS used the actual stored spelling",
  );
  assert.ok(
    server.statements.includes(mysqlExternalCatalogQueries.statistics("öther", "x")),
    "STATISTICS used the actual stored spelling",
  );
});
