// The answers of the fit guard hook (ADR 0065 Decision 7), one case per reason of the table in
// `DEVELOPMENT.md`. `native/fit-differential.ts` proves them against the server.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { DatabaseTable, FitGuardAnswer } from "@uncutsql/core";

import { statementIgnoreOption } from "../src/fit-guard.ts";
import { dialect } from "../src/index.ts";
import { guardAnswer, lastFlow, verdict } from "./fit-verdict.ts";

const flowOf = (source: string, target: string, expression: string) =>
  lastFlow(`CREATE TABLE t (v ${source}, w ${target}) CHARACTER SET utf8mb4;
    UPDATE t SET w = ${expression};`);

/** What the hook answers for `UPDATE t SET w = <expression>`: its coercion, or its tag. */
const answer = (source: string, target: string, expression = "v"): string | undefined => {
  const found = guardAnswer(flowOf(source, target, expression), "w");
  return found?._tag === "NoGuardPossible" ? found.coercion : found?._tag;
};

/** Writes that are kept or refused. */
const needed: readonly (readonly [string, string])[] = [
  ["BIGINT", "TINYINT"],
  ["DECIMAL(10,0)", "INT"],
  ["TEXT", "TINYTEXT"],
  ["VARCHAR(10) CHARACTER SET utf8mb4", "VARBINARY(40)"],
  ["INT", "VARCHAR(3)"],
  ["DECIMAL(10,2)", "VARCHAR(3)"],
  ["SMALLINT", "FLOAT"],
  ["INT", "JSON"],
  ["DATE", "VARCHAR(10)"],
  ["VARCHAR(10) CHARACTER SET utf8mb4", "VARCHAR(10) CHARACTER SET latin1"],
];

/** Writes the server may alter, with a part of what the answer says. */
const possible: readonly (readonly [string, string, RegExp])[] = [
  ["DECIMAL(10,2)", "INT", /rounded to a whole number/],
  ["DOUBLE", "DECIMAL(10,2)", /rounds to the column's scale of 2/],
  ["BIGINT", "FLOAT", /FLOAT rounds/],
  ["DECIMAL(20,6)", "DOUBLE", /DOUBLE rounds/],
  ["DOUBLE", "FLOAT", /FLOAT rounds/],
  ["DOUBLE", "VARCHAR(10)", /fewer digits/],
  ["FLOAT", "TEXT", /fewer digits/],
  ["VARCHAR(10)", "INT", /a text that spells a number is stored as that number/],
  ["VARCHAR(10)", "VARCHAR(5) CHARACTER SET utf8mb4", /excess trailing spaces are cut/],
  ["VARCHAR(10)", "CHAR(20)", /trailing spaces are dropped/],
  ["DATETIME(6)", "DATETIME", /fractional seconds are rounded to 0 digits/],
  ["DATETIME", "DATE", /the time of day is dropped/],
  ["DATETIME", "TIME", /the date is dropped/],
  ["DATE", "TIME", /the date is dropped/],
  ["VARCHAR(30)", "DATE", /another spelling of a date or time/],
  ["VARCHAR(4)", "YEAR", /another spelling of a year/],
  ["INT", "YEAR", /1 to 99/],
  ["YEAR", "VARCHAR(4)", /the year 0000 is written as 0/],
  ["DATE", "INT", /the number its digits spell/],
  ["INT", "DATE", /through its digits/],
  ["VARCHAR(3)", "ENUM('a')", /under the column's collation, or read as an index/],
  ["INT", "SET('a')", /a number is read as a bitmask/],
  ["TEXT", "JSON", /duplicate keys and reorders keys/],
  ["VARBINARY(2)", "BINARY(4)", /BINARY\(4\) pads/],
  ["TIMESTAMP", "DATETIME", /session's time_zone/],
  ["TIMESTAMP", "VARCHAR(30)", /session's time_zone/],
  ["DATETIME", "TIMESTAMP", /session's time_zone/],
  ["TEXT", "TIMESTAMP", /'2026-01-01 00:00:00\+00:00'/],
  ["TIME", "DATE", /current date is added/],
  ["TIME", "DATETIME", /current date is added/],
  ["TIME", "TIMESTAMP", /current date is added/],
];

test("mysql: a write that is kept or refused needs no guard", () => {
  for (const [source, target] of needed) {
    const found = answer(source, target);
    assert.ok(found === undefined || found === "NoGuardNeeded", `${source}→${target}: ${found}`);
  }
});

test("mysql: a write the server may alter has no guard, and says how", () => {
  for (const [source, target, coercion] of possible) {
    assert.match(answer(source, target)!, coercion, `${source} into ${target}`);
  }
});

test("mysql: an unknown value gets every silent coercion into the column's type", () => {
  const found = answer("INT", "INT", "v + 1")!;
  assert.match(found, /rounded to a whole number/);
  assert.match(found, /a text that spells a number/);
  assert.match(found, /session's time_zone/);
});

test("mysql: the remedies of an unknown value and of a zone are not refused", () => {
  assert.equal(answer("INT", "BIGINT", "CAST(v + 1 AS SIGNED)"), undefined);
  assert.equal(answer("INT", "INT", "CAST(v + 1 AS SIGNED)"), undefined);
  assert.equal(verdict(flowOf("INT", "TIMESTAMP", "'2026-01-01 00:00:00+00:00'"), "w"), "Fits");
});

test("mysql: a literal without an offset into a TIMESTAMP is read in the session", () => {
  for (const literal of [
    "'2026-01-01 00:00:00'",
    "'2026-01-01'",
    "TIMESTAMP '2026-01-01 00:00:00'",
    "COALESCE(v, '2026-01-01 00:00:00')",
  ]) {
    assert.match(answer("TIMESTAMP", "TIMESTAMP", literal)!, /session's time_zone/, literal);
  }
  assert.equal(verdict(flowOf("INT", "DATETIME", "'2026-01-01 00:00:00'"), "w"), "Fits");
  assert.equal(verdict(flowOf("DATE", "DATETIME", "v"), "w"), "Fits");
});

test("mysql: an omitted TIMESTAMP column with a literal default fits", () => {
  for (const literal of ["'2026-01-01 00:00:00'", "'2026-01-01 00:00:00+01:00'"]) {
    const flow = lastFlow(`CREATE TABLE t (a INT, w TIMESTAMP DEFAULT ${literal});
      INSERT INTO t (a) VALUES (1);`);
    assert.equal(verdict(flow, "w"), "Fits", literal);
  }
});

test("mysql: a SET that may reorder its members is asked about", () => {
  assert.match(answer("SET('b','a')", "SET('a','b')")!, /bitmask/);
  assert.equal(verdict(flowOf("SET('a','b')", "SET('a','b','c')", "v"), "w"), "Fits");
});

test("mysql: a label the collation may match loosely is not accepted", () => {
  const roman = "COLLATE utf8mb4_roman_ci";
  for (const [source, target, expression] of [
    ["ENUM('é','x')", "ENUM('e','x')"],
    ["ENUM('ss','x')", "ENUM('ß','x')"],
    ["ENUM('é','x')", "SET('e','x')"],
    ["TEXT", "ENUM('e','x')", "CASE WHEN v = '1' THEN 'é' ELSE 'x' END"],
    [`ENUM('i','x') ${roman}`, `ENUM('j','x') ${roman}`],
  ] as const) {
    assert.match(
      answer(source, target, expression)!,
      /under the column's collation/,
      `${source} into ${target}`,
    );
  }
  // A literal alone is no label of the column, so core refuses it without asking the hook.
  assert.equal(verdict(flowOf("TEXT", "ENUM('e','x')", "'é'"), "w"), "NeverFits");
  for (const [source, target] of [
    ["ENUM('é')", "ENUM('é','x')"],
    ["ENUM('a','b')", "ENUM('a','x')"],
    ["ENUM('é','x')", "ENUM('e','x') COLLATE utf8mb4_bin"],
  ] as const) {
    const found = answer(source, target);
    assert.ok(found === undefined || found === "NoGuardNeeded", `${source}→${target}: ${found}`);
  }
});

/** The hook's answer for a request on `flow`'s column `w`, with a table changed by `change`. */
const request = (
  expression: string,
  change: (table: DatabaseTable) => DatabaseTable,
): FitGuardAnswer => {
  const flow = flowOf("INT", "INT NOT NULL", expression);
  const { domains } = flow;
  assert.ok(domains);
  return dialect.fitGuard!({
    column: "w",
    model: change(domains.table!),
    reason: "may not fit",
    rows: flow.rows,
    select: "all",
    source: { null: "maybe", values: [] },
    table: flow.target!,
    target: domains.targets[0]!.accepts,
    write: flow.write,
  });
};

test("mysql: NULL needs no guard, unless the statement has IGNORE", () => {
  assert.deepEqual(
    request("v", (table) => table),
    { _tag: "NoGuardNeeded" },
  );
  assert.deepEqual(
    request("v", (table) => ({ ...table, options: { [statementIgnoreOption]: true } })),
    { _tag: "NoGuardPossible", coercion: "IGNORE stores a clipped value instead of failing" },
  );
});

test("mysql: a column whose declaration is not known has no guard", () => {
  assert.deepEqual(
    request("v", (table) => ({ ...table, columns: [] })),
    { _tag: "NoGuardPossible", coercion: "the column's declaration is not known" },
  );
});
