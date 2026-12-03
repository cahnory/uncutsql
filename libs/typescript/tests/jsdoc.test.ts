import assert from "node:assert/strict";
import { test } from "node:test";

import ts from "typescript";

import { addJsDocComment } from "@uncutsql/typescript";

const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
const file = ts.createSourceFile("module.ts", "", ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);

/** Print an interface whose one property carries the comment. */
const print = (comment: string | undefined) => {
  const { factory } = ts;
  const property = factory.createPropertySignature(
    undefined,
    "id",
    undefined,
    factory.createKeywordTypeNode(ts.SyntaxKind.StringKeyword),
  );
  const node = factory.createInterfaceDeclaration(undefined, "T", undefined, undefined, [
    addJsDocComment(property, comment),
  ]);
  return printer.printNode(ts.EmitHint.Unspecified, node, file);
};
const wrapped = (...lines: string[]) =>
  ["interface T {", ...lines.map((line) => `    ${line}`), "    id: string;", "}"].join("\n");

test("writes one line as a single-line JSDoc comment and escapes nothing else", () => {
  assert.equal(print("The key."), wrapped("/** The key. */"));
  const text = '@deprecated {@link x} `a` <b> \\ " é /* nested';
  assert.equal(print(text), wrapped(`/** ${text} */`));
});

test("writes several lines as a block, normalizing CRLF and CR", () => {
  assert.equal(
    print("First\r\nSecond\r\r  indented\nLast"),
    wrapped("/**", " * First", " * Second", " *", " *   indented", " * Last", " */"),
  );
});

test("strips trailing spaces and leading and trailing blank lines", () => {
  assert.equal(print("\n   \r\nText   \n\n  \n"), wrapped("/** Text */"));
  assert.equal(print("a  \n   \nb "), wrapped("/**", " * a", " *", " * b", " */"));
});

test("a comment cannot end the JSDoc comment", () => {
  assert.equal(print("a */ b **/"), wrapped("/** a *\\/ b **\\/ */"));
  assert.equal(print("*/\n*/"), wrapped("/**", " * *\\/", " * *\\/", " */"));
});

test("attaches nothing without text", () => {
  for (const comment of [undefined, "  \n \r\n"]) {
    assert.equal(print(comment), wrapped());
  }
});
