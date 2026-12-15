import { Result } from "effect";
import ts from "typescript";

import type { CodegenError } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";
import {
  addJsDocComment,
  allocateAlias,
  diagnosticError,
  printModule,
  quote,
} from "@uncutsql/typescript";
import type { TypeScriptApplicationSchema } from "@uncutsql/typescript";

import { renderColumnTypes } from "./column-types.ts";

const { factory } = ts;

const byProperty = (a: { propertyName: string }, b: { propertyName: string }) =>
  compareCodePoints(a.propertyName, b.propertyName);

/** Render the mapped tables of one application schema into a type-only module. */
export const renderDatabaseModule = (
  schema: TypeScriptApplicationSchema,
): Result.Result<string, CodegenError> =>
  Result.gen(function* () {
    const reserved = new Set(["DB"]);
    const sorted = schema.relations
      .filter((relation) => relation.status === "mapped")
      .sort(byProperty);
    const tables = [];
    for (const [index, table] of sorted.entries()) {
      const { identity, propertyName } = table;
      // Kysely's string table parser interprets these separators even inside SQL quotes.
      if (propertyName.includes(".") || propertyName.includes(" as ")) {
        return yield* Result.fail(
          diagnosticError(
            "kysely-unrepresentable-table-key",
            `Kysely interprets the table key ${quote(propertyName)} as a qualification or alias.`,
            [{ identity, kind: "relation" }],
          ),
        );
      }
      const previous = sorted[index - 1];
      if (previous?.propertyName === propertyName) {
        return yield* Result.fail(
          diagnosticError(
            "kysely-duplicate-table-key",
            `Two mapped relations have the DB property key ${quote(propertyName)}.`,
            [previous, table].map(({ identity }) => ({ identity, kind: "relation" })),
          ),
        );
      }
      const columns = [...table.columns].sort(byProperty);
      for (const [index, column] of columns.entries()) {
        const previous = columns[index - 1];
        if (previous?.propertyName === column.propertyName) {
          return yield* Result.fail(
            diagnosticError(
              "kysely-duplicate-column-key",
              `Two columns of ${quote(propertyName)} have the property key ${quote(column.propertyName)}.`,
              [previous, column].map(({ identity }) => ({ identity, kind: "column" })),
            ),
          );
        }
      }
      tables.push({
        alias: allocateAlias(`${propertyName}Table`, reserved),
        columns,
        comment: table.comment,
        propertyName,
      });
    }

    const rendered = yield* renderColumnTypes(
      schema.namedTypes,
      tables.flatMap(({ columns }) => columns),
      schema.brand,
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
  });
