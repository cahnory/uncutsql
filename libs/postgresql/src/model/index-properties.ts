import { tableKey } from "@uncutsql/core";
import type { DatabaseTable, SchemaValue } from "@uncutsql/core";

import type { Expression } from "../codecs/expression/types.ts";
import { namedConstraints } from "../migration/names.ts";
import type { Structure } from "./alterations.ts";
import { hasOwnIndex } from "./constraints.ts";
import { relationIdentity } from "./identity.ts";
import { methodOption, termColumn } from "./indexes.ts";
import { clusterOnOption, replicaIdentityOption } from "./table-options.ts";

/*
 * The table properties that name an index of the table: the clustering index and the replica
 * identity index (ADR 0056 Decision 2.8). The index is a plain index or the index of a primary key
 * or unique constraint.
 */

/** What PostgreSQL's `CLUSTER ON` and `REPLICA IDENTITY USING INDEX` read of an index. */
interface TableIndex {
  readonly deferrable: boolean;
  /** An index term that is not a column. */
  readonly expression: boolean;
  /** The key columns, in order, of the terms that are columns. */
  readonly keyColumns: readonly string[];
  readonly method: string;
  readonly name: string;
  readonly partial: boolean;
  readonly unique: boolean;
}

/** The refusal of PostgreSQL for an index property, as `code` and `reason`. */
export interface IndexPropertyRefusal {
  readonly code: "IncompatibleChange" | "UndeclaredIndex";
  readonly reason: string;
}

/** The index methods of PostgreSQL 18 and of the catalog's extensions that can cluster a table. */
const clusterableMethods: ReadonlySet<string> = new Set(["btree", "gist"]);

const refuse = (code: IndexPropertyRefusal["code"], reason: string): IndexPropertyRefusal => ({
  code,
  reason,
});

/** The plain indexes and the primary key and unique constraints of a table, by index name. */
const tableIndexesOf = (state: Structure, table: DatabaseTable): readonly TableIndex[] => {
  const plain = (state.tableIndexes.get(tableKey(table.identity)) ?? []).map(
    (index): TableIndex => {
      const columns = index.terms.map((term) =>
        termColumn((term as { readonly expression: unknown }).expression as Expression),
      );
      const method = index.options?.[methodOption];
      return {
        deferrable: false,
        expression: columns.some((column) => column === undefined),
        keyColumns: columns.filter((column) => column !== undefined),
        method: typeof method === "string" ? method : "btree",
        name: index.name,
        partial: index.where !== null,
        unique: index.unique,
      };
    },
  );
  const keys = namedConstraints(table).flatMap((item): TableIndex[] => {
    const constraint = item.constraint;
    if (constraint === undefined || !hasOwnIndex(item.kind)) {
      return [];
    }
    if (item.kind === "Exclude") {
      // An exclusion index is not unique; its terms can be expressions and its predicate partial.
      const terms = constraint.properties["elements"];
      const columns = (Array.isArray(terms) ? terms : []).map((term) =>
        termColumn((term as { readonly expression: unknown }).expression as Expression),
      );
      const method = constraint.properties["method"];
      return [
        {
          deferrable: constraint.properties["deferrable"] === true,
          expression: columns.some((column) => column === undefined),
          keyColumns: columns.filter((column) => column !== undefined),
          method: typeof method === "string" ? method : "btree",
          name: item.name,
          partial: constraint.properties["where"] !== undefined,
          unique: false,
        },
      ];
    }
    const listed = constraint.properties["columns"];
    return [
      {
        deferrable: constraint.properties["deferrable"] === true,
        expression: false,
        keyColumns:
          item.column === undefined
            ? Array.isArray(listed)
              ? (listed as string[])
              : []
            : [item.column],
        // The index of a key WITHOUT OVERLAPS is a GiST index.
        method: constraint.properties["withoutOverlaps"] === undefined ? "btree" : "gist",
        name: item.name,
        partial: false,
        unique: true,
      },
    ];
  });
  return [...plain, ...keys];
};

/** The name of every index of the table, plain or of a constraint. */
const indexNames = (state: Structure, table: DatabaseTable): ReadonlySet<string> =>
  new Set(tableIndexesOf(state, table).map((item) => item.name));

/**
 * The index `name` of `table` as `CLUSTER ON` and `REPLICA IDENTITY USING INDEX` find it, or
 * PostgreSQL's refusal: an index of the schema is found by name, whatever table it belongs to.
 */
const indexNamed = (
  state: Structure,
  table: DatabaseTable,
  name: string,
): TableIndex | IndexPropertyRefusal => {
  const found = tableIndexesOf(state, table).find((item) => item.name === name);
  if (found !== undefined) {
    return found;
  }
  const schema = table.identity.schema;
  const key = tableKey(relationIdentity(schema, name));
  const ofAnother = [...state.relations.values()].some(
    (other) =>
      other.identity.schema === schema &&
      tableIndexesOf(state, other).some((item) => item.name === name),
  );
  // A relation of that name is found and refused: `index_open` first, for one that is no index.
  if (state.relations.has(key) || state.views.has(key) || state.sequences.has(key)) {
    return refuse("IncompatibleChange", `"${name}" is not an index`);
  }
  return ofAnother
    ? refuse("IncompatibleChange", `"${name}" is not an index for table "${table.name}"`)
    : refuse("UndeclaredIndex", `index "${name}" for table "${table.name}" does not exist`);
};

const isRefusal = (value: TableIndex | IndexPropertyRefusal): value is IndexPropertyRefusal =>
  "reason" in value;

/** The checks of `check_index_is_clusterable` (`cluster.c`), in its order. */
export const clusterOn = (
  state: Structure,
  table: DatabaseTable,
  name: string,
): IndexPropertyRefusal | undefined => {
  const index = indexNamed(state, table, name);
  if (isRefusal(index)) {
    return index;
  }
  if (!clusterableMethods.has(index.method)) {
    return refuse(
      "IncompatibleChange",
      `cannot cluster on index "${name}" because access method does not support clustering`,
    );
  }
  return index.partial
    ? refuse("IncompatibleChange", `cannot cluster on partial index "${name}"`)
    : undefined;
};

/** `CLUSTER ON`: the table or materialized view with `name` as its clustering index. */
export const clusteredOn = <T extends { readonly options?: DatabaseTable["options"] }>(
  relation: T,
  name: string,
): T => ({ ...relation, options: { ...relation.options, [clusterOnOption]: name } });

/** The checks of `ATExecReplicaIdentity` (`tablecmds.c`) for `USING INDEX`, in its order. */
export const replicaIdentityIndex = (
  state: Structure,
  table: DatabaseTable,
  name: string,
): IndexPropertyRefusal | undefined => {
  const index = indexNamed(state, table, name);
  if (isRefusal(index)) {
    return index;
  }
  const notUsable = (kind: string) =>
    refuse("IncompatibleChange", `cannot use ${kind} index "${name}" as replica identity`);
  if (!index.unique) {
    return notUsable("non-unique");
  }
  if (index.deferrable) {
    return notUsable("non-immediate");
  }
  if (index.expression) {
    return notUsable("expression");
  }
  if (index.partial) {
    return notUsable("partial");
  }
  const notNull = new Set(
    namedConstraints(table).flatMap((item) =>
      item.kind === "NotNull" && item.column !== undefined ? [item.column] : [],
    ),
  );
  const nullable = index.keyColumns.find((column) => !notNull.has(column));
  return nullable === undefined
    ? undefined
    : refuse(
        "IncompatibleChange",
        `index "${name}" cannot be used as replica identity because column "${nullable}" is nullable`,
      );
};

/** The column of `table` that the replica identity index covers, if `column` is one. */
export const inReplicaIdentity = (
  state: Structure,
  table: DatabaseTable,
  column: string,
): boolean => {
  const identity = table.options[replicaIdentityOption] as
    | { readonly index?: string }
    | string
    | undefined;
  if (typeof identity !== "object" || identity === null || identity.index === undefined) {
    return false;
  }
  return tableIndexesOf(state, table).some(
    (item) => item.name === identity.index && item.keyColumns.includes(column),
  );
};

/**
 * The replica identity PostgreSQL uses for `table`: `"full"` (every column), the columns of the
 * identity index or of an immediate primary key, or `undefined` for none (`NOTHING`, or `DEFAULT`
 * without a usable primary key), as `RelationGetReplicaIndex` and `relreplident` decide.
 */
export const replicaIdentityColumns = (
  state: Structure,
  table: DatabaseTable,
): "full" | readonly string[] | undefined => {
  const identity = table.options[replicaIdentityOption] as
    | { readonly index?: string }
    | string
    | undefined;
  if (identity === "full") {
    return "full";
  }
  if (identity === "nothing") {
    return undefined;
  }
  if (typeof identity === "object" && identity !== null) {
    return tableIndexesOf(state, table).find((item) => item.name === identity.index)?.keyColumns;
  }
  // A deferrable primary key is not the default identity: `rd_pkindex` needs `indimmediate`.
  const key = namedConstraints(table).find((item) => item.kind === "PrimaryKey");
  if (key === undefined || key.constraint?.properties["deferrable"] === true) {
    return undefined;
  }
  return tableIndexesOf(state, table).find((item) => item.name === key.name)?.keyColumns;
};

const withoutKey = (options: DatabaseTable["options"], key: string) =>
  Object.fromEntries(Object.entries(options).filter(([name]) => name !== key));

/**
 * The table after `change` of its indexes: the clustering index that is gone is no longer set, and
 * the replica identity whose index is gone is `NOTHING`, which is how PostgreSQL's `i` without an
 * index behaves.
 */
export const withSettledIndexProperties = (
  state: Structure,
  table: DatabaseTable,
): DatabaseTable => {
  const names = indexNames(state, table);
  let options: { readonly [key: string]: SchemaValue } = table.options;
  const cluster = options[clusterOnOption];
  if (typeof cluster === "string" && !names.has(cluster)) {
    options = withoutKey(options, clusterOnOption);
  }
  const identity = options[replicaIdentityOption] as
    | { readonly index?: string }
    | string
    | undefined;
  if (typeof identity === "object" && identity !== null && !names.has(identity.index!)) {
    options = { ...options, [replicaIdentityOption]: "nothing" };
  }
  return options === table.options ? table : { ...table, options };
};

/** The table with the index `name` renamed to `to` in the properties that name it. */
export const withRenamedIndexProperties = (
  table: DatabaseTable,
  name: string,
  to: string,
): DatabaseTable => {
  let options: { readonly [key: string]: SchemaValue } = table.options;
  if (options[clusterOnOption] === name) {
    options = { ...options, [clusterOnOption]: to };
  }
  const identity = options[replicaIdentityOption] as
    | { readonly index?: string }
    | string
    | undefined;
  if (typeof identity === "object" && identity !== null && identity.index === name) {
    options = { ...options, [replicaIdentityOption]: { index: to } };
  }
  return options === table.options ? table : { ...table, options };
};
