// ADR 0074 Decision 8.3: every tablespace a statement names resolves (`model/tablespaces.ts`)
// against `pg_default`, `pg_global` and the external tablespaces. The messages are PostgreSQL
// 18.7's (`get_tablespace_oid`, `DefineRelation`, `ATExecSetTableSpace`, `AlterTableMoveAll`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { ExternalUse } from "@uncutsql/core";

import { languageService, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));

type Externals = { readonly tablespaces: readonly { readonly name: string }[] };

/** The code and message of each diagnostic of `sql`; none when it replays. */
const refused = (sql: string, externals?: Externals) => {
  const result = Effect.runSync(
    Effect.result(
      toDatabaseSchema(parse(sql), "after", externals === undefined ? {} : { externals }),
    ),
  );
  return result._tag === "Success"
    ? []
    : (
        result.failure as { readonly diagnostics: readonly { code: string; message: string }[] }
      ).diagnostics.map((item) => [item.code, item.message]);
};

const declared = "DECLARE EXTERNAL TABLESPACE fast; DECLARE EXTERNAL TABLESPACE slow;";
const table = "CREATE TABLE t (a integer, b integer);";
const index = `${table} CREATE INDEX i ON t (a);`;
const view = `${table} CREATE MATERIALIZED VIEW m AS SELECT a FROM t;`;
const missing = (verb: string, name = "ghost") => [
  ["UndeclaredTablespace", `${verb}: tablespace "${name}" does not exist`],
];

// Each site: a family, the statement with `TS` for the tablespace, and the verb of its message.
const sites: readonly (readonly [family: string, sql: string, verb: string])[] = [
  ["table", "CREATE TABLE t (a integer) TABLESPACE TS;", "CREATE TABLE t"],
  [
    "schema table",
    "CREATE SCHEMA s; CREATE TABLE s.t (a integer) TABLESPACE TS;",
    "CREATE TABLE s.t",
  ],
  [
    "temporary table",
    "CREATE TEMPORARY TABLE t (a integer) TABLESPACE TS;",
    "CREATE TEMPORARY TABLE t",
  ],
  ["table AS", "CREATE TABLE t TABLESPACE TS AS SELECT 1 AS a;", "CREATE TABLE t"],
  [
    "partition",
    "CREATE TABLE p (a integer) PARTITION BY RANGE (a); CREATE TABLE c PARTITION OF p FOR VALUES FROM (1) TO (2) TABLESPACE TS;",
    "CREATE TABLE c",
  ],
  [
    "partitioned table",
    "CREATE TABLE p (a integer) PARTITION BY RANGE (a) TABLESPACE TS;",
    "CREATE TABLE p",
  ],
  [
    "column key",
    "CREATE TABLE t (a integer PRIMARY KEY USING INDEX TABLESPACE TS);",
    "CREATE TABLE t",
  ],
  [
    "table key",
    "CREATE TABLE t (a integer, UNIQUE (a) USING INDEX TABLESPACE TS);",
    "CREATE TABLE t",
  ],
  [
    "exclusion",
    "CREATE TABLE t (a integer, EXCLUDE (a WITH =) USING INDEX TABLESPACE TS);",
    "CREATE TABLE t",
  ],
  [
    "added key",
    `${table} ALTER TABLE t ADD CONSTRAINT k UNIQUE (a) USING INDEX TABLESPACE TS;`,
    "ALTER TABLE t",
  ],
  [
    "added column key",
    `${table} ALTER TABLE t ADD COLUMN c integer UNIQUE USING INDEX TABLESPACE TS;`,
    "ALTER TABLE t",
  ],
  ["index", `${table} CREATE INDEX i ON t (a) TABLESPACE TS;`, "CREATE INDEX i ON t"],
  ["unnamed index", `${table} CREATE INDEX ON t (a) TABLESPACE TS;`, "CREATE INDEX ON t"],
  [
    "materialized view",
    `${table} CREATE MATERIALIZED VIEW m TABLESPACE TS AS SELECT a FROM t;`,
    "CREATE MATERIALIZED VIEW m",
  ],
  ["table move", `${table} ALTER TABLE t SET TABLESPACE TS;`, "ALTER TABLE t"],
  ["index move", `${index} ALTER INDEX i SET TABLESPACE TS;`, "ALTER INDEX i"],
  [
    "materialized view move",
    `${view} ALTER MATERIALIZED VIEW m SET TABLESPACE TS;`,
    "ALTER MATERIALIZED VIEW m",
  ],
];

for (const [family, sql, verb] of sites) {
  test(`a tablespace is resolved: ${family}`, () => {
    assert.deepEqual(refused(sql.replaceAll("TS", "ghost")), missing(verb));
    // Declared (anywhere), seeded, `pg_default` and the environment's resolve.
    assert.deepEqual(refused(`${sql.replaceAll("TS", "fast")} ${declared}`), []);
    assert.deepEqual(
      refused(sql.replaceAll("TS", "fast"), { tablespaces: [{ name: "fast" }] }),
      [],
    );
    if (!family.startsWith("partitioned")) {
      assert.deepEqual(refused(sql.replaceAll("TS", "pg_default")), []);
    }
  });
}

test("pg_global is no tablespace of a relation or an index", () => {
  const message = "only shared relations can be placed in pg_global tablespace";
  for (const [family, sql] of sites) {
    if (family === "partitioned table") {
      continue;
    }
    assert.deepEqual(
      refused(sql.replaceAll("TS", "pg_global")),
      [["IncompatibleChange", message]],
      family,
    );
  }
});

test("ALL IN TABLESPACE resolves both names, and refuses pg_global in or out", () => {
  const global = "cannot move relations in to or out of pg_global tablespace";
  for (const noun of ["TABLE", "INDEX", "MATERIALIZED VIEW"]) {
    const move = (from: string, to: string) =>
      `${declared} ALTER ${noun} ALL IN TABLESPACE ${from} SET TABLESPACE ${to};`;
    assert.deepEqual(refused(move("fast", "slow")), [], noun);
    assert.deepEqual(refused(move("pg_default", "fast")), [], noun);
    assert.deepEqual(
      refused(move("ghost", "slow")),
      missing(`ALTER ${noun} ALL IN TABLESPACE`),
      noun,
    );
    assert.deepEqual(
      refused(move("fast", "ghost")),
      missing(`ALTER ${noun} ALL IN TABLESPACE fast SET TABLESPACE`),
      noun,
    );
    assert.deepEqual(refused(move("pg_global", "fast")), [["IncompatibleChange", global]], noun);
    assert.deepEqual(refused(move("fast", "pg_global")), [["IncompatibleChange", global]], noun);
    // PostgreSQL looks both names up before it checks `pg_global`.
    assert.deepEqual(
      refused(move("pg_global", "ghost")),
      missing(`ALTER ${noun} ALL IN TABLESPACE pg_global SET TABLESPACE`),
      noun,
    );
  }
});

test("a statement refused for another reason is not checked for its tablespace", () => {
  assert.deepEqual(
    refused("ALTER TABLE nosuch SET TABLESPACE ghost;").map(([code]) => code),
    ["UndeclaredTable"],
  );
});

test("the model keeps what it kept: pg_default is absent, a declared tablespace is recorded", () => {
  const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql), "after"));
  assert.deepEqual(
    model("CREATE TABLE t (a integer) TABLESPACE pg_default;").tables[0]!.options ?? {},
    {},
  );
  assert.deepEqual(
    model(`${declared} CREATE TABLE t (a integer) TABLESPACE fast;`).tables[0]!.options,
    { "postgresql:tablespace": "fast" },
  );
});

const usesOf = (sql: string, externals?: Externals) => {
  const uses: ExternalUse[] = [];
  Effect.runSync(
    toDatabaseSchema(parse(sql), "after", {
      ...(externals === undefined ? {} : { externals }),
      onExternalUse: (use) => uses.push(use),
    }),
  );
  return uses.map((use) => [use.statement, use.externals]);
};

test("an external tablespace is a use; pg_default and pg_global are not", () => {
  assert.deepEqual(
    usesOf(`DECLARE EXTERNAL TABLESPACE fast;
CREATE TABLE t (a integer) TABLESPACE fast;
CREATE TABLE u (a integer) TABLESPACE pg_default;
ALTER TABLE u SET TABLESPACE fast;`),
    [
      [1, { tablespaces: [{ name: "fast" }] }],
      [3, { tablespaces: [{ name: "fast" }] }],
    ],
  );
  assert.deepEqual(
    usesOf("CREATE TABLE t (a integer) TABLESPACE seeded;", { tablespaces: [{ name: "seeded" }] }),
    [[0, { tablespaces: [{ name: "seeded" }] }]],
  );
});

test("the language service does not show a tablespace that another document may declare", () => {
  const shown = (source: string) =>
    languageService.analyze(source).diagnostics.map((item) => item.message);
  assert.deepEqual(shown("CREATE TABLE t (a integer) TABLESPACE ghost;"), []);
  assert.deepEqual(
    shown("DECLARE EXTERNAL TABLESPACE ghost; CREATE TABLE t (a integer) TABLESPACE ghost;"),
    [],
  );
  // pg_global is refused whatever the other documents declare.
  assert.equal(shown("CREATE TABLE t (a integer) TABLESPACE pg_global;").length, 1);
  // The names that settings give.
  for (const source of [
    "SET default_tablespace = ghost;",
    "SET temp_tablespaces = ghost;",
    "SELECT set_config('default_tablespace', 'ghost', false);",
    "SET default_text_search_config = ghost;",
  ]) {
    assert.deepEqual(shown(source), [], source);
  }
  // Another invalid value stays, as does a text search configuration value that is no name.
  for (const source of [
    "SET default_transaction_isolation = ghost;",
    "SET work_mem = 1;",
    "SET default_text_search_config = 'a b';",
  ]) {
    assert.equal(shown(source).length, 1, source);
  }
});
