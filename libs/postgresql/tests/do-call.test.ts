// `DO` and `CALL` (ADR 0075 Decision 12): their forms, what replay checks of them and the refusal
// that follows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { acceptedCalls, refusedCalls, setup } from "./do-call-forms.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

const print = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), dialect.format)).trim();

const parseError = (sql: string) => Effect.runSync(Effect.flip(dialect.parse(sql))).message;

/** The diagnostics of the last statement of `sql`, after the setup. */
const refusals = (sql: string) => {
  const error = Effect.runSync(
    Effect.flip(
      Effect.flatMap(dialect.parse(`${setup}${sql}`), (ast) => dialect.toDatabaseSchema(ast)),
    ),
  ) as SchemaDiffError;
  return error.diagnostics.map(({ code, message }) => ({ code, message }));
};

test("DO and CALL print in one form", () => {
  for (const [written, printed] of [
    ["DO $$ BEGIN END $$", "DO $$ BEGIN END $$"],
    ["do 'BEGIN END'", "DO 'BEGIN END'"],
    ["DO E'BEGIN\\nEND'", "DO E'BEGIN\\nEND'"],
    ["DO LANGUAGE plpgsql $x$ $x$", "DO LANGUAGE plpgsql $x$ $x$"],
    ["DO $$ $$ LANGUAGE 'plpgsql'", "DO LANGUAGE plpgsql $$ $$"],
    ["DO LANGUAGE 'C' 'x'", `DO LANGUAGE "C" 'x'`],
    ["CALL p()", "CALL p()"],
    ["call s.p(1, b => NULL, c := 'x')", "CALL s.p(1, b => NULL, c => 'x')"],
    ["CALL p(VARIADIC ARRAY[1, 2])", "CALL p(VARIADIC ARRAY[1, 2])"],
  ] as const) {
    assert.equal(print(written), `${printed};`, written);
    assert.deepEqual(parse(printed), parse(written), written);
  }
  assert.deepEqual(parse("CALL s.p(1)"), [
    { _tag: "Call", arguments: [{ _tag: "NumericLiteral", value: "1" }], name: "p", schema: "s" },
  ]);
});

test("DO and CALL forms PostgreSQL does not run are refused at parse", () => {
  assert.match(parseError("DO LANGUAGE plpgsql"), /no inline code specified/);
  assert.match(parseError("DO $$ $$ $$ $$"), /conflicting or redundant options/);
  assert.match(parseError("DO LANGUAGE sql LANGUAGE sql $$ $$"), /conflicting or redundant/);
  for (const source of [
    "DO",
    "CALL p",
    "CALL p(*)",
    "CALL p(DISTINCT 1)",
    "CALL p(1) OVER ()",
    "CALL p(a => 1, 2)",
    "CALL p(1)::integer",
  ]) {
    assert.ok(parseError(source), source);
  }
});

test("a DO or CALL whose names resolve is refused by design", () => {
  for (const sql of acceptedCalls) {
    const found = refusals(sql);
    assert.deepEqual(
      found.map(({ code }) => code),
      ["OpaqueStatement"],
      `${sql}: ${found[0]?.message}`,
    );
    assert.match(found[0]!.message, /write the statements directly$/, sql);
  }
});

test("a DO or CALL that PostgreSQL refuses gives its refusal first", () => {
  for (const { code, message, sql } of refusedCalls) {
    const found = refusals(sql);
    assert.deepEqual(
      found.map((item) => item.code),
      [code, "OpaqueStatement"],
      `${sql}: ${found[0]?.message}`,
    );
    assert.ok(found[0]!.message.includes(message), `${sql}: ${found[0]!.message}`);
  }
});

test("the refusals name the statement", () => {
  assert.equal(
    refusals("DO $$ $$")[0]!.message,
    "DO: the body is code in another language, which replay does not read; write the statements directly",
  );
  assert.equal(
    refusals("CALL noargs()")[0]!.message,
    "CALL public.noargs: a procedure may commit or roll back inside, which replay cannot see; write the statements directly",
  );
});

test("CALL finds a procedure through search_path", () => {
  assert.match(
    refusals("SET search_path = app, public;\nCALL there(1)")[0]!.message,
    /^CALL app\.there: a procedure/,
  );
});

test("DO and CALL run read-only and count as a query", () => {
  for (const sql of ["DO $$ $$", "CALL noargs()"]) {
    assert.deepEqual(
      refusals(
        `BEGIN READ ONLY;\n${sql};\nSET TRANSACTION ISOLATION LEVEL SERIALIZABLE;\nCOMMIT`,
      ).map(({ code }) => code),
      ["OpaqueStatement", "InTransactionBlock"],
      sql,
    );
  }
});

test("after COMMIT, DO and CALL are late", () => {
  for (const sql of ["DO $$ $$", "CALL noargs()"]) {
    assert.ok(
      refusals(`BEGIN;\nCOMMIT;\n${sql}`).some(({ code }) => code === "StatementAfterCommit"),
      sql,
    );
  }
});
