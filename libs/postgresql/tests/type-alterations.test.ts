// ADR 0057 Decisions 6.2 and 6.4: what PostgreSQL changes in a kept type is written with its
// `ALTER TYPE` form; the rest is `UnsupportedTypeChange`, naming the type and the property. The
// composite fixtures run natively (`fixtures/migrations-driver-pending/types-attribute*`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { prepareMigrationDecisions } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { lowerMigration } from "../src/migration/lower.ts";
import { MigrationPlanError } from "../src/migration/plan.ts";
import type { Resolutions } from "./workflow.ts";
import { downMigration, modelOf, script, upMigration } from "./workflow.ts";

/** The statements of the up migration, without the transaction. */
const statements = (
  beforeSql: string,
  afterSql: string,
  resolutions?: Resolutions,
): readonly string[] => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  return Effect.runSync(script(upMigration(before, after, resolutions), before, after))
    .split("\n")
    .filter((line) => !line.startsWith("--") && line !== "BEGIN;" && line !== "COMMIT;");
};

const refusals = (beforeSql: string, afterSql: string, resolutions?: Resolutions) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const result = Effect.runSync(
    Effect.result(lowerMigration(upMigration(before, after, resolutions), before, after)),
  );
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  return result.failure.diagnostics.map(({ code, message }) => ({ code, message }));
};

const refused = (property: string, name: string, kind: string, reason = "") => ({
  code: "UnsupportedTypeChange",
  message: `Type public.${name} changes its ${property}${reason}, which PostgreSQL cannot change in place for ${kind} types; drop and create the type, or write the ALTER TYPE by hand`,
});

test("added, dropped and retyped attributes are one ALTER TYPE, CASCADE when a typed table uses the type", () => {
  assert.deepEqual(
    statements(
      "CREATE TYPE pt AS (x integer, y integer, z text)",
      'CREATE TYPE pt AS (x bigint, z text COLLATE "C", w boolean)',
    ),
    [
      'ALTER TYPE public.pt DROP ATTRIBUTE y, ALTER ATTRIBUTE x TYPE BIGINT, ALTER ATTRIBUTE z TYPE TEXT COLLATE "C", ADD ATTRIBUTE w BOOLEAN;',
    ],
  );
  assert.deepEqual(
    statements(
      "CREATE TYPE pt AS (x integer); CREATE TABLE t OF pt",
      "CREATE TYPE pt AS (x integer, y integer); CREATE TABLE t OF pt",
    ),
    ["ALTER TYPE public.pt ADD ATTRIBUTE y INTEGER CASCADE;"],
  );
});

test("an attribute change that a column's type refuses is UnsupportedTypeChange", () => {
  assert.deepEqual(
    refusals(
      "CREATE TYPE pt AS (x integer); CREATE TABLE t (p pt)",
      "CREATE TYPE pt AS (x bigint); CREATE TABLE t (p pt)",
    ),
    [refused("type of attribute x", "pt", "composite", " while column public.t.p uses the type")],
  );
  // A column that holds the type through another type, or an array of it, counts too.
  assert.equal(
    refusals(
      "CREATE TYPE pt AS (x integer); CREATE TYPE o AS (p pt[]); CREATE TABLE t (v o)",
      "CREATE TYPE pt AS (x text); CREATE TYPE o AS (p pt[]); CREATE TABLE t (v o)",
    ).length,
    1,
  );
  // Adding and dropping an attribute is accepted with a column that uses the type.
  assert.deepEqual(
    statements(
      "CREATE TYPE pt AS (x integer, y integer); CREATE TABLE t (p pt)",
      "CREATE TYPE pt AS (x integer, z integer); CREATE TABLE t (p pt)",
    ),
    ["ALTER TYPE public.pt DROP ATTRIBUTE y, ADD ATTRIBUTE z INTEGER;"],
  );
});

test("attributes keep their order: a new one comes last", () => {
  assert.deepEqual(
    refusals(
      "CREATE TYPE pt AS (x integer, y integer)",
      "CREATE TYPE pt AS (y integer, x integer)",
    ),
    [refused("attribute order", "pt", "composite", " (PostgreSQL only appends attributes)")],
  );
  assert.deepEqual(
    refusals("CREATE TYPE pt AS (y integer)", "CREATE TYPE pt AS (x integer, y integer)"),
    [refused("attribute order", "pt", "composite", " (PostgreSQL only appends attributes)")],
  );
});

test("a type's kind cannot change, but a shell can become its composite's twin only by creation", () => {
  assert.deepEqual(refusals("CREATE TYPE s", "CREATE TYPE s AS (x integer)"), [
    refused("kind", "s", "shell", " from shell to composite"),
  ]);
  assert.deepEqual(
    refusals("CREATE TYPE s AS (x integer)", "CREATE TYPE s AS RANGE (SUBTYPE = integer)"),
    [refused("kind", "s", "composite", " from composite to range")],
  );
});

test("a range type's subtype and options cannot change", () => {
  assert.deepEqual(
    refusals(
      "CREATE TYPE r AS RANGE (SUBTYPE = integer)",
      "CREATE TYPE r AS RANGE (SUBTYPE = bigint)",
    ),
    [refused("SUBTYPE", "r", "range")],
  );
  assert.deepEqual(
    refusals(
      "CREATE TYPE r AS RANGE (SUBTYPE = text)",
      'CREATE TYPE r AS RANGE (SUBTYPE = text, COLLATION = "C")',
    ),
    [refused("COLLATION", "r", "range")],
  );
  assert.deepEqual(
    refusals(
      "CREATE TYPE r AS RANGE (SUBTYPE = integer)",
      "CREATE TYPE r AS RANGE (SUBTYPE = integer, MULTIRANGE_TYPE_NAME = rr)",
    ),
    [refused("MULTIRANGE", "r", "range")],
  );
});

test("an owner is written with ALTER TYPE … OWNER TO, and a new type gets it after its creation", () => {
  assert.deepEqual(
    statements(
      "CREATE TYPE pt AS (x integer)",
      "CREATE TYPE pt AS (x integer); ALTER TYPE pt OWNER TO bob",
    ),
    ["ALTER TYPE public.pt OWNER TO bob;"],
  );
  assert.deepEqual(
    statements(
      "CREATE TYPE pt AS (x integer); ALTER TYPE pt OWNER TO bob",
      "CREATE TYPE pt AS (x integer)",
    ),
    ["ALTER TYPE public.pt OWNER TO CURRENT_USER;"],
  );
  assert.deepEqual(statements("", "CREATE TYPE pt AS (x integer); ALTER TYPE pt OWNER TO bob"), [
    "CREATE TYPE public.pt AS (x INTEGER);",
    "ALTER TYPE public.pt OWNER TO bob;",
  ]);
});

test("a comment change on a type is refused until core diffs the comments of types", () => {
  assert.deepEqual(
    refusals(
      "CREATE TYPE pt AS (x integer)",
      "CREATE TYPE pt AS (x integer); COMMENT ON TYPE pt IS 'c'",
    ),
    [refused("comment", "pt", "composite")],
  );
});

const functions = `CREATE TYPE bt;
DECLARE EXTERNAL FUNCTION ext.bt_in(cstring) RETURNS bt;
DECLARE EXTERNAL FUNCTION ext.bt_out(bt) RETURNS cstring;
DECLARE EXTERNAL FUNCTION ext.bt_recv(internal) RETURNS bt;
DECLARE EXTERNAL FUNCTION ext.bt_send(bt) RETURNS bytea;
`;
const base = (options = "") =>
  `${functions}CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out${options});`;

test("the properties that SET accepts on a base type are written with ALTER TYPE … SET", () => {
  assert.deepEqual(statements(base(), base(", SEND = ext.bt_send, RECEIVE = ext.bt_recv")), [
    "ALTER TYPE public.bt SET (RECEIVE = ext.bt_recv, SEND = ext.bt_send);",
  ]);
  assert.deepEqual(statements(base(", SEND = ext.bt_send"), base()), [
    "ALTER TYPE public.bt SET (SEND = NONE);",
  ]);
  assert.deepEqual(statements(base(), base(", STORAGE = main")), [
    "ALTER TYPE public.bt SET (STORAGE = main);",
  ]);
});

test("the properties that SET does not accept on a base type are refused, naming the property", () => {
  assert.deepEqual(refusals(base(), base(", CATEGORY = 'N'")), [refused("CATEGORY", "bt", "base")]);
  assert.deepEqual(
    refusals(base(", INTERNALLENGTH = 4"), base(", INTERNALLENGTH = 4, PASSEDBYVALUE")),
    [refused("PASSEDBYVALUE", "bt", "base")],
  );
  assert.deepEqual(refusals(base(", STORAGE = main"), base()), [
    refused("STORAGE", "bt", "base", " back to PLAIN"),
  ]);
});

test("a shell type that is completed is written as the base type", () => {
  assert.deepEqual(statements(functions, base()), [
    "CREATE TYPE public.bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out);",
  ]);
});

test("a type that moves to another schema is written with ALTER TYPE … SET SCHEMA, after its rename", () => {
  // `diff` pairs types by key, so a move reaches lowering through a rename decision (PGE-08-4-b);
  // the migration is built by hand here.
  const moveOf = (beforeSql: string, afterSql: string) => {
    const before = modelOf(beforeSql);
    const after = modelOf(afterSql);
    const migration = {
      procedures: [
        { _tag: "RenameType" as const, after: after.types![0]!, before: before.types![0]! },
      ],
    };
    return Effect.runSync(script(migration, before, after))
      .split("\n")
      .filter((line) => !line.startsWith("--") && line !== "BEGIN;" && line !== "COMMIT;");
  };
  assert.deepEqual(
    moveOf(
      "CREATE SCHEMA a; CREATE SCHEMA b; CREATE TYPE a.pt AS (x integer)",
      "CREATE SCHEMA a; CREATE SCHEMA b; CREATE TYPE b.pt AS (x integer)",
    ),
    ["ALTER TYPE a.pt SET SCHEMA b;"],
  );
  assert.deepEqual(
    moveOf(
      "CREATE SCHEMA a; CREATE SCHEMA b; CREATE TYPE a.pt AS (x integer)",
      "CREATE SCHEMA a; CREATE SCHEMA b; CREATE TYPE b.q AS (x integer)",
    ),
    ["ALTER TYPE a.pt RENAME TO q;", "ALTER TYPE a.q SET SCHEMA b;"],
  );
});

test("a type rename is written with ALTER TYPE … RENAME TO and its columns follow", () => {
  assert.deepEqual(
    statements(
      "CREATE TYPE pt AS (x integer); CREATE TABLE t (p pt, q pt[])",
      "CREATE TYPE vec AS (x integer); CREATE TABLE t (p vec, q vec[])",
      { "public.pt": { action: "rename", target: "vec" } },
    ),
    ["ALTER TYPE public.pt RENAME TO vec;"],
  );
  // A typed table follows the rename of its type.
  assert.deepEqual(
    statements(
      "CREATE TYPE pt AS (x integer); CREATE TABLE t OF pt",
      "CREATE TYPE vec AS (x integer); CREATE TABLE t OF vec",
      { "public.pt": { action: "rename", target: "vec" } },
    ),
    ["ALTER TYPE public.pt RENAME TO vec;"],
  );
});

test("an answered attribute rename is RENAME ATTRIBUTE, CASCADE with typed tables, and down undoes it", () => {
  const resolutions: Resolutions = { "public.pt.label": { action: "rename", target: "name" } };
  assert.deepEqual(
    statements(
      "CREATE TYPE pt AS (x integer, label text); CREATE TABLE t (p pt)",
      "CREATE TYPE pt AS (x integer, name text); CREATE TABLE t (p pt)",
      resolutions,
    ),
    ["ALTER TYPE public.pt RENAME ATTRIBUTE label TO name;"],
  );
  const [beforeSql, afterSql] = [
    "CREATE TYPE pt AS (x integer, label text); CREATE TABLE t OF pt",
    "CREATE TYPE pt AS (x integer, name text, y integer); CREATE TABLE t OF pt",
  ];
  // A typed table's column is asked about too, and follows the type's answer.
  const typed: Resolutions = { ...resolutions, "public.t.label": resolutions["public.pt.label"]! };
  assert.deepEqual(statements(beforeSql, afterSql, typed), [
    "ALTER TYPE public.pt RENAME ATTRIBUTE label TO name CASCADE;",
    "ALTER TYPE public.pt ADD ATTRIBUTE y INTEGER CASCADE;",
  ]);
  const [before, after] = [modelOf(beforeSql), modelOf(afterSql)];
  const down = downMigration(upMigration(before, after, typed));
  assert.ok(typeof down !== "string");
  assert.deepEqual(
    Effect.runSync(script(down, after, before))
      .split("\n")
      .filter((line) => line.startsWith("ALTER TYPE")),
    [
      "ALTER TYPE public.pt RENAME ATTRIBUTE name TO label CASCADE;",
      "ALTER TYPE public.pt DROP ATTRIBUTE y CASCADE;",
    ],
  );
});

test("a renamed composite type keeps CASCADE and leaves its typed tables' columns to ALTER TYPE", () => {
  const renamed: Resolutions = {
    "public.pt": { action: "rename", target: "vec" },
    "public.pt.label": { action: "rename", target: "name" },
    "public.t.label": { action: "rename", target: "name" },
  };
  assert.deepEqual(
    statements(
      "CREATE TYPE pt AS (x integer, label text); CREATE TABLE t OF pt",
      "CREATE TYPE vec AS (x integer, name text, y integer); CREATE TABLE t OF vec",
      renamed,
    ),
    [
      "ALTER TYPE public.pt RENAME TO vec;",
      "ALTER TYPE public.vec RENAME ATTRIBUTE label TO name CASCADE;",
      "ALTER TYPE public.vec ADD ATTRIBUTE y INTEGER CASCADE;",
    ],
  );
});

test("a renamed type with a retyped attribute is refused while a column holds it", () => {
  assert.deepEqual(
    refusals(
      "CREATE TYPE pt AS (x integer); CREATE TABLE u (p pt)",
      "CREATE TYPE vec AS (x bigint); CREATE TABLE u (p vec)",
      { "public.pt": { action: "rename", target: "vec" } },
    ).map(({ code }) => code),
    ["UnsupportedTypeChange"],
  );
  assert.match(
    refusals(
      "CREATE TYPE pt AS (x integer); CREATE TABLE u (p pt)",
      "CREATE TYPE vec AS (x bigint); CREATE TABLE u (p vec)",
      { "public.pt": { action: "rename", target: "vec" } },
    )[0]!.message,
    /changes its type of attribute x while column public\.u\.p uses the type/,
  );
});

test("a guard answer to a dropped attribute of a renamed type is refused", () => {
  const [beforeSql, afterSql] = [
    "CREATE TYPE pt AS (x integer, label text); CREATE TABLE t (p pt)",
    "CREATE TYPE vec AS (x integer); CREATE TABLE t (p vec)",
  ];
  assert.deepEqual(
    refusals(beforeSql, afterSql, {
      "public.pt": { action: "rename", target: "vec" },
      "type_change_loss:public.t.p": { action: "guard" },
    }).map(({ code }) => code),
    ["UnsupportedTypeChange"],
  );
});

test("dropping an attribute of a type a column uses asks the loss question; only accept_loss is written", () => {
  const [beforeSql, afterSql] = [
    "CREATE TYPE pt AS (x integer, label text); CREATE TABLE t (p pt)",
    "CREATE TYPE pt AS (x integer); CREATE TABLE t (p pt)",
  ];
  const [before, after] = [modelOf(beforeSql), modelOf(afterSql)];
  const asked = Effect.runSync(prepareMigrationDecisions(before, after, dialect.typeChange));
  assert.deepEqual(
    asked.decisions.map((item) => ("kind" in item ? item.kind : "other")),
    ["type_change_loss"],
  );
  const loss = asked.decisions[0]!;
  assert.match(
    loss.question,
    /converting public\.t\.p from public\.pt to public\.pt without pt\.label\?$/,
  );
  assert.deepEqual(
    statements(beforeSql, afterSql, { "type_change_loss:public.t.p": { action: "accept_loss" } }),
    ["ALTER TYPE public.pt DROP ATTRIBUTE label;"],
  );
  // A guard cannot check a dropped attribute, and nothing carries it: both are refused.
  const guarded = upMigration(before, after, {
    "type_change_loss:public.t.p": { action: "guard" },
  });
  const result = Effect.runSync(Effect.result(lowerMigration(guarded, before, after)));
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map(({ code }) => code),
    ["UnsupportedTypeChange"],
  );
  // The other rows of the type, and a type no column holds, ask nothing.
  assert.deepEqual(
    Effect.runSync(
      prepareMigrationDecisions(
        modelOf("CREATE TYPE pt AS (x integer, label text)"),
        modelOf("CREATE TYPE pt AS (x integer)"),
        dialect.typeChange,
      ),
    ).decisions,
    [],
  );
});
