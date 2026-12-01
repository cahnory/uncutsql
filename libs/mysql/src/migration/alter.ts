import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseTable,
  SchemaValue,
  TableAlteration,
  TableIdentity,
} from "@uncutsql/core";

import type {
  ColumnAttribute,
  ColumnDefinition,
  PrimaryKeyElement,
} from "../codecs/create-table/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { charsetTypes } from "../codecs/type-name.ts";
import type { TypeNameKey } from "../codecs/type-name.ts";
import { indexSyntax, tableConstraintSyntax } from "../model/constraints.ts";
import {
  charsetOption,
  collationOption,
  relationIdentity,
  relationLabel,
} from "../model/identity.ts";
import { foldKey } from "../model/names.ts";
import { columnSyntax, optionsPair } from "../model/tables.ts";
import { physicalTableOf } from "./canonical.ts";
import type {
  AlterAction,
  ColumnPosition,
  MigrationDiagnostic,
  MigrationWarning,
  PlannedStatement,
} from "./plan.ts";
import type { LoweringRules } from "./profile.ts";

/*
 * Table alterations of ADR 0010 Decision 1: renames, columns, indexes, charsets and the physical
 * constraint set (primary key, CHECKs and foreign keys). Foreign keys are dropped and added in
 * phases 4 and 9 by `lower.ts`; everything else is one phase-7 statement per table.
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
const definitionOf = (
  rules: LoweringRules,
  column: DatabaseColumn,
): Effect.Effect<ColumnDefinition, EncodeError> =>
  Effect.map(columnSyntax(column, rules.model.charsets), (definition) => ({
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

// ---------------------------------------------------------------------------
// The physical constraint set (ADR 0010 Decision 1).

/** A physical constraint of a `before` table as the server holds it after the renames. */
export interface LiveConstraint {
  /** The renamed constraint, with its post-`RENAME TABLE` name. */
  readonly constraint: Constraint;
  /** The post-rename name, which phase-7 statements use. */
  readonly name: string;
  /** The `before` name, which phase-4 statements use. */
  readonly original: string;
  /** The `before` physical constraint. */
  readonly source: Constraint;
}

export const constraintName = (item: Constraint): string => String(item.properties["name"]);

/** An expression with its column references renamed through `columns` (folded key → name). */
const renameColumns = (value: SchemaValue, columns: ReadonlyMap<string, string>): SchemaValue => {
  if (Array.isArray(value)) {
    return value.map((item) => renameColumns(item, columns));
  }
  if (!isRecord(value)) {
    return value;
  }
  const entries = Object.entries(value).map(([key, item]) => [
    key,
    renameColumns(item as SchemaValue, columns),
  ]);
  const result = Object.fromEntries(entries) as Properties;
  return result["_tag"] === "ColumnReference" &&
    typeof result["column"] === "string" &&
    columns.has(foldKey(result["column"]))
    ? { ...result, column: columns.get(foldKey(result["column"]))! }
    : result;
};

/**
 * The physical constraints of `before` as the server holds them after the migration's renames
 * (`after` is the same table in the `after` model): renamed columns in keys and `CHECK`
 * expressions, renamed referenced tables and columns, and `CHECK` and foreign-key names
 * rewritten by `RENAME TABLE` (the profile's rename rule; ADR 0010 fact 6 for MySQL).
 */
export const liveConstraints = (
  rules: LoweringRules,
  before: DatabaseTable,
  after: DatabaseTable,
  renames: Renames,
): readonly LiveConstraint[] => {
  const own = renames.columns.get(tableKey(after.identity)) ?? new Map<string, string>();
  const column = (key: SchemaValue) => own.get(String(key)) ?? key;
  const afterNames = new Map(after.columns.map((item) => [item.key, item.name]));
  const expressionNames = new Map(
    [...own].map(([from, to]) => [from, afterNames.get(to) ?? to] as const),
  );
  return physicalTableOf(rules, before).constraints.map((item): LiveConstraint => {
    const properties = item.properties;
    const original = constraintName(item);
    const name = rules.renameRule(original, before.name, after.name);
    const live = (constraint: Constraint): LiveConstraint => ({
      constraint,
      name,
      original,
      source: item,
    });
    if (item.kind === "PrimaryKey") {
      const parts = Array.isArray(properties["parts"]) ? properties["parts"] : [];
      return live({
        kind: item.kind,
        properties: {
          ...properties,
          parts: parts.map((part) =>
            isRecord(part) && typeof part["column"] === "string"
              ? ({ ...part, column: column(part["column"]) } as Properties)
              : part,
          ),
        },
      });
    }
    if (item.kind !== "ForeignKey") {
      return live({
        kind: item.kind,
        properties: {
          ...properties,
          expression: renameColumns(properties["expression"]!, expressionNames),
          name,
        },
      });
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
    return live({
      kind: item.kind,
      properties: {
        ...properties,
        columns: names(properties["columns"]!, own),
        name,
        referencedColumns: names(properties["referencedColumns"]!, referenced),
        table: renames.tables.get(target) ?? properties["table"]!,
      },
    });
  });
};

/** Whether two physical constraints have the same kind and definition, names aside. */
const sameDefinition = (left: Constraint, right: Constraint): boolean => {
  const { name: _left, ...from } = left.properties;
  const { name: _right, ...to } = right.properties;
  return left.kind === right.kind && schemaValueEqual(from, to);
};

/** The constraint changes of one table: what to drop, what to add, and what is recreated. */
export interface ConstraintDiff {
  /** `after` physical constraints to add. */
  readonly adds: readonly Constraint[];
  readonly drops: readonly LiveConstraint[];
  /** Constraints added under a new name with a dropped one's definition (`ConstraintRecreated`). */
  readonly recreated: readonly { readonly from: LiveConstraint; readonly to: Constraint }[];
}

/**
 * The physical constraint diff of an altered or renamed table. Entries are matched by name
 * (ASCII letters folded) after the renames, and compared by definition after rewriting column
 * references. An equal pair is kept, except a `CHECK` that reads a renamed column, which MySQL
 * cannot rename under it (fact 6); any other matched pair, and every unmatched entry, is dropped
 * or added. An added `CHECK` or foreign key with a dropped one's definition under another name is
 * a recreation: renumbered derived names, and names `RENAME TABLE` rewrote that `after` spells
 * otherwise (the naming invariant).
 */
export const constraintDiff = (
  rules: LoweringRules,
  table: AlteredTable,
  renames: Renames,
): ConstraintDiff => {
  const live = liveConstraints(rules, table.before, table.after, renames);
  const desired = physicalTableOf(rules, table.after).constraints;
  const renamed = new Set(
    table.changes.flatMap((change) => (change._tag === "ColumnRenamed" ? [change.before.key] : [])),
  );
  const readsRenamed = (entry: LiveConstraint) =>
    entry.source.kind === "Check" &&
    [...expressionColumns(entry.source.properties["expression"])].some((key) => renamed.has(key));
  const liveNames = new Map(live.map((entry) => [foldKey(entry.name), entry]));
  const desiredNames = new Map(desired.map((item) => [foldKey(constraintName(item)), item]));
  const drops = live.filter((entry) => {
    const target = desiredNames.get(foldKey(entry.name));
    return target === undefined || !sameDefinition(entry.constraint, target) || readsRenamed(entry);
  });
  const adds = desired.filter((item) => {
    const source = liveNames.get(foldKey(constraintName(item)));
    return source === undefined || !sameDefinition(source.constraint, item) || readsRenamed(source);
  });
  const recreated = adds.flatMap((to) => {
    const from = drops.find(
      (entry) =>
        foldKey(entry.name) !== foldKey(constraintName(to)) && sameDefinition(entry.constraint, to),
    );
    return from === undefined ? [] : [{ from, to }];
  });
  return { adds, drops, recreated };
};

/** The leading column keys of an index's terms, up to its first expression term. */
const leadingColumns = (terms: readonly SchemaValue[]): readonly string[] => {
  const columns: string[] = [];
  for (const term of terms) {
    if (!isRecord(term) || typeof term["column"] !== "string") {
      break;
    }
    columns.push(term["column"]);
  }
  return columns;
};

/** The index diff of an altered table through the physical sets, with `before` columns renamed. */
const indexDiff = (
  rules: LoweringRules,
  table: AlteredTable,
): {
  readonly adds: readonly DatabaseIndex[];
  readonly drops: readonly DatabaseIndex[];
  readonly renamed: readonly (readonly [DatabaseIndex, DatabaseIndex])[];
} => {
  const renamedTo = columnRenames(table);
  const renameTerm = (term: SchemaValue): SchemaValue =>
    isRecord(term) && typeof term["column"] === "string"
      ? ({ ...term, column: renamedTo.get(term["column"]) ?? term["column"] } as Properties)
      : term;
  const live = physicalTableOf(rules, table.before).indexes.map((index) => ({
    ...index,
    terms: index.terms.map(renameTerm),
  }));
  const desired = physicalTableOf(rules, table.after).indexes;
  const same = (left: DatabaseIndex, right: DatabaseIndex) =>
    left.unique === right.unique &&
    schemaValueEqual(left.terms, right.terms) &&
    schemaValueEqual(left.options ?? {}, right.options ?? {});
  const liveNames = new Map(live.map((index) => [foldKey(index.name), index]));
  const desiredNames = new Map(desired.map((index) => [foldKey(index.name), index]));
  const changed = live.filter((index) => {
    const target = desiredNames.get(foldKey(index.name));
    return target === undefined || !same(index, target);
  });
  const adds = desired.filter((index) => {
    const source = liveNames.get(foldKey(index.name));
    return source === undefined || !same(source, index);
  });
  const drops: DatabaseIndex[] = [];
  const renamed: (readonly [DatabaseIndex, DatabaseIndex])[] = [];
  for (const index of changed) {
    const target = desiredNames.has(foldKey(index.name))
      ? undefined
      : adds.find((item) => !liveNames.has(foldKey(item.name)) && same(index, item));
    if (target === undefined) {
      drops.push(index);
    } else {
      adds.splice(adds.indexOf(target), 1);
      renamed.push([index, target]);
    }
  }
  return { adds, drops, renamed };
};

/** `before` column key → `after` column key of the table's renamed columns. */
const columnRenames = (table: AlteredTable): ReadonlyMap<string, string> =>
  new Map(
    table.changes.flatMap((change) =>
      change._tag === "ColumnRenamed" ? [[change.before.key, change.after.key] as const] : [],
    ),
  );

/**
 * The keys phase 7 drops from an altered table (dropped or changed indexes, supporting ones
 * included, and a dropped or changed primary key), as their leading column keys after the
 * renames. A foreign key that references one of them is dropped in phase 4 and re-added in
 * phase 9.
 */
export const keysDroppedBy = (
  rules: LoweringRules,
  table: AlteredTable,
  migrationRenames: Renames,
): readonly (readonly string[])[] => [
  ...indexDiff(rules, table).drops.map((index) => leadingColumns(index.terms)),
  ...constraintDiff(rules, table, migrationRenames)
    .drops.filter((entry) => entry.constraint.kind === "PrimaryKey")
    .map((entry) => {
      const parts = entry.constraint.properties["parts"];
      return leadingColumns(Array.isArray(parts) ? parts : []);
    }),
];

/**
 * The diagnostics of an altered or renamed table: `UnsupportedTableOption`, `UnresolvedCharset`,
 * `UnsupportedGeneratedChange` and `DanglingColumnReference`.
 */
export const alterationDiagnostics = (table: AlteredTable): readonly MigrationDiagnostic[] => {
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
        message: `Table ${label} has option ${key}, which the subset's lowering does not support (only ${charsetOption} and ${collationOption}); remove the option`,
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
        message: `Column ${column.name} of ${label} changes from ${describe(from)} to ${describe(to)}, which the server cannot alter in place (only STORED ↔ plain and expression changes); drop the column and add a new one`,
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
 *   and added; an unchanged index named in `rebuilt` (folded) is dropped and added as well;
 * - the primary key and `CHECK`s follow `constraintDiff`: dropped and added in this statement,
 *   with `ConstraintRecreated` for every recreation (foreign keys included);
 * - a changed table charset pair is a `DefaultCharset`, last in the statement. Columns that
 *   inherit it arrive as changed columns, so their `MODIFY` writes the new pair explicitly;
 *   `CONVERT TO CHARACTER SET` is never written (ADR 0010 fact 9).
 */
export const alterActions = (
  rules: LoweringRules,
  table: AlteredTable,
  migrationRenames: Renames,
  rebuilt: ReadonlySet<string> = new Set(),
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
          column: yield* definitionOf(rules, column),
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
      const definition = yield* definitionOf(rules, column);
      const previous = { ...(yield* definitionOf(rules, source)), name: column.name };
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
          `Column ${column.name} of ${label} becomes AUTO_INCREMENT; the server replaces its 0 and NULL values with generated ones.`,
        );
      }
    }

    // Indexes, through the physical sets.
    const indexes = indexDiff(rules, table);
    for (const index of indexes.drops) {
      actions.push({ _tag: "DropIndex", name: index.name });
    }
    for (const [from, to] of indexes.renamed) {
      actions.push({ _tag: "RenameIndex", name: from.name, target: to.name });
    }
    for (const index of indexes.adds) {
      actions.push({
        _tag: "AddIndex",
        element: yield* indexSyntax(label, index, rules.model.indexTypes),
      });
    }
    // Unchanged supporting indexes of the foreign keys phase 9 adds are rebuilt as explicit
    // indexes: one the server generated for a foreign key would be renamed after the new
    // constraint when phase 9 adds it.
    const touched = new Set(
      [...indexes.drops, ...indexes.adds, ...indexes.renamed.flat()].map((index) =>
        foldKey(index.name),
      ),
    );
    for (const index of physicalTableOf(rules, after).indexes) {
      const name = foldKey(index.name);
      if (rebuilt.has(name) && !touched.has(name)) {
        actions.push(
          { _tag: "DropIndex", name: index.name },
          { _tag: "AddIndex", element: yield* indexSyntax(label, index, rules.model.indexTypes) },
        );
      }
    }

    // The primary key and CHECKs; foreign keys belong to phases 4 and 9.
    const constraints = constraintDiff(rules, table, migrationRenames);
    for (const entry of constraints.drops) {
      if (entry.constraint.kind === "PrimaryKey") {
        actions.push({ _tag: "DropPrimaryKey" });
      } else if (entry.constraint.kind === "Check") {
        actions.push({ _tag: "DropCheck", name: entry.name });
      }
    }
    for (const item of constraints.adds) {
      if (item.kind === "PrimaryKey") {
        const source = after.constraints.find((entry) => entry.kind === "PrimaryKey")!;
        const element = (yield* tableConstraintSyntax(label, source)) as PrimaryKeyElement;
        actions.push({ _tag: "AddPrimaryKey", keyParts: element.keyParts });
      } else if (item.kind === "Check") {
        actions.push({
          _tag: "AddCheck",
          element: {
            _tag: "Check",
            constraint: constraintName(item),
            expression: item.properties["expression"] as unknown as Expression,
          },
        });
      }
    }
    for (const { from, to } of constraints.recreated) {
      warnings.push({
        code: "ConstraintRecreated",
        message: `${to.kind === "Check" ? "CHECK" : "Foreign key"} ${from.name} of ${label} is recreated as ${constraintName(to)}, since the server cannot rename a constraint; its rows are checked again.`,
        table: identity,
      });
    }

    // The default charset, never `CONVERT TO`: the inheriting columns are modified above.
    for (const change of changes) {
      if (change._tag === "TableOptionsChanged") {
        const pair = yield* optionsPair(`Table ${label}`, change.after, rules.model.charsets);
        const previous = yield* optionsPair(`Table ${label}`, change.before, rules.model.charsets);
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
