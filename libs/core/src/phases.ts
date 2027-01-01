// The parts of the expand, fill and contract layout that dialects share: which migration has one
// (ADR 0047 Decisions 2 and 3, ADR 0050 Decision 1), what the fill comment names and which
// constraints wait for the fill's data.

import type { MigratedSubject, MigratedTableSubject } from "./diff.ts";
import type { DatabaseMigration } from "./migration.ts";
import type { TableIdentity } from "./model.ts";

/** How a dialect keys the tables and columns of the previous schema. */
export interface MigratedKeys {
  readonly column: (name: string) => string;
  readonly table: (identity: TableIdentity) => string;
}

/** The removed tables and the carried columns of the previous schema, by source identity. */
export interface Migrated {
  /** Column keys of the source column names, by the table key of the previous table. */
  readonly columns: ReadonlyMap<string, ReadonlySet<string>>;
  /** What a down creates again, empty, by its names in the next schema. */
  readonly recreated: readonly MigratedSubject[];
  readonly subjects: readonly MigratedSubject[];
  /** The table keys of the migrated tables. */
  readonly tables: ReadonlySet<string>;
}

/**
 * Removals answered `migrate`, then type changes, and what a down re-creates; `undefined` without
 * any, unless statements are carried.
 */
export const migratedOf = (
  migration: DatabaseMigration,
  keys: MigratedKeys,
): Migrated | undefined => {
  const subjects: readonly MigratedSubject[] = [
    ...(migration.migrations ?? []),
    ...(migration.typeChanges ?? [])
      .filter((answer) => answer.migrate)
      .map(({ column, table }) => ({ column, table })),
  ];
  const recreated = migration.down?.recreated ?? [];
  if (!subjects.length && !recreated.length && !migration.carry) {
    return undefined;
  }
  const columns = new Map<string, Set<string>>();
  const tables = new Set<string>();
  for (const subject of subjects) {
    if ("enum" in subject) {
      continue;
    }
    const key = keys.table(subject.table);
    if (subject.column === undefined) {
      tables.add(key);
    } else {
      columns.set(key, (columns.get(key) ?? new Set()).add(keys.column(subject.column)));
    }
  }
  return { columns, recreated, subjects, tables };
};

/** How a dialect names the subjects of the fill comment. */
export interface FillNames {
  /** The subject under the names it has when the fill runs. */
  readonly current: (subject: MigratedTableSubject) => MigratedTableSubject;
  /** The label of a relation or an enum, as `generate` names it. */
  readonly relation: (identity: TableIdentity) => string;
}

/**
 * The names of the subjects of the fill comment. `labels` names enum labels too: a down lists the
 * ones it re-creates, while up's removed labels have their rows in the re-added columns.
 */
export const fillSubjects = (
  subjects: readonly MigratedSubject[],
  names: FillNames,
  labels = false,
): readonly string[] =>
  subjects.flatMap((subject) => {
    if ("enum" in subject) {
      return labels
        ? [`${names.relation(subject.enum)} value '${subject.value.replaceAll("'", "''")}'`]
        : [];
    }
    const { column, table } = names.current(subject);
    const relation = names.relation(table);
    return [column === undefined ? `table ${relation}` : `${relation}.${column}`];
  });

/**
 * The comment line of one subject under the fill point. Each run of line breaks in its name becomes
 * one space, so that the name cannot end the comment.
 */
export const fillLine = (
  subject: string,
  state: "is re-created empty" | "still holds the old values",
): string => `-- ${subject.replace(/[\r\n]+/g, " ")} ${state}.`;

const filled: ReadonlySet<string> = new Set([
  "Check",
  "NotNull",
  "PrimaryKey",
  "References",
  "Unique",
]);

/** What the placement of the views a draft creates reads. */
export interface ViewPlacement<View> {
  /** The keys of the names that an object holds until contract. */
  readonly held: ReadonlySet<string>;
  /** The keys of what contract changes or creates. */
  readonly later: ReadonlySet<string>;
  /** The key of the view's name. */
  readonly name: (view: View) => string;
  /** The keys the view may read. */
  readonly reads: (view: View) => readonly string[];
}

/**
 * Splits the views to create (ADR 0047 Decision 4): a view runs in expand when its name is free
 * and nothing it reads, directly or through another view, waits for contract.
 */
export const placeViews = <View>(
  creates: readonly View[],
  { held, later, name, reads }: ViewPlacement<View>,
): { readonly contract: View[]; readonly expand: View[] } => {
  const contract = new Set(creates.filter((view) => held.has(name(view))));
  for (let size = -1; size !== contract.size;) {
    size = contract.size;
    const waiting = new Set([...later, ...Array.from(contract, name)]);
    for (const view of creates) {
      if (!contract.has(view) && reads(view).some((key) => waiting.has(key))) {
        contract.add(view);
      }
    }
  }
  return {
    contract: creates.filter((view) => contract.has(view)),
    expand: creates.filter((view) => !contract.has(view)),
  };
};

/**
 * The constraints that can exist before the fill: without the restrictions that the fill's data must
 * satisfy afterwards, except those the dialect cannot do without (`kept`).
 */
export const relaxedConstraints = <Constraint>(
  constraints: readonly Constraint[],
  kind: (constraint: Constraint) => string,
  kept: (constraint: Constraint) => boolean,
): Constraint[] =>
  constraints.filter((constraint) => !filled.has(kind(constraint)) || kept(constraint));
