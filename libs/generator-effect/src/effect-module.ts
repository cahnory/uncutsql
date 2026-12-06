import ts from "typescript";

import { CodegenError } from "@uncutsql/core";
import type { CodegenDiagnostic } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";
import { addJsDocComment } from "@uncutsql/typescript";
import type {
  TypeScriptApplicationSchema,
  TypeScriptColumn,
  TypeScriptValueType,
} from "@uncutsql/typescript";

import { printModule } from "./print.ts";

const { factory } = ts;

/** Quote a value for a diagnostic message. */
const quote = (text: string) =>
  JSON.stringify(text).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
type Operation = "select" | "insert" | "update";

const fail = (code: string, message: string, subjects: CodegenDiagnostic["subjects"]): never => {
  throw new CodegenError({
    code,
    diagnostics: [{ code, message, severity: "error", subjects }],
    message,
  });
};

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
const constant = (
  name: string,
  initializer: ts.Expression,
  modifiers?: readonly ts.ModifierLike[],
) =>
  factory.createVariableStatement(
    modifiers,
    factory.createVariableDeclarationList(
      [factory.createVariableDeclaration(name, undefined, undefined, initializer)],
      ts.NodeFlags.Const,
    ),
  );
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
// Computed keys define own properties even for names such as "__proto__".
const entry = (key: string, value: ts.Expression) =>
  factory.createPropertyAssignment(
    factory.createComputedPropertyName(factory.createStringLiteral(key)),
    value,
  );
const object = (entries: readonly ts.ObjectLiteralElementLike[]) =>
  factory.createObjectLiteralExpression(entries, entries.length > 0);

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
  return constant(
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
  return constant(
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

const valueImport = (name: string, moduleSpecifier: string, typeOnly = false) =>
  factory.createImportDeclaration(
    undefined,
    factory.createImportClause(
      typeOnly,
      undefined,
      factory.createNamedImports([factory.createImportSpecifier(false, undefined, id(name))]),
    ),
    factory.createStringLiteral(moduleSpecifier),
  );

const literal = (value: bigint | boolean | number | string): ts.Expression => {
  const negative = (operand: ts.Expression) =>
    factory.createPrefixUnaryExpression(ts.SyntaxKind.MinusToken, operand);
  switch (typeof value) {
    case "bigint": {
      const node = factory.createBigIntLiteral(`${value < 0n ? -value : value}n`);
      return value < 0n ? negative(node) : node;
    }
    case "boolean":
      return value ? factory.createTrue() : factory.createFalse();
    case "number": {
      const node = factory.createNumericLiteral(Math.abs(value));
      return value < 0 || Object.is(value, -0) ? negative(node) : node;
    }
    case "string":
      return factory.createStringLiteral(value);
  }
};

const primitives = {
  bigint: "BigInt",
  boolean: "Boolean",
  number: "Number",
  string: "String",
} as const;

export function renderEffectModule(schema: TypeScriptApplicationSchema): string {
  const used = new Set(["Schema", "Brand", "Model"]);
  const allocate = (name: string) => {
    const stem =
      name
        .replace(/[^a-zA-Z0-9_$]/g, "_")
        .replace(/^([a-z])/, (first) => first.toUpperCase())
        .replace(/^\d/, (first) => "_" + first) || "_";
    let alias = stem;
    for (let suffix = 2; used.has(alias); suffix++) {
      alias = stem + "_" + suffix;
    }
    used.add(alias);
    return alias;
  };
  const definitions = new Map<string, { alias: string; value: TypeScriptValueType }>();
  for (const type of [...schema.namedTypes].sort((a, b) => compareCodePoints(a.id, b.id))) {
    if (definitions.has(type.id)) {
      fail("effect-duplicate-type", `Duplicate named type ${quote(type.id)}.`, []);
    }
    definitions.set(type.id, { alias: allocate(type.name), value: type.value });
  }

  const declarations: ts.Statement[][] = [];
  const emitted = new Set<string>();
  const visiting = new Set<string>();
  let usesBrand = false;
  function named(name: string, subjects: CodegenDiagnostic["subjects"]): ts.Identifier {
    const definition = definitions.get(name);
    if (!definition) {
      return fail("effect-missing-type", `Unknown named type ${quote(name)}.`, subjects);
    }
    if (visiting.has(name)) {
      return fail("effect-cyclic-type", `Cyclic named type ${quote(name)}.`, subjects);
    }
    if (!emitted.has(name)) {
      visiting.add(name);
      const expression = render(definition.value, subjects);
      declarations.push(declare(definition.alias, expression));
      visiting.delete(name);
      emitted.add(name);
    }
    return id(definition.alias);
  }
  function render(
    value: TypeScriptValueType,
    subjects: CodegenDiagnostic["subjects"],
  ): ts.Expression {
    switch (value.kind) {
      case "array":
        return call(member("Schema", "Array"), [render(value.element, subjects)]);
      case "object":
        return call(member("Schema", "Struct"), [
          object(value.properties.map(({ name, value }) => entry(name, render(value, subjects)))),
        ]);
      case "primitive":
        return member("Schema", primitives[value.name]);
      case "binary":
        return member("Schema", "Uint8Array");
      case "date":
        return member("Schema", "Date");
      case "null":
        return member("Schema", "Null");
      case "literal":
        if (typeof value.value === "number" && !Number.isFinite(value.value)) {
          return fail("effect-invalid-literal", "Expected a finite numeric literal.", subjects);
        }
        return call(member("Schema", "Literal"), [literal(value.value)]);
      case "union":
        return call(member("Schema", "Union"), [
          factory.createArrayLiteralExpression(
            value.members.map((option) => render(option, subjects)),
          ),
        ]);
      case "named":
        return named(value.id, subjects);
      case "brand":
        usesBrand = true;
        return call(id("canonicalBrand"), [
          render(value.base, subjects),
          factory.createStringLiteral(value.identity),
        ]);
      case "external":
        return fail(
          "effect-opaque-type",
          `No runtime schema for external type ${quote(value.reference.exportName)} from ${quote(value.reference.moduleSpecifier)}. Configure a runtime-representable mapper type.`,
          subjects,
        );
    }
  }
  /** `export const Alias = ...;` and `export type Alias = typeof Alias.Type;` */
  function declare(alias: string, expression: ts.Expression): ts.Statement[] {
    return [
      constant(alias, expression, exported),
      factory.createTypeAliasDeclaration(
        exported,
        alias,
        undefined,
        factory.createTypeQueryNode(qualified(alias, "Type")),
      ),
    ];
  }
  function field(column: TypeScriptColumn, operation: Operation): ts.Expression {
    const subjects = [{ identity: column.identity, kind: "column" }] as const;
    if (operation === "select") {
      return render(column.select, subjects);
    }
    const write = column[operation];
    if (!write.allowed) {
      return call(member("Schema", "optionalKey"), [member("Schema", "Never")]);
    }
    const schema = render(write.value, subjects);
    return write.omission === "allowed" ? call(member("Schema", "optionalKey"), [schema]) : schema;
  }
  const entries: ts.PropertyAssignment[] = [];
  const keys = new Set<string>();
  const tables = schema.relations
    .filter((table) => table.status === "mapped")
    .sort((a, b) => compareCodePoints(a.propertyName, b.propertyName));
  for (const table of tables) {
    if (keys.has(table.propertyName)) {
      fail("effect-duplicate-table", `Duplicate table property ${quote(table.propertyName)}.`, [
        { identity: table.identity, kind: "relation" },
      ]);
    }
    keys.add(table.propertyName);
    const columns = [...table.columns].sort((a, b) =>
      compareCodePoints(a.propertyName, b.propertyName),
    );
    const names = new Set<string>();
    for (const column of columns) {
      if (names.has(column.propertyName)) {
        fail(
          "effect-duplicate-column",
          `Duplicate column property ${quote(column.propertyName)}.`,
          [{ identity: column.identity, kind: "column" }],
        );
      }
      names.add(column.propertyName);
    }
    const alias = allocate(table.propertyName);
    const fields = columns.map((column) =>
      addJsDocComment(
        entry(
          column.propertyName,
          call(id("sqlField"), [
            field(column, "select"),
            field(column, "insert"),
            field(column, "update"),
          ]),
        ),
        column.comment,
      ),
    );
    // export class Alias extends Model.Class<Alias>("table")({ ...fields }) {}
    const base = call(
      call(
        member("Model", "Class"),
        [factory.createStringLiteral(table.propertyName)],
        [type(alias)],
      ),
      [object(fields)],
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
    declarations.push([addJsDocComment(model, table.comment)]);
    entries.push(addJsDocComment(entry(table.propertyName, id(alias)), table.comment));
  }
  for (const name of definitions.keys()) {
    named(name, []);
  }
  const hasFields = tables.some((table) => table.columns.length);
  return printModule([
    [
      ...(schema.namedTypes.length || hasFields ? [valueImport("Schema", "effect")] : []),
      ...(tables.length ? [valueImport("Model", "effect/schema")] : []),
      ...(usesBrand ? [valueImport("Brand", "@uncutsql/typescript", true)] : []),
    ],
    ...(usesBrand ? [[canonicalBrandHelper()]] : []),
    ...(hasFields ? [[sqlFieldHelper()]] : []),
    ...declarations,
    [constant("tables", factory.createAsExpression(object(entries), type("const")), exported)],
  ]);
}
