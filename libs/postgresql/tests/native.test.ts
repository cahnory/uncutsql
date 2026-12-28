// Native PostgreSQL checks of ADR 0003 Decision 6, against the pinned PostgreSQL 18.7 server:
// version, acceptance oracle, formatting fidelity and model fidelity. Every native check lives in this one file so
// that a test run starts one cluster (`node --test` runs each file in its own process).
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect } from "effect";
import pg from "pg";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, TableIdentity } from "@uncutsql/core";

import {
  columnBuiltinTypes,
  pseudoBuiltinTypes,
  typesWithoutArray,
} from "../src/codecs/builtin-type-names.ts";
import { indexMethods } from "../src/codecs/create-index.ts";
import { closedTypeNames, typeNames } from "../src/codecs/type-name.ts";
import {
  createTrigger,
  extensionByName,
  extensionCatalog,
  fromDatabaseSchema,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import type {
  DataType,
  DataTypeName,
  ExtensionEntry,
  ExtensionInitialAccess,
  ExtensionRelation,
  ExtensionType,
  ExtensionVolatility,
  IndexMethod,
} from "../src/index.ts";
import { casts } from "../src/migration/casts.ts";
import { namedConstraints, tableConstraintNames } from "../src/migration/names.ts";
import { ownerPlaceholder, replaceAccessRole } from "../src/model/access-lists.ts";
import type { AccessKind } from "../src/model/access-lists.ts";
import {
  builtinAggregateNames,
  builtinFunctionNames,
  builtinTriggerFunctions,
  internalTriggerFunctions,
} from "../src/model/builtin-functions.ts";
import { languageExtensions } from "../src/model/extensions/languages.ts";
import { methodCapabilities } from "../src/model/indexes.ts";
import {
  ambiguousDefaults,
  ambiguousExtensionDefaults,
  defaultOperatorClass,
  extensionColumnDefault,
  operatorClasses,
} from "../src/model/operator-classes.ts";
import { resolveTableColumns } from "../src/semantic/columns.ts";
import { trivia } from "../src/tokens.ts";
import { commented, defaultComments, quotedComments } from "./fixtures/comment-cases.ts";
import { rejectedTriggers, triggerSetup } from "./fixtures/trigger-cases.ts";
import { accessMethodTests } from "./native/access-methods.ts";
import { aggregateChangeTests } from "./native/aggregate-changes.ts";
import { aggregateWindowCallTests } from "./native/aggregate-window-calls.ts";
import { aggregateTests } from "./native/aggregates.ts";
import { alterFunctionTests } from "./native/alter-function.ts";
import { alterIndexTests } from "./native/alter-index.ts";
import { alterSchemaTests } from "./native/alter-schema.ts";
import { alterTableActionsTests } from "./native/alter-table-actions.ts";
import { alterTableIndexPropertiesTests } from "./native/alter-table-index-properties.ts";
import { alterTypesTests } from "./native/alter-types.ts";
import { arbiterTests } from "./native/arbiters.ts";
import { baseTypeAlterationsTests } from "./native/base-type-alterations.ts";
import { baseTypesTests } from "./native/base-types.ts";
import { aclItems, builtinCatalogTests } from "./native/builtin-catalog.ts";
import { castTests } from "./native/casts.ts";
import { catalogSnapshot } from "./native/catalog.ts";
import { clusterPrivilegeTests } from "./native/cluster-privileges.ts";
import { collationTests } from "./native/collations.ts";
import { columnPropertiesTests } from "./native/column-properties.ts";
import { columnTypesTests } from "./native/column-types.ts";
import { commentKindTests } from "./native/comment-kinds.ts";
import { constraintIndexParametersTests } from "./native/constraint-index-parameters.ts";
import { constraintValidityTests } from "./native/constraint-validity.ts";
import { conversionTests } from "./native/conversions.ts";
import { copyTests } from "./native/copy.ts";
import { createSchemaTests } from "./native/create-schema.ts";
import { createTableLikeTests } from "./native/create-table-like.ts";
import { currentRoleTests } from "./native/current-role.ts";
import { cursorTests } from "./native/cursors.ts";
import { databaseTests } from "./native/databases.ts";
import { defaultPrivilegeTests } from "./native/default-privileges.ts";
import { doCallTests } from "./native/do-call.ts";
import { domainTests } from "./native/domains.ts";
import { dropCascadeTests } from "./native/drop-cascade.ts";
import { dropsTests } from "./native/drops.ts";
import { eventTriggerTests } from "./native/event-triggers.ts";
import { excludeTests } from "./native/exclude.ts";
import { expandContractTests } from "./native/expand-contract.ts";
import { expandFillContractTests } from "./native/expand-fill-contract.ts";
import { explainTests } from "./native/explain.ts";
import { extensionMemberTests } from "./native/extension-members.ts";
import { extensionTests } from "./native/extensions.ts";
import { extractTests } from "./native/extract.ts";
import { fitDifferentialTests } from "./native/fit-differential.ts";
import { foldedGuardTests } from "./native/folded-guard.ts";
import { foreignDataTests } from "./native/foreign-data.ts";
import { foreignTableTests } from "./native/foreign-tables.ts";
import { fromScopeTests } from "./native/from-scopes.ts";
import { functionBodiesTests } from "./native/function-bodies.ts";
import { functionLanguageTests } from "./native/function-languages.ts";
import { functionOptionTests } from "./native/function-options.ts";
import { identityOptionsTests } from "./native/identity-options.ts";
import { indexNamesTests, nullTreatmentTests } from "./native/index-names.ts";
import { indexPropertiesTests } from "./native/index-properties.ts";
import { inheritanceWritesTests } from "./native/inheritance-writes.ts";
import { inheritanceTests } from "./native/inheritance.ts";
import { jsonTableTests } from "./native/json-table.ts";
import { lexicalFormsTests } from "./native/lexical-forms.ts";
import { lockTests } from "./native/lock.ts";
import { maintenanceTests } from "./native/maintenance.ts";
import { materializedViewIndexTests } from "./native/materialized-view-indexes.ts";
import { materializedViewPropertyTests } from "./native/materialized-view-properties.ts";
import { mergeTests } from "./native/merge.ts";
import { migrationTests } from "./native/migrations.ts";
import { objectPrivilegeTests } from "./native/object-privileges.ts";
import { operatorClassDependencyTests, operatorClassTests } from "./native/operator-classes.ts";
import { operatorTests } from "./native/operators.ts";
import { ownedTests } from "./native/owned.ts";
import { partitionCloneTests } from "./native/partition-clones.ts";
import { partitionWritesTests } from "./native/partition-writes.ts";
import { partitionedIndexTests } from "./native/partitioned-indexes.ts";
import { partitionedTableTests } from "./native/partitioned-tables.ts";
import { partitionTests } from "./native/partitions.ts";
import { policyTests } from "./native/policies.ts";
import { preparedStatementTests } from "./native/prepared-statements.ts";
import { procedureTests } from "./native/procedures.ts";
import { publicationTests } from "./native/publications.ts";
import { queryResultTypesTests } from "./native/query-result-types.ts";
import { queryTailTests } from "./native/query-tail.ts";
import { rangeTypesTests } from "./native/range-types.ts";
import { refreshMaterializedViewTests } from "./native/refresh-materialized-view.ts";
import { returningTests } from "./native/returning.ts";
import { roleTests } from "./native/roles.ts";
import { rowComparisonTests } from "./native/row-comparisons.ts";
import { ruleFlowTests } from "./native/rule-flows.ts";
import { ruleTests } from "./native/rules.ts";
import { sequencePersistenceTests } from "./native/sequence-persistence.ts";
import { sequenceTests } from "./native/sequences.ts";
import {
  externalCluster,
  leftoverAction,
  nativeServer,
  offReason,
  orphanedSegments,
  pinnedVersionNum,
  resolveServerConfig,
  serverUnavailable,
  startEmbedded,
} from "./native/server.ts";
import { sessionCommandTests } from "./native/session-commands.ts";
import { sessionSettingTests } from "./native/session-settings.ts";
import { setSchemaTests } from "./native/set-schema.ts";
import { specialSyntaxTests } from "./native/special-syntax.ts";
import { sqlJsonTests } from "./native/sql-json.ts";
import { statisticsTests } from "./native/statistics.ts";
import { subscriptionTests } from "./native/subscriptions.ts";
import { tablePropertiesTests } from "./native/table-properties.ts";
import { tablespaceTests } from "./native/tablespaces.ts";
import { tailRecreationTests } from "./native/tail-recreation.ts";
import { temporalKeyTests } from "./native/temporal-keys.ts";
import { textSearchTests } from "./native/text-search.ts";
import { transactionTests } from "./native/transactions.ts";
import { transformTests } from "./native/transforms.ts";
import { triggerStateTests } from "./native/trigger-state.ts";
import { triggerTests } from "./native/triggers.ts";
import { truncateTests } from "./native/truncate.ts";
import { typedTablesTests } from "./native/typed-tables.ts";
import { typesTests } from "./native/types.ts";
import { usingIndexTests } from "./native/using-index.ts";
import { valueFailureTests } from "./native/value-failures.ts";
import { viewAlterFormTests } from "./native/view-alter-forms.ts";
import { viewFormTests } from "./native/view-forms.ts";
import { viewWriteTests } from "./native/view-writes.ts";
import { windowTests } from "./native/windows.ts";
import { withTests } from "./native/with.ts";
import { xmlTests } from "./native/xml.ts";
import { modelOf, script, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const server = nativeServer();

/** A check against the native server, skipped with its reason under `UNCUTSQL_POSTGRES=off`. */
const native = (name: string, body: (t: TestContext) => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const fixtures = new URL("./fixtures/schema/", import.meta.url);
const filesOf = (directory: string): readonly string[] =>
  globSync("*.sql", { cwd: new URL(`${directory}/`, fixtures) })
    .filter((file) => !file.endsWith(".setup.sql"))
    .map((file) => `${directory}/${file}`)
    .toSorted();
const source = (file: string): string => readFileSync(new URL(file, fixtures), "utf8");
/** The unmanaged side of a fixture: its optional `<fixture>.setup.sql`, run before it. */
const setupOf = (file: string): string => {
  const setup = new URL(file.replace(/\.sql$/, ".setup.sql"), fixtures);
  return existsSync(setup) ? readFileSync(setup, "utf8") : "";
};
/** A document as PostgreSQL runs it: without its `DECLARE EXTERNAL` statements (ADR 0024). */
const stripDeclarations = (text: string): string =>
  text.replace(/^DECLARE EXTERNAL\b[^;]*;/gim, "");
/** What creates a fixture's catalog in an empty database: its setup, then `text`. */
const runnable = (file: string, text = source(file)): string =>
  `${setupOf(file)}\n${stripDeclarations(text)}`;

/**
 * Runs a document as one query, except that each `CREATE INDEX CONCURRENTLY` is a query of its
 * own: a multi-statement query is a transaction block (ADR 0030, probe P1).
 */
const execute = async (client: pg.Client, text: string): Promise<void> => {
  for (const part of text.split(/^(CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b[^;]*;?)/im)) {
    if (part.trim() !== "") {
      await client.query(part);
    }
  }
};

const schemaDocument = document(schema, trivia);
const format = (text: string): string =>
  Effect.runSync(schemaDocument.encode(Effect.runSync(schemaDocument.decode(text))));
const convertModel = (text: string) =>
  Effect.runSync(toDatabaseSchema(Effect.runSync(schemaDocument.decode(text))));

// ---------------------------------------------------------------------------
// 1. Version: always the first test.

native(
  `the server is the pinned PostgreSQL 18.7 (server_version_num ${pinnedVersionNum})`,
  async () => {
    const version = await server.withDatabase(
      async (client) =>
        (
          await client.query<{ version: string }>(
            "SELECT current_setting('server_version_num') AS version",
          )
        ).rows[0]?.version,
    );
    assert.equal(version, pinnedVersionNum);
  },
);

native(
  "the embedded cluster listens only on a Unix socket in its temporary directory",
  async (t) => {
    const cluster = await server.cluster();
    if (server.config.kind !== "embedded") {
      return;
    }
    assert.ok(cluster.directory !== undefined && existsSync(cluster.directory));
    assert.equal(cluster.connection("postgres").host, cluster.directory);
    const settings = await server.withDatabase(
      async (client) =>
        (
          await client.query<{
            collate: string;
            encoding: string;
            listen: string;
            sockets: string;
          }>(
            `SELECT current_setting('listen_addresses') AS listen,
            current_setting('unix_socket_directories') AS sockets,
            pg_encoding_to_char(encoding) AS encoding, datcollate AS collate
          FROM pg_database WHERE datname = current_database()`,
          )
        ).rows[0],
    );
    assert.deepEqual(settings, {
      collate: "C",
      encoding: "UTF8",
      listen: "",
      sockets: cluster.directory,
    });
    t.diagnostic(`embedded PostgreSQL startup: ${Math.round(cluster.startupMs)} ms`);
  },
);

native("a stopped embedded cluster leaves no directory behind", async () => {
  if (server.config.kind !== "embedded") {
    return;
  }
  const cluster = await startEmbedded();
  assert.ok(cluster.directory !== undefined && existsSync(cluster.directory));
  await cluster.stop();
  assert.ok(!existsSync(cluster.directory), cluster.directory);
});

// ---------------------------------------------------------------------------
// Configuration: the environment switches and the error of a missing server.

test("configuration: the embedded server is the default", () => {
  assert.deepEqual(resolveServerConfig({}), { kind: "embedded" });
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_POSTGRES: "", UNCUTSQL_POSTGRES_URL: " " }), {
    kind: "embedded",
  });
});

test("configuration: UNCUTSQL_POSTGRES=off skips with a visible reason", () => {
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_POSTGRES: "off" }), {
    kind: "off",
    reason: offReason,
  });
  assert.equal(
    resolveServerConfig({
      UNCUTSQL_POSTGRES: "off",
      UNCUTSQL_POSTGRES_URL: "postgres://h/d",
    }).kind,
    "off",
  );
  assert.match(offReason, /UNCUTSQL_POSTGRES=off/);
  assert.throws(() => resolveServerConfig({ UNCUTSQL_POSTGRES: "no" }), /must be "off" or unset/);
  const off = nativeServer({ UNCUTSQL_POSTGRES: "off" });
  assert.equal(off.skip, offReason);
  assert.equal(server.skip, process.env["UNCUTSQL_POSTGRES"] === "off" ? offReason : false);
  return assert.rejects(off.cluster(), { message: offReason });
});

test("configuration: UNCUTSQL_POSTGRES_URL selects an external server", () => {
  const url = "postgres://user:secret@db.example:5433/admin?sslmode=disable";
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_POSTGRES_URL: url }), {
    kind: "external",
    url,
  });
  assert.throws(
    () => resolveServerConfig({ UNCUTSQL_POSTGRES_URL: "mysql://h/d" }),
    /postgres:\/\/ or postgresql:\/\//,
  );
  assert.throws(() => resolveServerConfig({ UNCUTSQL_POSTGRES_URL: "not a url" }), /URL/);
  const cluster = externalCluster(url);
  assert.equal(cluster.adminDatabase, "admin");
  assert.deepEqual(cluster.connection("uncutsql_test_1"), {
    connectionString: "postgres://user:secret@db.example:5433/uncutsql_test_1?sslmode=disable",
  });
  assert.equal(externalCluster("postgresql://localhost").adminDatabase, "postgres");
});

test("configuration: a missing server fails with the underlying error and the remedy", async () => {
  const missing = new Error("Cannot find package '@embedded-postgres/darwin-arm64'");
  await assert.rejects(
    startEmbedded(async () => {
      throw missing;
    }),
    (error: Error) => {
      assert.equal(error.cause, missing);
      assert.match(error.message, /Cannot find package '@embedded-postgres\/darwin-arm64'/);
      assert.match(error.message, /pnpm install/);
      assert.match(error.message, /allowBuilds/);
      assert.match(error.message, /UNCUTSQL_POSTGRES_URL/);
      return true;
    },
  );
  assert.match(serverUnavailable(undefined, ["initdb: error"]).message, /initdb: error/);
});

test("configuration: only unattached segments of this user whose creator exited are orphaned", () => {
  const listing = [
    "IPC status from <running system> as of Fri Dec  4 23:23:39 CET 2026",
    "T     ID     KEY        MODE       OWNER    GROUP NATTCH   CPID   LPID",
    "Shared Memory:",
    "m  65536 0x03c6a223 --rw------- postgres   daemon      6    815    815",
    "m 272498689 0x17735833 --rw------- me    staff      0  40001  40002",
    "m 310116354 0x1c554bb2 --rw------- me    staff      0  40003  40003",
    "m 60817412 0x1a9f9fd8 --rw------- me    staff      9  40004  40005",
    "m 48496645 0x1d1bd752 --rw------- other    staff      0  40006  40006",
  ].join("\n");
  // 40003 is a server of a parallel test process, between creating its segment and attaching it.
  const alive = (pid: number) => pid === 40003;
  assert.deepEqual(orphanedSegments(listing, "me", alive), ["272498689"]);
});

test("configuration: leftover clusters are stopped or removed only when their test process is gone", () => {
  const data = "/tmp/uncutsql-pg-abc/data";
  const minute = 60 * 1000;
  const postgres = (parent: number) => ({ command: `postgres -D ${data} -p 5432`, parent });
  // In use by a live test process, or still initializing: kept.
  assert.equal(leftoverAction(data, 4000, minute, postgres(3999)), "keep");
  assert.equal(leftoverAction(data, undefined, minute, undefined), "keep");
  // Its test process died and pid 1 adopted the server: stopped.
  assert.equal(leftoverAction(data, 4000, minute, postgres(1)), "stop");
  // The server is gone, or its pid now runs another program: removed, never stopped.
  assert.equal(leftoverAction(data, 4000, minute, undefined), "remove");
  assert.equal(
    leftoverAction(data, 4000, minute, { command: "/usr/sbin/cfprefsd agent", parent: 1 }),
    "remove",
  );
  assert.equal(leftoverAction(data, undefined, 2 * 60 * minute, undefined), "remove");
});

// ---------------------------------------------------------------------------
// 2. Acceptance oracle.

// `valid-external` holds the fixtures with externals, which other packages' checks of `valid`
// cannot run without a setup.
const valid = [
  ...filesOf("valid"),
  ...filesOf("valid-external"),
  ...filesOf("valid-concurrent"),
  ...filesOf("valid-functions"),
];
const invalid = filesOf("rejected/invalid");
const outOfScope = filesOf("rejected/out-of-scope");

test("the fixture directories are not empty", () => {
  assert.ok(valid.length >= 5 && invalid.length >= 5 && outOfScope.length >= 5);
});

// `DECLARE EXTERNAL` (ADR 0024) is UncutSQL syntax: PostgreSQL rejects it instead of creating.
const uncutsqlOnly = outOfScope.filter((file) =>
  file.startsWith("rejected/out-of-scope/external-"),
);

for (const file of [...valid, ...outOfScope.filter((item) => !uncutsqlOnly.includes(item))]) {
  native(`PostgreSQL accepts ${file}`, async () => {
    await server.withDatabase(async (client) => {
      await execute(client, runnable(file));
    });
  });
}

for (const file of [...invalid, ...uncutsqlOnly]) {
  native(`PostgreSQL rejects ${file}`, async () => {
    await server.withDatabase(async (client) => {
      await assert.rejects(client.query(source(file)), pg.DatabaseError);
    });
  });
}

// ---------------------------------------------------------------------------
// 3. Formatting fidelity.

const snapshot = (text: string) =>
  server.withDatabase(async (client) => {
    await execute(client, text);
    return catalogSnapshot(client);
  });

native("catalog snapshots tell apart schemas that differ in any compared part", async () => {
  const base = `CREATE SCHEMA s; CREATE TABLE s.t (a integer GENERATED BY DEFAULT AS IDENTITY (START 5),
    b text COLLATE "C" DEFAULT 'x' NOT NULL, CONSTRAINT k UNIQUE (a, b), CHECK (a > 0))`;
  const reference = await snapshot(base);
  assert.deepEqual(await snapshot(base), reference);
  for (const [from, to] of [
    ["CREATE SCHEMA s;", "CREATE SCHEMA s; CREATE SCHEMA u;"],
    ["integer", "bigint"],
    ["START 5", "START 6"],
    [`COLLATE "C"`, `COLLATE "POSIX"`],
    ["'x'", "'y'"],
    [" NOT NULL", ""],
    ["CONSTRAINT k", "CONSTRAINT j"],
    ["UNIQUE (a, b)", "UNIQUE (b, a)"],
    ["a > 0", "a >= 0"],
  ] as const) {
    assert.notDeepEqual(await snapshot(base.replace(from, to)), reference, `${from} → ${to}`);
  }
});

native("catalog snapshots compare view definitions through pg_get_viewdef", async () => {
  const base = `CREATE TABLE t (a integer, b text);
    CREATE VIEW v (x) AS SELECT a, b FROM t WHERE a > 0 ORDER BY b LIMIT 5`;
  const reference = await snapshot(base);
  assert.equal(reference.views.length, 1);
  for (const [from, to] of [
    ["(x) ", ""],
    ["a > 0", "a >= 0"],
    ["ORDER BY b", "ORDER BY b DESC"],
    ["LIMIT 5", "LIMIT 6"],
  ] as const) {
    assert.notDeepEqual(await snapshot(base.replace(from, to)), reference, `${from} → ${to}`);
  }
});

native(
  "catalog snapshots tell materialized views from plain ones and compare their queries",
  async () => {
    const table = "CREATE TABLE t (a integer, b text);";
    const reference = await snapshot(
      `${table} CREATE MATERIALIZED VIEW m (x) AS SELECT a, b FROM t WHERE a > 0 WITH NO DATA`,
    );
    assert.equal(reference.views.length, 1);
    for (const variant of [
      "CREATE VIEW m (x) AS SELECT a, b FROM t WHERE a > 0",
      "CREATE MATERIALIZED VIEW m AS SELECT a, b FROM t WHERE a > 0 WITH NO DATA",
      "CREATE MATERIALIZED VIEW m (x) AS SELECT a, b FROM t WHERE a >= 0 WITH NO DATA",
    ]) {
      assert.notDeepEqual(await snapshot(`${table} ${variant}`), reference, variant);
    }
  },
);

// ADR 0019 Decision 3 hypothesis: ONLY changes nothing on a table without inheritance or partitions.
native("ALTER TABLE ONLY and ALTER TABLE give equal catalogs on a plain table", async () => {
  const table = "CREATE TABLE t (a integer NOT NULL, b integer); CREATE TABLE u (a integer);";
  const constraints = [
    "ADD CONSTRAINT t_pkey PRIMARY KEY (a)",
    "ADD CONSTRAINT t_uq UNIQUE (b)",
    "ADD CONSTRAINT t_chk CHECK (b > 0)",
    "ADD CONSTRAINT t_fk FOREIGN KEY (a) REFERENCES t (a)",
  ];
  const alter = (only: string) =>
    `${table} ${constraints.map((item) => `ALTER TABLE ${only}t ${item};`).join(" ")}`;
  const plain = await snapshot(alter(""));
  assert.ok(plain.relations.length > 1);
  assert.deepEqual(await snapshot(alter("ONLY ")), plain);
  assert.notDeepEqual(await snapshot(table), plain);
});

native("catalog snapshots compare sequences and their owners", async () => {
  const table = "CREATE TABLE t (id integer);";
  const base = `${table} CREATE SEQUENCE s AS integer INCREMENT 2 MINVALUE 3 MAXVALUE 99 START 5 CACHE 4 CYCLE OWNED BY t.id`;
  const reference = await snapshot(base);
  assert.equal(reference.sequences.length, 1);
  for (const [from, to] of [
    ["AS integer", "AS smallint"],
    ["INCREMENT 2", "INCREMENT 3"],
    ["MINVALUE 3", "MINVALUE 4"],
    ["MAXVALUE 99", "MAXVALUE 98"],
    ["START 5", "START 6"],
    ["CACHE 4", "CACHE 5"],
    [" CYCLE", ""],
    [" OWNED BY t.id", ""],
  ] as const) {
    assert.notDeepEqual(await snapshot(base.replace(from, to)), reference, `${from} → ${to}`);
  }
});

native("catalog snapshots compare functions, their attributes and bodies", async () => {
  const base = `CREATE FUNCTION f(a integer DEFAULT 1, OUT b text) STABLE STRICT SECURITY DEFINER PARALLEL SAFE COST 7 SET search_path = a, b LANGUAGE sql AS 'SELECT ''x'''`;
  const reference = await snapshot(base);
  assert.equal(reference.functions.length, 1);
  for (const [from, to] of [
    ["a integer", "a bigint"],
    ["a integer", "x integer"],
    ["DEFAULT 1", "DEFAULT 2"],
    ["OUT b text", "OUT b varchar"],
    ["STABLE", "IMMUTABLE"],
    [" STRICT", ""],
    ["SECURITY DEFINER", "SECURITY INVOKER"],
    ["PARALLEL SAFE", "PARALLEL RESTRICTED"],
    ["COST 7", "COST 8"],
    ["a, b", "a, c"],
    ["LANGUAGE sql AS 'SELECT ''x'''", "LANGUAGE sql AS 'SELECT ''x'' '"],
    ["f(", "g("],
  ] as const) {
    assert.notDeepEqual(await snapshot(base.replace(from, to)), reference, `${from} → ${to}`);
  }
});

// ADR 0023 Decision 1 (P2): PostgreSQL discards the modifiers and sizes of argument and result
// types, so `varchar(10)` and `varchar` are the same overload and the model keeps no modifiers.
native("PostgreSQL discards argument and result type modifiers", async () => {
  await server.withDatabase(async (client) => {
    await client.query(
      `CREATE FUNCTION f(a varchar(10), b numeric(8, 2), c integer[3][], d char(4), e timestamp(3)) RETURNS varchar(5) LANGUAGE sql AS 'SELECT NULL'`,
    );
    const row = (
      await client.query<{ arguments: string; result: string }>(
        `SELECT pg_get_function_identity_arguments(oid) AS arguments, pg_get_function_result(oid) AS result FROM pg_proc WHERE proname = 'f'`,
      )
    ).rows[0]!;
    assert.equal(
      row.arguments,
      "a character varying, b numeric, c integer[], d character, e timestamp without time zone",
    );
    assert.equal(row.result, "character varying");
    // The same signature collides, and DROP resolves it without modifiers.
    await assert.rejects(
      client.query(
        `CREATE FUNCTION f(a varchar, b numeric, c integer[], d bpchar, e timestamp) RETURNS text LANGUAGE sql AS 'SELECT NULL'`,
      ),
      pg.DatabaseError,
    );
    await client.query("DROP FUNCTION f(varchar, numeric, integer[], char, timestamp)");
  });
  const model = convertModel(
    "CREATE FUNCTION f(a varchar(10), b numeric(8, 2), c integer[3][], d char(4), e timestamp(3)) RETURNS varchar(5) LANGUAGE sql AS 'SELECT NULL'",
  );
  assert.deepEqual(model.functions![0]!.signature, [
    { name: "character varying" },
    { name: "numeric" },
    { dimensions: 1, name: "integer" },
    { name: "character" },
    { name: "timestamp without time zone" },
  ]);
});

// ADR 0023 Decision 3 (P4): the search_path of a function is stored as the model normalizes it.
native("a function's search_path is stored as the model normalizes it", async () => {
  const cases = [
    "app, public",
    "'app', 'public'",
    "APP, Public",
    `"App", 'x y', "$user"`,
    "''",
    `'Mixed', "quoted""name"`,
  ];
  for (const path of cases) {
    const text = `CREATE FUNCTION f() RETURNS integer LANGUAGE sql SET search_path TO ${path} AS 'SELECT 1'`;
    const model = convertModel(text);
    const stored = await server.withDatabase(async (client) => {
      await client.query(text);
      return (
        await client.query<{ value: string }>(
          `SELECT regexp_replace(c, '^search_path=', '') AS value FROM pg_proc, unnest(proconfig) AS c WHERE proname = 'f'`,
        )
      ).rows[0]!.value;
    });
    // The model holds the text `proconfig` stores: `quote_identifier` names joined by `, `.
    const written = (model.functions![0]!.definition["set"] as { search_path: string }).search_path;
    assert.equal(stored, written, path);
  }
});

// ADR 0023 Decisions 1 and 4: the signature, the derived result and the body of the model are
// what PostgreSQL stores for the valid fixtures that declare functions.
for (const file of valid.filter((name) => /CREATE (OR REPLACE )?FUNCTION/i.test(source(name)))) {
  native(`${file}: the functions of the model match pg_proc`, async () => {
    const model = convertModel(source(file));
    assert.ok(model.functions!.length > 0);
    const rows = await server.withDatabase(async (client) => {
      await client.query(runnable(file));
      return (
        await client.query<{
          body: string;
          name: string;
          result: string;
          schema: string;
          types: string[];
        }>(
          `SELECT n.nspname AS schema, p.proname AS name, p.prosrc AS body,
            format_type(p.prorettype, NULL) AS result,
            ARRAY(SELECT format_type(t, NULL) FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY AS u(t, o) ORDER BY o) AS types
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.prokind = 'f' AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
            AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass
              AND d.objid = p.oid AND d.deptype = 'e')`,
        )
      ).rows;
    });
    // `format_type` qualifies an extension type outside `public` (ADR 0026 Decision 3).
    const typeText = (type: unknown) => {
      const { dimensions, name, schema } = type as {
        dimensions?: number;
        name: string;
        schema?: string;
      };
      const base = schema === undefined || schema === "public" ? name : `${schema}.${name}`;
      return dimensions === undefined ? base : `${base}[]`;
    };
    const declared = model.functions!.map((fn) => {
      const returns = fn.definition["returns"] as {
        table?: { type: unknown }[];
        type?: unknown;
      };
      return {
        body: fn.definition["body"] ?? "",
        name: fn.name,
        result:
          returns.table === undefined
            ? typeText(returns.type)
            : returns.table.length === 1
              ? typeText(returns.table[0]!.type)
              : "record",
        schema: fn.identity.schema,
        types: (fn.signature as unknown[]).map(typeText),
      };
    });
    const order = (items: readonly { name: string; schema?: string; types: string[] }[]) =>
      items.toSorted((left, right) =>
        JSON.stringify([left.schema, left.name, left.types]) <
        JSON.stringify([right.schema, right.name, right.types])
          ? -1
          : 1,
      );
    assert.deepEqual(
      order(rows.map((row) => ({ ...row }))),
      order(declared as { name: string; schema: string; types: string[] }[]),
    );
  });
}

// ADR 0022 Decision 3 (P1a, P1b, P1e, P10): the model of a serial column has the sequence name,
// NOT NULL and default PostgreSQL gives it, and equals the explicit owned-sequence form.
native("serial columns give the derived sequence name, NOT NULL and default", async () => {
  const long = (letter: string) => letter.repeat(40);
  const cases: readonly string[] = [
    "CREATE TABLE t (id serial)",
    'CREATE TABLE "T" ("Id" bigserial)',
    `CREATE TABLE ${long("a")} (${long("b")} smallserial)`,
    `CREATE TABLE ${long("a")}x (b serial)`,
    `CREATE TABLE t (${long("b")}y serial2, c serial8)`,
  ];
  for (const sql of cases) {
    const model = Effect.runSync(toDatabaseSchema(Effect.runSync(schemaDocument.decode(sql))));
    const actual = await snapshot(sql);
    assert.deepEqual(
      actual.sequences.map((item) => (item as { name: string }).name),
      model.sequences!.map((item) => item.name),
      sql,
    );
    assert.ok(
      actual.columns.every((column) => (column as { notNull: boolean }).notNull),
      sql,
    );
    const explicit = [
      ...model.tables.flatMap((table) => [
        `CREATE TABLE ${JSON.stringify(table.name)} (${table.columns
          .map(
            (column) =>
              `${JSON.stringify(column.name)} ${(column.dataType as { name: string }).name} NOT NULL`,
          )
          .join(", ")});`,
      ]),
      ...model.sequences!.map(
        (item) =>
          `CREATE SEQUENCE ${JSON.stringify(item.name)} AS ${(item.definition as { dataType: string }).dataType} OWNED BY ${JSON.stringify(item.owner!.table.name)}.${JSON.stringify(item.owner!.column)};
          ALTER TABLE ${JSON.stringify(item.owner!.table.name)} ALTER COLUMN ${JSON.stringify(item.owner!.column)} SET DEFAULT nextval(${`'${JSON.stringify(item.name).replaceAll("'", "''")}'`}::regclass);`,
      ),
    ].join("\n");
    assert.deepEqual(await snapshot(explicit), actual, sql);
  }
});

// ADR 0022 Decision 4 (P6): every spelling of a nextval default stores the same catalog value.
native("every nextval spelling gives equal catalogs", async () => {
  const create = (argument: string) =>
    `CREATE SEQUENCE s; CREATE TABLE t (a bigint DEFAULT nextval(${argument}))`;
  const spellings = [
    "'s'",
    "'S'",
    "'public.s'",
    "'s'::regclass",
    "CAST('s' AS regclass)",
    "'\"s\"'",
  ];
  const reference = await snapshot(create("'s'::regclass"));
  assert.deepEqual(
    reference.columns.map((column) => (column as { default?: string }).default),
    ["nextval('s'::regclass)"],
  );
  for (const spelling of spellings) {
    assert.deepEqual(await snapshot(create(spelling)), reference, spelling);
  }
  assert.notDeepEqual(
    await snapshot(
      `CREATE SEQUENCE s; CREATE SEQUENCE u; CREATE TABLE t (a bigint DEFAULT nextval('u'))`,
    ),
    reference,
  );
});

for (const file of valid) {
  native(`${file} and its formatted form give equal catalogs`, async () => {
    const formatted = format(source(file));
    const before = await snapshot(runnable(file));
    assert.ok(before.relations.length + before.schemas.length > 1, `${file} creates objects`);
    assert.deepEqual(await snapshot(runnable(file, formatted)), before);
  });
}

// ---------------------------------------------------------------------------
// 4. Model fidelity.

const fromModel = (text: string): string =>
  Effect.runSync(
    Effect.gen(function* () {
      const model = yield* toDatabaseSchema(yield* schemaDocument.decode(text));
      const statements = yield* fromDatabaseSchema(JSON.parse(JSON.stringify(model)));
      return yield* schemaDocument.encode(statements);
    }),
  );

for (const file of valid) {
  native(`${file} and the statements of its JSON-restored model give equal catalogs`, async () => {
    assert.deepEqual(
      await snapshot(runnable(file, fromModel(source(file)))),
      await snapshot(runnable(file)),
    );
  });
}

// ---------------------------------------------------------------------------
// 5. Derived names (ADR 0004 Decision 7, item 3): in a fresh database, PostgreSQL names every
// constraint as `names.ts` derives it, including implied NOT NULL and truncated multibyte names.

const contypes = {
  Check: "c",
  Exclude: "x",
  ForeignKey: "f",
  NotNull: "n",
  PrimaryKey: "p",
  Unique: "u",
} as const;

const constraintRows = (text: string) =>
  server.withDatabase(async (client) => {
    await execute(client, text);
    return (
      await client.query<{
        name: string;
        schema: string;
        table: string;
        type: string;
      }>(
        `SELECT n.nspname AS schema, c.relname AS "table", con.conname AS name, con.contype AS type
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'`,
      )
    ).rows.map((row) => ({ ...row }));
  });

const sortRows = <A extends { name: string; schema: string; table: string }>(rows: readonly A[]) =>
  rows.toSorted((left, right) =>
    JSON.stringify([left.schema, left.table, left.name]) <
    JSON.stringify([right.schema, right.table, right.name])
      ? -1
      : 1,
  );

const derivedRows = (text: string) =>
  Effect.runSync(toDatabaseSchema(Effect.runSync(schemaDocument.decode(text)))).tables.flatMap(
    (table) =>
      tableConstraintNames(table).map((item) => ({
        name: item.name,
        schema: table.identity.schema!,
        table: table.name,
        type: contypes[item.kind],
      })),
  );

/** The constraints `text` creates over `setup` have the names its model derives. */
const assertDerivedNames = async (text: string, setup = "") => {
  const unmanaged = new Set(
    (setup === "" ? [] : await constraintRows(setup)).map((row) => JSON.stringify(row)),
  );
  const created = (await constraintRows(`${setup}\n${stripDeclarations(text)}`)).filter(
    (row) => !unmanaged.has(JSON.stringify(row)),
  );
  assert.deepEqual(sortRows(created), sortRows(derivedRows(text)));
};

for (const file of valid) {
  native(`${file}: PostgreSQL assigns the derived constraint names`, async () => {
    await assertDerivedNames(source(file), setupOf(file));
  });
}

native("the index access methods and their capabilities match pg_am (ADR 0020)", async () => {
  const rows = await server.withDatabase(async (client) => {
    await client.query("CREATE TABLE t (a integer); CREATE INDEX i ON t (a)");
    const definition = (
      await client.query<{ d: string }>("SELECT pg_get_indexdef('i'::regclass) AS d")
    ).rows[0]!.d;
    // A btree index is always written with USING btree.
    assert.equal(definition, "CREATE INDEX i ON public.t USING btree (a)");
    return (
      await client.query<{
        amname: IndexMethod;
        include: boolean;
        multiColumn: boolean;
        ordered: boolean;
        unique: boolean;
      }>(`SELECT amname,
          pg_indexam_has_property(oid, 'can_include') AS include,
          pg_indexam_has_property(oid, 'can_multi_col') AS "multiColumn",
          pg_indexam_has_property(oid, 'can_order') AS ordered,
          pg_indexam_has_property(oid, 'can_unique') AS "unique"
        FROM pg_am WHERE amtype = 'i' ORDER BY amname`)
    ).rows;
  });
  assert.deepEqual(
    Object.fromEntries(rows.map(({ amname, ...capabilities }) => [amname, capabilities])),
    methodCapabilities,
  );
});

native("the built-in operator classes match pg_opclass (ADR 0020 Decision 3)", async () => {
  const rows = await server.withDatabase(
    async (client) =>
      (
        await client.query<{
          default: boolean;
          input: string;
          method: IndexMethod;
          name: string;
        }>(
          `SELECT am.amname AS method, c.opcname AS name, format_type(c.opcintype, NULL) AS input,
            c.opcdefault AS "default"
          FROM pg_opclass c JOIN pg_am am ON am.oid = c.opcmethod
          JOIN pg_namespace n ON n.oid = c.opcnamespace
          WHERE am.amtype = 'i' AND n.nspname = 'pg_catalog' ORDER BY 1, 2`,
        )
      ).rows,
  );
  const live: Record<string, Record<string, readonly [string, boolean]>> = {};
  for (const row of rows) {
    (live[row.method] ??= {})[row.name] = [row.input, row.default];
  }
  assert.deepEqual(live, operatorClasses);
});

native(
  "PostgreSQL picks and omits the default operator classes the model normalizes away",
  async () => {
    // Every supported column type, and arrays, under every method.
    const types = [
      ...closedTypeNames.filter((name) => name !== "float"),
      "integer[]",
      "text[]",
      "uuid[]",
    ];
    const typeOf = (sql: string): DataType =>
      sql.endsWith("[]")
        ? { dimensions: 1, name: sql.slice(0, -2) as DataTypeName }
        : { name: sql as DataTypeName };
    await server.withDatabase(async (client) => {
      const definition = async (sql: string): Promise<string | undefined> => {
        await client.query("BEGIN");
        try {
          await client.query(sql);
          return (await client.query<{ d: string }>("SELECT pg_get_indexdef('i'::regclass) AS d"))
            .rows[0]!.d;
        } catch {
          return undefined;
        } finally {
          await client.query("ROLLBACK");
        }
      };
      const ambiguous: Record<string, string[]> = {};
      for (const method of indexMethods) {
        ambiguous[method] = [];
        for (const type of types) {
          const table = `CREATE TABLE t (c ${type}); `;
          // Without a class, PostgreSQL picks the default the model computes, or fails.
          const picked = await definition(`${table} CREATE INDEX i ON t USING ${method} (c)`);
          const expected = defaultOperatorClass(method, typeOf(type));
          assert.equal(picked !== undefined, expected !== undefined, `${method} ${type}`);
          for (const [name, [, isDefault]] of Object.entries(operatorClasses[method])) {
            const sql = `${table} CREATE INDEX i ON t USING ${method} (c ${name})`;
            const written = await definition(sql);
            if (written === undefined) {
              continue;
            }
            // pg_get_indexdef omits exactly the class the column rule drops.
            assert.equal(!written.includes(` ${name})`), name === expected, sql);
            // On an expression, it omits a default class unless the class is ambiguous.
            const onExpression = await definition(
              `${table} CREATE INDEX i ON t USING ${method} ((c::${type}) ${name})`,
            );
            assert.equal(onExpression?.includes(` ${name})`), written.includes(` ${name})`), sql);
            if (isDefault && written.includes(` ${name})`)) {
              ambiguous[method].push(name);
            }
          }
        }
        ambiguous[method] = [...new Set(ambiguous[method])].toSorted();
      }
      assert.deepEqual(ambiguous, ambiguousDefaults);
      // Qualified by pg_catalog, a class is written unqualified.
      assert.equal(
        await definition(
          'CREATE TABLE t (a text); CREATE INDEX i ON t (a COLLATE "C" pg_catalog.text_pattern_ops DESC)',
        ),
        'CREATE INDEX i ON public.t USING btree (a COLLATE "C" text_pattern_ops DESC)',
      );
    });
  },
);

native("PostgreSQL picks and omits the extension default operator classes (ADR 0026)", async () => {
  const names = ["btree_gin", "btree_gist", "citext", "hstore"];
  const types = [
    ...closedTypeNames.filter((name) => name !== "float"),
    "integer[]",
    "text[]",
    "citext",
    "hstore",
  ];
  const typeOf = (sql: string): DataType =>
    sql.endsWith("[]")
      ? { dimensions: 1, name: sql.slice(0, -2) as DataTypeName }
      : sql === "citext" || sql === "hstore"
        ? { name: sql, schema: "public" }
        : { name: sql as DataTypeName };
  await server.withDatabase(async (client) => {
    for (const name of names) {
      await client.query(`CREATE EXTENSION ${name}`);
    }
    const definition = async (sql: string): Promise<string | undefined> => {
      await client.query("BEGIN");
      try {
        await client.query(sql);
        return (await client.query<{ d: string }>("SELECT pg_get_indexdef('i'::regclass) AS d"))
          .rows[0]!.d;
      } catch {
        return undefined;
      } finally {
        await client.query("ROLLBACK");
      }
    };
    const ambiguous: Record<string, string[]> = {};
    // The built-in methods that an extension provides default classes for.
    for (const method of ["btree", "gin", "gist", "hash"]) {
      const classes = names
        .flatMap((name) => extensionByName(name)!.operatorClasses)
        .filter((item) => item.method === method);
      const found = new Set<string>();
      for (const type of types) {
        const table = `CREATE TABLE t (c ${type}); `;
        const picked = await definition(`${table} CREATE INDEX i ON t USING ${method} (c)`);
        const expected =
          defaultOperatorClass(method, typeOf(type)) ??
          extensionColumnDefault(method, typeOf(type))?.value.name;
        assert.equal(picked !== undefined, expected !== undefined, `${method} ${type}`);
        for (const item of classes) {
          const sql = `${table} CREATE INDEX i ON t USING ${method} (c ${item.name})`;
          const written = await definition(sql);
          if (written === undefined) {
            continue;
          }
          // pg_get_indexdef omits exactly the class the column rule drops.
          assert.equal(!written.includes(` ${item.name})`), item.name === expected, sql);
          const onExpression = await definition(
            `${table} CREATE INDEX i ON t USING ${method} ((c::${type}) ${item.name})`,
          );
          assert.equal(
            onExpression?.includes(` ${item.name})`),
            written.includes(` ${item.name})`),
            sql,
          );
          if (item.default && written.includes(` ${item.name})`)) {
            found.add(item.name);
          }
        }
      }
      if (found.size > 0) {
        ambiguous[method] = [...found].toSorted();
      }
    }
    assert.deepEqual(ambiguous, ambiguousExtensionDefaults);
  });
});

native("PostgreSQL rejects what the index method capability diagnostics report", async () => {
  await server.withDatabase(async (client) => {
    await client.query("CREATE TABLE t (a integer, b integer, j jsonb)");
    for (const sql of [
      "CREATE UNIQUE INDEX i ON t USING hash (a)",
      "CREATE INDEX i ON t USING spgist (a, b)",
      "CREATE INDEX i ON t USING brin (a ASC)",
      "CREATE INDEX i ON t USING gin (j NULLS FIRST)",
      "CREATE INDEX i ON t USING gin (j) INCLUDE (a)",
      "CREATE INDEX i ON t USING hash (a) INCLUDE (b)",
      "CREATE INDEX i ON t USING brin (a) INCLUDE (b)",
    ]) {
      await assert.rejects(client.query(sql), /does not support/, sql);
    }
    await assert.rejects(
      client.query("CREATE INDEX i ON t USING gin (a text_pattern_ops)"),
      /operator class "text_pattern_ops" does not exist for access method "gin"/,
    );
  });
});

native("PostgreSQL assigns derived names truncated on a UTF-8 character boundary", async () => {
  const table = `"${"日".repeat(20)}"`;
  const column = `"${"é".repeat(25)}"`;
  const other = `"${"x".repeat(40)}"`;
  await assertDerivedNames(`CREATE TABLE ${table} (
    ${column} integer PRIMARY KEY CHECK (${column} > 0) REFERENCES ${table},
    ${other} bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    "${"ü".repeat(31)}" text NOT NULL,
    UNIQUE (${column}, ${other}), CHECK (${column} < ${other}))`);
});

// ---------------------------------------------------------------------------
// 6. Cast table (ADR 0004 Decision 7, item 4): `casts.ts` equals `pg_cast` (contexts `i` and `a`)
// restricted to the types the model names.

native(
  "casts.ts equals pg_cast's implicit and assignment casts over the model's type names",
  async () => {
    const names = typeNames.filter((name) => name !== "float");
    const rows = await server.withDatabase(
      async (client) =>
        (
          await client.query<{
            context: string;
            source: string;
            target: string;
          }>(
            `SELECT format_type(castsource, NULL) AS source, format_type(casttarget, NULL) AS target,
            castcontext AS context
          FROM pg_cast
          WHERE castcontext IN ('i', 'a')
            AND format_type(castsource, NULL) = ANY($1) AND format_type(casttarget, NULL) = ANY($1)`,
            [names],
          )
        ).rows,
    );
    const key = ([source, target]: readonly [string, string, string]) => `${source}→${target}`;
    const byKey = (
      left: readonly [string, string, string],
      right: readonly [string, string, string],
    ) => (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0);
    assert.deepEqual(
      rows.map((row) => [row.source, row.target, row.context] as const).toSorted(byKey),
      casts()
        .map((item) => [...item] as const)
        .toSorted(byKey),
    );
  },
);

// ADR 0023 Decision 5: `builtin-functions.ts` equals the names in `pg_catalog`.
native("builtin-functions.ts equals the distinct proname of pg_catalog", async () => {
  const rows = await server.withDatabase(
    async (client) =>
      (
        await client.query<{ proname: string }>(
          `SELECT DISTINCT proname FROM pg_proc WHERE pronamespace = 'pg_catalog'::regnamespace`,
        )
      ).rows,
  );
  const native = rows.map((row) => row.proname).toSorted();
  assert.equal(native.length, 2788);
  assert.deepEqual([...builtinFunctionNames()].toSorted(), native);
});

// ADR 0028 Decision 1: `builtin-type-names.ts` equals the types of `pg_catalog`.
native("builtin-type-names.ts equals the type names of pg_catalog", async () => {
  const rows = await server.withDatabase(
    async (client) =>
      (
        await client.query<{ array: boolean; pseudo: boolean; typname: string }>(
          `SELECT t.typname, t.typtype = 'p' AS pseudo,
                  EXISTS (SELECT 1 FROM pg_type e WHERE e.typarray = t.oid) AS "array"
             FROM pg_type t WHERE t.typnamespace = 'pg_catalog'::regnamespace`,
        )
      ).rows,
  );
  const names = rows.filter((row) => !row.array).map((row) => row.typname);
  // ADR 0057 Decision 4.1: every type that is not a pseudo-type is a column type.
  assert.deepEqual([...columnBuiltinTypes, ...pseudoBuiltinTypes].toSorted(), names.toSorted());
  assert.deepEqual(
    [...pseudoBuiltinTypes].toSorted(),
    rows
      .filter((row) => !row.array && row.pseudo)
      .map((row) => row.typname)
      .toSorted(),
  );
  // PostgreSQL has no array type for these, and refuses `pg_node_tree[]` and `void[]`.
  const arrays = new Set(rows.filter((row) => row.array).map((row) => row.typname));
  assert.deepEqual(
    [...columnBuiltinTypes, ...pseudoBuiltinTypes]
      .filter((name) => !arrays.has(`_${name}`))
      .toSorted(),
    [...typesWithoutArray].toSorted(),
  );
  // The codec reads every array type as `_` and a listed name.
  const listed = new Set(names);
  for (const { typname } of rows.filter((row) => row.array)) {
    assert.ok(typname.startsWith("_") && listed.has(typname.slice(1)), typname);
  }
});

// ADR 0027 Decision 3: the built-in trigger functions and aggregates equal those of pg_catalog.
native("the built-in trigger functions and aggregates equal those of pg_proc", async () => {
  await server.withDatabase(async (client) => {
    const names = async (condition: string) =>
      (
        await client.query<{ proname: string }>(
          `SELECT DISTINCT proname FROM pg_proc
            WHERE pronamespace = 'pg_catalog'::regnamespace AND ${condition}`,
        )
      ).rows
        .map((row) => row.proname)
        .toSorted();
    assert.deepEqual(
      await names("prorettype = 'trigger'::regtype AND pronargs = 0"),
      [...builtinTriggerFunctions, ...internalTriggerFunctions].toSorted(),
    );
    assert.deepEqual(await names("prokind = 'a'"), [...builtinAggregateNames()].toSorted());
  });
});

// ADR 0027 Decisions 1 and 2: the canonical statement of a trigger is PostgreSQL's own.
const triggerDefinitions = (text: string) =>
  server.withDatabase(async (client) => {
    await client.query(text);
    await client.query("SET search_path = pg_catalog");
    const { rows } = await client.query<{
      definition: string;
      name: string;
      schema: string;
      table: string;
    }>(
      `SELECT n.nspname AS schema, c.relname AS "table", t.tgname AS name,
          pg_get_triggerdef(t.oid) AS definition
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal`,
    );
    return byTriggerKey(
      rows.map((row) => ({
        definition: row.definition,
        key: JSON.stringify([row.schema, row.table, row.name]),
      })),
    );
  });

const byTriggerKey = <A extends { readonly key: string }>(items: readonly A[]): readonly A[] =>
  items.toSorted((left, right) => (left.key < right.key ? -1 : 1));

/** One trigger statement as the codec writes it, which drops redundant parentheses. */
const formatTrigger = (text: string): string => {
  const rule = document(createTrigger, trivia);
  return Effect.runSync(rule.encode(Effect.runSync(rule.decode(text))));
};

for (const file of filesOf("valid-triggers")) {
  native(`${file}: pg_get_triggerdef equals the canonical trigger statements`, async () => {
    const statements = Effect.runSync(fromDatabaseSchema(convertModel(source(file))));
    const canonical = byTriggerKey(
      statements.flatMap((item) =>
        item._tag === "CreateTrigger"
          ? [
              {
                definition: Effect.runSync(createTrigger.encode(item)),
                key: JSON.stringify([item.schema, item.table, item.name]),
              },
            ]
          : [],
      ),
    );
    const live = await triggerDefinitions(runnable(file));
    assert.deepEqual(
      live.map(({ definition, key }) => ({
        // PostgreSQL parenthesizes every operator of a condition; nothing else differs.
        definition: definition.includes(" WHEN (") ? formatTrigger(definition) : definition,
        key,
      })),
      canonical,
    );
    assert.deepEqual(await triggerDefinitions(runnable(file, fromModel(source(file)))), live);
  });
}

for (const { postgresAccepts, sql } of rejectedTriggers) {
  const verdict = postgresAccepts ? "creates" : "rejects";
  native(`PostgreSQL ${verdict} the trigger case: ${sql}`, async () => {
    await server.withDatabase(async (client) => {
      await client.query(triggerSetup);
      await (postgresAccepts
        ? client.query(sql)
        : assert.rejects(client.query(sql), pg.DatabaseError));
    });
  });
}

// ADR 0026 Decision 3: the extension catalog equals the members of each extension.

/** A catalog object as text, whatever the order of its keys. */
const canonical = (item: unknown): string =>
  JSON.stringify(item, (_, value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).toSorted(([left], [right]) => (left < right ? -1 : 1)),
        )
      : value,
  );

/** An entry with its lists in one order, to compare as values. */
const sortedEntry = (entry: ExtensionEntry): ExtensionEntry => {
  const sorted = <A>(items: readonly A[]): readonly A[] =>
    items.toSorted((left, right) => (canonical(left) < canonical(right) ? -1 : 1));
  return {
    ...entry,
    accessMethods: sorted(entry.accessMethods),
    casts: sorted(entry.casts),
    foreignDataWrappers: sorted(entry.foreignDataWrappers),
    functions: sorted(entry.functions),
    initialAccess: sorted(
      entry.initialAccess.map((found) => ({ ...found, items: sorted(found.items) })),
    ),
    languages: sorted(entry.languages),
    operatorClasses: sorted(entry.operatorClasses),
    operatorFamilies: sorted(entry.operatorFamilies),
    operators: sorted(entry.operators),
    relations: sorted(entry.relations),
    requires: sorted(entry.requires),
    textSearch: sorted(entry.textSearch),
    types: sorted(entry.types),
  };
};

/**
 * The control-file fields of `name`, from the generation query of DEVELOPMENT.md: they need no
 * library, so the server gives them for an extension it cannot load. `schema` is NULL when
 * `CREATE EXTENSION` chooses it.
 */
const controlFields = async (client: pg.Client, name: string) => {
  const [fields] = (
    await client.query<{
      comment: string;
      defaultVersion: string;
      relocatable: boolean;
      requires: string[] | null;
      schema: string | null;
      trusted: boolean;
    }>(
      `SELECT a.comment, a.default_version AS "defaultVersion", v.relocatable,
        v.requires::text[] AS requires, v.schema, v.trusted
      FROM pg_available_extensions a
      JOIN pg_available_extension_versions v ON v.name = a.name AND v.version = a.default_version
      WHERE a.name = $1`,
      [name],
    )
  ).rows;
  assert.ok(fields !== undefined, `${name} is not in pg_available_extensions`);
  return { ...fields, requires: fields.requires ?? [] };
};

/**
 * Creates `name` in the database of `client` and reads its catalog entry from the server, with the
 * generation query of DEVELOPMENT.md. A type with `typmodin` gets the modifier rule of `known`.
 */
const liveExtension = async (
  client: pg.Client,
  name: string,
  known: ExtensionEntry,
): Promise<ExtensionEntry> => {
  await client.query(`CREATE EXTENSION ${client.escapeIdentifier(name)}`);
  const rows = async <R extends pg.QueryResultRow>(sql: string): Promise<R[]> =>
    (await client.query<R>(sql, [name])).rows;
  const member = (catalog: string) => `EXISTS (SELECT FROM pg_depend d
    JOIN pg_extension e ON e.oid = d.refobjid
    WHERE d.refclassid = 'pg_extension'::regclass AND d.classid = '${catalog}'::regclass
      AND d.objid = x.oid AND d.deptype = 'e' AND e.extname = $1)`;
  const extension = await controlFields(client, name);
  const configurations = await rows<{ config: unknown }>(
    "SELECT extconfig AS config FROM pg_extension WHERE extname = $1",
  );
  // ADR 0026 Decision 5 relies on this: no catalog extension has configuration tables.
  assert.deepEqual(configurations, [{ config: null }], `${name}: extconfig`);
  const types = await rows<{
    arrays: boolean;
    modified: boolean;
    name: string;
    storage: string;
  }>(
    `SELECT typname AS name, typarray <> 0 AS arrays, typmodin::oid <> 0 AS modified,
      CASE typstorage WHEN 'p' THEN 'PLAIN' WHEN 'e' THEN 'EXTERNAL' WHEN 'm' THEN 'MAIN'
        ELSE 'EXTENDED' END AS storage
    FROM pg_type x WHERE ${member("pg_type")}
      AND NOT EXISTS (SELECT FROM pg_type b WHERE b.typarray = x.oid)`,
  );
  const functions = await rows<{
    arguments: string[];
    defaults: number;
    kind: string;
    name: string;
    result: string;
    variadic: boolean;
    volatility: ExtensionVolatility;
  }>(
    `SELECT proname AS name,
      ARRAY(SELECT format_type(t, NULL) FROM unnest(proargtypes) WITH ORDINALITY AS u(t, i)
        ORDER BY i) AS arguments,
      pg_get_function_result(oid) AS result,
      CASE provolatile WHEN 'i' THEN 'immutable' WHEN 's' THEN 'stable' ELSE 'volatile' END
        AS volatility,
      pronargdefaults AS defaults, provariadic <> 0 AS variadic, prokind AS kind
    FROM pg_proc x WHERE ${member("pg_proc")}
      AND NOT EXISTS (SELECT FROM pg_type t WHERE x.oid IN
        (t.typinput, t.typoutput, t.typreceive, t.typsend, t.typmodin, t.typmodout))`,
  );
  const operatorClasses = await rows<{
    default: boolean;
    input: string;
    method: string;
    name: string;
  }>(
    `SELECT am.amname AS method, x.opcname AS name, format_type(x.opcintype, NULL) AS input,
      x.opcdefault AS "default"
    FROM pg_opclass x JOIN pg_am am ON am.oid = x.opcmethod WHERE ${member("pg_opclass")}`,
  );
  const methods = await rows<{ amname: string; amtype: string }>(
    `SELECT amname, amtype FROM pg_am x WHERE ${member("pg_am")}`,
  );
  // The catalog lists index methods only: no extension provides a table access method.
  assert.deepEqual(
    methods.filter((row) => row.amtype !== "i"),
    [],
    `${name}: table access methods`,
  );
  const operators = await rows<ExtensionEntry["operators"][number]>(
    `SELECT oprname AS name, CASE WHEN oprleft = 0 THEN NULL ELSE format_type(oprleft, NULL) END AS "left",
      format_type(oprright, NULL) AS "right", format_type(oprresult, NULL) AS result
    FROM pg_operator x WHERE ${member("pg_operator")}`,
  );
  const operatorFamilies = await rows<ExtensionEntry["operatorFamilies"][number]>(
    `SELECT am.amname AS method, x.opfname AS name FROM pg_opfamily x
    JOIN pg_am am ON am.oid = x.opfmethod WHERE ${member("pg_opfamily")}`,
  );
  const casts = await rows<ExtensionEntry["casts"][number]>(
    `SELECT format_type(castsource, NULL) AS source, format_type(casttarget, NULL) AS target,
      CASE castcontext WHEN 'i' THEN 'implicit' WHEN 'a' THEN 'assignment' ELSE 'explicit' END AS context,
      CASE castmethod WHEN 'b' THEN 'binary' WHEN 'f' THEN 'function' ELSE 'inout' END AS method
    FROM pg_cast x WHERE ${member("pg_cast")}`,
  );
  const languages = await rows<ExtensionEntry["languages"][number]>(
    `SELECT lanname AS name, lanpltrusted AS trusted FROM pg_language x WHERE ${member("pg_language")}`,
  );
  const wrappers = await rows<{ handler: string | null; name: string; validator: string | null }>(
    `SELECT fdwname AS name, NULLIF(fdwhandler::regproc::text, '-') AS handler,
      NULLIF(fdwvalidator::regproc::text, '-') AS validator
    FROM pg_foreign_data_wrapper x WHERE ${member("pg_foreign_data_wrapper")}`,
  );
  const textSearch = await rows<ExtensionEntry["textSearch"][number]>(
    `SELECT 'configuration' AS kind, cfgname AS name FROM pg_ts_config x WHERE ${member("pg_ts_config")}
    UNION ALL SELECT 'dictionary', dictname FROM pg_ts_dict x WHERE ${member("pg_ts_dict")}
    UNION ALL SELECT 'parser', prsname FROM pg_ts_parser x WHERE ${member("pg_ts_parser")}
    UNION ALL SELECT 'template', tmplname FROM pg_ts_template x WHERE ${member("pg_ts_template")}`,
  );
  // The members whose initial list is not their kind's default; the owner is written empty.
  const initials = await rows<{
    acl: string;
    arguments: string[] | null;
    kind: AccessKind;
    name: string;
    owner: string;
  }>(
    `SELECT x.kind, x.name, x.arguments, pg_get_userbyid(x.owner)::text AS owner,
      p.initprivs::text AS acl
    FROM (
      SELECT 'pg_proc'::regclass AS class, oid, 'FUNCTION' AS kind, proname::text AS name,
        ARRAY(SELECT format_type(t, NULL) FROM unnest(proargtypes) WITH ORDINALITY AS u(t, i)
          ORDER BY i) AS arguments, proowner AS owner, 'f'::"char" AS code FROM pg_proc
      UNION ALL SELECT 'pg_class'::regclass, oid,
        CASE relkind WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, relname::text, NULL, relowner,
        CASE relkind WHEN 'S' THEN 's'::"char" ELSE 'r'::"char" END FROM pg_class
      UNION ALL SELECT 'pg_type'::regclass, oid, 'TYPE', typname::text, NULL, typowner, 'T'
        FROM pg_type
      UNION ALL SELECT 'pg_language'::regclass, oid, 'LANGUAGE', lanname::text, NULL, lanowner, 'l'
        FROM pg_language
      UNION ALL SELECT 'pg_foreign_data_wrapper'::regclass, oid, 'FOREIGN DATA WRAPPER',
        fdwname::text, NULL, fdwowner, 'F' FROM pg_foreign_data_wrapper
    ) x
    JOIN pg_init_privs p ON p.classoid = x.class AND p.objoid = x.oid AND p.objsubid = 0
    JOIN pg_depend d ON d.classid = x.class AND d.objid = x.oid AND d.deptype = 'e'
      AND d.refclassid = 'pg_extension'::regclass
    JOIN pg_extension e ON e.oid = d.refobjid AND e.extname = $1
    WHERE NOT (p.initprivs @> acldefault(x.code, x.owner)
      AND acldefault(x.code, x.owner) @> p.initprivs)`,
  );
  const initialAccess: ExtensionInitialAccess[] = [];
  for (const { acl, arguments: args, kind, name: member, owner } of initials) {
    const items = await aclItems(client, "$1::aclitem[]", [acl]);
    initialAccess.push({
      ...(args === null ? {} : { arguments: args }),
      items: replaceAccessRole(items, owner, ownerPlaceholder),
      kind,
      name: member,
    });
  }
  const relations = await rows<{
    columns: string[] | null;
    kind: ExtensionRelation["kind"];
    name: string;
  }>(
    `SELECT relname::text AS name,
      CASE relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence'
        ELSE 'table' END AS kind,
      CASE WHEN relkind <> 'S' THEN ARRAY(SELECT attname::text FROM pg_attribute
        WHERE attrelid = x.oid AND attnum > 0 AND NOT attisdropped ORDER BY attnum) END AS columns
    FROM pg_class x WHERE relkind IN ('r', 'p', 'f', 'v', 'm', 'S') AND ${member("pg_class")}`,
  );
  // The catalog holds no initial list of a column.
  assert.deepEqual(
    await rows(
      `SELECT p.objoid, p.objsubid FROM pg_init_privs p WHERE p.objsubid > 0
        AND p.classoid = 'pg_class'::regclass AND EXISTS (SELECT FROM pg_depend d
          JOIN pg_extension e ON e.oid = d.refobjid
          WHERE d.refclassid = 'pg_extension'::regclass AND d.classid = 'pg_class'::regclass
            AND d.objid = p.objoid AND d.deptype = 'e' AND e.extname = $1)`,
    ),
    [],
    `${name}: column initial privileges`,
  );
  return {
    accessMethods: methods.map((row) => row.amname),
    casts,
    comment: extension.comment,
    defaultVersion: extension.defaultVersion,
    foreignDataWrappers: wrappers.map((wrapper) => ({
      name: wrapper.name,
      ...(wrapper.handler === null ? {} : { handler: wrapper.handler }),
      ...(wrapper.validator === null ? {} : { validator: wrapper.validator }),
    })),
    functions: functions.map((fn) => {
      assert.ok(fn.kind === "f" || fn.kind === "a", `${name}.${fn.name}: prokind ${fn.kind}`);
      return {
        arguments: fn.arguments,
        name: fn.name,
        result: fn.result,
        volatility: fn.volatility,
        ...(fn.defaults > 0 ? { defaults: fn.defaults } : {}),
        ...(fn.variadic ? { variadic: true as const } : {}),
        ...(fn.kind === "a" ? { aggregate: true as const } : {}),
      };
    }),
    initialAccess,
    languages,
    name,
    operatorClasses,
    operatorFamilies,
    operators,
    relations: relations.map(({ columns, kind, name: relation }) => ({
      ...(columns === null ? {} : { columns }),
      kind,
      name: relation,
    })),
    relocatable: extension.relocatable,
    requires: extension.requires,
    ...(extension.schema === null ? {} : { schema: extension.schema }),
    textSearch,
    trusted: extension.trusted,
    types: types.map((type) => ({
      arrays: type.arrays,
      modifier: type.modified
        ? (known.types.find((found) => found.name === type.name)?.modifier ?? "none")
        : "none",
      name: type.name,
      storage: type.storage as ExtensionType["storage"],
    })),
  };
};

const availableExtension = async (client: pg.Client, name: string): Promise<boolean> =>
  (await client.query("SELECT FROM pg_available_extensions WHERE name = $1", [name])).rowCount ===
  1;

const languageNames = new Set(languageExtensions.map(({ name }) => name));

for (const entry of extensionCatalog.filter(
  ({ name }) => name !== "vector" && !languageNames.has(name),
)) {
  native(`the extension catalog entry of ${entry.name} matches the server`, async () => {
    await server.withDatabase(async (client) => {
      // A missing contrib extension is a packaging regression, never a skip.
      assert.ok(
        await availableExtension(client, entry.name),
        `contrib extension ${entry.name} is not in pg_available_extensions`,
      );
      assert.deepEqual(
        sortedEntry(await liveExtension(client, entry.name, entry)),
        sortedEntry(entry),
      );
    });
  });
}

// ADR 0073 Decision 15.4: the procedural languages are checked on a server that has them, and the
// members only where the library loads.
for (const entry of languageExtensions) {
  native(`the extension catalog entry of ${entry.name} matches the server`, async (t) => {
    await server.withDatabase(async (client) => {
      if (!(await availableExtension(client, entry.name))) {
        t.skip(`extension ${entry.name} is not available on this server`);
        return;
      }
      assert.deepEqual(await controlFields(client, entry.name), {
        comment: entry.comment,
        defaultVersion: entry.defaultVersion,
        relocatable: entry.relocatable,
        requires: entry.requires,
        schema: entry.schema ?? null,
        trusted: entry.trusted,
      });
      await assert.rejects(
        client.query(`CREATE EXTENSION ${entry.name} SCHEMA public`),
        (error: pg.DatabaseError) =>
          error.code === "0A000" &&
          error.message === `extension "${entry.name}" must be installed in schema "pg_catalog"`,
      );
      let live: ExtensionEntry;
      try {
        live = await liveExtension(client, entry.name, entry);
      } catch (error) {
        if (error instanceof pg.DatabaseError && error.code === "58P01") {
          t.skip(`the library of extension ${entry.name} cannot be loaded on this server`);
          return;
        }
        throw error;
      }
      assert.deepEqual(sortedEntry(live), sortedEntry(entry));
    });
  });
}

native("the extension catalog entry of vector matches the server", async (t) => {
  await server.withDatabase(async (client) => {
    if (!(await availableExtension(client, "vector"))) {
      t.skip("extension vector is not available on this server");
      return;
    }
    const entry = extensionByName("vector")!;
    const live = await liveExtension(client, "vector", entry);
    // The hand-written entry lists the documented functions: each one must exist as written. The
    // others are reported, to complete the entry.
    const signatures = (found: ExtensionEntry) =>
      new Set(sortedEntry(found).functions.map(canonical));
    const written = signatures(entry);
    const served = signatures(live);
    assert.deepEqual(
      [...written].filter((fn) => !served.has(fn)),
      [],
    );
    for (const fn of [...served].filter((fn) => !written.has(fn))) {
      t.diagnostic(`vector function not in the catalog: ${fn}`);
    }
    // Operators, casts and families are hypotheses as well: each one written must exist.
    for (const field of ["casts", "operatorFamilies", "operators"] as const) {
      const served = new Set(sortedEntry(live)[field].map(canonical));
      assert.deepEqual(
        sortedEntry(entry)
          [field].map(canonical)
          .filter((item) => !served.has(item)),
        [],
        field,
      );
    }
    const hypothesis = { casts: [], functions: [], operatorFamilies: [], operators: [] };
    assert.deepEqual(
      sortedEntry({ ...live, ...hypothesis }),
      sortedEntry({ ...entry, ...hypothesis }),
    );
    for (const type of entry.types) {
      assert.ok(type.modifier !== "none", type.name);
      const { max, min } = type.modifier;
      await client.query(`SELECT NULL::${type.name}(${min}), NULL::${type.name}(${max})`);
      for (const outside of [min - 1, max + 1]) {
        await assert.rejects(client.query(`SELECT NULL::${type.name}(${outside})`));
      }
    }
  });
});

// ADR 0029 Decision 1: canonical output gives PostgreSQL the comments of the model.

/**
 * Compares `pg_description` with the model, object by object: each has the comment of the model,
 * or none, except the default comments of `public` and of extensions.
 */
const assertDescriptions = async (client: pg.Client, model: DatabaseSchema): Promise<void> => {
  const describes = async (
    comment: string | undefined,
    sql: string,
    ...values: readonly unknown[]
  ) => {
    const { rows } = await client.query<{ comment: string | null }>(sql, [...values]);
    assert.deepEqual(
      rows.map((row) => row.comment),
      [comment ?? null],
      values.join(" "),
    );
  };
  const quote = (name: string) => client.escapeIdentifier(name);
  const relation = ({ identity, name }: { identity: TableIdentity; name: string }) =>
    `${quote(identity.schema!)}.${quote(name)}`;
  const describesRelation = (comment: string | undefined, name: string) =>
    describes(comment, "SELECT obj_description($1::regclass, 'pg_class') AS comment", name);
  const describesColumn = (comment: string | undefined, name: string, column: string) =>
    describes(
      comment,
      `SELECT col_description(attrelid, attnum) AS comment FROM pg_attribute
      WHERE attrelid = $1::regclass AND attname = $2`,
      name,
      column,
    );
  for (const { comment, name } of model.namespaces!) {
    await describes(
      comment ?? (name === "public" ? "standard public schema" : undefined),
      "SELECT obj_description($1::regnamespace, 'pg_namespace') AS comment",
      quote(name),
    );
  }
  for (const { comment, name } of model.extensions ?? []) {
    await describes(
      comment ??
        (name === "plpgsql" ? "PL/pgSQL procedural language" : extensionByName(name)!.comment),
      "SELECT obj_description(oid, 'pg_extension') AS comment FROM pg_extension WHERE extname = $1",
      name,
    );
  }
  for (const item of model.enums ?? []) {
    await describes(
      item.comment,
      "SELECT obj_description($1::regtype, 'pg_type') AS comment",
      relation(item),
    );
  }
  for (const item of model.sequences ?? []) {
    await describesRelation(item.comment, relation(item));
  }
  for (const item of model.functions ?? []) {
    await describes(
      item.comment,
      `SELECT obj_description(oid, 'pg_proc') AS comment FROM pg_proc
      WHERE pronamespace = $1::regnamespace AND proname = $2 AND pronargs = $3`,
      quote(item.identity.schema!),
      item.name,
      item.signature.length,
    );
  }
  for (const table of model.tables) {
    const name = relation(table);
    await describesRelation(table.comment, name);
    for (const column of table.columns) {
      await describesColumn(column.comment, name, column.name);
    }
    for (const constraint of namedConstraints(table)) {
      if (constraint.kind !== "NotNull") {
        await describes(
          constraint.constraint?.comment,
          `SELECT obj_description(oid, 'pg_constraint') AS comment FROM pg_constraint
          WHERE conrelid = $1::regclass AND conname = $2`,
          name,
          constraint.name,
        );
      }
    }
    for (const index of table.indexes ?? []) {
      await describesRelation(
        index.comment,
        relation({ identity: table.identity, name: index.name }),
      );
    }
  }
  for (const view of model.views ?? []) {
    const name = relation(view);
    await describesRelation(view.comment, name);
    const columns = await client.query<{ name: string }>(
      "SELECT attname AS name FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0",
      [name],
    );
    const names = columns.rows.map((row) => row.name);
    for (const column of Object.keys(view.columnComments ?? {})) {
      assert.ok(names.includes(column), `${name}.${column}`);
    }
    for (const column of names) {
      await describesColumn(view.columnComments?.[column], name, column);
    }
  }
  for (const trigger of model.triggers ?? []) {
    await describes(
      trigger.comment,
      `SELECT obj_description(oid, 'pg_trigger') AS comment FROM pg_trigger
      WHERE tgrelid = $1::regclass AND tgname = $2`,
      relation({ identity: trigger.target, name: trigger.target.name }),
      trigger.name,
    );
  }
};

for (const [name, text] of Object.entries({ commented, defaultComments, quotedComments })) {
  native(`comments: the canonical output of ${name} gives the model's pg_description`, async () => {
    await server.withDatabase(async (client) => {
      await client.query(fromModel(text));
      await assertDescriptions(client, convertModel(text));
    });
  });
}

// ADR 0029 Decision 3: migrations give PostgreSQL the comments of the after model.

const commentMigration = (beforeSql: string, afterSql: string): string => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  return Effect.runSync(script(upMigration(before, after), before, after));
};

/** The statements of a script without its envelope. */
const body = (sql: string) => sql.split("\n").filter((line) => !/^(BEGIN|COMMIT|--)/.test(line));

for (const [name, text] of Object.entries({ commented, defaultComments, quotedComments })) {
  native(`comments: migrating from an empty database to ${name} gives its comments`, async () => {
    await server.withDatabase(async (client) => {
      await client.query(
        commentMigration("", text).replace(
          /^BEGIN;$/m,
          "BEGIN;\nSET LOCAL check_function_bodies = off;",
        ),
      );
      await assertDescriptions(client, convertModel(text));
    });
  });
}

const commentedTable = (comments: string) =>
  `CREATE EXTENSION citext; CREATE TABLE t (a integer); ${comments}`;

for (const [title, beforeComments, afterComments, statement] of [
  [
    "a changed comment is one statement",
    "COMMENT ON COLUMN t.a IS 'old';",
    "COMMENT ON COLUMN t.a IS 'new';",
    "COMMENT ON COLUMN public.t.a IS 'new';",
  ],
  [
    "a removed comment is IS NULL",
    "COMMENT ON TABLE t IS 'old';",
    "",
    "COMMENT ON TABLE public.t IS NULL;",
  ],
  [
    "removing an extension's comment restores its default",
    "COMMENT ON EXTENSION citext IS 'mine';",
    "",
    "COMMENT ON EXTENSION citext IS 'data type for case-insensitive character strings';",
  ],
  [
    "removing the comment of public restores its default",
    "COMMENT ON SCHEMA public IS 'mine';",
    "",
    "COMMENT ON SCHEMA public IS 'standard public schema';",
  ],
] as const) {
  native(`comments: ${title}`, async () => {
    const beforeSql = commentedTable(beforeComments);
    const afterSql = commentedTable(afterComments);
    const sql = commentMigration(beforeSql, afterSql);
    assert.deepEqual(body(sql), [statement]);
    await server.withDatabase(async (client) => {
      await client.query(fromModel(beforeSql));
      await client.query(sql);
      await assertDescriptions(client, convertModel(afterSql));
    });
  });
}

// ADR 0029 Decision 3, item 2: recreated objects get their comments back, kept ones keep them.
const rebuilt = (type: string, value: number, timing: string) => `
CREATE TABLE t (a ${type}, b integer, CONSTRAINT k CHECK (b > ${value}));
CREATE INDEX i ON t (b) WHERE b > ${value};
CREATE VIEW v AS SELECT t.a FROM t;
CREATE FUNCTION f(x integer) RETURNS ${type} LANGUAGE sql AS 'select 1';
CREATE FUNCTION g() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end';
CREATE TRIGGER r ${timing} UPDATE ON t FOR EACH ROW EXECUTE FUNCTION g();
COMMENT ON COLUMN t.a IS 'a';
COMMENT ON CONSTRAINT k ON t IS 'k';
COMMENT ON INDEX i IS 'i';
COMMENT ON VIEW v IS 'v';
COMMENT ON COLUMN v.a IS 'v a';
COMMENT ON FUNCTION f(integer) IS 'f';
COMMENT ON TRIGGER r ON t IS 'r';`;

for (const [title, beforeSql, afterSql, statements] of [
  [
    "a retyped column keeps its comment without a statement",
    "CREATE TABLE t (a integer UNIQUE); COMMENT ON COLUMN t.a IS 'a'; COMMENT ON CONSTRAINT t_a_key ON t IS 'key';",
    "CREATE TABLE t (a bigint UNIQUE); COMMENT ON COLUMN t.a IS 'a'; COMMENT ON CONSTRAINT t_a_key ON t IS 'key';",
    [],
  ],
  [
    "a rebuilt view, function, trigger, constraint and index get their comments back",
    rebuilt("integer", 0, "BEFORE"),
    rebuilt("bigint", 1, "AFTER"),
    [
      "COMMENT ON FUNCTION public.f(INTEGER) IS 'f';",
      "COMMENT ON CONSTRAINT k ON public.t IS 'k';",
      "COMMENT ON INDEX public.i IS 'i';",
      "COMMENT ON VIEW public.v IS 'v';",
      "COMMENT ON COLUMN public.v.a IS 'v a';",
      "COMMENT ON TRIGGER r ON public.t IS 'r';",
    ],
  ],
] as const) {
  native(`comments: ${title}`, async () => {
    const sql = commentMigration(beforeSql, afterSql);
    assert.deepEqual(
      body(sql).filter((line) => line.startsWith("COMMENT ON")),
      statements,
    );
    await server.withDatabase(async (client) => {
      await client.query(fromModel(beforeSql));
      await client.query(sql);
      await assertDescriptions(client, convertModel(afterSql));
    });
  });
}

native("comments: a failing migration rolls the comment back (P6)", async () => {
  const beforeSql = "CREATE TABLE t (a integer); COMMENT ON TABLE t IS 'old';";
  const afterSql = "CREATE TABLE t (a integer); COMMENT ON TABLE t IS 'new';";
  const sql = commentMigration(beforeSql, afterSql);
  await server.withDatabase(async (client) => {
    await client.query(fromModel(beforeSql));
    await assert.rejects(
      client.query(sql.replace(/^COMMIT;$/m, "SELECT 1 / 0;\nCOMMIT;")),
      /division by zero/,
    );
    await client.query("ROLLBACK");
    await assertDescriptions(client, convertModel(beforeSql));
  });
});

// ---------------------------------------------------------------------------
// 7. Column facts (ADR 0005, Decision 2): write policies of identity and generated columns,
// usable defaults, insert-time narrowing and CREATE TABLE-time literal coercion.

/** The facts of the columns of a one-table document, as the resolver derives them. */
const columnFacts = (text: string) =>
  resolveTableColumns(
    Effect.runSync(toDatabaseSchema(Effect.runSync(schemaDocument.decode(text)))).tables[0]!,
    [],
  ).columns;

native("an ALWAYS identity rejects an explicit insert and an update", async () => {
  const text = "CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY, v text)";
  assert.deepEqual(columnFacts(text)[0]?.insert.allowed, {
    status: "known",
    value: false,
  });
  assert.deepEqual(columnFacts(text)[0]?.update.allowed, {
    status: "known",
    value: false,
  });
  await server.withDatabase(async (client) => {
    await client.query(text);
    await client.query("INSERT INTO t (v) VALUES ('a')");
    await assert.rejects(client.query("INSERT INTO t (id, v) VALUES (5, 'b')"), pg.DatabaseError);
    await assert.rejects(client.query("UPDATE t SET id = 5"), pg.DatabaseError);
  });
});

native("a BY DEFAULT identity rejects an explicit NULL and accepts an explicit value", async () => {
  const text = "CREATE TABLE t (id integer GENERATED BY DEFAULT AS IDENTITY, v text)";
  assert.deepEqual(columnFacts(text)[0]?.insert.explicitNull, {
    status: "known",
    value: "rejected",
  });
  await server.withDatabase(async (client) => {
    await client.query(text);
    await client.query("INSERT INTO t (v) VALUES ('a')");
    await client.query("INSERT INTO t (id, v) VALUES (5, 'b')");
    await client.query("UPDATE t SET id = 6 WHERE id = 5");
    await assert.rejects(
      client.query("INSERT INTO t (id, v) VALUES (NULL, 'c')"),
      pg.DatabaseError,
    );
    await assert.rejects(client.query("UPDATE t SET id = NULL"), pg.DatabaseError);
  });
});

native("STORED and VIRTUAL generated columns reject inserts and updates", async () => {
  await server.withDatabase(async (client) => {
    await client.query(`CREATE TABLE t (v integer,
      s integer GENERATED ALWAYS AS (v + 1) STORED,
      g integer GENERATED ALWAYS AS (v + 2) VIRTUAL)`);
    await client.query("INSERT INTO t (v) VALUES (1)");
    for (const column of ["s", "g"]) {
      await assert.rejects(
        client.query(`INSERT INTO t (v, ${column}) VALUES (1, 5)`),
        pg.DatabaseError,
        column,
      );
      await assert.rejects(client.query(`UPDATE t SET ${column} = 5`), pg.DatabaseError, column);
    }
  });
});

native("integer cast probes distinguish boundary values from overflow", async () => {
  await server.withDatabase(async (client) => {
    const result = await client.query(`
      SELECT v::bigint::text AS i8, v::integer::text AS i4, v::real::text AS f4,
             v::double precision::text AS f8, v::numeric::text AS n
      FROM (VALUES ('-32768'::smallint), ('32767'::smallint)) t(v)
    `);
    assert.deepEqual(result.rows, [
      { f4: "-32768", f8: "-32768", i4: "-32768", i8: "-32768", n: "-32768" },
      { f4: "32767", f8: "32767", i4: "32767", i8: "32767", n: "32767" },
    ]);

    for (const source of ["numeric", "double precision"]) {
      const rounded = await client.query(`
        SELECT v::bigint::text AS i8, v::integer::text AS i4
        FROM (VALUES (32767.5::${source})) t(v)
      `);
      assert.deepEqual(rounded.rows, [{ i4: "32768", i8: "32768" }]);
    }
    await assert.rejects(client.query("SELECT 32767.5::numeric::smallint::text"), {
      code: "22003",
    });
    await assert.rejects(client.query("SELECT 32767.5::double precision::smallint::text"), {
      code: "22003",
    });
  });
});

native("a retype converts STORED generated values and recomputes VIRTUAL values", async () => {
  await server.withDatabase(async (client) => {
    const version = await client.query("SHOW server_version_num");
    assert.deepEqual(version.rows, [{ server_version_num: pinnedVersionNum }]);
    await client.query(`
      CREATE TABLE generated_probe (
        raw numeric,
        s numeric(16,0) GENERATED ALWAYS AS (raw) STORED,
        v numeric(16,0) GENERATED ALWAYS AS (raw) VIRTUAL
      );
      INSERT INTO generated_probe (raw) VALUES (9007199254740992.1), (9007199254740992.2);
    `);
    const before = await client.query(`
      SELECT raw::text, s::text, v::text, s::numeric(17,1)::text AS converted
      FROM generated_probe ORDER BY raw
    `);
    assert.deepEqual(before.rows, [
      {
        converted: "9007199254740992.0",
        raw: "9007199254740992.1",
        s: "9007199254740992",
        v: "9007199254740992",
      },
      {
        converted: "9007199254740992.0",
        raw: "9007199254740992.2",
        s: "9007199254740992",
        v: "9007199254740992",
      },
    ]);

    await client.query("ALTER TABLE generated_probe ALTER COLUMN s TYPE numeric(17,1)");
    await client.query("ALTER TABLE generated_probe ALTER COLUMN v TYPE numeric(17,1)");
    const after = await client.query(`
      SELECT raw::text, s::text, v::text FROM generated_probe ORDER BY raw
    `);
    assert.deepEqual(after.rows, [
      { raw: "9007199254740992.1", s: "9007199254740992.0", v: "9007199254740992.1" },
      { raw: "9007199254740992.2", s: "9007199254740992.0", v: "9007199254740992.2" },
    ]);
    await assert.rejects(
      client.query("ALTER TABLE generated_probe ALTER COLUMN s TYPE numeric(3,2)"),
      { code: "22003" },
    );
    await assert.rejects(
      client.query(
        "ALTER TABLE generated_probe ALTER COLUMN s TYPE numeric(3,2) USING s::numeric(3,2)",
      ),
      { code: "42611" },
    );
  });
});

native("a STORED generated varchar retype applies assignment length rules", async () => {
  await server.withDatabase(async (client) => {
    await client.query(`
      CREATE TABLE generated_varchar_probe (
        raw text,
        s varchar(5) GENERATED ALWAYS AS (raw) STORED
      );
      INSERT INTO generated_varchar_probe (raw) VALUES ('abc');
    `);
    const result = await client.query(`
      SELECT s::text AS source, s::varchar(2)::text AS explicit_cast
      FROM generated_varchar_probe
    `);
    assert.deepEqual(result.rows, [{ explicit_cast: "ab", source: "abc" }]);
    await assert.rejects(
      client.query("ALTER TABLE generated_varchar_probe ALTER COLUMN s TYPE varchar(2)"),
      { code: "22001" },
    );
    await assert.rejects(
      client.query(
        "ALTER TABLE generated_varchar_probe ALTER COLUMN s TYPE varchar(2) USING s::varchar(2)",
      ),
      { code: "42611" },
    );
    await client.query("UPDATE generated_varchar_probe SET raw = 'ab '");
    await client.query("ALTER TABLE generated_varchar_probe ALTER COLUMN s TYPE varchar(2)");
    const narrowed = await client.query("SELECT raw::text, s::text FROM generated_varchar_probe");
    assert.deepEqual(narrowed.rows, [{ raw: "ab ", s: "ab" }]);
  });
});

/** NOT NULL columns whose default the resolver deems usable, one per usable form. */
const usableDefaults = [
  "boolean DEFAULT true",
  "boolean DEFAULT false::boolean",
  "text DEFAULT true::text",
  "text DEFAULT 'x'",
  "varchar(3) DEFAULT 'abc'",
  "varchar(3) DEFAULT 'abcd'::varchar(3)",
  "varchar(3) DEFAULT true::varchar(3)",
  "character(2) DEFAULT 'ab'",
  "integer DEFAULT '12'",
  "date DEFAULT DATE '2026-01-01'",
  "timestamptz DEFAULT TIMESTAMP WITH TIME ZONE '2026-01-01'",
  "smallint DEFAULT 32767",
  "smallint DEFAULT -32768",
  "smallint DEFAULT +5",
  "bigint DEFAULT -9223372036854775808",
  "numeric DEFAULT 1e100",
  "numeric(3,1) DEFAULT 99.94",
  "real DEFAULT 3.4e38",
  "double precision DEFAULT 1e308",
  "date DEFAULT CURRENT_DATE",
  "time DEFAULT CURRENT_TIME",
  "timestamptz DEFAULT CURRENT_TIMESTAMP",
  "time DEFAULT LOCALTIME",
  "timestamp DEFAULT LOCALTIMESTAMP",
  "timestamptz DEFAULT now()",
  "timestamptz DEFAULT clock_timestamp()",
  "timestamptz DEFAULT statement_timestamp()",
  "timestamptz DEFAULT transaction_timestamp()",
  "uuid DEFAULT gen_random_uuid()",
];

native("omitting NOT NULL columns with each usable default stores a value", async () => {
  const text = `CREATE TABLE t (${usableDefaults
    .map(
      (declaration, index) => `c${index} ${declaration.replace(" DEFAULT", " NOT NULL DEFAULT")}`,
    )
    .join(", ")})`;
  for (const item of columnFacts(text)) {
    assert.deepEqual(item.insert.omission, { status: "known", value: "allowed" }, item.name);
  }
  await server.withDatabase(async (client) => {
    await client.query(text);
    await client.query("INSERT INTO t DEFAULT VALUES");
    const row = (await client.query("SELECT * FROM t")).rows[0] as Record<string, unknown>;
    assert.equal(Object.keys(row).length, usableDefaults.length);
    assert.ok(Object.values(row).every((value) => value !== null));
  });
});

/** Defaults that PostgreSQL accepts at CREATE TABLE but that fail at insert: not usable. */
const narrowedDefaults = [
  "smallint DEFAULT 32768",
  "smallint DEFAULT -32769",
  "integer DEFAULT 2147483648",
  "numeric(3,1) DEFAULT 99.95",
  "real DEFAULT 3.5e38",
  "varchar(2) DEFAULT 'abc'::text",
  "varchar(3) DEFAULT true",
  "integer DEFAULT TEXT 'x'::integer",
  // Type modifiers are applied at insert, not when CREATE TABLE converts the literal.
  "varchar(2) DEFAULT 'abc'",
  "character(1) DEFAULT 'ab'",
  "numeric(3,1) DEFAULT '999'",
  "numeric(3,1) DEFAULT '999'::numeric(3,1)",
];

for (const declaration of narrowedDefaults) {
  native(`${declaration} is accepted by CREATE TABLE and fails at insert`, async () => {
    const text = `CREATE TABLE t (c ${declaration.replace(" DEFAULT", " NOT NULL DEFAULT")})`;
    assert.equal(columnFacts(text)[0]?.insert.omission.status, "conditional");
    await server.withDatabase(async (client) => {
      await client.query(text);
      await assert.rejects(client.query("INSERT INTO t DEFAULT VALUES"), pg.DatabaseError);
    });
  });
}

for (const declaration of [
  "integer DEFAULT 'x'",
  "boolean DEFAULT 'maybe'",
  "date DEFAULT 'not a date'",
]) {
  native(`an invalid string-literal default fails at CREATE TABLE: ${declaration}`, async () => {
    await server.withDatabase(async (client) => {
      await assert.rejects(client.query(`CREATE TABLE t (c ${declaration})`), pg.DatabaseError);
    });
  });
}

// ---------------------------------------------------------------------------
// 8. Lowering oracle (ADR 0004 Decision 7, items 1 and 2): corpus and pair-case migrations.

// Migrations of schemas with extensions run natively from PGA-05-10.
migrationTests(
  native,
  server,
  [...valid, ...filesOf("valid-triggers"), ...filesOf("valid-enums")]
    // Migrations refuse the CONCURRENTLY opt-in (ADR 0030).
    .filter((file) => !file.startsWith("valid-concurrent/"))
    .filter((file) => !/\bEXTENSION\b/.test(source(file)))
    .map((file) => ({
      file,
      runnable: runnable(file),
      setup: setupOf(file),
      text: source(file),
    })),
  (client) => availableExtension(client, "vector"),
);

// Expand and contract classification probes (ADR 0047 Decision 2).
expandContractTests(native, server);
expandFillContractTests(native, server);
tailRecreationTests(native, server);
foldedGuardTests(native, server);
collationTests(native, server);
domainTests(native, server);
fitDifferentialTests(native, server);
valueFailureTests(native, server);
truncateTests(native, server);
dropsTests(native, server);
createSchemaTests(native, server);
viewFormTests(native, server);
viewAlterFormTests(native, server);
dropCascadeTests(native, server);
alterSchemaTests(native, server);
extensionTests(native, server);
extensionMemberTests(native, server);
sequenceTests(native, server);
typesTests(native, server);
baseTypesTests(native, server);
baseTypeAlterationsTests(native, server);
rangeTypesTests(native, server);
typedTablesTests(native, server);
alterTypesTests(native, server);
functionBodiesTests(native, server);
tablePropertiesTests(native, server);
inheritanceTests(native, server);
createTableLikeTests(native, server);
partitionedTableTests(native, server);
partitionTests(native, server);
partitionedIndexTests(native, server);
partitionCloneTests(native, server);
columnTypesTests(native, server);
inheritanceWritesTests(native, server);
partitionWritesTests(native, server);
columnPropertiesTests(native, server);
triggerStateTests(native, server);
triggerTests(native, server);
eventTriggerTests(native, server);
commentKindTests(native, server);
ruleFlowTests(native, server);
ruleTests(native, server);
policyTests(native, server);
roleTests(native, server);
tablespaceTests(native, server);
databaseTests(native, server);
clusterPrivilegeTests(native, server);
objectPrivilegeTests(native, server);
defaultPrivilegeTests(native, server);
currentRoleTests(native, server);
transactionTests(native, server);
sessionSettingTests(native, server);
preparedStatementTests(native, server);
cursorTests(native, server);
maintenanceTests(native, server);
sessionCommandTests(native, server);
copyTests(native, server);
ownedTests(native, server);
statisticsTests(native, server);
constraintValidityTests(native, server);
constraintIndexParametersTests(native, server);
usingIndexTests(native, server);
excludeTests(native, server);
temporalKeyTests(native, server);
identityOptionsTests(native, server);
sequencePersistenceTests(native, server);
alterTableActionsTests(native, server);
alterTableIndexPropertiesTests(native, server);
alterIndexTests(native, server);
materializedViewIndexTests(native, server);
materializedViewPropertyTests(native, server);
refreshMaterializedViewTests(native, server);
lockTests(native, server);
doCallTests(native, server);
explainTests(native, server);
indexNamesTests(native, server);
nullTreatmentTests(native, server);
indexPropertiesTests(native, server);
setSchemaTests(native, server);
viewWriteTests(native, server);
arbiterTests(native, server);
builtinCatalogTests(native, server);
functionOptionTests(native, server);
alterFunctionTests(native, server);
functionLanguageTests(native, server);
foreignDataTests(native, server);
foreignTableTests(native, server);
publicationTests(native, server);
subscriptionTests(native, server);
accessMethodTests(native, server);
castTests(native, server);
transformTests(native, server);
conversionTests(native, server);
textSearchTests(native, server);
operatorTests(native, server);
operatorClassTests(native, server);
operatorClassDependencyTests(native, server);
procedureTests(native, server);
aggregateTests(native, server);
aggregateChangeTests(native, server);
windowTests(native, server);
queryTailTests(native, server);
fromScopeTests(native, server);
returningTests(native, server);
mergeTests(native, server);
withTests(native, server);
queryResultTypesTests(native, server);
lexicalFormsTests(native, server);
aggregateWindowCallTests(native, server);
specialSyntaxTests(native, server);
sqlJsonTests(native, server);
jsonTableTests(native, server);
xmlTests(native, server);
rowComparisonTests(native, server);

// The dialect side of `extract` (ADR 0031 Decisions 5 and 6): H1 and H2.
extractTests(
  native,
  server,
  [
    ...[...valid, ...filesOf("valid-triggers"), ...filesOf("valid-enums")].map((file) => ({
      name: file,
      runnable: runnable(file),
      setup: setupOf(file),
      text: source(file),
    })),
    ...Object.entries({ commented, quotedComments }).map(([name, text]) => ({
      name,
      runnable: text,
      setup: "",
      text,
    })),
  ],
  execute,
);

// ---------------------------------------------------------------------------
// 9. Trigger migrations (ADR 0027 Decision 4).

const counting =
  "CREATE FUNCTION count_hit() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN NEW.hits := OLD.hits + 1; RETURN NEW; END';";
const hitsTable = (type: string) =>
  `CREATE TABLE t (id integer, a ${type}, b ${type}, hits integer NOT NULL DEFAULT 0);`;
const counter = (name: string, head: string, call = "count_hit()") =>
  `CREATE TRIGGER ${name} ${head} EXECUTE FUNCTION ${call};`;
const logged = `CREATE TABLE log (a integer);
  CREATE FUNCTION record() RETURNS trigger LANGUAGE plpgsql
    AS 'BEGIN INSERT INTO log VALUES (NEW.a); RETURN NEW; END';`;

const upScript = (before: string, after: string, resolutions?: Resolutions): string => {
  const from = modelOf(before);
  const to = modelOf(after);
  return Effect.runSync(script(upMigration(from, to, resolutions), from, to)).replace(
    /^BEGIN;$/m,
    "BEGIN;\nSET LOCAL check_function_bodies = off;",
  );
};
const snapshotAfter = (sql: string) =>
  server.withDatabase(async (client) => {
    await client.query(sql);
    return catalogSnapshot(client);
  });

interface TriggerPair {
  readonly after: string;
  readonly before: string;
  /** Run after the migration: statements, then a query and its expected rows. */
  readonly check: readonly [string, string, readonly object[]];
  readonly resolutions?: Resolutions;
  readonly seed?: string;
}

const triggerPair = (name: string, pair: TriggerPair) => {
  native(`trigger migration: ${name}`, async () => {
    const sql = upScript(pair.before, pair.after, pair.resolutions);
    const fresh = await snapshotAfter(pair.after);
    await server.withDatabase(async (client) => {
      await client.query(pair.before);
      await client.query(pair.seed ?? "SELECT 1");
      await client.query(sql);
      assert.deepEqual(await catalogSnapshot(client), fresh);
      const [statements, query, rows] = pair.check;
      await client.query(statements);
      assert.deepEqual(
        (await client.query(query)).rows.map((row: object) => ({ ...row })),
        rows,
      );
    });
  });
};

const updateHits: TriggerPair["check"] = [
  "UPDATE t SET a = 2, b = 2",
  "SELECT hits FROM t",
  [{ hits: 1 }],
];
const oneRow = "INSERT INTO t (id, a, b) VALUES (1, 1, 1)";

{
  const triggers = `${counter("of_a", "BEFORE UPDATE OF a ON t FOR EACH ROW")}
    ${counter("when_b", "BEFORE UPDATE ON t FOR EACH ROW WHEN (new.b < 0)")}`;
  triggerPair("retypes columns named by UPDATE OF and WHEN", {
    after: `${counting} ${hitsTable("bigint")} ${triggers}`,
    before: `${counting} ${hitsTable("integer")} ${triggers}`,
    check: updateHits,
    seed: oneRow,
  });
}

{
  const positive = (argument: string) =>
    `CREATE FUNCTION positive(${argument} integer) RETURNS boolean LANGUAGE sql AS 'SELECT $1 > 0';`;
  const trigger = (call: string) =>
    counter("x", "BEFORE UPDATE ON t FOR EACH ROW WHEN (positive(new.a))", call);
  triggerPair("recreates a WHEN function and replaces the trigger function by another", {
    after: `${counting.replace("count_hit", "bump")} ${positive("value")} ${hitsTable("integer")} ${trigger("bump()")}`,
    before: `${counting} ${positive("a")} ${hitsTable("integer")} ${trigger("count_hit()")}`,
    check: updateHits,
    resolutions: { "public.count_hit": { action: "drop" } },
    seed: oneRow,
  });
}

{
  const view = (column: string) =>
    `${logged} ${hitsTable("integer")} CREATE VIEW v AS SELECT ${column} AS a FROM t;
      ${counter("insert_v", "INSTEAD OF INSERT ON v FOR EACH ROW", "record()")}`;
  triggerPair("rebuilds a view with an INSTEAD OF trigger", {
    after: view("b"),
    before: view("a"),
    check: ["INSERT INTO v VALUES (7)", "SELECT a FROM log", [{ a: 7 }]],
  });
}

triggerPair("drops a table with its triggers", {
  after: `${counting} CREATE TABLE kept (a integer);`,
  before: `${counting} CREATE TABLE kept (a integer); ${hitsTable("integer")}
    ${counter("x", "BEFORE UPDATE ON t FOR EACH ROW")}`,
  check: ["SELECT 1", "SELECT count(*)::integer AS count FROM pg_trigger", [{ count: 0 }]],
  resolutions: { "public.t": { action: "drop" } },
});

{
  const constraint = (deferral: string) =>
    `${logged} CREATE TABLE t (a integer);
      CREATE CONSTRAINT TRIGGER c AFTER INSERT ON t ${deferral} FOR EACH ROW EXECUTE FUNCTION record();`;
  triggerPair("replaces a changed constraint trigger", {
    after: constraint("INITIALLY DEFERRED"),
    before: constraint("DEFERRABLE"),
    check: ["INSERT INTO t VALUES (3)", "SELECT a FROM log", [{ a: 3 }]],
  });
}

{
  const schemaWith = (type: string) =>
    `${counting} CREATE TABLE t (reference ${type}, a integer, b integer, hits integer NOT NULL DEFAULT 0);
      ${counter("updated", "BEFORE UPDATE ON t FOR EACH ROW")}`;
  test("a rewrite leaves a trigger that does not name the column in place", () => {
    assert.doesNotMatch(upScript(schemaWith("bigint"), schemaWith("numeric(20,0)")), /TRIGGER/);
  });
  triggerPair("keeps an unrelated trigger firing through a table rewrite", {
    after: schemaWith("numeric(20,0)"),
    before: schemaWith("bigint"),
    check: updateHits,
    seed: "INSERT INTO t (reference, a, b) VALUES (1, 1, 1)",
  });
}

native("a failed trigger migration rolls the dropped triggers back", async () => {
  const schemaWith = (type: string) =>
    `${counting} ${hitsTable(type)} ${counter("of_a", "BEFORE UPDATE OF a ON t FOR EACH ROW")}`;
  const sql = upScript(schemaWith("integer"), schemaWith("smallint"), {
    "type_change_failure:public.t.a": { action: "accept_failure" },
    "type_change_failure:public.t.b": { action: "accept_failure" },
  });
  await server.withDatabase(async (client) => {
    await client.query(schemaWith("integer"));
    await client.query("INSERT INTO t (id, a, b) VALUES (1, 100000, 1)");
    const original = await catalogSnapshot(client);
    await assert.rejects(client.query(sql), {
      code: "23514",
      detail: /type_change_failure: public\.t\.a count=1/,
    });
    await client.query("ROLLBACK");
    assert.deepEqual(await catalogSnapshot(client), original);
  });
});

// ---------------------------------------------------------------------------
// 10. Enums (ADR 0028 Decisions 1 and 3).

/** Every enum with its labels in sort order, and the type of every column and signature. */
const enumCatalog = async (client: pg.Client) => {
  await client.query("SET search_path = pg_catalog");
  const rows = async (query: string) =>
    (await client.query(query)).rows.map((row: object) => ({ ...row }));
  return {
    columns: await rows(`SELECT c.oid::regclass::text AS relation, a.attname,
        format_type(a.atttypid, a.atttypmod) AS type
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      ORDER BY 1, a.attnum`),
    enums: await rows(`SELECT format_type(t.oid, NULL) AS type,
        coalesce(array_agg(e.enumlabel::text ORDER BY e.enumsortorder)
          FILTER (WHERE e.oid IS NOT NULL), '{}') AS labels
      FROM pg_type t LEFT JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE t.typtype = 'e' GROUP BY t.oid ORDER BY 1`),
    functions: await rows(`SELECT p.oid::regproc::text AS name,
        pg_get_function_arguments(p.oid) AS arguments, pg_get_function_result(p.oid) AS result,
        ARRAY(SELECT format_type(u.type, NULL)
          FROM unnest(coalesce(p.proallargtypes, p.proargtypes::oid[])) WITH ORDINALITY
            AS u(type, at) ORDER BY u.at) AS types
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2`),
  };
};

for (const file of filesOf("valid-enums")) {
  native(`canonical enum output matches PostgreSQL: ${file}`, async () => {
    const canonical = Effect.runSync(
      Effect.flatMap(fromDatabaseSchema(convertModel(source(file))), (statements) =>
        schemaDocument.encode(statements),
      ),
    );
    const catalogOf = (text: string) =>
      server.withDatabase(async (client) => {
        await client.query(runnable(file, text));
        return enumCatalog(client);
      });
    const written = await catalogOf(source(file));
    assert.ok(written.enums.length >= 3 && written.columns.length > 0);
    assert.deepEqual(await catalogOf(canonical), written);
    const model = convertModel(source(file));
    for (const item of [...(model.enums ?? []), ...(model.externals?.enums ?? [])]) {
      await server.withDatabase(async (client) => {
        await client.query(runnable(file, canonical));
        const { rows } = await client.query<{ labels: string[] }>(
          `SELECT coalesce(array_agg(e.enumlabel::text ORDER BY e.enumsortorder)
              FILTER (WHERE e.oid IS NOT NULL), '{}') AS labels
            FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
              LEFT JOIN pg_enum e ON e.enumtypid = t.oid
            WHERE n.nspname = $1 AND t.typname = $2 GROUP BY t.oid`,
          [item.identity.schema, item.name],
        );
        assert.deepEqual(rows[0]?.labels, item.values, `${item.identity.schema}.${item.name}`);
      });
    }
  });
}

// ADR 0028 Decision 3: PostgreSQL refuses when the object is created what the model refuses.
native("PostgreSQL refuses unknown enum literals and enum_ops on other types", async () => {
  await server.withDatabase(async (client) => {
    await client.query(`CREATE TYPE s AS ENUM ('a', 'b');
      CREATE TABLE t (id integer, e s, x text);
      CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`);
    const unknown = /invalid input value for enum s: "z"/;
    for (const [statement, error] of [
      ["ALTER TABLE t ALTER e SET DEFAULT 'z'", unknown],
      ["CREATE TABLE v (e s[] DEFAULT '{a,z}')", unknown],
      ["SELECT ' [0:1] = { a , z } '::s[]", unknown],
      ["SELECT ARRAY['a', 'z']::s[]", unknown],
      ["ALTER TABLE t ADD CHECK (e <> 'z')", unknown],
      ["ALTER TABLE t ADD CHECK (e IN ('a', 'z'))", unknown],
      ["ALTER TABLE t ADD CHECK (e = ANY (ARRAY['z'::s]))", unknown],
      ["CREATE INDEX ON t (id) WHERE e >= 'z'", unknown],
      ["CREATE VIEW v AS WITH c AS (SELECT e AS k FROM t) SELECT k FROM c WHERE k = 'z'", unknown],
      [
        "CREATE TRIGGER g BEFORE UPDATE ON t FOR EACH ROW WHEN (new.e = 'z') EXECUTE FUNCTION f()",
        unknown,
      ],
      // An uncast ARRAY is text[], which PostgreSQL refuses even with known labels.
      ["ALTER TABLE t ADD CHECK (e = ANY (ARRAY['a']))", /operator does not exist: s = text/],
      ["CREATE INDEX ON t (x enum_ops)", /does not accept data type text/],
      ["CREATE INDEX ON t USING hash (x enum_ops)", /does not accept data type text/],
      ["CREATE INDEX ON t USING gin (e enum_ops)", /does not exist for access method "gin"/],
    ] as const) {
      await assert.rejects(client.query(statement), error, statement);
    }
    await client.query(`CREATE INDEX ON t (e enum_ops);
      CREATE INDEX ON t USING hash (e enum_ops);
      SELECT '{a,"b",NULL}'::s[]`);
  });
});

// ADR 0028 Decision 3 hypothesis: the automatic array type `_name` moves out of the way.
native("an enum, table or domain named like an array type does not collide", async () => {
  for (const second of [
    "CREATE TYPE _s AS ENUM ('b')",
    "CREATE TABLE _s (a integer)",
    "CREATE VIEW _s AS SELECT 1 AS a",
  ]) {
    for (const statements of [
      ["CREATE TYPE s AS ENUM ('a')", second],
      [second, "CREATE TYPE s AS ENUM ('a')"],
    ]) {
      await server.withDatabase(async (client) => {
        for (const statement of statements) {
          await client.query(statement);
        }
        const { rows } = await client.query<{ array: string }>(
          "SELECT t.typname AS array FROM pg_type s JOIN pg_type t ON t.oid = s.typarray WHERE s.typname = 's'",
        );
        assert.ok(rows[0] !== undefined && rows[0].array !== "_s", statements.join("; "));
      });
    }
  }
});
