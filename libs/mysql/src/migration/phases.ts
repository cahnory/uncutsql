// The expand, fill and contract layout of a migration with a `migrate` answer (ADR 0047 Decisions 2
// and 3, ADR 0065 Decision 8) or with carried statements (ADR 0050 Decision 1): the schema that
// expand leaves and the two ordinary migrations around it. Nothing here applies to another
// migration.

import {
  migratedOf as coreMigratedOf,
  fillSubjects,
  placeViews,
  relaxedConstraints,
  schemaValueEqual,
  tableKey,
  temporaryName,
} from "@uncutsql/core";
import type {
  DatabaseColumn,
  DatabaseMigration,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  Migrated,
  MigrationProcedure,
  SchemaValue,
  TableAlteration,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { mapColumnReferences } from "../model/column-references.ts";
import { expressionColumns } from "../model/constraints.ts";
import { relationIdentity, relationLabel } from "../model/identity.ts";
import { foldKey } from "../model/names.ts";
import { queryRelations } from "../model/views.ts";
import { liveConstraints } from "./alter.ts";
import type { Renames } from "./alter.ts";
import { physicalTableOf } from "./canonical.ts";
import { maxNameLength } from "./names.ts";
import type { MigrationDiagnostic, MigrationWarning } from "./plan.ts";
import type { LoweringRules } from "./profile.ts";

export const migratedOf = (migration: DatabaseMigration): Migrated | undefined =>
  coreMigratedOf(migration, { column: foldKey, table: tableKey });

/** The relations a view reads; a malformed query reads nothing and is refused by its encoder. */
export const viewReads = (view: DatabaseView): readonly TableIdentity[] => {
  try {
    return queryRelations(view.query as never);
  } catch {
    return [];
  }
};

/** The keys of the views that read each relation, by relation key. */
export const viewReaders = (
  views: ReadonlyMap<string, DatabaseView>,
): ReadonlyMap<string, readonly string[]> => {
  const readers = new Map<string, string[]>();
  for (const [key, view] of views) {
    for (const target of viewReads(view)) {
      const targetKey = tableKey(target);
      readers.set(targetKey, [...(readers.get(targetKey) ?? []), key]);
    }
  }
  return readers;
};

/**
 * The views a change affects: those of `seed`, the readers of a relation of `changed`, and the
 * readers of those, directly or through a view.
 */
export const affectedViews = (
  readers: ReadonlyMap<string, readonly string[]>,
  changed: ReadonlySet<string>,
  seed: Iterable<string> = [],
): ReadonlySet<string> => {
  const affected = new Set(seed);
  for (const key of changed) {
    for (const reader of readers.get(key) ?? []) {
      affected.add(reader);
    }
  }
  // A Set visits the members added while iterating it.
  for (const key of affected) {
    for (const reader of readers.get(key) ?? []) {
      affected.add(reader);
    }
  }
  return affected;
};

const hasAutoIncrement = (column: DatabaseColumn): boolean =>
  column.constraints.some((item) => item.kind === "AutoIncrement");

/**
 * The counter warnings: one per table that a down re-creates with an `AUTO_INCREMENT` column, and
 * one per `AUTO_INCREMENT` column that the layout adds again, a migrated retype or a column a down
 * re-creates.
 */
const counterWarnings = (
  { down, procedures }: DatabaseMigration,
  migrated: Migrated,
): readonly MigrationWarning[] => {
  const warning = (table: TableIdentity, column?: string): MigrationWarning => ({
    code: "AutoIncrementValues",
    ...(column === undefined ? {} : { column }),
    message: `The AUTO_INCREMENT counter of ${relationLabel(table)} restarts after its highest value; a value that a deleted row had may be used again.`,
    table,
  });
  return procedures.flatMap((procedure) => {
    if (procedure._tag === "CreateTable") {
      return down !== undefined && procedure.table.columns.some(hasAutoIncrement)
        ? [warning(procedure.table.identity)]
        : [];
    }
    if (procedure._tag !== "AlterTable" && procedure._tag !== "RenameTable") {
      return [];
    }
    const carried = migrated.columns.get(tableKey(procedure.before.identity));
    return procedure.changes.flatMap((change) => {
      const column =
        change._tag === "ColumnAdded"
          ? down && change.column
          : (change._tag === "ColumnChanged" || change._tag === "ColumnRenamed") &&
              carried?.has(change.before.key)
            ? change.after
            : undefined;
      return column && hasAutoIncrement(column)
        ? [warning(procedure.after.identity, column.name)]
        : [];
    });
  });
};

/** What expand does to the columns of a kept table. */
interface ColumnPlan {
  /** The target columns expand adds, relaxed. */
  readonly added: ReadonlySet<string>;
  /** Source column key → the name expand gives it, when it renames it. */
  readonly names: ReadonlyMap<string, string>;
  /** The target keys of the columns that replace a carried one, which the fill writes. */
  readonly replacements: ReadonlySet<string>;
  /** The source keys of the columns renamed to a temporary name. */
  readonly temporary: ReadonlySet<string>;
}

interface KeptTable {
  readonly after: DatabaseTable;
  readonly before: DatabaseTable;
  readonly changes: readonly TableAlteration[];
}

/**
 * The column renames and additions of expand. A migrated column whose name the target reuses takes
 * its temporary name; a kept column takes its new name.
 */
const columnPlan = (
  { after, before, changes }: KeptTable,
  carried: ReadonlySet<string>,
  diagnostics: MigrationDiagnostic[],
): ColumnPlan => {
  const table = after.identity;
  const label = relationLabel(before.identity);
  const removed = new Set<string>();
  const renamed = new Map<string, DatabaseColumn>();
  for (const change of changes) {
    if (change._tag === "ColumnRemoved") {
      removed.add(change.column.key);
    } else if (change._tag === "ColumnRenamed") {
      renamed.set(change.before.key, change.after);
    }
  }
  const targets = new Set(after.columns.map(({ key }) => key));
  const names = new Map<string, string>();
  const temporary = new Set<string>();
  /** The target keys that a column of `before` keeps. */
  const kept = new Set<string>();
  const replacements = new Set<string>();
  for (const column of before.columns) {
    if (carried.has(column.key)) {
      replacements.add(renamed.get(column.key)?.key ?? column.key);
      if (!targets.has(column.key)) {
        continue;
      }
      const name = temporaryName(column.name);
      const key = foldKey(name);
      const refuse = (code: "TemporaryNameCollision" | "TemporaryNameTooLong", reason: string) =>
        diagnostics.push({
          code,
          column: column.name,
          message: `Cannot rename column ${label}.${column.name} out of the way to ${JSON.stringify(name)}: ${reason}`,
          table,
        });
      if ([...name].length > maxNameLength) {
        refuse(
          "TemporaryNameTooLong",
          `the name is longer than MySQL's ${maxNameLength} characters; rename the object in an earlier migration`,
        );
      } else if (targets.has(key) || before.columns.some((item) => item.key === key)) {
        refuse(
          "TemporaryNameCollision",
          "that name already exists; rename or drop its object first",
        );
      }
      names.set(column.key, name);
      temporary.add(column.key);
    } else if (!removed.has(column.key)) {
      const target = renamed.get(column.key);
      kept.add(target?.key ?? column.key);
      if (target !== undefined) {
        names.set(column.key, target.name);
      }
    }
  }
  const added = new Set(after.columns.flatMap(({ key }) => (kept.has(key) ? [] : [key])));
  return { added, names, replacements, temporary };
};

/** The columns expand adds to a kept table that the fill does not write. */
const unwritten = (
  { after, plan }: KeptTable & { readonly plan: ColumnPlan },
  recreated: Migrated["recreated"],
): ReadonlySet<string> => {
  const table = tableKey(after.identity);
  const written = new Set(plan.replacements);
  for (const subject of recreated) {
    if (!("enum" in subject) && subject.column !== undefined && tableKey(subject.table) === table) {
      written.add(foldKey(subject.column));
    }
  }
  return new Set([...plan.added].filter((key) => !written.has(key)));
};

/** A column without the restrictions that the fill's data must satisfy afterwards. */
const relaxedColumn = (column: DatabaseColumn): DatabaseColumn => ({
  ...column,
  constraints: relaxedConstraints(
    column.constraints,
    ({ kind }) => kind,
    () => false,
    // The server accepts `AUTO_INCREMENT` only with a key, which `withAutoIncrement` decides.
  ).filter(({ kind }) => kind !== "AutoIncrement"),
});

/**
 * The key that `column` leads in `target` and that `expanded` can hold before the fill: the primary
 * key or an index. A primary key cannot exist beside another one or over a relaxed column, and an
 * index cannot exist while its name is held.
 */
const leadingKey = (
  rules: LoweringRules,
  expanded: DatabaseTable,
  target: DatabaseTable,
  column: DatabaseColumn,
): Pick<DatabaseTable, "constraints" | "indexes"> | undefined => {
  const leads = (part: SchemaValue | undefined) => isRecord(part) && part["column"] === column.key;
  const primary = target.constraints.find((item) => item.kind === "PrimaryKey");
  const parts = primary?.properties["parts"];
  if (
    primary !== undefined &&
    Array.isArray(parts) &&
    leads(parts[0]) &&
    !expanded.constraints.some((item) => item.kind === "PrimaryKey") &&
    parts.slice(1).every((part) => {
      const other = expanded.columns.find((item) => isRecord(part) && item.key === part["column"]);
      return other?.constraints.some((item) => item.kind === "NotNull");
    })
  ) {
    return { constraints: [...expanded.constraints, primary], indexes: expanded.indexes ?? [] };
  }
  const taken = new Set(
    physicalTableOf(rules, expanded).indexes.map((index) => foldKey(index.name)),
  );
  const index = physicalTableOf(rules, target).indexes.find(
    (item) => leads(item.terms[0]) && !taken.has(foldKey(item.name)),
  );
  return index === undefined
    ? undefined
    : { constraints: expanded.constraints, indexes: [...(expanded.indexes ?? []), index] };
};

/**
 * `expanded` with `AUTO_INCREMENT`, `NOT NULL` and a leading key on the column of `added` that
 * `target` numbers, unless the table already has an `AUTO_INCREMENT` column or the key cannot exist
 * yet; contract adds them then. `added` holds no column that the fill writes: the server would
 * number its rows before the fill.
 */
const withAutoIncrement = (
  rules: LoweringRules,
  expanded: DatabaseTable,
  target: DatabaseTable,
  added: ReadonlySet<string>,
): DatabaseTable => {
  const column = target.columns.find((item) => added.has(item.key) && hasAutoIncrement(item));
  if (column === undefined || expanded.columns.some(hasAutoIncrement)) {
    return expanded;
  }
  const key = leadingKey(rules, expanded, target, column);
  if (key === undefined) {
    return expanded;
  }
  const constraints = relaxedConstraints(
    column.constraints,
    ({ kind }) => kind,
    ({ kind }) => kind === "NotNull",
  );
  return {
    ...expanded,
    ...key,
    columns: expanded.columns.map((item) =>
      item.key === column.key ? { ...item, constraints } : item,
    ),
  };
};

/** A new table as expand creates it: relaxed columns, without any constraint or index. */
const relaxedTable = ({ indexes: _indexes, ...table }: DatabaseTable): DatabaseTable => ({
  ...table,
  columns: table.columns.map(relaxedColumn),
  constraints: [],
});

/**
 * A table of the previous schema as expand leaves it: its physical constraints and indexes, under
 * the names the server holds, with expand's renames applied, then the added columns where contract
 * leaves the target's order. A `CHECK` that reads a temporarily renamed column is left out.
 */
const expandedTable = (
  rules: LoweringRules,
  before: DatabaseTable,
  kept: (KeptTable & { readonly plan: ColumnPlan }) | undefined,
  renames: Renames,
): DatabaseTable => {
  const names = kept?.plan.names ?? new Map<string, string>();
  const rename = <A>(value: A): A =>
    mapColumnReferences(value, (reference) => {
      const column = names.get(foldKey(reference.column));
      return column === undefined ? reference : { ...reference, column };
    });
  const identity = kept?.after.identity ?? before.identity;
  const columns = before.columns.map((column): DatabaseColumn => {
    const name = names.get(column.key) ?? column.name;
    return {
      ...column,
      constraints: rename(column.constraints.filter((item) => item.kind !== "Check")),
      key: foldKey(name),
      name,
    };
  });
  const renamed: DatabaseTable = { ...before, columns, identity, name: identity.name };
  const temporary = kept?.plan.temporary;
  const constraints = liveConstraints(rules, before, renamed, renames).flatMap((entry) => {
    if (
      entry.source.kind === "Check" &&
      [...expressionColumns(entry.source.properties["expression"])].some((key) =>
        temporary?.has(key),
      )
    ) {
      return [];
    }
    if (entry.constraint.kind !== "PrimaryKey") {
      return [entry.constraint];
    }
    const { name: _name, ...properties } = entry.constraint.properties;
    return [{ kind: entry.constraint.kind, properties }];
  });
  const indexes = physicalTableOf(rules, before).indexes.map((index) => ({
    ...index,
    terms: index.terms.map((term): SchemaValue => {
      if (!isRecord(term) || typeof term["column"] !== "string") {
        return rename(term);
      }
      const name = names.get(term["column"]);
      return (name === undefined ? term : { ...term, column: foldKey(name) }) as SchemaValue;
    }),
  }));
  if (kept !== undefined) {
    const { columns: target } = kept.after;
    for (const [index, column] of target.entries()) {
      if (kept.plan.added.has(column.key)) {
        const previous = target[index - 1]?.key;
        const at = index === 0 ? 0 : columns.findIndex((item) => item.key === previous) + 1;
        columns.splice(at, 0, relaxedColumn(column));
      }
    }
  }
  return { ...renamed, constraints, indexes };
};

/**
 * A removed table under its temporary name, which frees its name for the target (ADR 0065
 * Decision 8, Precision j).
 */
const setAside = (
  rules: LoweringRules,
  table: DatabaseTable,
  existing: ReadonlySet<string>,
  diagnostics: MigrationDiagnostic[],
): DatabaseTable => {
  const name = temporaryName(table.name);
  const identity = relationIdentity(table.identity.schema, name);
  const refuse = (code: "TemporaryNameCollision" | "TemporaryNameTooLong", reason: string) =>
    diagnostics.push({
      code,
      message: `Cannot rename table ${relationLabel(table.identity)} out of the way to ${JSON.stringify(name)}: ${reason}`,
      table: table.identity,
    });
  const tooLong = (value: string) => [...value].length > maxNameLength;
  const derived = physicalTableOf(rules, table)
    .constraints.filter((item) => item.kind !== "PrimaryKey")
    .map((item) => rules.renameRule(String(item.properties["name"]), table.name, name))
    .find(tooLong);
  if (tooLong(name)) {
    refuse(
      "TemporaryNameTooLong",
      `the name is longer than MySQL's ${maxNameLength} characters; rename the object in an earlier migration`,
    );
  } else if (derived !== undefined) {
    refuse(
      "TemporaryNameTooLong",
      `the server renames its constraint to ${JSON.stringify(derived)}, longer than MySQL's ${maxNameLength} characters; rename the object in an earlier migration`,
    );
  } else if (existing.has(tableKey(identity))) {
    refuse("TemporaryNameCollision", "that name already exists; rename or drop its object first");
  }
  return { ...table, identity, name };
};

/**
 * The alteration from `before` to `after`, whose column keys `keys` maps. Lowering compares the two
 * tables' physical sets itself, so an unchanged table has an alteration without changes, and a
 * `CHECK`, which is part of them, changes no column.
 */
const withoutChecks = (column: DatabaseColumn): SchemaValue =>
  ({
    ...column,
    constraints: column.constraints.filter((item) => item.kind !== "Check"),
  }) as unknown as SchemaValue;

const alterationBetween = (
  before: DatabaseTable,
  after: DatabaseTable,
  keys: ReadonlyMap<string, string> = new Map(),
): MigrationProcedure => {
  const targets = new Map(after.columns.map((column) => [column.key, column]));
  const matched = new Set<string>();
  const changes: TableAlteration[] = [];
  for (const [position, column] of before.columns.entries()) {
    const key = keys.get(column.key) ?? column.key;
    const target = targets.get(key);
    if (target === undefined) {
      changes.push({ _tag: "ColumnRemoved", column, position });
      continue;
    }
    matched.add(key);
    if (key !== column.key) {
      changes.push({ _tag: "ColumnRenamed", after: target, before: column, fields: [] });
    } else if (!schemaValueEqual(withoutChecks(column), withoutChecks(target))) {
      changes.push({ _tag: "ColumnChanged", after: target, before: column, fields: [] });
    }
  }
  for (const [position, column] of after.columns.entries()) {
    if (!matched.has(column.key)) {
      changes.push({ _tag: "ColumnAdded", column, position });
    }
  }
  if (!schemaValueEqual(before.options, after.options)) {
    changes.push({ _tag: "TableOptionsChanged", after: after.options, before: before.options });
  }
  return {
    _tag: before.name === after.name ? "AlterTable" : "RenameTable",
    after,
    before,
    changes,
  };
};

/** One of the two ordinary migrations of the layout. */
export interface Run {
  readonly after: DatabaseSchema;
  readonly before: DatabaseSchema;
  readonly procedures: readonly MigrationProcedure[];
}

export interface Expansion {
  /** From the expanded schema to the target. */
  readonly contract: Run;
  readonly diagnostics: readonly MigrationDiagnostic[];
  /** From the previous schema to the expanded one. */
  readonly expand: Run;
  /** The names of the fill comment. */
  readonly recreated: readonly string[];
  /** The name expand gives a column of the previous schema, when it renames it. */
  readonly renamed: (table: TableIdentity, column: string) => string | undefined;
  readonly subjects: readonly string[];
  /**
   * The columns, by table key, that the fill writes and contract turns into `AUTO_INCREMENT`: each
   * is made `NOT NULL` first, so that the server numbers no row the fill left out.
   */
  readonly unfilled: ReadonlyMap<string, readonly DatabaseColumn[]>;
  readonly warnings: readonly MigrationWarning[];
}

export const expansionOf = (
  rules: LoweringRules,
  migration: DatabaseMigration,
  migrated: Migrated,
  before: DatabaseSchema,
  after: DatabaseSchema,
): Expansion => {
  const { procedures } = migration;
  const diagnostics: MigrationDiagnostic[] = [];
  const kept = new Map<string, KeptTable & { readonly plan: ColumnPlan }>();
  for (const procedure of procedures) {
    if (procedure._tag === "AlterTable" || procedure._tag === "RenameTable") {
      const key = tableKey(procedure.before.identity);
      kept.set(key, {
        ...procedure,
        plan: columnPlan(procedure, migrated.columns.get(key) ?? new Set(), diagnostics),
      });
    }
  }
  const relations = (model: DatabaseSchema) =>
    [...model.tables, ...(model.views ?? [])].map(({ identity }) => tableKey(identity));
  const reused = new Set(relations(after));
  const existing = new Set([...relations(before), ...reused]);
  // A removed table whose name the target reuses is set aside.
  for (const table of before.tables) {
    const key = tableKey(table.identity);
    if (migrated.tables.has(key) && reused.has(key)) {
      kept.set(key, {
        after: setAside(rules, table, existing, diagnostics),
        before: table,
        changes: [],
        plan: { added: new Set(), names: new Map(), replacements: new Set(), temporary: new Set() },
      });
    }
  }
  const renames: Renames = {
    columns: new Map(
      [...kept.values()].map(({ after: table, plan }) => [
        tableKey(table.identity),
        new Map([...plan.names].map(([from, to]) => [from, foldKey(to)])),
      ]),
    ),
    tables: new Map(
      [...kept]
        .filter(([, table]) => table.before.name !== table.after.name)
        .map(([key, table]) => [key, table.after.name]),
    ),
  };
  /** The columns expand adds, by expanded table key. */
  const added = new Map<string, ReadonlySet<string>>();
  const created = procedures.flatMap((procedure) => {
    if (procedure._tag !== "CreateTable") {
      return [];
    }
    const { table } = procedure;
    const columns = new Set(table.columns.map(({ key }) => key));
    added.set(tableKey(table.identity), columns);
    return [withAutoIncrement(rules, relaxedTable(table), table, columns)];
  });
  const previous = before.tables.map((table) => {
    const change = kept.get(tableKey(table.identity));
    let expanded = expandedTable(rules, table, change, renames);
    if (change !== undefined) {
      added.set(tableKey(expanded.identity), change.plan.added);
      const numberable = unwritten(change, migrated.recreated);
      expanded = withAutoIncrement(rules, expanded, change.after, numberable);
    }
    return {
      expanded,
      keys: change && renames.columns.get(tableKey(change.after.identity)),
      table,
    };
  });

  // Expand drops every view that reads a table it changes; MySQL does not carry a rename into one.
  const beforeViews = new Map((before.views ?? []).map((view) => [tableKey(view.identity), view]));
  const dropped = affectedViews(
    viewReaders(beforeViews),
    new Set(
      [...kept]
        .filter(
          ([, { after: table, before: source, plan }]) =>
            source.name !== table.name || plan.names.size > 0 || plan.added.size > 0,
        )
        .map(([key]) => key),
    ),
  );

  // A view that expand does not drop holds its name until contract. No new name can be that of a
  // table or column contract drops: the diff reads it as a change of that object.
  const held = new Set(
    procedures.flatMap((procedure) =>
      procedure._tag === "DropView" && !dropped.has(tableKey(procedure.view.identity))
        ? [tableKey(procedure.view.identity)]
        : [],
    ),
  );
  const taken = [
    ...created.map((table) => ({ change: "creating table", identity: table.identity })),
    ...[...kept.values()]
      .filter((table) => table.before.name !== table.after.name)
      .map((table) => ({
        change: "renaming a table to",
        identity: relationIdentity(table.before.identity.schema, table.after.name),
      })),
  ];
  for (const { change, identity } of taken) {
    if (held.has(tableKey(identity))) {
      diagnostics.push({
        code: "UnsatisfiableOrder",
        message: `${change} ${relationLabel(identity)} runs before the fill, but dropping view ${relationLabel(identity)} runs after it and holds the name until then; make the two changes in separate migrations`,
        table: identity,
      });
    }
  }

  const droppedTables = new Set(
    procedures.flatMap((procedure) =>
      procedure._tag === "DropTable" ? [tableKey(procedure.table.identity)] : [],
    ),
  );
  // Under the names they have until contract.
  const removed = new Set(
    previous.flatMap(({ expanded: table, table: source }) =>
      droppedTables.has(tableKey(source.identity)) ? [tableKey(table.identity)] : [],
    ),
  );
  const tables = [...previous.map((item) => item.expanded), ...created];
  const targets = new Map(after.tables.map((table) => [tableKey(table.identity), table]));
  const alterations: MigrationProcedure[] = [];
  const unfilled = new Map<string, readonly DatabaseColumn[]>();
  /** What contract changes, by key. */
  const changed = new Set(removed);
  for (const table of tables) {
    const key = tableKey(table.identity);
    if (removed.has(key)) {
      alterations.push({ _tag: "DropTable", table });
      continue;
    }
    const target = targets.get(key);
    if (target === undefined) {
      continue;
    }
    const alteration = alterationBetween(table, target);
    alterations.push(alteration);
    const physical = (item: DatabaseTable) =>
      physicalTableOf(rules, item) as unknown as SchemaValue;
    if (
      ("changes" in alteration && alteration.changes.length > 0) ||
      !schemaValueEqual(physical(table), physical(target))
    ) {
      changed.add(key);
    }
    const numbered = new Set(table.columns.filter(hasAutoIncrement).map((column) => column.key));
    const late = target.columns.filter(
      (column) =>
        added.get(key)?.has(column.key) && hasAutoIncrement(column) && !numbered.has(column.key),
    );
    if (late.length) {
      unfilled.set(key, late);
    }
  }

  const retained = new Map([...beforeViews].filter(([key]) => !dropped.has(key)));
  const replaced = procedures.flatMap((procedure) =>
    procedure._tag === "ReplaceView" && retained.has(tableKey(procedure.before.identity))
      ? [tableKey(procedure.before.identity)]
      : [],
  );
  const views = placeViews(
    (after.views ?? []).filter((view) => !retained.has(tableKey(view.identity))),
    {
      held: removed,
      later: new Set([...changed, ...affectedViews(viewReaders(retained), changed, replaced)]),
      name: (view) => tableKey(view.identity),
      reads: (view) => viewReads(view).map(tableKey),
    },
  );
  const early = new Set(views.expand.map((view) => tableKey(view.identity)));

  const namespaces = new Set((after.namespaces ?? []).map(({ name }) => name));
  const expanded: DatabaseSchema = {
    ...after,
    namespaces: [
      ...(after.namespaces ?? []),
      ...(before.namespaces ?? []).filter(({ name }) => !namespaces.has(name)),
    ],
    tables,
    views: [...retained.values(), ...views.expand],
  };

  return {
    contract: {
      after,
      before: expanded,
      procedures: [
        ...procedures.filter(
          (procedure) =>
            procedure._tag === "DropNamespace" ||
            procedure._tag === "DropView" ||
            (procedure._tag === "ReplaceView" && !early.has(tableKey(procedure.before.identity))),
        ),
        ...alterations,
        ...views.contract.map((view): MigrationProcedure => ({ _tag: "CreateView", view })),
      ],
    },
    diagnostics,
    expand: {
      after: expanded,
      before,
      procedures: [
        ...procedures.filter(({ _tag }) => _tag === "CreateNamespace" || _tag === "AlterNamespace"),
        ...previous.map(({ expanded: table, keys, table: source }) =>
          alterationBetween(source, table, keys),
        ),
        ...created.map((table): MigrationProcedure => ({ _tag: "CreateTable", table })),
        ...views.expand.map((view): MigrationProcedure => ({ _tag: "CreateView", view })),
      ],
    },
    recreated: fillSubjects(migrated.recreated, {
      current: (subject) => subject,
      relation: relationLabel,
    }),
    renamed: (table, column) => kept.get(tableKey(table))?.plan.names.get(column),
    subjects: fillSubjects(migrated.subjects, {
      current: (subject) => {
        const change = kept.get(tableKey(subject.table));
        const column =
          subject.column === undefined
            ? undefined
            : (change?.plan.names.get(foldKey(subject.column)) ?? subject.column);
        return {
          ...(column === undefined ? {} : { column }),
          table: change?.after.identity ?? subject.table,
        };
      },
      relation: relationLabel,
    }),
    unfilled,
    warnings: counterWarnings(migration, migrated),
  };
};
