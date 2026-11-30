import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseSchema,
  DatabaseTable,
  SchemaValue,
  TableAlteration,
  TableIdentity,
} from "@uncutsql/core";

import type { ColumnAttribute, ColumnDefinition } from "../codecs/create-table/types.ts";
import { charsetTypes } from "../codecs/type-name.ts";
import type { TypeNameKey } from "../codecs/type-name.ts";
import { indexSyntax } from "../model/constraints.ts";
import {
  charsetOption,
  collationOption,
  relationIdentity,
  relationLabel,
} from "../model/identity.ts";
import { foldKey } from "../model/names.ts";
import { columnSyntax, optionsPair } from "../model/tables.ts";
import { physicalTable } from "./canonical.ts";
import { renamedConstraintName } from "./names.ts";
import type {
  AlterAction,
  ColumnPosition,
  MigrationDiagnostic,
  MigrationWarning,
  PlannedStatement,
} from "./plan.ts";

/*
 * Table alterations of ADR 0010 Decision 1, slice 3: renames, columns, indexes and charsets.
 * Constraint diffs (CHECK, foreign key, primary key, renamed constraint names) still fail with
 * `UnsupportedAlteration`.
 */

type Properties = { readonly [key: string]: SchemaValue };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// One ALTER TABLE per table and phase.

/**
 * The rank of each action in a statement: checks, indexes and the primary key dropped; columns
 * dropped, renamed, added and modified; defaults; then the primary key, indexes and checks added;
 * then the default charset (Decision 2, phase 7). Foreign keys belong to phases 4 and 9.
 */
const actionRank: Readonly<Record<AlterAction["_tag"], number>> = {
  AddCheck: 13,
  AddColumn: 7,
  AddForeignKey: 14,
  AddIndex: 12,
  AddPrimaryKey: 11,
  ChangeColumn: 8,
  DefaultCharset: 15,
  DropCheck: 1,
  DropColumn: 5,
  DropDefault: 9,
  DropForeignKey: 0,
  DropIndex: 2,
  DropPrimaryKey: 4,
  ModifyColumn: 8,
  RenameColumn: 6,
  RenameIndex: 3,
  SetDefault: 9,
};

/**
 * The actions of one table in one phase as a single `ALTER TABLE`, in the action order of
 * Decision 2. Actions of the same rank keep their order, which column positions depend on.
 */
export const alterStatement = (
  table: TableIdentity,
  actions: readonly AlterAction[],
): PlannedStatement | undefined =>
  actions.length
    ? {
        _tag: "AlterTable",
        actions: actions.toSorted((left, right) => actionRank[left._tag] - actionRank[right._tag]),
        table,
      }
    : undefined;

// ---------------------------------------------------------------------------
// Model helpers.

/** The relation a foreign key references, qualified as the model resolves it. */
export const foreignKeyTarget = (item: Constraint): TableIdentity =>
  relationIdentity(
    typeof item.properties["database"] === "string" ? item.properties["database"] : undefined,
    String(item.properties["table"]),
  );

/** The folded column names an expression reads. */
export const expressionColumns = (value: unknown): ReadonlySet<string> => {
  const columns = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (isRecord(node)) {
      if (node["_tag"] === "ColumnReference" && typeof node["column"] === "string") {
        columns.add(foldKey(node["column"]));
      }
      Object.values(node).forEach(visit);
    }
  };
  visit(value);
  return columns;
};

const findConstraint = (column: DatabaseColumn, kind: string): Constraint | undefined =>
  column.constraints.find((item) => item.kind === kind);

const storageOf = (column: DatabaseColumn): string | undefined => {
  const storage = findConstraint(column, "Generated")?.properties["storage"];
  return typeof storage === "string" ? storage : undefined;
};

/** Whether a column has a resolved charset, or `undefined` when its type has none. */
const resolvedCharset = (column: DatabaseColumn): boolean | undefined =>
  isRecord(column.dataType) && charsetTypes.has(column.dataType["name"] as TypeNameKey)
    ? column.dataType["charset"] !== undefined
    : undefined;

const hasPair = (options: unknown): boolean =>
  isRecord(options) &&
  (options[charsetOption] !== undefined || options[collationOption] !== undefined);

const charsetKeys: ReadonlySet<string> = new Set([charsetOption, collationOption]);

/** A column definition without its checks, which the physical constraint set holds. */
const definitionOf = (column: DatabaseColumn): Effect.Effect<ColumnDefinition, EncodeError> =>
  Effect.map(columnSyntax(column), (definition) => ({
    ...definition,
    attributes: definition.attributes.filter((attribute) => attribute._tag !== "Check"),
  }));

const hasAttribute = (definition: ColumnDefinition, tag: ColumnAttribute["_tag"]): boolean =>
  definition.attributes.some((attribute) => attribute._tag === tag);

const withoutDefault = (definition: ColumnDefinition): ColumnDefinition => ({
  ...definition,
  attributes: definition.attributes.filter((attribute) => attribute._tag !== "Default"),
});

const ranks: readonly (readonly string[])[] = [
  ["tinyint", "smallint", "mediumint", "int", "bigint"],
  ["tinytext", "text", "mediumtext", "longtext"],
  ["tinyblob", "blob", "mediumblob", "longblob"],
  ["float", "double"],
];

/**
 * Whether every value of `before` fits `after` unchanged: a larger integer, text or blob type of
 * the same sign, a longer string, a wider decimal, a finer time, or enum and set members
 * appended, in a charset that holds every character of the previous one. Anything else is a
 * `TypeConversion`.
 */
export const widens = (before: SchemaValue, after: SchemaValue): boolean => {
  if (schemaValueEqual(before, after)) {
    return true;
  }
  if (!isRecord(before) || !isRecord(after)) {
    return false;
  }
  // Every subset charset fits utf8mb4, and ascii fits every one.
  const from = before["charset"];
  const to = after["charset"];
  if (from !== undefined && from !== to && from !== "ascii" && to !== "utf8mb4") {
    return false;
  }
  const number = (value: Readonly<Record<string, unknown>>, key: string) => Number(value[key]);
  for (const rank of ranks) {
    const from = rank.indexOf(String(before["name"]));
    const to = rank.indexOf(String(after["name"]));
    if (from >= 0 && to >= 0) {
      return to >= from && before["unsigned"] === after["unsigned"];
    }
  }
  if (before["name"] !== after["name"]) {
    return false;
  }
  switch (before["name"]) {
    case "char":
    case "varchar":
    case "binary":
    case "varbinary":
      return number(after, "length") >= number(before, "length");
    case "decimal":
      return (
        number(after, "scale") >= number(before, "scale") &&
        number(after, "precision") - number(after, "scale") >=
          number(before, "precision") - number(before, "scale")
      );
    case "time":
    case "datetime":
    case "timestamp":
      return number(after, "fsp") >= number(before, "fsp");
    case "enum":
    case "set": {
      const from = before["values"];
      const to = after["values"];
      return (
        Array.isArray(from) &&
        Array.isArray(to) &&
        from.every((value, index) => schemaValueEqual(value, to[index]))
      );
    }
    default:
      return false;
  }
};

// ---------------------------------------------------------------------------
// Diagnostics.

/** An altered or renamed table, with its logical changes. */
export interface AlteredTable {
  readonly after: DatabaseTable;
  readonly before: DatabaseTable;
  readonly changes: readonly TableAlteration[];
}

/** The renames of a migration, which constraint comparisons map the `before` side through. */
export interface Renames {
  /** Per `after` table key: `before` column key → `after` column key. */
  readonly columns: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** `before` table key → `after` table name. */
  readonly tables: ReadonlyMap<string, string>;
}

export const renamesOf = (tables: readonly AlteredTable[]): Renames => ({
  columns: new Map(
    tables.map((table) => [
      tableKey(table.after.identity),
      new Map(
        table.changes.flatMap((change) =>
          change._tag === "ColumnRenamed" ? [[change.before.key, change.after.key] as const] : [],
        ),
      ),
    ]),
  ),
  tables: new Map(
    tables
      .filter((table) => table.before.name !== table.after.name)
      .map((table) => [tableKey(table.before.identity), table.after.name]),
  ),
});

const unsupportedAlteration = (
  table: TableIdentity,
  what: string,
  column?: string,
): MigrationDiagnostic => ({
  code: "UnsupportedAlteration",
  ...(column === undefined ? {} : { column }),
  message: `Table ${relationLabel(table)} ${what}, which MySQL lowering does not support yet (ADR 0010 slices 3 and 4); keep it unchanged`,
  table,
});

/**
 * The physical constraints of `before` as the server holds them after the migration's renames:
 * renamed columns in keys, renamed referenced tables and columns, and `CHECK` and foreign-key
 * names rewritten by `RENAME TABLE` (ADR 0010 fact 6).
 */
const renamedConstraints = (table: AlteredTable, renames: Renames): readonly Constraint[] => {
  const own = renames.columns.get(tableKey(table.after.identity)) ?? new Map<string, string>();
  const column = (key: SchemaValue) => own.get(String(key)) ?? key;
  return physicalTable(table.before)
    .constraints.map((item): Constraint => {
      const properties = item.properties;
      const name = renamedConstraintName(
        String(properties["name"]),
        table.before.name,
        table.after.name,
      );
      if (item.kind === "PrimaryKey") {
        const parts = Array.isArray(properties["parts"]) ? properties["parts"] : [];
        return {
          kind: item.kind,
          properties: {
            ...properties,
            parts: parts.map((part) =>
              isRecord(part) && typeof part["column"] === "string"
                ? ({ ...part, column: column(part["column"]) } as Properties)
                : part,
            ),
          },
        };
      }
      if (item.kind !== "ForeignKey") {
        return { kind: item.kind, properties: { ...properties, name } };
      }
      const target = tableKey(foreignKeyTarget(item));
      const referenced = renames.columns.get(
        tableKey({
          ...foreignKeyTarget(item),
          name: renames.tables.get(target) ?? String(properties["table"]),
        }),
      );
      const names = (value: SchemaValue, map?: ReadonlyMap<string, string>) =>
        Array.isArray(value) ? value.map((key) => map?.get(String(key)) ?? key) : value;
      return {
        kind: item.kind,
        properties: {
          ...properties,
          columns: names(properties["columns"]!, own),
          name,
          referencedColumns: names(properties["referencedColumns"]!, referenced),
          table: renames.tables.get(target) ?? properties["table"]!,
        },
      };
    })
    .toSorted((left, right) =>
      String(left.properties["name"]) < String(right.properties["name"]) ? -1 : 1,
    );
};

/**
 * The diagnostics of an altered or renamed table: `UnsupportedAlteration` for the parts later
 * slices lower, `UnsupportedTableOption`, `UnresolvedCharset`, `UnsupportedGeneratedChange` and
 * `DanglingColumnReference`.
 */
export const alterationDiagnostics = (
  table: AlteredTable,
  renames: Renames,
  after: DatabaseSchema,
): readonly MigrationDiagnostic[] => {
  const identity = table.after.identity;
  const label = relationLabel(identity);
  const diagnostics: MigrationDiagnostic[] = [];
  for (const change of table.changes) {
    if (change._tag !== "TableOptionsChanged") {
      continue;
    }
    for (const key of Object.keys(change.after ?? {}).filter((item) => !charsetKeys.has(item))) {
      diagnostics.push({
        code: "UnsupportedTableOption",
        message: `Table ${label} has option ${key}, which MySQL lowering does not support (only ${charsetOption} and ${collationOption}); remove the option`,
        table: identity,
      });
    }
    if (hasPair(change.before) && !hasPair(change.after)) {
      diagnostics.push({
        code: "UnresolvedCharset",
        message: `Table ${label} loses its CHARACTER SET and COLLATE, and its database's default is not known statically; declare CHARACTER SET and COLLATE explicitly`,
        table: identity,
      });
    }
  }
  const live = renamedConstraints(table, renames);
  if (
    !schemaValueEqual(
      live as unknown as SchemaValue,
      physicalTable(table.after).constraints as unknown as SchemaValue,
    )
  ) {
    diagnostics.push(
      unsupportedAlteration(
        identity,
        "changes its CHECK, foreign-key or primary-key constraints or their names",
      ),
    );
  }
  // Foreign-key columns on either side: retyping them needs phases 4 and 9.
  const keyColumns = new Set(
    after.tables.flatMap((other) =>
      other.constraints.flatMap((item) => {
        if (item.kind !== "ForeignKey") {
          return [];
        }
        const own =
          tableKey(other.identity) === tableKey(identity) &&
          Array.isArray(item.properties["columns"])
            ? item.properties["columns"]
            : [];
        const referenced =
          tableKey(foreignKeyTarget(item)) === tableKey(identity) &&
          Array.isArray(item.properties["referencedColumns"])
            ? item.properties["referencedColumns"]
            : [];
        return [...own, ...referenced].map(String);
      }),
    ),
  );
  for (const change of table.changes) {
    if (change._tag !== "ColumnChanged" && change._tag !== "ColumnRenamed") {
      continue;
    }
    const { after: column, before } = change;
    if (resolvedCharset(before) === true && resolvedCharset(column) === false) {
      diagnostics.push({
        code: "UnresolvedCharset",
        column: column.key,
        message: `Column ${column.name} of ${label} loses its CHARACTER SET and COLLATE, and the table's default is not known statically; declare CHARACTER SET and COLLATE explicitly`,
        table: identity,
      });
    }
    if (!schemaValueEqual(before.dataType, column.dataType) && keyColumns.has(column.key)) {
      diagnostics.push(
        unsupportedAlteration(
          identity,
          `changes the type of foreign-key column ${column.name}`,
          column.key,
        ),
      );
    }
    const from = storageOf(before);
    const to = storageOf(column);
    if (
      from !== to &&
      !(from === "STORED" && to === undefined) &&
      !(from === undefined && to === "STORED")
    ) {
      const describe = (storage: string | undefined) => storage ?? "plain";
      diagnostics.push({
        code: "UnsupportedGeneratedChange",
        column: column.key,
        message: `Column ${column.name} of ${label} changes from ${describe(from)} to ${describe(to)}, which MySQL cannot alter in place (only STORED ↔ plain and expression changes); drop the column and add a new one`,
        table: identity,
      });
    }
  }
  // References the `after` table cannot satisfy.
  const columns = new Set(table.after.columns.map((column) => column.key));
  const dangling = (owner: string, value: unknown) => {
    for (const name of expressionColumns(value)) {
      if (!columns.has(name)) {
        diagnostics.push({
          code: "DanglingColumnReference",
          column: name,
          message: `${owner} of ${label} reads column ${name}, which the table no longer has; update or drop the ${owner.split(" ")[0]!.toLowerCase()} in the desired schema`,
          table: identity,
        });
      }
    }
  };
  for (const column of table.after.columns) {
    for (const item of column.constraints) {
      if (item.kind === "Check") {
        dangling(`CHECK of column ${column.name}`, item.properties["expression"]);
      } else if (item.kind === "Generated") {
        dangling(`Generated column ${column.name}`, item.properties["expression"]);
      }
    }
  }
  for (const item of table.after.constraints) {
    if (item.kind === "Check") {
      dangling("CHECK", item.properties["expression"]);
    }
  }
  for (const index of table.after.indexes ?? []) {
    for (const term of index.terms) {
      if (isRecord(term) && typeof term["column"] === "string" && !columns.has(term["column"])) {
        dangling(`Index ${index.name}`, { _tag: "ColumnReference", column: term["column"] });
      } else if (isRecord(term)) {
        dangling(`Index ${index.name}`, term["expression"]);
      }
    }
  }
  return diagnostics;
};

// ---------------------------------------------------------------------------
// Actions.

/**
 * The phase-7 actions and warnings of an altered or renamed table whose diagnostics are empty,
 * in the order `alterStatement` keeps:
 *
 * - removed columns are dropped, with `ColumnDataLoss`;
 * - renamed columns are renamed; one that also changes or moves is a `ChangeColumn`, since
 *   `MODIFY` cannot name it in the renaming statement;
 * - added columns take `FIRST` or `AFTER` their predecessor in the `after` table, in `after`
 *   order;
 * - changed columns are modified with their full `after` definition, or get `SetDefault` /
 *   `DropDefault` when only a literal or expression default changed; columns whose predecessor
 *   still differs move with `FIRST` or `AFTER`, in `after` order. A generated column that reads
 *   a renamed column changes with it, so it is modified in the same statement;
 * - indexes follow the physical sets (supporting indexes included), with `before` columns
 *   renamed: an equal definition under a new name is a `RenameIndex`, a changed one is dropped
 *   and added;
 * - a changed table charset pair is a `DefaultCharset`, last in the statement. Columns that
 *   inherit it arrive as changed columns, so their `MODIFY` writes the new pair explicitly;
 *   `CONVERT TO CHARACTER SET` is never written (ADR 0010 fact 9).
 */
export const alterActions = (
  table: AlteredTable,
): Effect.Effect<
  { readonly actions: readonly AlterAction[]; readonly warnings: readonly MigrationWarning[] },
  EncodeError
> =>
  Effect.gen(function* () {
    const { after, before, changes } = table;
    const identity = after.identity;
    const label = relationLabel(identity);
    const actions: AlterAction[] = [];
    const warnings: MigrationWarning[] = [];
    const warn = (code: MigrationWarning["code"], column: string, message: string) =>
      warnings.push({ code, column, message, table: identity });

    const renamedFrom = new Map<string, DatabaseColumn>();
    const renamedTo = new Map<string, string>();
    const removed = new Set<string>();
    const added = new Set<string>();
    for (const change of changes) {
      if (change._tag === "ColumnRenamed") {
        renamedFrom.set(change.after.key, change.before);
        renamedTo.set(change.before.key, change.after.key);
      } else if (change._tag === "ColumnRemoved") {
        removed.add(change.column.key);
      } else if (change._tag === "ColumnAdded") {
        added.add(change.column.key);
      }
    }

    // Columns dropped, in `before` order.
    for (const column of before.columns) {
      if (removed.has(column.key)) {
        actions.push({ _tag: "DropColumn", column: column.name });
        warn(
          "ColumnDataLoss",
          column.name,
          `Dropping column ${column.name} of ${label} removes its data.`,
        );
      }
    }

    // The column order as the statement changes it, by `after` key.
    const order = before.columns
      .filter((column) => !removed.has(column.key))
      .map((column) => renamedTo.get(column.key) ?? column.key);
    const position = (index: number): ColumnPosition =>
      index === 0 ? { first: true } : { after: after.columns[index - 1]!.name };
    const place = (key: string, index: number) => {
      const current = order.indexOf(key);
      if (current >= 0) {
        order.splice(current, 1);
      }
      order.splice(index === 0 ? 0 : order.indexOf(after.columns[index - 1]!.key) + 1, 0, key);
    };

    // Columns added, in `after` order, each after a column that exists by then.
    for (const [index, column] of after.columns.entries()) {
      if (added.has(column.key)) {
        actions.push({
          _tag: "AddColumn",
          column: yield* definitionOf(column),
          position: position(index),
        });
        place(column.key, index);
      }
    }

    // Columns renamed, changed and moved, in `after` order.
    const beforeColumns = new Map(before.columns.map((column) => [column.key, column]));
    for (const [index, column] of after.columns.entries()) {
      if (added.has(column.key)) {
        continue;
      }
      const source = renamedFrom.get(column.key) ?? beforeColumns.get(column.key)!;
      const current = order.indexOf(column.key);
      const moves =
        index === 0 ? current !== 0 : order[current - 1] !== after.columns[index - 1]!.key;
      if (moves) {
        place(column.key, index);
      }
      const at = moves ? { position: position(index) } : {};
      const definition = yield* definitionOf(column);
      const previous = { ...(yield* definitionOf(source)), name: column.name };
      const changed = !schemaValueEqual(
        definition as unknown as SchemaValue,
        previous as unknown as SchemaValue,
      );
      if (renamedFrom.has(column.key)) {
        actions.push(
          changed || moves
            ? { _tag: "ChangeColumn", column: definition, name: source.name, ...at }
            : { _tag: "RenameColumn", name: source.name, target: column.name },
        );
      } else if (changed || moves) {
        const fallback = definition.attributes.find((attribute) => attribute._tag === "Default");
        const onlyDefault =
          !moves &&
          schemaValueEqual(
            withoutDefault(definition) as unknown as SchemaValue,
            withoutDefault(previous) as unknown as SchemaValue,
          ) &&
          (fallback === undefined || !("now" in fallback));
        actions.push(
          !onlyDefault
            ? { _tag: "ModifyColumn", column: definition, ...at }
            : fallback === undefined
              ? { _tag: "DropDefault", column: column.name }
              : { _tag: "SetDefault", column: column.name, value: fallback },
        );
      }
      if (!changed) {
        continue;
      }
      if (!widens(source.dataType, column.dataType)) {
        warn(
          "TypeConversion",
          column.name,
          `Changing the type of column ${column.name} of ${label} converts its values; the statement fails if a value does not fit.`,
        );
      }
      if (!hasAttribute(previous, "NotNull") && hasAttribute(definition, "NotNull")) {
        warn(
          "RowsMayFail",
          column.name,
          `Column ${column.name} of ${label} becomes NOT NULL; the statement fails if a row holds NULL.`,
        );
      }
      if (!hasAttribute(previous, "AutoIncrement") && hasAttribute(definition, "AutoIncrement")) {
        warn(
          "AutoIncrementValues",
          column.name,
          `Column ${column.name} of ${label} becomes AUTO_INCREMENT; MySQL replaces its 0 and NULL values with generated ones.`,
        );
      }
    }

    // Indexes, through the physical sets.
    const renameTerm = (term: SchemaValue): SchemaValue =>
      isRecord(term) && typeof term["column"] === "string"
        ? ({ ...term, column: renamedTo.get(term["column"]) ?? term["column"] } as Properties)
        : term;
    const live = physicalTable(before).indexes.map((index) => ({
      ...index,
      terms: index.terms.map(renameTerm),
    }));
    const desired = physicalTable(after).indexes;
    const same = (left: DatabaseIndex, right: DatabaseIndex) =>
      left.unique === right.unique && schemaValueEqual(left.terms, right.terms);
    const liveNames = new Map(live.map((index) => [foldKey(index.name), index]));
    const desiredNames = new Map(desired.map((index) => [foldKey(index.name), index]));
    const drops = live.filter((index) => {
      const target = desiredNames.get(foldKey(index.name));
      return target === undefined || !same(index, target);
    });
    const adds = desired.filter((index) => {
      const source = liveNames.get(foldKey(index.name));
      return source === undefined || !same(source, index);
    });
    for (const index of drops) {
      const target = desiredNames.has(foldKey(index.name))
        ? undefined
        : adds.find((item) => !liveNames.has(foldKey(item.name)) && same(index, item));
      if (target === undefined) {
        actions.push({ _tag: "DropIndex", name: index.name });
      } else {
        adds.splice(adds.indexOf(target), 1);
        actions.push({ _tag: "RenameIndex", name: index.name, target: target.name });
      }
    }
    for (const index of adds) {
      actions.push({ _tag: "AddIndex", element: yield* indexSyntax(label, index) });
    }

    // The default charset, never `CONVERT TO`: the inheriting columns are modified above.
    for (const change of changes) {
      if (change._tag === "TableOptionsChanged") {
        const pair = yield* optionsPair(`Table ${label}`, change.after);
        const previous = yield* optionsPair(`Table ${label}`, change.before);
        if (
          pair !== undefined &&
          (pair.charset !== previous?.charset || pair.collation !== previous.collation)
        ) {
          actions.push({ _tag: "DefaultCharset", ...pair });
        }
      }
    }
    return { actions, warnings };
  });
