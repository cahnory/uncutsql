// Rename target selection for renamePlan in extension.ts. No vscode import.

import type {
  LanguageService,
  SchemaAnalysis,
  SchemaDeclaration,
  SchemaName,
} from "@uncutsql/core";

/** The outcome of selecting a rename target: a refusal, or the declaration and the read new name. */
type RenameTarget =
  | { readonly refusal: string }
  | { readonly declaration: SchemaDeclaration; readonly target: SchemaName | undefined };

/**
 * Selects the unique declaration with `key` (ADR 0018 Decisions 4 and 6) and reads `input` as the
 * new name. The declaration must exist once and carry a `nameKey`, else a refusal. The `nameKey` is
 * passed unchanged as the context of `LanguageService.name`. `target` is `undefined` when the input
 * is not an identifier; the caller decides whether that is a refusal.
 */
export const renameTarget = (
  service: LanguageService,
  analyses: readonly Pick<SchemaAnalysis, "declarations">[],
  key: string,
  input: string,
): RenameTarget => {
  const declared = analyses.flatMap((analysis) =>
    analysis.declarations.filter((declaration) => declaration.key === key),
  );
  const declaration = declared[0];
  if (declared.length !== 1 || declaration?.nameKey === undefined) {
    return {
      refusal:
        declared.length === 0
          ? "Cannot rename: this name is not declared in the project"
          : declared.length > 1
            ? "Cannot rename: this name is declared more than once in the project"
            : "This name cannot be renamed",
    };
  }
  return { declaration, target: service.name?.(input, declaration.nameKey) };
};
