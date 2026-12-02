/** Zero-based UTF-16 offsets into the analyzed text; `end` is exclusive. */
export interface SourceSpan {
  readonly end: number;
  readonly start: number;
}

export type SchemaSymbolKind =
  | "column"
  | "function"
  | "index"
  | "namespace"
  | "table"
  | "trigger"
  | "view";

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
  /** Opaque, dialect-normalized key of the declared name alone. Its presence makes the declaration renamable. */
  readonly nameKey?: string;
  /** Opaque key of the scope in which the name is unique: a namespace for a table, the table key for a column. */
  readonly scope?: string;
  readonly selection: SourceSpan;
}

export interface SchemaReference extends SourceSpan {
  readonly key: string;
  /** The name token alone, when the span also covers a qualifier (`public.users`). */
  readonly selection?: SourceSpan;
}

/** Where an unresolved identifier token was found. */
export type SchemaNameContext =
  | "check"
  | "default"
  | "generated"
  | "index"
  | "query"
  | "table"
  | "trigger"
  | "view";

/** An identifier token the service does not resolve. `nameKey` is built like `SchemaDeclaration.nameKey`. */
export interface SchemaNameUse extends SourceSpan {
  readonly context: SchemaNameContext;
  readonly nameKey: string;
}

export interface SchemaAnalysis {
  readonly declarations: readonly SchemaDeclaration[];
  readonly diagnostics: readonly SchemaDiagnostic[];
  /** Uses that rename edits but no other feature reads (Decision 2). */
  readonly occurrences?: readonly SchemaReference[];
  readonly references: readonly SchemaReference[];
  readonly symbols: readonly SchemaSymbol[];
  /** Identifier tokens in constructs the service does not resolve (Decision 5). */
  readonly unresolvedNames?: readonly SchemaNameUse[];
}

/** A validated new name: its key and the SQL text written at every edited site. */
export interface SchemaName {
  readonly nameKey: string;
  readonly text: string;
}

export interface LanguageService {
  /** Analyzes one document. Synchronous and total: it never throws, and a parse failure is a diagnostic. */
  readonly analyze: (source: string) => SchemaAnalysis;
  /** Reads a new table or column name. Pure, synchronous and total; `undefined` when no identifier denotes it. */
  readonly name?: (input: string) => SchemaName | undefined;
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

/** The span that rename replaces: `selection` when present, else the reference span. */
export const nameSpan = (reference: SchemaReference): SourceSpan =>
  reference.selection ?? { end: reference.end, start: reference.start };

const contains = (span: SourceSpan, offset: number): boolean =>
  span.start <= offset && offset < span.end;

/** The declaration, reference or occurrence whose name span contains `offset`. */
export const renameSiteAt = (
  analysis: SchemaAnalysis,
  offset: number,
): { readonly key: string; readonly span: SourceSpan } | undefined => {
  const declaration = analysis.declarations.find((candidate) =>
    contains(candidate.selection, offset),
  );
  if (declaration) {
    return { key: declaration.key, span: declaration.selection };
  }
  const site = [...analysis.references, ...(analysis.occurrences ?? [])].find((reference) =>
    contains(nameSpan(reference), offset),
  );
  return site ? { key: site.key, span: nameSpan(site) } : undefined;
};

/** The name spans of every declaration, reference and occurrence with `key`, in document order. */
export const renameSpans = (key: string, analysis: SchemaAnalysis): SourceSpan[] =>
  [
    ...analysis.declarations
      .filter((declaration) => declaration.key === key)
      .map((declaration) => declaration.selection),
    ...[...analysis.references, ...(analysis.occurrences ?? [])]
      .filter((reference) => reference.key === key)
      .map(nameSpan),
  ]
    .map(({ end, start }) => ({ end, start }))
    .sort((left, right) => left.start - right.start);
