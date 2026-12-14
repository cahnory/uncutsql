import type { Constraint } from "@uncutsql/core";

import type { StorageParameter } from "../codecs/create-table/types.ts";
import { compressionKind, optionsKind, statisticsKind, storageKind } from "./constraints.ts";
import { isEnumDataType } from "./data-type.ts";
import type { DataType, DataTypeName } from "./data-type.ts";
import { extensionType } from "./extensions/catalog.ts";
import { defaultNamespace } from "./identity.ts";
import { columnAttributeOptions } from "./storage-parameters.ts";

/*
 * The column properties of ADR 0056 Decision 2 (PGT-04): `STORAGE`, `COMPRESSION`, `SET STATISTICS`
 * and `SET (…)`, checked as PostgreSQL 18 checks them (`GetAttributeStorage`,
 * `GetAttributeCompression`, `ATExecSetStatistics`, `ATExecSetOptions` in `tablecmds.c`). An entry
 * is absent when it holds the default.
 */

export type Storage = "EXTENDED" | "EXTERNAL" | "MAIN" | "PLAIN";

/** `pg_type.typstorage` of the built-in types the model holds. */
const builtinStorage: Readonly<Record<DataTypeName, Storage>> = {
  bigint: "PLAIN",
  boolean: "PLAIN",
  bytea: "EXTENDED",
  character: "EXTENDED",
  "character varying": "EXTENDED",
  date: "PLAIN",
  datemultirange: "EXTENDED",
  daterange: "EXTENDED",
  "double precision": "PLAIN",
  int4multirange: "EXTENDED",
  int4range: "EXTENDED",
  int8multirange: "EXTENDED",
  int8range: "EXTENDED",
  integer: "PLAIN",
  interval: "PLAIN",
  json: "EXTENDED",
  jsonb: "EXTENDED",
  numeric: "MAIN",
  nummultirange: "EXTENDED",
  numrange: "EXTENDED",
  real: "PLAIN",
  smallint: "PLAIN",
  text: "EXTENDED",
  "timestamp without time zone": "PLAIN",
  "timestamp with time zone": "PLAIN",
  "time without time zone": "PLAIN",
  "time with time zone": "PLAIN",
  tsmultirange: "EXTENDED",
  tsrange: "EXTENDED",
  tstzmultirange: "EXTENDED",
  tstzrange: "EXTENDED",
  tsvector: "EXTENDED",
  uuid: "PLAIN",
};

/**
 * The default storage of a column of `type` (`typstorage`): every array is `EXTENDED`, an enum is
 * `PLAIN`, an extension type has the storage of its catalog entry. `undefined` for a type the
 * model does not know, whose written storage is recorded as is.
 */
export const typeStorage = (type: DataType): Storage | undefined => {
  if ((type.dimensions ?? 0) > 0) {
    return "EXTENDED";
  }
  if (isEnumDataType(type)) {
    return "PLAIN";
  }
  if (type.schema !== undefined) {
    return extensionType(type.name)?.value.storage;
  }
  return Object.hasOwn(builtinStorage, type.name)
    ? builtinStorage[type.name as DataTypeName]
    : undefined;
};

/** The type as `format_type_be` writes it in a message: qualified outside `public`, no modifiers. */
const typeLabel = (type: DataType): string =>
  `${type.schema === undefined || type.schema === defaultNamespace ? "" : `${type.schema}.`}${type.name}${"[]".repeat(type.dimensions ?? 0)}`;

/** An entry, or `undefined` when it holds the default; or the refusal of PostgreSQL. */
export type Checked = { readonly entry: Constraint | undefined } | { readonly refusal: string };

const storages: readonly Storage[] = ["EXTENDED", "EXTERNAL", "MAIN", "PLAIN"];

/** The `Storage` entry after `STORAGE name` on a column of `type` (`null` when its type is invalid). */
export const storageEntry = (type: DataType | null, name: string): Checked => {
  const upper = name.toUpperCase();
  const mode = storages.find((item) => item === upper);
  if (mode === undefined && upper !== "DEFAULT") {
    return { refusal: `invalid storage type "${name}"` };
  }
  if (mode === undefined) {
    return { entry: undefined };
  }
  const natural = type === null ? undefined : typeStorage(type);
  if (type !== null && natural === "PLAIN" && mode !== "PLAIN") {
    return { refusal: `column data type ${typeLabel(type)} can only have storage PLAIN` };
  }
  return {
    entry: mode === natural ? undefined : { kind: storageKind, properties: { storage: mode } },
  };
};

const methods: readonly string[] = ["pglz", "lz4"];

/**
 * The `Compression` entry after `COMPRESSION name` on a column of `type`. `lz4` is accepted: a
 * server built without it refuses it when the migration runs.
 */
export const compressionEntry = (type: DataType | null, name: string): Checked => {
  if (name === "default") {
    return { entry: undefined };
  }
  if (type !== null && typeStorage(type) === "PLAIN") {
    return { refusal: `column data type ${typeLabel(type)} does not support compression` };
  }
  return methods.includes(name)
    ? { entry: { kind: compressionKind, properties: { method: name } } }
    : { refusal: `invalid compression method "${name}"` };
};

const maxStatisticsTarget = 10000;

/** The `Statistics` entry after `SET STATISTICS target`: absent for `DEFAULT` and -1. */
export const statisticsEntry = (target: string | undefined): Checked => {
  const value = target === undefined ? -1 : Number(target);
  if (value < -1) {
    return { refusal: `statistics target ${value} is too low` };
  }
  return {
    entry:
      value === -1
        ? undefined
        : {
            kind: statisticsKind,
            properties: { target: Math.min(value, maxStatisticsTarget) },
          },
  };
};

/** The `Options` entry after `SET (…)` or `RESET (…)` over the current entry. */
export const optionsEntry = (
  current: Constraint | undefined,
  parameters: readonly StorageParameter[],
  reset: boolean,
): Checked => {
  const stored = current?.properties["options"];
  const checked = columnAttributeOptions(
    Array.isArray(stored) ? (stored as readonly string[]) : [],
    parameters,
    reset,
  );
  if ("refusal" in checked) {
    return checked;
  }
  return {
    entry:
      checked.parameters.length === 0
        ? undefined
        : { kind: optionsKind, properties: { options: [...checked.parameters] } },
  };
};

/**
 * The entries of a column definition that writes `STORAGE` and `COMPRESSION`, in this order, or
 * the first refusal: PostgreSQL checks the storage, then the compression.
 */
export const definedEntries = (
  type: DataType | null,
  written: { readonly compression?: string | undefined; readonly storage?: string | undefined },
): { readonly entries: readonly Constraint[] } | { readonly refusal: string } => {
  const entries: Constraint[] = [];
  for (const checked of [
    written.storage === undefined ? undefined : storageEntry(type, written.storage),
    written.compression === undefined ? undefined : compressionEntry(type, written.compression),
  ]) {
    if (checked === undefined) {
      continue;
    }
    if ("refusal" in checked) {
      return checked;
    }
    if (checked.entry !== undefined) {
      entries.push(checked.entry);
    }
  }
  return { entries };
};
