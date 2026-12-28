// Virtual tables in the model (ADR 0077 Decisions 6 to 8): the module and its definition, which
// is what a known module reads from the arguments, and otherwise their tokens.
import { Effect, Option } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type { DatabaseSchema, DatabaseVirtualTable, SchemaValue } from "@uncutsql/core";

import type { StatementDocument } from "./codecs/create-table-statement/create-table-statement-rule.ts";
import type { CreateVirtualTable, ModuleArgument } from "./codecs/create-virtual-table.ts";
import { assignedColumns } from "./codecs/data-statements.ts";
import type { DataStatement } from "./codecs/data-statements.ts";
import { rowidNames } from "./data-resolution.ts";
import { foldIdentifier, tableIdentity } from "./schema-identity.ts";
import { semanticValue } from "./schema-value.ts";
import { knownModule } from "./virtual-modules.ts";
import type { Fts3Definition } from "./virtual-modules/fts3.ts";
import type { Fts5Definition } from "./virtual-modules/fts5.ts";
import type { VocabularyDefinition } from "./virtual-modules/full-text-tools.ts";
import { isModuleRefusal } from "./virtual-modules/shared.ts";
import type {
  ColumnsOf,
  KnownModule,
  ModuleContext,
  ModuleRefusal,
} from "./virtual-modules/shared.ts";

const moduleColumns = (
  known: KnownModule<unknown>,
  definition: unknown,
  table: string,
  columnsOf?: ColumnsOf,
) =>
  known.columns(definition, table, columnsOf)?.map(({ hidden, name }) => ({
    ...(hidden ? { hidden } : {}),
    key: foldIdentifier(name),
    name,
  }));

/** The model under a new name, which a hidden column may bear. */
export const renamedVirtualTable = (
  model: DatabaseVirtualTable,
  name: string,
): DatabaseVirtualTable => {
  const known = knownModule(model.module);
  // Columns that follow from another relation are not derived again: only the hidden column that
  // bears the table's name changes.
  const columns =
    known &&
    (moduleColumns(known, model.definition, name) ??
      model.columns?.map((column) =>
        column.hidden && column.key === model.identity.name
          ? { ...column, key: foldIdentifier(name), name }
          : column,
      ));
  return {
    ...model,
    ...(columns ? { columns } : {}),
    identity: { ...model.identity, name: foldIdentifier(name) },
    name,
  };
};

/** `USING m` and `USING m()` have no tokens: they are the same value. */
export const virtualTableModel = (
  statement: CreateVirtualTable,
  attached: ModuleContext["attached"],
  columnsOf?: (schema: string) => ColumnsOf,
): DatabaseVirtualTable | ModuleRefusal => {
  const { name, schema } = tableIdentity({ ...statement, temporary: false });
  const module = foldIdentifier(statement.module);
  const known = knownModule(module);
  const args = statement.arguments ?? [];
  const sources = columnsOf?.(schema);
  const read = known?.read(args, {
    attached,
    ...(sources ? { columnsOf: sources } : {}),
    name: statement.name,
    schema,
  });
  if (isModuleRefusal(read)) {
    return read;
  }
  const columns = known && moduleColumns(known, read, statement.name, sources);
  return {
    ...(columns ? { columns } : {}),
    definition: known
      ? (semanticValue(read) as DatabaseVirtualTable["definition"])
      : { arguments: semanticValue(args) },
    identity: { catalog: schema, name },
    module,
    name: statement.name,
  };
};

/** A column of a virtual table with the type its module reports, empty for none. */
export interface VirtualColumn {
  readonly hidden: boolean;
  readonly key: string;
  readonly name: string;
  readonly type: string;
}

/** What reads of a virtual table follow from its definition (ADR 0077 Decisions 7.1 and 9.1). */
export interface VirtualReads {
  readonly columns: readonly VirtualColumn[] | undefined;
  /** `content=''`. */
  readonly contentless: boolean;
  readonly readsAnyTable: boolean;
  readonly rowid: boolean;
  /** The folded columns that a contentless `fts5` table does not store, so read `NULL`. */
  readonly unstored: readonly string[];
}

export const virtualReads = (model: DatabaseVirtualTable): VirtualReads => {
  const known = knownModule(model.module);
  const definition = model.definition as unknown as Fts5Definition;
  const types = new Map(
    known
      ?.columns(definition, model.name)
      ?.map(({ name, type }) => [foldIdentifier(name), type] as const),
  );
  const contentless = known !== undefined && definition.content === "";
  return {
    columns: model.columns?.map(({ hidden, key, name }) => ({
      hidden: hidden === true,
      key,
      name,
      type: types.get(key) ?? "",
    })),
    contentless,
    readsAnyTable: known ? known.readsAnyTable(definition) : true,
    rowid: known?.rowid ?? false,
    unstored:
      contentless && model.module === "fts5"
        ? definition.columns
            .filter((column) => !(column.unindexed && definition.contentlessUnindexed))
            .map((column) => foldIdentifier(column.name))
        : [],
  };
};

/**
 * Why SQLite refuses a write that names a writable virtual table (ADR 0077 Decision 9.2), with its
 * message; `undefined` when it accepts it. A refusal SQLite only makes once a row is written is
 * made here whatever the rows.
 */
export const virtualWriteRefusal = (
  statement: Exclude<DataStatement, { readonly _tag: "Select" }>,
  model: DatabaseVirtualTable,
): string | undefined => {
  const { definition, module, name } = model;
  if (statement._tag === "Insert" && statement.upsert !== undefined) {
    return `UPSERT not implemented for virtual table "${name}"`;
  }
  if (statement._tag !== "Insert" && statement.returning !== undefined) {
    return `${statement._tag.toUpperCase()} RETURNING is not available on virtual tables`;
  }
  if (statement._tag === "Insert") {
    return undefined;
  }
  if (statement._tag === "Update") {
    const assigned = statement.assignments.flatMap(assignedColumns).map(foldIdentifier);
    return contentlessUpdateRefusal(model, new Set(assigned));
  }
  const { content, contentlessDelete } = definition as unknown as Fts5Definition;
  if ((module !== "fts4" && module !== "fts5") || content !== "") {
    return undefined;
  }
  if (module === "fts4") {
    return "SQL logic error";
  }
  return contentlessDelete ? undefined : `cannot DELETE from contentless fts5 table: ${name}`;
};

/** As `virtualWriteRefusal`, for an UPDATE that assigns the folded columns `assigned`. */
export const contentlessUpdateRefusal = (
  { definition, module, name }: DatabaseVirtualTable,
  assigned: ReadonlySet<string>,
): string | undefined => {
  if (module !== "fts4" && module !== "fts5") {
    return undefined;
  }
  const { columns, content, contentlessDelete } = definition as unknown as Fts5Definition;
  if (content !== "") {
    return undefined;
  }
  if (module === "fts4") {
    return "SQL logic error";
  }
  const indexed = columns
    .filter((column) => !column.unindexed)
    .map((column) => foldIdentifier(column.name));
  const changed = indexed.filter((column) => assigned.has(column)).length;
  const moved = [...rowidNames].some((alias) => assigned.has(alias));
  if (contentlessDelete) {
    // All the indexed columns are written, or none and the row stays where it is.
    return changed === indexed.length || (changed === 0 && !moved)
      ? undefined
      : `cannot UPDATE a subset of columns on fts5 contentless-delete table: ${name}`;
  }
  return changed === 0 && !moved ? undefined : `cannot UPDATE contentless fts5 table: ${name}`;
};

/** The external content that an FTS table names (ADR 0077 Decision 7.2). Names are folded. */
export interface ExternalContent {
  /** The columns that the source must have, the rowid one aside. */
  readonly columns: readonly string[];
  readonly rowid: string;
  /** A relation of the FTS table's schema. */
  readonly source: string;
}

export const externalContent = (model: DatabaseVirtualTable): ExternalContent | undefined => {
  const { module } = model;
  if (module !== "fts3" && module !== "fts4" && module !== "fts5") {
    return undefined;
  }
  const { columns, content, contentRowid, languageid } = model.definition as unknown as Partial<
    Fts5Definition & Fts3Definition
  >;
  // An empty `content` is a contentless table.
  if (!content) {
    return undefined;
  }
  const names =
    module === "fts5"
      ? (columns as Fts5Definition["columns"]).map((column) => column.name)
      : [
          ...(model.columns?.filter((column) => !column.hidden).map((column) => column.name) ?? []),
          ...(languageid === undefined ? [] : [languageid]),
        ];
  return {
    columns: names.map(foldIdentifier),
    rowid: contentRowid ?? "rowid",
    source: foldIdentifier(content),
  };
};

/** The FTS table that `fts5vocab` or `fts4aux` names, which SQLite looks up at each read. */
export interface VocabularySource {
  /** The modules that the table may be of. */
  readonly modules: readonly string[];
  /** Absent for the schema of the virtual table that names it. */
  readonly schema?: string;
  readonly table: string;
}

export const vocabularySource = ({
  definition,
  module,
}: DatabaseVirtualTable): VocabularySource | undefined => {
  const modules =
    module === "fts5vocab" ? ["fts5"] : module === "fts4aux" ? ["fts3", "fts4"] : undefined;
  if (!modules) {
    return undefined;
  }
  const { schema, table } = definition as unknown as VocabularyDefinition;
  return { modules, ...(schema === undefined ? {} : { schema }), table };
};

/** The arguments that `fromDatabaseSchema` writes; `undefined` when the definition has none. */
const writtenArguments = ({
  definition,
  module,
}: DatabaseVirtualTable): readonly ModuleArgument[] | undefined => {
  const known = knownModule(module);
  if (!known) {
    const list: SchemaValue | undefined = definition["arguments"];
    return Array.isArray(list) ? (list as unknown as readonly ModuleArgument[]) : undefined;
  }
  // A definition that the module did not read may be of any shape.
  return Option.getOrUndefined(Option.liftThrowable(known.write)(definition));
};

/** `codec` writes and rereads each virtual table, as views are. */
export const virtualTablesFromDatabaseSchema = (
  database: DatabaseSchema,
  codec: StatementDocument<CreateVirtualTable>,
) =>
  Effect.forEach(database.virtualTables ?? [], (table) =>
    Effect.gen(function* () {
      const { identity } = table;
      if (
        identity.catalog === undefined ||
        foldIdentifier(identity.catalog) !== identity.catalog ||
        identity.schema !== undefined ||
        foldIdentifier(table.name) !== identity.name ||
        foldIdentifier(table.module) !== table.module ||
        /^sqlite_/i.test(table.name)
      ) {
        return yield* Effect.fail(
          new EncodeError({
            message: `Invalid or conflicting SQLite virtual table identity ${tableKey(identity)}`,
          }),
        );
      }
      const invalid = () =>
        new EncodeError({ message: `Invalid SQLite virtual table ${table.name} in snapshot` });
      const list = writtenArguments(table);
      if (list === undefined) {
        return yield* Effect.fail(invalid());
      }
      const ast: CreateVirtualTable = {
        _tag: "CreateVirtualTable",
        ...(list.length ? { arguments: list } : {}),
        module: table.module,
        name: table.name,
        schema: identity.catalog,
      };
      const sql = yield* codec.encode(ast).pipe(Effect.catchDefect(() => Effect.fail(invalid())));
      const parsed = yield* codec
        .decode(sql)
        .pipe(Effect.mapError((error) => new EncodeError({ message: error.message })));
      // A snapshot does not say which schemas were attached.
      const model = virtualTableModel(parsed, () => true);
      if (isModuleRefusal(model) || !schemaValueEqual(table.definition, model.definition)) {
        return yield* Effect.fail(invalid());
      }
      return parsed;
    }),
  );
