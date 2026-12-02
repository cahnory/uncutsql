// Carried enum renames and `NewEnumValueUsed` (ADR 0028 Decision 4). Native execution of the
// renames lives in `tests/native/migrations.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { MigrationDecision } from "@uncutsql/core";

import { MigrationPlanError } from "../src/index.ts";
import { downMigration, modelOf, script, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const lowered = (beforeSql: string, afterSql: string, resolutions?: Resolutions) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  return Effect.runSync(
    Effect.result(script(upMigration(before, after, resolutions), before, after)),
  );
};

/** The statements of a script, without the envelope and warnings. */
const statements = (text: string): readonly string[] =>
  text
    .split(/(?<=;)\n/)
    .filter(
      (item) => item !== "" && item !== "BEGIN;" && item !== "COMMIT;" && !item.startsWith("--"),
    );

const statementsOf = (
  beforeSql: string,
  afterSql: string,
  resolutions?: Resolutions,
): readonly string[] => {
  const result = lowered(beforeSql, afterSql, resolutions);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
  return statements(result.success);
};

const rename = (target: string): MigrationDecision["resolution"] => ({ action: "rename", target });

const touch =
  "CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';";

/** Every kind of dependent of an enum, naming the type `type` and its first label `open`. */
const dependents = (type: string, open: string) => `
  CREATE TYPE ${type} AS ENUM ('${open}', 'done');
  ${touch}
  CREATE TABLE t (
    id integer,
    s ${type} DEFAULT '${open}',
    many ${type}[] DEFAULT '{${open},done}',
    other ${type}[] DEFAULT ARRAY['${open}'::${type}],
    x text CHECK (x <> ('${open}'::${type})::text),
    g text GENERATED ALWAYS AS (('${open}'::${type} = '${open}'::${type})::text) STORED,
    CHECK (s IN ('${open}', 'done'))
  );
  CREATE INDEX t_open ON t (id) WHERE s = '${open}';
  CREATE VIEW v AS SELECT id, s FROM t WHERE s = '${open}';
  CREATE VIEW w AS SELECT id FROM v WHERE s <> '${open}';
  CREATE TRIGGER tr BEFORE UPDATE ON t FOR EACH ROW WHEN (new.s = '${open}')
    EXECUTE FUNCTION touch();
  CREATE FUNCTION f(a ${type}, b ${type} DEFAULT '${open}'::${type}) RETURNS ${type}
    LANGUAGE plpgsql AS 'BEGIN RETURN a; END';
  CREATE FUNCTION g() RETURNS SETOF ${type} LANGUAGE plpgsql AS 'BEGIN RETURN; END';
`;

test("objects equal modulo a value rename are unchanged, with the down plan", () => {
  const before = dependents("status", "open");
  const after = dependents("status", "new");
  const resolutions = { "public.status.open": rename("new") };
  assert.deepEqual(statementsOf(before, after, resolutions), [
    "ALTER TYPE public.status RENAME VALUE 'open' TO 'new';",
  ]);
  const down = downMigration(upMigration(modelOf(before), modelOf(after), resolutions));
  assert.ok(typeof down !== "string", String(down));
  assert.deepEqual(statements(Effect.runSync(script(down, modelOf(after), modelOf(before)))), [
    "ALTER TYPE public.status RENAME VALUE 'new' TO 'open';",
  ]);
});

test("objects equal modulo a type rename are unchanged, functions included", () => {
  assert.deepEqual(
    statementsOf(dependents("status", "open"), dependents("state", "new"), {
      "public.status": rename("state"),
      "public.status.open": rename("new"),
    }),
    [
      "ALTER TYPE public.status RENAME TO state;",
      "ALTER TYPE public.state RENAME VALUE 'open' TO 'new';",
    ],
  );
});

test("a function of a renamed type with a new body is replaced in place", () => {
  const sql = (type: string, body: number) => `CREATE TYPE ${type} AS ENUM ('a');
    CREATE FUNCTION f(s ${type}) RETURNS integer LANGUAGE sql AS 'SELECT ${body}';`;
  const lines = statementsOf(sql("status", 1), sql("state", 2), {
    "public.status": rename("state"),
  });
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.match(lines[1]!, /^CREATE OR REPLACE FUNCTION public\.f\(s public\.state\)/);
});

test("a function of a renamed type that cannot be replaced is dropped under the new name", () => {
  const sql = (type: string, result: string) => `CREATE TYPE ${type} AS ENUM ('a');
    CREATE FUNCTION f(s ${type}) RETURNS ${result} LANGUAGE sql AS 'SELECT 1';`;
  const lines = statementsOf(sql("status", "integer"), sql("state", "bigint"), {
    "public.status": rename("state"),
  });
  assert.equal(lines[1], "DROP FUNCTION public.f(public.state) RESTRICT;");
});

const message = (object: string) =>
  `value 'archived' added to public.status cannot be used in the same migration (${object}): PostgreSQL requires the new value to be committed first. Generate and apply a migration that adds the value, then a second one that uses it`;

const grown = (rest: string) => `CREATE TYPE status AS ENUM ('open', 'archived'); ${rest}`;
const base = (rest: string) => `CREATE TYPE status AS ENUM ('open'); ${rest}`;
const ticket = "CREATE TABLE public.ticket (id integer, status status);";

const refusals: readonly (readonly [
  name: string,
  before: string,
  after: string,
  object: string,
])[] = [
  [
    "a changed default",
    ticket,
    "CREATE TABLE public.ticket (id integer, status status DEFAULT 'archived');",
    "default of public.ticket.status",
  ],
  [
    "the default of a created table",
    "",
    "CREATE TABLE ticket (status status[] DEFAULT '{open,archived}');",
    "default of public.ticket.status",
  ],
  [
    "the default of an added column",
    ticket,
    "CREATE TABLE ticket (id integer, status status, s status DEFAULT 'archived');",
    "default of public.ticket.s",
  ],
  [
    "an added CHECK",
    ticket,
    "CREATE TABLE ticket (id integer, status status, CHECK (status <> 'archived'));",
    "CHECK constraint ticket_status_check of public.ticket",
  ],
  [
    "a CHECK of an added column",
    ticket,
    "CREATE TABLE ticket (id integer, status status, s status CHECK (s <> 'archived'));",
    "CHECK constraint ticket_s_check of public.ticket",
  ],
  [
    "an index predicate",
    ticket,
    `${ticket} CREATE INDEX i ON ticket (id) WHERE status = 'archived';`,
    "index public.i",
  ],
  [
    "an index expression of a created table",
    "",
    `${ticket} CREATE INDEX i ON ticket ((status = 'archived'));`,
    "index public.i",
  ],
  [
    "a view",
    ticket,
    `${ticket} CREATE VIEW v AS SELECT id FROM ticket WHERE status = 'archived';`,
    "view public.v",
  ],
  [
    "a trigger WHEN",
    `${ticket} ${touch}`,
    `${ticket} ${touch} CREATE TRIGGER tr BEFORE UPDATE ON ticket FOR EACH ROW
       WHEN (new.status = 'archived') EXECUTE FUNCTION touch();`,
    "WHEN condition of trigger tr on public.ticket",
  ],
  [
    "an argument default",
    "",
    "CREATE FUNCTION f(s status DEFAULT 'archived'::status) RETURNS integer LANGUAGE sql AS 'SELECT 1';",
    "argument default of function public.f(status)",
  ],
];

for (const [name, before, after, object] of refusals) {
  test(`NewEnumValueUsed: ${name}`, () => {
    const result = lowered(base(before), grown(after));
    assert.ok(Result.isFailure(result), "lowers");
    assert.ok(result.failure instanceof MigrationPlanError, result.failure.message);
    assert.deepEqual(
      result.failure.diagnostics.map((item) => [item.code, item.message]),
      [["NewEnumValueUsed", message(object)]],
    );
  });
}

test("labels of a new enum, existing labels and renamed labels stay usable", () => {
  const table = (type: string, label: string) =>
    `CREATE TABLE t (s status DEFAULT '${label}', k ${type} DEFAULT '${label}');`;
  assert.equal(statementsOf("", `${base("")} ${table("status", "open")}`).length, 2);
  // An existing label, while another is added.
  assert.equal(statementsOf(base(""), grown(table("status", "open"))).length, 2);
  // A renamed label, while another is added.
  const lines = statementsOf(
    base(""),
    `CREATE TYPE status AS ENUM ('new', 'archived'); ${table("status", "new")}`,
    { "public.status.open": rename("new") },
  );
  assert.equal(lines.length, 3, lines.join("\n"));
});

test("an unchanged dependent and a function body do not use an added label", () => {
  const body =
    "CREATE FUNCTION f() RETURNS status LANGUAGE sql AS $$ SELECT 'archived'::public.status $$;";
  assert.equal(statementsOf(base(ticket), grown(`${ticket} ${body}`)).length, 2);
});
