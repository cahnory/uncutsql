import ts from "typescript";

const { factory } = ts;

const negative = (operand: ts.Expression) =>
  factory.createPrefixUnaryExpression(ts.SyntaxKind.MinusToken, operand);

/** A literal expression; negative numbers, `-0` and negative bigints use a prefix minus. */
export const literalExpression = (value: bigint | boolean | number | string): ts.Expression => {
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

/** `["key"]: value`. Computed keys define own properties even for names such as "__proto__". */
export const computedEntry = (key: string, value: ts.Expression): ts.PropertyAssignment =>
  factory.createPropertyAssignment(
    factory.createComputedPropertyName(factory.createStringLiteral(key)),
    value,
  );

/** An object literal, multiline when it has entries. */
export const objectLiteral = (
  entries: readonly ts.ObjectLiteralElementLike[],
): ts.ObjectLiteralExpression => factory.createObjectLiteralExpression(entries, entries.length > 0);

/** `const name = initializer;` */
export const constStatement = (
  name: string,
  initializer: ts.Expression,
  modifiers?: readonly ts.ModifierLike[],
): ts.VariableStatement =>
  factory.createVariableStatement(
    modifiers,
    factory.createVariableDeclarationList(
      [factory.createVariableDeclaration(name, undefined, undefined, initializer)],
      ts.NodeFlags.Const,
    ),
  );

/** `import { name } from "moduleSpecifier";`, type-only when requested. */
export const namedImport = (
  name: string,
  moduleSpecifier: string,
  typeOnly = false,
): ts.ImportDeclaration =>
  factory.createImportDeclaration(
    undefined,
    factory.createImportClause(
      typeOnly,
      undefined,
      factory.createNamedImports([
        factory.createImportSpecifier(false, undefined, factory.createIdentifier(name)),
      ]),
    ),
    factory.createStringLiteral(moduleSpecifier),
  );
