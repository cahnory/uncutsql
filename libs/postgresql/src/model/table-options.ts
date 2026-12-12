import type { DatabaseTable, SchemaValue } from "@uncutsql/core";

import type { StorageParameter, StorageValue } from "../codecs/create-table/types.ts";
import { tableStorageParameters } from "./storage-parameters.ts";

/*
 * The structural properties of a table, as `postgresql:` keys of `DatabaseTable.options` (ADR 0056
 * Decisions 2 and 3). A property equal to PostgreSQL's default is absent.
 */

export const unloggedOption = "postgresql:unlogged";
const accessMethodOption = "postgresql:accessMethod";
const parametersOption = "postgresql:parameters";
const tablespaceOption = "postgresql:tablespace";

/** The access method and tablespace PostgreSQL uses when none is written. */
const defaultAccessMethod = "heap";
const defaultTablespace = "pg_default";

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
const knownKeys = [unloggedOption, accessMethodOption, parametersOption, tablespaceOption] as const;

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
    kept[key] = value;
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
