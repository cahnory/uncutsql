import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { SourceNode } from "@uncutsql/codec";
import type {
  LanguageService,
  SchemaAnalysis,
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
import { defaultNamespace } from "./model/identity.ts";
import { rewriteReferences } from "./model/views.ts";
import { trivia } from "./tokens.ts";

type MutableSymbol = Omit<SchemaSymbol, "children"> & { children: SchemaSymbol[] };

/** Built once at module load from the default grammar (ADR 0006 Decision 3). */
const parser = document(grammar.schema, trivia);

const kinds: Readonly<Record<string, SchemaSymbolKind>> = {
  CreateFunction: "function",
  CreateIndex: "index",
  CreateSchema: "namespace",
  CreateTable: "table",
  CreateView: "view",
  DeclareExternalFunction: "function",
  DeclareExternalTable: "table",
};

/** The `detail` of an external declaration: core has no symbol kind for one. */
const externalDetails: Readonly<Record<string, string>> = {
  DeclareExternalFunction: "external function",
  DeclareExternalTable: "external table",
};

/** The statements that declare what their `QualifiedName` names. */
const qualifiedDeclarations: ReadonlySet<string> = new Set([
  "CreateFunction",
  "CreateTable",
  "CreateView",
  "DeclareExternalFunction",
  "DeclareExternalTable",
]);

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

/**
 * The key of the functions named `name` in `schema`. The `pg_proc` prefix cannot be a schema
 * name (`pg_` is reserved), so it never equals a table or column key.
 */
const functionKeyOf = (schema: string, name: string) => keyOf("pg_proc", schema, name);

const span = ({ end, start }: { end: number; start: number }) => ({ end, start });

const identifiers = (node: SourceNode) =>
  node.children.filter((child) => child.kind === "Identifier");

/** Drops the empty optional arrays, so analyses without a rename site keep their shape. */
const trimmed = ({
  occurrences,
  unresolvedNames,
  ...rest
}: SchemaAnalysis & {
  occurrences: SchemaReference[];
  unresolvedNames: SchemaNameUse[];
}): SchemaAnalysis => ({
  ...rest,
  ...(occurrences.length === 0 ? {} : { occurrences }),
  ...(unresolvedNames.length === 0
    ? {}
    : { unresolvedNames: unresolvedNames.toSorted((a, b) => a.start - b.start) }),
});

/**
 * Every `Identifier` node under `node` except those of `skipped` (and their descendants) and of
 * type names and function names, which `FunctionName` nodes hold.
 */
function* identifiersIn(node: SourceNode, skipped: ReadonlySet<SourceNode>): Generator<SourceNode> {
  for (const child of node.children) {
    if (skipped.has(child) || child.kind === "TypeName" || child.kind === "FunctionName") {
      continue;
    }
    if (child.kind === "Identifier") {
      yield child;
    } else {
      yield* identifiersIn(child, skipped);
    }
  }
}

const constraintContexts: Partial<Record<string, SchemaNameContext>> = {
  Check: "check",
  Default: "default",
  Generated: "generated",
};

/** The column definition and table constraint nodes of a `CreateTable`, in element order. */
function* elementNodes(node: SourceNode): Generator<SourceNode> {
  for (const child of node.children) {
    if (child.kind === "ColumnDefinition" || child.kind === "TableConstraint") {
      yield child;
    } else {
      yield* elementNodes(child);
    }
  }
}

const analyze = (source: string): SchemaAnalysis => {
  const analysis = {
    declarations: [] as SchemaDeclaration[],
    diagnostics: [] as SchemaDiagnostic[],
    occurrences: [] as SchemaReference[],
    references: [] as SchemaReference[],
    symbols: [] as SchemaSymbol[],
    unresolvedNames: [] as SchemaNameUse[],
  };
  const parsed = Effect.runSync(Effect.result(parser.decodeWithSourceMap(source)));
  if (parsed._tag === "Failure") {
    const { message, offset } = parsed.failure;
    analysis.diagnostics.push({ end: Math.min(source.length, offset + 1), message, start: offset });
    return trimmed(analysis);
  }
  const nameOf = (node: SourceNode) =>
    Effect.runSync(grammar.names.columnLabel.decode({ offset: node.start, source })).value;
  const report = (context: SchemaNameContext, nodes: Iterable<SourceNode>) => {
    for (const identifier of nodes) {
      analysis.unresolvedNames.push({
        context,
        end: identifier.end,
        nameKey: nameOf(identifier),
        start: identifier.start,
      });
    }
  };
  /** The written schema and the name node of a `QualifiedName` node. */
  const qualified = (node: SourceNode) => {
    const parts = identifiers(node);
    const name = parts.at(-1)!;
    return { name, schema: parts.length > 1 ? nameOf(parts[0]!) : undefined };
  };
  /** The `REFERENCES` target table and columns of the constraints under `node`. */
  const addReferences = (node: SourceNode) => {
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
  };
  /**
   * The tables the `FROM` items under a `CREATE VIEW` read. An unqualified name that a `WITH` of
   * the view shadows anywhere gives no reference.
   */
  const addRelations = (node: SourceNode, statement: unknown) => {
    const shadowed = new Set<unknown>();
    rewriteReferences(statement, (reference, cte) => {
      if (cte) {
        shadowed.add(reference["table"]);
      }
      return reference;
    });
    for (const item of descendants(node, "TableReference")) {
      const target = item.children.find((child) => child.kind === "QualifiedName")!;
      const { name, schema } = qualified(target);
      if (schema === undefined && shadowed.has(nameOf(name))) {
        continue;
      }
      const key = keyOf(schema ?? defaultNamespace, nameOf(name));
      analysis.references.push({ ...span(target), key, selection: span(name) });
    }
  };
  /** The function calls under `node`, resolved once every declaration is known. */
  const calls: {
    readonly name: SourceNode;
    readonly schema: string | undefined;
    readonly span: SourceNode;
  }[] = [];
  const addCalls = (node: SourceNode) => {
    for (const call of descendants(node, "FunctionName")) {
      const parts = identifiers(call);
      calls.push({
        name: parts.at(-1)!,
        schema: parts.length > 1 ? nameOf(parts[0]!) : undefined,
        span: call,
      });
    }
  };
  for (const [position, outer] of parsed.success.sourceMap.entries()) {
    if (outer.kind === "AlterTable") {
      // An out-of-line action declares and outlines nothing. Its foreign key still references, and
      // the altered table and columns are occurrences (ADR 0018 Decision 2), so rename edits them.
      const node = outer.children.find((child) => child.kind === outer.kind) ?? outer;
      addCalls(node);
      const target = node.children.find((child) => child.kind === "QualifiedName")!;
      const { name, schema } = qualified(target);
      const table = [schema ?? defaultNamespace, nameOf(name)];
      analysis.occurrences.push({ ...span(target), key: keyOf(...table), selection: span(name) });
      const statement = parsed.success.value[position] as {
        readonly action: {
          readonly constraint?: { readonly _tag: string; readonly name?: string };
        };
      };
      const constraint = node.children.find((child) => child.kind === "TableConstraint");
      if (constraint === undefined) {
        // `ALTER COLUMN column SET DEFAULT expression`: the column is the first direct identifier.
        const column = identifiers(node)[0]!;
        analysis.occurrences.push({ ...span(column), key: keyOf(...table, nameOf(column)) });
        report("default", identifiersIn(node, new Set([target, column])));
      } else {
        const value = statement.action.constraint;
        const context = constraintContexts[value?._tag ?? ""];
        if (context !== undefined) {
          const label = value?.name === undefined ? undefined : identifiers(constraint)[0];
          report(context, identifiersIn(constraint, new Set(label === undefined ? [] : [label])));
        }
        for (const list of descendants(constraint, "ConstraintColumns")) {
          for (const column of identifiers(list)) {
            analysis.occurrences.push({ ...span(column), key: keyOf(...table, nameOf(column)) });
          }
        }
      }
      addReferences(node);
      continue;
    }
    if (outer.kind === "AlterSequence") {
      // The owner table and column are references, as a foreign key's. The statement declares and
      // outlines nothing: the sequence is not an outline kind.
      const node = outer.children.find((child) => child.kind === outer.kind) ?? outer;
      const owner = identifiers(node);
      const column = owner.at(-1)!;
      const table = owner.at(-2)!;
      const schema = owner.length > 2 ? owner.at(-3) : undefined;
      const key = [schema === undefined ? defaultNamespace : nameOf(schema), nameOf(table)];
      analysis.references.push({
        end: table.end,
        key: keyOf(...key),
        selection: span(table),
        start: (schema ?? table).start,
      });
      analysis.references.push({ ...span(column), key: keyOf(...key, nameOf(column)) });
      continue;
    }
    const kind = kinds[outer.kind];
    if (kind === undefined) {
      continue;
    }
    // The document wraps each statement (with its `;`) around the statement's own node.
    const node = outer.children.find((child) => child.kind === outer.kind) ?? outer;
    const target = node.children.find((child) => child.kind === "QualifiedName");
    const nameNode = qualifiedDeclarations.has(outer.kind)
      ? qualified(target!).name
      : identifiers(node)[0]!;
    const written = target === undefined ? undefined : qualified(target).schema;
    const external = externalDetails[outer.kind];
    const detail =
      external === undefined
        ? written
        : written === undefined
          ? external
          : `${external} in ${written}`;
    const symbol: MutableSymbol = {
      children: [],
      kind,
      name: nameOf(nameNode),
      range: span(outer),
      selection: span(nameNode),
      ...(detail === undefined ? {} : { detail }),
    };
    analysis.symbols.push(symbol);
    addCalls(node);
    if (outer.kind === "CreateFunction" || outer.kind === "DeclareExternalFunction") {
      // Overloads share one key, so a call has every overload as its definition.
      analysis.declarations.push({
        key: functionKeyOf(written ?? defaultNamespace, symbol.name),
        selection: symbol.selection,
      });
    }
    if (outer.kind === "CreateView") {
      // FROM tables are references; their names stay unresolved too, so rename still refuses them.
      addRelations(node, parsed.success.value[position]);
      report("view", identifiersIn(node, new Set([target!])));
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
      // Everything but the index name, the target and the bare column terms: expressions and WHERE.
      const bare = [...descendants(node, "IndexColumn")];
      report("index", identifiersIn(node, new Set([target!, nameNode, ...bare])));
      for (const term of bare) {
        const column = identifiers(term)[0]!;
        analysis.occurrences.push({ ...span(column), key: keyOf(...table, nameOf(column)) });
      }
    }
    if (outer.kind !== "CreateTable" && outer.kind !== "DeclareExternalTable") {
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
    const addColumn = (column: SourceNode) => {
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
    };
    const addKeyColumns = (list: SourceNode) => {
      for (const column of identifiers(list)) {
        analysis.occurrences.push({
          ...span(column),
          key: keyOf(namespace, symbol.name, nameOf(column)),
        });
      }
    };
    if (outer.kind === "DeclareExternalTable") {
      // An element is a column or a key, whose identifiers are its columns; their AST tells which.
      const { elements } = parsed.success.value[position] as {
        readonly elements: readonly { readonly _tag: string }[];
      };
      for (const [order, element] of [...descendants(node, "ExternalElement")].entries()) {
        (elements[order]!._tag === "Column" ? addColumn : addKeyColumns)(element);
      }
      continue;
    }
    for (const column of descendants(node, "ColumnDefinition")) {
      addColumn(column);
    }
    // A constraint's context comes from its AST `_tag`, matched to its node in order.
    const statement = parsed.success.value[position] as {
      readonly elements: readonly {
        readonly _tag: string;
        readonly constraints?: readonly { readonly _tag: string; readonly name?: string }[];
        readonly name?: string;
      }[];
    };
    for (const [order, element] of [...elementNodes(node)].entries()) {
      const value = statement.elements[order];
      const constraints =
        element.kind === "TableConstraint"
          ? [{ node: element, value }]
          : element.children
              .filter((child) => child.kind === "ColumnConstraint")
              .map((child, index) => ({ node: child, value: value?.constraints?.[index] }));
      for (const constraint of constraints) {
        const context = constraintContexts[constraint.value?._tag ?? ""];
        if (context !== undefined) {
          // The constraint label is the first direct identifier, and only a named constraint has one.
          const label =
            constraint.value?.name === undefined ? undefined : identifiers(constraint.node)[0];
          report(
            context,
            identifiersIn(constraint.node, new Set(label === undefined ? [] : [label])),
          );
        }
      }
    }
    for (const list of descendants(node, "ConstraintColumns")) {
      addKeyColumns(list);
    }
    addReferences(node);
  }
  // A call refers to a declared function only; a built-in name has no declaration to go to.
  const declared = new Set(analysis.declarations.map((declaration) => declaration.key));
  for (const call of calls) {
    const key = functionKeyOf(call.schema ?? defaultNamespace, nameOf(call.name));
    if (declared.has(key)) {
      analysis.references.push({
        ...span(call.span),
        key,
        selection: span(call.name),
      });
    }
  }
  return trimmed(analysis);
};

/** The server truncates names longer than this many UTF-8 bytes. */
const maxNameBytes = 63;

/** The semantic name of `input` when it is exactly one complete `ColId` token. */
const identifierToken = (input: string) => {
  const result = Effect.runSync(
    Effect.result(grammar.names.columnId.decode({ offset: 0, source: input })),
  );
  if (result._tag === "Failure") {
    return undefined;
  }
  const token = result.success.nodes[0];
  return token?.kind === "Identifier" && token.start === 0 && token.end === input.length
    ? result.success.value
    : undefined;
};

/** Reads a new table or column name (ADR 0018 Decision 4). Pure, synchronous, never throws. */
const name = (raw: string): SchemaName | undefined => {
  try {
    const input = raw.trim();
    if (input === "" || input.includes("\u0000")) {
      return undefined;
    }
    const token = identifierToken(input);
    const result =
      token === undefined
        ? { nameKey: input, text: `"${input.replaceAll('"', '""')}"` }
        : { nameKey: token, text: input };
    return new TextEncoder().encode(result.nameKey).length > maxNameBytes ? undefined : result;
  } catch {
    return undefined;
  }
};

/** PostgreSQL schema language service: diagnostics, Outline symbols, foreign-key navigation and rename data. */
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
