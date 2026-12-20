// Pure rename decisions for the extension host wiring in extension.ts (renamePlan): selecting the
// unique target declaration from the project's analyses, the zero/duplicate/unnamable refusals, and
// reading the new name with the target's opaque nameKey as context. No vscode import: the pure tests
// exercise these exact decisions.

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
 * Selects the unique declaration a rename targets and reads the new name (ADR 0018 Decisions 4 and 6).
 * `analyses` are the project's analyses and `key` the rename site's key; the declarations whose key
 * equals `key` are the candidates. Exactly one candidate must exist and carry a `nameKey`, else the
 * refusal is worded exactly as renamePlan words it. The selected declaration's `nameKey` is forwarded
 * as the opaque previous-name context of `LanguageService.name`: the key is passed exactly and never
 * interpreted, so a service whose `name` ignores the context (PostgreSQL, SQLite) keeps its behavior
 * and a one-argument implementation stays valid, while a dialect whose normalization needs the target
 * context receives it unchanged. An ended lifetime keeps its `nameKey` in the existing
 * `SchemaDeclaration` shape (only `kind` and `subject` are dropped), so it is forwarded like any
 * other. `target` is `undefined` when the input denotes no identifier, including the empty input of a
 * prepare with no new name yet; the caller decides whether that is a refusal.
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
