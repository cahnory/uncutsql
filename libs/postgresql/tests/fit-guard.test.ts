// The fit guard answers (ADR 0049 Decision 2); the engine's side is in `native/fit-differential.ts`.
import assert from "node:assert/strict";
import test from "node:test";

import type { StructureFlow } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { guardAnswer, lastFlow, verdict } from "./fit-verdict.ts";

const structure = (source: string, target: string) => `CREATE EXTENSION citext;
CREATE EXTENSION hstore;
CREATE TYPE e AS ENUM ('on', 'off');
CREATE TABLE t (id integer PRIMARY KEY, v ${source}, w ${target});`;

const flowOf = (source: string, target: string, expression: string) =>
  lastFlow(`${structure(source, target)}\nUPDATE t SET w = ${expression};`);

/** The answer for `SET w = <expression>`: `undefined` unasked, `null` no guard needed. */
const answer = (source: string, target: string, expression = "v") => {
  const found = guardAnswer(flowOf(source, target, expression), "w");
  if (found === undefined) {
    return undefined;
  }
  assert.notEqual(found._tag, "Guard");
  return found._tag === "NoGuardPossible" ? found.coercion : null;
};

type Row = readonly [source: string, target: string, expression?: string];

const loud: readonly Row[] = [
  ["text", "text NOT NULL"],
  ["integer", "integer PRIMARY KEY"],
  ["numeric(10,2)", "numeric(6,2)"],
  ["numeric(6,2)", "numeric(8,4) NOT NULL"],
  ["numeric(10,0)", "integer"],
  ["text", "e"],
  ["text", "e", "'maybe'"],
  ["text", "uuid"],
  ["integer", "boolean"],
  ["text", "json"],
  ["text", "bytea"],
  ["integer", "uuid[] NOT NULL"],
  // Nothing converts into these silently, whatever the value.
  ["text", "boolean", "random()"],
  ["text", "uuid", "gen_random_uuid()"],
  ["text", "e", "lower(v) || random()"],
  // Text that is too long fails loudly, unless the extra characters are spaces (`needed*`).
  ["integer", "varchar(5)", "CASE WHEN v > 0 THEN 'abcdefgh' ELSE 'ab' END"],
  ["varchar(3)", "varchar(5)", "COALESCE(v, 'abcdefgh')"],
];

const silent: readonly (readonly [...Row, coercion: RegExp])[] = [
  ["numeric", "numeric(6,2)", "v", /scale of 2/],
  ["numeric(10,4)", "numeric(10,2)", "v", /scale of 2/],
  ["double precision", "numeric", "v", /significant digits/],
  ["numeric", "integer", "v", /whole number/],
  ["real", "bigint", "v", /whole number/],
  ["bigint", "real", "v", /nearest value/],
  ["numeric", "double precision", "v", /nearest value/],
  ["varchar(255)", "varchar(50)", "v", /trailing spaces beyond 50/],
  ["text", "character(2)", "v", /trailing spaces beyond 2/],
  ["double precision", "text", "v", /session settings/],
  ["real[]", "text", "v", /session settings/],
  ["timestamp(6)", "timestamp(0)", "v", /rounded to 0 digits/],
  ["time(6)", "time(3)", "v", /rounded to 3 digits/],
  ["interval", "interval(0)", "v", /rounded to 0 digits/],
  ["timestamptz", "timestamp", "v", /AT TIME ZONE/],
  ["timetz", "time", "v", /AT TIME ZONE/],
  ["time", "timetz", "v", /AT TIME ZONE/],
  ["timestamp", "timestamptz", "v", /AT TIME ZONE/],
  ["timestamp", "date", "v", /time of day/],
  ["timestamp", "time", "v", /date is dropped/],
  ["interval", "time", "v", /days and months/],
  ["json", "jsonb", "v", /duplicate keys/],
  // Of a value that nothing is known of.
  ["text", "text", "random()", /session settings/],
  ["text", "varchar(5)", "random()", /trailing spaces/],
  ["text", "integer", "random()", /whole number/],
  ["text", "numeric", "random()", /significant digits/],
  ["text", "date", "random()", /time of day/],
  ["text", "jsonb", "random()", /duplicate keys/],
  // Core asks about an array column only for its NULLs.
  ["text", "integer[] NOT NULL", "'{1}'", /whole number/],
  ["text", "citext NOT NULL", "random()", /session settings/],
  ["text", "hstore NOT NULL", "random()", /extension type hstore/],
];

test("no guard is needed where the engine keeps the value or fails", () => {
  for (const [source, target, expression] of loud) {
    assert.equal(answer(source, target, expression), null, `${source} ${target} ${expression}`);
  }
});

test("no guard is possible where the engine alters the value, naming how", () => {
  for (const [source, target, expression, coercion] of silent) {
    const found = answer(source, target, expression);
    assert.match(String(found), coercion, `${source} ${target} ${expression}`);
  }
});

test("known date, timestamp and bytea values into text types are not asked about", () => {
  assert.equal(answer("date", "text"), undefined);
  assert.equal(answer("timestamp", "varchar(5)"), undefined);
  assert.equal(answer("bytea", "citext"), undefined);
});

test("an explicit CAST is not asked about", () => {
  assert.equal(answer("varchar(255)", "varchar(50)", "CAST(v AS varchar(50))"), undefined);
  assert.equal(answer("timestamptz", "timestamp", "v::timestamp"), undefined);
});

test("a column that is not known gets no guard", () => {
  const found = dialect.fitGuard!({
    column: "w",
    reason: "it may be any value",
    rows: { shape: { _tag: "Total" }, sources: [] },
    select: "all",
    source: { null: "maybe", values: "anything" },
    table: { name: "t", schema: "public" },
    target: { nullable: true, values: "anything" },
    write: "update",
  });
  assert.equal(found._tag, "NoGuardPossible");
});

test("the clock values have their types' domains", () => {
  for (const [target, expression] of [
    ["date", "CURRENT_DATE"],
    ["timetz", "CURRENT_TIME"],
    ["timestamptz", "CURRENT_TIMESTAMP"],
    ["timestamptz", "now()"],
    ["text", "CURRENT_TIMESTAMP"],
  ] as const) {
    assert.equal(verdict(flowOf("text", target, expression), "w"), "Fits", expression);
  }
  assert.match(String(answer("text", "timestamp", "now()")), /AT TIME ZONE/);
  assert.match(String(answer("text", "timestamptz(0)", "CURRENT_TIMESTAMP")), /rounded to 0/);
  assert.match(String(answer("text", "date", "pg_catalog.now()")), /time of day/);
  // The column refuses no value of the clock.
  assert.equal(answer("text", "date NOT NULL", "CURRENT_DATE"), null);
});

test("a defaulted clock value that an insert omits has its domain", () => {
  const flow = lastFlow(`CREATE TABLE t (id integer, at timestamptz DEFAULT now());
INSERT INTO t (id) VALUES (1);`);
  assert.equal(verdict(flow, "at"), "Fits");
});

test("a generated type change that rounds seconds is an ADR 0042 loss", () => {
  const flow: unknown = lastFlow(`CREATE TABLE t (at timestamp(6));
ALTER TABLE t ALTER COLUMN at TYPE timestamp(0);`);
  const [step] = (flow as StructureFlow).steps;
  assert.equal(step?._tag === "ColumnConverted" && step.classification, "may_lose");
});

test("the flow states the target table as at the statement", () => {
  const flow = lastFlow(`CREATE TABLE t (a text);
ALTER TABLE t ADD COLUMN b text;
UPDATE t SET b = a;`);
  assert.deepEqual(
    flow.domains?.table?.columns.map((column) => column.name),
    ["a", "b"],
  );
});

const castSetup = `CREATE TYPE e AS ENUM ('a', 'b');
CREATE FUNCTION ef(e) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1';
CREATE CAST (e AS integer) WITH FUNCTION ef(e) AS ASSIGNMENT;
CREATE TABLE s (id integer PRIMARY KEY, v e);
CREATE TABLE t (id integer PRIMARY KEY, w integer NOT NULL);`;

test("a value through a declared assignment cast is opaque and asks (ADR 0073 Decision 5.3)", () => {
  const flow = lastFlow(`${castSetup}\nINSERT INTO t (id, w) SELECT id, v FROM s;`);
  const value = flow.assignments.find((item) => item.column === "w")!.value;
  assert.equal(value._tag, "Opaque");
  assert.equal(verdict(flow, "w"), "MayNotFit");
  assert.notEqual(guardAnswer(flow, "w"), undefined);
  // The same statement through an explicit cast is opaque too, and is not asked about.
  const explicit = lastFlow(`${castSetup}\nINSERT INTO t (id, w) SELECT id, v::integer FROM s;`);
  assert.equal(explicit.assignments.find((item) => item.column === "w")!.value._tag, "Opaque");
});
