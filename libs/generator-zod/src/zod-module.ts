import { Result } from "effect";
import ts from "typescript";

import type { CodegenDiagnostic, CodegenError } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";
import {
  addJsDocComment,
  computedEntry,
  constStatement,
  decimalPattern,
  diagnosticError,
  fitsDecimalCall,
  fitsDecimalDeclaration,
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
  TypeScriptLimits,
  TypeScriptNonFinite,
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

const nonFiniteSchemas: Record<TypeScriptNonFinite, () => ts.Expression> = {
  "-Infinity": () =>
    z("literal", [factory.createPrefixUnaryExpression(ts.SyntaxKind.MinusToken, id("Infinity"))]),
  Infinity: () => z("literal", [id("Infinity")]),
  NaN: () => z("nan"),
};

/** The primitive a limited value stands on, through a brand or a named brand. */
const basePrimitive = (
  value: TypeScriptValueType,
  named: ReadonlyMap<string, TypeScriptValueType>,
): string | undefined => {
  switch (value.kind) {
    case "primitive":
      return value.name;
    case "brand":
      return basePrimitive(value.base, named);
    case "named": {
      const target = named.get(value.id);
      return target && basePrimitive(target, named);
    }
    default:
      return undefined;
  }
};

/** One check per limit, in the order of ADR 0052 Decision 7. */
const limitChecks = (limits: TypeScriptLimits, base: string | undefined): ts.Expression[] => {
  const { decimal, integer, maximum, maxLength, minimum } = limits;
  const bound = (name: "gte" | "lte", value: string) =>
    z(name, [literalExpression(base === "bigint" ? BigInt(value) : Number(value))]);
  return [
    ...(integer ? [z("int")] : []),
    ...(minimum === undefined ? [] : [bound("gte", minimum)]),
    ...(maximum === undefined ? [] : [bound("lte", maximum)]),
    ...(maxLength === undefined ? [] : [z("maxLength", [literalExpression(maxLength)])]),
    ...(decimal === undefined
      ? []
      : [
          base === "string"
            ? z("regex", [
                factory.createRegularExpressionLiteral(
                  String(decimalPattern(decimal.digits, decimal.scale)),
                ),
              ])
            : z("refine", [fitsDecimalCall(decimal.digits, decimal.scale)]),
        ]),
  ];
};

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
    case "limited":
      return protoPath(value.value, path);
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
const refuseUnrepresentableKeys = (
  schema: TypeScriptApplicationSchema,
): Result.Result<void, CodegenError> => {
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
        return Result.fail(unrepresentableKey(`column ${root}`, subjects));
      }
      const values = [
        column.select,
        ...(column.insert.allowed ? [column.insert.value] : []),
        ...(column.update.allowed ? [column.update.value] : []),
      ];
      for (const value of values) {
        const path = protoPath(value, root);
        if (path) {
          return Result.fail(unrepresentableKey(`the property ${path}`, subjects));
        }
      }
    }
  }
  for (const type of [...schema.namedTypes].sort((a, b) => compareCodePoints(a.id, b.id))) {
    const path = protoPath(type.value, quote(type.id));
    if (path) {
      return Result.fail(unrepresentableKey(`the property ${path}`, []));
    }
  }
  return Result.succeed(undefined);
};

type Rendered = Result.Result<ts.Expression, CodegenError>;

export const renderZodModule = (
  schema: TypeScriptApplicationSchema,
): Result.Result<string, CodegenError> =>
  Result.gen(function* () {
    yield* refuseUnrepresentableKeys(schema);
    let usesBrand = false;
    let usesFitsDecimal = false;
    const namedValues = new Map(schema.namedTypes.map(({ id, value }) => [id, value]));
    const { declarations, tables } = yield* walkMappedModule({
      declareNamed: (alias, expression) => [
        constStatement(alias, expression, exported),
        outputType(alias, false),
      ],
      prefix: "zod",
      renderTable: ({ alias, columns, table }, render) =>
        Result.gen(function* () {
          const schemaOf = (
            factoryName: "object" | "strictObject",
            value: (column: TypeScriptColumn, subjects: Subjects) => Rendered,
          ) =>
            Result.map(
              Result.all(
                columns.map((column) =>
                  Result.map(
                    value(column, [{ identity: column.identity, kind: "column" }]),
                    (rendered) =>
                      addJsDocComment(computedEntry(column.propertyName, rendered), column.comment),
                  ),
                ),
              ),
              (entries) => z(factoryName, [objectLiteral(entries)]),
            );
          const write = (operation: "insert" | "update") =>
            schemaOf("strictObject", (column, subjects) => {
              const target = column[operation];
              if (!target.allowed) {
                return Result.succeed(z("exactOptional", [z("never")]));
              }
              return Result.map(render(target.value, subjects), (value) =>
                target.omission === "allowed" ? z("exactOptional", [value]) : value,
              );
            });
          const select = yield* schemaOf("object", (column, subjects) =>
            render(column.select, subjects),
          );
          const insert = yield* write("insert");
          const update = yield* write("update");
          return [
            addJsDocComment(
              constStatement(
                alias,
                asConst(
                  objectLiteral([
                    factory.createPropertyAssignment("select", select),
                    factory.createPropertyAssignment("insert", insert),
                    factory.createPropertyAssignment("update", update),
                  ]),
                ),
                exported,
              ),
              table.comment,
            ),
            outputType(alias, true),
          ];
        }),
      renderValue: (value, subjects, render) =>
        Result.gen(function* () {
          switch (value.kind) {
            case "array":
              return z("array", [yield* render(value.element)]);
            case "object":
              return z("strictObject", [
                objectLiteral(
                  yield* Result.all(
                    value.properties.map(({ name, value }) =>
                      Result.map(render(value), (rendered) => computedEntry(name, rendered)),
                    ),
                  ),
                ),
              ]);
            case "primitive":
              return value.name === "number" && value.nonFinite
                ? z("union", [
                    factory.createArrayLiteralExpression([
                      z("number"),
                      ...value.nonFinite.map((name) => nonFiniteSchemas[name]()),
                    ]),
                  ])
                : z(primitives[value.name]);
            case "binary":
              return z("instanceof", [id("Uint8Array")]);
            case "date":
              return z("date");
            case "null":
              return z("null");
            case "limited": {
              const base = basePrimitive(value.value, namedValues);
              usesFitsDecimal ||= value.limits.decimal !== undefined && base === "number";
              return factory.createCallExpression(
                factory.createPropertyAccessExpression(yield* render(value.value), "check"),
                undefined,
                limitChecks(value.limits, base),
              );
            }
            case "literal":
              if (typeof value.value === "number" && !Number.isFinite(value.value)) {
                return yield* Result.fail(
                  diagnosticError(
                    "zod-invalid-literal",
                    "Expected a finite numeric literal.",
                    subjects,
                  ),
                );
              }
              return z("literal", [literalExpression(value.value)]);
            case "union": {
              const present = value.members.filter((member) => member.kind !== "null");
              if (value.members.length === 2 && present.length === 1) {
                return factory.createCallExpression(
                  factory.createPropertyAccessExpression(yield* render(present[0]!), "nullable"),
                  undefined,
                  [],
                );
              }
              return z("union", [
                factory.createArrayLiteralExpression(yield* Result.all(value.members.map(render))),
              ]);
            }
            case "brand":
              usesBrand = true;
              return factory.createCallExpression(id("canonicalBrand"), undefined, [
                yield* render(value.base),
                literalExpression(value.identity),
              ]);
            case "external":
              return yield* Result.fail(
                diagnosticError(
                  "zod-opaque-type",
                  `No runtime schema for external type ${quote(value.reference.exportName)} from ${quote(value.reference.moduleSpecifier)}. Configure a runtime-representable mapper type.`,
                  subjects,
                ),
              );
          }
        }),
      reserved: [
        "z",
        "Brand",
        "canonicalBrand",
        "fitsDecimal",
        "tables",
        "Uint8Array",
        "Infinity",
        "Math",
        "Number",
        "String",
      ],
      schema,
    });
    const entries = tables.map(({ alias, table }) =>
      addJsDocComment(computedEntry(table.propertyName, id(alias)), table.comment),
    );
    return printModule([
      schema.namedTypes.length || tables.length ? [namedImport("z", "zod")] : [],
      usesBrand ? [namedImport("Brand", "@uncutsql/typescript", true)] : [],
      usesBrand ? [canonicalBrandHelper()] : [],
      usesFitsDecimal ? [fitsDecimalDeclaration()] : [],
      ...declarations,
      [constStatement("tables", asConst(objectLiteral(entries)), exported)],
    ]);
  });
