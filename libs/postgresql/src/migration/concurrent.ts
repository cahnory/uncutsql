// Which index steps of a migration run after `COMMIT` (ADR 0030 Decision 3), and which opted-in
// ones stay in the transaction because a statement of it depends on them.
import { Effect } from "effect";

import type {
  Constraint,
  DatabaseIndex,
  DatabaseSchema,
  DatabaseTable,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";

import type { Expression } from "../codecs/expression/types.ts";
import { collationUsers } from "../model/collations.ts";
import { hasOwnIndex } from "../model/constraints.ts";
import { accessMethodExtension, extensionOperatorClass } from "../model/extensions/catalog.ts";
import { defaultNamespace } from "../model/identity.ts";
import { concurrentlyOption, methodOption, termColumn } from "../model/indexes.ts";
import { physicalConstraints } from "./canonical.ts";
import { identitySequenceNameOf, namedConstraints, resolvedTableKey } from "./names.ts";
import type { MigrationOperation, MigrationPlanError, MigrationWarning } from "./plan.ts";

type CreateOperation = Extract<MigrationOperation, { readonly _tag: "CreateIndex" }>;
type DropOperation = Extract<MigrationOperation, { readonly _tag: "DropIndex" }>;

/** A `DROP INDEX` of a surviving table. `index` is the before index, with renames applied. */
export interface IndexDrop {
  readonly index: DatabaseIndex;
  readonly operation: DropOperation;
  /** Why the columns and functions of its own table need it gone inside the transaction. */
  readonly reason?: string;
  /** The table, under its after name. */
  readonly table: TableIdentity;
}

/** A `CREATE INDEX` on a surviving table. `index` is the after index. */
export interface IndexCreate {
  readonly index: DatabaseIndex;
  readonly operation: CreateOperation;
  readonly table: TableIdentity;
}

export const optedIn = (index: DatabaseIndex): boolean =>
  index.options?.[concurrentlyOption] !== undefined;

/** A `CREATE INDEX` that runs in the transaction, whatever the opt-in of its index. */
export const inTransaction = (operation: CreateOperation): CreateOperation => {
  const { concurrently: _, ...definition } = operation.definition;
  return { _tag: "CreateIndex", definition };
};

const schemaOf = (identity: TableIdentity): string => identity.schema ?? defaultNamespace;

const indexLabel = (table: TableIdentity, name: string) =>
  `${schemaOf(table)}.${table.name}.${name}`;

const relationKey = (schema: string, name: string) => JSON.stringify([schema, name]);

const indexKey = (table: TableIdentity, name: string) =>
  JSON.stringify([resolvedTableKey(table), name]);

const sameColumns = (left: readonly unknown[], right: readonly string[]): boolean =>
  left.length === right.length &&
  new Set(left).size === left.length &&
  right.every((column) => left.includes(column));

/** Whether a foreign key referencing `columns` can depend on this index. */
const isKeyOn = (index: DatabaseIndex, columns: readonly string[]): boolean =>
  index.unique &&
  index.where === null &&
  sameColumns(
    (index.terms as unknown as readonly { collation?: string; expression: Expression }[]).map(
      (term) =>
        term.collation === undefined && term.expression._tag === "ColumnReference"
          ? termColumn(term.expression)
          : undefined,
    ),
    columns,
  );

/** The table and referenced columns of a physical foreign key. */
const referenceOf = (constraint: Constraint) => ({
  columns: constraint.properties["referencedColumns"] as unknown as readonly string[],
  key: resolvedTableKey({
    name: String(constraint.properties["table"]),
    schema: String(constraint.properties["schema"]),
  }),
});

/** The relations of the after model other than the indexes built after `COMMIT`. */
const transactionRelations = (
  after: DatabaseSchema,
  concurrent: ReadonlySet<string>,
): ReadonlySet<string> => {
  const found = new Set<string>();
  const add = (identity: TableIdentity, name: string) =>
    found.add(relationKey(schemaOf(identity), name));
  for (const item of [...(after.sequences ?? []), ...(after.views ?? [])]) {
    add(item.identity, item.name);
  }
  for (const table of after.tables) {
    add(table.identity, table.name);
    for (const index of table.indexes ?? []) {
      if (!concurrent.has(relationKey(schemaOf(table.identity), index.name))) {
        add(table.identity, index.name);
      }
    }
    for (const { kind, name } of namedConstraints(table)) {
      if (hasOwnIndex(kind)) {
        add(table.identity, name);
      }
    }
    for (const column of table.columns) {
      if (column.constraints.some((item) => item.kind === "Identity")) {
        add(table.identity, identitySequenceNameOf(table, column.name));
      }
    }
  }
  return found;
};

/** The first dropped extension that provides the access method or an operator class of an index. */
const droppedExtensionOf = (
  index: DatabaseIndex,
  dropped: ReadonlySet<string>,
): string | undefined => {
  const method = String(index.options?.[methodOption] ?? "btree");
  const terms = index.terms as unknown as readonly { readonly [key: string]: SchemaValue }[];
  return [
    accessMethodExtension(method)?.name,
    ...terms.map((term) =>
      typeof term["opclass"] === "string"
        ? extensionOperatorClass(method, term["opclass"])?.extension.name
        : undefined,
    ),
  ].find((name) => name !== undefined && dropped.has(name));
};

/** A physical foreign key that phase 11 adds, with its table. */
export interface AddedForeignKey {
  readonly constraint: Constraint;
  readonly table: TableIdentity;
}

export interface IndexStepInput {
  readonly after: DatabaseSchema;
  /** Every `CREATE INDEX` of a surviving table, in phase 12 order. */
  readonly creates: readonly IndexCreate[];
  /** The collations the migration drops, by `tableKey` of their identity. */
  readonly droppedCollations: ReadonlyMap<string, TableIdentity>;
  readonly droppedExtensions: ReadonlySet<string>;
  /** Every `DROP INDEX`, in phase 4 order. */
  readonly drops: readonly IndexDrop[];
  /** The physical foreign keys that phase 11 adds, with their tables. */
  readonly foreignKeys: readonly AddedForeignKey[];
}

export interface IndexSteps {
  /** Phase 12. */
  readonly creates: readonly MigrationOperation[];
  /** Phase 4. */
  readonly drops: readonly MigrationOperation[];
  /** Opted-in indexes that a foreign key of phase 11 needs: created before it. */
  readonly early: readonly MigrationOperation[];
  /** The concurrent creations after `COMMIT`, in phase 12 order. */
  readonly laterCreates: readonly CreateOperation[];
  /** The concurrent drops after `COMMIT`, in phase 4 order. */
  readonly laterDrops: readonly DropOperation[];
  readonly warnings: readonly MigrationWarning[];
}

export const indexSteps = (input: IndexStepInput): Effect.Effect<IndexSteps, MigrationPlanError> =>
  Effect.gen(function* () {
    const { after, creates, drops, foreignKeys } = input;
    const tables = new Map<string, DatabaseTable>(
      after.tables.map((table) => [resolvedTableKey(table.identity), table]),
    );
    const created = new Set(creates.map((item) => indexKey(item.table, item.index.name)));

    // Creations that stay: the only key an added foreign key can use. Constraints and kept
    // indexes exist when phase 11 runs.
    const needed = new Map<IndexCreate, TableIdentity>();
    for (const { constraint, table } of foreignKeys) {
      const { columns, key } = referenceOf(constraint);
      const target = tables.get(key);
      const candidates = creates.filter(
        (item) =>
          optedIn(item.index) &&
          resolvedTableKey(item.table) === key &&
          isKeyOn(item.index, columns),
      );
      if (target === undefined || !candidates.length) {
        continue;
      }
      const constraints = yield* physicalConstraints(target, after);
      const available =
        constraints.some(
          (item) =>
            (item.kind === "PrimaryKey" || item.kind === "Unique") &&
            item.properties["deferrable"] !== true &&
            sameColumns(item.properties["columns"] as unknown as readonly string[], columns),
        ) ||
        (target.indexes ?? []).some(
          (index) => !created.has(indexKey(target.identity, index.name)) && isKeyOn(index, columns),
        ) ||
        candidates.some((item) => needed.has(item));
      if (!available) {
        needed.set(candidates[0]!, table);
      }
    }

    const warnings: MigrationWarning[] = [];
    const fallback = (table: TableIdentity, name: string, reason: string) =>
      warnings.push({
        code: "ConcurrentIndexFallback",
        message: `index ${indexLabel(table, name)} is built in the migration transaction: ${reason}`,
        table,
      });
    const concurrent = creates.filter((item) => optedIn(item.index) && !needed.has(item));
    const relations = transactionRelations(
      after,
      new Set(concurrent.map((item) => relationKey(schemaOf(item.table), item.index.name))),
    );

    const transactionDrops: MigrationOperation[] = [];
    const laterDrops: DropOperation[] = [];
    const concurrentlyDropped = new Set<string>();
    for (const item of drops) {
      const { index, operation, table } = item;
      if (!optedIn(index)) {
        transactionDrops.push(operation);
        continue;
      }
      const extension = droppedExtensionOf(index, input.droppedExtensions);
      const collation = [...input.droppedCollations.values()].find(
        (identity) =>
          collationUsers(identity, {
            domains: [],
            tables: [
              {
                columns: [],
                constraints: [],
                identity: table,
                indexes: [index],
                name: table.name,
                options: {},
              },
            ],
            types: [],
            views: [],
          }).length > 0,
      );
      const reason =
        item.reason ??
        (extension === undefined
          ? undefined
          : `the migration drops extension ${extension}, which it uses`) ??
        (collation === undefined
          ? undefined
          : `the migration drops collation ${collation.schema}.${collation.name}, which it uses`) ??
        (foreignKeys.some(({ constraint }) => {
          const { columns, key } = referenceOf(constraint);
          return key === resolvedTableKey(table) && isKeyOn(index, columns);
        })
          ? "a foreign key added by the migration could depend on it before it is dropped"
          : undefined) ??
        (relations.has(relationKey(schemaOf(table), index.name))
          ? `the migration creates another relation named ${schemaOf(table)}.${index.name} in the transaction`
          : undefined);
      if (reason === undefined) {
        laterDrops.push({ ...operation, concurrently: true });
        concurrentlyDropped.add(indexKey(table, index.name));
      } else {
        transactionDrops.push(operation);
        fallback(table, index.name, reason);
      }
    }

    const transactionCreates: MigrationOperation[] = [];
    const early: MigrationOperation[] = [];
    const laterCreates: CreateOperation[] = [];
    for (const item of creates) {
      const { index, operation, table } = item;
      const dependent = needed.get(item);
      if (dependent !== undefined) {
        early.push(inTransaction(operation));
        fallback(
          table,
          index.name,
          `a foreign key added by the migration to ${schemaOf(dependent)}.${dependent.name} resolves its referenced columns only through this unique index; add the foreign key in a later migration`,
        );
      } else if (!optedIn(index)) {
        transactionCreates.push(operation);
      } else {
        laterCreates.push(operation);
        const replaced = drops.find(
          (drop) => indexKey(drop.table, drop.index.name) === indexKey(table, index.name),
        );
        if (index.unique && replaced?.index.unique === true) {
          const interval = concurrentlyDropped.has(indexKey(table, index.name))
            ? "its concurrent drop and build"
            : "its drop in the transaction and its concurrent build";
          warnings.push({
            code: "UniquenessNotEnforced",
            message: `unique index ${indexLabel(table, index.name)} is not enforced between ${interval}`,
            table,
          });
        }
      }
    }
    return {
      creates: transactionCreates,
      drops: transactionDrops,
      early,
      laterCreates,
      laterDrops,
      warnings,
    };
  });
