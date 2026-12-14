import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { DatabaseIndex, DatabaseTable } from "@uncutsql/core";

import type { Expression } from "../codecs/expression/types.ts";
import { derivedIndexName, tableConstraintNames } from "../migration/names.ts";
import { relationIdentity } from "./identity.ts";
import { includeOption } from "./indexes.ts";
import { attachedToOf, cloneOfIndex, indexesMatch, referenceTo } from "./partition-indexes.ts";
import type { IndexReference } from "./partition-indexes.ts";
import { isPartitioned } from "./partitioning.ts";
import { partitionChildren } from "./partitions.ts";

/*
 * How the write-back writes the indexes of partitioned tables (ADR 0056 Decision 6.6). `generate`
 * reuses it (PGT-08-11): `indexWritings` takes the tables of a model and says, for each index, how
 * a statement builds it.
 */

/**
 * How one index is written:
 * - `plain`: `CREATE INDEX` on its table, where the table's indexes go;
 * - `only`: `CREATE INDEX … ON ONLY` on a partitioned table, after the partitions exist, so that
 *   PostgreSQL builds nothing on them; the indexes attached to it are written by their own tables;
 * - `late`: `CREATE INDEX` on a partitioned table, after the partitions exist, so that PostgreSQL
 *   builds and attaches an index on each partition under the names it derives;
 * - `derived`: not written, an earlier `late` index of the parent builds it.
 *
 * `attach` is the parent index to attach it to with `ALTER INDEX … ATTACH PARTITION`, which
 * follows the statement that creates it, or the creation of the parent index.
 */
export interface IndexWriting {
  readonly attach?: IndexReference;
  readonly mode: "derived" | "late" | "only" | "plain";
}

/** The key of an index in the map `indexWritings` returns. */
export const writingKey = (table: DatabaseTable, index: DatabaseIndex): string =>
  `${tableKey(table.identity)}\u0000${index.name}`;

const include = (index: DatabaseIndex): readonly string[] => {
  const value = index.options?.[includeOption];
  return Array.isArray(value) ? (value as readonly string[]) : [];
};

/** The names of what is not attached to an index: what is there before PostgreSQL derives one. */
const standingNames = (tables: readonly DatabaseTable[]): ReadonlySet<string> =>
  new Set(
    tables.flatMap((table) => [
      tableKey(table.identity),
      ...(table.indexes ?? []).flatMap((index) =>
        attachedToOf(index) === undefined
          ? [tableKey(relationIdentity(table.identity.schema, index.name))]
          : [],
      ),
      ...tableConstraintNames(table).map((item) =>
        tableKey(relationIdentity(table.identity.schema, item.name)),
      ),
    ]),
  );

/**
 * Whether `index` of the partition `child` has the name PostgreSQL gives the clone of its parent
 * index when it creates or attaches the partition (`generate` leaves such an index to PostgreSQL).
 */
export const hasDerivedName = (
  tables: readonly DatabaseTable[],
  child: DatabaseTable,
  index: DatabaseIndex,
): boolean => {
  const attached = attachedToOf(index);
  const parent = tables
    .flatMap((table) => (table.indexes ?? []).map((item) => ({ item, table })))
    .find(
      ({ item, table }) =>
        item.name === attached?.name && table.identity.schema === attached.schema,
    );
  if (parent === undefined) {
    return false;
  }
  const standing = standingNames(tables);
  return (
    index.name ===
    derivedIndexName(
      child.name,
      parent.item.terms as unknown as readonly { readonly expression: Expression }[],
      include(parent.item),
      (taken) => standing.has(tableKey(relationIdentity(child.identity.schema, taken))),
    )
  );
};

/** The writing of every index of `tables`, by `writingKey`. */
export const indexWritings = (
  tables: readonly DatabaseTable[],
): Effect.Effect<ReadonlyMap<string, IndexWriting>, EncodeError> =>
  Effect.gen(function* () {
    const relations = new Map(tables.map((table) => [tableKey(table.identity), table] as const));
    const tableIndexes = new Map(
      tables.map((table) => [tableKey(table.identity), table.indexes ?? []] as const),
    );
    const indexes = new Map(
      tables.flatMap((table) =>
        (table.indexes ?? []).map(
          (index) =>
            [
              tableKey(relationIdentity(table.identity.schema, index.name)),
              { index, table: tableKey(table.identity) },
            ] as const,
        ),
      ),
    );
    const standing = standingNames(tables);
    /** Whether `CREATE INDEX` on the partitioned table `key` builds `parent` and what is attached. */
    const buildsAll = (key: string, parent: DatabaseIndex): boolean => {
      const table = relations.get(key)!;
      const list = tableIndexes.get(key) ?? [];
      const reference = referenceTo(table, parent);
      const earlier = list.slice(0, list.indexOf(parent));
      return partitionChildren(relations, key).every((childKey) => {
        const child = relations.get(childKey)!;
        const own = tableIndexes.get(childKey) ?? [];
        const attached = own.filter((item) => {
          const to = attachedToOf(item);
          return to !== undefined && to.name === reference.name && to.schema === reference.schema;
        });
        if (attached.length !== 1) {
          return false;
        }
        const [found] = attached;
        const clone = cloneOfIndex(parent, found!.name, reference);
        // PostgreSQL adopts an unattached index of the partition that equals the parent's.
        if (own.some((item) => attachedToOf(item) === undefined && indexesMatch(item, parent))) {
          return false;
        }
        const names = new Set(
          earlier.flatMap((item) =>
            own
              .filter((candidate) => {
                const to = attachedToOf(candidate);
                const before = referenceTo(table, item);
                return to !== undefined && to.name === before.name && to.schema === before.schema;
              })
              .map((candidate) =>
                tableKey(relationIdentity(child.identity.schema, candidate.name)),
              ),
          ),
        );
        const name = derivedIndexName(
          child.name,
          parent.terms as unknown as readonly { readonly expression: Expression }[],
          include(parent),
          (taken) => {
            const at = tableKey(relationIdentity(child.identity.schema, taken));
            return standing.has(at) || names.has(at);
          },
        );
        return (
          found!.name === name &&
          found!.comment === undefined &&
          JSON.stringify(found!.options) === JSON.stringify(clone.options) &&
          indexesMatch(found!, parent) &&
          (!isPartitioned(child) || buildsAll(childKey, found!))
        );
      });
    };
    const shapes = new Map<DatabaseIndex, "late" | "only" | "plain">();
    const shapeOf = (key: string, index: DatabaseIndex): "late" | "only" | "plain" => {
      const known = shapes.get(index);
      if (known !== undefined) {
        return known;
      }
      const shape = isPartitioned(relations.get(key))
        ? buildsAll(key, index)
          ? "late"
          : "only"
        : "plain";
      shapes.set(index, shape);
      return shape;
    };
    const writings = new Map<string, IndexWriting>();
    for (const table of tables) {
      const key = tableKey(table.identity);
      for (const index of table.indexes ?? []) {
        const attached = attachedToOf(index);
        if (attached === undefined) {
          writings.set(writingKey(table, index), { mode: shapeOf(key, index) });
          continue;
        }
        const parent = indexes.get(tableKey(relationIdentity(attached.schema, attached.name)));
        if (parent === undefined) {
          return yield* Effect.fail(
            new EncodeError({
              message: `Index ${table.identity.schema}.${index.name} is attached to ${attached.schema}.${attached.name}, which the model does not have`,
            }),
          );
        }
        writings.set(
          writingKey(table, index),
          shapeOf(parent.table, parent.index) === "late"
            ? { mode: "derived" }
            : { attach: attached, mode: shapeOf(key, index) },
        );
      }
    }
    return writings;
  });
