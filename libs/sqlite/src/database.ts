import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import {
  commentObjects,
  enumObjects,
  extensionObjects,
  externalObjects,
  foreignDataLabel,
  functionLabel,
  NotModelledYet,
  OpaqueStatement,
  operatorFamilyLabel,
  operatorLabel,
  publicationMemberLabel,
  publicationMemberObjects,
  SchemaDiffError,
  schemaValueEqual,
  securityLabelObjects,
  textSearchLabel,
  UnmatchedTransaction,
  validateDatabase,
} from "@uncutsql/core";
import type {
  Constraint,
  DatabaseSchema,
  DatabaseTable,
  DatabaseTrigger,
  DatabaseView,
  DatabaseVirtualTable,
  DataStatementSet,
  DataStatementUse,
  DiffDiagnostic,
  SchemaValue,
  StatementFlow,
  TableIdentity,
} from "@uncutsql/core";

import { refusedAddColumn } from "./add-column.ts";
import { alterConstraints, constraintAction, withoutColumn } from "./alter-constraint.ts";
import type { AlterConstraint } from "./alter-constraint.ts";
import type { AlterTableRenameColumn, AlterTableStatement } from "./codecs/alter-table.ts";
import type { AlterTableAddColumn, AlterTableRename } from "./codecs/alter-table.ts";
import type { AlterTableDropColumn } from "./codecs/alter-table.ts";
import type { CreateIndex } from "./codecs/create-index/create-index-rule.ts";
import type { CreateTableAs } from "./codecs/create-table-as/create-table-as-rule.ts";
import type {
  CreateTable,
  CreateTableStatement,
} from "./codecs/create-table-statement/create-table-statement-rule.ts";
import type { CreateTrigger } from "./codecs/create-trigger/create-trigger-rule.ts";
import type { CreateView } from "./codecs/create-view/create-view-rule.ts";
import type { CreateVirtualTable } from "./codecs/create-virtual-table.ts";
import type { DataStatement } from "./codecs/data-statements.ts";
import type { Vacuum } from "./codecs/database-statements.ts";
import type { Attach, Detach } from "./codecs/database-statements.ts";
import type { DropStatement } from "./codecs/drop-statement.ts";
import type { Expression } from "./codecs/expression/types.ts";
import type { Pragma, PragmaValue } from "./codecs/session-statements.ts";
import type { TableDefinition } from "./codecs/table-definition/table-definition-rule.ts";
import type { TableOption } from "./codecs/table-options.ts";
import type { TableReference } from "./codecs/table-reference.ts";
import { flowLowering, rolledBack } from "./data-flow.ts";
import type { DeclaredTable } from "./data-flow.ts";
import { resolveDataStatement, rowidNames, unresolvedIndexColumns } from "./data-resolution.ts";
import { resolveExpression, traceColumn } from "./data-resolution.ts";
import type { Access, Resolution, SchemaBody } from "./data-resolution.ts";
import type { Catalog, Relation } from "./data-resolution.ts";
import type { ColumnTrace, WatchedColumn } from "./data-resolution.ts";
import { statementLocation } from "./documents.ts";
import { refusedDropColumn } from "./drop-column.ts";
import { grammar as defaultGrammar } from "./grammar.ts";
import { indexesFromDatabaseSchema, indexModel } from "./indexes.ts";
import { codecsOf } from "./profile-codecs.ts";
import type { ProfileCodecs, SqliteProfileGrammar } from "./profile-codecs.ts";
import { autoincrement } from "./rebuild.ts";
import { foreignKeyParents, triggerReferences, viewReferences } from "./references.ts";
import type { NameReference } from "./references.ts";
import {
  namesTextOfColumn,
  renameColumnInIndex,
  renameColumnInTable,
  renameColumnInTrigger,
  renameColumnInView,
  renameInIndex,
  renameInTable,
  renameInTrigger,
  renameInView,
} from "./rename-references.ts";
import type { ColumnRename, TableRename } from "./rename-references.ts";
import { createdTable, isRefusal } from "./result-columns.ts";
import { foldIdentifier, tableIdentity } from "./schema-identity.ts";
import type { Statement } from "./schema-rule.ts";
import { semanticValue, syntaxConstraint } from "./schema-value.ts";
import { triggerDefinition, triggerModel, triggersFromDatabaseSchema } from "./triggers.ts";
import { viewsFromDatabaseSchema } from "./views.ts";
import { float32, int32, rtreeColumnType } from "./virtual-fit.ts";
import type { ExactType } from "./virtual-fit.ts";
import {
  alsoDroppedShadowNames,
  createdShadowTables,
  knownModule,
  reservedShadowNames,
  shadowCollisionMessage,
  shippedModules,
} from "./virtual-modules.ts";
import { isModuleRefusal } from "./virtual-modules/shared.ts";
import {
  externalContent,
  renamedVirtualTable,
  virtualReads,
  virtualTableModel,
  virtualTablesFromDatabaseSchema,
  virtualWriteRefusal,
  vocabularySource,
} from "./virtual-tables.ts";

/**
 * The fields of `sqliteModel` (ADR 0017 Decision 4). `tableOptions` maps each option word of
 * the grammar to its key in the model's table options; every word must be mapped.
 */
export interface SqliteModelProfile<Option extends string = TableOption> {
  readonly grammar: SqliteProfileGrammar<Option>;
  /** Rules of the profile's own on the statements that declare or change a table, index or view. */
  readonly statementRule?: SqliteStatementRule<Option>;
  readonly tableOptions: { readonly [Word in Option]: string };
}

/**
 * A table, index or view of the structure, as a statement that would declare it now: with the
 * columns that ADD COLUMN added and the names that renames rewrote. `schema` is the folded schema
 * that holds it, written or not.
 */
export interface SqliteDeclaration<Option extends string = TableOption> {
  readonly schema: string;
  readonly statement: CreateTable<TableDefinition, Option> | CreateIndex | CreateView;
}

/** A CREATE TABLE, INDEX or VIEW or an ALTER TABLE that SQLite's model applied. */
export interface SqliteAppliedStatement<Option extends string = TableOption> {
  /** What the statement declared or changed. */
  readonly declaration: SqliteDeclaration<Option>;
  /** Every table, index and view after the statement. */
  readonly declarations: () => readonly SqliteDeclaration<Option>[];
  readonly statement: SqliteModelStatement<Option>;
}

/** The diagnostics of an applied statement; the model reports them at that statement. */
export type SqliteStatementRule<Option extends string = TableOption> = (
  applied: SqliteAppliedStatement<Option>,
  side: DiffDiagnostic["side"],
) => readonly DiffDiagnostic[];

/** The schema statements of a model whose grammar has the option words `Option`. */
export type SqliteModelStatement<Option extends string = TableOption> = Statement<
  CreateTableStatement<TableDefinition, Expression, Option>
>;

/** What `fromDatabaseSchema` returns: tables, indexes, views, triggers, then virtual tables. */
export type SqliteModelObject<Option extends string = TableOption> =
  | CreateTable<TableDefinition, Option>
  | CreateVirtualTable
  | CreateIndex
  | CreateView
  | CreateTrigger;

/** A model: the database model of statements, and back (ADR 0017 Decision 4). */
export interface SqliteModel<Option extends string = TableOption> {
  /** Materializes a supported model, including a JSON-restored baseline, as statements. */
  readonly fromDatabaseSchema: (
    database: DatabaseSchema,
  ) => Effect.Effect<SqliteModelObject<Option>[], SchemaDiffError | EncodeError>;
  /**
   * Resolves identifiers, placement and vendor options; core receives normalized keys.
   * `options.onDataStatement` is told each data statement after it resolves (ADR 0046
   * Decision 1.4); the result and the diagnostics do not depend on it.
   */
  readonly toDatabaseSchema: (
    statements: readonly SqliteModelStatement<Option>[],
    side?: DiffDiagnostic["side"],
    options?: { readonly onDataStatement?: (use: DataStatementUse) => void },
  ) => Effect.Effect<DatabaseSchema, SchemaDiffError | EncodeError>;
  /**
   * Replays `statements` as `toDatabaseSchema` does and returns the data flow of each, in order
   * (ADR 0048 Decision 3).
   */
  readonly toDataFlow: (
    statements: readonly SqliteModelStatement<Option>[],
  ) => Effect.Effect<readonly StatementFlow[], SchemaDiffError | EncodeError>;
}

/** Option words by model key, of a complete profile. */
type OptionKeys = Readonly<Record<string, string>>;

/** Structural semantic values, not source text or a parser AST. */
const constraint = (value: { readonly _tag: string }): Constraint => ({
  kind: value._tag,
  properties: Object.fromEntries(
    Object.entries(value)
      .filter(([key, item]) => key !== "_tag" && item !== undefined)
      .map(([key, item]) => [key, semanticValue(item)]),
  ),
});

const tableModel = (
  table: CreateTable,
  tableOptions: OptionKeys,
  indexes: readonly CreateIndex[] = [],
): DatabaseTable => {
  const identity = tableIdentity(table);
  return {
    identity: { catalog: identity.schema, name: identity.name },
    name: table.name,
    ...(indexes.length
      ? {
          indexes: indexes
            .map(indexModel)
            .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
        }
      : {}),
    columns: table.columns.map((column) => ({
      constraints: column.constraints.map(constraint),
      dataType: column.typeName ?? null,
      key: foldIdentifier(column.name),
      name: column.name,
    })),
    constraints: table.tableConstraints.map(constraint),
    options: Object.fromEntries(
      Object.entries(tableOptions)
        .filter(([option]) => (table.options as readonly string[] | undefined)?.includes(option))
        .map(([, key]) => [key, true]),
    ),
  };
};

/**
 * The table that reads of a known module's table see (ADR 0077 Decisions 7.1 and 9.1): its visible
 * columns with their types, and no key but the `id` of an R*Tree. `undefined` for an opaque read.
 */
const readableTable = (
  virtual: DatabaseVirtualTable,
  tableOptions: OptionKeys,
): DeclaredTable | undefined => {
  const { columns, readsAnyTable, unstored } = virtualReads(virtual);
  if (readsAnyTable || columns === undefined) {
    return undefined;
  }
  const tree = virtual.module === "rtree" || virtual.module === "rtree_i32";
  const visible = columns.filter((column) => !column.hidden);
  const exact = new Map(
    visible.flatMap((column, index): [string, ExactType][] => {
      const type = rtreeColumnType(virtual.module, column, index);
      return type ? [[column.key, type]] : [];
    }),
  );
  const statement: CreateTable = {
    _tag: "CreateTable",
    columns: visible.map((column, index) => ({
      // A coordinate is never NULL: SQLite stores 0 for one.
      constraints:
        tree && index === 0
          ? [{ _tag: "PrimaryKey" }]
          : exact.has(column.key)
            ? [{ _tag: "NotNull" }]
            : [],
      name: column.name,
      typeName: tree && index === 0 ? "INTEGER" : column.type || undefined,
    })),
    ifNotExists: false,
    name: virtual.name,
    schema: virtual.identity.catalog!,
    tableConstraints: [],
    temporary: false,
  };
  return {
    indexes: [],
    model: tableModel(statement, tableOptions),
    statement,
    virtual: {
      domains: new Map(
        [...exact].flatMap(([key, type]) =>
          type === "integer" ? [] : [[key, [type === "int32" ? int32 : float32]] as const],
        ),
      ),
      ...(tree ? { exact } : {}),
      unstored: new Set(unstored),
    },
  };
};

const viewModel = (view: CreateView): DatabaseView => ({
  identity: { catalog: tableIdentity(view).schema, name: foldIdentifier(view.name) },
  name: view.name,
  ...(view.columns ? { columns: view.columns } : {}),
  query: semanticValue(view.query),
});

const temporaryDiagnostics = (
  statement: CreateTable | CreateView,
  side: DiffDiagnostic["side"],
): DiffDiagnostic[] => {
  const id = tableIdentity(statement);
  return statement.temporary && id.schema !== "temp"
    ? [
        {
          code: "InvalidTemporarySchema",
          message: `TEMP declaration ${JSON.stringify([id.schema, id.name])} must use the temp schema`,
          side,
          table: { catalog: id.schema, name: id.name },
        },
      ]
    : [];
};

const sameModel = <Model>(left: Model, right: Model) =>
  schemaValueEqual(left as SchemaValue, right as SchemaValue);

/** A name as a statement writes it. */
const written = (schema: string | undefined, name: string) =>
  schema === undefined ? name : `${schema}.${name}`;

type RelationKind = "a table" | "a view" | "a virtual table" | "an index";
type ObjectKind = RelationKind | "a trigger";

/** What each DROP statement removes, and the code for a name that denotes nothing. */
const drops = {
  DropIndex: { code: "UndeclaredIndex", kind: "an index", verb: "DROP INDEX" },
  DropTable: { code: "UndeclaredTable", kind: "a table", verb: "DROP TABLE" },
  DropTrigger: { code: "UndeclaredTrigger", kind: "a trigger", verb: "DROP TRIGGER" },
  DropView: { code: "UndeclaredView", kind: "a view", verb: "DROP VIEW" },
} as const;

/** The kinds each DROP looks a name up among: SQLite finds tables and views together. */
const lookups: Readonly<Record<ObjectKind, readonly ObjectKind[]>> = {
  "an index": ["an index"],
  "a table": ["a table", "a view", "a virtual table"],
  "a trigger": ["a trigger"],
  "a view": ["a table", "a view", "a virtual table"],
  "a virtual table": ["a virtual table"],
};

/** Replaces the entries of a map, keeping the map. */
const replace = <Value>(map: Map<string, Value>, entries: ReadonlyMap<string, Value>) => {
  map.clear();
  for (const [name, value] of entries) {
    map.set(name, value);
  }
};

/** What a data statement reads, writes and overwrites, before it is printed and located. */
interface DataStatementFacts {
  readonly kind: DataStatementUse["kind"];
  readonly overwrites: DataStatementUse["overwrites"];
  readonly reads: DataStatementSet;
  readonly statement: DataStatement;
  readonly target?: TableIdentity;
  readonly writes: DataStatementSet;
}

const dataKinds = {
  Delete: "delete",
  Insert: "insert",
  Select: "query",
  Update: "update",
} as const;

/**
 * ADR 0046 Decision 1.4. A name that does not resolve, a read the resolver cannot enumerate and
 * a write to a view (whose triggers write elsewhere) count as every table.
 */
const dataStatementFacts = (
  statement: DataStatement,
  access: Access,
  failed: boolean,
): DataStatementFacts => {
  const { write } = access;
  const unknown = failed || write?.view === true;
  const base = { kind: dataKinds[statement._tag], statement };
  const written = write === undefined ? [] : [write.target];
  return {
    ...base,
    overwrites: unknown && write !== undefined ? "every column" : (write?.overwrites ?? []),
    reads:
      failed || access.opaque
        ? "every table"
        : { columns: access.readColumns, tables: access.readTables },
    ...(write === undefined ? {} : { target: write.target }),
    writes: unknown
      ? "every table"
      : {
          columns:
            write === undefined
              ? []
              : write.columns.map((column) => ({ column, table: write.target })),
          tables: written,
        },
  };
};

/** An object that a failed statement names; without a schema it stands for any schema. */
interface FailedName {
  readonly kind: "relation" | "trigger";
  readonly name: string;
  readonly schema?: string;
}

/** An object in the structure, with the statement that declared it and that statement's index. */
interface Entry<Model, Statement> {
  readonly at: number;
  readonly model: Model;
  readonly statement: Statement;
}

/** The model of a table is without its indexes, which later statements add. */
interface TableEntry extends Entry<DatabaseTable, CreateTable> {
  /** The columns that ADD COLUMN added, by key, with the index of that statement. */
  readonly added: ReadonlyMap<string, number>;
  readonly indexes: CreateIndex[];
}

const hasRowid = (statement: CreateTable): boolean =>
  !(statement.options as readonly string[] | undefined)?.includes("WITHOUT ROWID");

/** The schemas that exist without ATTACH. */
export const schemaNames: ReadonlySet<string> = new Set(["main", "temp"]);

/** SQLite's `SQLITE_MAX_ATTACHED` in the reference build. */
const maxAttached = 10;

/** An attached schema (ADR 0077 Decision 4). The object identifies one attachment of the name. */
interface Attachment {
  /** The relation names that the document dropped or renamed: no longer of the unknown part. */
  readonly gone: Set<string>;
  readonly goneTriggers: Set<string>;
  /** The open transaction read or wrote it, so SQLite refuses its DETACH. */
  locked: boolean;
}

/** An unqualified name that nothing known has, while a database is attached (Decision 4.4). */
const unqualifiedRefusal = (what: string) =>
  `${what} is not declared, and finding it in an attached database is not supported yet: qualify names of attached databases`;

/** Pragmas that read the database of their schema, without one `main` only. */
const schemaReads: ReadonlySet<string> = new Set([
  "application_id",
  "data_version",
  "default_cache_size",
  "freelist_count",
  "incremental_vacuum",
  "max_page_count",
  "page_count",
  "schema_version",
  "user_version",
]);

/** Pragmas that, without a schema, read every database. */
const everyRead: ReadonlySet<string> = new Set([
  "integrity_check",
  "optimize",
  "quick_check",
  "table_list",
]);

/** Pragmas that read the object their argument names. */
const objectReads: ReadonlySet<string> = new Set([
  "foreign_key_check",
  "foreign_key_list",
  "index_info",
  "index_list",
  "index_xinfo",
  "table_info",
  "table_xinfo",
]);

/** What REINDEX reads as other than a table or index: SQLite's collations, and EXPRESSIONS. */
export const reindexNames: ReadonlySet<string> = new Set([
  "binary",
  "nocase",
  "rtrim",
  "expressions",
]);

/**
 * The structure as statements build it, one at a time in source order (ADR 0036 Decision 3). A
 * statement applies whole, or returns its diagnostics and changes nothing.
 */
const structureBuilder = (
  tableOptions: OptionKeys,
  side: DiffDiagnostic["side"],
  rule: SqliteStatementRule | undefined,
) => {
  const tables = new Map<string, TableEntry>();
  const views = new Map<string, Entry<DatabaseView, CreateView>>();
  const virtualTables = new Map<string, Entry<DatabaseVirtualTable, CreateVirtualTable>>();
  const triggers = new Map<string, Entry<DatabaseTrigger, CreateTrigger>>();
  /** The tables, virtual tables, views and indexes by the name they take in their schema. */
  const relationNames = new Map<string, RelationKind>();
  /** What DROP statements removed from `relationNames`, to resolve references at the end. */
  const dropped = new Map<string, RelationKind>();
  /** Schemas that have ever held an AUTOINCREMENT table, whose `sqlite_sequence` outlives it. */
  const sequenced = new Set<string>();
  const failed: FailedName[] = [];
  /** In attach order. No rollback undoes an attachment, so `snapshot` does not restore it. */
  const attached = new Map<string, Attachment>();
  /** The schemas that were attached and are no longer. */
  const detached = new Set<string>();
  /** The indexes on the opaque tables, by the table's identity. */
  const opaqueIndexes = new Map<string, readonly CreateIndex[]>();
  const key = (schema: string, name: string) => JSON.stringify([schema, name]);
  const parts = (identity: string) => JSON.parse(identity) as [schema: string, name: string];
  /** A relation of an attached schema that is known to exist, with unknown columns. */
  const isOpaque = (identity: string) => {
    const kind = relationNames.get(identity);
    return (
      kind !== undefined &&
      kind !== "an index" &&
      !tables.has(identity) &&
      !views.has(identity) &&
      !virtualTables.has(identity)
    );
  };
  /** The relations that a statement may name where an index cannot stand. */
  const relationKeys = () =>
    [...relationNames].filter(([, kind]) => kind !== "an index").map(([identity]) => identity);
  const opaqueKeys = () => [...relationNames.keys()].filter(isOpaque);
  /** The created shadow tables of the virtual tables, by identity. Derived, never stored. */
  const shadowTables = (owners = virtualTables) =>
    new Map(
      Array.from(owners.values()).flatMap(({ model }) =>
        createdShadowTables(model).map(
          (item) => [key(model.identity.catalog!, item.name), item] as const,
        ),
      ),
    );
  /** `names` with the shadow tables of `owners`, which are tables to the statements. */
  const withShadows = (names: ReadonlyMap<string, RelationKind>, owners = virtualTables) =>
    new Map<string, RelationKind>([
      ...Array.from(shadowTables(owners).keys(), (identity) => [identity, "a table"] as const),
      ...names,
    ]);
  const relationKeysWithShadows = () => [...new Set([...relationKeys(), ...shadowTables().keys()])];
  /** Whether a virtual table of `schema` reserves `name`. */
  const reserves = (schema: string, name: string) => {
    const owner = virtualTables.get(key(schema, name.slice(0, name.lastIndexOf("_"))));
    return owner !== undefined && reservedShadowNames(owner.model).includes(name);
  };
  /**
   * Whether no new object may take `name`. SQLite looks the virtual table up as an unqualified
   * name, so the schema of the new object does not matter.
   */
  const isReserved = (name: string) => {
    if (!virtualTables.size) {
      return false;
    }
    const [schema] = search(relationKeys(), name.slice(0, name.lastIndexOf("_")), undefined);
    return schema !== undefined && reserves(schema, name);
  };
  /**
   * Whether SQLite protects the table as a shadow table: one that the module created, or a table
   * of the user that has a reserved name.
   */
  const isShadow = (schema: string, name: string) =>
    reserves(schema, name) &&
    (shadowTables().has(key(schema, name)) || relationNames.get(key(schema, name)) === "a table");
  /** Whether an attached file may have a relation of this folded name that replay cannot see. */
  const unseen = (schema: string, name: string) => {
    const attachment = attached.get(schema);
    return (
      attachment !== undefined &&
      !attachment.gone.has(name) &&
      !relationNames.has(key(schema, name))
    );
  };
  /** A relation that a statement may change although its columns are not known. */
  const hidden = (schema: string, name: string) =>
    !name.startsWith("sqlite_") && (unseen(schema, name) || isOpaque(key(schema, name)));
  /** Whether nothing known has this name, which an attached file may then have. */
  const elsewhere = (identities: Iterable<string>, name: string) =>
    attached.size > 0 && ![...identities].some((item) => parts(item)[1] === name);
  const touch = (schema: string | undefined) => {
    const attachment = schema === undefined ? undefined : attached.get(foldIdentifier(schema));
    if (attachment) {
      attachment.locked = true;
    }
  };
  const touchAll = () => {
    for (const attachment of attached.values()) {
      attachment.locked = true;
    }
  };
  const viewModels = () => Array.from(views.values(), (entry) => entry.model);
  const triggerModels = () => Array.from(triggers.values(), (entry) => entry.model);

  const isFailed = ({ kind, name, schema }: FailedName) =>
    failed.some(
      (item) =>
        item.kind === kind &&
        item.name === name &&
        (item.schema === undefined || schema === undefined || item.schema === schema),
    );
  /** The diagnostics to report: none on an object that an earlier failed statement names. */
  const refuse = (names: readonly FailedName[], diagnostics: readonly DiffDiagnostic[]) => {
    const silent = names.some(isFailed);
    failed.push(...names);
    return silent ? [] : diagnostics;
  };
  const taken = (
    verb: string,
    target: string,
    kind: RelationKind,
    table: DiffDiagnostic["table"],
  ): DiffDiagnostic => ({
    code: "RelationNameCollision",
    message: `${verb} ${target}: the name is taken by ${kind}`,
    side,
    table,
  });

  /** Why a new relation cannot take the name of a shadow table, `IF NOT EXISTS` or not. */
  const shadowNameRefusal = (
    verb: string,
    statement: { readonly name: string; readonly schema?: string },
    id: { readonly name: string; readonly schema: string },
    table: DiffDiagnostic["table"],
  ): readonly DiffDiagnostic[] | undefined => {
    const reason = isReserved(id.name)
      ? `object name reserved for internal use: ${statement.name}`
      : shadowTables().has(key(id.schema, id.name))
        ? `table ${statement.name} already exists`
        : undefined;
    return reason === undefined
      ? undefined
      : refuse(
          [{ kind: "relation", name: id.name, schema: id.schema }],
          [
            {
              code: "RelationNameCollision",
              message: `${verb} ${written(statement.schema, statement.name)}: ${reason}`,
              side,
              table,
            },
          ],
        );
  };

  /**
   * CREATE … IF NOT EXISTS on a taken name: no effect over an equal object of the same kind,
   * refused over a different one, which SQLite would silently keep (ADR 0036 Decision 3).
   */
  const ifNotExisting = (
    equal: boolean,
    verb: string,
    target: string,
    existing: ObjectKind,
    own: FailedName,
    table: DiffDiagnostic["table"],
  ): readonly DiffDiagnostic[] =>
    equal
      ? []
      : refuse(
          [own],
          [
            {
              code: "IgnoredIfNotExists",
              message: `${verb} IF NOT EXISTS ${target}: differs from the existing ${existing.slice(existing.indexOf(" ") + 1)} and would be skipped`,
              side,
              table,
            },
          ],
        );

  const declarations = (): readonly SqliteDeclaration[] => [
    ...Array.from(tables.values()).flatMap(({ indexes, model, statement }) => {
      const schema = model.identity.catalog!;
      return [statement, ...indexes].map((item) => ({ schema, statement: item }));
    }),
    ...Array.from(views.values(), ({ model, statement }) => ({
      schema: model.identity.catalog!,
      statement,
    })),
  ];
  /** The profile's diagnostics on a statement that applied. */
  const applied = (
    statement: Statement,
    schema: string,
    declared: SqliteDeclaration["statement"],
  ): readonly DiffDiagnostic[] =>
    rule?.({ declaration: { schema, statement: declared }, declarations, statement }, side) ?? [];

  const createTable = (statement: CreateTable, at: number): readonly DiffDiagnostic[] => {
    const model = tableModel(statement, tableOptions);
    const id = tableIdentity(statement);
    const identity = key(id.schema, id.name);
    const existing = tables.get(identity);
    const kind = relationNames.get(identity);
    const shadowed = shadowNameRefusal("CREATE TABLE", statement, id, model.identity);
    if (shadowed) {
      return shadowed;
    }
    const temporary = temporaryDiagnostics(statement, side);
    if (statement.ifNotExists && kind !== undefined && !temporary.length) {
      return ifNotExisting(
        existing !== undefined && sameModel(existing.model, model),
        "CREATE TABLE",
        written(statement.schema, statement.name),
        kind,
        { kind: "relation", name: id.name, schema: id.schema },
        model.identity,
      );
    }
    const diagnostics = [
      ...validateDatabase({ tables: existing ? [existing.model, model] : [model] }, side),
      ...temporary,
    ];
    if (kind !== undefined && (kind !== "a table" || !existing)) {
      diagnostics.push(
        taken("CREATE TABLE", written(statement.schema, statement.name), kind, model.identity),
      );
    }
    if (diagnostics.length) {
      return refuse([{ kind: "relation", name: id.name, schema: id.schema }], diagnostics);
    }
    tables.set(identity, { added: new Map(), at, indexes: [], model, statement });
    relationNames.set(identity, "a table");
    if (autoincrement(statement)) {
      sequenced.add(id.schema);
    }
    return applied(statement, id.schema, statement);
  };

  const typing = () => ({
    catalog,
    table: (schema: string, name: string) => tables.get(key(schema, name)),
    virtual: (schema: string, name: string) => {
      const model = virtualTables.get(key(schema, name))?.model;
      return model && virtualReads(model).columns;
    },
  });

  /** The table that CREATE TABLE … AS creates, or `undefined` when its columns are not known. */
  const created = (statement: CreateTableAs): DeclaredTable | undefined => {
    const table = createdTable(statement, typing());
    return isRefusal(table)
      ? undefined
      : { indexes: [], model: tableModel(table, tableOptions), statement: table };
  };

  /** CREATE TABLE … AS creates the table that the columns of its query make (ADR 0036 Decision 3). */
  const createTableAs = (statement: CreateTableAs, at: number): readonly DiffDiagnostic[] => {
    const id = tableIdentity(statement);
    const own: FailedName = { kind: "relation", name: id.name, schema: id.schema };
    // IF NOT EXISTS over an existing name skips the query, which SQLite never resolves then.
    if (!(statement.ifNotExists && relationNames.has(key(id.schema, id.name)))) {
      const resolution = resolveDataStatement({ _tag: "Select", query: statement.query }, catalog);
      if (resolution.failures.length) {
        const reported = unresolvedNames(resolution, resolution.relations[0] ?? { name: "" });
        failed.push(own);
        return reported;
      }
    }
    const table = createdTable(statement, typing());
    if (isRefusal(table)) {
      return refuse(
        [own],
        [
          {
            code: NotModelledYet,
            message: `CREATE TABLE ${id.schema}.${statement.name} AS: ${table.refusal} is not supported yet`,
            side,
            table: { catalog: id.schema, name: statement.name },
          },
        ],
      );
    }
    return createTable(table, at);
  };

  /**
   * With a database attached, SQLite keeps the names that a view or trigger outside `temp` reads
   * within its schema (ADR 0077 Decision 4.3). `undefined` when `references` stay there.
   */
  const crossSchema = (
    kind: "trigger" | "view",
    name: string,
    holder: string,
    references: readonly NameReference[],
  ): readonly DiffDiagnostic[] | undefined => {
    const other =
      attached.size && holder !== "temp"
        ? references.find((item) => item.schema !== undefined && item.schema !== holder)
        : undefined;
    return other === undefined
      ? undefined
      : refuse(
          [
            {
              kind: kind === "view" ? "relation" : "trigger",
              name: foldIdentifier(name),
              schema: holder,
            },
          ],
          [
            {
              code: "IncompatibleChange",
              message: `${kind} ${name} cannot reference objects in database ${other.schema}`,
              side,
              table: { catalog: holder, name },
            },
          ],
        );
  };

  const createView = (statement: CreateView, at: number): readonly DiffDiagnostic[] => {
    const model = viewModel(statement);
    const id = tableIdentity(statement);
    const outside = crossSchema("view", statement.name, id.schema, viewReferences(statement));
    if (outside) {
      return outside;
    }
    const identity = key(id.schema, id.name);
    const existing = views.get(identity)?.model;
    const kind = relationNames.get(identity);
    const shadowed = shadowNameRefusal("CREATE VIEW", statement, id, model.identity);
    if (shadowed) {
      return shadowed;
    }
    const temporary = temporaryDiagnostics(statement, side);
    if (statement.ifNotExists && kind !== undefined && !temporary.length) {
      return ifNotExisting(
        existing !== undefined && sameModel(existing, model),
        "CREATE VIEW",
        written(statement.schema, statement.name),
        kind,
        { kind: "relation", name: id.name, schema: id.schema },
        model.identity,
      );
    }
    const diagnostics = [
      ...validateDatabase({ tables: [], views: existing ? [existing, model] : [model] }, side),
      ...temporary,
    ];
    if (kind !== undefined && (kind !== "a view" || !existing)) {
      diagnostics.push(
        taken("CREATE VIEW", written(statement.schema, statement.name), kind, model.identity),
      );
    }
    if (diagnostics.length) {
      return refuse([{ kind: "relation", name: id.name, schema: id.schema }], diagnostics);
    }
    views.set(identity, { at, model, statement });
    relationNames.set(identity, "a view");
    return applied(statement, id.schema, statement);
  };

  /** The columns that a module takes from a relation of `schema` (ADR 0077 Decision 7). */
  const sourceColumns =
    (schema: string) =>
    (name: string): readonly string[] | "missing" | undefined => {
      const folded = foldIdentifier(name);
      const found = catalog.relation(folded, schema);
      if (!found) {
        return isFailed({ kind: "relation", name: folded, schema }) ? undefined : "missing";
      }
      switch (found.kind) {
        case "table": {
          const entry = tables.get(key(schema, folded));
          return entry ? entry.model.columns.map((column) => column.name) : found.columns;
        }
        case "shadow": {
          return found.columns;
        }
        case "virtual": {
          return virtualTables
            .get(key(schema, folded))
            ?.model.columns?.filter((column) => !column.hidden)
            .map((column) => column.name);
        }
        case "view": {
          // The names of an attached view's query would be resolved in `main` first.
          if (schema !== "main" && schema !== "temp") {
            return undefined;
          }
          const { columns, name: view, query } = found.view;
          const table = createdTable(
            { _tag: "CreateTableAs", ifNotExists: false, name: view, query, temporary: false },
            typing(),
          );
          return (
            columns ?? (isRefusal(table) ? undefined : table.columns.map((column) => column.name))
          );
        }
        default: {
          return undefined;
        }
      }
    };

  /** The visible columns of a virtual table that is yet to be created. */
  const createdColumns = (statement: CreateVirtualTable): readonly string[] => {
    const model = virtualTableModel(statement, () => true, sourceColumns);
    return isModuleRefusal(model)
      ? []
      : (model.columns ?? []).filter((column) => !column.hidden).map((column) => column.key);
  };

  const createVirtualTable = (
    statement: CreateVirtualTable,
    at: number,
  ): readonly DiffDiagnostic[] => {
    const { name, schema } = tableIdentity({ ...statement, temporary: false });
    const table = { catalog: schema, name };
    const identity = key(schema, name);
    const kind = relationNames.get(identity);
    const own: FailedName = { kind: "relation", name, schema };
    const target = written(statement.schema, statement.name);
    const shadowed = shadowNameRefusal("CREATE VIRTUAL TABLE", statement, { name, schema }, table);
    if (shadowed) {
      return shadowed;
    }
    if (statement.ifNotExists && kind !== undefined) {
      // Equality depends on the arguments only (ADR 0077 Decisions 6.1 and 6.4): no source
      // columns, and every schema name is taken as attached.
      const existing = virtualTables.get(identity)?.model;
      const wanted = virtualTableModel(statement, () => true);
      const equal =
        existing !== undefined &&
        !isModuleRefusal(wanted) &&
        sameModel({ ...existing, columns: [] }, { ...wanted, columns: [] });
      return ifNotExisting(equal, "CREATE VIRTUAL TABLE", target, kind, own, table);
    }
    if (kind !== undefined) {
      return refuse([own], [taken("CREATE VIRTUAL TABLE", target, kind, table)]);
    }
    const read = virtualTableModel(
      statement,
      (database) => schemaNames.has(database) || attached.has(database),
      sourceColumns,
    );
    if (isModuleRefusal(read)) {
      return refuse(
        [own],
        [
          {
            code: read.code,
            message: `CREATE VIRTUAL TABLE ${target}: ${read.refusal}`,
            side,
            table,
          },
        ],
      );
    }
    const model = read;
    const blocked = createdShadowTables(model).find((item) =>
      relationNames.has(key(schema, item.name)),
    );
    if (blocked) {
      const holder = relationNames.get(key(schema, blocked.name));
      const reason = shadowCollisionMessage(
        model.module,
        statement.name,
        `${statement.name}_${blocked.suffix}`,
        holder === "an index" ? "index" : holder === "a view" ? "view" : "table",
      );
      return refuse(
        [own],
        [
          {
            code: "RelationNameCollision",
            message: `CREATE VIRTUAL TABLE ${target}: ${reason}`,
            side,
            table,
          },
        ],
      );
    }
    virtualTables.set(identity, { at, model, statement });
    relationNames.set(identity, "a virtual table");
    return [];
  };

  /** Why CREATE INDEX cannot take the name of `index`, which `kind` may hold already. */
  const indexNameDiagnostics = (
    index: CreateIndex,
    target: string,
    kind: RelationKind | undefined,
    table: DiffDiagnostic["table"],
  ): readonly DiffDiagnostic[] => {
    const diagnostics: DiffDiagnostic[] = [];
    if (kind === "a view" || kind === "a virtual table") {
      diagnostics.push(taken("CREATE INDEX", target, kind, table));
    } else if (kind !== undefined) {
      diagnostics.push({
        code: "DuplicateIndex",
        message: `Index ${index.name} conflicts with another table or index in its schema`,
        side,
        table,
      });
    }
    if (/^sqlite_/i.test(index.name)) {
      diagnostics.push({
        code: "ReservedIndexName",
        message: "Standalone index names cannot use SQLite's reserved sqlite_ prefix",
        side,
        table,
      });
    }
    return diagnostics;
  };

  const createIndex = (index: CreateIndex): readonly DiffDiagnostic[] => {
    const name = foldIdentifier(index.name);
    const tableName = foldIdentifier(index.table);
    const schema = index.schema === undefined ? undefined : foldIdentifier(index.schema);
    const own: FailedName = { kind: "relation", name, ...(schema === undefined ? {} : { schema }) };
    const named = (entries: Iterable<TableEntry | DatabaseView>) =>
      [...entries].filter((entry) => {
        const { identity } = "model" in entry ? entry.model : entry;
        return identity.name === tableName && (schema === undefined || identity.catalog === schema);
      });
    if (isReserved(name)) {
      return refuse(
        [own],
        [
          {
            code: "RelationNameCollision",
            message: `CREATE INDEX ${written(index.schema, index.name)}: object name reserved for internal use: ${index.name}`,
            side,
            table: { catalog: schema ?? "main", name: index.table },
          },
        ],
      );
    }
    // An index is in the schema of its name, `main` or `temp` without one (ADR 0077 Decision 4.3).
    const reachable = ({ identity }: { readonly identity: TableIdentity }) =>
      schema !== undefined || !attached.has(identity.catalog!);
    const [holder] = search(
      relationKeysWithShadows().filter(
        (item) => schema !== undefined || !attached.has(parts(item)[0]),
      ),
      tableName,
      schema,
    );
    if (holder !== undefined && shadowTables().has(key(holder, tableName))) {
      return refuse(
        [own],
        [
          {
            code: NotModelledYet,
            message: `CREATE INDEX ${written(index.schema, index.name)}: an index on a shadow table is not supported yet`,
            side,
            table: { catalog: holder, name: index.table },
          },
        ],
      );
    }
    if (holder !== undefined && virtualTables.has(key(holder, tableName))) {
      return refuse(
        [own],
        [
          {
            code: "IncompatibleChange",
            message: `CREATE INDEX ${written(index.schema, index.name)}: virtual tables may not be indexed`,
            side,
            table: { catalog: holder, name: index.table },
          },
        ],
      );
    }
    const matches = named(tables.values()) as TableEntry[];
    let candidates = matches.filter((entry) => reachable(entry.model));
    const outside =
      schema === undefined
        ? candidates.length < matches.length ||
          (named(viewModels()) as DatabaseView[]).some((view) => !reachable(view))
        : attached.has(schema);
    if (schema === undefined) {
      const preferred =
        candidates.find((entry) => entry.model.identity.catalog === "temp") ??
        candidates.find((entry) => entry.model.identity.catalog === "main");
      if (preferred) {
        candidates = [preferred];
      }
    }
    const requested = { catalog: index.schema ?? "main", name: index.table };
    const target = written(index.schema, index.name);
    if (candidates.length === 0 && schema !== undefined && hidden(schema, tableName)) {
      if (relationNames.get(key(schema, tableName)) !== "a view") {
        return createOpaqueIndex(index, schema, tableName);
      }
    }
    if (candidates.length === 0) {
      const view =
        (named(viewModels()) as DatabaseView[]).some(reachable) ||
        (schema !== undefined && relationNames.get(key(schema, tableName)) === "a view");
      const unresolved: FailedName = {
        kind: "relation",
        name: tableName,
        ...(schema === undefined ? {} : { schema }),
      };
      const silent = isFailed(unresolved);
      const found = search(relationKeys(), tableName, undefined);
      const nowhere = schema === undefined && attached.size > 0 && !found.length;
      const reported = refuse(
        [own],
        [
          {
            code: nowhere ? NotModelledYet : view ? "WrongObjectKind" : "UndeclaredTable",
            message: `CREATE INDEX ${target}: ${
              nowhere
                ? unqualifiedRefusal(`table ${index.table}`)
                : view
                  ? `${index.table} is a view, not a table`
                  : outside
                    ? `no such table: ${schema ?? "main"}.${index.table}`
                    : `table ${written(index.schema, index.table)} is not declared by an earlier statement`
            }`,
            side,
            table: requested,
          },
        ],
      );
      failed.push(unresolved);
      return silent ? [] : reported;
    }
    if (candidates.length > 1) {
      return refuse(
        [own],
        [
          {
            code: "IndexTableResolution",
            message: `Index ${index.name} requires an unambiguous declared table; qualify the index schema if needed`,
            side,
            table: requested,
          },
        ],
      );
    }
    const entry = candidates[0]!;
    const catalog = entry.model.identity.catalog!;
    const table = { catalog, name: entry.model.name };
    const identity = key(catalog, name);
    const kind = relationNames.get(identity);
    if (index.ifNotExists && kind !== undefined) {
      // An index of this name on another table is not among those of the target: it differs.
      const existing = entry.indexes.find((item) => foldIdentifier(item.name) === name);
      return ifNotExisting(
        existing !== undefined && sameModel(indexModel(existing), indexModel(index)),
        "CREATE INDEX",
        target,
        kind,
        { kind: "relation", name, schema: catalog },
        table,
      );
    }
    const diagnostics: DiffDiagnostic[] = [
      ...validateDatabase({ tables: [{ ...entry.model, indexes: [indexModel(index)] }] }, side),
    ];
    diagnostics.push(...indexNameDiagnostics(index, target, kind, table));
    const undeclared = unresolvedIndexColumns(
      index,
      {
        columns: entry.model.columns.map((column) => column.key),
        name: entry.model.name,
        rowid: hasRowid(entry.statement),
        schema: catalog,
      },
      `CREATE INDEX ${target} ON ${written(index.schema, index.table)}`,
    );
    // A failed statement on the table may be why a column is missing.
    if (!isFailed({ kind: "relation", name: entry.model.name, schema: catalog })) {
      diagnostics.push(
        ...undeclared.map(({ code, column, message }) => ({
          code,
          column: column!,
          message,
          side,
          table,
        })),
      );
    }
    if (diagnostics.length || undeclared.length) {
      return refuse([{ kind: "relation", name, schema: catalog }], diagnostics);
    }
    entry.indexes.push(index);
    relationNames.set(identity, "an index");
    return applied(index, catalog, index);
  };

  /** CREATE INDEX on a table whose columns are not known, which the index shows to exist. */
  const createOpaqueIndex = (
    index: CreateIndex,
    schema: string,
    tableName: string,
  ): readonly DiffDiagnostic[] => {
    const name = foldIdentifier(index.name);
    const table = { catalog: schema, name: index.table };
    const tableKey = key(schema, tableName);
    const identity = key(schema, name);
    const kind = name === tableName ? "a table" : relationNames.get(identity);
    const target = written(index.schema, index.name);
    const existing = opaqueIndexes.get(tableKey) ?? [];
    if (index.ifNotExists && kind !== undefined) {
      const found = existing.find((item) => foldIdentifier(item.name) === name);
      return ifNotExisting(
        found !== undefined && sameModel(indexModel(found), indexModel(index)),
        "CREATE INDEX",
        target,
        kind,
        { kind: "relation", name, schema },
        table,
      );
    }
    const diagnostics = indexNameDiagnostics(index, target, kind, table);
    if (diagnostics.length) {
      return refuse([{ kind: "relation", name, schema }], diagnostics);
    }
    relationNames.set(tableKey, "a table");
    relationNames.set(identity, "an index");
    opaqueIndexes.set(tableKey, [...existing, index]);
    return applied(index, schema, index);
  };

  const relations = (): DatabaseSchema => ({
    ...(views.size ? { views: viewModels() } : {}),
    tables: Array.from(tables.values(), ({ indexes, model, statement }) =>
      indexes.length ? tableModel(statement, tableOptions, indexes) : model,
    ),
  });

  const createTrigger = (trigger: CreateTrigger, at: number) =>
    Effect.gen(function* () {
      const name = foldIdentifier(trigger.name);
      const schema = trigger.schema === undefined ? undefined : foldIdentifier(trigger.schema);
      const targetName = foldIdentifier(trigger.target.name);
      const targetSchema =
        trigger.target.schema === undefined ? undefined : foldIdentifier(trigger.target.schema);
      const own: FailedName = {
        kind: "trigger",
        name,
        ...(schema === undefined ? {} : { schema }),
      };
      // A trigger is `temp` by its keyword or schema, or for a `temp` target.
      const temporary =
        trigger.temporary ||
        schema === "temp" ||
        (schema === undefined &&
          (targetSchema === "temp" ||
            (targetSchema === undefined && relationNames.has(key("temp", targetName)))));
      const holder = temporary ? "temp" : (schema ?? "main");
      const outside = crossSchema("trigger", trigger.name, holder, [
        ...(targetSchema === undefined
          ? []
          : [{ kind: "relation" as const, name: targetName, schema: targetSchema }]),
        ...triggerReferences(trigger),
      ]);
      if (outside) {
        return outside;
      }
      const triggerRefusal = (code: string, reason: string, catalog: string) =>
        refuse(
          [own],
          [
            {
              code,
              message: `CREATE TRIGGER ${written(trigger.schema, trigger.name)}: ${reason}`,
              side,
              table: { catalog, name: trigger.target.name },
            },
          ],
        );
      if (isReserved(name)) {
        return triggerRefusal(
          "RelationNameCollision",
          `object name reserved for internal use: ${trigger.name}`,
          holder,
        );
      }
      const [owner] = search(
        relationKeysWithShadows(),
        targetName,
        targetSchema ?? (temporary ? undefined : holder),
      );
      if (owner !== undefined && virtualTables.has(key(owner, targetName))) {
        return triggerRefusal(
          "IncompatibleChange",
          "cannot create triggers on virtual tables",
          owner,
        );
      }
      if (owner !== undefined && isShadow(owner, targetName)) {
        return triggerRefusal(
          "IncompatibleChange",
          "cannot create triggers on shadow tables",
          owner,
        );
      }
      const protectedWrite = trigger.actions
        .flatMap((action) => (action._tag === "TriggerSelect" ? [] : [action.value.table]))
        .find((table) => {
          const folded = foldIdentifier(table);
          const scope = temporary ? undefined : holder;
          const [found] = search(relationKeysWithShadows(), folded, scope);
          return found !== undefined && isShadow(found, folded);
        });
      if (protectedWrite !== undefined) {
        return triggerRefusal(
          "IncompatibleChange",
          `trigger "${trigger.name}" may not write to shadow table "${protectedWrite}"`,
          holder,
        );
      }
      // The relations, not the indexes: a trigger's target is one of them.
      const relations = relationKeys();
      // An unqualified target resolves as SQLite searches; a `temp` trigger reaches an attached one
      // only through it, and any other trigger only through its own schema.
      const [first] = search(relations, targetName, targetSchema);
      const reachable = ({ identity }: { readonly identity: TableIdentity }) =>
        !attached.has(identity.catalog!) ||
        (temporary ? identity.catalog === first : schema !== undefined);
      // The schema of the target: a `temp` trigger's unqualified target is in the schema that it
      // resolves to, when that one is attached.
      const attachedFirst = first !== undefined && attached.has(first) ? first : undefined;
      const scope =
        targetSchema ??
        (holder === "temp" ? attachedFirst : attached.has(holder) ? holder : undefined);
      // The target's kind, when the structure knows it; an unknown one takes the timing's.
      const known = scope === undefined ? undefined : relationNames.get(key(scope, targetName));
      const instead = trigger.timing === "INSTEAD OF";
      const asView = known === "a view" || (known === undefined && instead);
      // A target whose columns are not known stands in as a relation without them.
      const stub =
        scope !== undefined && hidden(scope, targetName)
          ? { identity: { catalog: scope, name: targetName }, name: trigger.target.name }
          : undefined;
      const current: DatabaseSchema = {
        tables: [
          ...Array.from(tables.values(), (entry) => entry.model).filter(reachable),
          ...(stub && !asView
            ? [{ ...stub, columns: [], constraints: [], indexes: [], options: {} }]
            : []),
        ],
        views: [
          ...viewModels().filter(reachable),
          ...(stub && asView ? [{ ...stub, query: null }] : []),
        ],
      };
      const result = yield* Effect.result(triggerModel(trigger, current));
      if (Result.isFailure(result)) {
        // An attached schema holds the target of its own triggers.
        const declared = [...current.tables, ...current.views!].some(
          ({ identity }) =>
            identity.name === targetName && (scope === undefined || identity.catalog === scope),
        );
        const unreachable =
          targetSchema === undefined &&
          (attached.has(holder) ||
            [...attached.keys()].some((item) => relationNames.has(key(item, targetName))));
        const requested = {
          catalog: trigger.target.schema ?? trigger.schema ?? "main",
          name: trigger.target.name,
        };
        if (declared) {
          return refuse(
            [own],
            [{ code: "InvalidTrigger", message: result.failure.message, side, table: requested }],
          );
        }
        const unresolved: FailedName = {
          kind: "relation",
          name: targetName,
          ...(scope === undefined ? {} : { schema: scope }),
        };
        const silent = isFailed(unresolved);
        const noun = instead ? "view" : "table";
        const nowhere = scope === undefined && elsewhere(relations, targetName);
        const reported = refuse(
          [own],
          [
            {
              code: nowhere ? NotModelledYet : instead ? "UndeclaredView" : "UndeclaredTable",
              message: `CREATE TRIGGER ${written(trigger.schema, trigger.name)}: ${
                nowhere
                  ? unqualifiedRefusal(`${noun} ${trigger.target.name}`)
                  : unreachable
                    ? `no such ${noun}: ${holder}.${trigger.target.name}`
                    : `${noun} ${written(trigger.target.schema, trigger.target.name)} is not declared by an earlier statement`
              }`,
              side,
              table: requested,
            },
          ],
        );
        failed.push(unresolved);
        return silent ? [] : reported;
      }
      const model = result.success;
      const identity = key(model.identity.catalog, model.identity.name);
      const existing = triggers.get(identity)?.model;
      if (trigger.ifNotExists && existing !== undefined) {
        return ifNotExisting(
          sameModel(existing, model),
          "CREATE TRIGGER",
          written(trigger.schema, trigger.name),
          "a trigger",
          { kind: "trigger", name, schema: model.identity.catalog },
          model.identity,
        );
      }
      const diagnostics = validateDatabase(
        { ...current, triggers: existing ? [existing, model] : [model] },
        side,
      );
      // `current` holds the target, so only the trigger's own checks can fail.
      if (diagnostics.length) {
        return refuse([{ kind: "trigger", name, schema: model.identity.catalog }], diagnostics);
      }
      triggers.set(identity, { at, model, statement: trigger });
      // The stub is now the target's kind, as the trigger was checked against it.
      if (stub && known === undefined) {
        relationNames.set(key(scope!, targetName), instead ? "a view" : "a table");
      }
      return [];
    });

  /**
   * Removes a relation from its name space, remembering it for the references to it. `kind` is
   * that of a relation of the unknown part, which has no name yet.
   */
  const release = (identity: string, kind = relationNames.get(identity)!) => {
    const [schema, name] = parts(identity);
    dropped.set(identity, kind);
    relationNames.delete(identity);
    attached.get(schema)?.gone.add(name);
  };

  /**
   * Remembers the shadow tables that go with a virtual table, for the references to them. They are
   * not in `relationNames`, so an attached schema also needs them marked gone.
   */
  const releaseShadows = (identity: string) => {
    const owner = virtualTables.get(identity);
    const [schema] = parts(identity);
    for (const item of owner ? createdShadowTables(owner.model) : []) {
      dropped.set(key(schema, item.name), "a table");
      attached.get(schema)?.gone.add(item.name);
    }
  };

  /**
   * The tables of the user that DROP TABLE of the virtual table drops with it, although its
   * module did not create them.
   */
  const alsoDropped = ({ catalog: schema, name }: TableIdentity): readonly TableIdentity[] => {
    const owner = virtualTables.get(key(schema!, name));
    return (owner ? alsoDroppedShadowNames(owner.model) : [])
      .filter((item) => relationNames.get(key(schema!, item)) === "a table")
      .map((item) => ({ catalog: schema!, name: item }));
  };

  const remove = (kind: ObjectKind, identity: string) => {
    const [schema, name] = parts(identity);
    if (kind === "a trigger") {
      triggers.delete(identity);
      attached.get(schema)?.goneTriggers.add(name);
      return;
    }
    if (kind === "an index") {
      for (const [table, indexes] of opaqueIndexes) {
        if (parts(table)[0] === schema) {
          opaqueIndexes.set(
            table,
            indexes.filter((index) => foldIdentifier(index.name) !== name),
          );
        }
      }
      for (const { indexes, model } of tables.values()) {
        const position = indexes.findIndex((index) => foldIdentifier(index.name) === name);
        if (model.identity.catalog === schema && position >= 0) {
          indexes.splice(position, 1);
        }
      }
    } else {
      for (const index of tables.get(identity)?.indexes ?? opaqueIndexes.get(identity) ?? []) {
        release(key(schema, foldIdentifier(index.name)));
      }
      opaqueIndexes.delete(identity);
      tables.delete(identity);
      views.delete(identity);
      releaseShadows(identity);
      virtualTables.delete(identity);
      // SQLite drops the triggers on a table or view with it, `temp` triggers included.
      for (const [trigger, { model }] of triggers) {
        if (model.target.catalog === schema && model.target.name === name) {
          remove("a trigger", trigger);
        }
      }
    }
    release(identity);
  };

  /**
   * The schemas among `identities` that SQLite searches for `name`: the written one, otherwise
   * `temp`, then `main`, then the attached ones in attach order, then the others.
   */
  const search = (identities: Iterable<string>, name: string, schema: string | undefined) => {
    const found = [...identities]
      .map(parts)
      .filter((item) => item[1] === name && (schema === undefined || item[0] === schema))
      .map((item) => item[0]);
    const preferred = ["temp", "main", ...attached.keys()].find((item) => found.includes(item));
    return preferred === undefined ? found : [preferred];
  };

  /**
   * The FTS table that reads the relation as external content, or `column` of it. SQLite lets the
   * source be dropped, renamed or changed and breaks the table, so replay refuses it by design
   * (ADR 0077 Decision 7.2). A source in the unknown part of an attached schema is never refused.
   */
  const contentReader = (schema: string, name: string, column?: string) => {
    if (isOpaque(key(schema, name))) {
      return undefined;
    }
    // The tables that go with a virtual table are sources too, and readers among them go along.
    const virtual = virtualTables.get(key(schema, name))?.model;
    const names = [
      name,
      ...(virtual
        ? [
            ...createdShadowTables(virtual).map((item) => item.name),
            ...alsoDropped({ catalog: schema, name }).map((item) => item.name),
          ]
        : []),
    ];
    return Array.from(virtualTables.values(), (entry) => entry.model).find((model) => {
      const content = externalContent(model);
      return (
        content !== undefined &&
        model.identity.catalog === schema &&
        !names.includes(model.identity.name) &&
        names.includes(content.source) &&
        (column === undefined || content.rowid === column || content.columns.includes(column))
      );
    });
  };
  const readsAsContent = (reader: DatabaseVirtualTable, what = "it") =>
    `virtual table ${reader.name} reads ${what} as external content`;

  const drop = (statement: DropStatement): readonly DiffDiagnostic[] => {
    const { code, kind, verb } = drops[statement._tag];
    const name = foldIdentifier(statement.name);
    const schema = statement.schema === undefined ? undefined : foldIdentifier(statement.schema);
    const objects = new Map<string, ObjectKind>(relationNames);
    const triggerNames = new Map<string, ObjectKind>(
      Array.from(triggers.keys(), (identity) => [identity, "a trigger"]),
    );
    const among = kind === "a trigger" ? triggerNames : objects;
    const candidates = [...among].filter(([, item]) => lookups[kind].includes(item));
    const schemas = search(
      candidates.map(([identity]) => identity),
      name,
      schema,
    );
    const target = written(statement.schema, statement.name);
    const fail = (failure: string, reason: string, found = schema) =>
      refuse(
        [
          {
            kind: kind === "a trigger" ? "trigger" : "relation",
            name,
            ...(found === undefined ? {} : { schema: found }),
          },
        ],
        [
          {
            code: failure,
            message: `${verb} ${target}: ${reason}`,
            side,
            table: { catalog: found ?? "main", name: statement.name },
          },
        ],
      );
    const wrong = (actual: ObjectKind, found: string) =>
      fail("WrongObjectKind", `${statement.name} is ${actual}, not ${kind}`, found);
    if (schemas.length > 1) {
      return fail("IncompatibleChange", "the name is in several schemas; qualify it");
    }
    if (kind === "a table" || kind === "a view") {
      const [holder] = search(relationKeysWithShadows(), name, schema);
      if (holder !== undefined && isShadow(holder, name)) {
        touch(holder);
        return fail("IncompatibleChange", `table ${statement.name} may not be dropped`, holder);
      }
    }
    const [found] = schemas;
    touch(found ?? schema);
    // SQLite verifies every schema for a name that IF EXISTS does not find.
    if (found === undefined && schema === undefined && statement.ifExists) {
      touchAll();
    }
    // The unknown part of an attached schema may have the object (Decision 4.2).
    const unknown = () => {
      if (schema === undefined || found !== undefined || name.startsWith("sqlite_")) {
        return false;
      }
      if (kind !== "a trigger") {
        return unseen(schema, name);
      }
      const attachment = attached.get(schema);
      return attachment !== undefined && !attachment.goneTriggers.has(name);
    };
    if (unknown()) {
      if (kind === "a trigger") {
        attached.get(schema!)!.goneTriggers.add(name);
      } else {
        release(key(schema!, name), kind);
      }
      return [];
    }
    if (found === undefined && schema === undefined && attached.size) {
      return fail(
        NotModelledYet,
        unqualifiedRefusal(`${kind.slice(kind.indexOf(" ") + 1)} ${target}`),
      );
    }
    if (found !== undefined) {
      const identity = key(found, name);
      const actual = among.get(identity)!;
      // DROP TABLE drops a virtual table as it does a table.
      if (actual !== kind && !(kind === "a table" && actual === "a virtual table")) {
        return wrong(actual, found);
      }
      const reader =
        kind === "a table" || kind === "a view" ? contentReader(found, name) : undefined;
      if (reader) {
        return fail("DependentObject", readsAsContent(reader), found);
      }
      if (actual === "a virtual table") {
        const owner = { catalog: found, name };
        const views = alsoDroppedShadowNames(virtualTables.get(identity)!.model).filter(
          (item) => relationNames.get(key(found, item)) === "a view",
        );
        // SQLite drops these names with DROP TABLE, which fails on a view.
        if (views.length) {
          return fail("IncompatibleChange", "SQL logic error", found);
        }
        for (const table of alsoDropped(owner)) {
          remove("a table", key(found, table.name));
        }
      }
      remove(kind, identity);
      return [];
    }
    // As in SQLite, IF EXISTS accepts a name that the lookup of this DROP does not find.
    if (statement.ifExists) {
      return [];
    }
    for (const others of [objects, triggerNames]) {
      const [other] = search(others.keys(), name, schema);
      if (other !== undefined) {
        return wrong(others.get(key(other, name))!, other);
      }
    }
    return fail(code, `${kind.slice(kind.indexOf(" ") + 1)} ${target} is not declared`);
  };

  /**
   * The table that an ALTER TABLE names, or the diagnostics of a name that denotes none. A table
   * whose columns are not known has no entry: it takes every change, with no diagnostic. A virtual
   * table has none either, and is refused with `virtualRefusal` where one is given.
   */
  const altered = (
    statement: AlterTableStatement,
    verb: string,
    own: readonly FailedName[],
    virtualRefusal?: (name: string) => string,
  ):
    | { readonly diagnostics: readonly DiffDiagnostic[] }
    | {
        readonly entry: TableEntry | undefined;
        readonly identity: string;
        readonly schema: string;
      } => {
    const name = foldIdentifier(statement.name);
    const schema = statement.schema === undefined ? undefined : foldIdentifier(statement.schema);
    const source: FailedName = {
      kind: "relation",
      name,
      ...(schema === undefined ? {} : { schema }),
    };
    const fail = (code: string, reason: string, found = schema) => {
      const silent = isFailed(source);
      const reported = refuse(
        [source, ...own],
        [
          {
            code,
            message: `${verb}: ${reason}`,
            side,
            table: { catalog: found ?? "main", name: statement.name },
          },
        ],
      );
      return { diagnostics: silent ? [] : reported };
    };
    // SQLite looks the name up among tables and views.
    const schemas = search(relationKeysWithShadows(), name, schema);
    if (schemas.length > 1) {
      return fail("IncompatibleChange", "the name is in several schemas; qualify it");
    }
    const [found] = schemas;
    touch(found);
    if (found !== undefined && isShadow(found, name)) {
      return fail("IncompatibleChange", `table ${statement.name} may not be altered`, found);
    }
    if (found !== undefined) {
      const identity = key(found, name);
      const entry = tables.get(identity);
      const virtual = virtualTables.get(identity);
      if (virtual) {
        return virtualRefusal
          ? fail("IncompatibleChange", virtualRefusal(virtual.model.name), found)
          : { entry: undefined, identity, schema: found };
      }
      return entry || relationNames.get(identity) === "a table"
        ? { entry, identity, schema: found }
        : fail("WrongObjectKind", `${statement.name} is a view, not a table`, found);
    }
    if (schema !== undefined && hidden(schema, name)) {
      touch(schema);
      return { entry: undefined, identity: key(schema, name), schema };
    }
    const [index] = search(relationNames.keys(), name, schema);
    if (index !== undefined) {
      return fail("WrongObjectKind", `${statement.name} is an index, not a table`, index);
    }
    return schema === undefined && attached.size
      ? fail(NotModelledYet, unqualifiedRefusal(`table ${statement.name}`))
      : fail(
          "UndeclaredTable",
          `table ${written(statement.schema, statement.name)} is not declared by an earlier statement`,
        );
  };

  const addColumn = (statement: AlterTableAddColumn, at: number): readonly DiffDiagnostic[] => {
    const { column } = statement;
    const verb = `ALTER TABLE ${written(statement.schema, statement.name)} ADD COLUMN ${column.name}`;
    const target = altered(statement, verb, [], () => "virtual tables may not be altered");
    if ("diagnostics" in target) {
      return target.diagnostics;
    }
    const { entry, identity, schema } = target;
    if (!entry) {
      return [];
    }
    const next: CreateTable = { ...entry.statement, columns: [...entry.statement.columns, column] };
    const model = tableModel(next, tableOptions);
    const columnKey = foldIdentifier(column.name);
    const table = model.identity;
    const refusal = refusedAddColumn(column);
    const diagnostics: readonly DiffDiagnostic[] = entry.model.columns.some(
      (item) => item.key === columnKey,
    )
      ? [
          {
            code: "DuplicateColumn",
            column: columnKey,
            message: `${verb}: the table already has this column`,
            side,
            table,
          },
        ]
      : refusal === undefined
        ? validateDatabase({ tables: [model] }, side)
        : [
            {
              code: "IncompatibleChange",
              column: columnKey,
              message: `${verb}: ${refusal}`,
              side,
              table,
            },
          ];
    if (diagnostics.length) {
      return refuse(
        [{ kind: "relation", name: foldIdentifier(statement.name), schema }],
        diagnostics,
      );
    }
    tables.set(identity, {
      ...entry,
      added: new Map([...entry.added, [columnKey, at]]),
      model,
      statement: next,
    });
    return applied(statement, schema, next);
  };

  /** The structure after SQLite's rename of a table, with the references it rewrites (H4). */
  const renamed = (identity: string, schema: string, to: string) => {
    const [, from] = parts(identity);
    const next = key(schema, foldIdentifier(to));
    const relationsOf = relationKeys();
    // Unqualified names resolve in the holder's schema; those of `temp`, as SQLite searches.
    const rename = (holder: string | undefined): TableRename => ({
      from,
      schema,
      to,
      unqualified:
        holder === "temp" ? search(relationsOf, from, undefined)[0] === schema : holder === schema,
    });
    const nextTables = new Map(
      Array.from(tables, ([item, entry]) => {
        const isRenamed = item === identity;
        if (entry.model.identity.catalog !== schema) {
          return [item, entry] as const;
        }
        const statement = renameInTable(rename(schema), entry.statement, isRenamed);
        return [
          isRenamed ? next : item,
          {
            ...entry,
            indexes: isRenamed
              ? entry.indexes.map((index) => renameInIndex(rename(schema), index))
              : entry.indexes,
            model: tableModel(statement, tableOptions),
            statement,
          },
        ] as const;
      }),
    );
    const nextViews = new Map(
      Array.from(views, ([item, entry]) => {
        const statement = renameInView(rename(entry.model.identity.catalog), entry.statement);
        return [item, { ...entry, model: viewModel(statement), statement }] as const;
      }),
    );
    const nextTriggers = new Map(
      Array.from(triggers, ([item, entry]) => {
        const { target } = entry.model;
        const onTable = target.catalog === schema && target.name === from;
        const statement = renameInTrigger(
          rename(entry.model.identity.catalog),
          entry.statement,
          onTable,
        );
        const model: DatabaseTrigger = {
          ...entry.model,
          definition: triggerDefinition(statement),
          target: onTable ? { ...target, name: foldIdentifier(to) } : target,
        };
        return [item, { ...entry, model, statement }] as const;
      }),
    );
    const nextVirtualTables = new Map(virtualTables);
    const virtual = virtualTables.get(identity);
    if (virtual) {
      nextVirtualTables.delete(identity);
      nextVirtualTables.set(next, {
        ...virtual,
        model: renamedVirtualTable(virtual.model, to),
        statement: { ...virtual.statement, name: to },
      });
    }
    const names = new Map<string, RelationKind>(relationNames);
    // A table whose columns are not known may have no kind yet.
    const kind = names.get(identity) ?? "a table";
    names.delete(identity);
    names.set(next, kind);
    return {
      kind,
      names,
      next,
      tables: nextTables,
      triggers: nextTriggers,
      views: nextViews,
      virtualTables: nextVirtualTables,
    };
  };

  /**
   * The first view or trigger of `schema` or `temp` that reads a missing name: SQLite reparses
   * them all around a table rename, and refuses it (H4).
   */
  const broken = (
    schema: string,
    names: ReadonlyMap<string, RelationKind>,
    viewEntries: typeof views,
    triggerEntries: typeof triggers,
  ) => {
    const holders = [
      ...Array.from(viewEntries.values(), ({ model, statement }) => ({
        catalog: model.identity.catalog!,
        holder: `view ${written(statement.schema, statement.name)}`,
        references: viewReferences(statement),
      })),
      ...Array.from(triggerEntries.values(), ({ model, statement }) => ({
        catalog: model.identity.catalog!,
        holder: `trigger ${written(statement.schema, statement.name)}`,
        references: triggerReferences(statement),
      })),
    ];
    for (const { catalog, holder, references } of holders) {
      if (catalog !== schema && catalog !== "temp") {
        continue;
      }
      const reference = references.find((item) => {
        const scope = item.schema ?? (catalog === "temp" ? undefined : catalog);
        // SQLite's own tables and table-valued pragmas are not declared by statements.
        return (
          !/^(?:sqlite_|pragma_)/.test(item.name) &&
          !(scope !== undefined && unseen(scope, item.name)) &&
          ![...names].some(([identity, kind]) => {
            const [found, name] = parts(identity);
            return (
              name === item.name &&
              (scope === undefined || found === scope) &&
              (item.kind === "index") === (kind === "an index")
            );
          })
        );
      });
      if (reference) {
        return { holder, reference };
      }
    }
    return undefined;
  };

  const renameTable = (statement: AlterTableRename): readonly DiffDiagnostic[] => {
    const verb = `ALTER TABLE ${written(statement.schema, statement.name)} RENAME TO ${statement.newName}`;
    const to = foldIdentifier(statement.newName);
    const requested = statement.schema === undefined ? undefined : foldIdentifier(statement.schema);
    const own: FailedName = {
      kind: "relation",
      name: to,
      ...(requested === undefined ? {} : { schema: requested }),
    };
    const target = altered(statement, verb, [own]);
    if ("diagnostics" in target) {
      return target.diagnostics;
    }
    const { identity, schema } = target;
    const source: FailedName = { kind: "relation", name: foldIdentifier(statement.name), schema };
    const table = { catalog: schema, name: target.entry?.model.name ?? statement.name };
    const fail = (code: string, reason: string) =>
      refuse([source, { ...own, schema }], [{ code, message: `${verb}: ${reason}`, side, table }]);
    const kind = relationNames.get(key(schema, to));
    if (kind === "a table") {
      return fail("DuplicateTable", "the name is taken by a table");
    }
    if (kind !== undefined) {
      return fail("RelationNameCollision", `the name is taken by ${kind}`);
    }
    if (to.startsWith("sqlite_")) {
      return fail("IncompatibleChange", "SQLite reserves names that start with sqlite_");
    }
    if (shadowTables().has(key(schema, to))) {
      return fail(
        "RelationNameCollision",
        `there is already another table or index with this name: ${statement.newName}`,
      );
    }
    if (isReserved(to)) {
      return fail(
        "RelationNameCollision",
        `object name reserved for internal use: ${statement.newName}`,
      );
    }
    const virtual = virtualTables.get(identity);
    const module = virtual?.statement.module;
    if (module !== undefined && !shippedModules.has(foldIdentifier(module))) {
      return fail("IncompatibleChange", `no such module: ${module}`);
    }
    if (
      virtual &&
      createdShadowTables({
        ...virtual.model,
        identity: { catalog: schema, name: to },
      }).some((item) => relationNames.has(key(schema, item.name)))
    ) {
      return fail("RelationNameCollision", "SQL logic error");
    }
    const reader = contentReader(schema, foldIdentifier(statement.name));
    if (reader) {
      return fail("DependentObject", readsAsContent(reader));
    }
    const after = renamed(identity, schema, statement.newName);
    const found =
      broken(schema, withShadows(relationNames), views, triggers) ??
      broken(schema, withShadows(after.names, after.virtualTables), after.views, after.triggers);
    if (found) {
      const { holder, reference } = found;
      const missing: FailedName = {
        kind: "relation",
        name: reference.name,
        ...(reference.schema === undefined ? {} : { schema: reference.schema }),
      };
      const silent = isFailed(missing);
      const reported = fail(
        "DependentObject",
        `${holder} reads ${written(reference.schema, reference.name)}, which SQLite does not find during the rename`,
      );
      return silent ? [] : reported;
    }
    const indexes = opaqueIndexes.get(identity);
    releaseShadows(identity);
    release(identity, after.kind);
    relationNames.set(after.next, after.kind);
    replace(virtualTables, after.virtualTables);
    replace(tables, after.tables);
    replace(views, after.views);
    replace(triggers, after.triggers);
    if (indexes) {
      opaqueIndexes.delete(identity);
      opaqueIndexes.set(after.next, indexes);
    }
    const renamedEntry = tables.get(after.next);
    if (!renamedEntry) {
      return [];
    }
    if (autoincrement(renamedEntry.statement)) {
      sequenced.add(schema);
    }
    return applied(statement, schema, renamedEntry.statement);
  };

  /** The structure after SQLite's rename of a column, with what it rewrites in the declarations. */
  const renamedColumns = (identity: string, rename: ColumnRename, bound: ReadonlySet<unknown>) => {
    const [schema, table] = parts(identity);
    const nextTables = new Map(
      Array.from(tables, ([item, entry]) => {
        const isRenamed = item === identity;
        if (entry.model.identity.catalog !== schema) {
          return [item, entry] as const;
        }
        const statement = renameColumnInTable(rename, entry.statement, isRenamed);
        return [
          item,
          {
            ...entry,
            ...(isRenamed
              ? {
                  added: new Map(
                    Array.from(entry.added, ([column, at]) => [
                      column === rename.from ? foldIdentifier(rename.to) : column,
                      at,
                    ]),
                  ),
                  indexes: entry.indexes.map((index) => renameColumnInIndex(rename, index)),
                }
              : {}),
            model: tableModel(statement, tableOptions),
            statement,
          },
        ] as const;
      }),
    );
    const nextViews = new Map(
      Array.from(views, ([item, entry]) => {
        const statement = renameColumnInView(rename, entry.statement, bound);
        return [item, { ...entry, model: viewModel(statement), statement }] as const;
      }),
    );
    const relationsOf = [...tables.keys(), ...views.keys()];
    const nextTriggers = new Map(
      Array.from(triggers, ([item, entry]) => {
        const { target } = entry.model;
        const holder = entry.model.identity.catalog!;
        const statement = renameColumnInTrigger(
          rename,
          entry.statement,
          bound,
          target.catalog === schema && target.name === table,
          // An action names its table in the trigger's schema; a `temp` one, as SQLite searches.
          (name) =>
            foldIdentifier(name) === table &&
            (holder === "temp" ? search(relationsOf, table, undefined)[0] : holder) === schema,
        );
        const model = { ...entry.model, definition: triggerDefinition(statement) };
        return [item, { ...entry, model, statement }] as const;
      }),
    );
    return { tables: nextTables, triggers: nextTriggers, views: nextViews };
  };

  /** The views and triggers that SQLite reparses around a column rename of a table of `schema`. */
  const bodies = (
    schema: string,
    viewEntries: typeof views,
    triggerEntries: typeof triggers,
  ): readonly (SchemaBody & { readonly holder: string })[] =>
    [
      ...Array.from(viewEntries.values(), ({ model, statement }) => ({
        holder: `view ${written(statement.schema, statement.name)}`,
        schema: model.identity.catalog!,
        view: statement,
      })),
      ...Array.from(triggerEntries.values(), ({ model, statement }) => ({
        holder: `trigger ${written(statement.schema, statement.name)}`,
        schema: model.identity.catalog!,
        trigger: statement,
      })),
    ].filter((body) => body.schema === schema || body.schema === "temp");

  /**
   * The first view or trigger that does not resolve `watch` as SQLite would, with the reason.
   * `inspect` adds reasons of its own to a body that resolves.
   */
  const untraceable = (
    checked: ReturnType<typeof bodies>,
    catalogNow: Catalog,
    watch: WatchedColumn,
    when: string,
    inspect: (trace: ColumnTrace, holder: string) => string | undefined = () => undefined,
  ) => {
    for (const body of checked) {
      const trace = traceColumn(body, catalogNow, watch);
      // SQLite's own tables and table-valued pragmas are not declared by statements.
      const failure = trace.failures.find(
        (item) => !/^(?:sqlite_|pragma_)/.test(item.relation?.name ?? ""),
      );
      const reason = failure
        ? `${body.holder} does not resolve ${when} (${failure.message})`
        : inspect(trace, body.holder);
      if (reason) {
        const silent = trace.relations.some((item) => isFailed({ kind: "relation", ...item }));
        return { reason, silent };
      }
    }
    return undefined;
  };

  const dropColumn = (statement: AlterTableDropColumn): readonly DiffDiagnostic[] => {
    const verb = `ALTER TABLE ${written(statement.schema, statement.name)} DROP COLUMN ${statement.column}`;
    const target = altered(
      statement,
      verb,
      [],
      (name) => `cannot drop column from virtual table "${name}"`,
    );
    if ("diagnostics" in target) {
      return target.diagnostics;
    }
    const { entry, identity, schema } = target;
    if (!entry) {
      return [];
    }
    const column = foldIdentifier(statement.column);
    const name = foldIdentifier(statement.name);
    const table = { catalog: schema, name: entry.model.name };
    const fail = (code: string, reason: string) =>
      refuse(
        [{ kind: "relation", name, schema }],
        [{ code, column, message: `${verb}: ${reason}`, side, table }],
      );
    if (!entry.model.columns.some((item) => item.key === column)) {
      return fail("UndeclaredColumn", "the table does not have this column");
    }
    const refusal = refusedDropColumn(
      entry.statement,
      entry.indexes,
      column,
      hasRowid(entry.statement),
    );
    if (refusal) {
      return fail(refusal.code, refusal.reason);
    }
    const reader = contentReader(schema, name, column);
    if (reader) {
      return fail("DependentObject", readsAsContent(reader, "this column"));
    }
    const next = withoutColumn(
      entry.statement,
      entry.statement.columns.findIndex((item) => foldIdentifier(item.name) === column),
    );
    const nextEntry: TableEntry = {
      ...entry,
      added: new Map([...entry.added].filter(([item]) => item !== column)),
      model: tableModel(next, tableOptions),
      statement: next,
    };
    const watch = { column, table: { name, schema } };
    const checked = bodies(schema, views, triggers);
    const broken =
      untraceable(checked, catalog, watch, "before the drop") ??
      untraceable(
        checked,
        catalogOf(new Map(tables).set(identity, nextEntry), views),
        watch,
        "after the drop",
      );
    if (broken) {
      const reported = fail("DependentObject", broken.reason);
      return broken.silent ? [] : reported;
    }
    tables.set(identity, nextEntry);
    return applied(statement, schema, next);
  };

  const alterConstraint = (statement: AlterConstraint): readonly DiffDiagnostic[] => {
    const verb = `ALTER TABLE ${written(statement.schema, statement.name)} ${constraintAction(statement)}`;
    const target = altered(
      statement,
      verb,
      [],
      (name) => `cannot edit constraints of virtual table "${name}"`,
    );
    if ("diagnostics" in target) {
      return target.diagnostics;
    }
    const { entry, identity, schema } = target;
    if (!entry) {
      return [];
    }
    const result = alterConstraints(entry.statement, statement, schema, hasRowid(entry.statement));
    if ("refusals" in result) {
      const source: FailedName = { kind: "relation", name: foldIdentifier(statement.name), schema };
      // A failed statement on the table may be why a column is missing.
      const silent = isFailed(source) && result.refusals[0]!.code === "UndeclaredColumn";
      const reported = refuse(
        [source],
        result.refusals.map(({ code, column, reason }) => ({
          code,
          ...(column === undefined ? {} : { column }),
          message: `${verb}: ${reason}`,
          side,
          table: { catalog: schema, name: entry.model.name },
        })),
      );
      return silent ? [] : reported;
    }
    tables.set(identity, {
      ...entry,
      model: tableModel(result.table, tableOptions),
      statement: result.table,
    });
    return applied(statement, schema, result.table);
  };

  const renameColumn = (statement: AlterTableRenameColumn): readonly DiffDiagnostic[] => {
    const verb = `ALTER TABLE ${written(statement.schema, statement.name)} RENAME COLUMN ${statement.column} TO ${statement.newColumn}`;
    const target = altered(
      statement,
      verb,
      [],
      (name) => `cannot rename columns of virtual table "${name}"`,
    );
    if ("diagnostics" in target) {
      return target.diagnostics;
    }
    const { entry, identity, schema } = target;
    if (!entry) {
      return [];
    }
    const from = foldIdentifier(statement.column);
    const to = foldIdentifier(statement.newColumn);
    const name = foldIdentifier(statement.name);
    const own: FailedName = { kind: "relation", name, schema };
    const table = { catalog: schema, name: entry.model.name };
    const fail = (code: string, reason: string, column = from) =>
      refuse([own], [{ code, column, message: `${verb}: ${reason}`, side, table }]);
    const declares = (column: string) => entry.model.columns.some((item) => item.key === column);
    if (!declares(from)) {
      return fail("UndeclaredColumn", "the table does not have this column");
    }
    if (to !== from && declares(to)) {
      return fail("DuplicateColumn", "the table already has this column", to);
    }
    if (hasRowid(entry.statement) && [from, to].some((column) => rowidNames.has(column))) {
      return fail("IncompatibleChange", "SQLite versions disagree on renaming a rowid alias");
    }
    if (from === "true" || from === "false") {
      return fail(
        "IncompatibleChange",
        "SQLite also reads the bare keyword as this column, which static replay cannot follow",
      );
    }
    const reader = to === from ? undefined : contentReader(schema, name, from);
    if (reader) {
      return fail("DependentObject", readsAsContent(reader, "this column"));
    }
    const rename: ColumnRename = { from, table: name, to: statement.newColumn };
    const bound = new Set<unknown>();
    /** Traces every view and trigger, and refuses the first that SQLite may not follow. */
    const check = (
      column: string,
      when: "after" | "before",
      catalogNow: Catalog,
      checked: ReturnType<typeof bodies>,
    ): readonly DiffDiagnostic[] | undefined => {
      const found = untraceable(
        checked,
        catalogNow,
        { column, table: { name, schema } },
        `${when} the rename`,
        (trace, holder) => {
          if (trace.problem) {
            return `${holder} ${trace.problem}`;
          }
          if (when === "before") {
            for (const node of trace.bound) {
              bound.add(node);
            }
          }
          return undefined;
        },
      );
      if (!found) {
        return undefined;
      }
      const reported = fail("DependentObject", found.reason);
      return found.silent ? [] : reported;
    };
    const before = bodies(schema, views, triggers);
    const broken = check(from, "before", catalog, before);
    if (broken) {
      return broken;
    }
    const textual = before.find((body) =>
      namesTextOfColumn(
        rename,
        "view" in body ? body.view.query : [body.trigger.when, body.trigger.actions],
        bound,
      ),
    );
    if (textual) {
      return fail(
        "DependentObject",
        `${textual.holder} names a result column after the text of an expression that reads ${statement.column}; give it an alias with AS`,
      );
    }
    const after = renamedColumns(identity, rename, bound);
    const diverging = check(
      to,
      "after",
      catalogOf(after.tables, after.views),
      bodies(schema, after.views, after.triggers),
    );
    if (diverging) {
      return diverging;
    }
    replace(tables, after.tables);
    replace(views, after.views);
    replace(triggers, after.triggers);
    return applied(statement, schema, tables.get(identity)!.statement);
  };

  /**
   * The references of the final structure that name a dropped object and no longer resolve, each
   * at the statement that holds it (ADR 0036 Decision 3, H1).
   */
  const unresolved = (): readonly {
    readonly at: number;
    readonly diagnostic: DiffDiagnostic;
  }[] => {
    const found: { at: number; diagnostic: DiffDiagnostic }[] = [];
    if (!dropped.size) {
      return found;
    }
    const known = withShadows(relationNames);
    const check = (
      at: number,
      verb: string,
      holder: NonNullable<DiffDiagnostic["table"]>,
      references: readonly NameReference[],
    ) => {
      const reported = new Set<string>();
      for (const reference of references) {
        // Unqualified names resolve in the holder's schema; those of `temp`, in any schema.
        const scope = reference.schema ?? (holder.catalog === "temp" ? undefined : holder.catalog);
        const wanted: readonly RelationKind[] =
          reference.kind === "index"
            ? ["an index"]
            : reference.kind === "table"
              ? ["a table", "a virtual table"]
              : ["a table", "a view", "a virtual table"];
        const named = (entries: ReadonlyMap<string, RelationKind>) =>
          [...entries].filter(([identity]) => {
            const [schema, name] = parts(identity);
            return name === reference.name && (scope === undefined || schema === scope);
          });
        const gone = named(dropped).find(([, kind]) =>
          reference.kind === "index" ? kind === "an index" : kind !== "an index",
        );
        const present = named(known);
        const id = `${reference.kind} ${scope} ${reference.name}`;
        if (
          gone === undefined ||
          // A schema attached again has an unknown part again.
          (scope !== undefined && unseen(scope, reference.name)) ||
          present.some(([, kind]) => wanted.includes(kind)) ||
          reported.has(id) ||
          isFailed({
            kind: "relation",
            name: reference.name,
            ...(scope === undefined ? {} : { schema: scope }),
          })
        ) {
          continue;
        }
        reported.add(id);
        const target = written(reference.schema, reference.name);
        const other = present.find(([, kind]) => kind !== "an index")?.[1];
        const noun = gone[1].slice(gone[1].indexOf(" ") + 1);
        found.push({
          at,
          diagnostic: {
            code:
              reference.kind !== "index" && other !== undefined
                ? "WrongObjectKind"
                : drops[
                    gone[1] === "an index"
                      ? "DropIndex"
                      : gone[1] === "a view"
                        ? "DropView"
                        : "DropTable"
                  ].code,
            message: `${verb}: ${reference.kind === "table" ? "foreign-key parent" : noun} ${target} ${
              reference.kind !== "index" && other !== undefined
                ? `is ${other} at the end of the script`
                : "is not declared at the end of the script"
            }`,
            side,
            table: holder,
          },
        });
      }
    };
    const parents = (table: CreateTable): readonly NameReference[] =>
      foreignKeyParents(table).map((parent) => ({ kind: "table", name: foldIdentifier(parent) }));
    for (const { added, at, model, statement } of tables.values()) {
      const name = written(statement.schema, statement.name);
      const declared = statement.columns.filter((item) => !added.has(foldIdentifier(item.name)));
      check(
        at,
        `CREATE TABLE ${name}`,
        model.identity,
        parents({ ...statement, columns: declared }),
      );
      for (const column of statement.columns) {
        const addedAt = added.get(foldIdentifier(column.name));
        if (addedAt !== undefined) {
          check(
            addedAt,
            `ALTER TABLE ${name} ADD COLUMN ${column.name}`,
            model.identity,
            parents({ ...statement, columns: [column], tableConstraints: [] }),
          );
        }
      }
    }
    for (const { at, model, statement } of views.values()) {
      check(
        at,
        `CREATE VIEW ${written(statement.schema, statement.name)}`,
        model.identity,
        viewReferences(statement),
      );
    }
    for (const { at, model, statement } of triggers.values()) {
      check(
        at,
        `CREATE TRIGGER ${written(statement.schema, statement.name)}`,
        model.identity,
        // DETACH leaves a `temp` trigger without its target.
        [
          { kind: "relation", name: model.target.name, schema: model.target.catalog! },
          ...triggerReferences(statement),
        ],
      );
    }
    return found.sort((a, b) => a.at - b.at);
  };

  /** SQLite's own relations that data statements may name (ADR 0036 Decision 3). */
  const systemRelation = (name: string, schema: string | undefined): Relation | undefined => {
    const system = (columns: readonly string[], rowid: boolean, found = schema): Relation => ({
      columns,
      kind: "table",
      rowid,
      ...(found === undefined ? {} : { schema: found }),
    });
    switch (name) {
      case "pragma_foreign_key_check": {
        // `arg` and `schema` are the hidden columns that take its arguments.
        return system(["table", "rowid", "parent", "fkid", "arg", "schema"], false);
      }
      case "sqlite_schema": {
        // A schema exists when it is main, temp or attached, or has held an object without ATTACH.
        const held = (items: ReadonlyMap<string, RelationKind>) =>
          [...items.keys()].some((item) => parts(item)[0] === schema);
        const known =
          schema === undefined ||
          schemaNames.has(schema) ||
          attached.has(schema) ||
          held(relationNames) ||
          (!detached.has(schema) && held(dropped));
        return known
          ? system(["type", "name", "tbl_name", "rootpage", "sql"], true, schema ?? "main")
          : undefined;
      }
      case "sqlite_sequence": {
        const counted = [...sequenced].map((holder) => key(holder, name));
        const [found] = search(counted, name, schema);
        return found === undefined ? undefined : system(["name", "seq"], true, found);
      }
      default: {
        return undefined;
      }
    }
  };

  /** The structure that names resolve in, with the tables and views given. */
  const catalogOf = (tableEntries: typeof tables, viewEntries: typeof views): Catalog => ({
    hasIndex: (name, schema) => {
      if (relationNames.get(key(schema, name)) === "an index") {
        return true;
      }
      return unseen(schema, name) ? undefined : false;
    },
    relation: (name, schema) => {
      const [found] = search(
        [
          ...tableEntries.keys(),
          ...viewEntries.keys(),
          ...virtualTables.keys(),
          ...opaqueKeys(),
          ...shadowTables().keys(),
        ],
        name,
        schema,
      );
      if (found === undefined) {
        return (
          systemRelation(name, schema) ??
          (schema !== undefined && unseen(schema, name)
            ? { columns: undefined, kind: "opaque", schema }
            : undefined)
        );
      }
      const identity = key(found, name);
      const view = viewEntries.get(identity);
      if (view) {
        return { kind: "view", schema: found, view: view.statement };
      }
      const entry = tableEntries.get(identity);
      if (!entry) {
        const shadow = shadowTables().get(identity);
        if (shadow) {
          const { columns, rowid } = shadow;
          return { columns, kind: "shadow", rowid, schema: found };
        }
        const virtual = virtualTables.get(identity)?.model;
        if (!virtual) {
          return { columns: undefined, kind: "opaque", schema: found };
        }
        const reads = virtualReads(virtual);
        const keys = (hidden: boolean) =>
          reads.columns?.filter((column) => column.hidden === hidden).map((column) => column.key);
        const external = externalContent(virtual);
        const searched = vocabularySource(virtual);
        return {
          columns: keys(false),
          contentless: reads.contentless,
          ...(external ? { external } : {}),
          hidden: keys(true) ?? [],
          ...(searched ? { searched } : {}),
          kind: "virtual",
          module: virtual.module,
          readsAnyTable: reads.readsAnyTable,
          rowid: reads.rowid,
          schema: found,
        };
      }
      const { model, statement } = entry;
      return {
        columns: model.columns.map((column) => column.key),
        kind: "table",
        rowid: hasRowid(statement),
        schema: found,
      };
    },
  });
  const catalog = catalogOf(tables, views);

  /** A data statement changes nothing: its names must resolve in the structure. */
  let lastUse: DataStatementFacts | undefined;

  /**
   * The diagnostics of the names that do not resolve. A column without a relation of its own is
   * reported on `target`.
   */
  const unresolvedNames = (
    { failures, relations: read }: Pick<Resolution, "failures" | "relations">,
    target: { readonly name: string; readonly schema?: string },
  ): readonly DiffDiagnostic[] => {
    const affected = read.some((item) => isFailed({ kind: "relation", ...item }));
    const reported: DiffDiagnostic[] = [];
    const missing: FailedName[] = [];
    for (const { code, column, message, owner, relation, unqualified } of failures) {
      const name: FailedName | undefined = relation && { kind: "relation", ...relation };
      if (name === undefined ? affected : isFailed(name)) {
        continue;
      }
      if (name) {
        missing.push(name);
      }
      const { name: table, schema = "main" } = relation ?? target;
      const hiddenElsewhere = unqualified !== undefined && attached.size > 0;
      reported.push({
        code: hiddenElsewhere ? NotModelledYet : code,
        message: hiddenElsewhere ? unqualifiedRefusal(unqualified) : message,
        side,
        table: { catalog: schema, name: table },
        ...(column === undefined ? {} : { column }),
        // The column belongs to another relation than the one the failure is reported on.
        ...(column === undefined ||
        owner === undefined ||
        (owner.name === foldIdentifier(table) &&
          foldIdentifier(owner.schema ?? "main") === foldIdentifier(schema))
          ? {}
          : { missing: { column, table: { catalog: owner.schema ?? "main", name: owner.name } } }),
      });
    }
    failed.push(...missing);
    return reported;
  };

  /** Locks the attached schemas of the relations that a statement reads or writes. */
  const reading = (relations: Resolution["relations"]) => {
    for (const { name, schema } of relations) {
      touch(catalog.relation(name, schema)?.schema ?? schema);
    }
  };

  /** Locks what the bodies of the triggers that a write fires read and write. */
  const fire = (target: TableIdentity, event: string, seen: Set<unknown>) => {
    for (const { model, statement } of triggers.values()) {
      if (
        seen.has(statement) ||
        model.target.catalog !== target.catalog ||
        model.target.name !== target.name ||
        statement.event._tag !== event
      ) {
        continue;
      }
      seen.add(statement);
      const own = model.identity.catalog!;
      const holder = own === "temp" ? undefined : own;
      readThrough(triggerReferences(statement), holder, seen);
      for (const action of statement.actions) {
        if (action._tag === "TriggerSelect") {
          continue;
        }
        const name = foldIdentifier(action.value.table);
        const found = catalog.relation(name, holder)?.schema;
        if (found !== undefined) {
          fire({ catalog: found, name }, action._tag.slice("Trigger".length).toUpperCase(), seen);
        }
      }
    }
  };

  const readThrough = (
    references: readonly NameReference[],
    holder: string | undefined,
    seen: Set<unknown>,
  ) => {
    for (const reference of references) {
      const found = catalog.relation(reference.name, reference.schema ?? holder);
      touch(found?.schema);
      if (found?.kind === "view" && !seen.has(found.view)) {
        seen.add(found.view);
        readThrough(
          viewReferences(found.view),
          found.schema === "temp" ? undefined : found.schema,
          seen,
        );
      }
    }
  };

  /**
   * ATTACH and DETACH (ADR 0077 Decision 4). The expression of ATTACH is checked with no relation
   * in scope and never evaluated; SQLite reads a bare identifier there as a string.
   */
  const checkAttached = ({ expression }: Attach): readonly DiffDiagnostic[] => {
    if (expression._tag === "ColumnReference" && expression.parts.length === 1) {
      return [];
    }
    const resolution = resolveExpression(expression, catalog, "ATTACH");
    reading(resolution.relations);
    return unresolvedNames(resolution, { name: "ATTACH" });
  };

  const connectionRefusal = (
    code: string,
    verb: string,
    name: string,
    reason: string,
  ): readonly DiffDiagnostic[] => [
    { code, message: `${verb} ${name}: ${reason}`, side, table: { catalog: name, name } },
  ];

  const attach = (statement: Attach): readonly DiffDiagnostic[] => {
    const unresolvedExpression = checkAttached(statement);
    if (unresolvedExpression.length) {
      return unresolvedExpression;
    }
    const { name } = statement;
    const schema = foldIdentifier(name);
    const fail = (code: string, reason: string) => connectionRefusal(code, "ATTACH", name, reason);
    if (attached.size >= maxAttached) {
      return fail("IncompatibleChange", `too many attached databases - max ${maxAttached}`);
    }
    // Objects declared in the schema without ATTACH would end with the attachment.
    if (
      schemaNames.has(schema) ||
      attached.has(schema) ||
      [...relationNames.keys()].some((item) => parts(item)[0] === schema)
    ) {
      return fail("DuplicateNamespace", `database ${name} is already in use`);
    }
    attached.set(schema, { gone: new Set(), goneTriggers: new Set(), locked: false });
    detached.delete(schema);
    return [];
  };

  /** The names that the `temp` views and triggers read, their targets included. */
  const temporaryReferences = (): readonly NameReference[] => [
    ...[...views.values()].flatMap(({ model, statement }) =>
      model.identity.catalog === "temp" ? viewReferences(statement) : [],
    ),
    ...[...triggers.values()].flatMap(({ model, statement }) =>
      model.identity.catalog === "temp"
        ? [
            { kind: "relation" as const, name: model.target.name, schema: model.target.catalog! },
            ...triggerReferences(statement),
          ]
        : [],
    ),
  ];

  /**
   * Removes what the structure holds of a schema whose attachment ended. What `temp` reads of its
   * unknown part is gone with it, as the known objects are; a schema attached again is covered by
   * `unseen` in `unresolved`, so no name is checked against it here.
   */
  const purge = (schema: string) => {
    const own = (identity: string) => parts(identity)[0] === schema;
    for (const identity of [...relationNames.keys()].filter(own)) {
      release(identity);
    }
    for (const reference of temporaryReferences()) {
      if (
        reference.schema === schema &&
        reference.kind !== "index" &&
        !/^(?:sqlite_|pragma_)/.test(reference.name)
      ) {
        const identity = key(schema, reference.name);
        // `unresolved` ignores a dropped index for a table reference, so an index is overwritten too.
        const gone = dropped.get(identity);
        if (gone === undefined || gone === "an index") {
          dropped.set(identity, "a table");
        }
      }
    }
    for (const entries of [tables, views, triggers, virtualTables, opaqueIndexes]) {
      for (const identity of [...entries.keys()].filter(own)) {
        entries.delete(identity);
      }
    }
    sequenced.delete(schema);
    failed.splice(0, failed.length, ...failed.filter((item) => item.schema !== schema));
  };

  const detach = (schema: string) => {
    attached.delete(schema);
    detached.add(schema);
    purge(schema);
  };

  const detachStatement = ({ name }: Detach): readonly DiffDiagnostic[] => {
    const schema = foldIdentifier(name);
    const fail = (code: string, reason: string) => connectionRefusal(code, "DETACH", name, reason);
    if (schemaNames.has(schema)) {
      return fail("IncompatibleChange", `cannot detach database ${name}`);
    }
    const attachment = attached.get(schema);
    if (attachment === undefined) {
      return fail("UndeclaredNamespace", `no such database: ${name}`);
    }
    if (attachment.locked) {
      return fail("IncompatibleChange", `database ${name} is locked`);
    }
    detach(schema);
    return [];
  };

  /**
   * The attachments end with their document, as with the connection (ADR 0077 Decision 5.1). A
   * `temp` view or trigger that still reads one is refused at the statement that created it.
   */
  const endDocument = (): readonly {
    readonly at: number;
    readonly diagnostic: DiffDiagnostic;
  }[] => {
    if (!attached.size) {
      return [];
    }
    const found: { at: number; diagnostic: DiffDiagnostic }[] = [];
    const check = (
      verb: string,
      { at, model }: { readonly at: number; readonly model: DatabaseView | DatabaseTrigger },
      references: readonly NameReference[],
    ) => {
      const schema = references
        .map((item) => item.schema ?? search(relationKeysWithShadows(), item.name, undefined)[0])
        .find((item) => item !== undefined && attached.has(item));
      if (schema === undefined) {
        return false;
      }
      found.push({
        at,
        diagnostic: {
          code: "DependentObject",
          message: `${verb}: it reads database ${schema}, which is detached at the end of the document; drop it before`,
          side,
          table: model.identity,
        },
      });
      return true;
    };
    for (const [identity, entry] of views) {
      const { model, statement } = entry;
      if (
        model.identity.catalog === "temp" &&
        check(
          `CREATE VIEW ${written(statement.schema, statement.name)}`,
          entry,
          viewReferences(statement),
        )
      ) {
        views.delete(identity);
        relationNames.delete(identity);
      }
    }
    for (const [identity, entry] of triggers) {
      const { model, statement } = entry;
      if (
        model.identity.catalog === "temp" &&
        check(`CREATE TRIGGER ${written(statement.schema, statement.name)}`, entry, [
          { kind: "relation", name: model.target.name, schema: model.target.catalog! },
          ...triggerReferences(statement),
        ])
      ) {
        triggers.delete(identity);
      }
    }
    for (const schema of attached.keys()) {
      detach(schema);
    }
    return found.sort((a, b) => a.at - b.at);
  };

  /** Locks what a PRAGMA reads of the attached schemas, as SQLite does. */
  const pragmaReads = ({ name, schema, value }: Pragma) => {
    const pragma = foldIdentifier(name);
    const argument =
      value === undefined || value.value._tag === "UnaryExpression"
        ? undefined
        : foldIdentifier(value.value.value);
    if (objectReads.has(pragma) && argument !== undefined) {
      const found = search(relationNames.keys(), argument, undefined)[0];
      if (schema !== undefined) {
        touch(schema);
      } else if (found === undefined || pragma === "table_info" || pragma === "table_xinfo") {
        touchAll();
      } else {
        touch(found);
      }
    } else if (everyRead.has(pragma) && schema === undefined) {
      touchAll();
    } else if (everyRead.has(pragma) || schemaReads.has(pragma) || pragma === "foreign_key_check") {
      touch(schema);
    }
  };

  const resolve = (statement: DataStatement): readonly DiffDiagnostic[] => {
    const resolution = resolveDataStatement(statement, catalog);
    reading(resolution.relations);
    const { write } = resolution.access;
    if (write !== undefined && attached.size) {
      const seen = new Set<unknown>();
      fire(write.target, statement._tag.toUpperCase(), seen);
      if (statement._tag === "Insert" && statement.upsert !== undefined) {
        fire(write.target, "UPDATE", seen);
      }
    }
    const virtual =
      write && virtualTables.get(key(write.target.catalog!, write.target.name))?.model;
    const readOnly = virtual && knownModule(virtual.module)?.readOnly ? virtual.name : undefined;
    if (
      write !== undefined &&
      (readOnly !== undefined || isShadow(write.target.catalog!, write.target.name))
    ) {
      const { catalog: schema, name } = write.target;
      return refuse(
        [{ kind: "relation", name, schema: schema! }],
        [
          {
            code: "IncompatibleChange",
            message: `${statement._tag.toUpperCase()} ${name}: table ${readOnly ?? name} may not be modified`,
            side,
            table: write.target,
          },
        ],
      );
    }
    // SQLite refuses these once the names resolve.
    const refusal =
      virtual && statement._tag !== "Select" && resolution.failures.length === 0
        ? virtualWriteRefusal(statement, virtual)
        : undefined;
    if (refusal !== undefined) {
      return [
        {
          code: "IncompatibleChange",
          message: `${statement._tag.toUpperCase()} ${virtual!.name}: ${refusal}`,
          side,
          table: write!.target,
        },
      ];
    }
    lastUse = dataStatementFacts(statement, resolution.access, resolution.failures.length > 0);
    // A column is reported on the written table; for SELECT, on the first relation read.
    return unresolvedNames(
      resolution,
      statement._tag === "Select" ? (resolution.relations[0] ?? { name: "" }) : statement,
    );
  };

  /**
   * ANALYZE or REINDEX of a name: a table, view or index, as SQLite finds them. A name without a
   * schema may also be one of `others`, which the statement reads first.
   */
  const maintain = (
    verb: "ANALYZE" | "REINDEX",
    reference: TableReference | undefined,
    others: ReadonlySet<string>,
  ): readonly DiffDiagnostic[] => {
    if (reference === undefined) {
      touchAll();
      return [];
    }
    const name = foldIdentifier(reference.name);
    const schema = reference.schema === undefined ? undefined : foldIdentifier(reference.schema);
    if (schema === undefined && (others.has(name) || (verb === "ANALYZE" && attached.has(name)))) {
      if (verb === "ANALYZE") {
        touch(name);
      }
      return [];
    }
    const [found] = search(relationNames.keys(), name, schema);
    // SQLite's own tables; a table-valued pragma is not one of them.
    const system = !name.startsWith("pragma_") && catalog.relation(name, schema);
    if (found !== undefined || system) {
      const holder = found ?? (system ? system.schema : undefined);
      // REINDEX reads nothing of a virtual table, or of a table without an index.
      const entry = holder === undefined ? undefined : tables.get(key(holder, name));
      const unindexed =
        verb === "REINDEX" &&
        ((holder !== undefined && virtualTables.has(key(holder, name))) ||
          (entry !== undefined &&
            !entry.indexes.length &&
            !entry.model.constraints.some(
              (item) => item.kind === "PrimaryKey" || item.kind === "Unique",
            )));
      if (!unindexed) {
        touch(holder);
      }
      return [];
    }
    const target = written(reference.schema, reference.name);
    const nowhere = schema === undefined && attached.size > 0;
    return refuse(
      [{ kind: "relation", name, ...(schema === undefined ? {} : { schema }) }],
      [
        {
          code: nowhere ? NotModelledYet : "UndeclaredTable",
          message: `${verb} ${target}: ${
            nowhere
              ? unqualifiedRefusal(`table or index ${target}`)
              : `table or index ${target} is not declared`
          }`,
          side,
          table: { catalog: reference.schema ?? "main", name: reference.name },
        },
      ],
    );
  };

  const vacuum = ({ into, schema }: Vacuum): readonly DiffDiagnostic[] => [
    ...(schema === undefined ||
    schemaNames.has(foldIdentifier(schema)) ||
    attached.has(foldIdentifier(schema))
      ? []
      : [
          {
            code: "UndeclaredTable",
            message: `VACUUM ${schema}: schema ${schema} is not declared`,
            side,
            table: { catalog: schema, name: schema },
          },
        ]),
    ...(into === undefined
      ? []
      : unresolvedNames(resolveExpression(into, catalog, "VACUUM"), { name: "VACUUM" })),
  ];

  /**
   * EXPLAIN checks its statement as written, then restores what that statement changed. SQLite
   * refuses ATTACH and DETACH when they run, so EXPLAIN only compiles their expression.
   */
  const explain = (statement: Statement, at: number) =>
    Effect.suspend(() => {
      const restore = snapshot();
      const locks = Array.from(attached.values(), (item) => [item, item.locked] as const);
      const checked =
        statement._tag === "Attach"
          ? Effect.sync(() => checkAttached(statement))
          : statement._tag === "Detach"
            ? Effect.succeed([])
            : apply(statement, at);
      return Effect.map(checked, (diagnostics) => {
        restore();
        for (const [item, locked] of locks) {
          item.locked = locked;
        }
        lastUse = undefined;
        return diagnostics;
      });
    });

  /** The diagnostics of a statement that cannot apply; `[]` when it applied or has no effect. */
  const apply = (
    statement: Statement,
    at: number,
  ): Effect.Effect<readonly DiffDiagnostic[], never, never> => {
    // A statement of an attached schema reads or writes it. ALTER and DROP also lock what they find.
    if (
      (statement._tag === "CreateTable" ||
        statement._tag === "CreateTableAs" ||
        statement._tag === "CreateIndex" ||
        statement._tag === "CreateView" ||
        statement._tag === "CreateVirtualTable" ||
        statement._tag === "CreateTrigger") &&
      statement.schema !== undefined
    ) {
      touch(statement.schema);
    }
    switch (statement._tag) {
      case "AlterTableAddCheck":
      case "AlterTableDropConstraint":
      case "AlterTableDropNotNull":
      case "AlterTableSetNotNull": {
        return Effect.sync(() => alterConstraint(statement));
      }
      case "AlterTableAddColumn": {
        return Effect.sync(() => addColumn(statement, at));
      }
      case "AlterTableDropColumn": {
        return Effect.sync(() => dropColumn(statement));
      }
      case "AlterTableRename": {
        return Effect.sync(() => renameTable(statement));
      }
      case "AlterTableRenameColumn": {
        return Effect.sync(() => renameColumn(statement));
      }
      case "CreateTable": {
        return Effect.sync(() => createTable(statement, at));
      }
      case "CreateTableAs": {
        return Effect.sync(() => createTableAs(statement, at));
      }
      case "CreateIndex": {
        return Effect.sync(() => createIndex(statement));
      }
      case "CreateView": {
        return Effect.sync(() => createView(statement, at));
      }
      case "CreateTrigger": {
        return createTrigger(statement, at);
      }
      case "CreateVirtualTable": {
        return Effect.sync(() => createVirtualTable(statement, at));
      }
      case "DropIndex":
      case "DropTable":
      case "DropTrigger":
      case "DropView": {
        return Effect.sync(() => drop(statement));
      }
      case "Delete":
      case "Insert":
      case "Select":
      case "Update": {
        return Effect.sync(() => resolve(statement));
      }
      // Session and transaction statements declare nothing; `transactionReplay` restores the
      // structure that a rollback undoes.
      case "Begin": {
        // They lock the schemas attached before them.
        if (statement.mode === "IMMEDIATE" || statement.mode === "EXCLUSIVE") {
          touchAll();
        }
        return Effect.succeed([]);
      }
      case "Commit":
      case "Release":
      case "Rollback":
      case "Savepoint": {
        return Effect.succeed([]);
      }
      case "Pragma": {
        return Effect.sync(() => {
          pragmaReads(statement);
          return pragmaOutcome(statement, side);
        });
      }
      // Operational statements declare nothing: their names must resolve (Decision 5).
      case "Analyze": {
        return Effect.sync(() => maintain("ANALYZE", statement.target, schemaNames));
      }
      case "Reindex": {
        return Effect.sync(() => maintain("REINDEX", statement.target, reindexNames));
      }
      case "Vacuum": {
        return Effect.sync(() => vacuum(statement));
      }
      case "Explain": {
        return explain(statement.statement, at);
      }
      case "Attach": {
        return Effect.sync(() => attach(statement));
      }
      case "Detach": {
        return Effect.sync(() => detachStatement(statement));
      }
    }
  };

  const database = (): DatabaseSchema => ({
    ...relations(),
    ...(virtualTables.size
      ? { virtualTables: Array.from(virtualTables.values(), (entry) => entry.model) }
      : {}),
    ...(triggers.size ? { triggers: triggerModels() } : {}),
  });

  /** What the last data statement read and wrote; consumed by the next call. */
  const takeDataUse = (): DataStatementFacts | undefined => {
    const facts = lastUse;
    lastUse = undefined;
    return facts;
  };

  const table = (schema: string, name: string) => tables.get(key(schema, name));

  const virtual = (schema: string, name: string): DeclaredTable | undefined => {
    const model = virtualTables.get(key(schema, name))?.model;
    return model && readableTable(model, tableOptions);
  };

  /** Saves the structure; the function returned restores it, any number of times. */
  const snapshot = (): (() => void) => {
    // `createIndex` and `remove` change a table's index list in place.
    const copied = (entries: ReadonlyMap<string, TableEntry>) =>
      new Map(
        Array.from(entries, ([name, entry]) => [name, { ...entry, indexes: [...entry.indexes] }]),
      );
    const saved = {
      dropped: new Map(dropped),
      failed: [...failed],
      opaqueIndexes: new Map(opaqueIndexes),
      relationNames: new Map(relationNames),
      sequenced: [...sequenced],
      tables: copied(tables),
      triggers: new Map(triggers),
      views: new Map(views),
      virtualTables: new Map(virtualTables),
    };
    const attachments = new Map(
      Array.from(attached, ([schema, attachment]) => [
        schema,
        {
          attachment,
          gone: [...attachment.gone],
          goneTriggers: [...attachment.goneTriggers],
        },
      ]),
    );
    return () => {
      replace(dropped, saved.dropped);
      replace(opaqueIndexes, saved.opaqueIndexes);
      replace(relationNames, saved.relationNames);
      replace(tables, copied(saved.tables));
      replace(triggers, saved.triggers);
      replace(views, saved.views);
      replace(virtualTables, saved.virtualTables);
      failed.splice(0, failed.length, ...saved.failed);
      sequenced.clear();
      for (const schema of saved.sequenced) {
        sequenced.add(schema);
      }
      // A schema detached since does not come back with its objects.
      for (const [schema, { attachment }] of attachments) {
        if (attached.get(schema) !== attachment) {
          purge(schema);
        }
      }
      // What was dropped of an unknown part since is back, also in a schema attached since.
      for (const [schema, attachment] of attached) {
        const before = attachments.get(schema);
        const known = before?.attachment === attachment ? before : undefined;
        attachment.gone.clear();
        attachment.goneTriggers.clear();
        for (const name of known?.gone ?? []) {
          attachment.gone.add(name);
        }
        for (const name of known?.goneTriggers ?? []) {
          attachment.goneTriggers.add(name);
        }
      }
    };
  };

  /** A transaction ended, or none is open: nothing stays locked. */
  const unlock = () => {
    for (const attachment of attached.values()) {
      attachment.locked = false;
    }
  };

  /** The attached schemas in attach order, with the folded names of their known objects. */
  const attachments = () =>
    Array.from(attached.keys(), (schema) => {
      const own = (identity: string) => parts(identity)[0] === schema;
      return {
        objects: [
          ...Array.from(relationNames)
            .filter(([identity]) => own(identity))
            .map(([identity, kind]) => ({
              name: parts(identity)[1],
              // `sqlite_schema` lists a virtual table as a table.
              type: kind === "a virtual table" ? "table" : kind.slice(kind.indexOf(" ") + 1),
            })),
          ...[...triggers.keys()]
            .filter(own)
            .map((identity) => ({ name: parts(identity)[1], type: "trigger" })),
        ],
        schema,
      };
    });

  return {
    alsoDropped,
    apply,
    attached: (schema: string) => attached.has(schema),
    attachments,
    catalog,
    created,
    createdColumns,
    database,
    endDocument,
    snapshot,
    table,
    tables: () => tables.values(),
    takeDataUse,
    triggers: () => triggers.values(),
    unlock,
    unresolved,
    virtual,
  };
};

/** An open `BEGIN` or `SAVEPOINT`, with what restores the state it saved. */
interface OpenTransaction {
  readonly restore: () => void;
  /** The folded name of a savepoint. */
  readonly savepoint?: string;
}

/**
 * The transactions and savepoints of each document, as SQLite opens and closes them (ADR 0053
 * Decision 4.2). `save` saves the replay state and returns what restores it.
 */
const transactionReplay = (side: DiffDiagnostic["side"], save: () => () => void) => {
  const documents = new Map<number, OpenTransaction[]>();
  const unmatched = (verb: string, message: string): readonly DiffDiagnostic[] => [
    { code: UnmatchedTransaction, message, side, table: { catalog: "main", name: verb } },
  ];
  const apply = (statement: Statement, document: number): readonly DiffDiagnostic[] => {
    const open = documents.get(document) ?? [];
    documents.set(document, open);
    const find = (name: string) =>
      open.findLastIndex((item) => item.savepoint === foldIdentifier(name));
    const missing = (verb: string, name: string) =>
      unmatched(verb, `${verb} ${name}: no savepoint ${name} is open`);
    switch (statement._tag) {
      case "Begin": {
        if (open.length) {
          return unmatched("BEGIN", "BEGIN: a transaction is already open");
        }
        open.push({ restore: save() });
        return [];
      }
      case "Commit": {
        if (!open.length) {
          return unmatched(statement.keyword, `${statement.keyword}: no transaction is open`);
        }
        open.length = 0;
        return [];
      }
      case "Savepoint": {
        open.push({ restore: save(), savepoint: foldIdentifier(statement.name) });
        return [];
      }
      case "Release": {
        const at = find(statement.name);
        if (at < 0) {
          return missing("RELEASE", statement.name);
        }
        // Releasing the savepoint that opened the transaction ends it.
        open.length = at;
        return [];
      }
      case "Rollback": {
        const { to } = statement;
        const at = to === undefined ? 0 : find(to.name);
        const target = open[at];
        if (target === undefined) {
          return to === undefined
            ? unmatched("ROLLBACK", "ROLLBACK: no transaction is open")
            : missing("ROLLBACK TO", to.name);
        }
        target.restore();
        // ROLLBACK TO keeps its savepoint; ROLLBACK ends the transaction.
        open.length = to === undefined ? 0 : at + 1;
        return [];
      }
      default: {
        return [];
      }
    }
  };
  const isOpen = (document: number) => Boolean(documents.get(document)?.length);
  return { apply, isOpen };
};

/**
 * Whether SQLite reads the value of a boolean pragma as true: a nonzero 32-bit integer prefix, or
 * ON, YES or TRUE. A negative number is false, as SQLite does not read the sign.
 */
const isTrue = (value: PragmaValue): boolean => {
  if (value._tag === "UnaryExpression") {
    return value.operator === "+" && isTrue(value.operand);
  }
  const text = foldIdentifier(value.value);
  const digits = /^(?:0x[0-9a-f_]+|[0-9_]+)/.exec(text)?.[0];
  if (digits === undefined) {
    return text === "on" || text === "yes" || text === "true";
  }
  const number = Number(digits.replaceAll("_", ""));
  return number !== 0 && number <= (digits.startsWith("0x") ? 0xffffffff : 0x7fffffff);
};

/** The refusal of a pragma whose effect the replay cannot follow (ADR 0053 Decisions 4.3 and 6). */
const pragmaOutcome = (
  { name, schema = "main", value }: Pragma,
  side: DiffDiagnostic["side"],
): readonly DiffDiagnostic[] => {
  const folded = foldIdentifier(name);
  const table = { catalog: schema, name: folded };
  if (folded === "writable_schema") {
    const message =
      "PRAGMA writable_schema: edits of the schema table cannot be checked; write the statements directly";
    return [{ code: OpaqueStatement, message, side, table }];
  }
  if (folded === "legacy_alter_table" && value !== undefined && isTrue(value.value)) {
    const message =
      "PRAGMA legacy_alter_table=ON: legacy ALTER TABLE renames are not supported yet";
    return [{ code: NotModelledYet, message, side, table }];
  }
  return [];
};

/** Where a statement stands against the `BEGIN … COMMIT` envelope of its document. */
type EnvelopePlace = "before" | "inside" | "after";

/**
 * The place of each statement of a document that has a `BEGIN … COMMIT` envelope, by index in the
 * combined statements. Documents without an envelope have no entry.
 */
const transactionEnvelopes = (
  statements: readonly Statement[],
): ReadonlyMap<number, EnvelopePlace> => {
  const places = new Map<number, EnvelopePlace>();
  const documents = new Map<number, number[]>();
  for (const index of statements.keys()) {
    const { document = 0 } = statementLocation(statements, index);
    documents.set(document, [...(documents.get(document) ?? []), index]);
  }
  for (const indexes of documents.values()) {
    const begin = indexes.find((index) => statements[index]!._tag === "Begin");
    const commit =
      begin === undefined
        ? undefined
        : indexes.find((index) => index > begin && statements[index]!._tag === "Commit");
    if (begin === undefined || commit === undefined) {
      continue;
    }
    for (const index of indexes) {
      places.set(index, index < begin ? "before" : index > commit ? "after" : "inside");
    }
  }
  return places;
};

/**
 * ADR 0045 Decision 4.3: statements that cannot run in the migration's transaction. They apply
 * only in a document with an envelope, so scripts written without one are unaffected.
 */
const transactionRules = (
  statement: Statement,
  side: DiffDiagnostic["side"],
  place: EnvelopePlace | undefined,
): readonly DiffDiagnostic[] => {
  if (place === undefined) {
    return [];
  }
  if (
    statement._tag === "Pragma" &&
    foldIdentifier(statement.name) === "foreign_keys" &&
    statement.value !== undefined &&
    place === "inside"
  ) {
    return [
      {
        code: "PragmaInTransaction",
        message:
          "PRAGMA foreign_keys inside BEGIN … COMMIT has no effect: SQLite ignores it in a transaction. Write it before BEGIN or after COMMIT, as generated migrations do",
        side,
        table: { catalog: "main", name: "PRAGMA" },
      },
    ];
  }
  if (
    (statement._tag === "Delete" ||
      statement._tag === "Insert" ||
      statement._tag === "Update" ||
      statement._tag === "Select") &&
    place !== "inside"
  ) {
    const verb = statement._tag.toUpperCase();
    return [
      {
        code: "DataStatementOutsideTransaction",
        message: `${verb} ${place === "before" ? "before BEGIN" : "after COMMIT"} runs outside the migration's transaction, so a failure would leave it applied: write data statements between BEGIN and COMMIT`,
        side,
        table: {
          catalog: ("schema" in statement ? statement.schema : undefined) ?? "main",
          name: "name" in statement ? statement.name : verb,
        },
      },
    ];
  }
  return [];
};

/** SQLite resolves identifiers, placement and vendor options; core receives normalized keys. */
const toDatabaseSchemaOf = (
  codecs: ProfileCodecs,
  tableOptions: OptionKeys,
  statements: readonly Statement[],
  side: DiffDiagnostic["side"] = "after",
  rule?: SqliteStatementRule,
  {
    onDataStatement,
    onSave,
    onStatement,
  }: {
    readonly onDataStatement?: ((use: DataStatementUse) => void) | undefined;
    /** Told that the replay saves its state; returns what to do when it restores it. */
    readonly onSave?: () => () => void;
    /** Told each statement with the structure before it applies. */
    readonly onStatement?: (
      statement: Statement,
      index: number,
      structure: ReturnType<typeof structureBuilder>,
    ) => Effect.Effect<void, EncodeError>;
  } = {},
): Effect.Effect<DatabaseSchema, SchemaDiffError | EncodeError> =>
  Effect.gen(function* () {
    const structure = structureBuilder(tableOptions, side, rule);
    const diagnostics: DiffDiagnostic[] = [];
    let failures = 0;
    const envelopes = transactionEnvelopes(statements);
    const transactions = transactionReplay(side, () => {
      const restore = structure.snapshot();
      const undo = onSave?.();
      return () => {
        restore();
        undo?.();
      };
    });
    const endDocument = () => {
      for (const { at, diagnostic } of structure.endDocument()) {
        diagnostics.push({ ...diagnostic, ...statementLocation(statements, at) });
        failures += 1;
      }
    };
    let current: number | undefined;
    for (const [index, statement] of statements.entries()) {
      const { document = 0 } = statementLocation(statements, index);
      if (current !== undefined && current !== document) {
        endDocument();
      }
      current = document;
      if (onStatement !== undefined) {
        yield* onStatement(statement, index, structure);
      }
      const found = [
        ...transactionRules(statement, side, envelopes.get(index)),
        ...transactions.apply(statement, document),
        ...(yield* structure.apply(statement, index)),
      ];
      if (!transactions.isOpen(document)) {
        structure.unlock();
      }
      const facts = structure.takeDataUse();
      if (facts !== undefined && onDataStatement !== undefined) {
        const { statement: data, ...rest } = facts;
        const where = "where" in data ? data.where : undefined;
        onDataStatement({
          ...rest,
          ...statementLocation(statements, index),
          print: yield* codecs.dataStatement(data),
          ...(where === undefined ? {} : { condition: yield* codecs.expression.encode(where) }),
        });
      }
      for (const diagnostic of found) {
        diagnostics.push({ ...diagnostic, ...statementLocation(statements, index) });
      }
      failures += found.length;
    }
    endDocument();
    for (const { at, diagnostic } of structure.unresolved()) {
      diagnostics.push({ ...diagnostic, ...statementLocation(statements, at) });
      failures += 1;
    }
    if (failures) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    const database = structure.database();
    yield* Effect.forEach(
      statements.filter((statement) => statement._tag === "CreateTable"),
      codecs.createTable.encode,
      { discard: true },
    );
    yield* Effect.forEach(
      statements.filter((statement) => statement._tag === "CreateIndex"),
      codecs.createIndex.encode,
      { discard: true },
    );
    yield* Effect.forEach(
      statements.filter((statement) => statement._tag === "AlterTableAddColumn"),
      (statement) => codecs.columnDefinition.encode(statement.column),
      { discard: true },
    );
    yield* viewsFromDatabaseSchema(database, codecs.createView);
    yield* triggersFromDatabaseSchema(database, codecs.createTrigger);
    yield* virtualTablesFromDatabaseSchema(database, codecs.createVirtualTable);
    return database;
  });

/** Materialize SQLite-supported semantic models, including a JSON-restored baseline. */
const tablesFromDatabaseSchema = (
  codecs: ProfileCodecs,
  tableOptions: OptionKeys,
  database: DatabaseSchema,
): Effect.Effect<readonly CreateTable[], SchemaDiffError | EncodeError> =>
  Effect.gen(function* () {
    const keys = Object.values(tableOptions);
    if (database.namespaces?.length) {
      return yield* Effect.fail(
        new EncodeError({ message: "Database model declares namespaces unsupported by SQLite" }),
      );
    }
    const environment = database.environment;
    const externals = database.externals;
    const unsupported = externals?.roles?.length
      ? "external roles"
      : externals?.databases?.length
        ? "external databases"
        : externals?.tablespaces?.length
          ? "external tablespaces"
          : environment !== undefined &&
              Object.values(environment).some((list: readonly unknown[]) => list.length > 0)
            ? "cluster state"
            : database.privileges?.length
              ? "privileges"
              : database.defaultPrivileges?.length
                ? "default privileges"
                : undefined;
    if (unsupported !== undefined) {
      return yield* Effect.fail(
        new EncodeError({
          message: `Database model declares ${unsupported} unsupported by SQLite`,
        }),
      );
    }
    if (database.types?.length || database.domains?.length || database.collations?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: "Database model declares types, domains or collations unsupported by SQLite",
        }),
      );
    }
    const diagnostics = validateDatabase(database, "after");
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    return yield* Effect.forEach(database.tables, (table) =>
      Effect.gen(function* () {
        if (
          table.identity.catalog === undefined ||
          table.identity.schema !== undefined ||
          table.identity.name !== foldIdentifier(table.name) ||
          table.columns.some((column) => column.key !== foldIdentifier(column.name)) ||
          Object.entries(table.options).some(
            ([key, value]) => !keys.includes(key) || value !== true,
          ) ||
          table.columns.some(
            (column) => column.dataType !== null && typeof column.dataType !== "string",
          )
        ) {
          return yield* Effect.fail(
            new EncodeError({
              message:
                "Database model contains identity, type or option values unsupported by SQLite",
            }),
          );
        }
        // The shared model is extensible, so asserting a native AST is confined to this
        // adapter boundary. Encoding and reparsing validate it before returning any AST.
        const ast = {
          _tag: "CreateTable",
          columns: table.columns.map((column) => ({
            constraints: column.constraints.map(syntaxConstraint),
            name: column.name,
            typeName: column.dataType === null ? undefined : column.dataType,
          })),
          ifNotExists: false,
          name: table.name,
          schema: table.identity.catalog,
          tableConstraints: table.constraints.map(syntaxConstraint),
          temporary: false,
          ...(Object.keys(table.options).length
            ? {
                options: Object.entries(tableOptions)
                  .filter(([, key]) => table.options[key])
                  .map(([option]) => option),
              }
            : {}),
        } as unknown as CreateTable;
        const encoded = yield* codecs.createTable.encode(ast).pipe(
          Effect.catchDefect(() =>
            Effect.fail(
              new EncodeError({
                message: "Invalid SQLite constraint or expression in database model",
              }),
            ),
          ),
        );
        return yield* codecs.createTable
          .decode(encoded)
          .pipe(Effect.mapError((error) => new EncodeError({ message: error.message })));
      }),
    );
  });

const fromDatabaseSchemaOf = (
  codecs: ProfileCodecs,
  tableOptions: OptionKeys,
  database: DatabaseSchema,
): Effect.Effect<SqliteModelObject[], SchemaDiffError | EncodeError> =>
  Effect.gen(function* () {
    // ADR 0022: a model with sequences is refused by name, never written without them.
    if (database.sequences?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.sequences
            .map(
              (item) =>
                `Sequence ${[item.identity.catalog, item.identity.schema, item.identity.name]
                  .filter((part) => part !== undefined)
                  .join(".")} cannot be written: SQLite has no sequences`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0023: functions are refused by name, never written without them.
    if (database.functions?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.functions
            .map(
              (item) =>
                `Function ${functionLabel(item)} cannot be written: SQLite has no stored functions`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0028: enums are refused by name, never written without them.
    const enums = enumObjects(database);
    if (enums.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: enums
            .map(
              (item) =>
                `UnsupportedEnum: ${item.label} cannot be written: the SQLite subset has no enum types yet`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0029: comments are refused by name, never written without them.
    const comments = commentObjects([database]);
    if (comments.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: comments
            .map(
              (item) =>
                `UnsupportedComment: ${item.label}: comments are not supported in SQLite yet`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0061 Decision 2.1: event triggers are refused by name, never written without them.
    if (database.eventTriggers?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.eventTriggers
            .map(
              (item) =>
                `Event trigger ${item.name} cannot be written: the SQLite subset has no event triggers`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0073 Decision 2.1: languages, transforms, access methods and conversions are refused by name.
    if (database.languages?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.languages
            .map(
              (item) =>
                `Language ${item.name} cannot be written: the SQLite subset has no procedural languages`,
            )
            .join("; "),
        }),
      );
    }
    if (database.transforms?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.transforms
            .map(
              (item) =>
                `Transform for ${JSON.stringify(item.type)} language ${item.language} cannot be written: the SQLite subset has no transforms`,
            )
            .join("; "),
        }),
      );
    }
    if (database.accessMethods?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.accessMethods
            .map(
              (item) =>
                `Access method ${item.name} cannot be written: the SQLite subset has no access methods`,
            )
            .join("; "),
        }),
      );
    }
    if (database.conversions?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.conversions
            .map(
              (item) =>
                `Conversion ${item.name} cannot be written: the SQLite subset has no conversions`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0073 Decision 13.6: security labels are refused by their object.
    const labels = securityLabelObjects([database]);
    if (labels.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: labels
            .map(
              (item) =>
                `Security label on ${item.description} cannot be written: the SQLite subset has no security labels yet; remove it`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0073 Decision 2.1: publications and subscriptions are refused by name.
    if (database.publications?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.publications
            .map(
              (item) =>
                `Publication ${item.name} cannot be written: the SQLite subset has no publications yet; remove it`,
            )
            .join("; "),
        }),
      );
    }
    const members = publicationMemberObjects([database]);
    if (members.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: members
            .map(
              (item) =>
                `Member ${publicationMemberLabel(item)} of publication ${item.publication} cannot be written: the SQLite subset has no publications yet; remove it`,
            )
            .join("; "),
        }),
      );
    }
    if (database.subscriptions?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.subscriptions
            .map(
              (item) =>
                `Subscription ${item.name} cannot be written: the SQLite subset has no subscriptions yet; remove it`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0073 Decision 2.1: operators and casts are refused by name.
    if (database.operators?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.operators
            .map(
              (item) =>
                `Operator ${operatorLabel(item)} cannot be written: the SQLite subset has no operators`,
            )
            .join("; "),
        }),
      );
    }
    if (database.casts?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.casts
            .map(
              (item) =>
                `Cast from type ${JSON.stringify(item.source)} to type ${JSON.stringify(item.target)} cannot be written: the SQLite subset has no casts`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0073 Decision 2.1: operator families are refused by name.
    if (database.operatorFamilies?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.operatorFamilies
            .map(
              (item) =>
                `Operator family ${operatorFamilyLabel(item)} cannot be written: the SQLite subset has no operator families`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0073 Decision 2.1: foreign data is refused by name.
    if (database.foreignData?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.foreignData
            .map(
              (item) =>
                `${foreignDataLabel(item)} cannot be written: the SQLite subset has no foreign data yet; remove it`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0073 Decision 2.1: text search objects are refused by name.
    if (database.textSearch?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.textSearch
            .map(
              (item) =>
                `${textSearchLabel(item).replace("text search", "Text search")} cannot be written: the SQLite subset has no text search objects yet; remove it`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0061 Decision 2.1: rules are refused by name, never written without them.
    if (database.rules?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.rules
            .map(
              (item) =>
                `Rule ${item.name} on ${item.target.name} cannot be written: the SQLite subset has no rules`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0061 Decision 2.1: policies are refused by name, never written without them.
    if (database.policies?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.policies
            .map(
              (item) =>
                `Policy ${item.name} on ${item.target.name} cannot be written: the SQLite subset has no policies`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0061 Decision 14: extended statistics are refused by name, never written without them.
    if (database.statistics?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.statistics
            .map(
              (item) =>
                `Statistics ${item.name} on ${item.target.name} cannot be written: the SQLite subset has no extended statistics`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0026: extensions are refused by name, never written without them.
    const extensions = extensionObjects(database);
    if (extensions.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: extensions
            .map(
              (item) =>
                `Extension ${item.name} cannot be written: the SQLite subset has no extensions yet`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0024: externals are refused by name, never written without them.
    const externals = externalObjects(database);
    if (externals.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: externals
            .map(
              (item) =>
                `${item.label} cannot be written: the SQLite subset has no external objects yet`,
            )
            .join("; "),
        }),
      );
    }
    const tables = yield* tablesFromDatabaseSchema(codecs, tableOptions, database);
    const indexes = yield* indexesFromDatabaseSchema(database, codecs.createIndex);
    // Virtual tables come last: they reserve names (their shadow tables), which an index, view or
    // trigger written before them could take. Nothing checks the other way at creation.
    const virtualTables = yield* virtualTablesFromDatabaseSchema(
      database,
      codecs.createVirtualTable,
    );
    return [
      ...tables,
      ...indexes,
      ...(yield* viewsFromDatabaseSchema(database, codecs.createView)),
      ...(yield* triggersFromDatabaseSchema(database, codecs.createTrigger)),
      ...virtualTables,
    ];
  });

/** The default fields: the default grammar, with `STRICT` and `WITHOUT ROWID` as `sqlite:` keys. */
export const sqliteModelProfile: SqliteModelProfile = {
  grammar: defaultGrammar,
  tableOptions: { STRICT: "sqlite:STRICT", "WITHOUT ROWID": "sqlite:WITHOUT ROWID" },
};

/**
 * The model of a profile: each field given replaces the default of `sqliteModelProfile`. A grammar
 * with other option words passes `tableOptions` for all of them. Throws a `TypeError` for an
 * option word of the grammar without a key, and for a key given twice.
 */
export function sqliteModel(profile?: Partial<SqliteModelProfile>): SqliteModel;
export function sqliteModel<Option extends string>(
  profile: SqliteModelProfile<Option>,
): SqliteModel<Option>;
export function sqliteModel(
  profile: {
    readonly grammar?: object;
    readonly statementRule?: unknown;
    readonly tableOptions?: OptionKeys;
  } = {},
): unknown {
  const rule = profile.statementRule as SqliteStatementRule | undefined;
  // Option words are opaque strings at run time: the grammar is read as the default one's type.
  const grammar = (profile.grammar ?? sqliteModelProfile.grammar) as SqliteProfileGrammar;
  const tableOptions: OptionKeys = {
    ...(profile.tableOptions ?? sqliteModelProfile.tableOptions),
  };
  const missing = grammar.tableOptions.filter((option) => tableOptions[option] === undefined);
  if (missing.length) {
    // oxlint-disable-next-line workspace/no-throw -- profile factory, called at module load with code-authored profiles; the profile type already requires every key
    throw new TypeError(`SQLite model tableOptions has no key for ${missing.join(", ")}`);
  }
  const keys = Object.values(tableOptions);
  if (new Set(keys).size !== keys.length) {
    // oxlint-disable-next-line workspace/no-throw -- profile factory, called at module load with code-authored profiles; a shared key is a bug in the dialect
    throw new TypeError("SQLite model tableOptions maps two option words to one key");
  }
  const codecs = codecsOf(grammar);
  const model: SqliteModel<string> = {
    fromDatabaseSchema: (database) => fromDatabaseSchemaOf(codecs, tableOptions, database),
    toDatabaseSchema: (statements, side, options) =>
      toDatabaseSchemaOf(codecs, tableOptions, statements as readonly Statement[], side, rule, {
        onDataStatement: options?.onDataStatement,
      }),
    toDataFlow: (statements) =>
      Effect.suspend(() => {
        const source = statements as readonly Statement[];
        const lower = flowLowering(codecs);
        const flows: StatementFlow[] = [];
        return Effect.as(
          toDatabaseSchemaOf(codecs, tableOptions, source, "after", rule, {
            onSave: () => {
              const from = flows.length;
              return () => {
                flows.push(...flows.splice(from).map(rolledBack));
              };
            },
            onStatement: (statement, index, structure) =>
              Effect.map(
                lower(statement, statementLocation(source, index), structure),
                (lowered) => void flows.push(...lowered),
              ),
          }),
          flows,
        );
      }),
  };
  return model;
}

const defaultModel = sqliteModel();

/**
 * Replays with the default model and tells `observe` the attachment state before each statement.
 * Not exported by the package: `tests/attached-native.test.ts` compares it with the engine.
 */
export const observeAttachments = (
  statements: readonly Statement[],
  observe: (attachments: ReturnType<ReturnType<typeof structureBuilder>["attachments"]>) => void,
): Effect.Effect<DatabaseSchema, SchemaDiffError | EncodeError> =>
  toDatabaseSchemaOf(
    codecsOf(sqliteModelProfile.grammar as SqliteProfileGrammar),
    sqliteModelProfile.tableOptions,
    statements,
    "after",
    undefined,
    { onStatement: (_statement, _index, at) => Effect.sync(() => observe(at.attachments())) },
  );

/** Resolves identifiers, placement and vendor options with the default model. */
export const toDatabaseSchema: SqliteModel["toDatabaseSchema"] = defaultModel.toDatabaseSchema;

/** The data flow of each statement, with the default model (ADR 0048). */
export const toDataFlow: SqliteModel["toDataFlow"] = defaultModel.toDataFlow;

/** Materializes a model with the default model, including a JSON-restored baseline. */
export const fromDatabaseSchema: SqliteModel["fromDatabaseSchema"] =
  defaultModel.fromDatabaseSchema;
