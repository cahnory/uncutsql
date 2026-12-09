import ts from "typescript";

import { generatedFileHeader } from "@uncutsql/core";

const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
const file = ts.createSourceFile("module.ts", "", ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);

/** Print a node with the compiler's own quoting and escaping rules. */
export const printNode = (node: ts.Node): string =>
  printer.printNode(ts.EmitHint.Unspecified, node, file);

/** Print a generated module; statement groups are separated by a blank line. */
export const printModule = (groups: readonly (readonly ts.Statement[])[]): string =>
  [
    generatedFileHeader,
    ...groups
      .filter((statements) => statements.length)
      .map((statements) => statements.map(printNode).join("\n")),
  ].join("\n\n") + "\n";
