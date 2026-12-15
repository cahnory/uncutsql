import { Result } from "effect";
import ts from "typescript";

import { CodegenError } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import { brandStatements } from "./brand-declaration.ts";
import { literalExpression } from "./expressions.ts";
import type {
  TypeScriptBrandProperty,
  TypeScriptImportReference,
  TypeScriptNamedType,
  TypeScriptValueType,
} from "./schema.ts";
import { foldNonFiniteBrands } from "./value-walk.ts";

const { factory } = ts;

/** Quote a value for a diagnostic message. */
export const quote = (value: string): string =>
  JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

const importKey = ({ exportName, moduleSpecifier }: TypeScriptImportReference): string =>
  JSON.stringify([moduleSpecifier, exportName]);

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
const moduleExportName = (name: string): ts.ModuleExportName =>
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

/** The key `collectImports` records a brand under: `Brand` is declared, not imported. */
const brandKey = "brand";

const collectImports = (
  value: TypeScriptValueType,
  imports: Map<string, TypeScriptImportReference | undefined>,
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
      imports.set(brandKey, undefined);
      collectImports(value.base, imports);
      break;
    case "limited":
      collectImports(value.value, imports);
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

const renderLiteral = (
  value: bigint | boolean | number | string,
): Result.Result<ts.LiteralTypeNode, CodegenError> =>
  typeof value === "number" && !Number.isFinite(value)
    ? Result.fail(
        new CodegenError({
          code: "invalid-typescript-literal",
          message: "A TypeScript numeric literal must be finite.",
        }),
      )
    : Result.succeed(
        factory.createLiteralTypeNode(literalExpression(value) as ts.LiteralTypeNode["literal"]),
      );

const keywords = {
  bigint: ts.SyntaxKind.BigIntKeyword,
  boolean: ts.SyntaxKind.BooleanKeyword,
  number: ts.SyntaxKind.NumberKeyword,
  string: ts.SyntaxKind.StringKeyword,
} as const;

export interface RenderedValueTypes {
  /** The statements that give the module `Brand` (see brandStatements), when a value is branded. */
  readonly brand: readonly ts.Statement[];
  readonly imports: readonly ts.ImportDeclaration[];
  readonly namedTypes: readonly ts.TypeAliasDeclaration[];
  /** Type nodes in the order of the supplied values. */
  readonly values: readonly ts.TypeNode[];
}

/** Render mapped values with all declarations sharing one type namespace. */
export const renderValueTypes = (
  namedTypes: readonly TypeScriptNamedType[],
  values: readonly TypeScriptValueType[],
  brand: TypeScriptBrandProperty,
  reservedNames: readonly string[] = [],
): Result.Result<RenderedValueTypes, CodegenError> =>
  Result.gen(function* () {
    const used = new Set(["Date", "Uint8Array", ...reservedNames]);
    const definitions = new Map<string, { alias: string; value: TypeScriptValueType }>();
    for (const { id, name, value } of [...namedTypes].sort((a, b) =>
      compareCodePoints(a.id, b.id),
    )) {
      if (definitions.has(id)) {
        return yield* Result.fail(
          new CodegenError({
            code: "duplicate-typescript-type",
            message: `Duplicate TypeScript named type ID ${quote(id)}.`,
          }),
        );
      }
      definitions.set(id, { alias: allocateAlias(name, used), value });
    }

    const references = new Map<string, TypeScriptImportReference | undefined>();
    for (const { value } of definitions.values()) {
      collectImports(value, references);
    }
    const folded = values.map(foldNonFiniteBrands(namedTypes));
    for (const value of folded) {
      collectImports(value, references);
    }

    const brandAlias = references.has(brandKey) ? allocateAlias("Brand", used) : undefined;
    const importAliases = new Map<string, string>();
    const imports = [...references]
      .flatMap(([key, reference]) => (reference === undefined ? [] : [[key, reference] as const]))
      .sort(([a], [b]) => compareCodePoints(a, b))
      .map(([key, { exportName, moduleSpecifier }]) => {
        const alias = allocateAlias(exportName, used);
        importAliases.set(key, alias);
        return typeImport(moduleSpecifier, [{ alias, name: exportName }]);
      });

    const declarations = new Map<string, ts.TypeAliasDeclaration>();
    const visiting = new Set<string>();

    const renderNamedType = (id: string): Result.Result<ts.TypeReferenceNode, CodegenError> =>
      Result.gen(function* () {
        const definition = definitions.get(id);
        if (!definition) {
          return yield* Result.fail(
            new CodegenError({
              code: "missing-typescript-type",
              message: `Unknown TypeScript named type ID ${quote(id)}.`,
            }),
          );
        }
        if (visiting.has(id)) {
          return yield* Result.fail(
            new CodegenError({
              code: "cyclic-typescript-type",
              message: `Cyclic TypeScript named type reference to ${quote(id)}.`,
            }),
          );
        }
        if (!declarations.has(id)) {
          visiting.add(id);
          const type = yield* renderValue(definition.value);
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
      });

    const renderValue = (value: TypeScriptValueType): Result.Result<ts.TypeNode, CodegenError> =>
      Result.gen(function* () {
        switch (value.kind) {
          case "array": {
            const element = yield* renderValue(value.element);
            return factory.createTypeOperatorNode(
              ts.SyntaxKind.ReadonlyKeyword,
              factory.createArrayTypeNode(
                ts.isUnionTypeNode(element) ? factory.createParenthesizedType(element) : element,
              ),
            );
          }
          case "object": {
            const properties = yield* Result.all(
              value.properties.map(({ name, value }) =>
                Result.map(renderValue(value), (type) =>
                  factory.createPropertySignature(
                    [factory.createModifier(ts.SyntaxKind.ReadonlyKeyword)],
                    factory.createStringLiteral(name),
                    undefined,
                    type,
                  ),
                ),
              ),
            );
            // Keep each column on one line, with string-literal keys as for table properties.
            return ts.setEmitFlags(
              factory.createTypeLiteralNode(properties),
              ts.EmitFlags.SingleLine,
            );
          }
          case "binary":
          case "date":
            return factory.createTypeReferenceNode(value.name);
          case "primitive":
            return factory.createKeywordTypeNode(keywords[value.name]);
          case "brand":
            return factory.createTypeReferenceNode(brandAlias!, [
              yield* renderValue(value.base),
              factory.createLiteralTypeNode(factory.createStringLiteral(value.identity)),
            ]);
          case "external":
            return factory.createTypeReferenceNode(importAliases.get(importKey(value.reference))!);
          case "limited":
            return yield* renderValue(value.value);
          case "literal":
            return yield* renderLiteral(value.value);
          case "named":
            return yield* renderNamedType(value.id);
          case "null":
            return factory.createLiteralTypeNode(factory.createNull());
          case "union":
            return union(yield* Result.all(value.members.map(renderValue)));
        }
        return yield* Result.fail(
          new CodegenError({
            code: "unsupported-typescript-value",
            message: "Unsupported TypeScript value kind.",
          }),
        );
      });

    const named: ts.TypeAliasDeclaration[] = [];
    for (const id of definitions.keys()) {
      yield* renderNamedType(id);
      named.push(declarations.get(id)!);
    }
    return {
      brand: brandAlias === undefined ? [] : brandStatements(brand, brandAlias),
      imports,
      namedTypes: named,
      values: yield* Result.all(folded.map(renderValue)),
    };
  });
