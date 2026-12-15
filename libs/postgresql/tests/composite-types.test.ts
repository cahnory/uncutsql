// ADR 0057 Decisions 5.1 to 5.4, 5.7 and 5.9: shell and composite types. The native checks of the
// same facts are in `native/types.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  schema,
  schemaParts,
  toDatabaseSchema,
} from "../src/index.ts";
import { resolveColumnType } from "../src/semantic/column-type.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const model = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));
const write = (value: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(value), (statements) => schemaDocument.encode(statements)),
  );

/** The diagnostics of `sql`, as `[code, message]`. */
const refusals = (sql: string): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} is refused`);
  return (result.failure as SchemaDiffError).diagnostics.map((item) => [item.code, item.message]);
};

test("shell and composite types round-trip", () => {
  const source = [
    "CREATE TYPE s",
    "CREATE TYPE app.s",
    "CREATE TYPE c AS ()",
    "CREATE TYPE c AS (a INTEGER)",
    'CREATE TYPE c AS (a INTEGER, "B" TEXT COLLATE "C", d public.e[], f NUMERIC(10, 2))',
  ]
    .map((statement) => `${statement};`)
    .join("\n");
  const ast = parse(source);
  const written = Effect.runSync(schemaDocument.encode(ast));
  assert.equal(written, source);
  assert.deepEqual(parse(written), ast);
  assert.deepEqual(
    ast.map((statement) => statement._tag),
    [
      "CreateShellType",
      "CreateShellType",
      "CreateCompositeType",
      "CreateCompositeType",
      "CreateCompositeType",
    ],
  );
});

test("a composite type is modelled with its attributes in order", () => {
  const database = model(`
    CREATE TYPE c AS (b text COLLATE "C", a integer[], d text COLLATE "default");
    CREATE TYPE s;
    CREATE TYPE e AS (x c);
  `);
  assert.deepEqual(database.types, [
    {
      definition: {
        "postgresql:attributes": [
          { collation: "C", name: "b", type: { name: "text" } },
          { name: "a", type: { dimensions: 1, name: "integer" } },
          { name: "d", type: { name: "text" } },
        ],
      },
      identity: { name: "c", schema: "public" },
      kind: "composite",
      name: "c",
    },
    { definition: {}, identity: { name: "s", schema: "public" }, kind: "shell", name: "s" },
    {
      definition: {
        "postgresql:attributes": [
          { name: "x", type: { kind: "composite", name: "c", schema: "public" } },
        ],
      },
      identity: { name: "e", schema: "public" },
      kind: "composite",
      name: "e",
    },
  ]);
});

test("a composite column replays and writes back", () => {
  const sql = [
    "CREATE TYPE public.pair AS (a integer, b text);",
    "CREATE TABLE public.t (id integer NOT NULL, p public.pair, q public.pair[]);",
  ].join("\n");
  const database = model(sql);
  const table = database.tables[0]!;
  assert.deepEqual(
    table.columns.map((column) => column.dataType),
    [
      { name: "integer" },
      { kind: "composite", name: "pair", schema: "public" },
      { dimensions: 1, kind: "composite", name: "pair", schema: "public" },
    ],
  );
  const written = write(database);
  assert.match(written, /CREATE TYPE public\.pair AS \(a INTEGER, b TEXT\);/);
  assert.match(written, /p public\.pair,\n  q public\.pair\[\]/);
  assert.deepEqual(model(written), database);
  assert.deepEqual(Effect.runSync(canonicalDatabaseSchema(database)).types, database.types);
});

test("a composite type is written after the composite types it uses", () => {
  const database = model(`
    CREATE TYPE a AS (x integer);
    CREATE TYPE z AS (x integer);
    CREATE TYPE m AS (x z, y a);
  `);
  const written = write({ ...database, types: database.types!.toReversed() });
  assert.ok(written.indexOf("public.z AS") < written.indexOf("public.m AS"));
  assert.ok(written.indexOf("public.a AS") < written.indexOf("public.m AS"));
  assert.deepEqual(
    model(written)
      .types!.map((item) => item.name)
      .toSorted(),
    ["a", "m", "z"],
  );
});

test("a type comment folds into the type", () => {
  const database = model(`
    CREATE TYPE c AS (a integer);
    CREATE TYPE s;
    COMMENT ON TYPE c IS 'composite';
    COMMENT ON TYPE s IS 'shell';
  `);
  assert.deepEqual(
    database.types!.map((item) => item.comment),
    ["composite", "shell"],
  );
  assert.deepEqual(model(write(database)), database);
});

test("a composite column has the value domain anything", () => {
  const resolved = resolveColumnType({ kind: "composite", name: "pair", schema: "public" });
  assert.deepEqual(resolved.type.possibleValues, {
    status: "known",
    value: [{ kind: "opaque" }],
  });
  assert.equal(resolved.diagnostics[0]?.code, "postgresql.type.opaque");
});

test("names are taken once across types, enums and relations", () => {
  assert.deepEqual(refusals("CREATE TYPE c AS (a integer); CREATE TYPE c AS (b integer);"), [
    ["DuplicateType", 'CREATE TYPE public.c: type "c" already exists'],
  ]);
  assert.deepEqual(refusals("CREATE TYPE c; CREATE TYPE c;"), [
    ["DuplicateType", 'CREATE TYPE public.c: type "c" already exists'],
  ]);
  assert.deepEqual(refusals("CREATE TYPE c AS ENUM ('a'); CREATE TYPE c AS (a integer);"), [
    ["DuplicateType", 'CREATE TYPE public.c: type "c" already exists'],
  ]);
  assert.deepEqual(refusals("CREATE TYPE c AS (a integer); CREATE TYPE c AS ENUM ('a');"), [
    ["DuplicateType", 'CREATE TYPE public.c: type "c" already exists'],
  ]);
  // A composite type is a relation: 42P07, unless a table's row type holds the name first.
  assert.equal(
    refusals("CREATE TABLE c (a integer); CREATE TYPE c AS (a integer);")[0]![1],
    'CREATE TYPE public.c: type "c" already exists (the name is held by the row type of a table)',
  );
  for (const sql of [
    "CREATE TYPE c AS (a integer); CREATE TABLE c (a integer);",
    "CREATE SEQUENCE c; CREATE TYPE c AS (a integer);",
    "CREATE TYPE c AS (a integer); CREATE SEQUENCE c;",
    "CREATE TYPE c AS (a integer); CREATE TABLE t (a integer); CREATE INDEX c ON t (a);",
  ]) {
    const found = refusals(sql);
    assert.equal(found.length, 1, sql);
    assert.equal(found[0]![0], "DuplicateType", sql);
    assert.match(found[0]![1], /relation "c" already exists/, sql);
  }
  // A shell type is held by a table that exists first, and completed by one that comes after.
  assert.deepEqual(refusals("CREATE TABLE s (a integer); CREATE TYPE s;"), [
    [
      "DuplicateType",
      'CREATE TYPE public.s: type "s" already exists (the name is held by the row type of a table)',
    ],
  ]);
  assert.equal(model("CREATE TYPE s; CREATE TABLE s (a integer);").types, undefined);
  // Sequences and indexes have no row type.
  assert.equal(model("CREATE TYPE s; CREATE SEQUENCE s;").types?.length, 1);
});

test("attributes resolve their types and are unique", () => {
  assert.deepEqual(refusals("CREATE TYPE c AS (a integer, a text);"), [
    ["DuplicateColumn", 'CREATE TYPE public.c: column "a" specified more than once'],
  ]);
  const [[code, message] = []] = refusals("CREATE TYPE c AS (a nothing);");
  assert.equal(code, "UndeclaredType");
  assert.match(message!, /nothing/);
  // Not yet created: a type is not a member of itself.
  assert.equal(refusals("CREATE TYPE c AS (a c);")[0]![0], "UndeclaredType");
  assert.deepEqual(refusals("CREATE TYPE c AS (a record);"), [
    ["InvalidDataType", 'column "a" has pseudo-type record'],
  ]);
});

test("a shell type is not a complete type", () => {
  for (const [sql, message] of [
    ["CREATE TYPE s; CREATE TABLE t (a s);", 'type "s" is only a shell'],
    ["CREATE TYPE s; CREATE TYPE c AS (a s);", 'type "s" is only a shell'],
    ["CREATE TYPE s; CREATE TABLE t (a s[]);", 'type "s[]" does not exist'],
  ] as const) {
    const found = refusals(sql);
    assert.equal(found.length, 1, sql);
    assert.equal(found[0]![0], "UndeclaredType", sql);
    assert.match(found[0]![1], new RegExp(message.replace("[", "\\[").replace("]", "\\]")), sql);
  }
});

test("a composite or enum type completes the shell type of its name", () => {
  assert.deepEqual(model("CREATE TYPE s; CREATE TYPE s AS (a integer);").types, [
    {
      definition: { "postgresql:attributes": [{ name: "a", type: { name: "integer" } }] },
      identity: { name: "s", schema: "public" },
      kind: "composite",
      name: "s",
    },
  ]);
  const enumerated = model("CREATE TYPE s; CREATE TYPE s AS ENUM ('x');");
  assert.equal(enumerated.types, undefined);
  assert.deepEqual(enumerated.enums, [
    { identity: { name: "s", schema: "public" }, name: "s", values: ["x"] },
  ]);
  // The comment of the shell is the comment of the type that completes it.
  assert.deepEqual(
    model("CREATE TYPE s; COMMENT ON TYPE s IS 'kept'; CREATE TYPE s AS (a integer);").types?.map(
      (item) => [item.kind, item.comment],
    ),
    [["composite", "kept"]],
  );
  assert.equal(
    model("CREATE TYPE s; COMMENT ON TYPE s IS 'kept'; CREATE TYPE s AS ENUM ('x');").enums?.[0]
      ?.comment,
    "kept",
  );
  assert.deepEqual(refusals("CREATE TYPE s; CREATE TYPE s;"), [
    ["DuplicateType", 'CREATE TYPE public.s: type "s" already exists'],
  ]);
});

test("DROP TYPE drops composite and shell types", () => {
  assert.equal(model("CREATE TYPE c AS (a integer); DROP TYPE c;").types, undefined);
  assert.equal(model("CREATE TYPE s; DROP TYPE s;").types, undefined);
  assert.deepEqual(
    model(
      "CREATE TYPE a AS (x integer); CREATE TYPE b AS (y a); CREATE TYPE k AS (z integer); DROP TYPE b, a;",
    ).types?.map((item) => item.name),
    ["k"],
  );
  // The list is read before anything is dropped, and a name can be written twice.
  assert.equal(model("CREATE TYPE c AS (a integer); DROP TYPE c, c;").types, undefined);
  assert.equal(model("DROP TYPE IF EXISTS nothing, other;").tables.length, 0);
  assert.equal(
    model("CREATE TYPE c AS (a integer); DROP TYPE IF EXISTS c; DROP TYPE IF EXISTS c;").types,
    undefined,
  );
  assert.equal(refusals("DROP TYPE nothing;")[0]![0], "UndeclaredType");
  assert.equal(
    refusals("CREATE TYPE c AS (a integer); DROP TYPE c, nothing;")[0]![0],
    "UndeclaredType",
  );
});

test("DROP TYPE is refused while a column, an attribute or a function uses the type", () => {
  for (const [use, message] of [
    ["CREATE TABLE t (a c)", /column a of table public\.t depends on type public\.c/],
    ["CREATE TABLE t (a c[])", /column a of table public\.t depends on type public\.c/],
    ["CREATE TYPE d AS (b c)", /column b of composite type public\.d depends on type public\.c/],
    [
      "CREATE FUNCTION f(c) RETURNS integer LANGUAGE sql AS ''",
      /function public\.f depends on type public\.c/,
    ],
    ["CREATE FUNCTION f() RETURNS c LANGUAGE sql AS ''", /function public\.f depends/],
    ["CREATE TABLE t (a boolean DEFAULT (NULL::c IS NULL))", /column a of table public\.t depends/],
  ] as const) {
    const found = refusals(`CREATE TYPE c AS (a integer);\n${use};\nDROP TYPE c;`);
    assert.deepEqual(
      found.map(([code]) => code),
      ["DependentObject"],
      use,
    );
    assert.match(found[0]![1], message, use);
  }
  // The type and its user go together.
  assert.equal(
    model("CREATE TYPE c AS (a integer); CREATE TYPE d AS (b c); DROP TYPE d, c;").types,
    undefined,
  );
});

test("DROP TYPE … CASCADE drops the dependents the model knows", () => {
  const database = model(`
    CREATE TYPE c AS (a integer);
    CREATE TYPE d AS (b c, e integer);
    CREATE TABLE t (x c, y integer, z c[]);
    CREATE VIEW v AS SELECT x, y FROM t;
    CREATE FUNCTION f(c) RETURNS integer LANGUAGE sql AS 'select 1';
    CREATE FUNCTION g(integer) RETURNS integer LANGUAGE sql AS 'select 1';
    DROP TYPE c CASCADE;
  `);
  assert.deepEqual(
    database.tables[0]!.columns.map((column) => column.name),
    ["y"],
  );
  assert.equal(database.views, undefined);
  assert.deepEqual(
    database.functions!.map((item) => item.name),
    ["g"],
  );
  assert.deepEqual(
    database.types!.map((item) => [item.name, item.definition]),
    [["d", { "postgresql:attributes": [{ name: "e", type: { name: "integer" } }] }]],
  );
});

test("DROP TYPE … CASCADE refuses what the model cannot drop with it", () => {
  const [[code, message] = []] = refusals(
    "CREATE TYPE c AS (a integer); CREATE TABLE t (a boolean DEFAULT (NULL::c IS NULL)); DROP TYPE c CASCADE;",
  );
  assert.equal(code, "DependentObject");
  assert.match(message!, /does not drop it in this model/);
  // PostgreSQL leaves a table without columns; the model has none.
  assert.equal(
    refusals("CREATE TYPE c AS (a integer); CREATE TABLE t (x c); DROP TYPE c CASCADE;")[0]![0],
    "IncompatibleChange",
  );
});

test("ADD VALUE on a composite type names what it is", () => {
  assert.deepEqual(refusals("CREATE TYPE c AS (a integer); ALTER TYPE c ADD VALUE 'x';"), [
    ["WrongObjectKind", "ALTER TYPE public.c: c is not an enum (it is a composite type)"],
  ]);
});

test("extraction writes the types to the types part", () => {
  const database = model(`
    CREATE TYPE c AS (a integer);
    CREATE TYPE s;
    COMMENT ON TYPE c IS 'composite';
    CREATE TABLE t (x c);
  `);
  const parts = Effect.runSync(schemaParts(database));
  const types = parts.find((part) => part.path.join("/") === "2-types")!;
  assert.match(types.sql, /CREATE TYPE public\.c AS \(a INTEGER\);/);
  assert.match(types.sql, /CREATE TYPE public\.s;/);
  assert.match(types.sql, /COMMENT ON TYPE public\.c IS 'composite';/);
  assert.equal(parts.length, 2);
});
