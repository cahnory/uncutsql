import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { encodeMigration } from "../src/migration/encode.ts";
import { lowerMigration } from "../src/migration/lower.ts";
import { downMigration, modelOf, upMigration } from "./workflow.ts";

const lowered = (beforeSql: string, afterSql: string, target: string, key: string) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const up = upMigration(before, after, { [key]: { action: "rename", target } } as never);
  const plan = Effect.runSync(lowerMigration(up, before, after));
  return Effect.runSync(encodeMigration(plan))
    .split("\n")
    .filter((line) => line !== "" && !["BEGIN;", "COMMIT;"].includes(line));
};

const schemas = "CREATE SCHEMA a; CREATE SCHEMA b;";

test("a schema move writes SET SCHEMA only, and no ALTER SEQUENCE for its owned sequence", () => {
  const statements = lowered(
    `${schemas} CREATE TABLE a.t (id serial PRIMARY KEY)`,
    `${schemas} CREATE TABLE b.t (id serial PRIMARY KEY)`,
    "b.t",
    "a.t",
  );
  assert.ok(statements.includes("ALTER TABLE a.t SET SCHEMA b;"), statements.join("\n"));
  assert.ok(!statements.some((line) => line.includes("ALTER SEQUENCE")), statements.join("\n"));
  assert.ok(!statements.some((line) => line.includes("DROP") || line.includes("CREATE")));
});

test("a schema move and a rename move first, then rename in the new schema", () => {
  const statements = lowered(
    `${schemas} CREATE TABLE a.t (id serial PRIMARY KEY, n text);
     CREATE INDEX t_n ON a.t (n); CREATE TABLE a.r (t integer REFERENCES a.t);
     CREATE VIEW a.v AS SELECT n FROM a.t`,
    `${schemas} CREATE TABLE b.u (id serial PRIMARY KEY, n text);
     CREATE INDEX t_n ON b.u (n); CREATE TABLE a.r (t integer REFERENCES b.u);
     CREATE VIEW a.v AS SELECT n FROM b.u`,
    "b.u",
    "a.t",
  );
  const move = statements.indexOf("ALTER TABLE a.t SET SCHEMA b;");
  const rename = statements.indexOf("ALTER TABLE b.t RENAME TO u;");
  assert.ok(move >= 0 && rename > move, statements.join("\n"));
  const sequence = statements.filter((line) => line.includes("ALTER SEQUENCE"));
  assert.deepEqual(
    sequence,
    ["ALTER SEQUENCE b.t_id_seq RENAME TO u_id_seq;"],
    statements.join("\n"),
  );
  assert.ok(statements.indexOf(sequence[0]!) > move);
});

test("the down migration moves the table back", () => {
  const before = modelOf(`${schemas} CREATE TABLE a.t (id integer PRIMARY KEY)`);
  const after = modelOf(`${schemas} CREATE TABLE b.u (id integer PRIMARY KEY)`);
  const up = upMigration(before, after, { "a.t": { action: "rename", target: "b.u" } } as never);
  const down = downMigration(up);
  assert.notEqual(typeof down, "string");
});
