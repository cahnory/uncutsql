// WITHOUT OVERLAPS keys, PERIOD foreign keys and ON DELETE SET NULL | SET DEFAULT (columns) (ADR 0056
// Decision 2.1, PGT-05-6): parse and print, the constraint model, replay, refusals and write-back.
// The native tests check the same forms against the catalog (`tests/native/temporal-keys.ts`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const modelOf = (sql: string): DatabaseSchema => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${String(Result.isFailure(result) && JSON.stringify(result.failure))}`,
  );
  return result.success;
};

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

const flat = (text: string) =>
  text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\( /g, "(")
    .replace(/ \)/g, ")")
    .trim()
    .replace(/;$/, "");

const roundTrip = (sql: string) => {
  const decoded = Effect.runSync(Effect.result(documentCodec.decode(sql)));
  assert.ok(Result.isSuccess(decoded), `${sql} parses`);
  const value = decoded.success;
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(flat(printed), flat(sql));
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
};

const refused = (sql: string) =>
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(sql)))), sql);

const table = (sql: string, name: string) =>
  modelOf(sql).tables.find((item) => item.name === name)!;

/** The SQL the model of `sql` writes back, through JSON as a restored model is. */
const written = (sql: string) =>
  Effect.runSync(
    Effect.flatMap(
      fromDatabaseSchema(JSON.parse(JSON.stringify(modelOf(sql)))),
      documentCodec.encode,
    ),
  );

const gist = "CREATE EXTENSION btree_gist;\n";
const parent = "CREATE TABLE p (a integer, r int4range, PRIMARY KEY (a, r WITHOUT OVERLAPS));\n";

test("WITHOUT OVERLAPS, PERIOD and the ON DELETE column list parse and print", () => {
  roundTrip("CREATE TABLE t (a integer, r int4range, UNIQUE (a, r WITHOUT OVERLAPS))");
  roundTrip("CREATE TABLE t (a integer, r int4range, PRIMARY KEY (a, r WITHOUT OVERLAPS))");
  roundTrip(
    "CREATE TABLE t (a integer, r int4range, b integer, CONSTRAINT x UNIQUE NULLS NOT DISTINCT (a, r WITHOUT OVERLAPS) INCLUDE (b) DEFERRABLE)",
  );
  roundTrip("ALTER TABLE t ADD PRIMARY KEY (a, r WITHOUT OVERLAPS)");
  roundTrip("CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p)");
  roundTrip(
    "CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p (a, PERIOD r))",
  );
  roundTrip(
    "CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES p (a, b) ON DELETE SET NULL (a, b) ON UPDATE CASCADE)",
  );
  roundTrip(
    "CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES p (a, b) ON DELETE SET DEFAULT (b))",
  );
  roundTrip("CREATE TABLE c (a integer REFERENCES p ON DELETE SET NULL (a), b integer)");
  roundTrip("ALTER TABLE c ADD FOREIGN KEY (a, b) REFERENCES p (a, b) ON DELETE SET NULL (a)");
  // PERIOD and WITHOUT OVERLAPS are unreserved key words: they are still column names.
  roundTrip("CREATE TABLE t (period integer, without integer, UNIQUE (period, without))");
  roundTrip(
    "CREATE TABLE c (period integer, r int4range, FOREIGN KEY (period, PERIOD r) REFERENCES p (period, PERIOD r))",
  );
});

test("what PostgreSQL's grammar refuses is refused", () => {
  refused("CREATE TABLE c (r int4range, FOREIGN KEY (PERIOD r) REFERENCES p)");
  refused("CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, r PERIOD) REFERENCES p)");
  refused("CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p (a, r))");
  refused("CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, r) REFERENCES p (a, PERIOD r))");
  refused("CREATE TABLE t (a integer, r int4range, UNIQUE (a, r WITHOUT OVERLAPS, b))");
  refused("CREATE TABLE t (a integer, r int4range, UNIQUE (a WITHOUT OVERLAPS, r))");
  refused("CREATE TABLE t (a integer, r int4range, CHECK (a > 0) WITHOUT OVERLAPS)");
  refused(
    "CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES p ON DELETE SET NULL ())",
  );
  refused(
    "CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES p ON DELETE CASCADE (a))",
  );
  refused(
    "CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES p ON UPDATE SET NULL (a))",
  );
});

test("a key WITHOUT OVERLAPS is modelled with its column, a PERIOD foreign key with period", () => {
  const sql = `${gist}CREATE TABLE p (a integer, r int4range, b integer, PRIMARY KEY (a, r WITHOUT OVERLAPS) INCLUDE (b), UNIQUE (b, r WITHOUT OVERLAPS));
CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p (a, PERIOD r));`;
  const keys = table(sql, "p").constraints;
  assert.deepEqual(keys[0]!.properties["columns"], ["a", "r"]);
  assert.equal(keys[0]!.properties["withoutOverlaps"], "r");
  assert.equal(keys[1]!.properties["withoutOverlaps"], "r");
  const foreign = table(sql, "c").constraints[0]!;
  assert.equal(foreign.properties["period"], true);
  assert.deepEqual(foreign.properties["columns"], ["a", "r"]);
  assert.deepEqual(foreign.properties["referencedColumns"], ["a", "r"]);
  // A plain key has neither.
  assert.equal(
    table("CREATE TABLE t (a integer, UNIQUE (a))", "t").constraints[0]!.properties[
      "withoutOverlaps"
    ],
    undefined,
  );
});

test("ON DELETE SET NULL (columns) is modelled and written back", () => {
  const sql = `CREATE TABLE p (a integer, b integer, PRIMARY KEY (a, b));
CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES p (a, b) ON DELETE SET NULL (b));`;
  const foreign = table(sql, "c").constraints[0]!;
  assert.equal(foreign.properties["onDelete"], "SET NULL");
  assert.deepEqual(foreign.properties["onDeleteColumns"], ["b"]);
  assert.ok(written(sql).includes("ON DELETE SET NULL (b)"));
});

test("the models write back inline and through a rename", () => {
  const sql = `${gist}${parent}CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p);
ALTER TABLE p RENAME COLUMN r TO during;
ALTER TABLE c RENAME COLUMN r TO during;`;
  const text = written(sql);
  assert.match(text, /PRIMARY KEY \(a, during WITHOUT OVERLAPS\)/);
  assert.match(text, /FOREIGN KEY \(a, PERIOD during\) REFERENCES public\.p\n/);
  assert.equal(table(sql, "p").constraints[0]!.properties["withoutOverlaps"], "during");
});

test("replay refuses what PostgreSQL 18 refuses", () => {
  const single = diagnostics("CREATE TABLE t (r int4range, UNIQUE (r WITHOUT OVERLAPS))");
  assert.deepEqual(single, [
    "IncompatibleChange: table public.t: constraint using WITHOUT OVERLAPS needs at least two columns",
  ]);
  assert.deepEqual(
    diagnostics(`${gist}CREATE TABLE t (a integer, r integer, UNIQUE (a, r WITHOUT OVERLAPS))`),
    [
      'IncompatibleChange: table public.t: column "r" in WITHOUT OVERLAPS is not a range or multirange type',
    ],
  );
  assert.deepEqual(
    diagnostics("CREATE TABLE t (a integer, r int4range, UNIQUE (a, r WITHOUT OVERLAPS))"),
    [
      'UndeclaredOperatorClass: table public.t: data type integer has no default operator class for access method "gist"',
    ],
  );
  assert.deepEqual(
    diagnostics(
      "CREATE TABLE t (a integer, r int4range);\nALTER TABLE t ADD PRIMARY KEY (a, r WITHOUT OVERLAPS)",
    ),
    [
      'UndeclaredOperatorClass: ALTER TABLE public.t: data type integer has no default operator class for access method "gist"',
    ],
  );
  assert.deepEqual(
    diagnostics(`${gist}CREATE TABLE t (a text[], r int4range, UNIQUE (a, r WITHOUT OVERLAPS))`),
    [
      'UndeclaredOperatorClass: table public.t: data type text[] has no default operator class for access method "gist"',
    ],
  );
  // Range and multirange columns need no extension; scalar types of btree_gist do.
  modelOf("CREATE TABLE t (r int4range, s int8multirange, UNIQUE (r, s WITHOUT OVERLAPS))");
  modelOf(
    `${gist}CREATE TABLE t (a text, b uuid, r daterange, PRIMARY KEY (a, b, r WITHOUT OVERLAPS))`,
  );
});

test("replay refuses PERIOD foreign keys PostgreSQL 18 refuses", () => {
  const child = (clause: string, extra = "") =>
    `${gist}${parent}${extra}CREATE TABLE c (a integer, r int4range, FOREIGN KEY ${clause});`;
  modelOf(child("(a, PERIOD r) REFERENCES p"));
  modelOf(
    child("(a, PERIOD r) REFERENCES p (a, PERIOD r) ON DELETE NO ACTION ON UPDATE NO ACTION"),
  );
  assert.deepEqual(diagnostics(child("(a, r) REFERENCES p")), [
    "IncompatibleChange: Table public.c: foreign key uses PERIOD on the referenced table but not the referencing table",
  ]);
  assert.deepEqual(diagnostics(child("(a, r) REFERENCES p (a, r)")), [
    "IncompatibleChange: Table public.c: foreign key must use PERIOD when referencing a primary key using WITHOUT OVERLAPS",
  ]);
  for (const action of ["CASCADE", "SET NULL", "SET NULL (a)", "SET DEFAULT", "RESTRICT"]) {
    assert.deepEqual(diagnostics(child(`(a, PERIOD r) REFERENCES p ON DELETE ${action}`)), [
      "IncompatibleChange: Table public.c: unsupported ON DELETE action for foreign key constraint using PERIOD",
    ]);
  }
  for (const action of ["CASCADE", "RESTRICT", "SET NULL", "SET DEFAULT"]) {
    assert.deepEqual(diagnostics(child(`(a, PERIOD r) REFERENCES p ON UPDATE ${action}`)), [
      "IncompatibleChange: Table public.c: unsupported ON UPDATE action for foreign key constraint using PERIOD",
    ]);
  }
  // The referenced key is not WITHOUT OVERLAPS.
  assert.deepEqual(
    diagnostics(
      `${gist}CREATE TABLE p (a integer, r int4range, PRIMARY KEY (a, r));\nCREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p (a, PERIOD r));`,
    ),
    [
      'MissingReferencedKey: Table public.c: there is no unique constraint matching given keys for referenced table "p"',
    ],
  );
  assert.deepEqual(
    diagnostics(
      `${gist}CREATE TABLE p (a integer, r int4range, PRIMARY KEY (a, r));\nCREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p);`,
    ),
    ["IncompatibleChange: Table public.c: could not identify an overlaps operator for foreign key"],
  );
  // The same refusals in ALTER TABLE.
  assert.deepEqual(
    diagnostics(
      `${gist}${parent}CREATE TABLE c (a integer, r int4range);\nALTER TABLE c ADD FOREIGN KEY (a, PERIOD r) REFERENCES p ON DELETE CASCADE;`,
    ),
    [
      "IncompatibleChange: ALTER TABLE public.c ADD FOREIGN KEY: unsupported ON DELETE action for foreign key constraint using PERIOD",
    ],
  );
  assert.deepEqual(
    diagnostics(
      `${gist}${parent}CREATE TABLE c (a integer, r int4range);\nALTER TABLE c ADD FOREIGN KEY (a, r) REFERENCES p (a, r);`,
    ),
    [
      "IncompatibleChange: ALTER TABLE public.c ADD FOREIGN KEY: foreign key must use PERIOD when referencing a primary key using WITHOUT OVERLAPS",
    ],
  );
});

test("the column list of ON DELETE SET is a subset of the foreign key's columns", () => {
  const keyed = "CREATE TABLE p (a integer, b integer, PRIMARY KEY (a, b));\n";
  assert.deepEqual(
    diagnostics(
      `${keyed}CREATE TABLE c (a integer, b integer, z integer, FOREIGN KEY (a, b) REFERENCES p ON DELETE SET NULL (z));`,
    ),
    [
      'IncompatibleChange: table public.c: column "z" referenced in ON DELETE SET action must be part of foreign key',
    ],
  );
  assert.deepEqual(
    diagnostics(
      `${keyed}CREATE TABLE c (a integer REFERENCES p (a) ON DELETE SET NULL (b), b integer);`,
    ),
    [
      'IncompatibleChange: Column a: column "b" referenced in ON DELETE SET action must be part of foreign key',
    ],
  );
  assert.deepEqual(
    diagnostics(
      `${keyed}CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES p ON DELETE SET NULL (nope));`,
    ),
    [
      'UndeclaredColumn: table public.c: column "nope" referenced in foreign key constraint does not exist',
    ],
  );
  assert.deepEqual(
    diagnostics(
      `${keyed}CREATE TABLE c (a integer, b integer, z integer);\nALTER TABLE c ADD FOREIGN KEY (a, b) REFERENCES p ON DELETE SET NULL (z);`,
    ),
    [
      'IncompatibleChange: ALTER TABLE public.c ADD FOREIGN KEY: column "z" referenced in ON DELETE SET action must be part of foreign key',
    ],
  );
  assert.ok(
    modelOf(
      `${keyed}CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES p ON DELETE SET NULL (b, b));`,
    ),
  );
});

test("a rename follows the column list of ON DELETE SET and the key's period column", () => {
  const sql = `CREATE TABLE p (a integer, b integer, PRIMARY KEY (a, b));
CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES p ON DELETE SET DEFAULT (b));
ALTER TABLE c RENAME COLUMN b TO z;`;
  assert.deepEqual(table(sql, "c").constraints[0]!.properties["onDeleteColumns"], ["z"]);
});
