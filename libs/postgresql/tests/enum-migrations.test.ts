// Enum migrations of ADR 0028 Decision 4: phases 2d and 9c, label positions, refusals and down
// plans. Native execution of the same plans lives in `tests/native/migrations.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { mergeMigrationDecisions, prepareMigrationDecisions } from "@uncutsql/core";
import type { DatabaseMigration, DatabaseSchema, MigrationDecision } from "@uncutsql/core";

import { canonicalDatabaseSchema, dialect, MigrationPlanError } from "../src/index.ts";
import { downMigration, modelOf, script, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

/** The statements of a script, without the envelope and warnings. */
const statements = (text: string): readonly string[] =>
  text
    .split(/(?<=;)\n/)
    .filter(
      (item) => item !== "" && item !== "BEGIN;" && item !== "COMMIT;" && !item.startsWith("--"),
    );

const lower = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(Effect.result(script(migration, before, after)));

const statementsOf = (
  beforeSql: string,
  afterSql: string,
  resolutions?: Resolutions,
): readonly string[] => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  return statements(Effect.runSync(script(upMigration(before, after, resolutions), before, after)));
};

/** The down script of the up migration between two documents. */
const downOf = (beforeSql: string, afterSql: string, resolutions?: Resolutions) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const down = downMigration(upMigration(before, after, resolutions));
  assert.ok(typeof down !== "string", String(down));
  return lower(down, after, before);
};

const downStatements = (
  beforeSql: string,
  afterSql: string,
  resolutions?: Resolutions,
): readonly string[] => {
  const result = downOf(beforeSql, afterSql, resolutions);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
  return statements(result.success);
};

const rename = (target: string): MigrationDecision["resolution"] => ({ action: "rename", target });
const drop: MigrationDecision["resolution"] = { action: "drop" };

const status = (...labels: readonly string[]) =>
  `CREATE TYPE status AS ENUM (${labels.map((label) => `'${label}'`).join(", ")});`;

test("enum type-change questions use the exact label domain after accepted renames", () => {
  const failure = "type_change_failure";
  const loss = "type_change_loss";
  for (const [source, oldLabel, newLabel, target, questions] of [
    ["text", "a", "a", "destination", [failure]],
    ["varchar(1)", "a", "a", "destination", [failure]],
    ["char", "a", "a", "destination", [failure]],
    ["status", "a", "a", "destination", []],
    ["status", "a", "A", "destination", [failure]],
    ["status", "a", "a ", "destination", [failure]],
    ["status", "A", "a", "destination", []],
    ["status", "a", "too_long", "varchar(1)", [loss]],
    ["status", "a", "é", "varchar(1)", []],
    ["status", "a", "a ", "char(2)", [loss]],
    ["status", "a", "a ", "varchar(2)", []],
    ["status", "a", "a ", "text", []],
  ] as const) {
    for (const dimensions of ["", "[][]"]) {
      const document = (label: string, type: string) =>
        modelOf(
          `${status(label)} CREATE TYPE destination AS ENUM ('a'); CREATE TABLE t (v ${type}${dimensions});`,
        );
      const before = document(oldLabel, source);
      const after = document(newLabel, target);
      const fresh = Effect.runSync(prepareMigrationDecisions(before, after, dialect.typeChange));
      const review =
        oldLabel === newLabel
          ? fresh
          : Effect.runSync(
              mergeMigrationDecisions(
                fresh,
                {
                  ...fresh,
                  decisions: fresh.decisions.map((item) => ({
                    ...item,
                    resolution: rename(newLabel),
                  })),
                },
                dialect.typeChange,
              ),
            );
      assert.deepEqual(
        review.decisions.flatMap((item) =>
          "kind" in item && item.kind.startsWith("type_change_") ? [item.kind] : [],
        ),
        questions,
        `${source}${dimensions} (${JSON.stringify(newLabel)}) to ${target}${dimensions}`,
      );
    }
  }
});

test("enum fallback validates exact target labels, shape and enum CHECK ordering", () => {
  const before = modelOf("CREATE TABLE t (v text)");
  for (const [type, literal, error] of [
    ["status", "x ", undefined],
    ["status", "x", /does not fit/],
    ["status", "X ", /does not fit/],
    ["status CHECK (v > 'x ')", "a", undefined],
    ["status CHECK (v > 'a')", "x ", /CHECK/],
    [
      "status[][]",
      [
        ["x ", null],
        ["a", "a"],
      ],
      undefined,
    ],
    [
      "status[][]",
      [
        ["x", null],
        ["a", "a"],
      ],
      /does not fit/,
    ],
    ["status[][]", [["x "], ["a", "a"]], /does not fit/],
  ] as const) {
    const after = modelOf(`${status("x ", "a")} CREATE TABLE t (v ${type})`);
    const reason = dialect.typeChange.validateFallback(
      {
        after: { column: after.tables[0]!.columns[0]!, schema: after, table: after.tables[0]! },
        before: { column: before.tables[0]!.columns[0]!, schema: before, table: before.tables[0]! },
      },
      literal,
    );
    if (error) {
      assert.match(reason!, error);
    } else {
      assert.equal(reason, undefined);
    }
  }
});

const wayForward =
  "PostgreSQL cannot remove or reorder the values of public.status. Declare the wanted values under a new type name: the migration creates it, converts the columns through text (rows holding a removed value make it fail), and drops public.status. A later migration can rename the new type back.";

const assertRefused = (
  result: ReturnType<typeof lower>,
  code: "UnsupportedEnumValueOrder" | "UnsupportedEnumValueRemoval",
) => {
  assert.ok(Result.isFailure(result), "lowers");
  assert.ok(result.failure instanceof MigrationPlanError, result.failure.message);
  assert.deepEqual(result.failure.diagnostics, [
    { code, message: wayForward, table: { name: "status", schema: "public" } },
  ]);
};

const refusal = (beforeSql: string, afterSql: string, resolutions?: Resolutions) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  return lower(upMigration(before, after, resolutions), before, after);
};

test("created and dropped enums, with their reversal", () => {
  const sql =
    "CREATE SCHEMA app; CREATE TYPE app.mood AS ENUM ('it''s', 'b'); CREATE TYPE e AS ENUM ();";
  const created = [
    "CREATE SCHEMA app;",
    "CREATE TYPE app.mood AS ENUM ('it''s', 'b');",
    "CREATE TYPE public.e AS ENUM ();",
  ];
  const dropped = ["DROP TYPE app.mood;", "DROP TYPE public.e;", "DROP SCHEMA app;"];
  const resolutions = { app: drop };
  assert.deepEqual(statementsOf("", sql), created);
  assert.deepEqual(statementsOf(sql, "", resolutions), dropped);
  assert.deepEqual(downStatements("", sql), dropped);
  assert.deepEqual(downStatements(sql, "", resolutions), created);
});

test("a renamed type and renamed labels, with their reversal", () => {
  const before = status("open", "done");
  const after = "CREATE TYPE state AS ENUM ('new', 'done');";
  const resolutions = { "public.status": rename("state"), "public.status.open": rename("new") };
  assert.deepEqual(statementsOf(before, after, resolutions), [
    "ALTER TYPE public.status RENAME TO state;",
    "ALTER TYPE public.state RENAME VALUE 'open' TO 'new';",
  ]);
  assert.deepEqual(downStatements(before, after, resolutions), [
    "ALTER TYPE public.state RENAME TO status;",
    "ALTER TYPE public.status RENAME VALUE 'new' TO 'open';",
  ]);
});

test("added labels are appended or written BEFORE the next label that exists", () => {
  assert.deepEqual(statementsOf(status("a"), status("a", "b")), [
    "ALTER TYPE public.status ADD VALUE 'b';",
  ]);
  assert.deepEqual(statementsOf(status("a"), status("z", "a")), [
    "ALTER TYPE public.status ADD VALUE 'z' BEFORE 'a';",
  ]);
  assert.deepEqual(statementsOf(status("a", "d"), status("z", "a", "b", "c", "d", "e", "f")), [
    "ALTER TYPE public.status ADD VALUE 'z' BEFORE 'a';",
    "ALTER TYPE public.status ADD VALUE 'b' BEFORE 'd';",
    "ALTER TYPE public.status ADD VALUE 'c' BEFORE 'd';",
    "ALTER TYPE public.status ADD VALUE 'e';",
    "ALTER TYPE public.status ADD VALUE 'f';",
  ]);
  assert.deepEqual(statementsOf(status(), status("a", "b")), [
    "ALTER TYPE public.status ADD VALUE 'a';",
    "ALTER TYPE public.status ADD VALUE 'b';",
  ]);
});

test("positions name labels as they are once renamed", () => {
  assert.deepEqual(
    statementsOf(status("a", "c"), status("a", "b", "d"), { "public.status.c": rename("d") }),
    [
      "ALTER TYPE public.status RENAME VALUE 'c' TO 'd';",
      "ALTER TYPE public.status ADD VALUE 'b' BEFORE 'd';",
    ],
  );
});

test("phase 2d: renames, creates and added values after triggers, before everything else", () => {
  const touch =
    "CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';";
  const lines = statementsOf(
    `CREATE TYPE old AS ENUM ('x'); ${status("a")} ${touch} CREATE TABLE t (a integer);
     CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION touch();
     CREATE VIEW v AS SELECT a FROM t;`,
    `CREATE TYPE renamed AS ENUM ('y'); ${status("a", "b")} CREATE TYPE z AS ENUM ('1');
     CREATE TYPE c AS ENUM ('2'); ${touch} CREATE TABLE t (a integer);
     CREATE FUNCTION f(s status) RETURNS integer LANGUAGE sql AS 'SELECT 1';
     CREATE TABLE u (k c NOT NULL DEFAULT '2'::c, many z[] DEFAULT ARRAY['1'::z]);`,
    { "public.old": rename("renamed"), "public.old.x": rename("y") },
  );
  assert.deepEqual(
    lines.map((line) => line.split(" ").slice(0, 3).join(" ")),
    [
      "DROP TRIGGER tr",
      "ALTER TYPE public.old",
      "ALTER TYPE public.renamed",
      "CREATE TYPE public.c",
      "CREATE TYPE public.z",
      "ALTER TYPE public.status",
      "DROP VIEW public.v;",
      "CREATE FUNCTION public.f(s",
      "CREATE TABLE public.u",
    ],
    lines.join("\n"),
  );
  assert.match(lines.at(-1)!, /DEFAULT CAST\('2' AS public\.c\)|DEFAULT '2'::public\.c/);
});

test("phase 9c: removed enums are dropped after their dependents, before new tables", () => {
  const lines = statementsOf(
    `${status("a")} CREATE TABLE gone (s status); CREATE TABLE kept (id integer, s status);
     CREATE FUNCTION f(s status) RETURNS integer LANGUAGE sql AS 'SELECT 1';`,
    "CREATE TABLE kept (id integer); CREATE TABLE added (id integer);",
    { "public.gone": drop, "public.kept.s": drop },
  );
  assert.deepEqual(
    lines.map((line) => line.split(" ").slice(0, 2).join(" ")),
    ["DROP TABLE", "ALTER TABLE", "DROP FUNCTION", "DROP TYPE", "CREATE TABLE"],
  );
  assert.equal(lines[3], "DROP TYPE public.status;");
});

test("removed labels are refused with a way forward", () => {
  assertRefused(refusal(status("a", "b"), status("a")), "UnsupportedEnumValueRemoval");
  assertRefused(refusal(status("a", "b"), status("a", "c")), "UnsupportedEnumValueRemoval");
  assertRefused(
    refusal(status("a", "b"), status("a", "c"), { "public.status.b": drop }),
    "UnsupportedEnumValueRemoval",
  );
});

test("reordered labels are refused with a way forward", () => {
  assertRefused(refusal(status("a", "b"), status("b", "a")), "UnsupportedEnumValueOrder");
  assertRefused(refusal(status("a", "b"), status("b", "c", "a")), "UnsupportedEnumValueOrder");
});

test("the down plan of an added label is refused as a removal", () => {
  assertRefused(downOf(status("a"), status("a", "b")), "UnsupportedEnumValueRemoval");
});

test("external enums produce no statement", () => {
  const external = (labels: string) => `DECLARE EXTERNAL TYPE auth.role AS ENUM (${labels});`;
  assert.deepEqual(statementsOf("", external("'a'")), []);
  assert.deepEqual(statementsOf(external("'a', 'b'"), external("'b'")), []);
  assert.deepEqual(statementsOf(external("'a'"), ""), []);
});

test("canonicalDatabaseSchema keeps enums by key, with their labels in order", () => {
  const canonical = Effect.runSync(
    canonicalDatabaseSchema(
      modelOf(
        `CREATE TYPE z AS ENUM ('B', 'a', 'b '); CREATE TYPE a AS ENUM ();
         DECLARE EXTERNAL TYPE auth.role AS ENUM ('x');`,
      ),
    ),
  );
  assert.deepEqual(canonical.enums, [
    { identity: { name: "a", schema: "public" }, name: "a", values: [] },
    { identity: { name: "z", schema: "public" }, name: "z", values: ["B", "a", "b "] },
  ]);
  assert.equal(canonical.externals, undefined);
});

test("an enum owner is replayed, written on creation and changed in place", () => {
  const owned = `${status("a")} ALTER TYPE status OWNER TO bob;`;
  assert.deepEqual(modelOf(owned).enums![0]!.options, { "postgresql:owner": "bob" });
  assert.equal(
    modelOf(`${status("a")} ALTER TYPE status OWNER TO CURRENT_USER;`).enums![0]!.options,
    undefined,
  );
  assert.deepEqual(statementsOf("", owned), [
    "CREATE TYPE public.status AS ENUM ('a');",
    "ALTER TYPE public.status OWNER TO bob;",
  ]);
  assert.deepEqual(statementsOf(status("a"), owned), ["ALTER TYPE public.status OWNER TO bob;"]);
  assert.deepEqual(statementsOf(owned, status("a")), [
    "ALTER TYPE public.status OWNER TO CURRENT_USER;",
  ]);
  assert.deepEqual(statementsOf(owned, `${status("a")} ALTER TYPE status OWNER TO carol;`), [
    "ALTER TYPE public.status OWNER TO carol;",
  ]);
  assert.deepEqual(statementsOf(owned, owned), []);
});
