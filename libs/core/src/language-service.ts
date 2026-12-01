/** Zero-based UTF-16 offsets into the analyzed text; `end` is exclusive. */
export interface SourceSpan {
  readonly end: number;
  readonly start: number;
}

export type SchemaSymbolKind = "column" | "index" | "namespace" | "table" | "trigger" | "view";

export interface SchemaSymbol {
  readonly children: readonly SchemaSymbol[];
  /** Short context shown next to the name, such as the written namespace. */
  readonly detail?: string;
  readonly kind: SchemaSymbolKind;
  readonly name: string;
  readonly range: SourceSpan;
  readonly selection: SourceSpan;
}

export interface SchemaDiagnostic extends SourceSpan {
  readonly message: string;
}

/** A declaration that references can target. `key` is opaque and normalized by the dialect. */
export interface SchemaDeclaration {
  readonly key: string;
  readonly selection: SourceSpan;
}

export interface SchemaReference extends SourceSpan {
  readonly key: string;
}

export interface SchemaAnalysis {
  readonly declarations: readonly SchemaDeclaration[];
  readonly diagnostics: readonly SchemaDiagnostic[];
  readonly references: readonly SchemaReference[];
  readonly symbols: readonly SchemaSymbol[];
}

export interface LanguageService {
  /** Analyzes one document. Synchronous and total: it never throws, and a parse failure is a diagnostic. */
  readonly analyze: (source: string) => SchemaAnalysis;
}

/** Returns the first reference whose half-open span contains `offset`. */
export const referenceAt = (
  analysis: SchemaAnalysis,
  offset: number,
): SchemaReference | undefined =>
  analysis.references.find((reference) => reference.start <= offset && offset < reference.end);

/** Returns the first declaration whose half-open selection contains `offset`. */
export const declarationAt = (
  analysis: SchemaAnalysis,
  offset: number,
): SchemaDeclaration | undefined =>
  analysis.declarations.find(
    (declaration) => declaration.selection.start <= offset && offset < declaration.selection.end,
  );

/** Returns the spans of the references whose key equals `key`, then the declaration selections with that key when `includeDeclaration` is set. */
export const referencesTo = (
  key: string,
  analysis: SchemaAnalysis,
  includeDeclaration: boolean,
): SourceSpan[] => [
  ...analysis.references
    .filter((reference) => reference.key === key)
    .map(({ end, start }) => ({ end, start })),
  ...(includeDeclaration
    ? analysis.declarations
        .filter((declaration) => declaration.key === key)
        .map((declaration) => declaration.selection)
    : []),
];

/** Returns the selections of the declarations whose key equals the reference key, in declaration order. */
export const definitions = (reference: SchemaReference, analysis: SchemaAnalysis): SourceSpan[] =>
  analysis.declarations
    .filter((declaration) => declaration.key === reference.key)
    .map((declaration) => declaration.selection);
