import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { SourceNode } from "@uncutsql/codec";
import type {
  LanguageService,
  SchemaAnalysis,
  SchemaCompletion,
  SchemaCompletionKind,
  SchemaContext,
  SchemaDeclaration,
  SchemaDiagnostic,
  SchemaName,
  SchemaNameContext,
  SchemaNameUse,
  SchemaReference,
  SchemaSymbol,
  SchemaSymbolKind,
  SemanticSubject,
  SourceSpan,
} from "@uncutsql/core";
import { followingDiagnostics, followingScript } from "@uncutsql/core";

import type { AlterTable, AlterTableStatementAction } from "./codecs/alter-table.ts";
import type { CommentOn } from "./codecs/comment.ts";
import type { DropForeignTable } from "./codecs/create-foreign-table.ts";
import { isIndexMethod } from "./codecs/create-index.ts";
import type { CreateIndex } from "./codecs/create-index.ts";
import type { CreateSchema } from "./codecs/create-schema.ts";
import type { CreateTrigger } from "./codecs/create-trigger.ts";
import type { DropTable } from "./codecs/drop-table.ts";
import { punctuation } from "./codecs/lexical.ts";
import type { Statement } from "./codecs/schema.ts";
import { isUserTypeName } from "./codecs/type-name.ts";
import { toDatabaseSchema } from "./database.ts";
import { combineDocuments } from "./documents.ts";
import { grammar } from "./grammar.ts";
import { identifierPart } from "./lexer/characters.ts";
import { builtinFunctionNames } from "./model/builtin-functions.ts";
import {
  accessMethodExtension,
  extensionFunctions,
  extensionType,
} from "./model/extensions/catalog.ts";
import { writtenClassExtension } from "./model/extensions/indexes.ts";
import { defaultNamespace, relationIdentity } from "./model/identity.ts";
import { withRunStatements } from "./model/prepared-statements.ts";
import { schemaName } from "./model/schema-elements.ts";
import { searched, searchPathsOf } from "./model/search-path.ts";
import { dropsTemporaries } from "./model/temporary-tables.ts";
import { transactionsOf } from "./model/transactions.ts";
import { rewriteReferences } from "./model/views.ts";
import { scriptDiagnostics } from "./script-diagnostics.ts";
import { keyOf, lifetimes } from "./script-lifetimes.ts";
import type { Key, Lifetime, Space, Table, TableName } from "./script-lifetimes.ts";
import { trivia } from "./tokens.ts";

type MutableSymbol = Omit<SchemaSymbol, "children"> & { children: SchemaSymbol[] };

/** Built once at module load from the default grammar (ADR 0006 Decision 3). */
const parser = document(grammar.schema, trivia);

const parse = (source: string) => Effect.runSync(Effect.result(parser.decodeWithSourceMap(source)));

const parsedOf = (source: string) => {
  const parsed = parse(source);
  return parsed._tag === "Success" ? parsed.success : undefined;
};

const precedingOf = ({ documents }: SchemaContext) => followingScript(documents, parsedOf);

const kinds: Readonly<Record<string, SchemaSymbolKind>> = {
  CreateAggregate: "function",
  CreateBaseType: "type",
  CreateCollation: "type",
  CreateCollationFrom: "type",
  CreateCompositeType: "type",
  CreateDomain: "type",
  CreateEnumType: "type",
  CreateExtension: "extension",
  CreateForeignTable: "table",
  CreateFunction: "function",
  CreateIndex: "index",
  CreateRangeType: "type",
  CreateSchema: "namespace",
  CreateShellType: "type",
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
const qualifiedDeclarations: ReadonlySet<string> = new Set([
  "CreateCollation",
  "CreateBaseType",
  "CreateCollationFrom",
  "CreateCompositeType",
  "CreateDomain",
  "CreateEnumType",
  "CreateForeignTable",
  "CreateFunction",
  "CreateRangeType",
  "CreateShellType",
  "CreateTable",
  "CreateView",
  "DeclareExternalFunction",
  "DeclareExternalTable",
  "DeclareExternalType",
]);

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
}: SchemaAnalysis<never> & {
  occurrences: SchemaReference[];
  unresolvedNames: SchemaNameUse[];
}): SchemaAnalysis<never> => ({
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

/** The column definition, table constraint and `LIKE` nodes of a `CreateTable`, in element order. */
function* elementNodes(node: SourceNode): Generator<SourceNode> {
  for (const child of node.children) {
    if (
      child.kind === "ColumnDefinition" ||
      child.kind === "TableConstraint" ||
      child.kind === "TableLike"
    ) {
      yield child;
    } else {
      yield* elementNodes(child);
    }
  }
}

/** A declaration before its keys are known, with the statements between which its object lives. */
interface Declared {
  readonly born: number;
  /** The statement that ended its object; read once the walk is over. */
  readonly endedAt: () => number | undefined;
  readonly fields: Omit<SchemaDeclaration, "key" | "scope">;
  readonly key: Key;
  readonly scope?: Key;
  /** The identity of a managed object, once its final name is known. */
  readonly subject?: () => SemanticSubject;
}

/** A reference or occurrence before its key is known. */
type Use = Omit<SchemaReference, "key"> & { readonly key: Key };

/** A reference or occurrence where ADR 0025 offers completion. */
interface Site {
  readonly end: number;
  readonly expected: SchemaCompletionKind;
  /** A table written without a qualifier. */
  readonly qualify: boolean;
  readonly scope: Key;
  readonly start: number;
  readonly statement: number;
}

const declaration = (item: Declared, key: string): SchemaDeclaration => ({
  ...item.fields,
  key,
  ...(item.scope === undefined ? {} : { scope: item.scope() }),
});

/** Whether the statement drops or renames, so that a name may have several lifetimes. */
const changes = (statement: Statement) =>
  statement._tag.startsWith("Drop") ||
  statement._tag.endsWith("Rename") ||
  (statement._tag === "AlterView" &&
    (statement.action._tag === "RenameTable" || statement.action._tag === "SetSchema")) ||
  (statement._tag === "AlterMaterializedView" &&
    statement.actions.some(
      (action) => action._tag === "RenameTable" || action._tag === "SetSchema",
    )) ||
  (statement._tag === "AlterTable" &&
    statement.actions.some((action) => /^(?:Drop|Rename)/.test(action._tag)));

/**
 * The names of the relations that have no declaration here (views, indexes, sequences and the
 * indexes of constraints), which a renamed table or type cannot take.
 */
const otherRelations = (
  statements: readonly Statement[],
  createdIn: (statement: number) => string,
) =>
  statements.flatMap((statement, position) => {
    const found = (schema: string | undefined, names: readonly (string | undefined)[]) =>
      names.flatMap((name) =>
        name === undefined ? [] : [{ name, schema: schema ?? createdIn(position) }],
      );
    switch (statement._tag) {
      case "CreateSequence": {
        return found(statement.persistence === "TEMPORARY" ? "pg_temp" : statement.schema, [
          statement.name,
        ]);
      }
      case "CreateIndex":
      case "CreateView": {
        return found(statement.schema, [statement.name]);
      }
      case "AlterSequenceRename": {
        return found(statement.schema, [statement.target]);
      }
      case "AlterSequenceSetSchema": {
        return found(statement.target, [statement.name]);
      }
      case "AlterIndexRename": {
        return found(statement.schema, [statement.target]);
      }
      case "CreateTable": {
        return found(
          statement.schema,
          statement.elements.flatMap((element) =>
            element._tag === "PrimaryKey" || element._tag === "Unique" ? [element.name] : [],
          ),
        );
      }
      case "AlterMaterializedView": {
        return statement.actions.flatMap((action) =>
          action._tag === "RenameTable"
            ? found(statement.schema, [action.target])
            : action._tag === "SetSchema"
              ? found(action.schema, [statement.name])
              : [],
        );
      }
      case "AlterView": {
        return statement.action._tag === "RenameTable"
          ? found(statement.schema, [statement.action.target])
          : statement.action._tag === "SetSchema"
            ? found(statement.action.schema, [statement.name])
            : [];
      }
      case "AlterTable": {
        return statement.actions.flatMap((action) =>
          action._tag === "AddConstraint" &&
          (action.constraint._tag === "PrimaryKey" || action.constraint._tag === "Unique")
            ? found(statement.schema, [action.constraint.name])
            : [],
        );
      }
      default: {
        return [];
      }
    }
  });

/**
 * The analysis of one document, and what completion reads beside it. `completing` leaves out the
 * references that are not completion sites (ADR 0025 Decision 5): view `FROM` items and sequence
 * owners. `probe` is an offset in the statement being completed, which applies even though its
 * placeholder denotes nothing.
 */
const walk = (
  source: string,
  parsed: ReturnType<typeof parse>,
  completing = false,
  probe?: number,
) => {
  const declared: Declared[] = [];
  const diagnostics: SchemaDiagnostic[] = [];
  const occurrences: Use[] = [];
  const references: Use[] = [];
  const symbols: SchemaSymbol[] = [];
  const unresolvedNames: SchemaNameUse[] = [];
  const sites: Site[] = [];
  /** Declarations that cover no position and only take part in the rename clash check. */
  const reserved: SchemaDeclaration[] = [];
  const names = lifetimes(source);

  const result = (includeSubjects: boolean, parseFailure?: number) => {
    const resolved = (uses: readonly Use[]): SchemaReference[] =>
      uses.map((use) => ({ ...use, key: use.key() }));
    const analysis = trimmed({
      declarations: [
        ...declared.map((item): SchemaDeclaration => {
          const found = declaration(item, item.key());
          if (item.endedAt() === undefined) {
            const subject = includeSubjects ? item.subject?.() : undefined;
            return subject === undefined ? found : { ...found, subject };
          }
          // Without a kind, an ended lifetime is no candidate for other documents.
          const { kind: _, ...rest } = found;
          return rest;
        }),
        ...reserved,
      ],
      diagnostics,
      occurrences: resolved(occurrences),
      references: resolved(references),
      symbols,
      unresolvedNames,
    });
    return { analysis, declared, parseFailure, sites };
  };

  if (parsed._tag === "Failure") {
    const { message, offset } = parsed.failure;
    diagnostics.push({ end: Math.min(source.length, offset + 1), message, start: offset });
    return result(false, offset);
  }
  const statements = parsed.success.value;
  const {
    failed: refused,
    hasLocalFailure,
    names: documentNames,
    shown,
  } = scriptDiagnostics(statements);
  const failed = new Set(refused);
  for (const [index, found] of shown) {
    const node = parsed.success.sourceMap[index]!;
    diagnostics.push(...found.map(({ message }) => ({ ...span(node), message })));
  }
  if (probe !== undefined) {
    failed.delete(
      parsed.success.sourceMap.findIndex((node) => node.start <= probe && probe < node.end),
    );
  }
  /** The name a name node of the parsed document reads; its source text if it reads none. */
  const nameOf = (node: SourceNode) => {
    const read = Effect.runSync(
      Effect.result(grammar.names.columnLabel.decode({ offset: node.start, source })),
    );
    return Result.isSuccess(read) ? read.success.value : source.slice(node.start, node.end);
  };
  const report = (context: SchemaNameContext, nodes: Iterable<SourceNode>) => {
    for (const identifier of nodes) {
      unresolvedNames.push({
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
  /** The namespace and name that a `QualifiedName` node denotes. */
  const relationOf = (node: SourceNode, statement: number): readonly [string, string] => {
    const { name, schema } = qualified(node);
    return [schema ?? relationSchema(statement, nameOf(name)), nameOf(name)];
  };
  // The settings an `EXECUTE` changes are those of the statement it runs.
  const effective = withRunStatements(statements);
  const paths = searchPathsOf(effective, transactionsOf(effective));
  /**
   * The schema a name written without one denotes at `statement` under its `search_path`: the
   * first one where the document `declared` it, else the first listed.
   */
  const schemaAt = (statement: number, declared: (schema: string) => boolean): string => {
    const path = paths?.[statement];
    return path === undefined
      ? defaultNamespace
      : (searched(path).find(declared) ?? path[0] ?? "pg_catalog");
  };
  const relationSchema = (statement: number, name: string): string =>
    schemaAt(
      statement,
      (schema) =>
        names.tables.at(keyOf(schema, name), statement) !== undefined ||
        views.has(keyOf(schema, name)),
    );
  const typeSchema = (statement: number, name: string): string =>
    schemaAt(
      statement,
      (schema) => names.types.at(typeKeyOf(schema, name), statement) !== undefined,
    );
  const functionSchema = (statement: number, name: string): string =>
    schemaAt(statement, (schema) =>
      Boolean(names.functions.at(functionKeyOf(schema, name), statement)),
    );
  const documentSchemas = new Set([
    defaultNamespace,
    ...statements.flatMap((item) => (item._tag === "CreateSchema" ? (schemaName(item) ?? []) : [])),
  ]);
  /** The schema an object created without one is in: the first of the path that exists. */
  const createdIn = (statement: number): string => {
    const path = paths?.[statement];
    return path?.find((schema) => documentSchemas.has(schema)) ?? path?.[0] ?? defaultNamespace;
  };

  const site = (
    node: SourceSpan,
    statement: number,
    expected: SchemaCompletionKind,
    scope: Key,
    qualify = false,
  ) => {
    sites.push({ end: node.end, expected, qualify, scope, start: node.start, statement });
  };
  /** A use of a table by its `QualifiedName` node `written`, or by the span `use` around `name`. */
  const tableUse = (uses: Use[], use: SourceSpan, name: SourceNode, key: Key) => {
    uses.push({ ...span(use), key, selection: span(name) });
  };
  /** References or occurrences of the table that `written` names at `statement`. */
  const addTarget = (uses: Use[], written: SourceNode, statement: number, completes = true) => {
    const [namespace, name] = relationOf(written, statement);
    const found = names.tables.at(keyOf(namespace, name), statement);
    const key = names.tableKey(found, namespace, name);
    const token = qualified(written).name;
    tableUse(uses, written, token, key);
    if (completes) {
      site(token, statement, "table", () => keyOf(namespace), written.start === token.start);
    }
    return { found, key, name, namespace };
  };
  /** The key and completion scope of the columns of `namespace.name` at `statement`. */
  const columnsOf = (namespace: string, name: string, statement: number) => {
    const found = names.tables.at(keyOf(namespace, name), statement);
    return {
      key: (column: string) => names.columnKey(found, namespace, name, column, statement),
      scope: found === undefined ? () => keyOf(namespace, name) : names.tableScope(found.table),
    };
  };
  const addColumnUse = (
    uses: Use[],
    node: SourceNode,
    statement: number,
    [namespace, name]: readonly [string, string],
    completes = true,
  ) => {
    const columns = columnsOf(namespace, name, statement);
    uses.push({ ...span(node), key: columns.key(nameOf(node)) });
    if (completes) {
      site(node, statement, "column", columns.scope);
    }
  };

  /** The `REFERENCES` target table and columns of the constraints under `node`. */
  const addReferences = (node: SourceNode, statement: number) => {
    for (const clause of descendants(node, "ReferencesClause")) {
      const target = clause.children.find((child) => child.kind === "QualifiedName")!;
      const { name, namespace } = addTarget(references, target, statement);
      for (const list of clause.children.filter((child) => child.kind === "ReferencedColumns")) {
        for (const column of descendants(list, "Identifier")) {
          addColumnUse(references, column, statement, [namespace, name]);
        }
      }
    }
  };
  /**
   * The `FOR … OF` names under `node`: each is the unaliased `FROM` item of that name before it, so
   * a reference to its table; any other is only a completion site.
   */
  const addLocked = (node: SourceNode, statement: number, completes: boolean) => {
    // By end, so that the alias of a derived table comes after the tables inside it.
    const items = [
      ...descendants(node, "TableReference"),
      ...descendants(node, "DerivedTable"),
    ].toSorted((a, b) => a.end - b.end);
    for (const clause of descendants(node, "LockingClause")) {
      for (const written of clause.children.filter((child) => child.kind === "QualifiedName")) {
        const token = qualified(written).name;
        const item = items.findLast((candidate) => {
          if (candidate.start > written.start) {
            return false;
          }
          // A derived table has no name but its alias.
          const alias = identifiers(candidate)[0];
          const target = candidate.children.find((child) => child.kind === "QualifiedName");
          const named = alias ?? (target && qualified(target).name);
          return named !== undefined && nameOf(named) === nameOf(token);
        });
        const target = item?.children.find((child) => child.kind === "QualifiedName");
        if (item !== undefined && identifiers(item)[0] === undefined) {
          const [namespace, name] = relationOf(target!, statement);
          const found = names.tables.at(keyOf(namespace, name), statement);
          tableUse(references, written, token, names.tableKey(found, namespace, name));
        }
        if (completes) {
          site(token, statement, "table", () => keyOf(schemaAt(statement, () => false)));
        }
      }
    }
  };
  /**
   * The tables the `FROM` items under a `CREATE VIEW` or a query read. An unqualified name that a
   * `WITH` of it shadows anywhere gives no reference. `completes` makes each a completion site.
   */
  const addRelations = (node: SourceNode, value: unknown, statement: number, completes = false) => {
    const shadowed = new Set<unknown>();
    rewriteReferences(value, (reference, cte) => {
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
      addTarget(references, target, statement, completes);
    }
    addLocked(node, statement, completes);
  };
  /** The function calls under `node`, resolved once every declaration is known. */
  const calls: {
    /** A `COMMENT ON FUNCTION` target, which is unresolved when the document declares no function. */
    readonly comment?: true;
    readonly name: SourceNode;
    readonly schema: string | undefined;
    readonly span: SourceNode;
    readonly statement: number;
  }[] = [];
  const addCalls = (node: SourceNode, statement: number) => {
    for (const call of descendants(node, "FunctionName")) {
      const parts = identifiers(call);
      calls.push({
        name: parts.at(-1)!,
        schema: parts.length > 1 ? nameOf(parts[0]!) : undefined,
        span: call,
        statement,
      });
    }
  };
  /** A use of an object of `extension`, whether or not the document declares it. */
  const addExtensionUse = (
    uses: Use[],
    extension: string,
    statement: number,
    use: SourceNode,
    name: SourceNode = use,
  ) => {
    uses.push({
      end: use.end,
      key: names.namedKey(names.extensions, extensionKeyOf(extension), statement),
      ...(name === use ? {} : { selection: span(name) }),
      start: use.start,
    });
  };
  const readName = (cursor: { readonly offset: number; readonly source: string }) =>
    Effect.runSync(Effect.result(grammar.names.columnLabel.decode(cursor)));
  /** The uses of user type names, resolved once every declaration is known. */
  const typeUses: {
    /** The lifetime a `DROP` or rename names, which it may end. */
    readonly bound?: Key;
    readonly context: "comment" | "type";
    readonly name: SourceNode;
    readonly schema: string | undefined;
    readonly span: SourceSpan;
    readonly statement: number;
  }[] = [];
  /**
   * The extension and user types under `node`. A `TypeName` node has no children, so its name is
   * re-read. `context` is that of an unresolved user type.
   */
  const addTypes = (node: SourceNode, context: "comment" | "type", statement: number) => {
    for (const type of descendants(node, "TypeName")) {
      // The node may start in the trivia before the name, and extends over modifiers and arrays.
      const firstRead = readName({ offset: type.start, source });
      if (Result.isFailure(firstRead)) {
        // Every type name starts with a name; a node that does not names no type to record.
        continue;
      }
      const first = firstRead.success;
      const separator = Effect.runSync(Effect.result(dot.decode(first.next)));
      const qualifiedName = separator._tag === "Success";
      const lastRead = qualifiedName ? readName(separator.success.next) : firstRead;
      if (Result.isFailure(lastRead)) {
        continue;
      }
      const last = lastRead.success;
      const name = last.nodes[0]!;
      const use = { ...name, start: first.nodes[0]!.start };
      const provided = extensionType(last.value);
      if (provided !== undefined) {
        addExtensionUse(
          references,
          provided.extension.name,
          statement,
          use,
          use.start === name.start ? use : name,
        );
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
          statement,
        });
      }
    }
  };
  /** The extension access method and operator classes of an index; returns their nodes. */
  const addIndexUses = (
    node: SourceNode,
    value: CreateIndex,
    statement: number,
  ): readonly SourceNode[] => {
    const used: SourceNode[] = [];
    const method = value.method ?? "btree";
    const provider = isIndexMethod(method) ? undefined : accessMethodExtension(method)?.name;
    if (provider !== undefined) {
      // The index name, when written, and the method are the first direct identifiers.
      const written = identifiers(node)[value.name === undefined ? 0 : 1]!;
      addExtensionUse(references, provider, statement, written);
      used.push(written);
    }
    // The first `QualifiedName` is the target; the others are the written classes, in term order.
    const classes = node.children.filter((child) => child.kind === "QualifiedName").slice(1);
    for (const [order, opclass] of value.terms.flatMap((term) => term.opclass ?? []).entries()) {
      const extension = writtenClassExtension(method, opclass);
      if (extension !== undefined) {
        const written = classes[order]!;
        addExtensionUse(references, extension, statement, written, qualified(written).name);
        used.push(written);
      }
    }
    return used;
  };
  /** A `CREATE TRIGGER`: its declaration and symbol, and the names it uses (ADR 0027 Decision 6). */
  const addTrigger = (outer: SourceNode, value: CreateTrigger, statement: number) => {
    const node = outer.children.find((child) => child.kind === outer.kind) ?? outer;
    // The relation comes first and the executed function last; `WHEN` lies between them.
    const written = node.children.filter((child) => child.kind === "QualifiedName");
    const target = written[0]!;
    const executed = written.at(-1)!;
    // The direct identifiers before `ON` are the trigger name and the `UPDATE OF` columns; those
    // after it name transition tables or are arguments.
    const direct = identifiers(node);
    const [nameNode, ...updated] = direct.filter((child) => child.start < target.start);
    const table = relationOf(target, statement);
    const trigger = nameOf(nameNode!);
    symbols.push({
      children: [],
      detail: `on ${table.join(".")}`,
      kind: "trigger",
      name: trigger,
      range: span(outer),
      selection: span(nameNode!),
    });
    const holder = names.holder(table[0], table[1], statement);
    const lifetime = names.declare(holder.triggers, trigger, trigger, statement);
    declared.push({
      born: statement,
      endedAt: () => lifetime.endedAt ?? holder.droppedAt,
      fields: {
        kind: "trigger",
        nameKey: trigger,
        selection: span(nameNode!),
        text: textOf(trigger),
      },
      key: names.triggerKeyOf(holder, lifetime),
      scope: names.tableScope(holder),
    });
    addTarget(references, target, statement, false);
    const addUpdated = (column: SourceNode) => {
      addColumnUse(references, column, statement, table, false);
    };
    updated.forEach(addUpdated);
    const resolved = new Set<SourceNode>([nameNode!, ...updated, target, executed]);
    for (const reference of descendants(node, "ColumnReference")) {
      const [qualifier, column, ...others] = identifiers(reference);
      if (column !== undefined && others.length === 0 && /^(?:old|new)$/.test(nameOf(qualifier!))) {
        addUpdated(column);
        resolved.add(reference);
      }
    }
    // A transition table name declares a name that only the function body reads. An identifier
    // argument may name a column, as those of `tsvector_update_trigger` do.
    const afterTarget = direct.filter((child) => child.start > target.start);
    for (const transition of afterTarget.slice(0, value.referencing?.length ?? 0)) {
      resolved.add(transition);
    }
    report("trigger", identifiersIn(node, resolved));
    addCalls(node, statement);
    const { name, schema } = qualified(executed);
    calls.push({ name, schema, span: executed, statement });
  };
  /** A use of the trigger `name` of the relation `table`. */
  const addTriggerUse = (
    uses: Use[],
    node: SourceNode,
    statement: number,
    [namespace, table]: readonly [string, string],
  ) => {
    const holder = names.holder(namespace, table, statement);
    const name = nameOf(node);
    const found = holder.triggers.at(name, statement);
    uses.push({
      ...span(node),
      key:
        found === undefined
          ? () => keyOf("pg_trigger", namespace, table, name)
          : names.triggerKeyOf(holder, found),
    });
  };
  /** The keys of the views the document creates. */
  const views = new Set<string>();
  /** The `COMMENT ON COLUMN` columns, sorted into references and occurrences once views are known. */
  const commentColumns: {
    readonly column: SourceNode;
    readonly relation: readonly [string, string];
    readonly statement: number;
  }[] = [];
  /**
   * The names of a `COMMENT ON` target (ADR 0029 Decision 1). Index, constraint, sequence and
   * schema names have no declaration and are not reported.
   */
  const addComment = (outer: SourceNode, { target }: CommentOn, statement: number) => {
    const node = outer.children.find((child) => child.kind === outer.kind) ?? outer;
    const written = node.children.find((child) => child.kind === "QualifiedName");
    switch (target.kind) {
      case "TABLE":
      case "VIEW":
      case "MATERIALIZED VIEW": {
        addTarget(references, written!, statement, false);
        break;
      }
      case "COLUMN": {
        // `[schema.]relation.column`: direct identifiers, without a `QualifiedName`.
        const parts = identifiers(node);
        const column = parts.at(-1)!;
        const table = parts.at(-2)!;
        const schema = parts.at(-3);
        const relation = [
          schema === undefined ? relationSchema(statement, nameOf(table)) : nameOf(schema),
          nameOf(table),
        ] as const;
        tableUse(
          references,
          { end: table.end, start: (schema ?? table).start },
          table,
          names.tableKey(names.tables.at(keyOf(...relation), statement), ...relation),
        );
        commentColumns.push({ column, relation, statement });
        break;
      }
      case "CONSTRAINT":
      case "POLICY":
      case "RULE":
      case "TRIGGER": {
        const { name, namespace } = addTarget(references, written!, statement, false);
        if (target.kind === "TRIGGER") {
          addTriggerUse(references, identifiers(node)[0]!, statement, [namespace, name]);
        }
        break;
      }
      case "TYPE": {
        const { name, schema } = qualified(written!);
        typeUses.push({ context: "comment", name, schema, span: written!, statement });
        break;
      }
      case "FUNCTION": {
        const { name, schema } = qualified(written!);
        calls.push({ comment: true, name, schema, span: written!, statement });
        break;
      }
      case "EXTENSION":
        addExtensionUse(references, target.name, statement, identifiers(node)[0]!);
        break;
    }
  };

  const declareTable = (found: TableName, selection: SourceSpan, managed = true) => {
    const { born, name, table } = found;
    const text = textOf(name);
    declared.push({
      born,
      endedAt: () => found.endedAt,
      fields: {
        kind: "table",
        nameKey: name,
        qualifiedText: `${textOf(table.namespace)}.${text}`,
        selection,
        text,
      },
      key: names.tableKey(found, table.namespace, name),
      scope: () => keyOf(table.namespace),
      ...(managed ? { subject: () => ({ table: relationIdentity(table.namespace, name) }) } : {}),
    });
  };
  const declareColumn = (table: Table, statement: number, node: SourceNode, managed = true) => {
    const first = identifiers(node)[0]!;
    const name = nameOf(first);
    declareColumnName(table, statement, name, span(first), managed);
    return name;
  };
  const declareColumnName = (
    table: Table,
    statement: number,
    name: string,
    selection: SourceSpan,
    managed = true,
  ) => {
    const lifetime = names.declare(table.columns, name, name, statement);
    declared.push({
      born: statement,
      endedAt: () => lifetime.endedAt ?? table.droppedAt,
      fields: { kind: "column", nameKey: name, selection, text: textOf(name) },
      key: names.columnKeyOf(table, lifetime),
      scope: names.tableScope(table),
      ...(managed
        ? {
            subject: () => ({
              column: { key: name, table: relationIdentity(table.namespace, table.name) },
            }),
          }
        : {}),
    });
  };
  /** A `type`, `function` or `extension` declaration: a lifetime of `base` in `space`. */
  const declareNamed = (
    space: Space<Lifetime>,
    base: string,
    statement: number,
    fields: Declared["fields"],
    scope?: Key,
  ) => {
    const lifetime = names.declare(space, base, base, statement);
    declared.push({
      born: statement,
      endedAt: () => lifetime.endedAt,
      fields,
      key: () => base + names.ended(lifetime.endedAt, lifetime.id),
      ...(scope === undefined ? {} : { scope }),
    });
  };
  /** The constraint expressions that no reference resolves, with the context their AST tag gives. */
  const reportConstraints = (
    constraints: readonly {
      readonly node: SourceNode;
      readonly value: { readonly _tag: string; readonly name?: string } | undefined;
    }[],
  ) => {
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
  };
  const columnConstraints = (
    definition: SourceNode,
    value:
      | { readonly constraints?: readonly { readonly _tag: string; readonly name?: string }[] }
      | undefined,
  ) =>
    definition.children
      .filter((child) => child.kind === "ColumnConstraint")
      .map((child, order) => ({ node: child, value: value?.constraints?.[order] }));

  /** Temporary tables, which no analysis declares; the value is `ON COMMIT DROP`. */
  const temporaries = new Map<string, boolean>();
  const temporary = (schema: string | undefined, name: string) =>
    (schema === undefined || schema === "pg_temp") && temporaries.has(name);

  /** The table that a statement changes: one of the document, else one of another document. */
  const changed = (namespace: string, name: string) =>
    names.tables.live(keyOf(namespace, name)) ??
    (documentNames.relations.has(`${namespace}.${name}`)
      ? undefined
      : names.external(namespace, name));

  /** `ALTER TABLE`: an action declares and outlines nothing in the Outline. */
  const alterTable = (outer: SourceNode, value: AlterTable, statement: number) => {
    const node = outer.children.find((child) => child.kind === outer.kind) ?? outer;
    addCalls(node, statement);
    const target = node.children.find((child) => child.kind === "QualifiedName")!;
    const { name, namespace } = addTarget(occurrences, target, statement);
    const table = [namespace, name] as const;
    const applies = !failed.has(statement) && !temporary(value.schema, value.table);
    const actionNodes = node.children.filter((child) => child.kind === "AlterTableAction");
    /** One action, read from its own `AlterTableAction` node: its identifiers are its own. */
    const alterAction = (actionNode: SourceNode, action: AlterTableStatementAction) => {
      const direct = identifiers(actionNode);
      switch (action._tag) {
        case "RenameTable": {
          const found = applies ? changed(namespace, name) : undefined;
          if (found !== undefined && !names.tables.live(keyOf(namespace, action.target))) {
            declareTable(names.rename(found, action.target, statement), span(direct.at(-1)!));
          }
          return;
        }
        case "AddColumn": {
          const found = applies ? changed(namespace, name) : undefined;
          const definition = actionNode.children.find(
            (child) => child.kind === "ColumnDefinition",
          )!;
          if (found !== undefined && !found.table.columns.live(action.column.name)) {
            declareColumn(found.table, statement, definition);
          }
          reportConstraints(columnConstraints(definition, action.column));
          addReferences(actionNode, statement);
          return;
        }
        case "DropColumn":
        case "RenameColumn": {
          const column = direct[0]!;
          addColumnUse(occurrences, column, statement, table, false);
          const found = applies ? changed(namespace, name) : undefined;
          if (found === undefined) {
            return;
          }
          const lifetime = found.table.columns.live(nameOf(column));
          if (action._tag === "RenameColumn" && found.table.columns.live(action.target)) {
            return;
          }
          if (lifetime !== undefined) {
            names.end(lifetime, statement);
          }
          if (action._tag === "RenameColumn") {
            declareColumnName(found.table, statement, action.target, span(direct[1]!));
          }
          return;
        }
        case "AttachPartition":
        case "DetachPartition":
        case "Inherit":
        case "NoInherit": {
          const parent = actionNode.children.find((child) => child.kind === "QualifiedName");
          if (parent !== undefined) {
            addTarget(references, parent, statement);
          }
          return;
        }
        case "SetTriggerState": {
          // A named trigger is a use of that trigger; `ALL` and `USER` name nothing.
          if (typeof action.trigger === "object") {
            addTriggerUse(occurrences, direct[0]!, statement, table);
          }
          return;
        }
        case "AlterConstraint":
        case "DropConstraint":
        case "RenameConstraint":
        case "SetConstraintInheritance":
        case "ValidateConstraint":
        // The index it adopts is a relation of the schema, not a column or a constraint.
        case "AddConstraintUsingIndex":
        // The table properties name no column, constraint or table of the document.
        case "ClusterOn":
        case "OwnerTo":
        case "ReplicaIdentity":
        case "ResetParameters":
        case "SetAccessMethod":
        case "SetWithoutCluster":
        case "SetParameters":
        case "SetForceRowSecurity":
        case "SetPersistence":
        case "SetRowSecurity":
        case "SetRule":
        // A composite type is not a document object yet.
        case "Of":
        case "NotOf":
        case "SetTablespace":
        case "SetWithoutOids": {
          return;
        }
        case "AddConstraint": {
          const constraint = actionNode.children.find((child) => child.kind === "TableConstraint")!;
          reportConstraints([{ node: constraint, value: action.constraint }]);
          for (const list of descendants(constraint, "ConstraintColumns")) {
            for (const column of identifiers(list)) {
              addColumnUse(occurrences, column, statement, table);
            }
          }
          addReferences(actionNode, statement);
          return;
        }
        default: {
          // `ALTER COLUMN column …`: the column is the first direct identifier.
          const column = direct[0]!;
          const completes = action._tag === "SetDefault";
          addColumnUse(occurrences, column, statement, table, completes);
          const context =
            action._tag === "SetExpression"
              ? "generated"
              : action._tag === "SetDefault" || action._tag === "AlterColumnType"
                ? "default"
                : undefined;
          if (context !== undefined) {
            report(context, identifiersIn(actionNode, new Set([target, column])));
          }
        }
      }
    };
    for (const [order, action] of value.actions.entries()) {
      alterAction(actionNodes[order]!, action);
    }
  };

  /**
   * The views that `CASCADE` takes with the relations `dropped`: the earlier views that read them,
   * and recursively those that read these. Views are read as written, schema by default namespace.
   */
  const cascadedViews = (dropped: ReadonlySet<string>, statement: number) => {
    const reading = new Set(dropped);
    const taken: (readonly [string, string])[] = [];
    for (let grew = true; grew;) {
      grew = false;
      for (const [at, item] of statements.entries()) {
        if (at >= statement || item._tag !== "CreateView" || failed.has(at)) {
          continue;
        }
        const view = keyOf(item.schema ?? createdIn(at), item.name);
        let reads = false;
        rewriteReferences(item.query, (reference, cte) => {
          if (
            !cte &&
            reading.has(
              keyOf(
                String(reference["schema"] ?? relationSchema(at, String(reference["table"]))),
                String(reference["table"]),
              ),
            )
          ) {
            reads = true;
          }
          return reference;
        });
        if (reads && !reading.has(view)) {
          reading.add(view);
          taken.push([item.schema ?? createdIn(at), item.name]);
          grew = true;
        }
      }
    }
    return taken;
  };

  const dropTables = (node: SourceNode, value: DropForeignTable | DropTable, statement: number) => {
    const targets = node.children.filter((child) => child.kind === "QualifiedName");
    const dropped = new Set<string>();
    for (const [order, item] of value.tables.entries()) {
      if (temporary(item.schema, item.name)) {
        if (!failed.has(statement)) {
          temporaries.delete(item.name);
        }
        continue;
      }
      const { name, namespace } = addTarget(occurrences, targets[order]!, statement, false);
      const found = failed.has(statement) ? undefined : changed(namespace, name);
      if (found !== undefined) {
        names.drop(found, statement);
      }
      dropped.add(keyOf(namespace, name));
    }
    if (value.cascade === true && !failed.has(statement)) {
      for (const [namespace, name] of cascadedViews(dropped, statement)) {
        names.dropHolder(namespace, name, statement);
      }
    }
  };

  /** The overloads each function name has, so that dropping the last one ends it. */
  const overloads = new Map<string, number>();
  const dropFunctions = (node: SourceNode, statement: number) => {
    for (const written of node.children.filter((child) => child.kind === "QualifiedName")) {
      const read = qualified(written);
      const name = nameOf(read.name);
      const namespace = read.schema ?? functionSchema(statement, name);
      const base = functionKeyOf(namespace, name);
      tableUse(
        occurrences,
        written,
        qualified(written).name,
        names.namedKey(names.functions, base, statement),
      );
      const found = names.functions.live(base);
      if (found !== undefined && !failed.has(statement)) {
        const left = (overloads.get(base) ?? 1) - 1;
        overloads.set(base, left);
        if (left <= 0) {
          names.end(found, statement);
        }
      }
    }
  };

  // A rollback restores the temporary tables; the other names of an undone part stay known.
  const transactions = transactionsOf(withRunStatements(statements));
  const savedTemporaries = new Map<number, ReadonlyMap<string, boolean>>();

  /** The statements that declare and outline nothing; returns whether `outer` is one. */
  const other = (outer: SourceNode, value: Statement, statement: number): boolean => {
    const node = outer.children.find((child) => child.kind === outer.kind) ?? outer;
    const applies = !failed.has(statement);
    /** The use of the type that `target` names, with the live declaration of its name. */
    const useType = (target: SourceNode) => {
      const { name, schema } = qualified(target);
      const namespace = schema ?? typeSchema(statement, nameOf(name));
      const base = typeKeyOf(namespace, nameOf(name));
      const known = names.types.at(base, statement);
      typeUses.push({
        ...(known === undefined ? {} : { bound: names.namedKey(names.types, base, statement) }),
        context: "type",
        name,
        schema,
        span: target,
        statement,
      });
      return { found: names.types.live(base), namespace };
    };
    switch (value._tag) {
      // The names of the statement it explains, which declares and outlines nothing here.
      case "Explain": {
        const explained = value.statement as Statement;
        const inner = node.children.find((child) => child.kind === explained._tag) ?? node;
        if (other(inner, explained, statement)) {
          return true;
        }
        const target = inner.children.find((child) => child.kind === "QualifiedName");
        // The relation `CREATE … AS` names is not one yet.
        if (
          target !== undefined &&
          explained._tag !== "CreateTableAs" &&
          explained._tag !== "CreateView"
        ) {
          addTarget(references, target, statement, true);
        }
        addRelations(node, explained, statement, true);
        addCalls(node, statement);
        if (!completing) {
          report("query", identifiersIn(node, new Set()));
        }
        return true;
      }
      case "DeclareCursor":
      case "Execute":
      case "Prepare":
      case "QueryStatement": {
        // A query declares and outlines nothing, and neither does `PREPARE`, `EXECUTE` or a cursor
        // (their names are no schema objects). Its FROM tables are references and completion sites; its other names
        // stay unresolved, so rename refuses them.
        addRelations(node, value, statement, true);
        addCalls(node, statement);
        if (!completing) {
          report("query", identifiersIn(node, new Set()));
        }
        return true;
      }
      case "CopyFrom":
      case "CopyTo":
      case "Merge": {
        // As a query: the target and the source tables are references and completion sites.
        // `COPY (query) TO` has no target of its own.
        const target = node.children.find((child) => child.kind === "QualifiedName");
        if (target !== undefined) {
          addTarget(references, target, statement, true);
        }
        addRelations(node, value, statement, true);
        addCalls(node, statement);
        // The column list and `WHERE` of `COPY … FROM` name columns of its target.
        const resolved = new Set<SourceNode>();
        if (value._tag === "CopyFrom") {
          const relation = relationOf(target!, statement);
          // The list is written before the columns of `FORCE_*`.
          const listed = identifiers(node).slice(0, value.columns?.length ?? 0);
          const filtered = [...descendants(node, "ColumnReference")].map((reference) =>
            identifiers(reference).at(-1)!,
          );
          for (const column of [...listed, ...filtered]) {
            addColumnUse(references, column, statement, relation);
            resolved.add(column);
          }
        }
        if (!completing) {
          report("query", identifiersIn(node, resolved));
        }
        return true;
      }
      // Settings, prepared statement names and cursor names are no schema objects; maintenance and
      // session commands declare and outline nothing.
      case "Checkpoint":
      case "CloseAllCursors":
      case "CloseCursor":
      case "Deallocate":
      case "DeallocateAll":
      case "Fetch":
      // A procedure name is no schema object here, and a `DO` body is another language.
      case "Call":
      case "Do":
      case "Listen":
      case "Load":
      case "Notify":
      case "Unlisten":
      case "ResetAllSettings":
      case "ResetSetting":
      case "SetSetting":
      case "ShowAllSettings":
      case "ShowSetting": {
        return true;
      }
      // Index, schema and tablespace names are not document names; replay reports them.
      case "Cluster":
      case "Reindex": {
        // The table is the last qualified name: `CLUSTER index ON table` writes the index first.
        const named = node.children.findLast((child) => child.kind === "QualifiedName");
        const table = value._tag === "Cluster" ? value.table !== undefined : value.kind === "TABLE";
        if (named !== undefined && table) {
          addTarget(references, named, statement);
        }
        return true;
      }
      case "Analyze":
      case "Vacuum": {
        // The tables and the columns of their lists are references; option words are not names.
        let relation: readonly [string, string] | undefined;
        for (const child of node.children) {
          if (child.kind === "QualifiedName") {
            addTarget(references, child, statement, true);
            relation = relationOf(child, statement);
          } else if (child.kind === "Identifier" && relation !== undefined) {
            addColumnUse(references, child, statement, relation);
          }
        }
        return true;
      }
      case "Discard": {
        if (applies && dropsTemporaries(value)) {
          temporaries.clear();
        }
        return true;
      }
      case "CreateTemporaryTable": {
        if (applies) {
          temporaries.set(value.table.name, value.onCommit === "DROP");
        }
        return true;
      }
      case "Begin":
      case "Commit":
      case "Release":
      case "Rollback":
      case "Savepoint": {
        const { saved, target, unmatched } = transactions[statement]!;
        if (value._tag === "Commit") {
          for (const [name, onCommitDrop] of temporaries) {
            if (onCommitDrop) {
              temporaries.delete(name);
            }
          }
        } else if (value._tag === "Rollback" && unmatched === undefined) {
          temporaries.clear();
          savedTemporaries.get(target!)!.forEach((drop, name) => temporaries.set(name, drop));
        }
        if (saved) {
          savedTemporaries.set(statement, new Map(temporaries));
        }
        return true;
      }
      case "AlterTable": {
        alterTable(outer, value, statement);
        return true;
      }
      case "DropForeignTable":
      case "DropTable": {
        dropTables(node, value, statement);
        return true;
      }
      case "DropView": {
        if (applies) {
          for (const written of node.children.filter((child) => child.kind === "QualifiedName")) {
            const [namespace, name] = relationOf(written, statement);
            names.dropHolder(namespace, name, statement);
          }
        }
        return true;
      }
      case "AlterView": {
        addTarget(
          occurrences,
          node.children.find((child) => child.kind === "QualifiedName")!,
          statement,
          false,
        );
        return true;
      }
      case "DropTrigger": {
        const target = node.children.find((child) => child.kind === "QualifiedName")!;
        const { name, namespace } = addTarget(occurrences, target, statement, false);
        const trigger = identifiers(node)[0]!;
        addTriggerUse(occurrences, trigger, statement, [namespace, name]);
        const found = names.holder(namespace, name, statement).triggers.live(nameOf(trigger));
        if (found !== undefined && applies) {
          names.end(found, statement);
        }
        return true;
      }
      case "DropFunction": {
        dropFunctions(node, statement);
        return true;
      }
      case "AlterExtensionMember":
      case "AlterExtensionSetSchema":
      case "AlterExtensionUpdate": {
        // `ALTER EXTENSION` is one codec for both actions, so its node is not named by the tag.
        const action = node.children.find((child) => child.kind === "AlterExtension") ?? node;
        addExtensionUse(occurrences, value.name, statement, identifiers(action)[0]!);
        return true;
      }
      case "DropExtension": {
        value.extensions.forEach((item, at) => {
          addExtensionUse(occurrences, item.name, statement, identifiers(node)[at]!);
          const found = names.extensions.live(extensionKeyOf(item.name));
          if (found !== undefined && applies) {
            names.end(found, statement);
          }
        });
        return true;
      }
      case "DropType": {
        for (const target of node.children.filter((child) => child.kind === "QualifiedName")) {
          const { found } = useType(target);
          if (applies && found !== undefined) {
            names.end(found, statement);
          }
        }
        return true;
      }
      case "AlterTypeAddValue":
      case "AlterTypeAttributes":
      case "AlterTypeOwner":
      case "AlterTypeRename":
      case "AlterTypeRenameAttribute":
      case "AlterTypeRenameValue":
      case "AlterTypeSet":
      case "AlterTypeSetSchema": {
        // Labels are data.
        const { found, namespace } = useType(
          node.children.find((child) => child.kind === "QualifiedName")!,
        );
        if (!applies || value._tag !== "AlterTypeRename") {
          return true;
        }
        if (found !== undefined) {
          names.end(found, statement);
        }
        if (value._tag === "AlterTypeRename") {
          const renamed = identifiers(node)[0]!;
          declareNamed(
            names.types,
            typeKeyOf(namespace, value.target),
            statement,
            {
              kind: "type",
              nameKey: value.target,
              selection: span(renamed),
              text: textOf(value.target),
            },
            () => keyOf(namespace),
          );
        }
        return true;
      }
      default: {
        return false;
      }
    }
  };

  for (const [position, sourced] of parsed.success.sourceMap.entries()) {
    let outer = sourced;
    let statementValue = statements[position]!;
    // `EXPLAIN ANALYZE` creates its relation: it declares it as the statement written in place.
    const run = effective[position]!._tag;
    if (statementValue._tag === "Explain" && (run === "CreateTableAs" || run === "CreateView")) {
      const node = sourced.children.find((child) => child.kind === sourced.kind) ?? sourced;
      outer = node.children.find((child) => child.kind === run)!;
      statementValue = statementValue.statement as Statement;
    }
    addTypes(outer, outer.kind === "CommentOn" ? "comment" : "type", position);
    if (outer.kind === "CommentOn") {
      // The statement declares and outlines nothing. Completion in its targets is not offered.
      if (!completing) {
        addComment(outer, statementValue as CommentOn, position);
      }
      continue;
    }
    if (outer.kind === "AlterSequenceOptions") {
      // `OWNED BY NONE`, a rename and options reference no table.
      const { options } = parsed.success.value[position] as {
        readonly options?: readonly { readonly _tag: string; readonly owner?: unknown }[];
      };
      const written = options?.find((option) => option._tag === "OwnedBy")?.owner;
      if (completing || typeof written !== "object") {
        continue;
      }
      // The owner table and column are references, as a foreign key's. The statement declares and
      // outlines nothing: the sequence is not an outline kind.
      const node = outer.children.find((child) => child.kind === "AlterSequence") ?? outer;
      const owner = identifiers(node);
      const column = owner.at(-1)!;
      const table = owner.at(-2)!;
      const schema = owner.length > 2 ? owner.at(-3) : undefined;
      const relation = [
        schema === undefined ? relationSchema(position, nameOf(table)) : nameOf(schema),
        nameOf(table),
      ] as const;
      tableUse(
        references,
        { end: table.end, start: (schema ?? table).start },
        table,
        names.tableKey(names.tables.at(keyOf(...relation), position), ...relation),
      );
      addColumnUse(references, column, position, relation, false);
      continue;
    }
    if (outer.kind === "CreateTrigger") {
      // Completion inside trigger statements is not offered, so none of their names is a site.
      if (!completing) {
        addTrigger(outer, statementValue as CreateTrigger, position);
      }
      continue;
    }
    if (outer.kind === "CreateEventTrigger") {
      // An event trigger is in the outline; its function is not resolved here (ADR 0061 Decision 10.3).
      const node = outer.children.find((child) => child.kind === outer.kind) ?? outer;
      const name = identifiers(node)[0]!;
      symbols.push({
        children: [],
        detail: "event trigger",
        kind: "trigger",
        name: nameOf(name),
        range: span(outer),
        selection: span(name),
      });
      continue;
    }
    if (other(outer, statementValue, position)) {
      continue;
    }
    const kind = kinds[outer.kind];
    if (kind === undefined) {
      continue;
    }
    // The document wraps each statement (with its `;`) around the statement's own node.
    const node = outer.children.find((child) => child.kind === outer.kind) ?? outer;
    const target = node.children.find((child) => child.kind === "QualifiedName");
    // An index written without a name declares nothing: replay derives its name. Neither does a
    // schema named only by a role word.
    const unnamed =
      (outer.kind === "CreateIndex" && (statementValue as CreateIndex).name === undefined) ||
      (outer.kind === "CreateSchema" && schemaName(statementValue as CreateSchema) === undefined);
    const nameNode = unnamed
      ? undefined
      : qualifiedDeclarations.has(outer.kind)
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
          ? outer.kind === "CreateCollation" || outer.kind === "CreateCollationFrom"
            ? "collation"
            : outer.kind === "CreateCompositeType"
              ? "composite type"
              : outer.kind === "CreateDomain"
                ? "domain"
                : outer.kind === "CreateShellType"
                  ? "shell type"
                  : outer.kind === "CreateRangeType"
                    ? "range type"
                    : outer.kind === "CreateBaseType"
                      ? "base type"
                      : "enum"
          : written
        : written === undefined
          ? external
          : `${external} in ${written}`;
    const symbol: MutableSymbol = {
      children: [],
      kind,
      name: nameNode === undefined ? "" : nameOf(nameNode),
      range: span(outer),
      selection: span(nameNode ?? target!),
      ...(detail === undefined ? {} : { detail }),
    };
    if (nameNode !== undefined) {
      symbols.push(symbol);
    }
    if (kind === "extension") {
      // No `nameKey` (the server fixes the name) and no completion `kind`.
      declareNamed(names.extensions, extensionKeyOf(symbol.name), position, {
        selection: symbol.selection,
      });
      continue;
    }
    if (outer.kind === "CreateCollation" || outer.kind === "CreateCollationFrom") {
      // A collation is no type: it is in the outline and offers no type name.
      continue;
    }
    if (kind === "type") {
      // Labels are data: they declare nothing.
      const namespace = written ?? createdIn(position);
      declareNamed(
        names.types,
        typeKeyOf(namespace, symbol.name),
        position,
        {
          kind: "type",
          nameKey: symbol.name,
          selection: symbol.selection,
          text: textOf(symbol.name),
        },
        () => keyOf(namespace),
      );
      continue;
    }
    addCalls(node, position);
    if (outer.kind === "CreateFunction" || outer.kind === "DeclareExternalFunction") {
      // Overloads share one key, so a call has every overload as its definition.
      const base = functionKeyOf(written ?? createdIn(position), symbol.name);
      if (!failed.has(position)) {
        overloads.set(base, (names.functions.live(base) ? (overloads.get(base) ?? 0) : 0) + 1);
      }
      declareNamed(names.functions, base, position, {
        kind: "function",
        selection: symbol.selection,
        text: textOf(symbol.name),
      });
    }
    if (outer.kind === "CreateView") {
      views.add(keyOf(written ?? createdIn(position), symbol.name));
      // FROM tables are references; their names stay unresolved too, so rename still refuses them.
      if (!completing) {
        addRelations(node, statementValue, position);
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
      const { name, namespace } = addTarget(occurrences, target!, position);
      // Everything but the index name, the target and the bare column terms: expressions and WHERE.
      const bare = [...descendants(node, "IndexColumn")];
      const used = addIndexUses(node, statementValue as CreateIndex, position);
      report(
        "index",
        identifiersIn(
          node,
          new Set([target!, ...(nameNode === undefined ? [] : [nameNode]), ...bare, ...used]),
        ),
      );
      for (const term of bare) {
        addColumnUse(occurrences, identifiers(term)[0]!, position, [namespace, name]);
      }
    }
    if (
      outer.kind !== "CreateTable" &&
      outer.kind !== "CreateForeignTable" &&
      outer.kind !== "DeclareExternalTable"
    ) {
      continue;
    }
    const namespace = written ?? createdIn(position);
    const found = names.create(namespace, symbol.name, position);
    const managed = outer.kind === "CreateTable" || outer.kind === "CreateForeignTable";
    declareTable(found, symbol.selection, managed);
    const addColumn = (column: SourceNode) => {
      const name = declareColumn(found.table, position, column, managed);
      symbol.children.push({
        children: [],
        kind: "column",
        name,
        range: span(column),
        selection: span(identifiers(column)[0]!),
      });
    };
    const addKeyColumns = (list: SourceNode) => {
      for (const column of identifiers(list)) {
        addColumnUse(occurrences, column, position, [namespace, symbol.name]);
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
    const created = parsed.success.value[position] as {
      readonly elements: readonly {
        readonly _tag: string;
        readonly constraints?: readonly { readonly _tag: string; readonly name?: string }[];
        readonly name?: string;
      }[];
    };
    reportConstraints(
      [...elementNodes(node)].flatMap((element, order) => {
        const value = created.elements[order];
        return element.kind === "TableLike"
          ? []
          : element.kind === "TableConstraint"
            ? [{ node: element, value }]
            : columnConstraints(element, value);
      }),
    );
    for (const list of descendants(node, "ConstraintColumns")) {
      addKeyColumns(list);
    }
    addReferences(node, position);
    // The bare columns of a partition key are columns of the table being created; the rest of the
    // key (expressions, operator classes) is reported as an index's is.
    for (const key of descendants(node, "PartitionBy")) {
      const bare = [...descendants(key, "IndexColumn")];
      bare.forEach(addKeyColumns);
      report("index", identifiersIn(key, new Set(bare)));
    }
    // The parents of INHERITS follow the table's own name.
    for (const parent of node.children.filter((child) => child.kind === "QualifiedName").slice(1)) {
      addTarget(references, parent, position);
    }
    // The source of a LIKE element is a table the statement reads.
    for (const like of descendants(node, "TableLike")) {
      addTarget(
        references,
        like.children.find((child) => child.kind === "QualifiedName")!,
        position,
      );
    }
  }
  // A view column has no declaration, so it is only a rename site. A relation that no view of the
  // document names is read as a table, which another document may declare.
  for (const { column, relation, statement } of commentColumns) {
    const uses = views.has(keyOf(...relation)) ? occurrences : references;
    addColumnUse(uses, column, statement, relation, false);
  }
  // A call refers to a function the document declares, else to the extension that provides its
  // name. A built-in name never reaches an extension unless qualified (ADR 0026 Decision 3).
  for (const call of calls) {
    const called = nameOf(call.name);
    const key = functionKeyOf(call.schema ?? functionSchema(call.statement, called), called);
    if (names.functions.at(key, call.statement)) {
      tableUse(
        references,
        call.span,
        call.name,
        names.namedKey(names.functions, key, call.statement),
      );
    } else if (call.comment) {
      report("comment", [call.name]);
    } else if (
      call.schema !== "pg_catalog" &&
      !(call.schema === undefined && builtinFunctionNames().has(called))
    ) {
      const providers = extensionFunctions(called).map(({ extension }) => extension.name);
      const provider =
        providers.find((extension) => names.extensions.has(extensionKeyOf(extension))) ??
        providers[0];
      if (provider !== undefined) {
        addExtensionUse(references, provider, call.statement, call.span, call.name);
      }
    }
  }
  // Completion in type positions is not offered, so no type name is a site.
  for (const use of completing ? [] : typeUses) {
    const base = typeKeyOf(
      use.schema ?? typeSchema(use.statement, nameOf(use.name)),
      nameOf(use.name),
    );
    if (use.bound !== undefined || names.types.at(base, use.statement)) {
      tableUse(
        references,
        use.span,
        use.name,
        use.bound ?? names.namedKey(names.types, base, use.statement),
      );
    } else {
      report(use.context, [use.name]);
    }
  }
  // In a script that drops or renames, a table rename must not take the name of another relation.
  if (statements.some(changes)) {
    for (const [index, { name, schema }] of otherRelations(statements, createdIn).entries()) {
      reserved.push({
        key: keyOf(schema, name) + names.suffix(-index - 1),
        nameKey: name,
        scope: keyOf(schema),
        selection: { end: 0, start: 0 },
      });
    }
  }
  return result(!completing && !hasLocalFailure);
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
/** Tried after a word or `.`: `CREATE INDEX … ON`, `ALTER TABLE`, `ALTER TABLE t ALTER` and `PARTITION OF`. */
const wordTails = [
  ...closers,
  " (uncutsql_target);",
  " ADD CHECK (true);",
  setDefaultTail,
  " DEFAULT;",
];
/** Tried too in a `MERGE`, which is not complete before its first `WHEN` action. */
const mergeTails = [
  " USING uncutsql_target ON TRUE WHEN MATCHED THEN DELETE;",
  " ON TRUE WHEN MATCHED THEN DELETE;",
  ") WHEN MATCHED THEN DELETE;",
  ") THEN DELETE;",
];
/** Tried too in a `COPY`, which is not complete before its direction. */
const copyTails = [" FROM STDIN;", ") FROM STDIN;"];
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

/** The completed statement in its document: `source` offsets of `text` are `original(offset)`. */
interface Probe {
  /** Where the probed statement starts in `text`. */
  readonly boundary: number;
  /** The `source` offsets of a span of `text` that is in `source`, or in a context document. */
  readonly original: (span: SourceSpan) => (SourceSpan & { document?: number }) | undefined;
}

/** The completion that the site at the placeholder of `probe` gives. */
const completionAt = (
  walked: ReturnType<typeof walk>,
  probe: Probe,
  head: number,
): Omit<SchemaCompletion, "span"> | undefined => {
  const start = probe.boundary + head;
  const found = walked.sites.find(
    (item) => item.start === start && item.end === start + placeholder.length,
  );
  if (found === undefined) {
    return undefined;
  }
  // Every reference resolves at its statement (ADR 0036 Decision 3).
  const visible = walked.declared.filter((item) => {
    const end = item.endedAt();
    return item.born <= found.statement && (end === undefined || end > found.statement);
  });
  return {
    declarations: visible.flatMap((item) => {
      const original = probe.original(item.fields.selection);
      if (original === undefined) {
        return [];
      }
      // An earlier lifetime shares the candidate of a later one of the same name.
      const later =
        item.endedAt() === undefined
          ? undefined
          : walked.declared.find(
              (other) =>
                other.endedAt() === undefined &&
                other.fields.kind === item.fields.kind &&
                other.fields.nameKey === item.fields.nameKey &&
                other.scope?.() === item.scope?.(),
            );
      const { document, ...selection } = original;
      return [
        {
          ...declaration(item, (later ?? item).key()),
          ...(document === undefined ? {} : { document }),
          selection,
        },
      ];
    }),
    expected: found.expected,
    // A table written without a qualifier may name a table of any schema.
    ...(found.qualify ? { qualify: true } : {}),
    scope: found.scope(),
  };
};

/**
 * The completion with the statements around the probed one, which ALTER and DROP make relevant;
 * `undefined` when they do not parse.
 */
const inDocument = (
  source: string,
  offset: number,
  boundary: number,
  head: string,
  tail: string,
  preceding?: ReturnType<typeof precedingOf>,
) => {
  const repaired = head + placeholder + tail + (tail.endsWith(";") ? "" : ";");
  const next = source.indexOf(";", offset);
  const rest = next === -1 ? source.length : next + 1;
  for (const after of [source.slice(rest), ""]) {
    const text = source.slice(0, boundary) + repaired + after;
    const base = preceding?.base ?? 0;
    const script = preceding?.script(text);
    if (preceding && !script) {
      continue;
    }
    const walked = walk(
      script?.text ?? text,
      script ? (Result.succeed(script.parsed) as ReturnType<typeof parse>) : parse(text),
      true,
      base + boundary + head.length,
    );
    if (walked.parseFailure !== undefined) {
      continue;
    }
    const resumed = boundary + repaired.length;
    return completionAt(
      walked,
      {
        boundary: base + boundary,
        original: (found) => {
          if (preceding && found.start < base) {
            return preceding.locate(found);
          }
          const start = found.start - base;
          const end = found.end - base;
          return end <= boundary + head.length
            ? { end, start }
            : start >= resumed
              ? { end: end - resumed + rest, start: start - resumed + rest }
              : undefined;
        },
      },
      head.length,
    );
  }
  return undefined;
};

/** Completes the statement with a placeholder name and reads the site the walk reports for it. */
const complete = (
  source: string,
  offset: number,
  context?: SchemaContext,
): SchemaCompletion | undefined => {
  if (!Number.isInteger(offset) || offset < 0 || offset > source.length) {
    return undefined;
  }
  const start = prefixStart(source, offset);
  const preceding = context && precedingOf(context);
  let previous = start - 1;
  while (previous >= 0 && /\s/.test(source[previous]!)) {
    previous -= 1;
  }
  const tails = source[previous] === "(" || source[previous] === "," ? listTails : wordTails;
  for (const boundary of boundaries(source, start)) {
    const head = source.slice(boundary, start);
    let failedBefore = false;
    const more = /\bMERGE\b/i.test(head) ? mergeTails : /\bCOPY\b/i.test(head) ? copyTails : [];
    for (const tail of [...tails, ...more]) {
      // No tail repairs a failure before the placeholder, except that an unfinished
      // `ALTER TABLE t ALTER column` is refused at its action, so `SET DEFAULT` is still tried.
      if (failedBefore && tail !== setDefaultTail) {
        continue;
      }
      const text = head + placeholder + tail;
      const walked = walk(text, parse(text), true, head.length);
      if (walked.parseFailure !== undefined) {
        failedBefore ||= walked.parseFailure < head.length;
        continue;
      }
      const alone = completionAt(
        walked,
        {
          boundary: 0,
          original: ({ end, start }) =>
            end <= head.length ? { end: end + boundary, start: start + boundary } : undefined,
        },
        head.length,
      );
      if (alone === undefined) {
        continue;
      }
      // Without ALTER, DROP or a `search_path`, the analyses of the documents hold all that
      // resolves here.
      const found =
        preceding ||
        /\b(?:ALTER|DROP|search_path|SET(?:\s+(?:SESSION|LOCAL))?\s+SCHEMA)\b/i.test(source)
          ? (inDocument(source, offset, boundary, head, tail, preceding) ?? alone)
          : alone;
      return { ...found, span: { end: offset, start } };
    }
  }
  return undefined;
};

/** PostgreSQL schema language service: diagnostics, Outline symbols, foreign-key navigation, rename and completion data. */
export const languageService: LanguageService<readonly Statement[]> = {
  analyze: (source, context) => {
    let ast: readonly Statement[] | undefined;
    try {
      const parsed = parse(source);
      if (parsed._tag === "Success") {
        ast = parsed.success.value;
      }
      const { analysis } = walk(source, parsed);
      const externals = context?.externals;
      const following =
        context &&
        followingDiagnostics(source, context.documents, parsedOf, combineDocuments, (statements) =>
          Effect.runSync(
            Effect.result(toDatabaseSchema(statements, "after", externals && { externals })),
          ),
        );
      return {
        ...analysis,
        ...(following === undefined ? {} : { diagnostics: following }),
        ...(ast === undefined ? {} : { ast }),
      };
    } catch (error) {
      // The contract is total: an unexpected defect still surfaces as a diagnostic.
      const message = error instanceof Error ? error.message : String(error);
      return {
        ...(ast === undefined ? {} : { ast }),
        declarations: [],
        diagnostics: [{ end: Math.min(source.length, 1), message, start: 0 }],
        references: [],
        symbols: [],
      };
    }
  },
  complete: (source, offset, context) => {
    try {
      return complete(source, offset, context);
    } catch {
      return undefined;
    }
  },
  name,
};
