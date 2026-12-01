import { Effect } from "effect";

import type { SourceNode } from "@uncutsql/codec";
import type {
  LanguageService,
  SchemaDeclaration,
  SchemaDiagnostic,
  SchemaReference,
  SchemaSymbol,
  SchemaSymbolKind,
} from "@uncutsql/core";

import { grammar } from "./grammar.ts";
import { uppercaseAscii } from "./lexer/characters.ts";
import { schema } from "./schema.ts";
import type { Statement } from "./schema.ts";

type MutableSymbol = Omit<SchemaSymbol, "children"> & { children: SchemaSymbol[] };

const kinds: Record<Statement["_tag"], SchemaSymbolKind> = {
  CreateIndex: "index",
  CreateTable: "table",
  CreateTableAs: "table",
  CreateTrigger: "trigger",
  CreateView: "view",
};

/** SQLite compares identifiers with ASCII-only case folding, so keys fold the same way. */
const keyOf = (...parts: string[]) => JSON.stringify(parts.map(uppercaseAscii));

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

const analyze = (source: string) => {
  const declarations: SchemaDeclaration[] = [];
  const diagnostics: SchemaDiagnostic[] = [];
  const references: SchemaReference[] = [];
  const symbols: SchemaSymbol[] = [];
  const occurrences: SchemaReference[] = [];
  const analysis = { declarations, diagnostics, references, symbols };
  const parsed = Effect.runSync(Effect.result(schema.decodeWithSourceMap(source)));
  if (parsed._tag === "Failure") {
    const { message, offset } = parsed.failure;
    diagnostics.push({ end: Math.min(source.length, offset + 1), message, start: offset });
    return analysis;
  }
  const nameOf = (node: SourceNode) =>
    Effect.runSync(grammar.lexical.names.nameIdentifier.decode({ offset: node.start, source }))
      .value;
  for (const [index, statement] of parsed.success.value.entries()) {
    const node = parsed.success.sourceMap[index]!;
    const header = node.children.find((child) => child.kind === "TableReference")!;
    const symbol: MutableSymbol = {
      children: [],
      kind: kinds[statement._tag],
      name: statement.name,
      range: span(node),
      selection: span(header.children.at(-1)!),
    };
    symbols.push(symbol);
    if (statement._tag === "CreateView") {
      for (const column of node.children
        .filter((child) => child.kind === "Identifier")
        .slice(0, statement.columns?.length ?? 0)) {
        symbol.children.push({
          children: [],
          kind: "column",
          name: nameOf(column),
          range: span(column),
          selection: span(column),
        });
      }
    }
    if (statement._tag === "CreateIndex") {
      const namespace = statement.schema ?? "main";
      const target = node.children.find((child) => child.kind === "Identifier");
      if (target !== undefined) {
        occurrences.push({
          end: target.end,
          key: keyOf(namespace, statement.table),
          start: target.start,
        });
      }
      for (const term of descendants(node, "IndexTerm")) {
        const operand = term.children[0];
        const column = operand?.kind === "CollateExpression" ? operand.children[0] : operand;
        const identifiers = column?.children.filter((child) => child.kind === "Identifier");
        if (
          column?.kind === "ColumnReference" &&
          source.slice(term.start, column.start).trim() === "" &&
          identifiers?.length === 1 &&
          identifiers[0]!.start === column.start &&
          identifiers[0]!.end === column.end
        ) {
          occurrences.push({
            end: column.end,
            key: keyOf(namespace, statement.table, nameOf(identifiers[0]!)),
            start: column.start,
          });
        }
      }
    }
    if (statement._tag !== "CreateTable" && statement._tag !== "CreateTableAs") {
      continue;
    }
    const namespace = statement.schema ?? (statement.temporary ? "temp" : "main");
    const renamable = !statement.temporary && uppercaseAscii(namespace) !== "TEMP";
    const tableKey = keyOf(namespace, symbol.name);
    declarations.push({
      key: tableKey,
      selection: symbol.selection,
      ...(renamable ? { nameKey: uppercaseAscii(symbol.name), scope: keyOf(namespace) } : {}),
    });
    for (const column of descendants(node, "ColumnDefinition")) {
      const selection = span(column.children[0]!);
      const name = nameOf(column.children[0]!);
      symbol.children.push({ children: [], kind: "column", name, range: span(column), selection });
      declarations.push({
        key: keyOf(namespace, symbol.name, name),
        selection,
        ...(renamable ? { nameKey: uppercaseAscii(name), scope: tableKey } : {}),
      });
    }
    for (const list of descendants(node, "ConstraintColumns")) {
      const columns = list.children.flatMap((child) =>
        child.kind === "IndexedColumn"
          ? child.children.filter((grand) => grand.kind === "Identifier").slice(0, 1)
          : child.kind === "Identifier"
            ? [child]
            : [],
      );
      for (const column of columns) {
        occurrences.push({
          end: column.end,
          key: keyOf(namespace, symbol.name, nameOf(column)),
          start: column.start,
        });
      }
    }
    for (const clause of descendants(node, "ForeignKeyClause")) {
      const target = clause.children[0]!;
      const table = nameOf(target);
      references.push({ end: target.end, key: keyOf(namespace, table), start: target.start });
      for (const list of descendants(clause, "ReferencedColumns")) {
        for (const column of descendants(list, "Identifier")) {
          references.push({
            end: column.end,
            key: keyOf(namespace, table, nameOf(column)),
            start: column.start,
          });
        }
      }
    }
  }
  // Documents without sites keep the shape they had before occurrences existed.
  return occurrences.length === 0 ? analysis : { ...analysis, occurrences };
};

/** SQLite schema language service: diagnostics, Outline symbols and foreign-key navigation. */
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
