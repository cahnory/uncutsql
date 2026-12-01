import { Effect } from "effect";

import type { SourceNode } from "@uncutsql/codec";
import type {
  LanguageService,
  SchemaDeclaration,
  SchemaDiagnostic,
  SchemaName,
  SchemaNameContext,
  SchemaNameUse,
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

/**
 * Every `Identifier` node under `node`, except function names: those are read as
 * the first child of a `FunctionCall` and never denote a table or column.
 */
function* identifiersIn(node: SourceNode): Generator<SourceNode> {
  for (const child of node.children) {
    if (child.kind !== "Identifier") {
      yield* identifiersIn(child);
    } else if (node.kind !== "FunctionCall" || child.start !== node.start) {
      yield child;
    }
  }
}

const constraintContexts: Partial<Record<string, SchemaNameContext>> = {
  Check: "check",
  Default: "default",
  Generated: "generated",
};

const span = ({ end, start }: { end: number; start: number }) => ({ end, start });

const analyze = (source: string) => {
  const declarations: SchemaDeclaration[] = [];
  const diagnostics: SchemaDiagnostic[] = [];
  const references: SchemaReference[] = [];
  const symbols: SchemaSymbol[] = [];
  const occurrences: SchemaReference[] = [];
  const unresolved: SchemaNameUse[] = [];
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
  const semanticKey = (node: SourceNode) => {
    try {
      return uppercaseAscii(nameOf(node));
    } catch {
      return uppercaseAscii(source.slice(node.start, node.end));
    }
  };
  const report = (context: SchemaNameContext, nodes: Iterable<SourceNode>) => {
    for (const identifier of nodes) {
      unresolved.push({
        context,
        end: identifier.end,
        nameKey: semanticKey(identifier),
        start: identifier.start,
      });
    }
  };
  /** The identifiers of a statement outside its header, which is the name being declared. */
  const afterHeader = (node: SourceNode, header: SourceNode) =>
    identifiersIn({ ...node, children: node.children.filter((child) => child !== header) });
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
      report("view", afterHeader(node, header));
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
    if (statement._tag === "CreateTrigger") {
      report("trigger", afterHeader(node, header));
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
      // The WHERE predicate: everything that is neither the header, the target nor a term.
      for (const child of node.children) {
        if (child !== header && child !== target && child.kind !== "IndexTerm") {
          report("index", identifiersIn({ ...node, children: [child] }));
        }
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
        } else {
          report("index", identifiersIn(term));
        }
      }
    }
    if (statement._tag !== "CreateTable" && statement._tag !== "CreateTableAs") {
      continue;
    }
    const namespace = statement.schema ?? (statement.temporary ? "temp" : "main");
    const renamable = !statement.temporary && uppercaseAscii(namespace) !== "TEMP";
    const tableKey = keyOf(namespace, symbol.name);
    if (!renamable) {
      unresolved.push({
        context: "table",
        end: symbol.selection.end,
        nameKey: uppercaseAscii(symbol.name),
        start: symbol.selection.start,
      });
    }
    if (statement._tag === "CreateTableAs") {
      report("query", afterHeader(node, header));
    } else {
      // A constraint's context comes from its AST tag, matched to its node in order.
      const constraints = [
        ...[...descendants(node, "ColumnDefinition")].flatMap((definition, position) =>
          definition.children
            .filter((child) => child.kind === "ColumnConstraint")
            .map((child, order) => ({
              node: child,
              tag: statement.columns[position]?.constraints[order]?._tag,
            })),
        ),
        ...[...descendants(node, "TableConstraint")].map((child, order) => ({
          node: child,
          tag: statement.tableConstraints[order]?._tag,
        })),
      ];
      for (const constraint of constraints) {
        const context =
          constraint.tag === undefined ? undefined : constraintContexts[constraint.tag];
        // Direct identifiers are the constraint label, which never denotes a column.
        if (context !== undefined) {
          report(
            context,
            constraint.node.children
              .filter((child) => child.kind !== "Identifier")
              .flatMap((child) => [...identifiersIn({ ...constraint.node, children: [child] })]),
          );
        }
      }
    }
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
  return {
    ...analysis,
    ...(occurrences.length === 0 ? {} : { occurrences }),
    ...(unresolved.length === 0
      ? {}
      : { unresolvedNames: unresolved.toSorted((a, b) => a.start - b.start) }),
  };
};

const escapes: Record<string, (value: string) => string> = {
  "'": (value) => `'${value.replaceAll("'", "''")}'`,
  '"': (value) => `"${value.replaceAll('"', '""')}"`,
  "[": (value) => `[${value}]`,
  "`": (value) => `\`${value.replaceAll("`", "``")}\``,
};

/** The semantic name of `input` when it is exactly one identifier token every rename site accepts. */
const identifierToken = (input: string) => {
  const { nameIdentifier, qualifierName, tableKeyColumnName } = grammar.lexical.names;
  let name: string | undefined;
  for (const codec of [nameIdentifier, tableKeyColumnName, qualifierName]) {
    const result = Effect.runSync(Effect.result(codec.decode({ offset: 0, source: input })));
    if (result._tag === "Failure") {
      return undefined;
    }
    name = result.success.value;
    // Re-spelling the name rejects trailing trivia and anything but one whole token.
    if ((escapes[input[0]!]?.(name) ?? name) !== input) {
      return undefined;
    }
  }
  return name;
};

const name = (raw: string): SchemaName | undefined => {
  try {
    const input = raw.trim();
    if (input === "" || input.includes("\u0000")) {
      return undefined;
    }
    const token = identifierToken(input);
    return token === undefined
      ? { nameKey: uppercaseAscii(input), text: `"${input.replaceAll('"', '""')}"` }
      : { nameKey: uppercaseAscii(token), text: input };
  } catch {
    return undefined;
  }
};

/** SQLite schema language service: diagnostics, Outline symbols, foreign-key navigation and rename data. */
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
  name,
};
