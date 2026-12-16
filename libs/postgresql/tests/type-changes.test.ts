// `DROP TYPE`, `ALTER TYPE … RENAME TO` and `RENAME VALUE` (ADR 0036 slice S5-3): round trips,
// application in source order and each precondition failure with its statement.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffStructures } from "@uncutsql/core";
import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { modelOf } from "./workflow.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

const model = (sql: string): DatabaseSchema => Effect.runSync(dialect.toDatabaseSchema(parse(sql)));

const diagnosticsOf = (sql: string): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} maps to a model`);
  return (result.failure as { readonly diagnostics: readonly DiffDiagnostic[] }).diagnostics;
};

const equal = (script: string, declared: string) => {
  const diff = Effect.runSync(diffStructures(dialect, model(declared), model(script)));
  assert.deepEqual(diff.changes, [], script);
};

const lines = (statements: readonly string[]) =>
  statements.map((statement) => `${statement};\n`).join("");

test("DROP TYPE and the ALTER TYPE renames round-trip", () => {
  const source = [
    "DROP TYPE s",
    'DROP TYPE app."S"',
    "ALTER TYPE s RENAME TO t",
    'ALTER TYPE app."S" RENAME TO "T"',
    "ALTER TYPE s RENAME VALUE 'a' TO 'b'",
    "ALTER TYPE app.s RENAME VALUE 'it''s' TO ''",
  ]
    .map((statement) => `${statement};`)
    .join("\n");
  const ast = parse(source);
  const written = Effect.runSync(dialect.format(ast));
  assert.equal(written, source);
  assert.deepEqual(parse(written), ast);
});

/** A schema that uses the type `name` and its label `label` in every typed position. */
const using = (name: string, label: string) =>
  lines([
    `CREATE TABLE t (a ${name} DEFAULT '${label}', b ${name}[] DEFAULT '{${label}}'::${name}[],
      c text, CONSTRAINT ck CHECK (a <> '${label}'), CHECK (c::${name} <> '${label}'::${name}))`,
    `CREATE INDEX i ON t ((c::${name})) WHERE a = '${label}'`,
    `CREATE VIEW v AS SELECT a, '${label}'::${name} AS d FROM t WHERE a = '${label}'`,
    `CREATE FUNCTION f(x ${name} DEFAULT '${label}'::${name}) RETURNS ${name} LANGUAGE sql IMMUTABLE AS ''`,
    "CREATE FUNCTION g() RETURNS trigger LANGUAGE plpgsql AS ''",
    `CREATE TRIGGER x BEFORE UPDATE ON t FOR EACH ROW WHEN (new.a = '${label}') EXECUTE FUNCTION g()`,
  ]);

const comments = (name: string) =>
  lines([`COMMENT ON TYPE ${name} IS 'type'`, `COMMENT ON FUNCTION f(${name}) IS 'function'`]);

const declared = (name: string, labels: string) => `CREATE TYPE ${name} AS ENUM (${labels});\n`;

test("RENAME TO renames the type in everything that uses it", () => {
  equal(
    `${declared("s", "'p', 'q'")}${using("s", "p")}${comments("s")}ALTER TYPE s RENAME TO u;`,
    `${declared("u", "'p', 'q'")}${using("u", "p")}${comments("u")}`,
  );
});

test("RENAME VALUE renames the label in place and in every enum literal", () => {
  equal(
    `${declared("s", "'p', 'q'")}${using("s", "p")}ALTER TYPE s RENAME VALUE 'p' TO 'r';`,
    `${declared("s", "'r', 'q'")}${using("s", "r")}`,
  );
});

test("a repeated declaration still compares equal after a rename", () => {
  const view = (name: string) =>
    `CREATE MATERIALIZED VIEW IF NOT EXISTS v AS SELECT 'p'::${name} AS d`;
  const fn = (name: string) =>
    `CREATE OR REPLACE FUNCTION f(x ${name} DEFAULT 'p'::${name}) RETURNS int LANGUAGE sql AS ''`;
  equal(
    lines([
      "CREATE TYPE s AS ENUM ('p')",
      view("s"),
      fn("s"),
      "ALTER TYPE s RENAME TO u",
      view("u"),
      fn("u"),
    ]),
    lines(["CREATE TYPE u AS ENUM ('p')", view("u"), fn("u")]),
  );
});

test("the names a drop or a rename frees can be declared again", () => {
  equal(
    lines([
      "CREATE TYPE s AS ENUM ('a')",
      "ALTER TYPE s RENAME TO u",
      "CREATE TYPE s AS ENUM ('b')",
      "DROP TYPE s",
      "CREATE TABLE s (a u)",
    ]),
    lines(["CREATE TYPE u AS ENUM ('a')", "CREATE TABLE s (a u)"]),
  );
});

test("the replacement pattern that removes a value replays", () => {
  equal(
    lines([
      "CREATE TYPE s AS ENUM ('a', 'b')",
      "CREATE TABLE t (c s)",
      "CREATE TYPE s_new AS ENUM ('a')",
      "ALTER TABLE t ALTER COLUMN c TYPE s_new USING c::text::s_new",
      "DROP TYPE s",
    ]),
    lines(["CREATE TYPE s_new AS ENUM ('a')", "CREATE TABLE t (c s_new)"]),
  );
});

test("DROP TYPE is refused while anything uses the type", () => {
  const uses: readonly (readonly [string, RegExp])[] = [
    ["CREATE TABLE t (a s)", /column a of table public\.t depends on type public\.s/],
    ["CREATE TABLE t (a s[])", /column a of table public\.t/],
    ["CREATE TABLE t (a text CHECK (a::s IS NOT NULL))", /column a of table public\.t/],
    ["CREATE TABLE t (a text, CHECK (a::s IS NOT NULL))", /a constraint of table public\.t/],
    ["CREATE TABLE t (a text); CREATE INDEX i ON t ((a::s))", /index public\.i depends/],
    ["CREATE VIEW v AS SELECT 'a'::s AS c", /view public\.v depends/],
    [
      "CREATE FUNCTION f(s) RETURNS int LANGUAGE sql AS ''",
      /function public\.f depends on type public\.s/,
    ],
    ["CREATE FUNCTION f() RETURNS s LANGUAGE sql AS ''", /function public\.f depends/],
    ["DECLARE EXTERNAL TABLE auth.u (a public.s)", /external table auth\.u depends/],
    [
      `CREATE TABLE t (a text); CREATE FUNCTION g() RETURNS trigger LANGUAGE plpgsql AS '';
        CREATE TRIGGER x BEFORE UPDATE ON t FOR EACH ROW WHEN (new.a::s IS NULL) EXECUTE FUNCTION g()`,
      /trigger x on public\.t depends/,
    ],
  ];
  for (const [use, message] of uses) {
    const found = diagnosticsOf(`CREATE TYPE s AS ENUM ('a');\n${use};\nDROP TYPE s;`);
    assert.deepEqual(
      found.map((item) => item.code),
      ["DependentObject"],
      use,
    );
    assert.match(found[0]!.message, message, use);
  }
});

const setup = lines([
  "CREATE TYPE s AS ENUM ('a', 'b')",
  "CREATE TYPE o AS ENUM ()",
  "CREATE TABLE t (c integer)",
  "CREATE VIEW v AS SELECT 1 AS a",
  "DECLARE EXTERNAL TYPE auth.e AS ENUM ()",
]);

test("each precondition failure has its code, statement and message", () => {
  const cases: readonly (readonly [string, string, RegExp])[] = [
    ["DROP TYPE nope", "UndeclaredType", /^DROP TYPE public\.nope: type public\.nope is not/],
    ["DROP TYPE auth.e", "UndeclaredType", /targets an external type/],
    ["ALTER TYPE nope RENAME TO x", "UndeclaredType", /^ALTER TYPE public\.nope/],
    ["ALTER TYPE nope RENAME VALUE 'a' TO 'x'", "UndeclaredType", /^ALTER TYPE public\.nope/],
    ["ALTER TYPE s RENAME TO o", "DuplicateType", /RENAME TO o: the name is taken by a type/],
    ["ALTER TYPE s RENAME TO s", "DuplicateType", /taken by a type/],
    ["ALTER TYPE s RENAME TO t", "DuplicateType", /row type of a table/],
    ["ALTER TYPE s RENAME TO v", "DuplicateType", /row type of a view/],
    [`ALTER TYPE s RENAME TO ${"x".repeat(64)}`, "NameTooLong", /longer than 63 bytes/],
    ["ALTER TYPE s RENAME VALUE 'z' TO 'x'", "UnknownEnumValue", /"z" is not a label/],
    ["ALTER TYPE s RENAME VALUE 'a' TO 'b'", "DuplicateEnumValue", /already has label "b"/],
    ["ALTER TYPE s RENAME VALUE 'a' TO 'a'", "DuplicateEnumValue", /already has label "a"/],
  ];
  for (const [statement, code, message] of cases) {
    const found = diagnosticsOf(`${setup}${statement};`);
    assert.deepEqual(
      found.map((item) => item.code),
      [code],
      statement,
    );
    assert.match(found[0]!.message, message, statement);
    assert.equal(found[0]!.statement, 5, statement);
  }
});

test("a dropped or renamed type is not declared afterwards", () => {
  for (const change of ["DROP TYPE s", "ALTER TYPE s RENAME TO u"]) {
    const found = diagnosticsOf(`CREATE TYPE s AS ENUM ();\n${change};\nCREATE TABLE t (a s);`);
    assert.deepEqual(
      found.map((item) => item.code),
      ["UndeclaredType"],
      change,
    );
    assert.match(found[0]!.message, /an earlier statement dropped or renamed it/, change);
  }
});

test("the old label is unknown after RENAME VALUE", () => {
  const found = diagnosticsOf(
    "CREATE TYPE s AS ENUM ('a'); ALTER TYPE s RENAME VALUE 'a' TO 'b'; CREATE TABLE t (c s DEFAULT 'a');",
  );
  assert.deepEqual(
    found.map((item) => item.code),
    ["UnknownEnumValue"],
  );
});

test("a fallback is checked against BETWEEN SYMMETRIC as PostgreSQL evaluates it", () => {
  const before = modelOf("CREATE TABLE t (n text)");
  const validate = (check: string, literal: number) => {
    const after = modelOf(`CREATE TABLE t (n integer CHECK (${check}))`);
    return dialect.typeChange.validateFallback(
      {
        after: { column: after.tables[0]!.columns[0]!, schema: after, table: after.tables[0]! },
        before: { column: before.tables[0]!.columns[0]!, schema: before, table: before.tables[0]! },
      },
      literal,
    );
  };
  assert.equal(validate("n BETWEEN SYMMETRIC 10 AND 1", 5), undefined);
  assert.equal(
    validate("n NOT BETWEEN SYMMETRIC 10 AND 1", 5),
    "The fallback literal violates a CHECK constraint.",
  );
  assert.equal(
    validate("n BETWEEN 10 AND 1", 5),
    "The fallback literal violates a CHECK constraint.",
  );
});
