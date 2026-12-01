// verbatimModuleSyntax requires type markers, but permits inline markers in exports.
// oxlint's built-in import/consistent-type-specifier-style only covers imports.

interface ExportSpecifier {
  exportKind: "type" | "value";
}

interface RuleContext {
  report(descriptor: { message: string; node: ExportSpecifier }): void;
}

export default {
  meta: { name: "workspace" },
  rules: {
    "separate-type-exports": {
      create(context: RuleContext) {
        return {
          ExportSpecifier(node: ExportSpecifier) {
            if (node.exportKind === "type") {
              context.report({
                message: "Move this type to a separate export type declaration.",
                node,
              });
            }
          },
        };
      },
    },
  },
};
