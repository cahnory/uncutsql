import type { Constraint, DatabaseTable } from "@uncutsql/core";

import type {
  PrimaryKeyTableConstraint,
  UniqueTableConstraint,
} from "../codecs/create-table/types.ts";
import type { DataType } from "./data-type.ts";
import type { ExtensionScope } from "./extensions/types.ts";
import type { ColumnTypes } from "./indexes.ts";
import { defaultOperatorClass, extensionColumnDefault } from "./operator-classes.ts";
import type { ClassScope } from "./operator-classes.ts";

/*
 * Temporal keys (ADR 0056 Decision 2.1, PGT-05-6): `UNIQUE` and `PRIMARY KEY` with `WITHOUT
 * OVERLAPS` and the `PERIOD` foreign keys that reference them. The key's index is a GiST index
 * over its columns, the last of which is a range or multirange; the other columns need a GiST
 * operator class, which `btree_gist` provides for the scalar types.
 */

/** A key of a table that is `WITHOUT OVERLAPS`. */
interface TemporalKey {
  /** Every column of the key, the temporal one last. */
  readonly columns: readonly string[];
  /** The `WITHOUT OVERLAPS` column. */
  readonly period: string;
  readonly primary: boolean;
}

/** The `WITHOUT OVERLAPS` keys among `constraints`, which are table constraints. */
const temporalKeysOf = (constraints: readonly Constraint[]): readonly TemporalKey[] =>
  constraints.flatMap((item) => {
    const period = item.properties["withoutOverlaps"];
    const columns = item.properties["columns"];
    return (item.kind === "PrimaryKey" || item.kind === "Unique") &&
      typeof period === "string" &&
      Array.isArray(columns)
      ? [{ columns: columns as readonly string[], period, primary: item.kind === "PrimaryKey" }]
      : [];
  });

/** Whether a constraint of a table is a key `WITHOUT OVERLAPS`, which is not a plain unique key. */
export const isTemporalKey = (item: Constraint): boolean =>
  (item.kind === "PrimaryKey" || item.kind === "Unique") &&
  item.properties["withoutOverlaps"] !== undefined;

const typeText = (type: DataType): string => `${type.name}${"[]".repeat(type.dimensions ?? 0)}`;

const isRange = (type: DataType): boolean =>
  type.schema === undefined && type.dimensions === undefined && type.name.endsWith("range");

/** A problem of a temporal key, with the diagnostic code and PostgreSQL's message. */
export interface TemporalKeyProblem {
  readonly code: "IncompatibleChange" | "UndeclaredOperatorClass";
  readonly column?: string;
  readonly message: string;
}

/**
 * What PostgreSQL refuses in a key `WITHOUT OVERLAPS`, in its order: fewer than two columns, a last
 * column that is not a range or multirange, then a scalar column without a GiST operator class,
 * which the built-in classes or a declared `btree_gist` provide. A column of unknown type is not
 * checked.
 */
export const temporalKeyProblems = (
  item: PrimaryKeyTableConstraint | UniqueTableConstraint,
  columnTypes: ColumnTypes,
  scope: ExtensionScope,
  declared?: ClassScope,
): readonly TemporalKeyProblem[] => {
  if (item.withoutOverlaps !== true) {
    return [];
  }
  if (item.columns.length < 2) {
    return [
      {
        code: "IncompatibleChange",
        message: "constraint using WITHOUT OVERLAPS needs at least two columns",
      },
    ];
  }
  const last = item.columns[item.columns.length - 1]!;
  const lastType = columnTypes(last);
  if (lastType !== undefined && !isRange(lastType)) {
    return [
      {
        code: "IncompatibleChange",
        column: last,
        message: `column "${last}" in WITHOUT OVERLAPS is not a range or multirange type`,
      },
    ];
  }
  for (const column of item.columns.slice(0, -1)) {
    const type = columnTypes(column);
    if (type === undefined || defaultOperatorClass("gist", type, declared) !== undefined) {
      continue;
    }
    const provided = extensionColumnDefault("gist", type, declared);
    const provider = provided === undefined ? undefined : scope.earlier(provided.extension.name);
    if (provider === undefined) {
      return [
        {
          code: "UndeclaredOperatorClass",
          column,
          message: `data type ${typeText(type)} has no default operator class for access method "gist"`,
        },
      ];
    }
    scope.used?.(provider);
  }
  return [];
};

/** The PostgreSQL 18 actions of a `PERIOD` foreign key: only `NO ACTION`, the default. */
export const periodActionProblem = (
  onDelete: string | undefined,
  onUpdate: string | undefined,
): { readonly code: string; readonly message: string } | undefined =>
  onDelete !== undefined
    ? {
        code: "IncompatibleChange",
        message: "unsupported ON DELETE action for foreign key constraint using PERIOD",
      }
    : onUpdate !== undefined
      ? {
          code: "IncompatibleChange",
          message: "unsupported ON UPDATE action for foreign key constraint using PERIOD",
        }
      : undefined;

/**
 * Why a foreign key cannot reference `parent` for the `PERIOD` rules of PostgreSQL 18, or
 * `undefined` when it can as far as these rules go. `written` are the listed referenced columns
 * (empty for the primary key), `period` says the key uses `PERIOD` and `name` is the parent's name.
 * The plain key lookup of a key without `PERIOD` is the caller's.
 */
export const periodReferenceProblem = (
  parent: DatabaseTable,
  name: string,
  written: readonly string[],
  period: boolean,
  hasPrimaryKey: boolean,
): { readonly code: string; readonly message: string } | undefined => {
  const keys = temporalKeysOf(parent.constraints);
  const asPrimary = keys.some(
    (key) =>
      key.primary &&
      (written.length === 0 ||
        (key.columns.length === written.length &&
          key.columns.every((column) => written.includes(column)))),
  );
  const incompatible = (message: string) => ({ code: "IncompatibleChange", message });
  if (!period && written.length === 0) {
    return asPrimary
      ? incompatible(
          "foreign key uses PERIOD on the referenced table but not the referencing table",
        )
      : undefined;
  }
  if (!period) {
    return asPrimary
      ? incompatible(
          "foreign key must use PERIOD when referencing a primary key using WITHOUT OVERLAPS",
        )
      : undefined;
  }
  if (written.length === 0) {
    return hasPrimaryKey && !asPrimary
      ? incompatible("could not identify an overlaps operator for foreign key")
      : undefined;
  }
  const last = written[written.length - 1];
  return keys.some(
    (key) =>
      key.period === last &&
      key.columns.length === written.length &&
      key.columns.every((column) => written.includes(column)),
  )
    ? undefined
    : {
        code: "MissingReferencedKey",
        message: `there is no unique constraint matching given keys for referenced table "${name}"`,
      };
};
