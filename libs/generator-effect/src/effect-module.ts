import { Result } from "effect";
import ts from "typescript";

import type { CodegenDiagnostic, CodegenError } from "@uncutsql/core";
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
import type { TypeScriptApplicationSchema, TypeScriptColumn } from "@uncutsql/typescript";

const { factory } = ts;

type Operation = "select" | "insert" | "update";

const id = (name: string) => factory.createIdentifier(name);
const member = (object: string, name: string) =>
  factory.createPropertyAccessExpression(id(object), name);
const call = (
  callee: ts.Expression,
  args: readonly ts.Expression[],
  typeArgs?: readonly ts.TypeNode[],
) => factory.createCallExpression(callee, typeArgs, args);
const type = (name: string | ts.EntityName, args?: readonly ts.TypeNode[]) =>
  factory.createTypeReferenceNode(name, args);
const qualified = (namespace: string, name: string) =>
  factory.createQualifiedName(id(namespace), name);
const exported = [factory.createModifier(ts.SyntaxKind.ExportKeyword)];
const parameter = (name: string, annotation: ts.TypeNode) =>
  factory.createParameterDeclaration(undefined, undefined, name, undefined, annotation);
const typeParameter = (name: string, constraint: ts.TypeNode, modifiers?: readonly ts.Modifier[]) =>
  factory.createTypeParameterDeclaration(modifiers, name, constraint);
const arrow = (
  typeParameters: readonly ts.TypeParameterDeclaration[] | undefined,
  parameters: readonly ts.ParameterDeclaration[],
  returnType: ts.TypeNode | undefined,
  body: ts.Expression,
) =>
  factory.createArrowFunction(
    undefined,
    typeParameters,
    parameters,
    returnType,
    factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
    body,
  );

/** `<S extends Schema.Constraint, const Id extends string>(base: S, _id: Id) => ...` */
const canonicalBrandHelper = () => {
  const value = factory.createIndexedAccessTypeNode(
    type("S"),
    factory.createLiteralTypeNode(factory.createStringLiteral("Type")),
  );
  const guard = arrow(
    undefined,
    [parameter("_value", value)],
    factory.createTypePredicateNode(undefined, "_value", type("Brand", [value, type("Id")])),
    factory.createTrue(),
  );
  return constStatement(
    "canonicalBrand",
    arrow(
      [
        typeParameter("S", type(qualified("Schema", "Constraint"))),
        typeParameter("Id", factory.createKeywordTypeNode(ts.SyntaxKind.StringKeyword), [
          factory.createModifier(ts.SyntaxKind.ConstKeyword),
        ]),
      ],
      [parameter("base", type("S")), parameter("_id", type("Id"))],
      undefined,
      call(call(member("Schema", "refine"), [guard]), [id("base")]),
    ),
  );
};

/** One Model.Field whose JSON variants match the application operations. */
const sqlFieldHelper = () => {
  const operations = [
    ["S", "select", "json"],
    ["I", "insert", "jsonCreate"],
    ["U", "update", "jsonUpdate"],
  ] as const;
  return constStatement(
    "sqlField",
    arrow(
      operations.map(([name]) => typeParameter(name, type(qualified("Schema", "Top")))),
      operations.map(([name, operation]) => parameter(operation, type(name))),
      undefined,
      call(member("Model", "Field"), [
        factory.createObjectLiteralExpression([
          ...operations.map(([, operation]) =>
            factory.createShorthandPropertyAssignment(operation),
          ),
          ...operations.map(([, operation, json]) =>
            factory.createPropertyAssignment(json, id(operation)),
          ),
        ]),
      ]),
    ),
  );
};

const primitives = {
  bigint: "BigInt",
  boolean: "Boolean",
  number: "Number",
  string: "String",
} as const;

type Rendered = Result.Result<ts.Expression, CodegenError>;

export const renderEffectModule = (
  schema: TypeScriptApplicationSchema,
): Result.Result<string, CodegenError> =>
  Result.gen(function* () {
    let usesBrand = false;
    const field = (
      column: TypeScriptColumn,
      operation: Operation,
      render: (
        value: TypeScriptColumn["select"],
        subjects: CodegenDiagnostic["subjects"],
      ) => Rendered,
    ): Rendered => {
      const subjects = [{ identity: column.identity, kind: "column" }] as const;
      if (operation === "select") {
        return render(column.select, subjects);
      }
      const write = column[operation];
      if (!write.allowed) {
        return Result.succeed(call(member("Schema", "optionalKey"), [member("Schema", "Never")]));
      }
      return Result.map(render(write.value, subjects), (value) =>
        write.omission === "allowed" ? call(member("Schema", "optionalKey"), [value]) : value,
      );
    };
    const { declarations, tables } = yield* walkMappedModule({
      /** `export const Alias = ...;` and `export type Alias = typeof Alias.Type;` */
      declareNamed: (alias, expression) => [
        constStatement(alias, expression, exported),
        factory.createTypeAliasDeclaration(
          exported,
          alias,
          undefined,
          factory.createTypeQueryNode(qualified(alias, "Type")),
        ),
      ],
      prefix: "effect",
      renderTable: ({ alias, columns, table }, render) =>
        Result.gen(function* () {
          const fields = [];
          for (const column of columns) {
            const select = yield* field(column, "select", render);
            const insert = yield* field(column, "insert", render);
            const update = yield* field(column, "update", render);
            fields.push(
              addJsDocComment(
                computedEntry(column.propertyName, call(id("sqlField"), [select, insert, update])),
                column.comment,
              ),
            );
          }
          // export class Alias extends Model.Class<Alias>("table")({ ...fields }) {}
          const base = call(
            call(
              member("Model", "Class"),
              [factory.createStringLiteral(table.propertyName)],
              [type(alias)],
            ),
            [objectLiteral(fields)],
          );
          const model = factory.createClassDeclaration(
            exported,
            alias,
            undefined,
            [
              factory.createHeritageClause(ts.SyntaxKind.ExtendsKeyword, [
                factory.createExpressionWithTypeArguments(base, undefined),
              ]),
            ],
            [],
          );
          return [addJsDocComment(model, table.comment)];
        }),
      renderValue: (value, subjects, render) =>
        Result.gen(function* () {
          switch (value.kind) {
            case "array":
              return call(member("Schema", "Array"), [yield* render(value.element)]);
            case "object":
              return call(member("Schema", "Struct"), [
                objectLiteral(
                  yield* Result.all(
                    value.properties.map(({ name, value }) =>
                      Result.map(render(value), (rendered) => computedEntry(name, rendered)),
                    ),
                  ),
                ),
              ]);
            case "primitive":
              return member("Schema", primitives[value.name]);
            case "binary":
              return member("Schema", "Uint8Array");
            case "date":
              return member("Schema", "Date");
            case "null":
              return member("Schema", "Null");
            case "limited":
              return yield* render(value.value);
            case "literal":
              if (typeof value.value === "number" && !Number.isFinite(value.value)) {
                return yield* Result.fail(
                  diagnosticError(
                    "effect-invalid-literal",
                    "Expected a finite numeric literal.",
                    subjects,
                  ),
                );
              }
              return call(member("Schema", "Literal"), [literalExpression(value.value)]);
            case "union":
              return call(member("Schema", "Union"), [
                factory.createArrayLiteralExpression(yield* Result.all(value.members.map(render))),
              ]);
            case "brand":
              usesBrand = true;
              return call(id("canonicalBrand"), [
                yield* render(value.base),
                factory.createStringLiteral(value.identity),
              ]);
            case "external":
              return yield* Result.fail(
                diagnosticError(
                  "effect-opaque-type",
                  `No runtime schema for external type ${quote(value.reference.exportName)} from ${quote(value.reference.moduleSpecifier)}. Configure a runtime-representable mapper type.`,
                  subjects,
                ),
              );
          }
        }),
      reserved: ["Schema", "Brand", "Model"],
      schema,
    });
    const entries = tables.map(({ alias, table }) =>
      addJsDocComment(computedEntry(table.propertyName, id(alias)), table.comment),
    );
    const hasFields = tables.some(({ table }) => table.columns.length);
    return printModule([
      [
        ...(schema.namedTypes.length || hasFields ? [namedImport("Schema", "effect")] : []),
        ...(tables.length ? [namedImport("Model", "effect/schema")] : []),
        ...(usesBrand ? [namedImport("Brand", "@uncutsql/typescript", true)] : []),
      ],
      ...(usesBrand ? [[canonicalBrandHelper()]] : []),
      ...(hasFields ? [[sqlFieldHelper()]] : []),
      ...declarations,
      [
        constStatement(
          "tables",
          factory.createAsExpression(objectLiteral(entries), type("const")),
          exported,
        ),
      ],
    ]);
  });
