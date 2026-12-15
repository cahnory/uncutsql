// How a generated module gets its `Brand`: every generator of a project declares it alike, from
// the contract's brand property, so the brands of their modules are the same types.
import ts from "typescript";

import type { TypeScriptBrandProperty } from "./schema.ts";

const { factory } = ts;

const exported = [factory.createModifier(ts.SyntaxKind.ExportKeyword)];

/**
 * The statements that give a generated module `Brand<Base, Identity>`, exported under `alias`:
 * imported from `@uncutsql/typescript` for a symbol property, declared in place for a string one
 * (`Base & { readonly "~uncutsql/brand": Identity }`), which the module then needs no dependency
 * for.
 */
export const brandStatements = (
  property: TypeScriptBrandProperty,
  alias = "Brand",
): readonly ts.Statement[] => {
  if (property.kind === "symbol") {
    const specifier = factory.createImportSpecifier(
      false,
      alias === "Brand" ? undefined : factory.createIdentifier("Brand"),
      factory.createIdentifier(alias),
    );
    return [
      factory.createImportDeclaration(
        undefined,
        factory.createImportClause(true, undefined, factory.createNamedImports([specifier])),
        factory.createStringLiteral("@uncutsql/typescript"),
      ),
      factory.createExportDeclaration(
        undefined,
        true,
        factory.createNamedExports([
          factory.createExportSpecifier(false, undefined, factory.createIdentifier(alias)),
        ]),
      ),
    ];
  }
  const base = factory.createTypeReferenceNode("Base");
  const identity = factory.createTypeReferenceNode("Identity");
  return [
    factory.createTypeAliasDeclaration(
      exported,
      alias,
      [
        factory.createTypeParameterDeclaration(undefined, "Base"),
        factory.createTypeParameterDeclaration(
          undefined,
          "Identity",
          factory.createKeywordTypeNode(ts.SyntaxKind.StringKeyword),
        ),
      ],
      factory.createIntersectionTypeNode([
        base,
        ts.setEmitFlags(
          factory.createTypeLiteralNode([
            factory.createPropertySignature(
              [factory.createModifier(ts.SyntaxKind.ReadonlyKeyword)],
              factory.createStringLiteral(property.name),
              undefined,
              identity,
            ),
          ]),
          ts.EmitFlags.SingleLine,
        ),
      ]),
    ),
  ];
};
