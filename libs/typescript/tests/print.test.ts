import assert from "node:assert/strict";
import { test } from "node:test";

import ts from "typescript";

import { generatedFileHeader } from "@uncutsql/core";

import { diagnosticError, printModule, printNode } from "../src/index.ts";

const { factory } = ts;

const alias = (name: string, type: ts.TypeNode) =>
  factory.createTypeAliasDeclaration(undefined, name, undefined, type);
const stringType = factory.createKeywordTypeNode(ts.SyntaxKind.StringKeyword);
const numberType = factory.createKeywordTypeNode(ts.SyntaxKind.NumberKeyword);

test("printNode quotes and escapes with the compiler's rules", () => {
  assert.equal(printNode(factory.createStringLiteral('a"b\n')), '"a\\"b\\n"');
});

test("printModule starts with the header and separates groups by one blank line", () => {
  assert.equal(
    printModule([[alias("A", stringType)], [alias("B", numberType), alias("C", stringType)]]),
    [
      generatedFileHeader,
      "",
      "type A = string;",
      "",
      "type B = number;",
      "type C = string;",
      "",
    ].join("\n"),
  );
});

test("printModule skips empty groups and ends with exactly one newline", () => {
  assert.equal(
    printModule([[], [alias("A", stringType)], []]),
    `${generatedFileHeader}\n\ntype A = string;\n`,
  );
  assert.equal(printModule([]), `${generatedFileHeader}\n`);
  assert.equal(printModule([[alias("A", stringType)]]).endsWith("\n\n"), false);
});

test("diagnosticError carries its code, message and one error diagnostic with the subjects", () => {
  const subjects = [{ identity: { name: "t", schema: "public" }, kind: "relation" as const }];
  const error = diagnosticError("sample-code", "Sample message.", subjects);
  assert.equal(error.code, "sample-code");
  assert.equal(error.message, "Sample message.");
  assert.deepEqual(error.diagnostics, [
    { code: "sample-code", message: "Sample message.", severity: "error", subjects },
  ]);
});
