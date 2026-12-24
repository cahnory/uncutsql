import type { DatabaseTable, SchemaValue } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import { isOwnerWord } from "../codecs/alter-table.ts";
import type { AlterTableMoveAll, AlterTablePropertyAction } from "../codecs/alter-table.ts";
import type { StorageParameter, StorageValue } from "../codecs/create-table/types.ts";
import { memberOfKey, ownerOption } from "./identity.ts";
import { tableStorageParameters } from "./storage-parameters.ts";

/*
 * The structural properties of a table, as `postgresql:` keys of `DatabaseTable.options` (ADR 0056
 * Decisions 2 and 3). A property equal to PostgreSQL's default is absent.
 */

export const unloggedOption = "postgresql:unlogged";
export const accessMethodOption = "postgresql:accessMethod";
export const parametersOption = "postgresql:parameters";
export const tablespaceOption = "postgresql:tablespace";
export const replicaIdentityOption = "postgresql:replicaIdentity";
export const clusterOnOption = "postgresql:clusterOn";
export const rowSecurityOption = "postgresql:rowSecurity";
export const forceRowSecurityOption = "postgresql:forceRowSecurity";
/** The parents of a table, in `INHERITS` order (ADR 0056 Decision 4.6). */
export const inheritsOption = "postgresql:inherits";
/** The strategy and key of a partitioned table (ADR 0056 Decision 5.7). */
export const partitionByOption = "postgresql:partitionBy";
/** The parent and bound of a partition (ADR 0056 Decision 5.7). */
export const partitionOfOption = "postgresql:partitionOf";
/** The composite type of a typed table, `{ name, schema }` (ADR 0057 Decision 5.8). */
export const ofTypeOption = "postgresql:ofType";
/** The server of a foreign table, `{ name }`: it marks the table as foreign (ADR 0073 Decision 9.1). */
export const serverOption = "postgresql:server";
/** The `OPTIONS` of a foreign table, an ordered `{ name, value }` list, absent when empty. */
export const foreignOptionsOption = "postgresql:options";

/** The access method and tablespace PostgreSQL uses when none is written. */
const defaultAccessMethod = "heap";
export const defaultTablespace = "pg_default";

/** The properties a `CREATE TABLE` or `CREATE TABLE … AS` writes. */
export interface TableProperties {
  readonly parameters?: readonly StorageParameter[] | undefined;
  readonly tablespace?: string | undefined;
  readonly unlogged?: boolean | undefined;
  readonly using?: string | undefined;
}

/**
 * The options of a new table, or the refusal of PostgreSQL for its storage parameters. The access
 * method and the tablespace are recorded, not checked against a server (ADR 0056 Decision 3.1).
 */
export const tableOptionsOf = (
  properties: TableProperties,
): { readonly options: DatabaseTable["options"] } | { readonly refusal: string } => {
  const checked =
    properties.parameters === undefined
      ? { parameters: [] }
      : tableStorageParameters(properties.parameters);
  if ("refusal" in checked) {
    return checked;
  }
  return {
    options: {
      ...(properties.unlogged === true ? { [unloggedOption]: true } : {}),
      ...(properties.using === undefined || properties.using === defaultAccessMethod
        ? {}
        : { [accessMethodOption]: properties.using }),
      ...(checked.parameters.length === 0 ? {} : { [parametersOption]: [...checked.parameters] }),
      ...(properties.tablespace === undefined || properties.tablespace === defaultTablespace
        ? {}
        : { [tablespaceOption]: properties.tablespace }),
    },
  };
};

/** The option keys of a table that this module owns, in the order `CREATE TABLE` writes them. */
export const knownKeys = [
  unloggedOption,
  accessMethodOption,
  parametersOption,
  tablespaceOption,
  ownerOption,
  memberOfKey,
  replicaIdentityOption,
  clusterOnOption,
  rowSecurityOption,
  forceRowSecurityOption,
  inheritsOption,
  partitionByOption,
  partitionOfOption,
  ofTypeOption,
  serverOption,
  foreignOptionsOption,
] as const;

/**
 * Whether the owner of a table with `options` is the one a role of `OWNER TO` or `OWNED BY`
 * denotes: an owner word is the running role, which owns a table with no recorded owner (ADR 0056
 * Decision 3.1).
 */
const ownedBy = (options: DatabaseTable["options"] | undefined, role: string): boolean => {
  const owner = options?.[ownerOption];
  return isOwnerWord(role) ? owner === undefined : owner === role;
};

/** The access method of a table: `heap` when none is recorded. */
export const accessMethodOf = (options: DatabaseTable["options"] | undefined): string => {
  const method = options?.[accessMethodOption];
  return typeof method === "string" ? method : defaultAccessMethod;
};

/** The tablespace of a table: `pg_default` when none is recorded. */
export const tablespaceOf = (options: DatabaseTable["options"] | undefined): string => {
  const tablespace = options?.[tablespaceOption];
  return typeof tablespace === "string" ? tablespace : defaultTablespace;
};

/**
 * Whether `ALTER TABLE ALL IN TABLESPACE` moves a table with `options`: it is in the tablespace
 * (`pg_default` when none is recorded), owned by one of the `OWNED BY` roles if any, and the target
 * is another tablespace.
 */
export const movedByAll = (
  options: DatabaseTable["options"] | undefined,
  statement: Pick<AlterTableMoveAll, "owners" | "tablespace" | "target">,
): boolean =>
  tablespaceOf(options) === statement.tablespace &&
  statement.tablespace !== statement.target &&
  ownedByAny(options, statement.owners);

/**
 * Whether a table with `options` is owned by one of the `OWNED BY` `roles`; any table is when none
 * is written. `ALTER INDEX ALL IN TABLESPACE` reads the owner of the index's table.
 */
export const ownedByAny = (
  options: DatabaseTable["options"] | undefined,
  roles: readonly string[] | undefined,
): boolean => roles === undefined || roles.some((role) => ownedBy(options, role));

/** `options` with `key` set to `value`, or without it when `value` is undefined. */
const withOption = (
  options: DatabaseTable["options"],
  key: string,
  value: SchemaValue | undefined,
): NonNullable<DatabaseTable["options"]> => {
  const next: Record<string, SchemaValue> = {};
  for (const [name, item] of Object.entries(options ?? {})) {
    if (name !== key) {
      next[name] = item;
    }
  }
  if (value !== undefined) {
    next[key] = value;
  }
  return next;
};

/** The key of a stored `name=value` parameter text, `toast.` prefix included. */
export const parameterKey = (text: string): string => text.slice(0, text.indexOf("="));

/**
 * The options of a table after one `SET LOGGED | UNLOGGED`, `SET ACCESS METHOD`, `SET TABLESPACE`,
 * `SET (…)`, `RESET (…)` or `SET WITHOUT OIDS`, or the refusal of PostgreSQL for its parameters. A
 * default (`heap`, `pg_default`) is absent; `SET (…)` merges by name; `RESET (…)` removes by name
 * and, as PostgreSQL, checks no name.
 */
export const alteredTableOptions = (
  options: DatabaseTable["options"],
  action: Exclude<AlterTablePropertyAction, { readonly _tag: "ClusterOn" | "ReplicaIdentity" }>,
): { readonly options: NonNullable<DatabaseTable["options"]> } | { readonly refusal: string } => {
  switch (action._tag) {
    case "OwnerTo":
      return {
        options: withOption(
          options,
          ownerOption,
          isOwnerWord(action.role) ? undefined : action.role,
        ),
      };
    case "SetWithoutCluster":
      return { options: withOption(options, clusterOnOption, undefined) };
    case "SetPersistence":
      return {
        options: withOption(
          options,
          unloggedOption,
          action.persistence === "UNLOGGED" || undefined,
        ),
      };
    case "SetAccessMethod":
      return {
        options: withOption(
          options,
          accessMethodOption,
          action.method === undefined || action.method === defaultAccessMethod
            ? undefined
            : action.method,
        ),
      };
    case "SetTablespace":
      return {
        options: withOption(
          options,
          tablespaceOption,
          action.tablespace === defaultTablespace ? undefined : action.tablespace,
        ),
      };
    case "SetWithoutOids":
      return { options: { ...options } };
    case "SetRowSecurity":
      return { options: withOption(options, rowSecurityOption, action.enabled || undefined) };
    case "SetForceRowSecurity":
      return { options: withOption(options, forceRowSecurityOption, action.forced || undefined) };
    case "SetParameters": {
      const checked = tableStorageParameters(action.parameters, true);
      if ("refusal" in checked) {
        return checked;
      }
      const replaced = new Set(checked.parameters.map(parameterKey));
      const current = options?.[parametersOption];
      const kept = (Array.isArray(current) ? (current as readonly string[]) : []).filter(
        (text) => !replaced.has(parameterKey(text)),
      );
      const merged = [...kept, ...checked.parameters].toSorted(compareCodePoints);
      return {
        options: withOption(options, parametersOption, merged.length === 0 ? undefined : merged),
      };
    }
    case "ResetParameters": {
      if (action.parameters.some((item) => item.value !== undefined)) {
        return { refusal: "RESET must not include values for parameters" };
      }
      const removed = new Set(
        action.parameters.map((item) =>
          item.namespace === undefined
            ? item.name
            : item.namespace === "toast"
              ? `toast.${item.name}`
              : `${item.namespace}.${item.name}`,
        ),
      );
      const current = options?.[parametersOption];
      const kept = (Array.isArray(current) ? (current as readonly string[]) : []).filter(
        (text) => !removed.has(parameterKey(text)),
      );
      return {
        options: withOption(options, parametersOption, kept.length === 0 ? undefined : kept),
      };
    }
  }
};

/** The table options of the known keys, canonicalized: absent defaults, a sorted parameter list. */
export const canonicalTableOptions = (
  options: DatabaseTable["options"],
): NonNullable<DatabaseTable["options"]> => {
  const kept: Record<string, SchemaValue> = {};
  for (const key of knownKeys) {
    const value = options?.[key];
    if (value === undefined || value === false || value === null) {
      continue;
    }
    if (key === accessMethodOption && value === defaultAccessMethod) {
      continue;
    }
    if (key === tablespaceOption && value === defaultTablespace) {
      continue;
    }
    if (key === parametersOption) {
      if (!Array.isArray(value) || value.length === 0) {
        continue;
      }
      kept[key] = [...(value as readonly string[])].toSorted();
      continue;
    }
    // The `OPTIONS` of a foreign table are kept by name: their written order is not state.
    kept[key] =
      key === foreignOptionsOption && Array.isArray(value)
        ? (value as readonly { readonly name: string }[]).toSorted((left, right) =>
            compareCodePoints(left.name, right.name),
          )
        : value;
  }
  return kept;
};

const bareWord = /^[a-z_][a-z0-9_]*$/;
const numberLexeme = /^-?(?:(?:0|[1-9]\d*)|\d+\.\d*|\.\d+|(?:\d+\.?\d*|\.\d+)[eE][+-]?\d+)$/;

/** The `WITH (…)` parameter that stores `text`, a `name=value` of `reloptions`. */
export const storageParameterOf = (text: string): StorageParameter => {
  const split = text.indexOf("=");
  const key = text.slice(0, split);
  const value = text.slice(split + 1);
  const toast = key.startsWith("toast.");
  const stored: StorageValue = numberLexeme.test(value)
    ? { _tag: "Number", value }
    : bareWord.test(value)
      ? { _tag: "Word", value }
      : { _tag: "String", value };
  return {
    name: toast ? key.slice("toast.".length) : key,
    ...(toast ? { namespace: "toast" } : {}),
    value: stored,
  };
};

/** The tablespace option a partition that writes none takes from its parent, as PostgreSQL does. */
export const inheritedTablespace = (
  written: string | undefined,
  parent: DatabaseTable | undefined,
): Readonly<Record<string, SchemaValue>> => {
  const name = written === undefined ? parent?.options?.[tablespaceOption] : undefined;
  return name === undefined ? {} : { [tablespaceOption]: name };
};

/** The unlogged, access method, parameters and tablespace of a table model, for `CREATE TABLE`. */
export const tableClauses = (
  options: DatabaseTable["options"],
): {
  readonly parameters?: readonly string[];
  readonly tablespace?: string;
  readonly unlogged?: true;
  readonly using?: string;
} => {
  const method = options?.[accessMethodOption];
  const parameters = options?.[parametersOption];
  const tablespace = options?.[tablespaceOption];
  return {
    ...(Array.isArray(parameters) ? { parameters: parameters as readonly string[] } : {}),
    ...(typeof tablespace === "string" ? { tablespace } : {}),
    ...(options?.[unloggedOption] === true ? { unlogged: true as const } : {}),
    ...(typeof method === "string" ? { using: method } : {}),
  };
};

/** Whether an option key is one of the table properties of this module. */
export const isTableOption = (key: string): boolean =>
  (knownKeys as readonly string[]).includes(key);

const nonEmpty = (value: SchemaValue | undefined): boolean =>
  typeof value === "string" && value !== "";

const partitionTermKeys = new Set([
  "collation",
  "collationSchema",
  "expression",
  "opclass",
  "opclassSchema",
]);

/** Whether `value` has the shape of the `postgresql:partitionBy` option: a strategy and a key of index terms. */
export const hasPartitionByShape = (value: SchemaValue | undefined): boolean =>
  isRecord(value) &&
  Object.keys(value).length === 2 &&
  (value["strategy"] === "hash" || value["strategy"] === "list" || value["strategy"] === "range") &&
  Array.isArray(value["key"]) &&
  value["key"].length > 0 &&
  value["key"].every(
    (term) =>
      isRecord(term) &&
      Object.keys(term).every((key) => partitionTermKeys.has(key)) &&
      isRecord(term["expression"]) &&
      (term["collation"] === undefined || nonEmpty(term["collation"] as SchemaValue)) &&
      (term["opclass"] === undefined || nonEmpty(term["opclass"] as SchemaValue)) &&
      (term["opclassSchema"] === undefined ||
        (term["opclass"] !== undefined && nonEmpty(term["opclassSchema"] as SchemaValue))),
  );

const isDatumList = (value: SchemaValue | undefined): boolean =>
  Array.isArray(value) && value.length > 0 && value.every((item) => nonEmpty(item));

/**
 * Whether `value` has the shape of the `postgresql:partitionOf` option: the name and schema of the
 * parent and a bound, `"default"`, `{ in }`, `{ from, to }` or `{ modulus, remainder }`.
 */
const hasPartitionOfShape = (value: SchemaValue | undefined): boolean => {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 3 ||
    !nonEmpty(value["name"] as SchemaValue) ||
    !nonEmpty(value["schema"] as SchemaValue)
  ) {
    return false;
  }
  const bound = value["bound"];
  if (bound === "default") {
    return true;
  }
  if (!isRecord(bound)) {
    return false;
  }
  const keys = Object.keys(bound);
  return (
    (keys.length === 1 && keys[0] === "in" && isDatumList(bound["in"])) ||
    (keys.length === 2 &&
      isDatumList(bound["from"]) &&
      isDatumList(bound["to"]) &&
      (bound["from"] as readonly unknown[]).length ===
        (bound["to"] as readonly unknown[]).length) ||
    (keys.length === 2 &&
      Number.isInteger(bound["modulus"]) &&
      (bound["modulus"] as number) > 0 &&
      Number.isInteger(bound["remainder"]) &&
      (bound["remainder"] as number) >= 0 &&
      (bound["remainder"] as number) < (bound["modulus"] as number))
  );
};

/** Whether `value` has the shape the table property `key` is written with. */
const hasPropertyShape = (key: string, value: SchemaValue | undefined): boolean => {
  switch (key) {
    case unloggedOption:
    case rowSecurityOption:
    case forceRowSecurityOption:
      return value === true;
    case parametersOption:
      return (
        Array.isArray(value) &&
        value.every((item) => typeof item === "string" && item.indexOf("=") > 0)
      );
    case inheritsOption:
      return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.every(
          (item) =>
            isRecord(item) &&
            Object.keys(item).length === 2 &&
            nonEmpty(item["name"] as SchemaValue) &&
            nonEmpty(item["schema"] as SchemaValue),
        )
      );
    case partitionByOption:
      return hasPartitionByShape(value);
    case partitionOfOption:
      return hasPartitionOfShape(value);
    case ofTypeOption:
      return (
        isRecord(value) &&
        Object.keys(value).length === 2 &&
        nonEmpty(value["name"] as SchemaValue) &&
        nonEmpty(value["schema"] as SchemaValue)
      );
    case serverOption:
      return (
        isRecord(value) && Object.keys(value).length === 1 && nonEmpty(value["name"] as SchemaValue)
      );
    case foreignOptionsOption:
      return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.every(
          (item) =>
            isRecord(item) &&
            Object.keys(item).length === 2 &&
            nonEmpty(item["name"] as SchemaValue) &&
            typeof item["value"] === "string",
        )
      );
    case ownerOption:
      return nonEmpty(value) && !isOwnerWord(value as string);
    case replicaIdentityOption:
      return (
        value === "full" ||
        value === "nothing" ||
        (isRecord(value) && Object.keys(value).length === 1 && nonEmpty(value["index"]))
      );
    default:
      return nonEmpty(value);
  }
};

/**
 * The option keys of a table that PostgreSQL tables do not have: a key that is not one of the table
 * properties, or one whose value has another shape than the property's (ADR 0056 Decision 6.4).
 */
export const unsupportedOptionKeys = (
  options: DatabaseTable["options"] | undefined,
): readonly string[] =>
  Object.entries(options ?? {})
    .filter(([key, value]) => !isTableOption(key) || !hasPropertyShape(key, value))
    .map(([key]) => key);

/**
 * The `ALTER TABLE` actions that write the owner, the clustering index and the replica identity of
 * a table model, in that order, or the key whose value PostgreSQL cannot write. They follow the
 * table's indexes, which they may name.
 */
export const propertyActionsOf = (
  options: DatabaseTable["options"],
): { readonly actions: readonly AlterTablePropertyAction[] } | { readonly malformed: string } => {
  const actions: AlterTablePropertyAction[] = [];
  const owner = options?.[ownerOption];
  if (owner !== undefined) {
    if (typeof owner !== "string" || owner === "" || isOwnerWord(owner)) {
      return { malformed: ownerOption };
    }
    actions.push({ _tag: "OwnerTo", role: owner });
  }
  const cluster = options?.[clusterOnOption];
  if (cluster !== undefined) {
    if (typeof cluster !== "string" || cluster === "") {
      return { malformed: clusterOnOption };
    }
    actions.push({ _tag: "ClusterOn", index: cluster });
  }
  const identity = options?.[replicaIdentityOption];
  if (identity !== undefined) {
    const index = isRecord(identity) ? identity["index"] : undefined;
    if (identity === "full") {
      actions.push({ _tag: "ReplicaIdentity", identity: "FULL" });
    } else if (identity === "nothing") {
      actions.push({ _tag: "ReplicaIdentity", identity: "NOTHING" });
    } else if (typeof index === "string" && index !== "") {
      actions.push({ _tag: "ReplicaIdentity", identity: { index } });
    } else {
      return { malformed: replicaIdentityOption };
    }
  }
  if (options?.[rowSecurityOption] !== undefined) {
    if (options[rowSecurityOption] !== true) {
      return { malformed: rowSecurityOption };
    }
    actions.push({ _tag: "SetRowSecurity", enabled: true });
  }
  if (options?.[forceRowSecurityOption] !== undefined) {
    if (options[forceRowSecurityOption] !== true) {
      return { malformed: forceRowSecurityOption };
    }
    actions.push({ _tag: "SetForceRowSecurity", forced: true });
  }
  return { actions };
};
