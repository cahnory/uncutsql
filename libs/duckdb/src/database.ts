import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import {
  commentObjects,
  enumObjects,
  extensionObjects,
  externalObjects,
  foreignDataLabel,
  functionLabel,
  operatorFamilyLabel,
  operatorLabel,
  publicationMemberLabel,
  publicationMemberObjects,
  SchemaDiffError,
  schemaValueEqual,
  securityLabelObjects,
  tableKey,
  textSearchLabel,
  validateDatabase,
  virtualTableObjects,
} from "@uncutsql/core";
import type {
  DatabaseColumn,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  DatabaseVirtualTable,
  DataStatementUse,
  DiffDiagnostic,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import type { AlterTable, AlterTableAction } from "./codecs/alter-table.ts";
import type { CreateIndex } from "./codecs/create-index.ts";
import type { CreateSchema } from "./codecs/create-schema.ts";
import type { CreateTable } from "./codecs/create-table/types.ts";
import type { CreateView } from "./codecs/create-view.ts";
import type { CreateTemporaryTable, Guard, Insert } from "./codecs/data.ts";
import type { DropIndex, DropSchema, DropTable, DropView } from "./codecs/drop.ts";
import type { ColumnReference, Expression } from "./codecs/expression/types.ts";
import type { TableReference } from "./codecs/query/types.ts";
import type { Statement } from "./codecs/schema.ts";
import { statementLocation } from "./documents.ts";
import { expression, schema, statement as statementCodec } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import {
  alterTableModel,
  foreignKeyTargets,
  indexColumns,
  referencing,
} from "./model/alterations.ts";
import { expressionModel, sequenceCalls, sequenceMessage } from "./model/constraints.ts";
import { toDataType } from "./model/data-type.ts";
import {
  defaultNamespace,
  namespaceModel,
  relationIdentity,
  relationLabel,
  reservedNamespaces,
  temporaryNamespace,
} from "./model/identity.ts";
import { indexModel, indexSyntax, termColumns } from "./model/indexes.ts";
import { foldKey } from "./model/names.ts";
import { namespaceStatement } from "./model/namespaces.ts";
import { columnNames, tableModel, tableSyntax } from "./model/tables.ts";
import {
  candidateIdentities,
  queryRelations,
  viewModel,
  viewsInDependencyOrder,
  viewSyntax,
} from "./model/views.ts";

type Side = DiffDiagnostic["side"];

/** The FROM relations of a view, resolved from its schema. */
interface ViewReads {
  readonly schema: string;
  readonly targets: readonly TableReference[];
}

/** A table without the indexes later statements added, as its `CREATE TABLE` declares it. */
const withoutIndexes = ({ indexes: _indexes, ...table }: DatabaseTable): DatabaseTable => table;

/**
 * Maps a DuckDB schema document to the shared model (ADR 0013 Decisions 5 and 6). A schema is a
 * namespace and the `schema` of its tables; `namespaces` holds `main` (marked
 * `duckdb:predefined`) and one entry per `CREATE SCHEMA`, and unqualified names resolve to
 * `main`. Identities, column keys and constraint columns are ASCII-folded keys, and `name` fields
 * keep the declared spelling, so a reference differing only by case resolves to the declaration.
 *
 * `CREATE INDEX` adds a `DatabaseIndex` to its table, which lives in the table's schema; index
 * names are unique per schema (P14), and `UNIQUE` constraints are not indexes. `CREATE VIEW` adds
 * a `DatabaseView` whose `query` is the semantic value of its query; views share the table name
 * space of their schema (P14).
 *
 * Statements apply in source order, as DuckDB executes them (ADR 0036 Decision 3): a table
 * follows the `CREATE SCHEMA` of its schema and the tables its foreign keys reference, an index
 * follows its table, and a view follows the tables and views it reads (an unqualified one in the
 * view's schema, then in `main`), which must still resolve, through the views it reads too. A
 * later drop of what a view reads is not refused. `IF NOT EXISTS` on an existing object adds
 * nothing. `DROP TABLE` removes the table's indexes and is refused while another table's foreign
 * key references it; `DROP SCHEMA` takes an empty schema. `ALTER TABLE` applies one action with
 * DuckDB's refusals (`model/alterations.ts`). `BEGIN` and `COMMIT` change no structure; some
 * actions stay refused until the `COMMIT` after a `DROP INDEX`. A temporary table, which
 * `CREATE TEMPORARY TABLE … AS SELECT` fills with the source column types, lasts until its
 * `DROP TABLE` and is never in the result; `INSERT … SELECT` and `SELECT error(…)` resolve their
 * names and change nothing.
 * A statement applies whole or not at all, and nothing more is reported on an object that a
 * failed statement names. It fails with a `SchemaDiffError` listing every diagnostic, each with
 * the `statement` (and, in a combined document, the `document`) it comes from.
 */
export const toDatabaseSchema = (
  statements: readonly Statement[],
  side: Side = "after",
  options?: { readonly onDataStatement?: (use: DataStatementUse) => void },
): Effect.Effect<DatabaseSchema, SchemaDiffError> =>
  Effect.suspend(() => {
    const diagnostics: DiffDiagnostic[] = [];
    const namespaces = new Map<string, DatabaseNamespace>([
      [defaultNamespace, namespaceModel(defaultNamespace)],
    ]);
    // Tables and views share one name space per schema (P14).
    const relations = new Map<string, DatabaseTable>();
    const views = new Map<string, DatabaseView>();
    // Temporary tables, in `temp`: never part of the structure (ADR 0036 Decision 4.1).
    const temporaries = new Map<string, DatabaseTable>();
    // What each view reads, to bind a later view that reads it.
    const reads = new Map<string, ViewReads>();
    // Index names per schema key, by folded name: the declared spelling (P14).
    const indexNames = new Map<string, Map<string, string>>();
    // The statement that declares each table and view, for the checks made on the whole document.
    const origin = new Map<string, number>();
    // The objects that failed statements name: nothing more is reported on them.
    const failedNamespaces = new Set<string>();
    const failedRelations = new Set<string>();
    const failedIndexes = new Set<string>();
    // Per table, the columns of each index dropped in the open transaction.
    const droppedIndexes = new Map<string, ReadonlySet<string>[]>();
    let inTransaction = false;
    // The tables that DuckDB still counts as referenced after the referencing table was renamed.
    const staleReferences = new Map<string, string>();
    let position = 0;
    // Whether the current statement failed, reported or not: it then changes nothing.
    let failed = false;

    const report = (table: TableIdentity, code: string, message: string, column?: string) => {
      failed = true;
      diagnostics.push({
        code,
        message,
        side,
        table,
        ...(column === undefined ? {} : { column }),
        ...statementLocation(statements, position),
      });
    };
    /**
     * What `encoded` writes. A parsed node always encodes; were it not to, the statement fails with
     * an `UnwritableStatement` diagnostic on `table`.
     */
    const encodedText = (
      table: TableIdentity,
      encoded: Effect.Effect<string, EncodeError>,
    ): string | undefined => {
      const result = Effect.runSync(Effect.result(encoded));
      if (Result.isSuccess(result)) {
        return result.success;
      }
      report(table, "UnwritableStatement", result.failure.message);
      return undefined;
    };
    /** Fails the statement without a diagnostic when an earlier failure named `key`. */
    const silenced = (keys: ReadonlySet<string>, key: string): boolean => {
      if (!keys.has(key)) {
        return false;
      }
      failed = true;
      return true;
    };
    /** `silenced` for a missing relation, which a failed statement or its schema may name. */
    const missing = (identity: TableIdentity): boolean =>
      silenced(failedRelations, tableKey(identity)) ||
      (!namespaces.has(identity.schema!) && silenced(failedNamespaces, identity.schema!));
    const indexKey = (schema: string, key: string) => JSON.stringify([schema, key]);
    const namespaceName = (key: string, written: string | undefined) =>
      namespaces.get(key)?.name ?? written ?? defaultNamespace;
    const labelOf = (identity: TableIdentity) =>
      relationLabel(
        namespaces.get(identity.schema!)?.name ?? identity.schema!,
        (
          temporaries.get(tableKey(identity)) ??
          relations.get(tableKey(identity)) ??
          views.get(tableKey(identity))
        )?.name ?? identity.name,
      );
    /** The identity a written table name denotes: unqualified, a temporary table comes first. */
    const resolved = (written: string | undefined, name: string): TableIdentity => {
      const temporary = relationIdentity(temporaryNamespace, name);
      return written === undefined && temporaries.has(tableKey(temporary))
        ? temporary
        : relationIdentity(written, name);
    };
    /** Checks the schema of a created object. */
    const declaredSchema = (identity: TableIdentity, what: string, written: string | undefined) => {
      const key = identity.schema!;
      if (!namespaces.has(key) && !silenced(failedNamespaces, key)) {
        report(
          identity,
          "UndeclaredNamespace",
          `${what} is in schema ${written}, which no earlier CREATE SCHEMA declares`,
        );
      }
    };

    const createSchema = (statement: CreateSchema) => {
      const key = foldKey(statement.name);
      const identity = { name: key };
      if (reservedNamespaces.includes(key)) {
        report(
          identity,
          "PredefinedNamespace",
          key === defaultNamespace
            ? `Schema ${statement.name}: main is predefined; remove the statement`
            : `Schema ${statement.name} is a DuckDB internal schema (${reservedNamespaces.slice(1).join(", ")}) and cannot be declared`,
        );
        failedNamespaces.add(key);
        return;
      }
      const existing = namespaces.get(key);
      if (existing === undefined) {
        namespaces.set(key, namespaceModel(statement.name));
        failedNamespaces.delete(key);
      } else if (!statement.ifNotExists && !silenced(failedNamespaces, key)) {
        report(
          identity,
          "DuplicateNamespace",
          existing.name === statement.name
            ? `Schema ${statement.name} is created twice`
            : `Schema ${statement.name} repeats schema ${existing.name}: DuckDB compares names case-insensitively`,
        );
        failedNamespaces.add(key);
      }
    };

    const createTable = (statement: CreateTable) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const key = tableKey(identity);
      const label = relationLabel(
        namespaceName(identity.schema!, statement.schema),
        statement.name,
      );
      const local = (code: string, message: string, column?: string) =>
        report(identity, code, message, column);
      declaredSchema(identity, `Table ${label}`, statement.schema);
      const table = tableModel(
        statement,
        identity,
        label,
        (target) => relations.get(target),
        local,
        (target) => silenced(failedRelations, target),
      );
      const existing = relations.get(key);
      const view = views.get(key);
      const unchanged =
        statement.ifNotExists &&
        existing !== undefined &&
        schemaValueEqual(
          withoutIndexes(existing) as unknown as SchemaValue,
          table as unknown as SchemaValue,
        );
      if ((existing ?? view) !== undefined && !unchanged && !silenced(failedRelations, key)) {
        if (view !== undefined) {
          local(
            "DuplicateRelation",
            `Table ${label} has the name of view ${view.name} of its schema: tables and views share a name space`,
          );
        } else {
          // IF NOT EXISTS has no model meaning: a different definition would be silently skipped.
          local(
            statement.ifNotExists ? "IgnoredIfNotExists" : "DuplicateRelation",
            statement.ifNotExists
              ? `CREATE TABLE IF NOT EXISTS ${label} differs from the existing table ${existing!.name} and would be skipped`
              : `Table ${label} repeats table ${existing!.name} of its schema: DuckDB compares names case-insensitively`,
          );
        }
      }
      if (failed) {
        failedRelations.add(key);
      } else if (!unchanged) {
        relations.set(key, table);
        origin.set(key, position);
        failedRelations.delete(key);
      }
    };

    const createIndex = (statement: CreateIndex) => {
      const identity = resolved(statement.schema, statement.table);
      const schema = identity.schema!;
      const label = relationLabel(namespaceName(schema, statement.schema), statement.table);
      const local = (code: string, message: string, column?: string) =>
        report(identity, code, message, column);
      const what = `Index ${statement.name} on ${label}`;
      const index = indexModel(statement);
      const own = indexKey(schema, index.key);
      const table = relations.get(tableKey(identity));
      if (temporaries.has(tableKey(identity))) {
        local(
          "UnsupportedTemporaryTable",
          `${what}: an index on a temporary table is not supported yet`,
        );
        failedIndexes.add(own);
        return;
      }
      if (table === undefined) {
        if (!missing(identity)) {
          local(
            "UnknownTable",
            views.has(tableKey(identity))
              ? `${what}: ${label} is a view, which takes no index`
              : `${what}: no earlier CREATE TABLE declares the table`,
          );
        }
        failedIndexes.add(own);
        return;
      }
      for (const term of statement.terms) {
        if ("expression" in term) {
          for (const name of sequenceCalls(expressionModel(term.expression))) {
            local("SequenceNotSupported", sequenceMessage(`A term of ${what}`, name));
          }
        }
      }
      const columns = columnNames(table);
      for (const column of termColumns(index)) {
        if (columns(column) === undefined) {
          local(
            "UnknownColumn",
            `${what} names column ${column}, which the table does not declare`,
          );
        }
      }
      const names = indexNames.get(schema) ?? new Map<string, string>();
      indexNames.set(schema, names);
      const existing = names.get(index.key);
      if (existing !== undefined && !silenced(failedIndexes, own)) {
        local(
          "DuplicateIndex",
          existing === statement.name
            ? `${what}: index ${statement.name} already exists in its schema`
            : `${what} repeats index ${existing} of its schema: DuckDB compares names case-insensitively`,
        );
      }
      if (failed) {
        failedIndexes.add(own);
        return;
      }
      failedIndexes.delete(own);
      names.set(index.key, statement.name);
      relations.set(tableKey(identity), { ...table, indexes: [...(table.indexes ?? []), index] });
    };

    /**
     * The first relation that binding `view` cannot resolve, through the views it reads, with the
     * keys it may have.
     */
    const unbound = (
      view: ViewReads,
      path: ReadonlySet<string>,
    ): { readonly keys: readonly string[]; readonly written: string } | undefined => {
      for (const target of view.targets) {
        const keys = candidateIdentities(target, view.schema).map(tableKey);
        const found = keys.find((key) => relations.has(key) || views.has(key));
        const written =
          target.schema === undefined ? target.table : `${target.schema}.${target.table}`;
        if (found === undefined || path.has(found)) {
          return { keys, written };
        }
        const next = reads.get(found);
        const missing = next === undefined ? undefined : unbound(next, new Set([...path, found]));
        if (missing !== undefined) {
          return missing;
        }
      }
      return undefined;
    };

    const createView = (statement: CreateView) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const schema = identity.schema!;
      const key = tableKey(identity);
      const label = relationLabel(namespaceName(schema, statement.schema), statement.name);
      const local = (code: string, message: string) => report(identity, code, message);
      declaredSchema(identity, `View ${label}`, statement.schema);
      const own: ViewReads = { schema, targets: queryRelations(statement.query) };
      for (const target of own.targets) {
        const direct: ViewReads = { schema, targets: [target] };
        const missing = unbound(direct, new Set());
        if (missing === undefined || missing.keys.some((item) => silenced(failedRelations, item))) {
          continue;
        }
        const written =
          target.schema === undefined ? target.table : `${target.schema}.${target.table}`;
        const through = candidateIdentities(target, schema).some((item) =>
          views.has(tableKey(item)),
        );
        local(
          "UnknownTable",
          through
            ? `View ${label} reads view ${written}, which reads ${missing.written}, which is no longer declared`
            : `View ${label} reads ${written}, which no earlier CREATE TABLE or CREATE VIEW declares`,
        );
      }
      const model = viewModel(statement, identity);
      for (const name of sequenceCalls(model.query)) {
        local("SequenceNotSupported", sequenceMessage(`View ${label}`, name));
      }
      const existing = relations.get(key) ?? views.get(key);
      if (existing !== undefined && !silenced(failedRelations, key)) {
        local(
          "DuplicateRelation",
          existing.name === statement.name
            ? `View ${label} has the name of a table or view of its schema`
            : `View ${label} repeats ${existing.name} of its schema: DuckDB compares names case-insensitively`,
        );
      }
      if (failed) {
        failedRelations.add(key);
        return;
      }
      views.set(key, model);
      reads.set(key, own);
      origin.set(key, position);
      failedRelations.delete(key);
    };

    /** Whether `identity` is a relation of `kind`, reporting why it is not. */
    const existing = (identity: TableIdentity, kind: "table" | "view", what: string) => {
      const key = tableKey(identity);
      if ((kind === "table" ? relations : views).has(key)) {
        return true;
      }
      if ((kind === "table" ? views : relations).has(key)) {
        report(
          identity,
          "WrongObjectKind",
          `${what}: ${labelOf(identity)} is a ${kind === "table" ? "view" : "table"}`,
        );
      } else if (!missing(identity)) {
        report(
          identity,
          kind === "table" ? "UndeclaredTable" : "UndeclaredView",
          `${what}: ${kind} ${labelOf(identity)} is not declared by an earlier statement`,
        );
      }
      return false;
    };

    const removeRelation = (key: string) => {
      relations.delete(key);
      views.delete(key);
      reads.delete(key);
      origin.delete(key);
      droppedIndexes.delete(key);
      staleReferences.delete(key);
    };

    // The table's indexes go with it.
    const dropTable = (statement: DropTable) => {
      const identity = resolved(statement.schema, statement.name);
      const key = tableKey(identity);
      const label = relationLabel(
        namespaceName(identity.schema!, statement.schema),
        statement.name,
      );
      const what = `DROP TABLE ${label}`;
      if (temporaries.delete(key)) {
        failedRelations.delete(key);
        return;
      }
      if (existing(identity, "table", what)) {
        const child = referencing(relations, key)[0];
        const renamedChild = staleReferences.get(key);
        if (child !== undefined) {
          if (!silenced(failedRelations, child[0])) {
            report(
              identity,
              "DependentObject",
              `${what}: a foreign key of table ${labelOf(child[1].identity)} references it`,
            );
          }
        } else if (renamedChild !== undefined) {
          report(
            identity,
            "DependentObject",
            `${what}: DuckDB still counts the foreign key of table ${renamedChild}, which was renamed`,
          );
        }
      }
      if (failed) {
        failedRelations.add(key);
        return;
      }
      for (const index of relations.get(key)!.indexes ?? []) {
        indexNames.get(identity.schema!)?.delete(index.key);
      }
      removeRelation(key);
    };

    const dropView = (statement: DropView) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const key = tableKey(identity);
      const label = relationLabel(
        namespaceName(identity.schema!, statement.schema),
        statement.name,
      );
      if (existing(identity, "view", `DROP VIEW ${label}`)) {
        removeRelation(key);
      } else {
        failedRelations.add(key);
      }
    };

    const dropIndex = (statement: DropIndex) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const schema = identity.schema!;
      const label = relationLabel(namespaceName(schema, statement.schema), statement.name);
      const what = `DROP INDEX ${label}`;
      const own = indexKey(schema, identity.name);
      if (indexNames.get(schema)?.has(identity.name) !== true) {
        const key = tableKey(identity);
        if (!silenced(failedIndexes, own)) {
          const other = relations.has(key) ? "table" : views.has(key) ? "view" : undefined;
          report(
            identity,
            other === undefined ? "UndeclaredIndex" : "WrongObjectKind",
            other === undefined
              ? `${what}: index ${label} is not declared by an earlier statement`
              : `${what}: ${label} is a ${other}`,
          );
        }
        failedIndexes.add(own);
        return;
      }
      indexNames.get(schema)!.delete(identity.name);
      for (const [key, table] of relations) {
        const found =
          table.identity.schema === schema
            ? table.indexes?.find((index) => index.key === identity.name)
            : undefined;
        if (found !== undefined) {
          const indexes = table.indexes!.filter((index) => index !== found);
          relations.set(key, indexes.length ? { ...table, indexes } : withoutIndexes(table));
          if (inTransaction) {
            droppedIndexes.set(key, [
              ...(droppedIndexes.get(key) ?? []),
              indexColumns(table, found),
            ]);
          }
        }
      }
    };

    const actionText = (action: AlterTableAction): string => {
      switch (action._tag) {
        case "RenameTo":
          return `RENAME TO ${action.target}`;
        case "AddColumn":
          return `ADD COLUMN ${action.column.name}`;
        case "AddPrimaryKey":
          return `ADD PRIMARY KEY (${action.columns.join(", ")})`;
        case "AddUnique":
          return `ADD UNIQUE (${action.columns.join(", ")})`;
        case "DropColumn":
          return `DROP COLUMN ${action.column}`;
        case "RenameColumn":
          return `RENAME COLUMN ${action.column} TO ${action.target}`;
        case "DropDefault":
          return `ALTER COLUMN ${action.column} DROP DEFAULT`;
        case "SetDefault":
          return `ALTER COLUMN ${action.column} SET DEFAULT`;
        case "SetNotNull":
          return `ALTER COLUMN ${action.column} SET NOT NULL`;
        case "DropNotNull":
          return `ALTER COLUMN ${action.column} DROP NOT NULL`;
        case "SetDataType":
          return `ALTER COLUMN ${action.column} SET DATA TYPE`;
      }
    };

    /** Moves what the script knows about a renamed table to its new key. */
    const rekey = (key: string, next: DatabaseTable) => {
      const target = tableKey(next.identity);
      const dropped = droppedIndexes.get(key);
      const stale = staleReferences.get(key);
      removeRelation(key);
      relations.set(target, next);
      if (dropped !== undefined) {
        droppedIndexes.set(target, dropped);
      }
      if (stale !== undefined) {
        staleReferences.set(target, stale);
      }
      // Fact 4 of ADR 0014: the referenced table keeps counting the old name.
      for (const parent of foreignKeyTargets(next)) {
        if (parent !== target) {
          staleReferences.set(parent, labelOf(next.identity));
        }
      }
      failedRelations.delete(target);
    };

    const alterTable = (statement: AlterTable) => {
      const identity = resolved(statement.schema, statement.name);
      const key = tableKey(identity);
      const label = relationLabel(
        namespaceName(identity.schema!, statement.schema),
        statement.name,
      );
      const { action } = statement;
      const what = `ALTER TABLE ${label} ${actionText(action)}`;
      const target =
        action._tag === "RenameTo"
          ? tableKey(relationIdentity(statement.schema, action.target))
          : undefined;
      const abandon = () => {
        failedRelations.add(key);
        if (target !== undefined) {
          failedRelations.add(target);
        }
      };
      const table = relations.get(key);
      if (temporaries.has(key)) {
        report(
          identity,
          "UnsupportedTemporaryTable",
          `${what}: ALTER TABLE on a temporary table is not supported yet`,
        );
        abandon();
        return;
      }
      if (table === undefined) {
        if (views.has(key)) {
          report(
            identity,
            "AlterTableTargetNotTable",
            `${what}: ${labelOf(identity)} is a view, not a table`,
          );
        } else {
          existing(identity, "table", what);
        }
        abandon();
        return;
      }
      const child = referencing(relations, key)[0];
      const result = alterTableModel(table, action, label, {
        child: child === undefined ? undefined : labelOf(child[1].identity),
        droppedIndexes: droppedIndexes.get(key) ?? [],
      });
      if ("refusals" in result) {
        // A table that a failed statement names may differ from the one the script means.
        if (!silenced(failedRelations, key)) {
          for (const item of result.refusals) {
            report(identity, item.code, `${what}: ${item.message}`, item.column);
          }
        }
        abandon();
        return;
      }
      const taken =
        target === undefined || target === key
          ? undefined
          : (relations.get(target) ?? views.get(target));
      if (taken !== undefined) {
        if (!silenced(failedRelations, target!)) {
          report(
            identity,
            "DuplicateRelation",
            `${what}: the schema already has a table or view named ${taken.name}`,
          );
        }
        abandon();
        return;
      }
      if (target === undefined) {
        relations.set(key, result.table);
      } else {
        rekey(key, result.table);
      }
      origin.set(tableKey(result.table.identity), position);
    };

    // DuckDB drops a schema only when it is empty: no CASCADE is read.
    const dropSchema = (statement: DropSchema) => {
      const key = foldKey(statement.name);
      const identity = { name: key };
      const what = `DROP SCHEMA ${statement.name}`;
      if (key === defaultNamespace) {
        report(
          identity,
          "PredefinedNamespace",
          `${what}: main is predefined and cannot be dropped`,
        );
      } else if (!namespaces.has(key)) {
        if (!silenced(failedNamespaces, key)) {
          report(
            identity,
            "UndeclaredNamespace",
            `${what}: schema ${statement.name} is not declared by an earlier statement`,
          );
        }
      } else {
        const content = [...relations, ...views].filter(([, item]) => item.identity.schema === key);
        const blocker = content.find(([item]) => !failedRelations.has(item));
        if (blocker !== undefined) {
          const [item, relation] = blocker;
          report(
            identity,
            "DependentObject",
            `${what}: ${views.has(item) ? "view" : "table"} ${labelOf(relation.identity)} is still in the schema`,
          );
        } else if (content.length) {
          failed = true;
        }
      }
      if (failed) {
        failedNamespaces.add(key);
        return;
      }
      namespaces.delete(key);
      indexNames.delete(key);
    };

    /** The table or view that a data statement names, reporting that there is none. */
    const named = (written: { readonly name: string; readonly schema?: string }, what: string) => {
      const identity = resolved(written.schema, written.name);
      const key = tableKey(identity);
      const table = temporaries.get(key) ?? relations.get(key);
      if (table !== undefined || views.has(key)) {
        return { identity, key, table };
      }
      // Unqualified, the name may be that of a temporary table that failed to be created.
      const temporary = tableKey(relationIdentity(temporaryNamespace, written.name));
      if (!(written.schema === undefined && silenced(failedRelations, temporary))) {
        if (!missing(identity)) {
          report(
            identity,
            "UndeclaredTable",
            `${what}: table ${labelOf(identity)} is not declared by an earlier statement`,
          );
        }
      }
      return undefined;
    };

    /** The column of `table` named `name`, reporting that it has none. */
    const columnOf = (
      found: { readonly identity: TableIdentity; readonly key: string },
      table: DatabaseTable,
      name: string,
      what: string,
    ) => {
      const column = table.columns.find((item) => item.key === foldKey(name));
      if (column === undefined && !silenced(failedRelations, found.key)) {
        report(
          found.identity,
          "UndeclaredColumn",
          `${what}: table ${labelOf(found.identity)} has no column ${name}`,
          name,
        );
      }
      return column;
    };

    /**
     * The source columns that select items read, in item order, with the cast types; a column
     * that is missing, or of a view, whose columns replay does not resolve, is left out.
     */
    const selected = (
      items: readonly Expression[],
      source: { readonly name: string; readonly schema?: string },
      what: string,
    ) => {
      const found = named(source, what);
      const table = found?.table;
      if (table === undefined) {
        return { columns: [], found };
      }
      const columns = items.flatMap((item) => {
        const reference = item._tag === "CastExpression" ? item.expression : item;
        // The grammar reads `column` and `table.column` only.
        const name = (reference as ColumnReference).path.at(-1)!;
        const column = columnOf(found!, table, name, what);
        return column === undefined ? [] : [{ column, item }];
      });
      return { columns, found };
    };

    // The copy takes the source types, without constraints.
    const createTemporaryTable = (statement: CreateTemporaryTable) => {
      const identity = relationIdentity(temporaryNamespace, statement.name);
      const key = tableKey(identity);
      const what = `CREATE TEMPORARY TABLE ${statement.name}`;
      if (temporaries.has(key) && !silenced(failedRelations, key)) {
        report(identity, "DuplicateRelation", `${what}: the temporary table already exists`);
      }
      const { columns, found } = selected(statement.columns, statement.source, what);
      if (found !== undefined && found.table === undefined) {
        report(
          identity,
          "IncompatibleChange",
          `${what}: copying a view is not supported yet: replay does not resolve its columns`,
        );
      }
      const seen = new Set<string>();
      const copied = columns.map(({ column, item }): DatabaseColumn => {
        // DuckDB names a cast after its text, written `CAST(… AS …)`.
        const name =
          item._tag === "CastExpression"
            ? (encodedText(identity, expression.encode({ ...item, syntax: "CAST" })) ?? column.name)
            : column.name;
        const columnKey = foldKey(name);
        if (seen.has(columnKey)) {
          // DuckDB renames the repeat (`a_1`).
          report(
            identity,
            "IncompatibleChange",
            `${what}: selecting column ${name} twice is not supported yet`,
            name,
          );
        }
        seen.add(columnKey);
        return {
          constraints: [],
          dataType: item._tag === "CastExpression" ? toDataType(item.type) : column.dataType,
          key: columnKey,
          name,
        };
      });
      if (failed) {
        failedRelations.add(key);
        return;
      }
      temporaries.set(key, {
        columns: copied,
        constraints: [],
        identity,
        name: statement.name,
        options: {},
      });
      failedRelations.delete(key);
    };

    // Data statements resolve their names and change nothing.
    const insert = (statement: Insert) => {
      const what = `INSERT INTO ${statement.schema === undefined ? "" : `${statement.schema}.`}${statement.name}`;
      const target = named(statement, what);
      // ADR 0046 Decision 2.3: an experimental draft refuses any reported data statement, and this
      // reports every INSERT as a write to every table, which core treats as touching everything.
      const told = options?.onDataStatement;
      const print =
        told === undefined
          ? undefined
          : encodedText(
              target?.identity ?? resolved(statement.schema, statement.name),
              statementCodec.encode(statement),
            );
      if (print !== undefined) {
        told?.({
          kind: "insert",
          overwrites: [],
          print,
          reads: "every table",
          writes: "every table",
          ...(target === undefined ? {} : { target: target.identity }),
          ...statementLocation(statements, position),
        });
      }
      if (target !== undefined && target.table === undefined) {
        report(
          target.identity,
          "WrongObjectKind",
          `${what}: ${labelOf(target.identity)} is a view`,
        );
      }
      if (target?.table !== undefined) {
        const seen = new Set<string>();
        for (const name of statement.columns) {
          if (columnOf(target, target.table, name, what) !== undefined && seen.has(foldKey(name))) {
            report(target.identity, "DuplicateColumn", `${what}: column ${name} is repeated`, name);
          }
          seen.add(foldKey(name));
        }
        if (statement.columns.length !== statement.values.length) {
          report(
            target.identity,
            "IncompatibleChange",
            `${what}: ${statement.columns.length} columns take ${statement.values.length} values`,
          );
        }
      }
      selected(statement.values, statement.source, what);
    };

    const guard = (statement: Guard) => {
      const what = `SELECT error(…) FROM ${statement.schema === undefined ? "" : `${statement.schema}.`}${statement.name}`;
      const found = named(statement, what);
      if (found?.table !== undefined && statement.column !== undefined) {
        columnOf(found, found.table, statement.column, what);
      }
    };

    for (const [index, statement] of statements.entries()) {
      position = index;
      failed = false;
      switch (statement._tag) {
        case "AlterTable":
          alterTable(statement);
          break;
        case "Begin":
        case "Commit":
          inTransaction = statement._tag === "Begin";
          droppedIndexes.clear();
          break;
        case "CreateIndex":
          createIndex(statement);
          break;
        case "CreateSchema":
          createSchema(statement);
          break;
        case "CreateTable":
          createTable(statement);
          break;
        case "CreateTemporaryTable":
          createTemporaryTable(statement);
          break;
        case "CreateView":
          createView(statement);
          break;
        case "DropIndex":
          dropIndex(statement);
          break;
        case "DropSchema":
          dropSchema(statement);
          break;
        case "DropTable":
          dropTable(statement);
          break;
        case "DropView":
          dropView(statement);
          break;
        case "Guard":
          guard(statement);
          break;
        case "Insert":
          insert(statement);
          break;
      }
    }
    const result: DatabaseSchema = {
      namespaces: [...namespaces.values()],
      tables: [...relations.values()],
      ...(views.size ? { views: [...views.values()] } : {}),
    };
    // Undeclared namespaces, duplicate columns and duplicate indexes are reported above, in
    // statement order.
    diagnostics.push(
      ...validateDatabase(result, side)
        .filter(
          (item) =>
            item.code !== "UndeclaredNamespace" &&
            item.code !== "DuplicateColumn" &&
            item.code !== "DuplicateIndex",
        )
        .map((item) => {
          const index = origin.get(tableKey(item.table));
          return index === undefined ? item : { ...item, ...statementLocation(statements, index) };
        }),
    );
    return diagnostics.length
      ? Effect.fail(new SchemaDiffError({ diagnostics }))
      : Effect.succeed(result);
  });

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/** The refusal of a model with virtual tables (ADR 0077 Decision 6.1), also given by the lowering. */
export const virtualTablesUnsupported = (items: readonly DatabaseVirtualTable[]): string =>
  items
    .map(
      (item) =>
        `Virtual table ${item.name} cannot be written: the DuckDB subset has no virtual tables`,
    )
    .join("; ");

/**
 * Whether two models are equal, namespaces as a set, tables in order and views by identity, since
 * they are written in dependency order.
 */
const sameModel = (model: DatabaseSchema, restored: DatabaseSchema): boolean => {
  const before = model.namespaces ?? [];
  const after = restored.namespaces ?? [];
  const viewsOf = (schema: DatabaseSchema) =>
    (schema.views ?? [])
      // ADR 0020: an absent view options map and `{}` are the same value.
      .map(({ options, ...view }) => [tableKey(view.identity), view] as const)
      .toSorted(([a], [b]) => compareCodePoints(a, b)) as unknown as SchemaValue;
  return (
    schemaValueEqual(viewsOf(model), viewsOf(restored)) &&
    before.length === after.length &&
    before.every((namespace) =>
      after.some((other) =>
        schemaValueEqual(namespace as unknown as SchemaValue, other as unknown as SchemaValue),
      ),
    ) &&
    schemaValueEqual(model.tables.map(comparable), restored.tables.map(comparable))
  );
};

// ADR 0020: an absent index options map and `{}` are the same value.
const comparable = (table: DatabaseTable): SchemaValue =>
  (table.indexes === undefined
    ? table
    : {
        ...table,
        indexes: table.indexes.map(({ options, ...index }) =>
          options === undefined || Object.keys(options).length === 0
            ? index
            : { ...index, options },
        ),
      }) as unknown as SchemaValue;

const schemaDocument = document(schema, trivia);

/**
 * Writes a model back as DuckDB statements, including a JSON-restored one: `CREATE SCHEMA` for
 * every namespace but `main`, then every table with a qualified name, its columns in order with
 * canonical upper-case types, then its constraints in order, each foreign key qualified with its
 * table's schema. A primary-key column's `NOT NULL` is implied, not written. Then every index,
 * table by table, with its table's qualified name; expression terms are parenthesized. Then every
 * view with a qualified name, in dependency order. Values the subset cannot write (catalogs, a
 * missing or misplaced predefined mark, unknown options, constraint kinds, index terms or data
 * types, keys that are not folded names, undeclared namespaces or tables, partial indexes, view
 * cycles and triggers) fail with `EncodeError`, as does any model that does not read back as
 * itself; an invalid model fails with the `SchemaDiffError` of `validateDatabase`.
 */
export const fromDatabaseSchema = (
  model: DatabaseSchema,
): Effect.Effect<readonly Statement[], EncodeError | SchemaDiffError> =>
  Effect.gen(function* () {
    if (!Array.isArray(model.namespaces)) {
      return yield* refuse("A DuckDB database model declares its namespaces");
    }
    if (!Array.isArray(model.tables)) {
      return yield* refuse("Database model contains malformed tables");
    }
    if (model.views !== undefined && !Array.isArray(model.views)) {
      return yield* refuse("Database model contains malformed views");
    }
    const virtualTables = virtualTableObjects(model);
    if (virtualTables.length) {
      return yield* refuse(virtualTablesUnsupported(virtualTables));
    }
    // ADR 0022: sequences are refused by name, never written without them.
    if (model.sequences?.length) {
      return yield* refuse(
        model.sequences
          .map(
            (item) =>
              `Sequence ${[item.identity.catalog, item.identity.schema, item.identity.name]
                .filter((part) => part !== undefined)
                .join(".")} cannot be written: the DuckDB subset has no sequences yet`,
          )
          .join("; "),
      );
    }
    // ADR 0023: functions are refused by name, never written without them.
    if (model.functions?.length) {
      return yield* refuse(
        model.functions
          .map(
            (item) =>
              `Function ${functionLabel(item)} cannot be written: the DuckDB subset has no functions yet`,
          )
          .join("; "),
      );
    }
    // ADR 0028: enum types are refused by name; inline `ENUM` columns are data types.
    const enums = enumObjects(model);
    if (enums.length) {
      return yield* refuse(
        enums
          .map(
            (item) =>
              `UnsupportedEnum: ${item.label} cannot be written: the DuckDB subset has no enum types yet`,
          )
          .join("; "),
      );
    }
    // ADR 0029: comments are refused by name, never written without them.
    const comments = commentObjects([model]);
    if (comments.length) {
      return yield* refuse(
        comments
          .map(
            (item) => `UnsupportedComment: ${item.label}: comments are not supported in DuckDB yet`,
          )
          .join("; "),
      );
    }
    // ADR 0061 Decision 2.1: event triggers are refused by name, never written without them.
    if (model.eventTriggers?.length) {
      return yield* refuse(
        model.eventTriggers
          .map(
            (item) =>
              `Event trigger ${item.name} cannot be written: the DuckDB subset has no event triggers`,
          )
          .join("; "),
      );
    }
    // ADR 0073 Decision 2.1: languages, transforms, access methods and conversions are refused by name.
    if (model.languages?.length) {
      return yield* refuse(
        model.languages
          .map(
            (item) =>
              `Language ${item.name} cannot be written: the DuckDB subset has no procedural languages`,
          )
          .join("; "),
      );
    }
    if (model.transforms?.length) {
      return yield* refuse(
        model.transforms
          .map(
            (item) =>
              `Transform for ${JSON.stringify(item.type)} language ${item.language} cannot be written: the DuckDB subset has no transforms`,
          )
          .join("; "),
      );
    }
    if (model.accessMethods?.length) {
      return yield* refuse(
        model.accessMethods
          .map(
            (item) =>
              `Access method ${item.name} cannot be written: the DuckDB subset has no access methods`,
          )
          .join("; "),
      );
    }
    if (model.conversions?.length) {
      return yield* refuse(
        model.conversions
          .map(
            (item) =>
              `Conversion ${item.name} cannot be written: the DuckDB subset has no conversions`,
          )
          .join("; "),
      );
    }
    if (model.privileges?.length) {
      return yield* refuse("Database model declares privileges unsupported by DuckDB");
    }
    if (model.defaultPrivileges?.length) {
      return yield* refuse("Database model declares default privileges unsupported by DuckDB");
    }
    // ADR 0073 Decision 13.6: security labels are refused by their object.
    const labels = securityLabelObjects([model]);
    if (labels.length) {
      return yield* refuse(
        labels
          .map(
            (item) =>
              `Security label on ${item.description} cannot be written: the DuckDB subset has no security labels yet; remove it`,
          )
          .join("; "),
      );
    }
    // ADR 0073 Decision 2.1: publications and subscriptions are refused by name.
    if (model.publications?.length) {
      return yield* refuse(
        model.publications
          .map(
            (item) =>
              `Publication ${item.name} cannot be written: the DuckDB subset has no publications yet; remove it`,
          )
          .join("; "),
      );
    }
    const members = publicationMemberObjects([model]);
    if (members.length) {
      return yield* refuse(
        members
          .map(
            (item) =>
              `Member ${publicationMemberLabel(item)} of publication ${item.publication} cannot be written: the DuckDB subset has no publications yet; remove it`,
          )
          .join("; "),
      );
    }
    if (model.subscriptions?.length) {
      return yield* refuse(
        model.subscriptions
          .map(
            (item) =>
              `Subscription ${item.name} cannot be written: the DuckDB subset has no subscriptions yet; remove it`,
          )
          .join("; "),
      );
    }
    // ADR 0073 Decision 2.1: operators and casts are refused by name.
    if (model.operators?.length) {
      return yield* refuse(
        model.operators
          .map(
            (item) =>
              `Operator ${operatorLabel(item)} cannot be written: the DuckDB subset has no operators`,
          )
          .join("; "),
      );
    }
    if (model.casts?.length) {
      return yield* refuse(
        model.casts
          .map(
            (item) =>
              `Cast from type ${JSON.stringify(item.source)} to type ${JSON.stringify(item.target)} cannot be written: the DuckDB subset has no casts`,
          )
          .join("; "),
      );
    }
    // ADR 0073 Decision 2.1: operator families are refused by name.
    if (model.operatorFamilies?.length) {
      return yield* refuse(
        model.operatorFamilies
          .map(
            (item) =>
              `Operator family ${operatorFamilyLabel(item)} cannot be written: the DuckDB subset has no operator families`,
          )
          .join("; "),
      );
    }
    // ADR 0073 Decision 2.1: foreign data is refused by name.
    if (model.foreignData?.length) {
      return yield* refuse(
        model.foreignData
          .map(
            (item) =>
              `${foreignDataLabel(item)} cannot be written: the DuckDB subset has no foreign data yet; remove it`,
          )
          .join("; "),
      );
    }
    // ADR 0073 Decision 2.1: text search objects are refused by name.
    if (model.textSearch?.length) {
      return yield* refuse(
        model.textSearch
          .map(
            (item) =>
              `${textSearchLabel(item).replace("text search", "Text search")} cannot be written: the DuckDB subset has no text search objects yet; remove it`,
          )
          .join("; "),
      );
    }
    // ADR 0061 Decision 2.1: rules are refused by name, never written without them.
    if (model.rules?.length) {
      return yield* refuse(
        model.rules
          .map(
            (item) =>
              `Rule ${item.name} on ${item.target.name} cannot be written: the DuckDB subset has no rules`,
          )
          .join("; "),
      );
    }
    // ADR 0061 Decision 2.1: policies are refused by name, never written without them.
    if (model.policies?.length) {
      return yield* refuse(
        model.policies
          .map(
            (item) =>
              `Policy ${item.name} on ${item.target.name} cannot be written: the DuckDB subset has no policies`,
          )
          .join("; "),
      );
    }
    // ADR 0061 Decision 14: extended statistics are refused by name, never written without them.
    if (model.statistics?.length) {
      return yield* refuse(
        model.statistics
          .map(
            (item) =>
              `Statistics ${item.name} on ${item.target.name} cannot be written: the DuckDB subset has no extended statistics`,
          )
          .join("; "),
      );
    }
    // ADR 0026: extensions are refused by name, never written without them.
    const extensions = extensionObjects(model);
    if (extensions.length) {
      return yield* refuse(
        extensions
          .map(
            (item) =>
              `Extension ${item.name} cannot be written: the DuckDB subset has no extensions yet`,
          )
          .join("; "),
      );
    }
    // ADR 0024: externals are refused by name, never written without them.
    const externals = externalObjects(model);
    if (externals.length) {
      return yield* refuse(
        externals
          .map(
            (item) =>
              `${item.label} cannot be written: the DuckDB subset has no external objects yet`,
          )
          .join("; "),
      );
    }
    if (model.triggers?.length) {
      return yield* refuse(
        "Database model contains triggers, which the DuckDB subset does not support",
      );
    }
    const schemas = (yield* Effect.forEach(model.namespaces, namespaceStatement)).flat();
    const names = new Map(model.namespaces.map((item) => [item.identity.name, item.name]));
    if (!names.has(defaultNamespace)) {
      return yield* refuse(
        `A DuckDB database model declares the predefined ${defaultNamespace} namespace`,
      );
    }
    const tables = new Map(
      model.tables.flatMap((table) => {
        try {
          return [[tableKey(table.identity), table] as const];
        } catch {
          return [];
        }
      }),
    );
    const created = yield* Effect.forEach(model.tables, (table) =>
      tableSyntax(table, { namespace: (key) => names.get(key), table: (key) => tables.get(key) }),
    );
    // Every table is checked by tableSyntax, so its schema is declared.
    const indexes = yield* Effect.forEach(model.tables, (table) =>
      indexSyntax(table, names.get(table.identity.schema!)!, columnNames(table)),
    );
    const views = yield* viewsInDependencyOrder(
      yield* Effect.forEach(model.views ?? [], (view) => viewSyntax(view, (key) => names.get(key))),
    );
    const diagnostics = validateDatabase(model, "after");
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    const statements: readonly Statement[] = [...schemas, ...created, ...indexes.flat(), ...views];
    // Encoding and reparsing validate the asserted ASTs; the model of the result must be the
    // input, so no value is dropped or normalized silently.
    const text = yield* schemaDocument
      .encode(statements)
      .pipe(
        Effect.catchDefect(() =>
          refuse("Invalid DuckDB constraint, expression or name in database model"),
        ),
      );
    const decoded = yield* schemaDocument
      .decode(text)
      .pipe(Effect.mapError((error) => new EncodeError({ message: error.message })));
    const restored = yield* toDatabaseSchema(decoded).pipe(
      Effect.mapError((error) => new EncodeError({ message: error.message })),
    );
    if (!sameModel(model, restored)) {
      return yield* refuse(
        "Database model contains values that DuckDB does not represent as given",
      );
    }
    return decoded;
  });
