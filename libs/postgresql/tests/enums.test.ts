// ADR 0028 Decisions 1 and 3: the enum model. Canonical and lowering still refuse enums (Decision 2).
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseEnum, DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  lowerMigration,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { dataTypeLabel, fromDataType, toDataType } from "../src/model/data-type.ts";
import type { EnumDataType } from "../src/model/data-type.ts";
import { resolveTableColumns } from "../src/semantic/columns.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const model = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));
const write = (value: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(value), (statements) => schemaDocument.encode(statements)),
  );

/** A model with the lists that the canonical output reorders sorted by identity. */
const byKey = (value: DatabaseSchema): DatabaseSchema => {
  const sorted = <T>(list: readonly T[] | undefined): readonly T[] | undefined =>
    list?.toSorted((left, right) => (JSON.stringify(left) < JSON.stringify(right) ? -1 : 1));
  const { enums, externals, functions } = value;
  return JSON.parse(
    JSON.stringify({
      ...value,
      enums: sorted(enums),
      externals: externals && {
        ...externals,
        enums: sorted(externals.enums),
        functions: sorted(externals.functions),
        tables: sorted(externals.tables),
      },
      functions: sorted(functions),
    }),
  ) as DatabaseSchema;
};

const diagnostics = (sql: string): SchemaDiffError["diagnostics"] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} is refused`);
  return result.failure.diagnostics;
};

/** The one diagnostic of `sql`, as `[code, schema.name, column]`, with its message. */
const refused = (
  sql: string,
  expected: readonly [string, string, string?],
  ...parts: readonly (RegExp | string)[]
): void => {
  const found = diagnostics(sql);
  assert.equal(found.length, 1, JSON.stringify(found));
  const [{ code, column, message, table }] = found as [(typeof found)[number]];
  assert.deepEqual(
    [code, `${table.schema}.${table.name}`, column],
    [...expected, undefined].slice(0, 3),
  );
  for (const part of parts) {
    if (typeof part === "string") {
      assert.ok(message.includes(part), message);
    } else {
      assert.match(message, part);
    }
  }
};

const labels = (sql: string): readonly string[] => model(sql).enums![0]!.values;

const reference = (name: string, schemaName = "public", dimensions?: number): EnumDataType => ({
  kind: "enum",
  name,
  schema: schemaName,
  ...(dimensions === undefined ? {} : { dimensions }),
});

test("CREATE TYPE and DECLARE EXTERNAL TYPE become enums and external enums", () => {
  const value = model(
    "CREATE TYPE status AS ENUM ('a', 'b'); DECLARE EXTERNAL TYPE auth.level AS ENUM ()",
  );
  assert.deepEqual(value.enums, [
    { identity: { name: "status", schema: "public" }, name: "status", values: ["a", "b"] },
  ]);
  assert.deepEqual(value.externals, {
    enums: [{ identity: { name: "level", schema: "auth" }, name: "level", values: [] }],
  });
});

test("columns, casts, signatures and external columns hold enum references", () => {
  const value = model(`DECLARE EXTERNAL TYPE auth.level AS ENUM ('x');
    DECLARE EXTERNAL TABLE auth.t (a auth.level);
    CREATE TYPE s AS ENUM ('a');
    CREATE TABLE t (a s DEFAULT 'a'::s, b public.s[3][], c text DEFAULT CAST('{a}' AS s[])::text);
    CREATE FUNCTION f(x s[][], OUT y auth.level) LANGUAGE sql AS ''`);
  const columns = value.tables[0]!.columns!;
  assert.deepEqual(columns[0]!.dataType, reference("s"));
  assert.deepEqual(columns[1]!.dataType, reference("s", "public", 2));
  assert.deepEqual(
    (columns[0]!.constraints![0]!.properties["expression"] as { type: unknown }).type,
    reference("s"),
  );
  assert.match(JSON.stringify(columns[2]!.constraints), /"kind":"enum","name":"s"/);
  assert.deepEqual(value.externals!.tables![0]!.columns![0]!.dataType, reference("level", "auth"));
  assert.deepEqual(value.functions![0]!.signature, [reference("s", "public", 1)]);
  assert.deepEqual(value.functions![0]!.definition["returns"], {
    type: reference("level", "auth"),
  });
});

test("enums named like special, serial and regclass names stay enums", () => {
  const value = model(`CREATE SCHEMA s;
    CREATE TYPE s.serial AS ENUM ('a'); CREATE TYPE s.trigger AS ENUM ();
    CREATE TYPE s.regclass AS ENUM ('r');
    CREATE TABLE t (a s.serial, b s.regclass DEFAULT 'r'::s.regclass);
    CREATE FUNCTION f(x s.trigger) RETURNS s.trigger LANGUAGE sql IMMUTABLE AS '';
    CREATE TABLE u (a s.trigger DEFAULT f(NULL))`);
  assert.deepEqual(value.tables[0]!.columns![0]!.dataType, reference("serial", "s"));
  assert.equal(value.sequences, undefined);
  assert.deepEqual(model(write(value)), byKey(value));
});

test("ADD VALUE folds where PostgreSQL inserts the label", () => {
  const base = "CREATE TYPE s AS ENUM ('b', 'd'); ";
  assert.deepEqual(labels(`${base}ALTER TYPE s ADD VALUE 'e'`), ["b", "d", "e"]);
  assert.deepEqual(labels(`${base}ALTER TYPE public.s ADD VALUE 'a' BEFORE 'b'`), ["a", "b", "d"]);
  assert.deepEqual(labels(`${base}ALTER TYPE s ADD VALUE 'c' AFTER 'b'`), ["b", "c", "d"]);
  assert.deepEqual(
    labels(`${base}ALTER TYPE s ADD VALUE 'f'; ALTER TYPE s ADD VALUE 'e' BEFORE 'f';
      ALTER TYPE s ADD VALUE 'g' AFTER 'f'`),
    ["b", "d", "e", "f", "g"],
  );
  assert.deepEqual(labels("CREATE TYPE s AS ENUM (); ALTER TYPE s ADD VALUE 'a'"), ["a"]);
  const sql = "CREATE TYPE s AS ENUM ('a');\nALTER TYPE s ADD VALUE 'b';";
  assert.equal(Effect.runSync(schemaDocument.encode(parse(sql))), sql);
});

test("ADD VALUE refusals", () => {
  refused(
    "ALTER TYPE s ADD VALUE 'a'; CREATE TYPE s AS ENUM ()",
    ["UndeclaredType", "public.s"],
    "public.s is declared later",
  );
  refused("ALTER TYPE s ADD VALUE 'a'", ["UndeclaredType", "public.s"], "no earlier CREATE TYPE");
  refused(
    "DECLARE EXTERNAL TYPE auth.s AS ENUM (); ALTER TYPE auth.s ADD VALUE 'a'",
    ["UndeclaredType", "auth.s"],
    "targets an external type",
  );
  refused("CREATE TYPE s AS ENUM ('a'); ALTER TYPE s ADD VALUE 'a'", [
    "DuplicateEnumValue",
    "public.s",
  ]);
  refused("CREATE TYPE s AS ENUM (); ALTER TYPE s ADD VALUE 'a'; ALTER TYPE s ADD VALUE 'a'", [
    "DuplicateEnumValue",
    "public.s",
  ]);
  for (const position of ["BEFORE", "AFTER"]) {
    refused(
      `CREATE TYPE s AS ENUM ('a'); ALTER TYPE s ADD VALUE 'b' ${position} 'A'`,
      ["UnknownEnumValue", "public.s"],
      `${position} "A", which is not a label`,
    );
  }
});

test("UndeclaredType names the type and its hint", () => {
  refused(
    "CREATE TABLE t (a s)",
    ["UndeclaredType", "public.t", "a"],
    "Type public.s is not declared",
  );
  refused(
    "CREATE TABLE t (a s); CREATE TYPE s AS ENUM ()",
    ["UndeclaredType", "public.t", "a"],
    "is declared later",
  );
  refused(
    `CREATE TYPE st AS ENUM (); CREATE TABLE t (a "ST")`,
    ["UndeclaredType", "public.t", "a"],
    "public.st differs only in case",
  );
  refused(
    "CREATE TABLE t (a auth.level)",
    ["UndeclaredType", "public.t", "a"],
    "declare objects that another tool owns with DECLARE EXTERNAL",
  );
  refused(
    "CREATE TABLE t (a text DEFAULT 'x'::mood)",
    ["UndeclaredType", "public.t", "a"],
    "public.mood",
  );
  refused("CREATE FUNCTION f(a mood) RETURNS void LANGUAGE sql AS ''", [
    "UndeclaredType",
    "public.f",
  ]);
  refused("DECLARE EXTERNAL FUNCTION auth.g() RETURNS auth.level", ["UndeclaredType", "auth.g"]);
});

test("DuplicateType: a second declaration, a relation and a catalog type", () => {
  refused(
    "CREATE TYPE s AS ENUM (); CREATE TYPE public.s AS ENUM ()",
    ["DuplicateType", "public.s"],
    "declared twice",
  );
  for (const [relation, what] of [
    ["CREATE TABLE s ()", "a table"],
    ["CREATE VIEW s AS SELECT 1 AS a", "a view"],
    ["CREATE MATERIALIZED VIEW s AS SELECT 1 AS a", "a materialized view"],
  ] as const) {
    for (const sql of [
      `CREATE TYPE s AS ENUM (); ${relation}`,
      `${relation}; CREATE TYPE s AS ENUM ()`,
    ]) {
      refused(sql, ["DuplicateType", "public.s"], what);
    }
  }
  refused(
    "CREATE EXTENSION citext; CREATE TYPE public.citext AS ENUM ()",
    ["DuplicateType", "public.citext"],
    "extension citext",
  );
  model("CREATE SCHEMA s; CREATE EXTENSION citext; CREATE TYPE s.citext AS ENUM ()");
  model("CREATE SCHEMA s; CREATE TABLE s.t (); CREATE TYPE t AS ENUM ()");
});

test("ShadowedTypeName, for unqualified names only", () => {
  for (const name of ["text", "int4", "_text", "inet"]) {
    refused(`CREATE TYPE ${name} AS ENUM ()`, ["ShadowedTypeName", `public.${name}`]);
  }
  model("CREATE TYPE public.text AS ENUM (); CREATE TABLE t (a public.text, b text)");
});

test("labels and names: DuplicateEnumValue, InvalidEnumValue and NameTooLong", () => {
  const long = "x".repeat(64);
  // The codec refuses these at parse time; a built AST reaches the model.
  const built = (labelsOf: readonly string[], name = "s") => {
    const result = Effect.runSync(
      Effect.result(toDatabaseSchema([{ _tag: "CreateEnumType", labels: labelsOf, name }])),
    );
    assert.ok(Result.isFailure(result));
    return result.failure.diagnostics.map((item) => item.code);
  };
  assert.deepEqual(built(["a", "a"]), ["DuplicateEnumValue"]);
  assert.deepEqual(built([long]), ["InvalidEnumValue"]);
  assert.deepEqual(built([], long), ["NameTooLong"]);
  refused(`CREATE TYPE ${long} AS ENUM ()`, ["NameTooLong", `public.${long}`]);
});

test("external enums are qualified and live in unmanaged schemas", () => {
  refused("DECLARE EXTERNAL TYPE public.s AS ENUM ()", ["ExternalInManagedNamespace", "public.s"]);
  refused("CREATE TYPE s.t AS ENUM ()", ["UndeclaredNamespace", "s.t"], "DECLARE EXTERNAL");
});

test("enum references round-trip through fromDataType and toDataType", () => {
  for (const value of [reference("s"), reference("Mixed Type", "My App", 2)]) {
    const type = Result.getOrThrow(fromDataType(value));
    assert.deepEqual(Result.getOrThrow(toDataType(type)), value);
  }
  assert.equal(dataTypeLabel(reference("status", "public", 1)), "public.status[]");
  assert.equal(dataTypeLabel(reference("status", "app", 2)), "app.status[][]");
  for (const value of [
    { kind: "enum", name: "s" },
    { ...reference("s"), modifiers: [1] },
    { ...reference("s"), dimensions: 0 },
  ]) {
    assert.ok(Result.isFailure(fromDataType(value)));
  }
});

const fixtures = new URL("./fixtures/schema/valid-enums/", import.meta.url);
const files = globSync("*.sql", { cwd: fixtures }).filter((file) => !file.endsWith(".setup.sql"));

test("the enum fixtures round-trip through the canonical output", () => {
  assert.equal(files.length, 2);
  for (const file of files) {
    const value = model(readFileSync(new URL(file, fixtures), "utf8"));
    const restored = JSON.parse(JSON.stringify(value)) as DatabaseSchema;
    const text = write(restored);
    const again = model(text);
    assert.deepEqual(byKey(again), byKey(value), file);
    assert.equal(write(again), text, file);
    assert.equal(Effect.runSync(schemaDocument.encode(parse(text))), text, file);
  }
});

test("canonical output: qualified, ordered by key, before sequences, functions and tables", () => {
  const text = write(
    model(`CREATE SCHEMA app; DECLARE EXTERNAL TYPE auth.z AS ENUM ('q');
      CREATE TYPE z AS ENUM ('b'); CREATE TYPE app."Role" AS ENUM ();
      ALTER TYPE z ADD VALUE 'a' BEFORE 'b';
      CREATE SEQUENCE n; CREATE TABLE t (a z, b app."Role"[], c auth.z)`),
  );
  assert.deepEqual(
    text.split(/;\n+/).map((line) => line.split("\n")[0]),
    [
      "CREATE SCHEMA app",
      `CREATE TYPE app."Role" AS ENUM ()`,
      "CREATE TYPE public.z AS ENUM ('a', 'b')",
      "DECLARE EXTERNAL TYPE auth.z AS ENUM ('q')",
      "CREATE SEQUENCE public.n AS BIGINT",
      "CREATE TABLE public.t (",
    ],
  );
  assert.match(text, /a public\.z,\s+b app\."Role"\[\],\s+c auth\.z/);
});

test("fromDatabaseSchema refuses references to undeclared enums and malformed enums", () => {
  const value = model("CREATE TYPE s AS ENUM ('a'); CREATE TABLE t (a s)");
  const { enums, ...without } = value;
  for (const broken of [
    without,
    { ...value, enums: [{ ...enums![0]!, values: ["a", "a"] }] },
    { ...value, enums: [{ ...enums![0]!, values: [1] }] },
    { ...value, enums: [{ ...enums![0]!, identity: { name: "s", schema: "gone" } }] },
  ] as unknown as DatabaseSchema[]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(fromDatabaseSchema(broken)))));
  }
});

test("enum columns are opaque to the semantic resolver until PGA-04-10", () => {
  const value = model("CREATE TYPE s AS ENUM ('a'); CREATE TABLE t (a s NOT NULL DEFAULT 'a'::s)");
  const { columns, diagnostics: found } = resolveTableColumns(value.tables[0]!, []);
  assert.deepEqual(
    found.map((item) => item.code),
    ["postgresql.type.opaque"],
  );
  assert.deepEqual(columns[0]!.insert.omission, { status: "known", value: "allowed" });
});

const status: DatabaseEnum = {
  identity: { name: "status", schema: "auth" },
  name: "status",
  values: ["a"],
};
const empty = Effect.runSync(toDatabaseSchema([]));

for (const [label, enumModel] of [
  ["Enum auth.status", { ...empty, enums: [status] }],
  ["External enum auth.status", { ...empty, externals: { enums: [status] } }],
] as const satisfies readonly (readonly [string, DatabaseSchema])[]) {
  const refusal = `${label} cannot be written: PostgreSQL enum types are not supported yet`;

  test(`canonicalDatabaseSchema refuses: ${label}`, () => {
    const result = Effect.runSync(
      Effect.result<unknown, Error, never>(canonicalDatabaseSchema(enumModel)),
    );
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure.message, `UnsupportedEnum: ${refusal}`);
  });

  test(`lowerMigration refuses either model: ${label}`, () => {
    for (const [before, after] of [
      [empty, enumModel],
      [enumModel, empty],
      [enumModel, enumModel],
    ] as const) {
      const result = Effect.runSync(
        Effect.result(lowerMigration({ procedures: [] }, before, after)),
      );
      assert.ok(Result.isFailure(result));
      const error = result.failure as Error & { diagnostics?: { code: string; message: string }[] };
      assert.deepEqual(
        error.diagnostics?.map((item) => [item.code, item.message]),
        [["UnsupportedEnum", `${refusal}; remove the enum`]],
      );
    }
  });
}
