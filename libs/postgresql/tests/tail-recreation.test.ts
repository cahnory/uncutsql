// The tail re-creation of downs (ADR 0047 Decision 6). Native execution is in
// `native/expand-fill-contract.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { checkDataFlows, diffStructures, planDatabaseMigration } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { attachments, authored, reverseRetype, tailCases } from "./fixtures/tail-cases.ts";
import type { TailCase } from "./fixtures/tail-cases.ts";
import { downMigration, modelOf, script, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

type Down = Pick<TailCase, "after" | "before" | "resolutions">;

const downPlan = ({ after, before, resolutions }: Down) => {
  const up = upMigration(modelOf(before), modelOf(after), resolutions);
  const down = downMigration(up);
  assert.ok(typeof down !== "string", String(down));
  return { down, up };
};

const downOf = (item: Down & Pick<TailCase, "acceptsDrops">) =>
  Effect.runSync(
    script(authored(item, downPlan(item).down), modelOf(item.after), modelOf(item.before)),
  );

const upOf = ({ after, before, resolutions }: Down) =>
  Effect.runSync(
    script(
      upMigration(modelOf(before), modelOf(after), resolutions),
      modelOf(before),
      modelOf(after),
    ),
  );

const filled = (draft: string, fill: string) =>
  draft.replace("-- Contract", `${fill}\n-- Contract`);

const statements = (sql: string) =>
  sql.split("\n").filter((line) => !line.startsWith("-- WARNING"));

for (const item of tailCases) {
  test(`the filled down replays to the parent: ${item.name}`, () => {
    const text = [item.before, filled(upOf(item), item.fill), filled(downOf(item), item.downFill)];
    const replayed = Effect.runSync(
      dialect.toDatabaseSchema(
        dialect.combineSchemas!(text.map((sql) => Effect.runSync(dialect.parse(sql)))),
      ),
    );
    const diff = Effect.runSync(diffStructures(dialect, replayed, modelOf(item.before)));
    assert.deepEqual(planDatabaseMigration(diff).procedures, []);
    const order = (schema: typeof replayed) =>
      schema.tables.map((table) => [table.name, table.columns.map((column) => column.name)]);
    assert.deepEqual(order(replayed).toSorted(), order(modelOf(item.before)).toSorted());
  });

  test(`the checks on the net flow accept the filled down: ${item.name}`, () => {
    const documents = [
      item.before,
      filled(upOf(item), item.fill),
      filled(downOf(item), item.downFill),
    ].map((sql) => Effect.runSync(dialect.parse(sql)));
    const flows = Effect.runSync(dialect.toDataFlow!(dialect.combineSchemas!(documents)));
    const schema = Effect.runSync(
      dialect.toDatabaseSchema(dialect.combineSchemas!(documents.slice(0, 2))),
    );
    const result = checkDataFlows({
      after: modelOf(item.before),
      answers: item.downRenames ?? [],
      before: flows.filter((flow) => flow.document !== 2),
      flows: flows.filter((flow) => flow.document === 2),
      schema,
      typeChange: dialect.typeChange,
    });
    assert.deepEqual(result.refusals, []);
  });
}

test("a column re-created in the middle re-creates the tail", () => {
  assert.deepEqual(
    statements(
      downOf({
        after: "CREATE TABLE t (id integer, v text NOT NULL, UNIQUE (v));",
        before: "CREATE TABLE t (id integer, gone text, v text NOT NULL, UNIQUE (v));",
        resolutions: { "public.t.gone": { action: "migrate" } },
      }),
    ),
    [
      "BEGIN;",
      "-- Expand",
      "ALTER TABLE public.t RENAME COLUMN v TO __uncutsql_old_v;",
      "ALTER TABLE public.t ADD COLUMN gone TEXT;",
      "ALTER TABLE public.t ADD COLUMN v TEXT GENERATED ALWAYS AS (__uncutsql_old_v) STORED;",
      "ALTER TABLE public.t ALTER COLUMN v DROP EXPRESSION;",
      "-- Fill: write the data step here.",
      "-- public.t.gone is re-created empty.",
      "-- Contract",
      "ALTER TABLE public.t DROP CONSTRAINT t_v_key;",
      "ALTER TABLE public.t ALTER COLUMN __uncutsql_old_v DROP NOT NULL;",
      "ALTER TABLE public.t ADD CONSTRAINT t_v_key UNIQUE (v);",
      "ALTER TABLE public.t ALTER COLUMN v SET NOT NULL;",
      "ALTER TABLE public.t DROP COLUMN __uncutsql_old_v;",
      "COMMIT;",
    ],
  );
});

test("a retype in the middle is filled by the author, the columns after it are copied", () => {
  const down = downOf(reverseRetype);
  assert.match(
    down,
    /ADD COLUMN total NUMERIC;\nALTER TABLE public\.orders ADD COLUMN note TEXT /i,
  );
  assert.match(down, /^-- public\.orders\.__uncutsql_old_total still holds the old values\.$/m);
  assert.doesNotMatch(down, /re-created empty|SET total/);
});

test("a re-created enum label rebuilds the type instead of adding the value", () => {
  assert.deepEqual(
    statements(
      downOf({
        after: "CREATE TYPE mood AS ENUM ('ok'); CREATE TABLE people (mood mood);",
        before: "CREATE TYPE mood AS ENUM ('ok', 'it''s'); CREATE TABLE people (mood mood);",
        resolutions: { "public.mood.it's": { action: "migrate" } },
      }),
    ),
    [
      "BEGIN;",
      "-- Expand",
      "ALTER TYPE public.mood RENAME TO __uncutsql_old_mood;",
      "CREATE TYPE public.mood AS ENUM ('ok', 'it''s');",
      "ALTER TABLE public.people RENAME COLUMN mood TO __uncutsql_old_mood;",
      "ALTER TABLE public.people ADD COLUMN mood public.mood;",
      "-- Fill: write the data step here.",
      "-- public.mood value 'it''s' is re-created empty.",
      "-- public.people.__uncutsql_old_mood still holds the old values.",
      "-- Contract",
      "ALTER TABLE public.people DROP COLUMN __uncutsql_old_mood;",
      "DROP TYPE public.__uncutsql_old_mood;",
      "COMMIT;",
    ],
  );
});

test("an identity column in the tail keeps its position and its sequence name", () => {
  const down = statements(downOf(attachments));
  const at = (start: string) => {
    const index = down.findIndex((line) => line.startsWith(start));
    assert.ok(index >= 0, `${start}\n${down.join("\n")}`);
    return index;
  };
  const order = [
    "ALTER SEQUENCE public.items_always_id_seq RENAME TO __uncutsql_old_items_always_id_seq;",
    "ALTER TABLE public.items RENAME COLUMN always_id TO __uncutsql_old_always_id;",
    "-- Contract",
    "ALTER TABLE public.items RENAME CONSTRAINT items_always_id_not_null TO __uncutsql_old_items_always_id_not_null;",
    "ALTER TABLE public.items ALTER COLUMN always_id SET NOT NULL;",
    "ALTER TABLE public.items ALTER COLUMN always_id ADD GENERATED ALWAYS AS IDENTITY",
    "SELECT setval('items_always_id_seq', last_value, is_called) FROM __uncutsql_old_items_always_id_seq;",
    "ALTER TABLE public.items DROP COLUMN __uncutsql_old_always_id;",
  ].map(at);
  assert.deepEqual(
    order,
    order.toSorted((left, right) => left - right),
  );
});

test("a column that appending puts back needs no tail", () => {
  const down = downOf({
    after: "CREATE TABLE t (id integer);",
    before: "CREATE TABLE t (id integer, gone text NOT NULL);",
    resolutions: { "public.t.gone": { action: "migrate" } },
  });
  assert.doesNotMatch(down, /__uncutsql_old_|DROP EXPRESSION/);
  assert.match(down, /-- public\.t\.gone is re-created empty\./);
});

test("up still requires a re-added column to be declared last", () => {
  const before = modelOf("CREATE TABLE t (a numeric, b text);");
  const after = modelOf("CREATE TABLE t (a integer, b text);");
  const result = Effect.runSync(
    Effect.result(
      script(
        upMigration(before, after, { "type_change_loss:public.t.a": { action: "migrate" } }),
        before,
        after,
      ),
    ),
  );
  assert.ok(Result.isFailure(result) && result.failure._tag === "MigrationPlanError");
  assert.deepEqual(
    result.failure.diagnostics.map((item) => item.code),
    ["UnsupportedColumnPosition"],
  );
});

test("temporary names of the tail that exist are refused", () => {
  const resolutions: Resolutions = { "public.t.gone": { action: "migrate" } };
  const schema = (gone: string) => `
    CREATE SEQUENCE __uncutsql_old_t_c_seq;
    CREATE TABLE t (${gone}c integer GENERATED ALWAYS AS IDENTITY, __uncutsql_old_v text, v text);`;
  const item = { after: schema(""), before: schema("gone text, "), resolutions };
  const result = Effect.runSync(
    Effect.result(script(downPlan(item).down, modelOf(item.after), modelOf(item.before))),
  );
  assert.ok(Result.isFailure(result) && result.failure._tag === "MigrationPlanError");
  assert.deepEqual(
    result.failure.diagnostics.map(({ code, message }) => [code, message.split(":")[0]]),
    [
      [
        "TemporaryNameCollision",
        'Cannot rename sequence public.t_c_seq out of the way to "__uncutsql_old_t_c_seq"',
      ],
      [
        "TemporaryNameCollision",
        'Cannot rename column public.t.v out of the way to "__uncutsql_old_v"',
      ],
    ],
  );
});

test("a tail that brings a table to 1400 column numbers is reported", () => {
  const columns = (count: number) =>
    Array.from({ length: count }, (_, index) => `c${index} integer`).join(", ");
  // `kept` columns before, then the re-created one and `kept` copies: 2 × kept + 1.
  const warnings = (kept: number) =>
    downOf({
      after: `CREATE TABLE t (${columns(kept)});`,
      before: `CREATE TABLE t (gone text, ${columns(kept)});`,
      resolutions: { "public.t.gone": { action: "migrate" } },
    })
      .split("\n")
      .filter((line) => line.includes("column numbers"));
  assert.deepEqual(warnings(699), []);
  assert.deepEqual(warnings(700), [
    "-- WARNING: Table public.t reaches 1401 column numbers with this migration, not counting columns dropped earlier, which count too: PostgreSQL never reuses a column number and stops at 1600. The way out is a full table rebuild, started on purpose.",
  ]);
});
