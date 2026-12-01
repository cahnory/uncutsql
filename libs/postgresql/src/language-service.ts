import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { SourceNode } from "@uncutsql/codec";
import type {
  LanguageService,
  SchemaAnalysis,
  SchemaDeclaration,
  SchemaDiagnostic,
  SchemaReference,
  SchemaSymbol,
  SchemaSymbolKind,
} from "@uncutsql/core";

import { grammar } from "./grammar.ts";
import { defaultNamespace } from "./model/identity.ts";
import { trivia } from "./tokens.ts";

type MutableSymbol = Omit<SchemaSymbol, "children"> & { children: SchemaSymbol[] };

/** Built once at module load from the default grammar (ADR 0006 Decision 3). */
const parser = document(grammar.schema, trivia);

const kinds: Readonly<Record<string, SchemaSymbolKind>> = {
  CreateIndex: "index",
  CreateSchema: "namespace",
  CreateTable: "table",
  CreateView: "view",
};

/** Keys hold semantic names (folded when bare, verbatim when quoted), so core compares them exactly. */
const keyOf = (...parts: string[]) => JSON.stringify(parts);

function* descendants(node: SourceNode, kind: string): Generator<SourceNode> {
  for (const child of node.children) {
    if (child.kind === kind) {
      yield child;
    } else {
      yield* descendants(child, kind);
    }
  }
}

const span = ({ end, start }: { end: number; start: number }) => ({ end, start });

const identifiers = (node: SourceNode) =>
  node.children.filter((child) => child.kind === "Identifier");

/** Drops the empty `occurrences` array, so analyses without a rename site keep their shape. */
const withoutOccurrences = ({
  occurrences: _,
  ...rest
}: SchemaAnalysis & { occurrences: unknown }) => rest as SchemaAnalysis;

const analyze = (source: string): SchemaAnalysis => {
  const analysis = {
    declarations: [] as SchemaDeclaration[],
    diagnostics: [] as SchemaDiagnostic[],
    occurrences: [] as SchemaReference[],
    references: [] as SchemaReference[],
    symbols: [] as SchemaSymbol[],
  };
  const parsed = Effect.runSync(Effect.result(parser.decodeWithSourceMap(source)));
  if (parsed._tag === "Failure") {
    const { message, offset } = parsed.failure;
    analysis.diagnostics.push({ end: Math.min(source.length, offset + 1), message, start: offset });
    return withoutOccurrences(analysis);
  }
  const nameOf = (node: SourceNode) =>
    Effect.runSync(grammar.names.columnLabel.decode({ offset: node.start, source })).value;
  /** The written schema and the name node of a `QualifiedName` node. */
  const qualified = (node: SourceNode) => {
    const parts = identifiers(node);
    const name = parts.at(-1)!;
    return { name, schema: parts.length > 1 ? nameOf(parts[0]!) : undefined };
  };
  for (const outer of parsed.success.sourceMap) {
    const kind = kinds[outer.kind];
    if (kind === undefined) {
      continue;
    }
    // The document wraps each statement (with its `;`) around the statement's own node.
    const node = outer.children.find((child) => child.kind === outer.kind) ?? outer;
    const target = node.children.find((child) => child.kind === "QualifiedName");
    const nameNode =
      outer.kind === "CreateTable" || outer.kind === "CreateView"
        ? qualified(target!).name
        : identifiers(node)[0]!;
    const written = target === undefined ? undefined : qualified(target).schema;
    const symbol: MutableSymbol = {
      children: [],
      kind,
      name: nameOf(nameNode),
      range: span(outer),
      selection: span(nameNode),
      ...(written === undefined ? {} : { detail: written }),
    };
    analysis.symbols.push(symbol);
    if (outer.kind === "CreateView") {
      for (const column of identifiers(node)) {
        symbol.children.push({
          children: [],
          kind: "column",
          name: nameOf(column),
          range: span(column),
          selection: span(column),
        });
      }
    }
    if (outer.kind === "CreateIndex") {
      // The target and bare index columns are occurrences, never references (ADR 0018 Decision 2).
      const { name, schema } = qualified(target!);
      const table = [schema ?? defaultNamespace, nameOf(name)];
      analysis.occurrences.push({ ...span(target!), key: keyOf(...table), selection: span(name) });
      for (const term of descendants(node, "IndexColumn")) {
        const column = identifiers(term)[0]!;
        analysis.occurrences.push({ ...span(column), key: keyOf(...table, nameOf(column)) });
      }
    }
    if (outer.kind !== "CreateTable") {
      continue;
    }
    const namespace = written ?? defaultNamespace;
    const tableKey = keyOf(namespace, symbol.name);
    analysis.declarations.push({
      key: tableKey,
      nameKey: symbol.name,
      scope: keyOf(namespace),
      selection: symbol.selection,
    });
    for (const column of descendants(node, "ColumnDefinition")) {
      const first = identifiers(column)[0]!;
      const name = nameOf(first);
      const selection = span(first);
      symbol.children.push({ children: [], kind: "column", name, range: span(column), selection });
      analysis.declarations.push({
        key: keyOf(namespace, symbol.name, name),
        nameKey: name,
        scope: tableKey,
        selection,
      });
    }
    for (const list of descendants(node, "ConstraintColumns")) {
      for (const column of identifiers(list)) {
        analysis.occurrences.push({
          ...span(column),
          key: keyOf(namespace, symbol.name, nameOf(column)),
        });
      }
    }
    for (const clause of descendants(node, "ReferencesClause")) {
      const reference = clause.children.find((child) => child.kind === "QualifiedName")!;
      const { name, schema } = qualified(reference);
      const table = [schema ?? defaultNamespace, nameOf(name)];
      analysis.references.push({ ...span(reference), key: keyOf(...table), selection: span(name) });
      for (const list of clause.children.filter((child) => child.kind === "ReferencedColumns")) {
        for (const column of descendants(list, "Identifier")) {
          analysis.references.push({ ...span(column), key: keyOf(...table, nameOf(column)) });
        }
      }
    }
  }
  return analysis.occurrences.length === 0 ? withoutOccurrences(analysis) : analysis;
};

/** PostgreSQL schema language service: diagnostics, Outline symbols and foreign-key navigation. */
export const languageService: LanguageService = {
  analyze: (source) => {
    try {
      return analyze(source);
    } catch (error) {
      // The contract is total: an unexpected defect still surfaces as a diagnostic.
      const message = error instanceof Error ? error.message : String(error);
      return {
        declarations: [],
        diagnostics: [{ end: Math.min(source.length, 1), message, start: 0 }],
        references: [],
        symbols: [],
      };
    }
  },
};
