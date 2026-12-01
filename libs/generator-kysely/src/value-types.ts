import ts from "typescript";

import { CodegenError } from "@uncutsql/core";
import type {
  TypeScriptImportReference,
  TypeScriptNamedType,
  TypeScriptValueType,
} from "@uncutsql/typescript";

const { factory } = ts;

const brandImport: TypeScriptImportReference = {
  exportName: "Brand",
  moduleSpecifier: "@uncutsql/typescript",
};

/** Quote a value for a diagnostic message. */
export const quote = (value: string): string =>
  JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

const importKey = ({ exportName, moduleSpecifier }: TypeScriptImportReference): string =>
  JSON.stringify([moduleSpecifier, exportName]);

// Compare UTF-16 code units so allocation is independent of the host locale.
export const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const allocateAlias = (suggestion: string, used: Set<string>): string => {
  // Uppercase or prefix the first character to avoid TypeScript keywords.
  const base = (suggestion.replace(/[^a-zA-Z0-9_$]/g, "_") || "_")
    .replace(/^[a-z]/, (first) => first.toUpperCase())
    .replace(/^\d/, "_$&");
  let alias = base;
  for (let suffix = 2; used.has(alias); suffix++) {
    alias = `${base}_${suffix}`;
  }
  used.add(alias);
  return alias;
};

const isIdentifierName = (name: string): boolean => {
  const [first, ...rest] = [...name].map((character) => character.codePointAt(0)!);
  return (
    first !== undefined &&
    ts.isIdentifierStart(first, ts.ScriptTarget.Latest) &&
    rest.every((code) => ts.isIdentifierPart(code, ts.ScriptTarget.Latest))
  );
};

/** Export names that are not identifiers use the string form of an import specifier. */
export const moduleExportName = (name: string): ts.ModuleExportName =>
  isIdentifierName(name) ? factory.createIdentifier(name) : factory.createStringLiteral(name);

/** Build `import type { name as alias, ... } from "module";`. */
export const typeImport = (
  moduleSpecifier: string,
  bindings: readonly { readonly alias: string; readonly name: string }[],
): ts.ImportDeclaration =>
  factory.createImportDeclaration(
    undefined,
    factory.createImportClause(
      true,
      undefined,
      factory.createNamedImports(
        bindings.map(({ alias, name }) => {
          const member = moduleExportName(name);
          return ts.isIdentifier(member) && member.text === alias
            ? factory.createImportSpecifier(false, undefined, member)
            : factory.createImportSpecifier(false, member, factory.createIdentifier(alias));
        }),
      ),
    ),
    factory.createStringLiteral(moduleSpecifier),
  );

/** Build a flat union; the printer would parenthesize a nested union. */
export const union = (types: readonly ts.TypeNode[]): ts.UnionTypeNode =>
  factory.createUnionTypeNode(
    types.flatMap((type) => (ts.isUnionTypeNode(type) ? type.types : [type])),
  );

const collectImports = (
  value: TypeScriptValueType,
  imports: Map<string, TypeScriptImportReference>,
): void => {
  switch (value.kind) {
    case "array":
      collectImports(value.element, imports);
      break;
    case "object":
      for (const property of value.properties) {
        collectImports(property.value, imports);
      }
      break;
    case "brand":
      imports.set(importKey(brandImport), brandImport);
      collectImports(value.base, imports);
      break;
    case "external":
      imports.set(importKey(value.reference), value.reference);
      break;
    case "union":
      for (const member of value.members) {
        collectImports(member, imports);
      }
      break;
  }
};

const negative = (operand: ts.NumericLiteral | ts.BigIntLiteral) =>
  factory.createPrefixUnaryExpression(ts.SyntaxKind.MinusToken, operand);

const renderLiteral = (value: bigint | boolean | number | string): ts.LiteralTypeNode => {
  switch (typeof value) {
    case "bigint": {
      const literal = factory.createBigIntLiteral(`${value < 0n ? -value : value}n`);
      return factory.createLiteralTypeNode(value < 0n ? negative(literal) : literal);
    }
    case "boolean":
      return factory.createLiteralTypeNode(value ? factory.createTrue() : factory.createFalse());
    case "number": {
      if (!Number.isFinite(value)) {
        throw new CodegenError({
          code: "invalid-typescript-literal",
          message: "A TypeScript numeric literal must be finite.",
        });
      }
      const literal = factory.createNumericLiteral(Math.abs(value));
      const signed = value < 0 || Object.is(value, -0);
      return factory.createLiteralTypeNode(signed ? negative(literal) : literal);
    }
    case "string":
      return factory.createLiteralTypeNode(factory.createStringLiteral(value));
  }
};

const keywords = {
  bigint: ts.SyntaxKind.BigIntKeyword,
  boolean: ts.SyntaxKind.BooleanKeyword,
  number: ts.SyntaxKind.NumberKeyword,
  string: ts.SyntaxKind.StringKeyword,
} as const;

export interface RenderedValueTypes {
  readonly imports: readonly ts.ImportDeclaration[];
  readonly namedTypes: readonly ts.TypeAliasDeclaration[];
  /** Type nodes in the order of the supplied values. */
  readonly values: readonly ts.TypeNode[];
}

/** Render mapped values with all declarations sharing one type namespace. */
export const renderValueTypes = (
  namedTypes: readonly TypeScriptNamedType[],
  values: readonly TypeScriptValueType[],
  reservedNames: readonly string[] = [],
): RenderedValueTypes => {
  const used = new Set(["Date", "Uint8Array", ...reservedNames]);
  const definitions = new Map<string, { alias: string; value: TypeScriptValueType }>();
  for (const { id, name, value } of [...namedTypes].sort((a, b) => compare(a.id, b.id))) {
    if (definitions.has(id)) {
      throw new CodegenError({
        code: "duplicate-typescript-type",
        message: `Duplicate TypeScript named type ID ${quote(id)}.`,
      });
    }
    definitions.set(id, { alias: allocateAlias(name, used), value });
  }

  const references = new Map<string, TypeScriptImportReference>();
  for (const { value } of definitions.values()) {
    collectImports(value, references);
  }
  for (const value of values) {
    collectImports(value, references);
  }

  const importAliases = new Map<string, string>();
  const imports = [...references]
    .sort(([a], [b]) => compare(a, b))
    .map(([key, { exportName, moduleSpecifier }]) => {
      const alias = allocateAlias(exportName, used);
      importAliases.set(key, alias);
      return typeImport(moduleSpecifier, [{ alias, name: exportName }]);
    });

  const declarations = new Map<string, ts.TypeAliasDeclaration>();
  const visiting = new Set<string>();

  function renderNamedType(id: string): ts.TypeReferenceNode {
    const definition = definitions.get(id);
    if (!definition) {
      throw new CodegenError({
        code: "missing-typescript-type",
        message: `Unknown TypeScript named type ID ${quote(id)}.`,
      });
    }
    if (visiting.has(id)) {
      throw new CodegenError({
        code: "cyclic-typescript-type",
        message: `Cyclic TypeScript named type reference to ${quote(id)}.`,
      });
    }
    if (!declarations.has(id)) {
      visiting.add(id);
      const type = renderValue(definition.value);
      declarations.set(
        id,
        factory.createTypeAliasDeclaration(
          [factory.createModifier(ts.SyntaxKind.ExportKeyword)],
          definition.alias,
          undefined,
          type,
        ),
      );
      visiting.delete(id);
    }
    return factory.createTypeReferenceNode(definition.alias);
  }

  function renderValue(value: TypeScriptValueType): ts.TypeNode {
    switch (value.kind) {
      case "array": {
        const element = renderValue(value.element);
        return factory.createTypeOperatorNode(
          ts.SyntaxKind.ReadonlyKeyword,
          factory.createArrayTypeNode(
            ts.isUnionTypeNode(element) ? factory.createParenthesizedType(element) : element,
          ),
        );
      }
      case "object":
        // Keep each column on one line, with string-literal keys as for table properties.
        return ts.setEmitFlags(
          factory.createTypeLiteralNode(
            value.properties.map(({ name, value }) =>
              factory.createPropertySignature(
                [factory.createModifier(ts.SyntaxKind.ReadonlyKeyword)],
                factory.createStringLiteral(name),
                undefined,
                renderValue(value),
              ),
            ),
          ),
          ts.EmitFlags.SingleLine,
        );
      case "binary":
      case "date":
        return factory.createTypeReferenceNode(value.name);
      case "primitive":
        return factory.createKeywordTypeNode(keywords[value.name]);
      case "brand":
        return factory.createTypeReferenceNode(importAliases.get(importKey(brandImport))!, [
          renderValue(value.base),
          factory.createLiteralTypeNode(factory.createStringLiteral(value.identity)),
        ]);
      case "external":
        return factory.createTypeReferenceNode(importAliases.get(importKey(value.reference))!);
      case "literal":
        return renderLiteral(value.value);
      case "named":
        return renderNamedType(value.id);
      case "null":
        return factory.createLiteralTypeNode(factory.createNull());
      case "union":
        return union(value.members.map(renderValue));
    }
    throw new CodegenError({
      code: "unsupported-typescript-value",
      message: "Unsupported TypeScript value kind.",
    });
  }

  return {
    imports,
    namedTypes: [...definitions.keys()].map((id) => {
      renderNamedType(id);
      return declarations.get(id)!;
    }),
    values: values.map(renderValue),
  };
};
