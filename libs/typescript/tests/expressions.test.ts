import assert from "node:assert/strict";
import { test } from "node:test";

import ts from "typescript";

import {
  computedEntry,
  constStatement,
  literalExpression,
  namedImport,
  objectLiteral,
  printNode,
} from "../src/index.ts";

const { factory } = ts;

test("literalExpression writes negative numbers, -0 and negative bigints with a prefix minus", () => {
  const print = (value: bigint | boolean | number | string) => printNode(literalExpression(value));
  assert.equal(print(5), "5");
  assert.equal(print(-1), "-1");
  assert.equal(print(-0), "-0");
  assert.equal(print(5n), "5n");
  assert.equal(print(-5n), "-5n");
  assert.equal(print('a"b'), '"a\\"b"');
  assert.equal(print(true), "true");
  assert.equal(print(false), "false");
});

test("computedEntry defines an own property even for __proto__", () => {
  assert.equal(
    printNode(objectLiteral([computedEntry("__proto__", factory.createNull())])),
    '{\n    ["__proto__"]: null\n}',
  );
});

test("objectLiteral is multiline only when it has entries", () => {
  assert.equal(printNode(objectLiteral([])), "{}");
  assert.equal(
    printNode(objectLiteral([computedEntry("a", factory.createTrue())])),
    '{\n    ["a"]: true\n}',
  );
});

test("constStatement and namedImport print declarations", () => {
  assert.equal(printNode(constStatement("x", factory.createTrue())), "const x = true;");
  assert.equal(
    printNode(
      constStatement("x", factory.createTrue(), [
        factory.createModifier(ts.SyntaxKind.ExportKeyword),
      ]),
    ),
    "export const x = true;",
  );
  assert.equal(printNode(namedImport("A", "m")), 'import { A } from "m";');
  assert.equal(printNode(namedImport("A", "m", true)), 'import type { A } from "m";');
});
