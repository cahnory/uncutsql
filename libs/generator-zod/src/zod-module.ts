import ts from "typescript";

import {
  addJsDocComment,
  computedEntry,
  constStatement,
  diagnosticError,
  literalExpression,
  namedImport,
  objectLiteral,
  printModule,
  quote,
  walkMappedModule,
} from "@uncutsql/typescript";
import type { TypeScriptApplicationSchema } from "@uncutsql/typescript";

const { factory } = ts;

const exported = [factory.createModifier(ts.SyntaxKind.ExportKeyword)];
const id = (name: string) => factory.createIdentifier(name);
const z = (name: string, args: readonly ts.Expression[] = []) =>
  factory.createCallExpression(
    factory.createPropertyAccessExpression(id("z"), name),
    undefined,
    args,
  );
const asConst = (expression: ts.Expression) =>
  factory.createAsExpression(expression, factory.createTypeReferenceNode("const"));
/** `export type Alias = z.output<typeof Alias[.select]>;` */
const outputType = (alias: string, select: boolean) =>
  factory.createTypeAliasDeclaration(
    exported,
    alias,
    undefined,
    factory.createTypeReferenceNode(factory.createQualifiedName(id("z"), "output"), [
      factory.createTypeQueryNode(
        select ? factory.createQualifiedName(id(alias), "select") : factory.createIdentifier(alias),
      ),
    ]),
  );

const primitives = {
  bigint: "bigint",
  boolean: "boolean",
  number: "number",
  string: "string",
} as const;

export function renderZodModule(schema: TypeScriptApplicationSchema): string {
  const { declarations, tables } = walkMappedModule({
    declareNamed: (alias, expression) => [
      constStatement(alias, expression, exported),
      outputType(alias, false),
    ],
    prefix: "zod",
    renderTable: ({ alias, columns, table }, render) => {
      const select = z("object", [
        objectLiteral(
          columns.map((column) =>
            addJsDocComment(
              computedEntry(
                column.propertyName,
                render(column.select, [{ identity: column.identity, kind: "column" }]),
              ),
              column.comment,
            ),
          ),
        ),
      ]);
      return [
        addJsDocComment(
          constStatement(
            alias,
            asConst(objectLiteral([factory.createPropertyAssignment("select", select)])),
            exported,
          ),
          table.comment,
        ),
        outputType(alias, true),
      ];
    },
    renderValue: (value, subjects, render) => {
      switch (value.kind) {
        case "array":
          return z("array", [render(value.element)]);
        case "object":
          return z("strictObject", [
            objectLiteral(
              value.properties.map(({ name, value }) => computedEntry(name, render(value))),
            ),
          ]);
        case "primitive":
          return z(primitives[value.name]);
        case "binary":
          return z("instanceof", [id("Uint8Array")]);
        case "date":
          return z("date");
        case "null":
          return z("null");
        case "literal":
          if (typeof value.value === "number" && !Number.isFinite(value.value)) {
            throw diagnosticError(
              "zod-invalid-literal",
              "Expected a finite numeric literal.",
              subjects,
            );
          }
          return z("literal", [literalExpression(value.value)]);
        case "union": {
          const present = value.members.filter((member) => member.kind !== "null");
          if (value.members.length === 2 && present.length === 1) {
            return factory.createCallExpression(
              factory.createPropertyAccessExpression(render(present[0]!), "nullable"),
              undefined,
              [],
            );
          }
          return z("union", [factory.createArrayLiteralExpression(value.members.map(render))]);
        }
        case "brand":
          throw new Error("Brand rendering is not implemented yet.");
        case "external":
          throw diagnosticError(
            "zod-opaque-type",
            `No runtime schema for external type ${quote(value.reference.exportName)} from ${quote(value.reference.moduleSpecifier)}. Configure a runtime-representable mapper type.`,
            subjects,
          );
      }
    },
    reserved: ["z", "Brand", "canonicalBrand", "tables"],
    schema,
  });
  const entries = tables.map(({ alias, table }) =>
    addJsDocComment(computedEntry(table.propertyName, id(alias)), table.comment),
  );
  return printModule([
    schema.namedTypes.length || tables.length ? [namedImport("z", "zod")] : [],
    ...declarations,
    [constStatement("tables", asConst(objectLiteral(entries)), exported)],
  ]);
}
