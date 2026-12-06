// Retyping columns to, from and between enums (ADR 0028 Decision 4). Native execution of the same
// plans lives in `tests/native/migrations.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { lowerMigration, MigrationPlanError } from "../src/index.ts";
import { downMigration, modelOf, script, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const statements = (text: string): readonly string[] =>
  text
    .split(/(?<=;)\n/)
    .filter(
      (item) => item !== "" && item !== "BEGIN;" && item !== "COMMIT;" && !item.startsWith("--"),
    );

const drop = { action: "drop" } as const;
const rename = (target: string) => ({ action: "rename", target }) as const;

const documents = (beforeSql: string, afterSql: string, resolutions?: Resolutions) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const migration = upMigration(before, after, {
    ...resolutions,
    "type_change_failure:public.t.c": { action: "accept_failure" },
    "type_change_loss:public.t.c": { action: "accept_loss" },
  });
  return { after, before, migration };
};

const planned = (beforeSql: string, afterSql: string, resolutions?: Resolutions) => {
  const { after, before, migration } = documents(beforeSql, afterSql, resolutions);
  const lines = statements(Effect.runSync(script(migration, before, after)));
  // These assertions compare the retype and dependent DDL. Guard SQL has its own assertions.
  return {
    lines: lines.filter(
      (line) => !line.startsWith("LOCK TABLE ") && !line.includes('"__uncutsql_drop_guard"'),
    ),
    warnings: Effect.runSync(lowerMigration(migration, before, after)).warnings.map((item) => [
      item.code,
      item.message,
    ]),
  };
};

const refused = (beforeSql: string, afterSql: string, resolutions?: Resolutions) => {
  const { after, before, migration } = documents(beforeSql, afterSql, resolutions);
  const result = Effect.runSync(Effect.result(script(migration, before, after)));
  assert.ok(Result.isFailure(result), "lowers");
  assert.ok(result.failure instanceof MigrationPlanError, result.failure.message);
  return result.failure.diagnostics.map((item) => [item.code, item.message]);
};

const converts = (from: string, to: string, label: string) => [
  "TypeConversion",
  `Changing public.t.c from ${from} to ${to} converts its values through text: the migration fails if a row holds a value that is not a label of ${label}, and the table and its indexes are rewritten under an ACCESS EXCLUSIVE lock.`,
];

const types = "CREATE TYPE s AS ENUM ('a', 'b'); CREATE TYPE s2 AS ENUM ('a', 'c');";

const column = (type: string) => `${types} CREATE TABLE t (id integer, c ${type});`;

test("enum to enum converts through text, scalar and array", () => {
  const { after, before, migration } = documents(column("s"), column("s2"));
  const sql = Effect.runSync(script(migration, before, after));
  assert.match(
    sql,
    /INSERT INTO pg_temp\."__uncutsql_drop_guard".*type_change_failure: public\.t\.c count=/,
  );
  assert.deepEqual(planned(column("s"), column("s2")), {
    lines: ["ALTER TABLE public.t ALTER COLUMN c TYPE public.s2 USING c::TEXT::public.s2;"],
    warnings: [converts("public.s", "public.s2", "public.s2")],
  });
  assert.deepEqual(planned(column("s[]"), column("s2[]")), {
    lines: ["ALTER TABLE public.t ALTER COLUMN c TYPE public.s2[] USING c::TEXT[]::public.s2[];"],
    warnings: [converts("public.s[]", "public.s2[]", "public.s2")],
  });
});

test("text-like to enum converts through text", () => {
  for (const [type, label] of [
    ["text", "text"],
    ["varchar", "character varying"],
    ["varchar(5)", "character varying(5)"],
    ["char(2)", "character(2)"],
  ] as const) {
    assert.deepEqual(planned(column(type), column("s")), {
      lines: ["ALTER TABLE public.t ALTER COLUMN c TYPE public.s USING c::TEXT::public.s;"],
      warnings: [converts(label, "public.s", "public.s")],
    });
  }
  assert.deepEqual(planned(column("text[]"), column("s[]")).lines, [
    "ALTER TABLE public.t ALTER COLUMN c TYPE public.s[] USING c::TEXT[]::public.s[];",
  ]);
});

test("enum to text-like uses an explicit cast", () => {
  assert.deepEqual(planned(column("s"), column("text")), {
    lines: ["ALTER TABLE public.t ALTER COLUMN c TYPE TEXT USING c::TEXT;"],
    warnings: [],
  });
  assert.deepEqual(planned(column("s[]"), column("varchar[]")), {
    lines: [
      "ALTER TABLE public.t ALTER COLUMN c TYPE CHARACTER VARYING[] USING c::CHARACTER VARYING[];",
    ],
    warnings: [],
  });
  assert.deepEqual(planned(column("s"), column("varchar(5)")), {
    lines: [
      "ALTER TABLE public.t ALTER COLUMN c TYPE CHARACTER VARYING(5) USING c::CHARACTER VARYING(5);",
    ],
    warnings: [],
  });
  assert.deepEqual(planned(column("s"), column("char")).warnings, []);
});

test("the default is dropped before the retype and set again", () => {
  assert.deepEqual(planned(column("s DEFAULT 'a'"), column("s2 DEFAULT 'a'")).lines, [
    "ALTER TABLE public.t ALTER COLUMN c DROP DEFAULT;",
    "ALTER TABLE public.t ALTER COLUMN c TYPE public.s2 USING c::TEXT::public.s2;",
    "ALTER TABLE public.t ALTER COLUMN c SET DEFAULT 'a';",
  ]);
  assert.deepEqual(planned(column("s DEFAULT 'a'"), column("text DEFAULT 'a'")).lines, [
    "ALTER TABLE public.t ALTER COLUMN c DROP DEFAULT;",
    "ALTER TABLE public.t ALTER COLUMN c TYPE TEXT USING c::TEXT;",
    "ALTER TABLE public.t ALTER COLUMN c SET DEFAULT 'a';",
  ]);
  assert.deepEqual(planned(column("s DEFAULT 'a'"), column("s2")).lines, [
    "ALTER TABLE public.t ALTER COLUMN c DROP DEFAULT;",
    "ALTER TABLE public.t ALTER COLUMN c TYPE public.s2 USING c::TEXT::public.s2;",
  ]);
  assert.deepEqual(planned(column("s"), column("s2 DEFAULT 'c'")).lines, [
    "ALTER TABLE public.t ALTER COLUMN c TYPE public.s2 USING c::TEXT::public.s2;",
    "ALTER TABLE public.t ALTER COLUMN c SET DEFAULT 'c';",
  ]);
});

const dependents = (type: string) => `${types}
  CREATE TABLE t (
    id integer,
    c ${type},
    CONSTRAINT known CHECK (c <> 'a'),
    CONSTRAINT positive CHECK (id > 0)
  );
  CREATE INDEX t_partial ON t (id) WHERE c = 'a';
  CREATE INDEX t_expression ON t ((c = 'a'));
  CREATE INDEX t_plain ON t (c);
  CREATE VIEW v AS SELECT c FROM t;`;

test("CHECK constraints, predicates and expression indexes that read the column are rebuilt", () => {
  for (const [before, after] of [
    ["s", "s2"],
    ["text", "s"],
    ["s", "text"],
  ] as const) {
    const lines = planned(dependents(before), dependents(after)).lines;
    assert.deepEqual(
      lines.map((line) => line.replace(/ (?:(?:USING|WHERE|CHECK|AS) |\(\().*/s, "")),
      [
        "DROP VIEW public.v;",
        "DROP INDEX public.t_partial;",
        "DROP INDEX public.t_expression;",
        "ALTER TABLE public.t DROP CONSTRAINT known;",
        `ALTER TABLE public.t ALTER COLUMN c TYPE ${after === "text" ? "TEXT" : `public.${after}`}`,
        "ALTER TABLE public.t ADD CONSTRAINT known",
        "CREATE INDEX t_partial ON public.t (id)",
        "CREATE INDEX t_expression ON public.t",
        "CREATE VIEW public.v",
      ],
      lines.join("\n"),
    );
  }
});

test("a renamed column is retyped, and its default dropped under the old name", () => {
  const lines = planned(
    `${types} CREATE TABLE t (c s DEFAULT 'a' CONSTRAINT known CHECK (c <> 'b'));`,
    `${types} CREATE TABLE t (d s2 DEFAULT 'a' CONSTRAINT known CHECK (d <> 'c'));`,
    { "public.t.c": { action: "rename", target: "d" } },
  ).lines;
  assert.deepEqual(lines, [
    "ALTER TABLE public.t DROP CONSTRAINT known;",
    "ALTER TABLE public.t ALTER COLUMN c DROP DEFAULT;",
    "ALTER TABLE public.t RENAME COLUMN c TO d;",
    "ALTER TABLE public.t ALTER COLUMN d TYPE public.s2 USING d::TEXT::public.s2;",
    "ALTER TABLE public.t ALTER COLUMN d SET DEFAULT 'a';",
    "ALTER TABLE public.t ADD CONSTRAINT known CHECK (d <> 'c');",
  ]);
});

test("the way forward of a value removal, and its reversal", () => {
  const before = "CREATE TYPE s AS ENUM ('a', 'b'); CREATE TABLE t (c s);";
  const after = "CREATE TYPE s2 AS ENUM ('a'); CREATE TABLE t (c s2);";
  const resolutions = { "public.s": drop };
  assert.deepEqual(planned(before, after, resolutions).lines, [
    "CREATE TYPE public.s2 AS ENUM ('a');",
    "ALTER TABLE public.t ALTER COLUMN c TYPE public.s2 USING c::TEXT::public.s2;",
    "DROP TYPE public.s;",
  ]);
  // Core refuses a down migration for any changed column type.
  assert.equal(
    downMigration(documents(before, after, resolutions).migration),
    "The up migration changed the type of t.c.",
  );
  // A later migration renames the new type back.
  assert.deepEqual(
    planned(after, before.replace(", 'b'", ""), { "public.s2": rename("s") }).lines,
    ["ALTER TYPE public.s2 RENAME TO s;"],
  );
});

test("other pairs with an enum are unsupported", () => {
  const message = (from: string, to: string) =>
    `Column c of public.t: changing ${from} to ${to} is not supported, because an enum converts only to or from another enum, text, character varying or character; add a new column, copy the data outside uncutsql, then remove the old column`;
  assert.deepEqual(refused(column("integer"), column("s")), [
    ["UnsupportedTypeChange", message("integer", "public.s")],
  ]);
  assert.deepEqual(refused(column("s"), column("boolean")), [
    ["UnsupportedTypeChange", message("public.s", "boolean")],
  ]);
  assert.deepEqual(refused(column("s"), column("s2[]")), [
    [
      "UnsupportedTypeChange",
      "Column c of public.t changes its array dimension count from 0 to 1; add a new column, copy the data outside uncutsql, then remove the old column",
    ],
  ]);
  const generated = (type: string) =>
    `${types} CREATE TABLE t (id integer, c ${type} GENERATED ALWAYS AS (NULL) STORED);`;
  assert.deepEqual(refused(generated("text"), generated("s")), [
    [
      "UnsupportedTypeChange",
      "Column c of public.t is generated, so its type cannot change from text to public.s; add a new generated column at the end of the table, then remove the old column",
    ],
  ]);
});

test("retyping to an enum that gains labels is refused", () => {
  const document = (labels: string, type: string) =>
    `CREATE TYPE s AS ENUM (${labels}); CREATE TABLE t (c ${type});`;
  assert.deepEqual(refused(document("'a'", "text"), document("'a', 'z'", "s")), [
    [
      "NewEnumValueUsed",
      "value 'z' added to public.s cannot be used in the same migration (type change of public.t.c): PostgreSQL requires the new value to be committed first. Generate and apply a migration that adds the value, then a second one that uses it",
    ],
  ]);
  // Leaving a grown enum uses no label.
  assert.deepEqual(planned(document("'a'", "s"), document("'a', 'z'", "text")).lines, [
    "ALTER TYPE public.s ADD VALUE 'z';",
    "ALTER TABLE public.t ALTER COLUMN c TYPE TEXT USING c::TEXT;",
  ]);
});
