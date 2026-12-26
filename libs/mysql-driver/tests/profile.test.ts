// Neutral derivations of the driver profile (ADR 0012 Decision 4): each hook of
// `mysqlExecutor(profile)` changes what it parameterizes, and MySQL's profile keeps its behavior.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import type { DatabaseSchema } from "@uncutsql/core";
import { dialect } from "@uncutsql/mysql";
import { executor, mysqlExecutor, mysqlProfile, parseTarget } from "@uncutsql/mysql-driver";
import type {
  FingerprintQueries,
  MysqlDriverProfile,
  MysqlIntrospection,
  MysqlSessionSettings,
} from "@uncutsql/mysql-driver";

import { catalogFingerprint } from "../src/catalog.ts";
import { connectionOptions, setUpSession, verifyServerVersion } from "../src/connection.ts";
import type { MysqlSession } from "../src/connection.ts";
import { mysqlExternalCatalogQueries } from "../src/externals.ts";
import { finishMigration, readHistory } from "../src/history.ts";
import type { HistoryRules } from "../src/history.ts";
import { databaseList, inspectDatabase } from "../src/inspect.ts";
import { externalCheckOptions } from "../src/profile.ts";
import { scriptProtocol } from "../src/script.ts";

type Row = Readonly<Record<string, unknown>>;

/** A session that answers each statement with `answer` and records it. */
const fakeSession = (answer: (sql: string) => readonly Row[]) => {
  const statements: string[] = [];
  const session: MysqlSession = {
    query: async (sql) => {
      statements.push(sql);
      return answer(sql);
    },
  };
  return { session, statements };
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const flip = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));

// ---------------------------------------------------------------------------
// The default instance.

test("executor is mysqlExecutor(mysqlProfile)", () => {
  const instance = mysqlExecutor(mysqlProfile);
  // The export adds only its maturity (ADR 0040): the factory stays profile-only.
  assert.deepEqual(
    [...Object.keys(instance), "experimental", "name"].toSorted(),
    Object.keys(executor).toSorted(),
  );
  assert.equal(instance.dialect, executor.dialect);
  assert.equal(mysqlProfile.dialect.name, "mysql");
  assert.equal(mysqlProfile.targetScheme, "mysql");
  assert.deepEqual(mysqlProfile.systemDatabases, [
    "information_schema",
    "mysql",
    "performance_schema",
    "sys",
  ]);
  assert.ok(Object.isFrozen(mysqlProfile));
});

// ---------------------------------------------------------------------------
// dialect: the executor's name and the history rows' `dialect`.

const columnRow = (
  name: string,
  type: string,
  nullable: boolean,
  index: number,
  dflt: unknown,
) => ({
  col_key: index === 0 ? "PRI" : "",
  coll: /^(char|varchar|text|longtext)\b/.test(type) ? "utf8mb4_bin" : null,
  dflt,
  extra: "",
  generation: "",
  name,
  nullable: nullable ? "YES" : "NO",
  type,
});

/** The history and progress columns as a server writes them, with `int` spelled `intType`. */
const tableColumns = (table: string, intType: string, nullDefault: unknown): Row[] =>
  (table === "__uncutsql_migrations"
    ? [
        ["id", intType],
        ["sha256", "char(64)"],
        ["dialect", "varchar(64)"],
        ["format_version", intType],
        ["database_json", "longtext"],
        ["catalog_json", "longtext"],
        ["server_version", "varchar(64)"],
        ["applied_at", "datetime(6)"],
      ]
    : [
        ["id", intType],
        ["sha256", "char(64)"],
        ["direction", "varchar(4)"],
        ["statements_total", intType],
        ["statements_done", intType],
        ["database_json", "longtext"],
        ["catalog_json", "longtext"],
        ["last_error", "text"],
        ["updated_at", "datetime(6)"],
      ]
  ).map(([name, type], index) =>
    columnRow(
      name!,
      type!,
      name === "last_error",
      index,
      name === "last_error" ? nullDefault : null,
    ),
  );

const historySession = (dialect: string, intType = "int", nullDefault: unknown = null) =>
  fakeSession((sql) => {
    if (sql.includes("SELECT TABLE_TYPE AS type")) {
      return [{ type: "BASE TABLE" }];
    }
    const table = /TABLE_NAME = '(__uncutsql_\w+)'/.exec(sql)?.[1];
    if (table !== undefined && sql.includes("INFORMATION_SCHEMA.COLUMNS")) {
      return tableColumns(table, intType, nullDefault);
    }
    if (sql.includes("FROM `__uncutsql_migrations`")) {
      return [
        {
          catalog_json: "{}",
          database_json: JSON.stringify({ namespaces: [], tables: [] }),
          dialect,
          format_version: 1,
          id: 1,
          server_version: "1.0.0",
          sha256: "a".repeat(64),
        },
      ];
    }
    return [];
  });

const exampleRules: HistoryRules = {
  dialect: "examplesql",
  introspection: mysqlProfile.introspection,
};

test("dialect: history rows must carry the profile's dialect name, which the executor writes", async () => {
  const mysqlRow = historySession("mysql");
  assert.equal((await run(readHistory(mysqlRow.session, false))).lastId, 1);
  const refused = await flip(readHistory(mysqlRow.session, false, exampleRules));
  assert.match(refused.message, /dialect or version mismatch/);

  const exampleRow = historySession("examplesql");
  assert.equal((await run(readHistory(exampleRow.session, false, exampleRules))).lastId, 1);
  await flip(readHistory(exampleRow.session, false));

  const written = fakeSession(() => []);
  const migration = migrationSource({ down: "SELECT 2;", id: 1, up: "SELECT 1;" });
  await run(
    finishMigration(
      written.session,
      "up",
      migration,
      { fingerprint: {}, snapshot: { namespaces: [], tables: [] } },
      "1.0.0",
      "examplesql",
    ),
  );
  assert.match(
    written.statements.join("\n"),
    new RegExp(`'${migration.sha256}',\\s+'examplesql', 1,`),
  );

  const derived = mysqlExecutor({
    ...mysqlProfile,
    dialect: { ...mysqlProfile.dialect, name: "examplesql" },
  });
  assert.equal(derived.dialect, "examplesql");
  assert.equal(executor.dialect, "mysql");
});

// ---------------------------------------------------------------------------
// targetScheme and systemDatabases.

const exampleTargets = { systemDatabases: ["catalog"], targetScheme: "examplesql" };

test("targetScheme and systemDatabases: targets take the profile's scheme and refuse its system databases", async () => {
  const parsed = await run(
    parseTarget("examplesql://app@db.example.com/mysql", {}, exampleTargets),
  );
  assert.equal(parsed.database, "mysql");
  assert.equal(parsed.redacted, "examplesql://app@db.example.com/mysql");

  const scheme = await flip(parseTarget("mysql://app:pw@db/shop", {}, exampleTargets));
  assert.equal(
    scheme.message,
    'Invalid target "mysql://app:***@db/shop": expected examplesql://user@host/database',
  );
  const system = await flip(parseTarget("examplesql://app@db/Catalog", {}, exampleTargets));
  assert.match(system.message, /"Catalog" is a system database/);
  // MySQL's rules are unchanged.
  assert.match(
    (await flip(parseTarget("examplesql://app@db/shop", {}))).message,
    /expected mysql:/,
  );

  // The executor parses its targets under the profile.
  const derived = mysqlExecutor({ ...mysqlProfile, ...exampleTargets });
  const error = await flip(derived.checkpoint("mysql://app:hunter2@db/shop"));
  assert.match(error.message, /expected examplesql:\/\/user@host\/database/);
  assert.ok(!error.message.includes("hunter2"));
});

// ---------------------------------------------------------------------------
// passwordVariable.

test("passwordVariable: the profile's variable supplies the password, MySQL's is ignored", async () => {
  assert.equal(mysqlProfile.passwordVariable, "UNCUTSQL_MYSQL_PASSWORD");
  const rules = { ...exampleTargets, passwordVariable: "UNCUTSQL_EXAMPLE_PASSWORD" };
  const env = { UNCUTSQL_EXAMPLE_PASSWORD: "s3cret", UNCUTSQL_MYSQL_PASSWORD: "other" };
  const parsed = await run(parseTarget("examplesql://app@db/shop", env, rules));
  assert.equal(connectionOptions(parsed).password, "s3cret");
  const without = await run(
    parseTarget("examplesql://app@db/shop", { UNCUTSQL_MYSQL_PASSWORD: "other" }, rules),
  );
  assert.equal(connectionOptions(without).password, undefined);
  // A URL password wins; MySQL's rules still read MySQL's variable.
  const inUrl = await run(parseTarget("examplesql://app:url@db/shop", env, rules));
  assert.equal(connectionOptions(inUrl).password, "url");
  const mysqlTarget = await run(parseTarget("mysql://app@db/shop", env));
  assert.equal(connectionOptions(mysqlTarget).password, "other");
});

// ---------------------------------------------------------------------------
// checkServerVersion.

test("checkServerVersion: the profile's check judges VERSION()", async () => {
  const server = fakeSession(() => [{ version: "1.2.3-example" }]);
  const seen: string[] = [];
  const version = await run(
    verifyServerVersion(server.session, undefined, (value) =>
      Effect.sync(() => void seen.push(value)),
    ),
  );
  assert.equal(version, "1.2.3-example");
  assert.deepEqual(seen, ["1.2.3-example"]);
  // MySQL's check refuses it.
  assert.match((await flip(verifyServerVersion(server.session))).message, /targets MySQL 8\.4 LTS/);
});

// ---------------------------------------------------------------------------
// session.

const exampleSession: MysqlSessionSettings = {
  clientCharset: "utf8mb4_general_ci",
  defaultLockWaitTimeout: "86400",
  namesCollation: "utf8mb4_example_ci",
  sqlMode: "STRICT_ALL_TABLES",
};

test("session: mode, names collation, client charset and lock-wait default come from the profile", async () => {
  const target = await run(parseTarget("mysql://app@db/shop", {}));
  assert.equal(connectionOptions(target, exampleSession).charset, "utf8mb4_general_ci");
  assert.equal(connectionOptions(target).charset, "utf8mb4_0900_ai_ci");

  const readBack = {
    character_set_client: "utf8mb4",
    character_set_connection: "utf8mb4",
    character_set_results: "utf8mb4",
    collation_connection: "utf8mb4_example_ci",
    foreign_key_checks: 1,
    lock_wait_timeout: 5,
    sql_mode: "STRICT_ALL_TABLES",
  };
  const server = fakeSession((sql) =>
    sql === "SELECT @@SESSION.lock_wait_timeout AS lock_wait_timeout"
      ? [{ lock_wait_timeout: 86400 }]
      : sql.startsWith("SELECT")
        ? [readBack]
        : [],
  );
  await run(setUpSession(server.session, undefined, exampleSession));
  assert.deepEqual(server.statements.slice(1, -1), [
    "SET SESSION sql_mode = 'STRICT_ALL_TABLES'",
    "SET NAMES utf8mb4 COLLATE utf8mb4_example_ci",
    "SET SESSION foreign_key_checks = 1",
    "SET SESSION lock_wait_timeout = 5",
  ]);
  // MySQL's session expects its own mode and collation, and keeps a lock wait of 86400.
  const mysql = await flip(setUpSession(server.session));
  assert.match(
    mysql.message,
    /collation_connection is "utf8mb4_example_ci", not utf8mb4_0900_ai_ci/,
  );
  assert.equal(
    server.statements.filter((sql) => sql === "SET SESSION lock_wait_timeout = 5").length,
    1,
  );
});

// ---------------------------------------------------------------------------
// introspection: queries, COLUMN_TYPE parser and COLUMN_DEFAULT reader.

const base = mysqlProfile.introspection;

/** A server with display widths, quoted defaults, `IGNORED` and `TEMPORARY` tables. */
const exampleIntrospection: MysqlIntrospection = {
  columnDefault: ({ columnDefault, typeName }) => {
    if (columnDefault === undefined || columnDefault === "NULL") {
      return undefined;
    }
    const now = /^current_timestamp(?:\(([0-6]?)\))?$/i.exec(columnDefault);
    if (now && (typeName === "datetime" || typeName === "timestamp")) {
      return { now: Number(now[1] || 0) };
    }
    return /^'|^-?[0-9]/.test(columnDefault) ? { literal: null } : { expression: null };
  },
  parseColumnType: (type) =>
    base.parseColumnType(
      type === "tinyint(1)"
        ? type
        : type.replace(/^(tinyint|smallint|mediumint|int|bigint|year)\([0-9]+\)/, "$1"),
    ),
  queries: (databases) => {
    const queries = base.queries(databases);
    return {
      ...queries,
      statistics: queries.statistics.replace(
        "IS_VISIBLE AS visible, EXPRESSION IS NOT NULL AS isExpression",
        "IF(IGNORED = 'YES', 'NO', 'YES') AS visible, 0 AS isExpression",
      ),
      tables: `${queries.tables} AND t.TABLE_TYPE <> 'TEMPORARY'`,
    };
  },
};

const pair = { charset: "utf8mb4", coll: "utf8mb4_bin" };

/** A catalog of one table `t` (and a temporary `tmp` unless the query excludes it). */
const catalogSession = (introspection: MysqlIntrospection) => {
  const sql = introspection.queries(databaseList(["shop"]));
  const column = (name: string, type: string, dflt: unknown, nullable = "YES") => ({
    charset: null,
    coll: null,
    db: "shop",
    dflt,
    extra: "",
    name,
    nullable,
    tbl: "t",
    type,
  });
  const rows: Record<string, (statement: string) => readonly Row[]> = {
    [sql.columns]: () => [
      column("id", "int(11)", null, "NO"),
      column("flag", "tinyint(1)", "0"),
      column("born", "year(4)", "NULL"),
      column("label", "varchar(8)", "'it''s'"),
      column("at", "datetime", "current_timestamp()"),
      column("token", "char(36)", "uuid()"),
    ],
    [sql.foreignKeys]: () => [],
    [sql.objects]: () => [],
    [sql.schemata]: () => [{ name: "shop", ...pair }],
    [sql.statistics]: () => [
      {
        col: "id",
        coll: "A",
        db: "shop",
        indexType: "BTREE",
        isExpression: 0,
        name: "PRIMARY",
        nonUnique: 0,
        subPart: null,
        tbl: "t",
        visible: "YES",
      },
    ],
    [sql.tableConstraints]: () => [],
    [sql.tables]: (statement) => [
      { db: "shop", engine: "InnoDB", name: "t", options: "", type: "BASE TABLE", ...pair },
      ...(statement.includes("<> 'TEMPORARY'")
        ? []
        : [{ db: "shop", engine: "InnoDB", name: "tmp", options: "", type: "TEMPORARY", ...pair }]),
    ],
    [sql.views]: () => [],
  };
  return fakeSession((statement) => {
    if (statement.startsWith("SELECT DATABASE() AS db, @@character_set_server")) {
      return [{ db: "shop", ...pair }];
    }
    const answer = rows[statement];
    assert.ok(answer, `unexpected statement ${statement}`);
    return answer(statement);
  });
};

test("introspection: statements, display widths and quoted defaults come from the profile", async () => {
  const list = databaseList(["shop"]);
  const statistics = exampleIntrospection.queries(list).statistics;
  assert.match(statistics, /IGNORED/);
  assert.doesNotMatch(statistics, /EXPRESSION|IS_VISIBLE/);

  const live = await run(
    inspectDatabase(catalogSession(exampleIntrospection).session, [], exampleIntrospection),
  );
  const [table] = live.schema.tables;
  assert.equal(live.schema.tables.length, 1, "the temporary table is excluded");
  assert.deepEqual(
    table!.columns.map(({ constraints, dataType, name }) => [
      name,
      dataType,
      constraints.find(({ kind }) => kind === "Default")?.properties,
    ]),
    [
      ["id", { name: "int" }, undefined],
      ["flag", { name: "boolean" }, { literal: null }],
      ["born", { name: "year" }, undefined],
      ["label", { length: 8, name: "varchar" }, { literal: null }],
      ["at", { fsp: 0, name: "datetime" }, { now: 0 }],
      ["token", { length: 36, name: "char" }, { expression: null }],
    ],
  );

  // Under MySQL's profile, the same catalog fails at the first difference.
  const mysqlTables = await flip(inspectDatabase(catalogSession(base).session));
  assert.equal(mysqlTables.message, "Unsupported live schema object temporary shop.tmp");
  assert.equal(base.parseColumnType("int(11)"), undefined);
  assert.deepEqual(base.columnDefault({ columnDefault: "NULL", extra: "", typeName: "year" }), {
    literal: null,
  });
});

test("introspection: the history tables validate through the profile's parser and default reader", async () => {
  const widths = historySession("examplesql", "int(11)", "NULL");
  const rules: HistoryRules = { dialect: "examplesql", introspection: exampleIntrospection };
  assert.equal((await run(readHistory(widths.session, false, rules))).lastId, 1);
  const refused = await flip(readHistory(widths.session, false, { ...rules, introspection: base }));
  assert.equal(refused.message, "Unrecognized migration-progress table format");
});

// ---------------------------------------------------------------------------
// fingerprint.

test("fingerprint: the profile's statements replace MySQL's, and a kind may have none", async () => {
  const queries: FingerprintQueries = (databases) => {
    const { check, column, view } = mysqlProfile.fingerprint(databases);
    return {
      check: check!.replace(
        "c.CONSTRAINT_NAME = t.CONSTRAINT_NAME",
        "c.CONSTRAINT_NAME = t.CONSTRAINT_NAME AND c.TABLE_NAME = t.TABLE_NAME",
      ),
      column: column!,
      view: view!,
    };
  };
  const server = fakeSession((sql) => {
    if (sql === "SELECT DATABASE() AS db") {
      return [{ db: "shop" }];
    }
    return sql.includes("CHECK_CLAUSE")
      ? [{ db: "shop", name: "c1", tbl: "t", value: "`a` > 0" }]
      : [];
  });
  assert.deepEqual(await run(catalogFingerprint(server.session, [], queries)), {
    "check <default>.t.c1": "`a` > 0",
  });
  assert.equal(server.statements.length, 4);
  assert.match(server.statements[1]!, /c\.TABLE_NAME = t\.TABLE_NAME/);
  assert.ok(!server.statements.some((sql) => sql.includes("INFORMATION_SCHEMA.STATISTICS")));

  const mysql = fakeSession((sql) => (sql === "SELECT DATABASE() AS db" ? [{ db: "shop" }] : []));
  await run(catalogFingerprint(mysql.session));
  assert.equal(mysql.statements.length, 5);
});

// ---------------------------------------------------------------------------
// trivia.

test("trivia: the script protocol splits and refuses with the grammar's comment rules", async () => {
  const derived = scriptProtocol({
    rejected: [{ message: "X comments are not supported", prefix: "/*X!" }],
  });
  const statements = await run(derived.splitScript("/*!50100 a; */ DO 1; /*+ b */ DO 2"));
  assert.deepEqual(
    statements.map(({ sql }) => sql),
    ["DO 1", "DO 2"],
  );
  const refused = await flip(derived.checkScript("CREATE DATABASE a; /*X! b */"));
  assert.equal(
    refused.message,
    "Invalid migration script: X comments are not supported (offset 19)",
  );
  assert.deepEqual(derived.statementTargets("/*! x */ DROP TABLE t", "shop").relations, [
    "<default>.t",
  ]);

  // MySQL's protocol uses the grammar's server-neutral messages.
  const mysql = scriptProtocol(mysqlProfile.trivia);
  assert.equal(
    (await flip(mysql.splitScript("DO /*!1 */ 1"))).message,
    "Invalid migration script: version comments are not supported: the server executes their content (offset 3)",
  );
  assert.equal(
    (await flip(mysql.splitScript("DO /*+ x */ 1"))).message,
    "Invalid migration script: optimizer hints are not supported: the server applies their content (offset 3)",
  );
});

// ---------------------------------------------------------------------------
// externalTables: the catalog capability, its options and the pre-connection refusal.

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (ast) => dialect.toDatabaseSchema(ast)));

const identity = { database: "Shop", lowerCaseTableNames: 2 } as const;

// The profile without its externalTables capability, derived by omission (exactOptionalPropertyTypes).
const { externalTables: carried, ...withoutExternalTables } = mysqlProfile;

test("externalTables: mysqlProfile carries the catalog queries and the options thread the identity and parser", () => {
  assert.equal(carried, mysqlExternalCatalogQueries);
  assert.equal(mysqlProfile.externalTables, mysqlExternalCatalogQueries);
  // The candidate read is broad, with no case predicate: the per-part external relation is
  // applied in JavaScript, and no SQL-side case mapping may prefilter it.
  const tables = mysqlExternalCatalogQueries.tables();
  assert.match(tables, /INFORMATION_SCHEMA\.TABLES/);
  assert.doesNotMatch(tables, /LOWER|WHERE/i);
  // The follow-ups take the resolved actual spelling, select TABLE_SCHEMA/TABLE_NAME for the
  // identity filter, and keep literal escaping safe.
  const columns = mysqlExternalCatalogQueries.columns("app", "p");
  assert.match(columns, /TABLE_SCHEMA AS db, TABLE_NAME AS tbl/);
  assert.match(columns, /CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation/);
  assert.match(columns, /TABLE_SCHEMA = 'app' AND TABLE_NAME = 'p'/);
  assert.match(mysqlExternalCatalogQueries.columns("a'b", "p"), /TABLE_SCHEMA = 'a''b'/);
  const statistics = mysqlExternalCatalogQueries.statistics("app", "p");
  assert.match(statistics, /TABLE_SCHEMA AS db, TABLE_NAME AS tbl/);
  assert.match(statistics, /INFORMATION_SCHEMA\.STATISTICS/);
  assert.doesNotMatch(statistics, /TABLE_CONSTRAINTS/);

  const options = externalCheckOptions(mysqlProfile, identity);
  assert.deepEqual(options, {
    connectionDatabase: "Shop",
    lowerCaseTableNames: 2,
    parseColumnType: mysqlProfile.introspection.parseColumnType,
    queries: mysqlExternalCatalogQueries,
  });
  // The active profile's parser wins, a custom one included.
  const custom = (type: string) => mysqlProfile.introspection.parseColumnType(type);
  const derived = externalCheckOptions(
    { ...mysqlProfile, introspection: { ...mysqlProfile.introspection, parseColumnType: custom } },
    identity,
  );
  assert.equal(derived?.parseColumnType, custom);
  // A profile without the capability has no options: the executor refuses before connecting.
  assert.equal(externalCheckOptions(withoutExternalTables, identity), undefined);
});

test("externalTables: a profile without the capability refuses externals before connecting", async () => {
  const target = "mysql://app@localhost/shop?socket=%2Fnonexistent%2Fmysqld.sock";
  const migration = migrationSource({ down: "SELECT 2;", id: 1, up: "SELECT 1;" });
  const verify = () => Effect.void;
  const without = mysqlExecutor(withoutExternalTables);
  // A desired model with an external table is refused before any connection attempt.
  const refused = await flip(
    without.apply(
      target,
      [migration],
      modelOf("DECLARE EXTERNAL TABLE ext.p (a INT NOT NULL)"),
      verify,
    ),
  );
  assert.equal(refused.message, "External objects are not supported by the mysql driver profile");
  // A migration's own externals are refused too, and a clean model reaches the connection.
  const externals = modelOf("DECLARE EXTERNAL TABLE ext.p (a INT NOT NULL)").externals;
  assert.ok(externals !== undefined);
  const inMigration = migrationSource({
    down: "SELECT 2;",
    externals,
    id: 1,
    up: "SELECT 1;",
  });
  assert.equal(
    (await flip(without.apply(target, [inMigration], modelOf(""), verify))).message,
    "External objects are not supported by the mysql driver profile",
  );
  const clean = await flip(without.apply(target, [migration], modelOf(""), verify));
  assert.match(clean.message, /^Cannot connect to mysql:\/\/app@localhost\/shop/);
  // MySQL's own profile does not refuse: it reaches the connection as well.
  const own = await flip(
    mysqlExecutor(mysqlProfile).apply(
      target,
      [migration],
      modelOf("DECLARE EXTERNAL TABLE ext.p (a INT NOT NULL)"),
      verify,
    ),
  );
  assert.match(own.message, /^Cannot connect to mysql:\/\/app@localhost\/shop/);
});

// The type of a derived profile is the profile type.
const _derived: MysqlDriverProfile = { ...mysqlProfile, introspection: exampleIntrospection };
void _derived;

// Legacy custom profiles need no internal capability/classifier field and remain type-compatible.
const _legacyCustomProfile: MysqlDriverProfile = {
  ...mysqlProfile,
  dialect: { ...mysqlProfile.dialect, name: "legacy-custom" },
};
void _legacyCustomProfile;
