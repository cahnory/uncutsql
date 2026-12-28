import { Effect, Result } from "effect";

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
  SourceSpan,
} from "@uncutsql/core";
import { followingDiagnostics, followingScript } from "@uncutsql/core";
import { uppercaseAscii } from "@uncutsql/core/utils";

import type { AlterTableStatement } from "./codecs/alter-table.ts";
import type { ColumnDefinition } from "./codecs/column-definition/column-definition-rule.ts";
import type { CreateVirtualTable } from "./codecs/create-virtual-table.ts";
import type { DataStatement } from "./codecs/data-statements.ts";
import type { Analyze, DatabaseStatement, Explain, Reindex } from "./codecs/database-statements.ts";
import type { DropStatement } from "./codecs/drop-statement.ts";
import type { SessionStatement } from "./codecs/session-statements.ts";
import { reindexNames, schemaNames, toDatabaseSchema } from "./database.ts";
import { combineDocuments } from "./documents.ts";
import { grammar } from "./grammar.ts";
import { identifierPart } from "./lexer/characters.ts";
import { foldIdentifier, tableIdentity } from "./schema-identity.ts";
import type { Statement } from "./schema-rule.ts";
import { schema } from "./schema.ts";
import { scriptDiagnostics } from "./script-diagnostics.ts";
import { keyOf, lifetimes } from "./script-lifetimes.ts";
import type { Key, Lifetime, ParentKeys, Table } from "./script-lifetimes.ts";
import { isModuleRefusal } from "./virtual-modules/shared.ts";
import { virtualTableModel } from "./virtual-tables.ts";

type MutableSymbol = Omit<SchemaSymbol, "children"> & { children: SchemaSymbol[] };

const kinds: Record<
  Exclude<
    Statement,
    | AlterTableStatement
    | DatabaseStatement
    | DataStatement
    | DropStatement
    | Explain<Statement>
    | SessionStatement
  >["_tag"],
  SchemaSymbolKind
> = {
  CreateIndex: "index",
  CreateTable: "table",
  CreateTableAs: "table",
  CreateTrigger: "trigger",
  CreateView: "view",
  CreateVirtualTable: "table",
};

/** What ANALYZE and REINDEX read as other than a table or index. */
const nonTables = { Analyze: schemaNames, Reindex: reindexNames } as const;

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

/** A declaration before its keys are known, with the statements between which its object lives. */
interface Declared {
  readonly born: number;
  readonly key: Key;
  readonly kind: "column" | "table";
  /** The lifetime of the name; a column also ends with its table. */
  readonly lifetime?: Lifetime;
  readonly name: string;
  readonly renamable: boolean;
  readonly scope: Key;
  readonly selection: SourceSpan;
  readonly table: Table;
}

/** A reference or occurrence where ADR 0025 offers completion. */
interface Site {
  readonly end: number;
  readonly expected: SchemaCompletionKind;
  /** Whether the name resolves in the final structure, otherwise in that of its statement. */
  readonly final: boolean;
  readonly scope: Key;
  readonly start: number;
  readonly statement: number;
}

const endOf = ({ lifetime, table }: Declared) => lifetime?.endedAt ?? table.droppedAt;

const declaration = (item: Declared, key: string): SchemaDeclaration => ({
  key,
  kind: item.kind,
  scope: item.scope(),
  selection: item.selection,
  text: textOf(item.name),
  ...(item.renamable ? { nameKey: uppercaseAscii(item.name) } : {}),
});

const parse = (source: string) => Effect.runSync(Effect.result(schema.decodeWithSourceMap(source)));

const parsedOf = (source: string) => {
  const parsed = parse(source);
  return parsed._tag === "Success" ? parsed.success : undefined;
};

const precedingOf = ({ documents }: SchemaContext) => followingScript(documents, parsedOf);

/**
 * The analysis of one document, and what completion reads beside it. The statement at `probe` is
 * the one being completed: that it cannot apply yet does not hide its site.
 */
const walk = (source: string, parsed = parse(source), probe?: number) => {
  const declared: Declared[] = [];
  const unconverted = new Set<number>();
  const unconvertedTables = new Set<Table>();
  const diagnostics: SchemaDiagnostic[] = [];
  const references: (Omit<SchemaReference, "key"> & { readonly key: Key })[] = [];
  const symbols: SchemaSymbol[] = [];
  const occurrences: (Omit<SchemaReference, "key"> & { readonly key: Key })[] = [];
  const unresolved: SchemaNameUse[] = [];
  const sites: Site[] = [];
  /** Views and indexes, whose names a renamed table cannot take. */
  const relations: { readonly key: string; readonly name: string; readonly namespace: string }[] =
    [];
  const tables = lifetimes(source);
  let changes = false;

  const result = (failed: boolean) => {
    const declarations = declared.map((item): SchemaDeclaration => {
      const found = declaration(item, item.key());
      if (endOf(item) === undefined) {
        if (unconverted.has(item.born)) {
          return found;
        }
        const { name, schema: catalog } = tableIdentity({
          name: item.table.name,
          schema: item.table.namespace,
          temporary: false,
        });
        const table = { catalog, name };
        const subject =
          item.kind === "table" ? { table } : { column: { key: foldIdentifier(item.name), table } };
        return { ...found, subject };
      }
      // Without a kind, an ended lifetime is no candidate for other documents.
      const { kind: _, ...rest } = found;
      return rest;
    });
    // In a script that drops or renames, a table rename must not take a view's or index's name.
    // These declarations cover no position: they only take part in the clash check.
    if (changes) {
      for (const [index, { key, name, namespace }] of relations.entries()) {
        declarations.push({
          key: key + tables.suffix(-index - 1),
          nameKey: uppercaseAscii(name),
          scope: keyOf(namespace),
          selection: { end: 0, start: 0 },
        });
      }
    }
    const resolved = (items: typeof references): SchemaReference[] =>
      items.map((item) => ({ ...item, key: item.key() }));
    const analysis: SchemaAnalysis<never> = {
      declarations,
      diagnostics,
      references: resolved(references),
      symbols,
      // Documents without sites keep the shape they had before occurrences existed.
      ...(occurrences.length === 0 ? {} : { occurrences: resolved(occurrences) }),
      ...(unresolved.length === 0
        ? {}
        : { unresolvedNames: unresolved.toSorted((a, b) => a.start - b.start) }),
    };
    return { analysis, declared, failed, sites };
  };

  if (parsed._tag === "Failure") {
    const { message, offset } = parsed.failure;
    diagnostics.push({ end: Math.min(source.length, offset + 1), message, start: offset });
    return result(true);
  }
  const statements = parsed.success.value;
  const { failed: refused, shown } = scriptDiagnostics(statements);
  const failed = new Set(refused);
  if (probe !== undefined) {
    failed.delete(
      parsed.success.sourceMap.findIndex((node) => node.start <= probe && probe < node.end),
    );
  }
  for (const [index, found] of shown) {
    const node = parsed.success.sourceMap[index]!;
    diagnostics.push(...found.map(({ message }) => ({ ...span(node), message })));
  }
  /** The name a name node of the parsed document reads; its source text if it reads none. */
  const nameOf = (node: SourceNode) => {
    const read = Effect.runSync(
      Effect.result(grammar.lexical.names.nameIdentifier.decode({ offset: node.start, source })),
    );
    return Result.isSuccess(read) ? read.success.value : source.slice(node.start, node.end);
  };
  const semanticKey = (node: SourceNode) => uppercaseAscii(nameOf(node));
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
  const occurrence = (node: SourceNode, key: Key) => {
    occurrences.push({ end: node.end, key, start: node.start });
  };
  const site = (
    node: SourceNode,
    statement: number,
    expected: SchemaCompletionKind,
    scope: Key,
    final = false,
  ) => {
    sites.push({ end: node.end, expected, final, scope, start: node.start, statement });
  };

  /** A name token of a table: an occurrence of the column of `table` that it names. */
  const columnUse = (node: SourceNode, statement: number, table: Table) => {
    occurrence(node, tables.columnKey(table, nameOf(node), statement));
    site(node, statement, "column", tables.columnScope(table));
  };

  /** Reports the unresolved expressions among constraints; their AST tags give the context. */
  const reportConstraints = (
    constraints: readonly { readonly node: SourceNode; readonly tag: string | undefined }[],
  ) => {
    for (const constraint of constraints) {
      const context = constraint.tag === undefined ? undefined : constraintContexts[constraint.tag];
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
  };
  const columnConstraints = (definition: SourceNode, column: ColumnDefinition | undefined) =>
    definition.children
      .filter((child) => child.kind === "ColumnConstraint")
      .map((child, order) => ({ node: child, tag: column?.constraints[order]?._tag }));

  const foreignKeys = (node: SourceNode, statement: number, holder: Table) => {
    for (const clause of descendants(node, "ForeignKeyClause")) {
      const target = clause.children[0]!;
      const keys: ParentKeys = tables.parent(holder, nameOf(target), statement);
      references.push({ end: target.end, key: keys.table, start: target.start });
      site(target, statement, "table", () => keyOf(holder.namespace), true);
      for (const list of descendants(clause, "ReferencedColumns")) {
        for (const column of descendants(list, "Identifier")) {
          references.push({
            end: column.end,
            key: keys.column(nameOf(column)),
            start: column.start,
          });
          site(column, statement, "column", keys.scope, true);
        }
      }
    }
  };

  const declareTable = (table: Table, born: number, selection: SourceSpan) => {
    const lifetime = table.lifetime!;
    declared.push({
      born,
      key: tables.tableKey(table, lifetime.name),
      kind: "table",
      lifetime,
      name: table.name,
      renamable: table.renamable,
      scope: () => keyOf(table.namespace),
      selection,
      table,
    });
    if (!table.renamable) {
      unresolved.push({ context: "table", ...selection, nameKey: uppercaseAscii(table.name) });
    }
  };

  const declareColumn = (table: Table, born: number, token: SourceNode) => {
    const name = nameOf(token);
    table.columns.add(uppercaseAscii(name));
    declared.push({
      born,
      key: tables.columnKey(table, name, born),
      kind: "column",
      lifetime: tables.columnLifetime(table, name, born),
      name,
      renamable: table.renamable,
      scope: tables.columnScope(table),
      selection: span(token),
      table,
    });
    return name;
  };

  /**
   * The visible columns of a known module. They have no token of their own, so each is declared at
   * the table's name and cannot be renamed.
   */
  const moduleColumns = (
    statement: CreateVirtualTable,
    table: Table,
    born: number,
    at: SourceSpan,
  ): SchemaSymbol[] => {
    // `failed` statements are excluded, so the schema that dbstat names is attached.
    const model = virtualTableModel(statement, () => true);
    return isModuleRefusal(model)
      ? []
      : (model.columns ?? []).flatMap(({ hidden, name }) => {
          if (hidden) {
            return [];
          }
          table.columns.add(uppercaseAscii(name));
          declared.push({
            born,
            key: tables.columnKey(table, name, born),
            kind: "column",
            lifetime: tables.columnLifetime(table, name, born),
            name,
            renamable: false,
            scope: tables.columnScope(table),
            selection: at,
            table,
          });
          return [{ children: [], kind: "column", name, range: at, selection: at }];
        });
  };

  const isRenamable = (namespace: string) => uppercaseAscii(namespace) !== "TEMP";

  /** The names that the document gives to a table somewhere. */
  const creates = (name: string) =>
    statements.some(
      (statement) =>
        ((statement._tag === "CreateTable" ||
          statement._tag === "CreateTableAs" ||
          statement._tag === "CreateView" ||
          statement._tag === "CreateVirtualTable") &&
          uppercaseAscii(statement.name) === uppercaseAscii(name)) ||
        (statement._tag === "AlterTableRename" &&
          uppercaseAscii(statement.newName) === uppercaseAscii(name)),
    );

  /** ALTER TABLE and DROP TABLE, which follow what the model did with the statement. */
  const change = (
    statement: AlterTableStatement | Extract<DropStatement, { _tag: "DropTable" }>,
    index: number,
    node: SourceNode,
  ) => {
    if (failed.has(index)) {
      return;
    }
    const header = node.children.find((child) => child.kind === "TableReference")!;
    const token = header.children.at(-1)!;
    const found = tables.find(statement.name, statement.schema);
    // A name the document declares elsewhere denotes nothing here; any other is external.
    if (found === undefined && creates(statement.name)) {
      return;
    }
    const namespace = found?.namespace ?? statement.schema ?? "main";
    const key = found
      ? tables.tableKey(found, statement.name)
      : () => keyOf(namespace, statement.name);
    if (statement._tag === "DropTable") {
      occurrence(token, key);
      if (found) {
        tables.drop(found, index);
      }
      return;
    }
    const renamable = found?.renamable ?? isRenamable(namespace);
    if (found && unconvertedTables.has(found)) {
      unconverted.add(index);
    }
    if (statement._tag === "AlterTableDropConstraint") {
      occurrence(token, key);
      return;
    }
    if (statement._tag === "AlterTableAddCheck") {
      occurrence(token, key);
      const check = node.children.find((child) => child.kind === "TableConstraint")!;
      reportConstraints([{ node: check, tag: statement.constraint._tag }]);
      return;
    }
    if (statement._tag === "AlterTableSetNotNull" || statement._tag === "AlterTableDropNotNull") {
      occurrence(token, key);
      const table = found ?? tables.external(namespace, statement.name, renamable);
      columnUse(
        node.children.find((child) => child.kind === "Identifier")!,
        index,
        table,
      );
      return;
    }
    if (statement._tag === "AlterTableRename") {
      const taken = tables.at(namespace, statement.newName);
      if (taken !== undefined) {
        return;
      }
      occurrence(token, key);
      const renamed = tables.rename(
        found,
        namespace,
        statement.name,
        statement.newName,
        renamable,
        index,
      );
      declareTable(renamed, index, span(node.children.at(-1)!));
      return;
    }
    if (statement._tag === "AlterTableDropColumn" || statement._tag === "AlterTableRenameColumn") {
      if (statement._tag === "AlterTableRenameColumn") {
        const [from, to] = [statement.column, statement.newColumn].map(uppercaseAscii);
        if (from !== to && found?.columns.has(to!)) {
          return;
        }
      }
      occurrence(token, key);
      const table = found ?? tables.external(namespace, statement.name, renamable);
      const [source, target] = node.children.filter((child) => child.kind === "Identifier");
      occurrence(source!, tables.endColumn(table, statement.column, index));
      // DROP COLUMN writes no new name.
      if (target !== undefined) {
        declareColumn(table, index, target);
      }
      return;
    }
    const column = uppercaseAscii(statement.column.name);
    if (found?.columns.has(column)) {
      return;
    }
    occurrence(token, key);
    const table = found ?? tables.external(namespace, statement.name, renamable);
    const definition = node.children.find((child) => child.kind === "ColumnDefinition")!;
    declareColumn(table, index, definition.children[0]!);
    reportConstraints(columnConstraints(definition, statement.column));
    foreignKeys(definition, index, table);
  };

  /** The attached schemas at the statement, which ANALYZE names as it does `main`. */
  const attached = new Set<string>();

  /**
   * The name of ANALYZE or REINDEX, which may be that of a table. As for DROP INDEX, an index name
   * is not a reference.
   */
  const maintained = (statement: Analyze | Reindex, index: number, node: SourceNode) => {
    const { target } = statement;
    if (target === undefined || failed.has(index)) {
      return;
    }
    const found = tables.find(target.name, target.schema);
    const namespace = found?.namespace ?? target.schema ?? "main";
    const name = uppercaseAscii(target.name);
    // Without a declaration here, a schema, a collation, an index or a view is no table.
    if (
      found === undefined &&
      (creates(target.name) ||
        relations.some((item) => uppercaseAscii(item.name) === name) ||
        (target.schema === undefined &&
          (nonTables[statement._tag].has(foldIdentifier(target.name)) ||
            (statement._tag === "Analyze" && attached.has(foldIdentifier(target.name))))))
    ) {
      return;
    }
    const header = node.children.find((child) => child.kind === "TableReference")!;
    occurrence(
      header.children.at(-1)!,
      found ? tables.tableKey(found, target.name) : () => keyOf(namespace, target.name),
    );
  };

  for (const [index, statement] of statements.entries()) {
    const node = parsed.success.sourceMap[index]!;
    if ((statement._tag === "Attach" || statement._tag === "Detach") && !failed.has(index)) {
      if (statement._tag === "Attach") {
        attached.add(foldIdentifier(statement.name));
      } else {
        attached.delete(foldIdentifier(statement.name));
      }
    }
    if (statement._tag === "Analyze" || statement._tag === "Reindex") {
      maintained(statement, index, node);
      continue;
    }
    if (
      statement._tag === "AlterTableAddCheck" ||
      statement._tag === "AlterTableAddColumn" ||
      statement._tag === "AlterTableDropConstraint" ||
      statement._tag === "AlterTableDropNotNull" ||
      statement._tag === "AlterTableSetNotNull" ||
      statement._tag === "AlterTableDropColumn" ||
      statement._tag === "AlterTableRename" ||
      statement._tag === "AlterTableRenameColumn" ||
      statement._tag === "DropTable"
    ) {
      changes ||= statement._tag === "AlterTableRename" || statement._tag === "DropTable";
      change(statement, index, node);
      continue;
    }
    if (
      statement._tag === "DropIndex" ||
      statement._tag === "DropTrigger" ||
      statement._tag === "DropView"
    ) {
      changes = true;
      continue;
    }
    // Data, session, transaction, environment and EXPLAIN statements declare no symbol.
    if (
      statement._tag === "Attach" ||
      statement._tag === "Begin" ||
      statement._tag === "Commit" ||
      statement._tag === "Delete" ||
      statement._tag === "Detach" ||
      statement._tag === "Explain" ||
      statement._tag === "Vacuum" ||
      statement._tag === "Insert" ||
      statement._tag === "Pragma" ||
      statement._tag === "Release" ||
      statement._tag === "Rollback" ||
      statement._tag === "Savepoint" ||
      statement._tag === "Select" ||
      statement._tag === "Update"
    ) {
      continue;
    }
    const header = node.children.find((child) => child.kind === "TableReference")!;
    const symbol: MutableSymbol = {
      children: [],
      kind: kinds[statement._tag],
      name: statement.name,
      range: span(node),
      selection: span(header.children.at(-1)!),
    };
    symbols.push(symbol);
    if (statement._tag === "CreateView" || statement._tag === "CreateIndex") {
      const namespace =
        statement.schema ??
        (statement._tag === "CreateView" && statement.temporary ? "temp" : "main");
      relations.push({ key: keyOf(namespace, statement.name), name: statement.name, namespace });
    }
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
      const found = tables.at(namespace, statement.table);
      const columnOf = (column: SourceNode) => {
        if (found) {
          columnUse(column, index, found);
        } else {
          const key = keyOf(namespace, statement.table, nameOf(column));
          occurrence(column, () => key);
          site(column, index, "column", () => keyOf(namespace, statement.table));
        }
      };
      const target = node.children.find((child) => child.kind === "Identifier");
      if (target !== undefined) {
        occurrence(
          target,
          found ? tables.tableKey(found, statement.table) : () => keyOf(namespace, statement.table),
        );
        site(target, index, "table", () => keyOf(namespace));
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
          columnOf(column);
        } else {
          report("index", identifiersIn(term));
        }
      }
    }
    if (
      statement._tag !== "CreateTable" &&
      statement._tag !== "CreateTableAs" &&
      statement._tag !== "CreateVirtualTable"
    ) {
      continue;
    }
    const temporary = statement._tag !== "CreateVirtualTable" && statement.temporary;
    const namespace = statement.schema ?? (temporary ? "temp" : "main");
    const existing = tables.at(namespace, symbol.name);
    const table = tables.create(
      namespace,
      symbol.name,
      !temporary && isRenamable(namespace),
      index,
    );
    const converted = statement._tag === "CreateTable" || statement._tag === "CreateVirtualTable";
    if (!converted || failed.has(index)) {
      unconverted.add(index);
      if (existing === undefined) {
        unconvertedTables.add(table);
      }
    } else {
      unconvertedTables.delete(table);
    }
    declareTable(table, index, symbol.selection);
    if (statement._tag === "CreateVirtualTable") {
      if (!failed.has(index)) {
        symbol.children.push(...moduleColumns(statement, table, index, symbol.selection));
      }
      continue;
    }
    if (statement._tag === "CreateTableAs") {
      report("query", afterHeader(node, header));
    } else {
      // A constraint's context comes from its AST tag, matched to its node in order.
      reportConstraints([
        ...[...descendants(node, "ColumnDefinition")].flatMap((definition, position) =>
          columnConstraints(definition, statement.columns[position]),
        ),
        ...[...descendants(node, "TableConstraint")].map((child, order) => ({
          node: child,
          tag: statement.tableConstraints[order]?._tag,
        })),
      ]);
    }
    for (const definition of descendants(node, "ColumnDefinition")) {
      const name = declareColumn(table, index, definition.children[0]!);
      symbol.children.push({
        children: [],
        kind: "column",
        name,
        range: span(definition),
        selection: span(definition.children[0]!),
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
        columnUse(column, index, table);
      }
    }
    foreignKeys(node, index, table);
  }
  return result(false);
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

const doubleQuoted = (value: string) => `"${value.replaceAll('"', '""')}"`;

/** The SQL text inserted for a declared name: bare only when every site reads it back as itself. */
const textOf = (value: string) =>
  // A bare index term TRUE or FALSE is a literal, although the name codecs accept both words.
  identifierToken(value) === value && !/^(?:true|false)$/i.test(value)
    ? value
    : doubleQuoted(value);

const name = (raw: string): SchemaName | undefined => {
  try {
    const input = raw.trim();
    if (input === "" || input.includes("\u0000")) {
      return undefined;
    }
    const token = identifierToken(input);
    return token === undefined
      ? { nameKey: uppercaseAscii(input), text: doubleQuoted(input) }
      : { nameKey: uppercaseAscii(token), text: input };
  } catch {
    return undefined;
  }
};

const placeholder = "uncutsql_completion";
const closers = [")", "));", ");", ";"];
const foreignKeyTail = ") REFERENCES uncutsql_target);";
const indexTail = " (uncutsql_target);";
/** The bounds of the backward scan for the start of the statement being typed (ADR 0025). */
const maxBoundaries = 4;
const maxScan = 64 * 1024;

/** The typed prefix: identifier characters ending at `offset`, with one opening quote before them. */
const prefixStart = (source: string, offset: number) => {
  let start = offset;
  while (start > 0 && identifierPart.test(source[start - 1]!)) {
    start -= 1;
  }
  return start > 0 && '"[`'.includes(source[start - 1]!) ? start - 1 : start;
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

type SchemaDeclarationSpan = SourceSpan & { readonly document?: number };

/** The completed statement in its document: `source` offsets of `text` are `original(offset)`. */
interface Probe {
  /** Where the probed statement starts in `text`. */
  readonly boundary: number;
  /** The `source` offset of a span of `text` that is in `source`, or in a context document. */
  readonly original: (span: SourceSpan) => SchemaDeclarationSpan | undefined;
  readonly text: string;
}

/** The completion that the site at the placeholder of `probe` gives. */
const completionAt = (
  walked: ReturnType<typeof walk>,
  probe: Probe,
  head: number,
): Omit<SchemaCompletion, "span"> | undefined => {
  const start = probe.boundary + head;
  const site = walked.sites.find(
    (item) => item.start === start && item.end === start + placeholder.length,
  );
  if (site === undefined) {
    return undefined;
  }
  const { final, statement } = site;
  const visible = walked.declared.filter((item) => {
    const end = endOf(item);
    return final
      ? end === undefined || item.born === statement
      : item.born <= statement && (end === undefined || end > statement);
  });
  return {
    declarations: visible.flatMap((item) => {
      const original = probe.original(item.selection);
      if (original === undefined) {
        return [];
      }
      // An earlier lifetime shares the candidate of a later one of the same name.
      const later =
        endOf(item) !== undefined
          ? walked.declared.find(
              (other) =>
                other.kind === item.kind &&
                endOf(other) === undefined &&
                other.scope() === item.scope() &&
                uppercaseAscii(other.name) === uppercaseAscii(item.name),
            )
          : undefined;
      const { document, ...selection } = original;
      return [
        {
          ...declaration(item, (later ?? item).key()),
          ...(document === undefined ? {} : { document }),
          selection,
        },
      ];
    }),
    expected: site.expected,
    scope: site.scope(),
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
    const walked = script
      ? walk(
          script.text,
          Result.succeed(script.parsed) as ReturnType<typeof parse>,
          base + boundary + head.length,
        )
      : walk(text);
    if (walked.failed) {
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
        text: script?.text ?? text,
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
  const inList = source[previous] === "(" || source[previous] === ",";
  const tails = [...closers, inList ? foreignKeyTail : indexTail];
  for (const boundary of boundaries(source, start)) {
    const head = source.slice(boundary, start);
    for (const tail of tails) {
      const text = head + placeholder + tail;
      const walked = walk(text);
      if (walked.failed) {
        // No tail can repair a failure before the placeholder.
        if (walked.analysis.diagnostics[0]!.start < head.length) {
          break;
        }
        continue;
      }
      const alone = completionAt(
        walked,
        {
          boundary: 0,
          original: ({ end, start }) =>
            end <= head.length ? { end: end + boundary, start: start + boundary } : undefined,
          text,
        },
        head.length,
      );
      if (alone === undefined) {
        continue;
      }
      // Without ALTER or DROP, the analyses of the documents hold all that resolves here.
      const found =
        preceding || /\b(?:ALTER|DROP)\b/i.test(source)
          ? (inDocument(source, offset, boundary, head, tail, preceding) ?? alone)
          : alone;
      return { ...found, span: { end: offset, start } };
    }
  }
  return undefined;
};

/** SQLite schema language service: diagnostics, Outline symbols, foreign-key navigation, rename and completion data. */
export const languageService: LanguageService<readonly Statement[]> = {
  analyze: (source, context) => {
    let ast: readonly Statement[] | undefined;
    try {
      const parsed = parse(source);
      if (parsed._tag === "Success") {
        ast = parsed.success.value;
      }
      const { analysis } = walk(source, parsed);
      const following =
        context &&
        followingDiagnostics(source, context.documents, parsedOf, combineDocuments, (statements) =>
          Effect.runSync(Effect.result(toDatabaseSchema(statements, "after"))),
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
