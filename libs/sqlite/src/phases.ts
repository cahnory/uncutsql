// The expand, fill and contract layout of a draft with a `migrate` answer (ADR 0047 Decisions 2 to
// 4) or with carried statements (ADR 0050 Decision 1). Nothing here applies to another migration.

import type { DatabaseMigration } from "@uncutsql/core";
import { taggedNodes } from "@uncutsql/core/utils";

import { literalDefault } from "./add-column.ts";
import type { ColumnDefinition } from "./codecs/column-definition/column-definition-rule.ts";
import type { CreateTable } from "./codecs/create-table-statement/create-table-statement-rule.ts";
import type { CreateView } from "./codecs/create-view/create-view-rule.ts";
import { generated } from "./rebuild.ts";
import { viewReferences } from "./references.ts";
import { renameColumnInTable } from "./rename-references.ts";
import { foldIdentifier, tableIdentity, tableKey } from "./schema-identity.ts";
import type { TableIdentity } from "./schema-identity.ts";

export const temporaryName = (name: string) => `__uncutsql_old_${name}`;

interface Subject {
  readonly column?: string;
  readonly table: TableIdentity;
}

/** The removed tables and the carried columns of the previous schema, by source identity. */
export interface Migrated {
  /** Folded source column names by `tableKey` of the previous table. */
  readonly columns: ReadonlyMap<string, ReadonlySet<string>>;
  /** What a down creates again, empty, by its names in the next schema. */
  readonly recreated: readonly Subject[];
  readonly subjects: readonly Subject[];
  readonly tables: ReadonlySet<string>;
}

const subjectsOf = (
  items: readonly NonNullable<DatabaseMigration["migrations"]>[number][],
): Subject[] =>
  items.flatMap((item) =>
    // SQLite has no enums, so no label is ever migrated.
    "enum" in item
      ? []
      : [
          {
            ...(item.column === undefined ? {} : { column: item.column }),
            table: { name: item.table.name, schema: item.table.catalog ?? "main" },
          },
        ],
  );

/** The line of a phased script that the data step replaces. */
export const fillPoint = "-- Fill: write the data step here.";

/**
 * Removals answered `migrate`, then type changes, and what a down re-creates; `undefined` without
 * any, unless statements are carried.
 */
export const migratedOf = (migration: DatabaseMigration): Migrated | undefined => {
  const subjects = subjectsOf([
    ...(migration.migrations ?? []),
    ...(migration.typeChanges ?? []).filter((answer) => answer.migrate),
  ]);
  const recreated = subjectsOf(migration.down?.recreated ?? []);
  if (!subjects.length && !recreated.length && !migration.carry) {
    return undefined;
  }
  const columns = new Map<string, Set<string>>();
  const tables = new Set<string>();
  for (const { column, table } of subjects) {
    const key = tableKey(table);
    if (column === undefined) {
      tables.add(key);
    } else {
      columns.set(key, (columns.get(key) ?? new Set()).add(foldIdentifier(column)));
    }
  }
  return { columns, recreated, subjects, tables };
};

/** `-- main.users.full_name still holds the old values.`, as `generate` names the subject. */
export const fillLine = (
  { column, table }: Subject,
  state: "is re-created empty" | "still holds the old values",
) => {
  const subject =
    column === undefined
      ? `table ${table.schema}.${table.name}`
      : `${table.schema}.${table.name}.${column}`;
  return `-- ${subject.replace(/[\r\n]/g, " ")} ${state}.`;
};

/** A column without the restrictions that the fill's data must satisfy afterwards. */
const relaxedColumn = (column: ColumnDefinition): ColumnDefinition => ({
  ...column,
  constraints: column.constraints.filter(
    ({ _tag }) => !["Check", "NotNull", "PrimaryKey", "References", "Unique"].includes(_tag),
  ),
});

const isRelaxed = (column: ColumnDefinition) =>
  relaxedColumn(column).constraints.length === column.constraints.length;

/**
 * A new table as expand creates it, or `definition` itself when it holds no restriction. A
 * WITHOUT ROWID table keeps the primary key that SQLite requires.
 */
export const relaxedTable = (definition: CreateTable): CreateTable => {
  const keyed = definition.options?.includes("WITHOUT ROWID") ?? false;
  const kept = ({ _tag }: { readonly _tag: string }) => keyed && _tag === "PrimaryKey";
  const columns = definition.columns.map((column) => {
    const relaxed = relaxedColumn(column).constraints;
    return {
      ...column,
      constraints: column.constraints.filter((item) => relaxed.includes(item) || kept(item)),
    };
  });
  const tableConstraints = definition.tableConstraints.filter(kept);
  return columns.every(
    (column, index) => column.constraints.length === definition.columns[index]!.constraints.length,
  ) && tableConstraints.length === definition.tableConstraints.length
    ? definition
    : { ...definition, columns, tableConstraints };
};

/** Why SQLite cannot add the column in expand, or `undefined`. */
const unaddable = (column: ColumnDefinition): string | undefined => {
  for (const constraint of column.constraints) {
    if (constraint._tag === "Generated" && constraint.storage === "STORED") {
      return "SQLite cannot add a stored generated column";
    }
    if (constraint._tag !== "Default") {
      continue;
    }
    const { value } = constraint;
    const constant =
      literalDefault(value) ||
      (value._tag === "KeywordLiteral" && (value.value === "TRUE" || value.value === "FALSE"));
    if (!constant) {
      return "SQLite can only add a column with a constant default";
    }
  }
  return undefined;
};

/** The other columns that `constraints` of `column` read, folded; all its constraints by default. */
export const generatedReads = (
  column: ColumnDefinition,
  constraints: ColumnDefinition["constraints"] = column.constraints,
): readonly string[] =>
  taggedNodes(constraints, "ColumnReference")
    .map((reference) => foldIdentifier((reference["parts"] as readonly string[]).at(-1)!))
    .filter((name) => name !== foldIdentifier(column.name));

/** Generated columns after the added columns that they read. */
const inDependencyOrder = (columns: readonly ColumnDefinition[]) => {
  const pending = [...columns];
  const ordered: ColumnDefinition[] = [];
  while (pending.length) {
    const waiting = new Set(pending.map((column) => foldIdentifier(column.name)));
    const index = pending.findIndex(
      (column) => !generated(column) || !generatedReads(column).some((name) => waiting.has(name)),
    );
    ordered.push(...pending.splice(Math.max(index, 0), 1));
  }
  return ordered;
};

interface Rename {
  readonly source: string;
  readonly target: string;
}

/** What expand does to a kept table. */
export interface TableExpansion {
  /** Relaxed, in the order they are added. */
  readonly additions: readonly ColumnDefinition[];
  /** The table once expand has run: what the fill sees and the contract rebuild copies. */
  readonly expanded: CreateTable;
  /** Whether contract has to rebuild the table to reach its definition. */
  readonly rebuild: boolean;
  /** Temporary renames first, then the renames the new schema keeps. */
  readonly renames: readonly Rename[];
  /** The temporary name of each carried column that has one, by folded source name. */
  readonly temporary: ReadonlyMap<string, string>;
}

export interface ExpansionProblem {
  readonly code: "TemporaryNameCollision" | "UnsupportedColumnAddition";
  readonly column: string;
  readonly message: string;
}

export const expandTable = (
  change: {
    readonly after: CreateTable;
    readonly before: CreateTable;
    readonly changes: readonly {
      readonly _tag: string;
      readonly after?: ColumnDefinition;
      readonly before?: ColumnDefinition;
      readonly column?: ColumnDefinition;
      readonly fields?: readonly string[];
    }[];
  },
  carried: ReadonlySet<string> = new Set(),
): { readonly expansion: TableExpansion; readonly problems: readonly ExpansionProblem[] } => {
  const { after, before } = change;
  const find = (table: CreateTable, name: string) =>
    table.columns.find((column) => foldIdentifier(column.name) === foldIdentifier(name));
  const problems: ExpansionProblem[] = [];
  const kept: Rename[] = [];
  const added: ColumnDefinition[] = [];
  const renamedAway = new Set<string>();
  let rebuild = false;
  for (const item of change.changes) {
    if (item._tag === "ColumnRenamed") {
      const source = foldIdentifier(item.before!.name);
      renamedAway.add(source);
      if (carried.has(source)) {
        // The new schema does not reuse the name: the old column stays until contract.
        added.push(item.after!);
        rebuild = true;
      } else {
        kept.push({ source: item.before!.name, target: item.after!.name });
        rebuild ||= (item.fields?.length ?? 0) > 0;
      }
    } else if (item._tag === "ColumnAdded") {
      added.push(item.column!);
    } else if (!item._tag.startsWith("Index")) {
      rebuild = true;
    }
  }
  const temporary = new Map<string, string>();
  const renames: Rename[] = [];
  for (const column of before.columns) {
    const name = foldIdentifier(column.name);
    const reused = find(after, column.name);
    if (!carried.has(name) || renamedAway.has(name) || !reused) {
      continue;
    }
    const target = temporaryName(column.name);
    if (find(before, target) || find(after, target)) {
      problems.push({
        code: "TemporaryNameCollision",
        column: column.name,
        message: `Cannot rename column ${JSON.stringify(column.name)} out of the way: column ${JSON.stringify(target)} already exists`,
      });
    }
    temporary.set(name, target);
    renames.push({ source: column.name, target });
    added.push(reused);
    rebuild = true;
  }
  for (const column of added) {
    const reason = unaddable(column);
    if (reason) {
      problems.push({
        code: "UnsupportedColumnAddition",
        column: column.name,
        message: `Cannot add column ${JSON.stringify(column.name)} before the fill: ${reason}`,
      });
    }
    rebuild ||= !isRelaxed(column);
  }
  renames.push(...kept);
  const additions = inDependencyOrder(added.map(relaxedColumn));
  const renamed = renames.reduce(
    (table, { source, target }) =>
      renameColumnInTable(
        { from: foldIdentifier(source), table: foldIdentifier(table.name), to: target },
        table,
        true,
      ),
    before,
  );
  const expanded = { ...renamed, columns: [...renamed.columns, ...additions], name: after.name };
  const order = (table: CreateTable) =>
    JSON.stringify(table.columns.map((column) => foldIdentifier(column.name)));
  return {
    expansion: {
      additions,
      expanded,
      rebuild: rebuild || order(expanded) !== order(after),
      renames,
      temporary,
    },
    problems,
  };
};

/**
 * Splits the views to create (ADR 0047 Decision 4, SQLite item 5): a new view runs in expand when
 * nothing it reads is rebuilt or created in contract and its name is free.
 */
export const placeViews = <T extends { readonly definition: CreateView; table: TableIdentity }>(
  creates: readonly T[],
  options: {
    /** `tableKey` of each name that an object holds until contract. */
    readonly held: ReadonlySet<string>;
    /** `tableKey` of each rebuilt table and each index created in contract. */
    readonly later: ReadonlySet<string>;
  },
) => {
  const contract = new Set(
    creates.filter((view) => options.held.has(tableKey(view.table))).map((view) => view.table),
  );
  const reads = (view: T, key: ReadonlySet<string>) =>
    viewReferences(view.definition).some((reference) => {
      const schema = tableIdentity(view.definition).schema;
      // An unqualified name of a temp view may be in `temp` or `main`.
      const schemas = reference.schema
        ? [reference.schema]
        : schema === "temp"
          ? ["temp", "main"]
          : [schema];
      return schemas.some((item) => key.has(tableKey({ name: reference.name, schema: item })));
    });
  for (let size = -1; size !== contract.size;) {
    size = contract.size;
    const waiting = new Set([
      ...options.later,
      ...Array.from(contract, (table) => tableKey(table)),
    ]);
    for (const view of creates) {
      if (!contract.has(view.table) && reads(view, waiting)) {
        contract.add(view.table);
      }
    }
  }
  return {
    contract: creates.filter((view) => contract.has(view.table)),
    expand: creates.filter((view) => !contract.has(view.table)),
  };
};
