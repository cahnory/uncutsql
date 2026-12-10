import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

import { Effect } from "effect";
import ts from "typescript";

import {
  decimalPattern,
  decodeTypeScriptApplicationSchema,
  fitsDecimalCall,
  fitsDecimalDeclaration,
  printNode,
} from "../src/index.ts";
import { limitRows, limitSchema } from "./limit-values.ts";

const printed = printNode(fitsDecimalDeclaration());
const fitsDecimal = runInNewContext(`${ts.transpile(printed)}\nfitsDecimal;`) as (
  digits: number,
  scale: number,
) => (value: number) => boolean;

// The `decimal` limit of each insert column that has one.
const decimals = new Map(
  limitSchema.relations.flatMap((relation) =>
    relation.status === "mapped"
      ? relation.columns.flatMap((column) => {
          const value = column.insert.allowed ? column.insert.value : undefined;
          return value?.kind === "limited" && value.limits.decimal
            ? [[column.propertyName, value.limits.decimal] as const]
            : [];
        })
      : [],
  ),
);

test("the shared table's schema is a valid contract", async () => {
  assert.deepEqual(
    await Effect.runPromise(decodeTypeScriptApplicationSchema(limitSchema)),
    limitSchema,
  );
});

test("decimalPattern prints the ADR example and requires zeros when scale exceeds digits", () => {
  assert.equal(
    String(decimalPattern(12, 2)),
    String.raw`/^(?=[+-]?\.?\d)[+-]?0*\d{0,10}(?:\.\d{0,2})?$/`,
  );
  assert.equal(
    String(decimalPattern(2, 5)),
    String.raw`/^(?=[+-]?\.?\d)[+-]?0*\d{0,0}(?:\.(?:0{0,3}|0{3}\d{0,2}))?$/`,
  );
});

test("decimalPattern and fitsDecimal agree with the shared table's decimal rows", () => {
  let checked = 0;
  for (const { accepted, column, value } of limitRows) {
    const limit = decimals.get(column);
    // Non-finite numbers are decided by `nonFinite`, not by the decimal check.
    if (!limit || (typeof value === "number" && !Number.isFinite(value))) {
      continue;
    }
    const actual =
      typeof value === "string"
        ? decimalPattern(limit.digits, limit.scale).test(value)
        : fitsDecimal(limit.digits, limit.scale)(value as number);
    assert.equal(actual, accepted, `${column}: ${String(value)}`);
    checked++;
  }
  assert.ok(checked > 30);
});

test("fitsDecimal passes non-finite numbers and counts exponents", () => {
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.ok(fitsDecimal(12, 2)(value));
  }
  assert.ok(fitsDecimal(10, 8)(1.5e-7));
  assert.ok(!fitsDecimal(10, 7)(1.5e-7));
  assert.ok(fitsDecimal(22, 0)(1e21));
  assert.ok(fitsDecimal(2, 5)(0.00099));
  assert.ok(!fitsDecimal(2, 5)(0.001));
});

test("fitsDecimal prints a declaration and its call", () => {
  assert.match(
    printed,
    /^const fitsDecimal = \(digits: number, scale: number\) => \(v: number\): boolean => \{/,
  );
  assert.equal(printNode(fitsDecimalCall(12, 2)), "fitsDecimal(12, 2)");
});
