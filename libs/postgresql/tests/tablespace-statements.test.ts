// ADR 0074 Decision 8 (PGP-04-4): CREATE, ALTER and DROP TABLESPACE in the cluster state of replay,
// resolution, renames, uses and refusals. `native/tablespaces.ts` checks them on PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { languageService, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));

const refused = (sql: string) => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  return Result.isSuccess(result)
    ? []
    : result.failure.diagnostics.map((item) => [item.code, item.message]);
};

const tablespaces = (sql: string) => model(sql).environment?.tablespaces;

const create = (name: string) => `CREATE TABLESPACE ${name} LOCATION '/x';`;
const two = `${create("a")} ${create("b")}`;

test("a created tablespace keeps its owner, location and options in written order", () => {
  assert.deepEqual(
    tablespaces(`CREATE ROLE r; CREATE TABLESPACE t OWNER r LOCATION '/d'
      WITH (seq_page_cost = 1, random_page_cost = 2); ${create("s")}`),
    [
      { definition: { "postgresql:location": "/x" }, name: "s" },
      {
        definition: {
          "postgresql:location": "/d",
          "postgresql:options": ["seq_page_cost=1", "random_page_cost=2"],
          "postgresql:owner": "r",
        },
        name: "t",
      },
    ],
  );
  assert.deepEqual(model(create("t")).environment?.changes, [
    { action: "create", kind: "tablespace", name: "t" },
  ]);
});

test("ALTER changes the owner and the options of a created tablespace", () => {
  const [item] = tablespaces(`CREATE ROLE r; ${create("t")} ALTER TABLESPACE t OWNER TO r;
    ALTER TABLESPACE t SET (seq_page_cost = 1, random_page_cost = 2);
    ALTER TABLESPACE t SET (seq_page_cost = 3); ALTER TABLESPACE t RESET (random_page_cost, foo);
    ALTER TABLESPACE t OWNER TO CURRENT_USER`)!;
  assert.deepEqual(item!.definition, {
    "postgresql:location": "/x",
    "postgresql:options": ["seq_page_cost=3"],
  });
});

test("a tablespace replay did not create keeps nothing but its new name", () => {
  const sql = `DECLARE EXTERNAL TABLESPACE e; ALTER TABLESPACE e SET (seq_page_cost = 1);
    ALTER TABLESPACE pg_default OWNER TO CURRENT_USER; ALTER TABLESPACE e RENAME TO f;
    CREATE TABLE t (a int) TABLESPACE f;`;
  assert.deepEqual(tablespaces(sql), [{ definition: {}, name: "f" }]);
  assert.deepEqual(refused(`${sql} CREATE TABLE u (a int) TABLESPACE e`), [
    ["UndeclaredTablespace", 'CREATE TABLE u: tablespace "e" does not exist'],
  ]);
  // The name is free again.
  assert.deepEqual(refused(`${sql} ${create("e")}`), []);
});

test("every reference of earlier statements accepts a created tablespace and follows its rename", () => {
  const found = model(`${two}
    CREATE TABLE t (a int UNIQUE USING INDEX TABLESPACE a, b int,
      PRIMARY KEY (b) USING INDEX TABLESPACE a) TABLESPACE a;
    CREATE TABLE x (a int, EXCLUDE (a WITH =) USING INDEX TABLESPACE a);
    CREATE INDEX i ON t (a) TABLESPACE a;
    CREATE MATERIALIZED VIEW m TABLESPACE a AS SELECT 1 AS a;
    CREATE INDEX j ON m (a) TABLESPACE a;
    ALTER TABLESPACE a RENAME TO c`);
  const text = JSON.stringify([found.tables, found.views]);
  assert.equal(text.includes('tablespace":"a"'), false);
  assert.equal(text.match(/tablespace":"c"/g)?.length, 7);
});

test("ALL IN TABLESPACE moves what is in a created tablespace", () => {
  const found = model(`${two} CREATE TABLE t (a int) TABLESPACE a;
    ALTER TABLE ALL IN TABLESPACE a SET TABLESPACE b`);
  assert.equal(found.tables[0]!.options["postgresql:tablespace"], "b");
});

test("DROP removes a tablespace; IF EXISTS skips a missing one and records its change", () => {
  const dropped = model(`${create("t")} DROP TABLESPACE t; DROP TABLESPACE IF EXISTS t`);
  assert.equal(dropped.environment?.tablespaces, undefined);
  assert.equal(dropped.environment?.changes?.length, 3);
  assert.deepEqual(refused(`${create("t")} DROP TABLESPACE t; ${create("t")}`), []);
  assert.deepEqual(refused(`DECLARE EXTERNAL TABLESPACE e; DROP TABLESPACE e; DROP TABLESPACE e`), [
    ["UndeclaredTablespace", 'DROP TABLESPACE e: tablespace "e" does not exist'],
  ]);
});

test("DROP of a used tablespace is refused", () => {
  const notEmpty = [["IncompatibleChange", 'DROP TABLESPACE t: tablespace "t" is not empty']];
  for (const use of [
    "CREATE TABLE r (a int) TABLESPACE t",
    "CREATE TABLE r (a int PRIMARY KEY USING INDEX TABLESPACE t)",
    "CREATE TABLE r (a int); CREATE INDEX ON r (a) TABLESPACE t",
    "CREATE MATERIALIZED VIEW m TABLESPACE t AS SELECT 1 AS a",
  ]) {
    assert.deepEqual(refused(`${create("t")} ${use}; DROP TABLESPACE t`), notEmpty, use);
  }
  const dependent = [
    [
      "DependentObject",
      'DROP TABLESPACE t: tablespace "t" cannot be dropped because some objects depend on it',
    ],
  ];
  for (const use of [
    "CREATE TABLE p (a int) PARTITION BY LIST (a) TABLESPACE t",
    "CREATE TABLE p (a int) PARTITION BY LIST (a); CREATE INDEX ON p (a) TABLESPACE t",
  ]) {
    assert.deepEqual(refused(`${create("t")} ${use}; DROP TABLESPACE t`), dependent, use);
  }
  assert.deepEqual(
    refused(`DECLARE EXTERNAL TABLESPACE t; CREATE TABLE r (a int) TABLESPACE t;
      DROP TABLESPACE t`),
    notEmpty,
  );
});

test("a renamed system tablespace keeps its meaning under its new name", () => {
  const renamed = "ALTER TABLESPACE pg_default RENAME TO x;";
  const found = model(`${renamed} CREATE TABLE t (a int PRIMARY KEY USING INDEX TABLESPACE x)
    TABLESPACE x; CREATE INDEX i ON t (a) TABLESPACE x`);
  assert.equal(JSON.stringify(found.tables).includes("tablespace"), false);
  assert.deepEqual(refused(`${renamed} CREATE TABLE t (a int) TABLESPACE pg_default`), [
    ["UndeclaredTablespace", 'CREATE TABLE t: tablespace "pg_default" does not exist'],
  ]);
  // The tables without a recorded tablespace are the ones in it.
  const moved = model(`${renamed} ${create("a")} CREATE TABLE t (a int);
    ALTER TABLE ALL IN TABLESPACE x SET TABLESPACE a`);
  assert.equal(moved.tables[0]!.options["postgresql:tablespace"], "a");
  assert.deepEqual(refused(`${renamed} DROP TABLESPACE x`), [
    ["IncompatibleChange", "DROP TABLESPACE x: permission denied for tablespace x"],
  ]);
  assert.deepEqual(refused(`${renamed} ${create("x")}`), [
    ["DuplicateTablespace", 'CREATE TABLESPACE x: tablespace "x" already exists'],
  ]);
  assert.deepEqual(
    refused(`ALTER TABLESPACE pg_global RENAME TO g; CREATE TABLE t (a int) TABLESPACE g`),
    [["IncompatibleChange", "only shared relations can be placed in pg_global tablespace"]],
  );
});

test("DROP ROLE of a tablespace owner is refused and a role rename follows", () => {
  const owned = "CREATE ROLE r; CREATE TABLESPACE t OWNER r LOCATION '/x';";
  assert.deepEqual(refused(`${owned} DROP ROLE r`), [
    [
      "DependentObject",
      'DROP ROLE r: role "r" cannot be dropped because some objects depend on it (owner of tablespace t)',
    ],
  ]);
  assert.equal(
    tablespaces(`${owned} ALTER ROLE r RENAME TO s`)![0]!.definition["postgresql:owner"],
    "s",
  );
});

test("the refusals follow PostgreSQL's order", () => {
  const cases: readonly (readonly [sql: string, code: string, message: string])[] = [
    [
      "CREATE TABLESPACE pg_x OWNER nobody LOCATION '/x'",
      "UndeclaredRole",
      'role "nobody" does not exist',
    ],
    [create("pg_x"), "IncompatibleChange", 'unacceptable tablespace name "pg_x"'],
    [`${create("t")} ${create("t")}`, "DuplicateTablespace", '"t" already exists'],
    [`${two} ALTER TABLESPACE a RENAME TO b`, "DuplicateTablespace", '"b" already exists'],
    [`${create("t")} ALTER TABLESPACE t RENAME TO t`, "DuplicateTablespace", "already exists"],
    ["ALTER TABLESPACE no RENAME TO pg_x", "UndeclaredTablespace", '"no" does not exist'],
    ["ALTER TABLESPACE no SET (foo = 1)", "UndeclaredTablespace", '"no" does not exist'],
    ["ALTER TABLESPACE no OWNER TO nobody", "UndeclaredRole", 'role "nobody" does not exist'],
    ["DROP TABLESPACE pg_global", "IncompatibleChange", "permission denied"],
    [
      "ALTER TABLESPACE pg_default SET (foo = 1)",
      "IncompatibleChange",
      'unrecognized parameter "foo"',
    ],
    [
      `${create("t")} ALTER TABLESPACE t SET (random_page_cost = 1, random_page_cost = 2)`,
      "IncompatibleChange",
      "specified more than once",
    ],
    [
      `${create("t")} ALTER TABLESPACE t SET (random_page_cost = bogus)`,
      "IncompatibleChange",
      'invalid value for floating point option "random_page_cost": bogus',
    ],
    [
      `${create("t")} ALTER TABLESPACE t SET (effective_io_concurrency = 1001)`,
      "IncompatibleChange",
      'value 1001 out of bounds for option "effective_io_concurrency"',
    ],
    [
      `${create("t")} ALTER TABLESPACE t RESET (seq_page_cost = 1)`,
      "IncompatibleChange",
      "RESET must not include values for parameters",
    ],
  ];
  for (const [sql, code, message] of cases) {
    const found = refused(sql);
    assert.equal(found.length, 1, sql);
    assert.equal(found[0]![0], code, sql);
    assert.ok(found[0]![1]!.includes(message), `${sql}: ${found[0]![1]}`);
  }
});

test("the language service counts created and renamed tablespaces as declared", () => {
  // A name the document declares later is not one another document may declare.
  for (const later of [
    create("b"),
    `DECLARE EXTERNAL TABLESPACE a; ALTER TABLESPACE a RENAME TO b;`,
  ]) {
    const found = languageService.analyze(
      `CREATE TABLE t (a int) TABLESPACE b; ${later}`,
    ).diagnostics;
    assert.equal(found.length, 1, later);
  }
});
