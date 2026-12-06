import ts from "typescript";

import { CodegenError } from "@uncutsql/core";
import type { CodegenDiagnostic } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";
import { addJsDocComment, allocateAlias, quote } from "@uncutsql/typescript";
import type { TypeScriptApplicationSchema } from "@uncutsql/typescript";

import { renderColumnTypes } from "./column-types.ts";
import { printModule } from "./print.ts";

const { factory } = ts;

const invalidKey = (
  code: string,
  message: string,
  subjects: CodegenDiagnostic["subjects"],
): CodegenError =>
  new CodegenError({
    code,
    diagnostics: [{ code, message, severity: "error", subjects }],
    message,
  });

const byProperty = (a: { propertyName: string }, b: { propertyName: string }) =>
  compareCodePoints(a.propertyName, b.propertyName);

/** Render the mapped tables of one application schema into a type-only module. */
export const renderDatabaseModule = (schema: TypeScriptApplicationSchema): string => {
  const reserved = new Set(["DB"]);
  const tables = schema.relations
    .filter((relation) => relation.status === "mapped")
    .sort(byProperty)
    .map((table, index, sorted) => {
      const { identity, propertyName } = table;
      // Kysely's string table parser interprets these separators even inside SQL quotes.
      if (propertyName.includes(".") || propertyName.includes(" as ")) {
        throw invalidKey(
          "kysely-unrepresentable-table-key",
          `Kysely interprets the table key ${quote(propertyName)} as a qualification or alias.`,
          [{ identity, kind: "relation" }],
        );
      }
      const previous = sorted[index - 1];
      if (previous?.propertyName === propertyName) {
        throw invalidKey(
          "kysely-duplicate-table-key",
          `Two mapped relations have the DB property key ${quote(propertyName)}.`,
          [previous, table].map(({ identity }) => ({ identity, kind: "relation" })),
        );
      }
      const columns = [...table.columns].sort(byProperty);
      for (const [index, column] of columns.entries()) {
        const previous = columns[index - 1];
        if (previous?.propertyName === column.propertyName) {
          throw invalidKey(
            "kysely-duplicate-column-key",
            `Two columns of ${quote(propertyName)} have the property key ${quote(column.propertyName)}.`,
            [previous, column].map(({ identity }) => ({ identity, kind: "column" })),
          );
        }
      }
      return {
        alias: allocateAlias(`${propertyName}Table`, reserved),
        columns,
        comment: table.comment,
        propertyName,
      };
    });

  const rendered = renderColumnTypes(
    schema.namedTypes,
    tables.flatMap(({ columns }) => columns),
    [...reserved],
  );
  const expressions = rendered.columns.values();
  const declaration = (name: string, fields: readonly ts.PropertySignature[]) =>
    factory.createInterfaceDeclaration(
      [factory.createModifier(ts.SyntaxKind.ExportKeyword)],
      name,
      undefined,
      undefined,
      fields,
    );
  const field = (name: string, type: ts.TypeNode, comment: string | undefined) =>
    addJsDocComment(
      factory.createPropertySignature(
        undefined,
        factory.createStringLiteral(name),
        undefined,
        type,
      ),
      comment,
    );
  return printModule([
    rendered.imports,
    ...rendered.namedTypes.map((type) => [type]),
    ...tables.map(({ alias, columns, comment }) => [
      addJsDocComment(
        declaration(
          alias,
          columns.map((column) =>
            field(column.propertyName, expressions.next().value!, column.comment),
          ),
        ),
        comment,
      ),
    ]),
    [
      declaration(
        "DB",
        tables.map(({ alias, comment, propertyName }) =>
          field(propertyName, factory.createTypeReferenceNode(alias), comment),
        ),
      ),
    ],
  ]);
};
