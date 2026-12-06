import type { SemanticSubject } from "./semantic.ts";

/** Zero-based UTF-16 offsets into the analyzed text; `end` is exclusive. */
export interface SourceSpan {
  readonly end: number;
  readonly start: number;
}

export type SchemaSymbolKind =
  | "column"
  | "extension"
  | "function"
  | "index"
  | "namespace"
  | "table"
  | "trigger"
  | "type"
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
  /** What is declared. A declaration without `kind` is never a completion candidate. */
  readonly kind?: SchemaSymbolKind;
  /** Opaque, dialect-normalized key of the declared name alone. Its presence makes the declaration renamable. */
  readonly nameKey?: string;
  /** Tables only: SQL text that denotes the table from any namespace, such as `app.orders`. */
  readonly qualifiedText?: string;
  /** Opaque key of the scope in which the name is unique: a namespace for a table, the table key for a column. */
  readonly scope?: string;
  readonly selection: SourceSpan;
  /**
   * Set by the language service on table and column declarations that reach the end of the document.
   * It equals the identity `toDatabaseSchema` gives the object. Absent for dropped, renamed-away or
   * unconverted objects, and when the service omits subjects (only mapper hovers are unavailable).
   */
  readonly subject?: SemanticSubject;
  /** SQL text that denotes the name alone, quoted when the dialect requires it. */
  readonly text?: string;
}

export interface SchemaReference extends SourceSpan {
  readonly key: string;
  /** The name token alone, when the span also covers a qualifier (`public.users`). */
  readonly selection?: SourceSpan;
}

/** Where an unresolved identifier token was found. */
export type SchemaNameContext =
  | "check"
  | "comment"
  | "default"
  | "generated"
  | "index"
  | "query"
  | "table"
  | "trigger"
  | "type"
  | "view";

/** An identifier token the service does not resolve. `nameKey` is built like `SchemaDeclaration.nameKey`. */
export interface SchemaNameUse extends SourceSpan {
  readonly context: SchemaNameContext;
  readonly nameKey: string;
}

export interface SchemaAnalysis<Ast = unknown> {
  /** The document's parse result, equal to what the same module's `Dialect.parse` succeeds with. Absent when parsing failed. */
  readonly ast?: Ast;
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

export type SchemaCompletionKind = "column" | "table";

/** What a completion request expects at the cursor. Keys are opaque, as everywhere else. */
export interface SchemaCompletion {
  /** Declarations of the probed statement, with offsets in `source`, which no analysis holds yet. */
  readonly declarations?: readonly SchemaDeclaration[];
  readonly expected: SchemaCompletionKind;
  /** Table sites only: tables of other namespaces are candidates too, inserted with `qualifiedText`. */
  readonly qualify?: boolean;
  /** The table key for a column; for a table, the namespace key an unqualified name resolves in. */
  readonly scope: string;
  /** The typed prefix the inserted text replaces; empty (`start === end`) when nothing is typed. */
  readonly span: SourceSpan;
}

export interface SchemaCandidate {
  readonly key: string;
  readonly kind: SchemaCompletionKind;
  /** Index in `analyses` of the first analysis that declares `key`. */
  readonly source: number;
  /** The SQL text inserted for the candidate. */
  readonly text: string;
}

export interface LanguageService<Ast = unknown> {
  /**
   * Analyzes one document. Synchronous and total: it never throws. Each diagnostic is either a
   * parse failure or a statement whose precondition fails (it cannot apply). Either kind means the
   * document has errors, which suspends project checks.
   */
  readonly analyze: (source: string) => SchemaAnalysis<Ast>;
  /** The completion context at `offset`. Pure, synchronous and total; `undefined` where no site is known. */
  readonly complete?: (source: string, offset: number) => SchemaCompletion | undefined;
  /** Reads a new table or column name. Pure, synchronous and total; `undefined` when no identifier denotes it. */
  readonly name?: (input: string) => SchemaName | undefined;
}

/**
 * Selects the completion candidates for `completion` from the analyses, in analysis then declaration order.
 * A declaration is a candidate when its `kind` is `expected` and it has `text`, and either its `scope` is the
 * completion's scope (inserting `text`), or the completion sets `qualify`, the declaration is a table with
 * `qualifiedText` and another scope (inserting `qualifiedText`). One candidate per key: the first one wins.
 */
export const completionCandidates = (
  completion: SchemaCompletion,
  analyses: readonly Pick<SchemaAnalysis, "declarations">[],
): SchemaCandidate[] => {
  const keys = new Set<string>();
  const candidates: SchemaCandidate[] = [];
  analyses.forEach((analysis, source) => {
    for (const declaration of analysis.declarations) {
      if (declaration.kind !== completion.expected || keys.has(declaration.key)) {
        continue;
      }
      let text: string | undefined;
      if (declaration.scope === completion.scope) {
        text = declaration.text;
      } else if (
        completion.qualify &&
        declaration.kind === "table" &&
        declaration.qualifiedText !== undefined
      ) {
        text = declaration.qualifiedText;
      }
      if (text === undefined) {
        continue;
      }
      keys.add(declaration.key);
      candidates.push({ key: declaration.key, kind: completion.expected, source, text });
    }
  });
  return candidates;
};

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
