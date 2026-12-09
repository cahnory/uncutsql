import ts from "typescript";

import type { CodegenDiagnostic } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";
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
import type {
  TypeScriptApplicationSchema,
  TypeScriptColumn,
  TypeScriptValueType,
} from "@uncutsql/typescript";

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

const zType = (name: string, args: readonly ts.TypeNode[] = []) =>
  factory.createTypeReferenceNode(factory.createQualifiedName(id("z"), name), args);
const typeRef = (name: string, args: readonly ts.TypeNode[] = []) =>
  factory.createTypeReferenceNode(name, args);

/**
 * `const canonicalBrand = <S extends z.ZodType, const Id extends string>(base: S, _id: Id) =>
 *   base as unknown as z.ZodType<Brand<z.output<S>, Id>, z.input<S>>;`
 */
const canonicalBrandHelper = () =>
  constStatement(
    "canonicalBrand",
    factory.createArrowFunction(
      undefined,
      [
        factory.createTypeParameterDeclaration(undefined, "S", zType("ZodType")),
        factory.createTypeParameterDeclaration(
          [factory.createModifier(ts.SyntaxKind.ConstKeyword)],
          "Id",
          factory.createKeywordTypeNode(ts.SyntaxKind.StringKeyword),
        ),
      ],
      [
        factory.createParameterDeclaration(undefined, undefined, "base", undefined, typeRef("S")),
        factory.createParameterDeclaration(undefined, undefined, "_id", undefined, typeRef("Id")),
      ],
      undefined,
      factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
      factory.createAsExpression(
        factory.createAsExpression(
          id("base"),
          factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword),
        ),
        zType("ZodType", [
          typeRef("Brand", [zType("output", [typeRef("S")]), typeRef("Id")]),
          zType("input", [typeRef("S")]),
        ]),
      ),
    ),
  );

const primitives = {
  bigint: "bigint",
  boolean: "boolean",
  number: "number",
  string: "string",
} as const;

type Subjects = CodegenDiagnostic["subjects"];

const unrepresentableKey = (where: string, subjects: Subjects) =>
  diagnosticError(
    "zod-unrepresentable-key",
    `Zod drops the key "__proto__" from parsed output, so ${where} would lose its value. Rename it or map it to a different property.`,
    subjects,
  );

/** The path of the first `__proto__` object property in a value, through arrays, unions and brands. */
const protoPath = (value: TypeScriptValueType, path: string): string | undefined => {
  switch (value.kind) {
    case "array":
      return protoPath(value.element, `${path}[]`);
    case "brand":
      return protoPath(value.base, path);
    case "object":
      for (const property of value.properties) {
        const next = `${path}.${quote(property.name)}`;
        const found = property.name === "__proto__" ? next : protoPath(property.value, next);
        if (found) {
          return found;
        }
      }
      return undefined;
    case "union":
      for (const member of value.members) {
        const found = protoPath(member, path);
        if (found) {
          return found;
        }
      }
      return undefined;
    default:
      return undefined;
  }
};

/** Refuse keys Zod cannot carry, in deterministic order: tables, columns, then named types. */
const refuseUnrepresentableKeys = (schema: TypeScriptApplicationSchema) => {
  const tables = schema.relations
    .filter((table) => table.status === "mapped")
    .sort((a, b) => compareCodePoints(a.propertyName, b.propertyName));
  for (const table of tables) {
    const columns = [...table.columns].sort((a, b) =>
      compareCodePoints(a.propertyName, b.propertyName),
    );
    for (const column of columns) {
      const subjects: Subjects = [{ identity: column.identity, kind: "column" }];
      const root = quote(column.propertyName);
      if (column.propertyName === "__proto__") {
        throw unrepresentableKey(`column ${root}`, subjects);
      }
      const values = [
        column.select,
        ...(column.insert.allowed ? [column.insert.value] : []),
        ...(column.update.allowed ? [column.update.value] : []),
      ];
      for (const value of values) {
        const path = protoPath(value, root);
        if (path) {
          throw unrepresentableKey(`the property ${path}`, subjects);
        }
      }
    }
  }
  for (const type of [...schema.namedTypes].sort((a, b) => compareCodePoints(a.id, b.id))) {
    const path = protoPath(type.value, quote(type.id));
    if (path) {
      throw unrepresentableKey(`the property ${path}`, []);
    }
  }
};

export function renderZodModule(schema: TypeScriptApplicationSchema): string {
  refuseUnrepresentableKeys(schema);
  let usesBrand = false;
  const { declarations, tables } = walkMappedModule({
    declareNamed: (alias, expression) => [
      constStatement(alias, expression, exported),
      outputType(alias, false),
    ],
    prefix: "zod",
    renderTable: ({ alias, columns, table }, render) => {
      const schemaOf = (
        factoryName: "object" | "strictObject",
        value: (column: TypeScriptColumn, subjects: Subjects) => ts.Expression,
      ) =>
        z(factoryName, [
          objectLiteral(
            columns.map((column) =>
              addJsDocComment(
                computedEntry(
                  column.propertyName,
                  value(column, [{ identity: column.identity, kind: "column" }]),
                ),
                column.comment,
              ),
            ),
          ),
        ]);
      const write = (operation: "insert" | "update") =>
        schemaOf("strictObject", (column, subjects) => {
          const target = column[operation];
          if (!target.allowed) {
            return z("exactOptional", [z("never")]);
          }
          const value = render(target.value, subjects);
          return target.omission === "allowed" ? z("exactOptional", [value]) : value;
        });
      const select = schemaOf("object", (column, subjects) => render(column.select, subjects));
      return [
        addJsDocComment(
          constStatement(
            alias,
            asConst(
              objectLiteral([
                factory.createPropertyAssignment("select", select),
                factory.createPropertyAssignment("insert", write("insert")),
                factory.createPropertyAssignment("update", write("update")),
              ]),
            ),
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
          usesBrand = true;
          return factory.createCallExpression(id("canonicalBrand"), undefined, [
            render(value.base),
            literalExpression(value.identity),
          ]);
        case "external":
          throw diagnosticError(
            "zod-opaque-type",
            `No runtime schema for external type ${quote(value.reference.exportName)} from ${quote(value.reference.moduleSpecifier)}. Configure a runtime-representable mapper type.`,
            subjects,
          );
      }
    },
    reserved: ["z", "Brand", "canonicalBrand", "tables", "Uint8Array"],
    schema,
  });
  const entries = tables.map(({ alias, table }) =>
    addJsDocComment(computedEntry(table.propertyName, id(alias)), table.comment),
  );
  return printModule([
    schema.namedTypes.length || tables.length ? [namedImport("z", "zod")] : [],
    usesBrand ? [namedImport("Brand", "@uncutsql/typescript", true)] : [],
    usesBrand ? [canonicalBrandHelper()] : [],
    ...declarations,
    [constStatement("tables", asConst(objectLiteral(entries)), exported)],
  ]);
}
