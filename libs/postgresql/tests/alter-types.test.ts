// ADR 0057 Decisions 5.8, 5.9, 6.1 and 6.3: every `ALTER TYPE` form in replay, `DROP TYPE` of every
// kind, and the data flow of an attribute change. The native checks of the same facts are in
// `native/alter-types.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError, StructureStep } from "@uncutsql/core";

import { dialect, schema, toDatabaseSchema } from "../src/index.ts";
import { attributesOf } from "../src/model/types.ts";
import { trivia } from "../src/tokens.ts";
import { withRoles } from "./declared-roles.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const model = (sql: string): DatabaseSchema =>
  Effect.runSync(toDatabaseSchema(parse(withRoles(sql))));

/** The diagnostics of `sql`, as `[code, message]`. */
const refusals = (sql: string): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(withRoles(sql)))));
  assert.ok(Result.isFailure(result), `${sql} is refused`);
  return (result.failure as SchemaDiffError).diagnostics.map((item) => [item.code, item.message]);
};

const typeOf = (sql: string, name: string) => model(sql).types!.find((item) => item.name === name)!;
const attributeNames = (sql: string, name: string) =>
  attributesOf(typeOf(sql, name)).map((item) => item.name);

const flows = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));
const stepsAfter = (sql: string, skip: number): readonly StructureStep[] =>
  flows(sql)
    .slice(skip)
    .flatMap((flow) => (flow._tag === "StructureFlow" ? flow.steps : []));

const composite = "CREATE TYPE c AS (a integer, b text);";

test("every ALTER TYPE form round-trips", () => {
  const source = [
    "ALTER TYPE public.t OWNER TO bob",
    "ALTER TYPE t OWNER TO CURRENT_USER",
    "ALTER TYPE t SET SCHEMA app",
    "ALTER TYPE t RENAME TO u",
    "ALTER TYPE t RENAME ATTRIBUTE a TO b",
    "ALTER TYPE t RENAME ATTRIBUTE a TO b CASCADE",
    "ALTER TYPE t ADD ATTRIBUTE a INTEGER",
    'ALTER TYPE t ADD ATTRIBUTE a TEXT COLLATE "C" CASCADE',
    "ALTER TYPE t DROP ATTRIBUTE IF EXISTS a",
    "ALTER TYPE t DROP ATTRIBUTE a CASCADE",
    "ALTER TYPE t ALTER ATTRIBUTE a TYPE BIGINT",
    'ALTER TYPE t ALTER ATTRIBUTE a TYPE TEXT COLLATE "C" CASCADE',
    "ALTER TYPE t ADD ATTRIBUTE c INTEGER, DROP ATTRIBUTE b, ALTER ATTRIBUTE a TYPE BIGINT",
    "ALTER TYPE t ADD VALUE IF NOT EXISTS 'x' AFTER 'y'",
    "ALTER TYPE t RENAME VALUE 'x' TO 'y'",
    "ALTER TYPE t SET (RECEIVE = f, SEND = NONE, TYPMOD_IN = s.g, ANALYZE = NONE, STORAGE = extended)",
  ]
    .map((statement) => `${statement};`)
    .join("\n");
  const ast = parse(source);
  const written = Effect.runSync(schemaDocument.encode(ast));
  assert.equal(written, source);
  assert.deepEqual(parse(written), ast);
  // The optional words fold: `SET DATA`, `RESTRICT` and a bare property are read, not kept.
  assert.deepEqual(
    parse("ALTER TYPE t ALTER ATTRIBUTE a SET DATA TYPE bigint RESTRICT; ALTER TYPE t SET (SEND);"),
    parse("ALTER TYPE t ALTER ATTRIBUTE a TYPE bigint; ALTER TYPE t SET (SEND = NONE);"),
  );
});

test("ALTER TYPE … SET refuses the properties PostgreSQL does not change", () => {
  for (const [sql, expected] of [
    ["ALTER TYPE t SET (INPUT = f)", 'type attribute "input" cannot be changed'],
    ["ALTER TYPE t SET (INTERNALLENGTH = 4)", 'type attribute "internallength" cannot be changed'],
    ["ALTER TYPE t SET (FOO = 1)", 'type attribute "foo" is not recognized'],
    ["ALTER TYPE t DROP VALUE 'a'", "ADD VALUE (PostgreSQL cannot drop an enum value)"],
  ] as const) {
    const result = Effect.runSync(Effect.result(schemaDocument.decode(sql)));
    assert.ok(Result.isFailure(result), sql);
    assert.ok(String(result.failure).includes(expected), `${sql}: ${String(result.failure)}`);
  }
});

test("attribute actions apply in order, all or none", () => {
  const added = `${composite} ALTER TYPE c ADD ATTRIBUTE d integer, DROP ATTRIBUTE a, ALTER ATTRIBUTE d TYPE bigint;`;
  assert.deepEqual(attributeNames(added, "c"), ["b", "d"]);
  assert.deepEqual(attributesOf(typeOf(added, "c")).at(-1)?.type, { name: "bigint" });
  // The second action fails, so the first changes nothing and only the failure is reported.
  assert.deepEqual(
    refusals(`${composite} ALTER TYPE c ADD ATTRIBUTE d integer, DROP ATTRIBUTE x;`),
    [["UndeclaredColumn", 'ALTER TYPE public.c: column "x" of relation "c" does not exist']],
  );
  assert.deepEqual(
    refusals(`${composite} ALTER TYPE c ADD ATTRIBUTE d integer, ADD ATTRIBUTE d integer;`),
    [["DuplicateColumn", 'ALTER TYPE public.c: column "d" of relation "c" already exists']],
  );
});

test("attribute refusals carry PostgreSQL's code and message", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    ["ADD ATTRIBUTE a integer", "DuplicateColumn", 'column "a" of relation "c" already exists'],
    ["DROP ATTRIBUTE x", "UndeclaredColumn", 'column "x" of relation "c" does not exist'],
    [
      "ALTER ATTRIBUTE x TYPE integer",
      "UndeclaredColumn",
      'column "x" of relation "c" does not exist',
    ],
    ["RENAME ATTRIBUTE x TO y", "UndeclaredColumn", 'column "x" does not exist'],
    ["RENAME ATTRIBUTE a TO b", "DuplicateColumn", 'column "b" of relation "c" already exists'],
    ["ADD ATTRIBUTE d c", "InvalidDataType", "composite type c cannot be made a member of itself"],
    [
      "ADD ATTRIBUTE d c[]",
      "InvalidDataType",
      "composite type c cannot be made a member of itself",
    ],
    [
      'ADD ATTRIBUTE d integer COLLATE "C"',
      "InvalidDataType",
      "collations are not supported by type integer",
    ],
    ["ADD ATTRIBUTE d nothing", "UndeclaredType", "nothing"],
  ];
  for (const [action, code, message] of cases) {
    const found = refusals(`${composite} ALTER TYPE c ${action};`);
    assert.equal(found[0]![0], code, action);
    assert.ok(found[0]![1].includes(message), `${action}: ${found[0]![1]}`);
  }
});

test("an action on the wrong kind of type is WrongObjectKind", () => {
  const enumType = "CREATE TYPE e AS ENUM ('a');";
  for (const action of ["ADD ATTRIBUTE x integer", "DROP ATTRIBUTE x", "RENAME ATTRIBUTE x TO y"]) {
    assert.equal(refusals(`${enumType} ALTER TYPE e ${action};`)[0]![0], "WrongObjectKind", action);
  }
  assert.equal(refusals(`${enumType} ALTER TYPE e SET (SEND = NONE);`)[0]![0], "WrongObjectKind");
  assert.equal(
    refusals(`${enumType} ALTER TYPE e SET (STORAGE = main);`)[0]![0],
    "IncompatibleChange",
  );
  assert.deepEqual(refusals(`${composite} ALTER TYPE c RENAME VALUE 'x' TO 'y';`), [
    ["WrongObjectKind", "ALTER TYPE public.c: c is not an enum (it is a composite type)"],
  ]);
  assert.deepEqual(refusals(`${composite} ALTER TYPE c SET (SEND = NONE);`), [
    ["WrongObjectKind", "ALTER TYPE public.c: c is not a base type"],
  ]);
  assert.deepEqual(
    refusals(
      "CREATE TYPE r AS RANGE (subtype = integer); ALTER TYPE r ADD ATTRIBUTE x integer;",
    )[0]?.[0],
    "WrongObjectKind",
  );
  assert.equal(
    refusals("CREATE TABLE t (x integer); ALTER TYPE t ADD ATTRIBUTE y integer;")[0]![0],
    "WrongObjectKind",
  );
  assert.deepEqual(refusals("CREATE TYPE s; ALTER TYPE s RENAME TO s2;"), [
    ["UndeclaredType", 'ALTER TYPE public.s: type "s" is only a shell'],
  ]);
});

test("a typed table without CASCADE is a dependent; CASCADE carries the change to it", () => {
  const typed = `${composite} CREATE TABLE t OF c; CREATE TABLE u OF c;`;
  for (const action of [
    "ADD ATTRIBUTE d integer",
    "DROP ATTRIBUTE a",
    "ALTER ATTRIBUTE a TYPE bigint",
    "RENAME ATTRIBUTE a TO z",
    "ADD ATTRIBUTE d integer RESTRICT",
  ]) {
    assert.deepEqual(refusals(`${typed} ALTER TYPE c ${action};`), [
      [
        "DependentObject",
        'ALTER TYPE public.c: cannot alter type "c" because it is the type of a typed table',
      ],
    ]);
  }
  // CASCADE is per action: the first one alone does not cover the second.
  assert.equal(
    refusals(
      `${typed} ALTER TYPE c ADD ATTRIBUTE d integer CASCADE, ADD ATTRIBUTE e integer;`,
    )[0]![0],
    "DependentObject",
  );
  const columns = (sql: string, table: string) =>
    model(sql)
      .tables.find((item) => item.name === table)!
      .columns.map((column) => `${column.name}:${JSON.stringify(column.dataType)}`);
  assert.deepEqual(
    columns(
      `${typed} ALTER TYPE c ADD ATTRIBUTE d integer CASCADE, DROP ATTRIBUTE b CASCADE;`,
      "t",
    ),
    ['a:{"name":"integer"}', 'd:{"name":"integer"}'],
  );
  assert.deepEqual(columns(`${typed} ALTER TYPE c ALTER ATTRIBUTE a TYPE bigint CASCADE;`, "u"), [
    'a:{"name":"bigint"}',
    'b:{"name":"text"}',
  ]);
  assert.deepEqual(
    columns(`${typed} ALTER TYPE c RENAME ATTRIBUTE a TO z CASCADE;`, "t").map((item) => item[0]),
    ["z", "b"],
  );
});

test("a retype is refused while a column uses the type, a drop is not", () => {
  const using = `${composite} CREATE TABLE t (v c); CREATE TABLE u (w c[]); CREATE TYPE d AS (x c); CREATE TABLE r (y d);`;
  assert.deepEqual(refusals(`${using} ALTER TYPE c ALTER ATTRIBUTE a TYPE bigint;`), [
    [
      "IncompatibleChange",
      'ALTER TYPE public.c: cannot alter type "c" because column "t.v" uses it',
    ],
  ]);
  // A composite type that holds the type is no column: only the tables that hold it count.
  assert.equal(
    refusals(
      `${composite} CREATE TYPE d AS (x c); CREATE TABLE r (y d); ALTER TYPE c ALTER ATTRIBUTE a TYPE bigint;`,
    )[0]![0],
    "IncompatibleChange",
  );
  assert.deepEqual(
    attributeNames(
      `${composite} CREATE TYPE d AS (x c); ALTER TYPE c ALTER ATTRIBUTE a TYPE bigint;`,
      "c",
    ),
    ["a", "b"],
  );
  assert.deepEqual(attributeNames(`${using} ALTER TYPE c DROP ATTRIBUTE a;`, "c"), ["b"]);
});

test("RENAME TO and SET SCHEMA carry every user of a composite type", () => {
  const source = `CREATE SCHEMA z; ${composite} CREATE TABLE t (v c, w c[]); CREATE TYPE d AS (x c);
    CREATE TABLE o OF c; CREATE FUNCTION f(p c) RETURNS c LANGUAGE sql AS $$ SELECT p $$;`;
  const renamed = model(`${source} ALTER TYPE c RENAME TO k;`);
  assert.deepEqual(
    renamed.tables.find((item) => item.name === "t")!.columns.map((column) => column.dataType),
    [
      { kind: "composite", name: "k", schema: "public" },
      { dimensions: 1, kind: "composite", name: "k", schema: "public" },
    ],
  );
  assert.deepEqual(renamed.types!.map((item) => item.name).toSorted(), ["d", "k"]);
  assert.deepEqual(attributesOf(renamed.types!.find((item) => item.name === "d")!)[0]!.type, {
    kind: "composite",
    name: "k",
    schema: "public",
  });
  assert.deepEqual(
    renamed.tables.find((item) => item.name === "o")!.options?.["postgresql:ofType"],
    { name: "k", schema: "public" },
  );
  const moved = model(`${source} ALTER TYPE c SET SCHEMA z;`);
  assert.deepEqual(moved.tables.find((item) => item.name === "t")!.columns[0]!.dataType, {
    kind: "composite",
    name: "c",
    schema: "z",
  });
  assert.deepEqual(moved.types!.find((item) => item.name === "c")!.identity.schema, "z");
  assert.deepEqual(
    refusals(`${composite} ALTER TYPE c SET SCHEMA nowhere;`)[0]![0],
    "UndeclaredNamespace",
  );
  assert.deepEqual(
    refusals(`${composite} CREATE TYPE d AS (a integer); ALTER TYPE c RENAME TO d;`)[0]![0],
    "DuplicateType",
  );
  assert.deepEqual(
    refusals(
      `CREATE SCHEMA z; ${composite} CREATE TYPE z.c AS (a integer); ALTER TYPE c SET SCHEMA z;`,
    )[0],
    ["DuplicateType", 'ALTER TYPE public.c SET SCHEMA z: type "c" already exists in schema "z"'],
  );
});

test("a range type keeps its multirange type when it is renamed or moved", () => {
  const range = "CREATE TYPE r AS RANGE (subtype = integer);";
  const renamed = typeOf(`${range} ALTER TYPE r RENAME TO r2;`, "r2");
  assert.deepEqual(renamed.definition["postgresql:multirange"], {
    name: "r_multirange",
    schema: "public",
  });
  // A name that derives the multirange name again leaves no property.
  const back = typeOf(`${range} ALTER TYPE r RENAME TO r2; ALTER TYPE r2 RENAME TO r;`, "r");
  assert.equal(back.definition["postgresql:multirange"], undefined);
  // The constructor functions keep their name, as PostgreSQL leaves them (checked natively).
  const view = (call: string) =>
    `${range} ALTER TYPE r RENAME TO r2; CREATE VIEW v AS SELECT ${call} AS x;`;
  assert.equal(model(view("r(1, 2)")).views!.length, 1);
  assert.equal(refusals(view("r2(1, 2)"))[0]![0], "UndeclaredFunction");
  assert.deepEqual(
    refusals(
      `${range} CREATE TYPE r3 AS RANGE (subtype = integer); ALTER TYPE r3 RENAME TO r_multirange;`,
    )[0]![0],
    "DuplicateType",
  );
});

test("OWNER TO records the role as written; the running role is no property", () => {
  const owner = (sql: string) => typeOf(sql, "c").definition["postgresql:owner"];
  assert.equal(owner(`${composite} ALTER TYPE c OWNER TO Bob;`), "bob");
  assert.equal(owner(`${composite} ALTER TYPE c OWNER TO "Bob";`), "Bob");
  assert.equal(
    owner(`${composite} ALTER TYPE c OWNER TO bob; ALTER TYPE c OWNER TO CURRENT_USER;`),
    undefined,
  );
  assert.equal(
    typeOf("CREATE TYPE c; ALTER TYPE c OWNER TO bob;", "c").definition["postgresql:owner"],
    "bob",
  );
});

test("ADD VALUE IF NOT EXISTS over an existing label has no effect", () => {
  const enumType = "CREATE TYPE e AS ENUM ('a', 'b');";
  const values = (sql: string) => model(sql).enums!.find((item) => item.name === "e")!.values;
  assert.deepEqual(values(`${enumType} ALTER TYPE e ADD VALUE IF NOT EXISTS 'a';`), ["a", "b"]);
  // The position is not read when the label exists.
  assert.deepEqual(values(`${enumType} ALTER TYPE e ADD VALUE IF NOT EXISTS 'a' BEFORE 'zz';`), [
    "a",
    "b",
  ]);
  assert.deepEqual(values(`${enumType} ALTER TYPE e ADD VALUE IF NOT EXISTS 'c' BEFORE 'b';`), [
    "a",
    "c",
    "b",
  ]);
  assert.equal(refusals(`${enumType} ALTER TYPE e ADD VALUE 'a';`)[0]![0], "DuplicateEnumValue");
});

test("SET ( … ) on a base type changes the functions and the storage", () => {
  const base = `CREATE TYPE bt;
    DECLARE EXTERNAL FUNCTION ext.bt_in(cstring) RETURNS bt;
    DECLARE EXTERNAL FUNCTION ext.bt_out(bt) RETURNS cstring;
    DECLARE EXTERNAL FUNCTION ext.bt_recv(internal) RETURNS bt;
    DECLARE EXTERNAL FUNCTION ext.bt_send(bt) RETURNS bytea;
    CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out);`;
  const definition = (sql: string) => typeOf(sql, "bt").definition;
  const set = definition(
    `${base} ALTER TYPE bt SET (RECEIVE = ext.bt_recv, SEND = ext.bt_send, STORAGE = main);`,
  );
  assert.deepEqual(set["postgresql:receive"], { name: "bt_recv", schema: "ext" });
  assert.equal(set["postgresql:storage"], "main");
  const unset = definition(
    `${base} ALTER TYPE bt SET (RECEIVE = ext.bt_recv); ALTER TYPE bt SET (RECEIVE = NONE, STORAGE = plain);`,
  );
  assert.equal(unset["postgresql:receive"], undefined);
  assert.equal(unset["postgresql:storage"], undefined);
  assert.deepEqual(refusals(`${base} ALTER TYPE bt SET (SEND = ext.bt_recv);`)[0], [
    "UndeclaredFunction",
    "ALTER TYPE public.bt: function ext.bt_recv(bt) does not exist",
  ]);
  assert.deepEqual(refusals(`${base} ALTER TYPE bt SET (STORAGE = nope);`)[0], [
    "IncompatibleChange",
    'ALTER TYPE public.bt: storage "nope" not recognized',
  ]);
});

test("DROP TYPE of every kind refuses the dependents and CASCADE drops them", () => {
  const names = (sql: string) =>
    [...(model(sql).types ?? []), ...(model(sql).enums ?? [])].map((item) => item.name).toSorted();
  assert.deepEqual(names("CREATE TYPE e AS ENUM ('a'); CREATE TYPE s; DROP TYPE e, s;"), []);
  assert.deepEqual(
    names(`${composite} CREATE TYPE r AS RANGE (subtype = integer); DROP TYPE c, r;`),
    [],
  );
  // A column of the multirange type is a dependent of the range type.
  assert.deepEqual(
    refusals(
      "CREATE TYPE r AS RANGE (subtype = integer); CREATE TABLE t (a r_multirange); DROP TYPE r;",
    )[0],
    [
      "DependentObject",
      "DROP TYPE public.r: column a of table public.t depends on type public.r_multirange",
    ],
  );
  assert.deepEqual(refusals("CREATE TABLE t (a integer); DROP TYPE t;")[0], [
    "DependentObject",
    "DROP TYPE public.t: table t requires it",
  ]);
  const cascaded = model(
    `${composite} CREATE TYPE d AS (x c); CREATE TABLE t (v c, k integer); CREATE TABLE o OF c; DROP TYPE c CASCADE;`,
  );
  assert.deepEqual(
    cascaded.tables.map((item) => item.name),
    ["t"],
  );
  assert.deepEqual(attributesOf(cascaded.types!.find((item) => item.name === "d")!), []);
});

test("DROP TYPE of a base type needs CASCADE and drops the functions that name it", () => {
  const base = `CREATE TYPE bt;
    DECLARE EXTERNAL FUNCTION ext.bt_in(cstring) RETURNS bt;
    DECLARE EXTERNAL FUNCTION ext.bt_out(bt) RETURNS cstring;
    CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out);`;
  assert.equal(refusals(`${base} DROP TYPE bt;`)[0]![0], "DependentObject");
  assert.deepEqual(model(`${base} DROP TYPE bt CASCADE;`).types ?? [], []);
});

test("a dropped attribute converts each column that holds the type", () => {
  const sql = `${composite} CREATE TABLE t (v c, w c[], k integer);`;
  const found = stepsAfter(`${sql} ALTER TYPE c DROP ATTRIBUTE a;`, 2);
  const converted = found.filter((step) => step._tag === "ColumnConverted");
  assert.deepEqual(
    converted.map((step) => [step.table.name, step.column, step.classification]),
    [
      ["t", "v", "may_lose"],
      ["t", "w", "may_lose"],
    ],
  );
  assert.equal(converted[0]!.value._tag, "Opaque");
  // A refused statement and a missing attribute have no step.
  assert.deepEqual(stepsAfter(`${sql} ALTER TYPE c DROP ATTRIBUTE IF EXISTS x;`, 2), []);
  // An attribute added or renamed leaves the stored values as they are.
  assert.deepEqual(stepsAfter(`${sql} ALTER TYPE c ADD ATTRIBUTE d integer;`, 2), []);
});

test("an attribute change of a typed table's type follows each typed table", () => {
  const sql = `${composite} CREATE TABLE t OF c; CREATE TABLE u OF c;`;
  const steps = (action: string) => stepsAfter(`${sql} ALTER TYPE c ${action};`, 3);
  assert.deepEqual(
    steps("ALTER ATTRIBUTE a TYPE bigint CASCADE").map((step) =>
      step._tag === "ColumnConverted" ? [step._tag, step.table.name, step.column] : step._tag,
    ),
    [
      ["ColumnConverted", "t", "a"],
      ["ColumnConverted", "u", "a"],
    ],
  );
  assert.deepEqual(
    steps("DROP ATTRIBUTE b CASCADE").map((step) =>
      step._tag === "ColumnDropped" ? [step._tag, step.table.name, step.column] : step._tag,
    ),
    [
      ["ColumnDropped", "t", "b"],
      ["ColumnDropped", "u", "b"],
    ],
  );
  assert.deepEqual(
    steps("ADD ATTRIBUTE d integer CASCADE").map((step) =>
      step._tag === "ColumnAdded" ? [step._tag, step.table.name, step.column] : step._tag,
    ),
    [
      ["ColumnAdded", "t", "d"],
      ["ColumnAdded", "u", "d"],
    ],
  );
  assert.deepEqual(
    steps("RENAME ATTRIBUTE a TO z CASCADE").map((step) =>
      step._tag === "ColumnRenamed" ? [step._tag, step.table.name, step.from, step.to] : step._tag,
    ),
    [
      ["ColumnRenamed", "t", "a", "z"],
      ["ColumnRenamed", "u", "a", "z"],
    ],
  );
  // DROP TYPE … CASCADE drops the typed tables whole.
  assert.deepEqual(
    stepsAfter(`${sql} DROP TYPE c CASCADE;`, 3).map((step) =>
      step._tag === "TableDropped" ? step.table.name : step._tag,
    ),
    ["t", "u", "TypeDropped"],
  );
});
