import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { SourceNode } from "@uncutsql/codec";
import { nameSpan } from "@uncutsql/core";
import type {
  LanguageService,
  SchemaAnalysis,
  SchemaCompletion,
  SchemaDeclaration,
  SchemaDiagnostic,
  SchemaName,
  SchemaNameContext,
  SchemaNameUse,
  SchemaReference,
  SchemaSymbol,
  SchemaSymbolKind,
  SourceSpan,
} from "@uncutsql/core";

import type { CommentOn } from "./codecs/comment.ts";
import { isIndexMethod } from "./codecs/create-index.ts";
import type { CreateIndex } from "./codecs/create-index.ts";
import type { CreateTrigger } from "./codecs/create-trigger.ts";
import { punctuation } from "./codecs/lexical.ts";
import { isUserTypeName } from "./codecs/type-name.ts";
import { grammar } from "./grammar.ts";
import { identifierPart } from "./lexer/characters.ts";
import { builtinFunctionNames } from "./model/builtin-functions.ts";
import {
  accessMethodExtension,
  extensionFunctions,
  extensionType,
} from "./model/extensions/catalog.ts";
import { writtenClassExtension } from "./model/extensions/indexes.ts";
import { defaultNamespace } from "./model/identity.ts";
import { rewriteReferences } from "./model/views.ts";
import { trivia } from "./tokens.ts";

type MutableSymbol = Omit<SchemaSymbol, "children"> & { children: SchemaSymbol[] };

/** Built once at module load from the default grammar (ADR 0006 Decision 3). */
const parser = document(grammar.schema, trivia);

const kinds: Readonly<Record<string, SchemaSymbolKind>> = {
  CreateEnumType: "type",
  CreateExtension: "extension",
  CreateFunction: "function",
  CreateIndex: "index",
  CreateSchema: "namespace",
  CreateTable: "table",
  CreateView: "view",
  DeclareExternalExtension: "extension",
  DeclareExternalFunction: "function",
  DeclareExternalTable: "table",
  DeclareExternalType: "type",
};

/** The `detail` of an external declaration: core has no symbol kind for one. */
const externalDetails: Readonly<Record<string, string>> = {
  DeclareExternalExtension: "external extension",
  DeclareExternalFunction: "external function",
  DeclareExternalTable: "external table",
  DeclareExternalType: "external enum",
};

/** The statements that declare what their `QualifiedName` names. */
/** The statements that only use the type they name. */
const typeStatements: ReadonlySet<string> = new Set([
  "AlterTypeAddValue",
  "AlterTypeRename",
  "AlterTypeRenameValue",
  "DropType",
]);

const qualifiedDeclarations: ReadonlySet<string> = new Set([
  "CreateEnumType",
  "CreateFunction",
  "CreateTable",
  "CreateView",
  "DeclareExternalFunction",
  "DeclareExternalTable",
  "DeclareExternalType",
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

/** The key of an extension; like `pg_proc`, `pg_extension` cannot be a schema name. */
const extensionKeyOf = (name: string) => keyOf("pg_extension", name);

/** The key of a type the schema declares; like `pg_proc`, `pg_type` cannot be a schema name. */
const typeKeyOf = (schema: string, name: string) => keyOf("pg_type", schema, name);

const dot = punctuation(".");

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

/**
 * `completing` leaves out the references that are not completion sites (ADR 0025 Decision 5): view
 * `FROM` items and sequence owners.
 */
const analyze = (source: string, completing = false): SchemaAnalysis => {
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
    /** A `COMMENT ON FUNCTION` target, which is unresolved when the document declares no function. */
    readonly comment?: true;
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
  /** A use of an object of `extension`, whether or not the document declares it. */
  const addExtensionUse = (extension: string, use: SourceNode, name: SourceNode = use) => {
    analysis.references.push({
      end: use.end,
      key: extensionKeyOf(extension),
      ...(name === use ? {} : { selection: span(name) }),
      start: use.start,
    });
  };
  const readName = (cursor: { readonly offset: number; readonly source: string }) =>
    Effect.runSync(grammar.names.columnLabel.decode(cursor));
  /** The uses of user type names, resolved once every declaration is known. */
  const typeUses: {
    readonly context: "comment" | "type";
    readonly name: SourceNode;
    readonly schema: string | undefined;
    readonly span: SourceSpan;
  }[] = [];
  /**
   * The extension and user types under `node`. A `TypeName` node has no children, so its name is
   * re-read. `context` is that of an unresolved user type.
   */
  const addTypes = (node: SourceNode, context: "comment" | "type") => {
    for (const type of descendants(node, "TypeName")) {
      // The node may start in the trivia before the name, and extends over modifiers and arrays.
      const first = readName({ offset: type.start, source });
      const separator = Effect.runSync(Effect.result(dot.decode(first.next)));
      const qualifiedName = separator._tag === "Success";
      const last = qualifiedName ? readName(separator.success.next) : first;
      const name = last.nodes[0]!;
      const use = { ...name, start: first.nodes[0]!.start };
      const provided = extensionType(last.value);
      if (provided !== undefined) {
        addExtensionUse(provided.extension.name, use, use.start === name.start ? use : name);
        continue;
      }
      // `regclass` and serial spellings are not type names of the codec, so they fail here.
      const read = Effect.runSync(
        Effect.result(grammar.typeName.decode({ offset: type.start, source })),
      );
      if (read._tag === "Success" && isUserTypeName(read.success.value)) {
        typeUses.push({
          context,
          name,
          schema: qualifiedName ? first.value : undefined,
          span: use,
        });
      }
    }
  };
  /** The extension access method and operator classes of an index; returns their nodes. */
  const addIndexUses = (node: SourceNode, statement: CreateIndex): readonly SourceNode[] => {
    const used: SourceNode[] = [];
    const method = statement.method ?? "btree";
    const provider = isIndexMethod(method) ? undefined : accessMethodExtension(method)?.name;
    if (provider !== undefined) {
      // The index name and the method are the first two direct identifiers.
      const written = identifiers(node)[1]!;
      addExtensionUse(provider, written);
      used.push(written);
    }
    // The first `QualifiedName` is the target; the others are the written classes, in term order.
    const classes = node.children.filter((child) => child.kind === "QualifiedName").slice(1);
    for (const [order, opclass] of statement.terms
      .flatMap((term) => term.opclass ?? [])
      .entries()) {
      const extension = writtenClassExtension(method, opclass);
      if (extension !== undefined) {
        const written = classes[order]!;
        addExtensionUse(extension, written, qualified(written).name);
        used.push(written);
      }
    }
    return used;
  };
  /** A `CREATE TRIGGER`: its declaration and symbol, and the names it uses (ADR 0027 Decision 6). */
  const addTrigger = (outer: SourceNode, statement: CreateTrigger) => {
    const node = outer.children.find((child) => child.kind === outer.kind) ?? outer;
    // The relation comes first and the executed function last; `WHEN` lies between them.
    const written = node.children.filter((child) => child.kind === "QualifiedName");
    const target = written[0]!;
    const executed = written.at(-1)!;
    // The direct identifiers before `ON` are the trigger name and the `UPDATE OF` columns; those
    // after it name transition tables or are arguments.
    const direct = identifiers(node);
    const [nameNode, ...updated] = direct.filter((child) => child.start < target.start);
    const relation = qualified(target);
    const table = [relation.schema ?? defaultNamespace, nameOf(relation.name)];
    const trigger = nameOf(nameNode!);
    analysis.symbols.push({
      children: [],
      detail: `on ${table.join(".")}`,
      kind: "trigger",
      name: trigger,
      range: span(outer),
      selection: span(nameNode!),
    });
    analysis.declarations.push({
      key: keyOf("pg_trigger", ...table, trigger),
      kind: "trigger",
      nameKey: trigger,
      scope: keyOf(...table),
      selection: span(nameNode!),
      text: textOf(trigger),
    });
    analysis.references.push({
      ...span(target),
      key: keyOf(...table),
      selection: span(relation.name),
    });
    const addColumnUse = (column: SourceNode) => {
      analysis.references.push({ ...span(column), key: keyOf(...table, nameOf(column)) });
    };
    updated.forEach(addColumnUse);
    const resolved = new Set<SourceNode>([nameNode!, ...updated, target, executed]);
    for (const reference of descendants(node, "ColumnReference")) {
      const [qualifier, column, ...others] = identifiers(reference);
      if (column !== undefined && others.length === 0 && /^(?:old|new)$/.test(nameOf(qualifier!))) {
        addColumnUse(column);
        resolved.add(reference);
      }
    }
    // A transition table name declares a name that only the function body reads. An identifier
    // argument may name a column, as those of `tsvector_update_trigger` do.
    const afterTarget = direct.filter((child) => child.start > target.start);
    for (const transition of afterTarget.slice(0, statement.referencing?.length ?? 0)) {
      resolved.add(transition);
    }
    report("trigger", identifiersIn(node, resolved));
    addCalls(node);
    const { name, schema } = qualified(executed);
    calls.push({ name, schema, span: executed });
  };
  /** The keys of the views the document creates. */
  const views = new Set<string>();
  /** The `COMMENT ON COLUMN` columns, sorted into references and occurrences once views are known. */
  const commentColumns: { readonly column: SourceNode; readonly relation: string[] }[] = [];
  /**
   * The names of a `COMMENT ON` target (ADR 0029 Decision 1). Index, constraint, sequence and
   * schema names have no declaration and are not reported.
   */
  const addComment = (outer: SourceNode, { target }: CommentOn) => {
    const node = outer.children.find((child) => child.kind === outer.kind) ?? outer;
    const written = node.children.find((child) => child.kind === "QualifiedName");
    /** References the relation of `target`; returns its key parts. */
    const addRelation = (use: SourceSpan, relationName: SourceNode, schema: string | undefined) => {
      const relation = [schema ?? defaultNamespace, nameOf(relationName)];
      analysis.references.push({
        ...span(use),
        key: keyOf(...relation),
        selection: span(relationName),
      });
      return relation;
    };
    switch (target.kind) {
      case "TABLE":
      case "VIEW":
      case "MATERIALIZED VIEW": {
        const { name, schema } = qualified(written!);
        addRelation(written!, name, schema);
        break;
      }
      case "COLUMN": {
        // `[schema.]relation.column`: direct identifiers, without a `QualifiedName`.
        const parts = identifiers(node);
        const column = parts.at(-1)!;
        const table = parts.at(-2)!;
        const schema = parts.at(-3);
        const relation = addRelation(
          { end: table.end, start: (schema ?? table).start },
          table,
          schema === undefined ? undefined : nameOf(schema),
        );
        commentColumns.push({ column, relation });
        break;
      }
      case "CONSTRAINT":
      case "TRIGGER": {
        const { name, schema } = qualified(written!);
        const relation = addRelation(written!, name, schema);
        if (target.kind === "TRIGGER") {
          const trigger = identifiers(node)[0]!;
          analysis.references.push({
            ...span(trigger),
            key: keyOf("pg_trigger", ...relation, nameOf(trigger)),
          });
        }
        break;
      }
      case "TYPE": {
        const { name, schema } = qualified(written!);
        typeUses.push({ context: "comment", name, schema, span: written! });
        break;
      }
      case "FUNCTION": {
        const { name, schema } = qualified(written!);
        calls.push({ comment: true, name, schema, span: written! });
        break;
      }
      case "EXTENSION":
        addExtensionUse(target.name, identifiers(node)[0]!);
        break;
    }
  };
  for (const [position, outer] of parsed.success.sourceMap.entries()) {
    addTypes(outer, outer.kind === "CommentOn" ? "comment" : "type");
    if (outer.kind === "CommentOn") {
      // The statement declares and outlines nothing. Completion in its targets is not offered.
      if (!completing) {
        addComment(outer, parsed.success.value[position] as CommentOn);
      }
      continue;
    }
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
          readonly _tag: string;
          readonly constraint?: { readonly _tag: string; readonly name?: string };
        };
      };
      const constraint = node.children.find((child) => child.kind === "TableConstraint");
      const { _tag: action } = statement.action;
      if (action !== "AddConstraint" && action !== "SetDefault") {
        // The other actions are analyzed only for the altered table.
        addReferences(node);
        continue;
      }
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
      // `OWNED BY NONE`, a rename and options reference no table.
      const { owner: written } = parsed.success.value[position] as { readonly owner?: unknown };
      if (completing || typeof written !== "object") {
        continue;
      }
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
    if (typeStatements.has(outer.kind)) {
      // These statements declare and outline nothing; their labels are data.
      const node = outer.children.find((child) => child.kind === outer.kind) ?? outer;
      const target = node.children.find((child) => child.kind === "QualifiedName")!;
      const { name, schema } = qualified(target);
      typeUses.push({ context: "type", name, schema, span: target });
      continue;
    }
    if (outer.kind === "CreateTrigger") {
      // Completion inside trigger statements is not offered, so none of their names is a site.
      if (!completing) {
        addTrigger(outer, parsed.success.value[position] as CreateTrigger);
      }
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
    const external = externalDetails[outer.kind];
    // An extension's schema is a clause, and `DECLARE EXTERNAL EXTENSION` always writes it.
    const written =
      outer.kind === "CreateExtension"
        ? (parsed.success.value[position] as { readonly schema?: string }).schema
        : target === undefined
          ? undefined
          : qualified(target).schema;
    const detail =
      external === undefined
        ? kind === "type"
          ? "enum"
          : written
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
    if (kind === "extension") {
      // No `nameKey` (the server fixes the name) and no completion `kind`.
      analysis.declarations.push({
        key: extensionKeyOf(symbol.name),
        selection: symbol.selection,
      });
      continue;
    }
    if (kind === "type") {
      // Labels are data: they declare nothing.
      const namespace = written ?? defaultNamespace;
      analysis.declarations.push({
        key: typeKeyOf(namespace, symbol.name),
        kind: "type",
        nameKey: symbol.name,
        scope: keyOf(namespace),
        selection: symbol.selection,
        text: textOf(symbol.name),
      });
      continue;
    }
    addCalls(node);
    if (outer.kind === "CreateFunction" || outer.kind === "DeclareExternalFunction") {
      // Overloads share one key, so a call has every overload as its definition.
      analysis.declarations.push({
        key: functionKeyOf(written ?? defaultNamespace, symbol.name),
        kind: "function",
        selection: symbol.selection,
        text: textOf(symbol.name),
      });
    }
    if (outer.kind === "CreateView") {
      views.add(keyOf(written ?? defaultNamespace, symbol.name));
      // FROM tables are references; their names stay unresolved too, so rename still refuses them.
      if (!completing) {
        addRelations(node, parsed.success.value[position]);
      }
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
      const used = addIndexUses(node, parsed.success.value[position] as CreateIndex);
      report("index", identifiersIn(node, new Set([target!, nameNode, ...bare, ...used])));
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
    const tableText = textOf(symbol.name);
    analysis.declarations.push({
      key: tableKey,
      kind: "table",
      nameKey: symbol.name,
      qualifiedText: `${textOf(namespace)}.${tableText}`,
      scope: keyOf(namespace),
      selection: symbol.selection,
      text: tableText,
    });
    const addColumn = (column: SourceNode) => {
      const first = identifiers(column)[0]!;
      const name = nameOf(first);
      const selection = span(first);
      symbol.children.push({ children: [], kind: "column", name, range: span(column), selection });
      analysis.declarations.push({
        key: keyOf(namespace, symbol.name, name),
        kind: "column",
        nameKey: name,
        scope: tableKey,
        selection,
        text: textOf(name),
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
  // A view column has no declaration, so it is only a rename site. A relation that no view of the
  // document names is read as a table, which another document may declare.
  for (const { column, relation } of commentColumns) {
    const uses = views.has(keyOf(...relation)) ? analysis.occurrences : analysis.references;
    uses.push({ ...span(column), key: keyOf(...relation, nameOf(column)) });
  }
  // A call refers to a function the document declares, else to the extension that provides its
  // name. A built-in name never reaches an extension unless qualified (ADR 0026 Decision 3).
  const declared = new Set(analysis.declarations.map((declaration) => declaration.key));
  for (const call of calls) {
    const called = nameOf(call.name);
    const key = functionKeyOf(call.schema ?? defaultNamespace, called);
    if (declared.has(key)) {
      analysis.references.push({
        ...span(call.span),
        key,
        selection: span(call.name),
      });
    } else if (call.comment) {
      report("comment", [call.name]);
    } else if (
      call.schema !== "pg_catalog" &&
      !(call.schema === undefined && builtinFunctionNames.has(called))
    ) {
      const providers = extensionFunctions(called).map(({ extension }) => extension.name);
      const provider =
        providers.find((extension) => declared.has(extensionKeyOf(extension))) ?? providers[0];
      if (provider !== undefined) {
        addExtensionUse(provider, call.span, call.name);
      }
    }
  }
  // Completion in type positions is not offered, so no type name is a site.
  for (const use of completing ? [] : typeUses) {
    const key = typeKeyOf(use.schema ?? defaultNamespace, nameOf(use.name));
    if (declared.has(key)) {
      analysis.references.push({ ...span(use.span), key, selection: span(use.name) });
    } else {
      report(use.context, [use.name]);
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

const doubleQuoted = (value: string) => `"${value.replaceAll('"', '""')}"`;

/** The SQL text inserted for a declared name: bare only when it reads back as itself. */
const textOf = (value: string) => (identifierToken(value) === value ? value : doubleQuoted(value));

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
        ? { nameKey: input, text: doubleQuoted(input) }
        : { nameKey: token, text: input };
    return new TextEncoder().encode(result.nameKey).length > maxNameBytes ? undefined : result;
  } catch {
    return undefined;
  }
};

const placeholder = "uncutsql_completion";
const closers = [")", "));", ");", ";"];
/** Tried after `(` or `,`: `FOREIGN KEY (` in `CREATE TABLE`, then in `ALTER TABLE ADD`. */
const listTails = [...closers, ") REFERENCES uncutsql_target);", ") REFERENCES uncutsql_target;"];
const setDefaultTail = " SET DEFAULT 0;";
/** Tried after a word or `.`: `CREATE INDEX … ON`, `ALTER TABLE` and `ALTER TABLE t ALTER`. */
const wordTails = [...closers, " (uncutsql_target);", " ADD CHECK (true);", setDefaultTail];
/** The bounds of the backward scan for the start of the statement being typed (ADR 0025). */
const maxBoundaries = 4;
const maxScan = 64 * 1024;

/** The typed prefix: identifier characters ending at `offset`, with one opening quote before them. */
const prefixStart = (source: string, offset: number) => {
  let start = offset;
  while (start > 0 && identifierPart.test(source[start - 1]!)) {
    start -= 1;
  }
  return source[start - 1] === '"' ? start - 1 : start;
};

/** Statement starts before `end`, nearest first: after a `;`, or the document start. */
const boundaries = (source: string, end: number) => {
  const found: number[] = [];
  for (let at = end; at >= Math.max(0, end - maxScan) && found.length < maxBoundaries; at -= 1) {
    if (at === 0 || source[at - 1] === ";") {
      found.push(at);
    }
  }
  return found;
};

/** Completes the statement with a placeholder name and reads the site `analyze` reports for it. */
const complete = (source: string, offset: number): SchemaCompletion | undefined => {
  if (!Number.isInteger(offset) || offset < 0 || offset > source.length) {
    return undefined;
  }
  const start = prefixStart(source, offset);
  let previous = start - 1;
  while (previous >= 0 && /\s/.test(source[previous]!)) {
    previous -= 1;
  }
  const tails = source[previous] === "(" || source[previous] === "," ? listTails : wordTails;
  for (const boundary of boundaries(source, start)) {
    const head = source.slice(boundary, start);
    const end = head.length + placeholder.length;
    let failedBefore = false;
    for (const tail of tails) {
      // No tail repairs a failure before the placeholder, except that an unfinished
      // `ALTER TABLE t ALTER column` is refused at its action, so `SET DEFAULT` is still tried.
      if (failedBefore && tail !== setDefaultTail) {
        continue;
      }
      const analysis = analyze(head + placeholder + tail, true);
      const [failure] = analysis.diagnostics;
      if (failure !== undefined) {
        failedBefore ||= failure.start < head.length;
        continue;
      }
      const site = [...analysis.references, ...(analysis.occurrences ?? [])].find((reference) => {
        const named = nameSpan(reference);
        return named.start === head.length && named.end === end;
      });
      if (site === undefined) {
        continue;
      }
      const parts = JSON.parse(site.key) as string[];
      // Keys are `[schema, table]` or `[schema, table, column]`.
      const expected = parts.length === 3 ? "column" : "table";
      return {
        declarations: analysis.declarations
          .filter((declaration) => declaration.selection.end <= head.length)
          .map((declaration) => ({
            ...declaration,
            selection: {
              end: declaration.selection.end + boundary,
              start: declaration.selection.start + boundary,
            },
          })),
        expected,
        // A table written without a qualifier may name a table of any schema.
        ...(expected === "table" && site.start === head.length ? { qualify: true } : {}),
        scope: JSON.stringify(parts.slice(0, -1)),
        span: { end: offset, start },
      };
    }
  }
  return undefined;
};

/** PostgreSQL schema language service: diagnostics, Outline symbols, foreign-key navigation, rename and completion data. */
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
  complete: (source, offset) => {
    try {
      return complete(source, offset);
    } catch {
      return undefined;
    }
  },
  name,
};
