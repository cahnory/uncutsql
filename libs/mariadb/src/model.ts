import { tableKey } from "@uncutsql/core";
import type { DatabaseColumn, DatabaseTable } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";
import { mysqlModel } from "@uncutsql/mysql";
import type {
  AddedNameContext,
  AddedNames,
  ConstraintNameScope,
  DerivedNameContext,
  DerivedNames,
  ImpliedIndexType,
  ModelProfile,
  MysqlModel,
  RenameRule,
  UsableKeyPart,
} from "@uncutsql/mysql";

import { mariadbCharsets } from "./charsets.ts";

/*
 * MariaDB's model profile (ADR 0012 Decision 4, rows 14, 15, 23 and 24 after P9, P12 and P13),
 * applied to MySQL's model. The option keys stay `mysql:charset` and `mysql:collation`.
 */

/**
 * The names a table's `CHECK` and `FOREIGN KEY` constraints claim. A foreign key's name is its
 * constraint name, else its `index_name` (P13), so two `FOREIGN KEY fx` collide.
 */
const constraintNames = (table: DatabaseTable): readonly string[] =>
  [...table.constraints, ...table.columns.flatMap((column) => column.constraints)].flatMap(
    (item) => {
      const name =
        item.kind === "Check"
          ? item.properties["name"]
          : item.kind === "ForeignKey"
            ? (item.properties["name"] ?? item.properties["index"])
            : undefined;
      return typeof name === "string" ? [name] : [];
    },
  );

/** Since 12.1, `CHECK` and foreign-key names are unique per table, not per database (P12). */
export const mariadbConstraintNameScope: ConstraintNameScope = Object.freeze({
  names: constraintNames,
  scope: tableKey,
  within: "its table",
});

/** A `DESC` key part covers a foreign key; a prefix does not (P13). */
export const mariadbUsableKeyPart: UsableKeyPart = (term) => term.length === undefined;

/** InnoDB's longest BTREE key, in bytes; a longer unique key is stored as HASH. */
const maxBtreeKeyBytes = 3072;

/** The most bytes a character takes in each charset of the subset. */
const charsetBytes: Readonly<Record<string, number>> = Object.freeze({
  ascii: 1,
  latin1: 1,
  utf8mb3: 3,
  utf8mb4: 4,
});

const textTypes = new Set(["tinytext", "text", "mediumtext", "longtext"]);
const blobTypes = new Set(["tinyblob", "blob", "mediumblob", "longblob"]);

/** The key bytes of fixed-size types (the integer sizes follow the PGA-08-11-b probes). */
const fixedBytes: Readonly<Record<string, number>> = Object.freeze({
  bigint: 8,
  boolean: 1,
  date: 3,
  double: 8,
  float: 4,
  int: 4,
  mediumint: 3,
  smallint: 2,
  tinyint: 1,
  year: 1,
});

/**
 * The key bytes of one key part, or `undefined` when they cannot be told (an unknown charset,
 * type or term). A part without a prefix on a TEXT or BLOB column is `Infinity`.
 */
const partBytes = (
  term: unknown,
  column: (key: string) => DatabaseColumn | undefined,
): number | undefined => {
  if (!isRecord(term) || typeof term["column"] !== "string") {
    return undefined;
  }
  const type = column(term["column"])?.dataType;
  if (!isRecord(type) || typeof type["name"] !== "string") {
    return undefined;
  }
  const name = type["name"];
  const prefix = typeof term["length"] === "number" ? term["length"] : undefined;
  const length = prefix ?? (typeof type["length"] === "number" ? type["length"] : undefined);
  if (textTypes.has(name) || blobTypes.has(name)) {
    if (prefix === undefined) {
      return Infinity;
    }
  }
  if (name === "char" || name === "varchar" || textTypes.has(name)) {
    const bytes = typeof type["charset"] === "string" ? charsetBytes[type["charset"]] : undefined;
    return bytes === undefined || length === undefined ? undefined : length * bytes;
  }
  if (name === "binary" || name === "varbinary" || blobTypes.has(name)) {
    return length;
  }
  return fixedBytes[name];
};

/**
 * ADR 0021 Decision 2, confirmed by the PGA-08-11-b probes: MariaDB stores a `UNIQUE` key as
 * `HASH` when a part is a TEXT or BLOB column without a prefix, or when its key bytes (characters
 * × the charset's most bytes, binary lengths, integer sizes) exceed 3072. A key whose bytes cannot
 * be told (an unresolved charset, a decimal or temporal part) is implied only by the first rule.
 */
const mariadbImpliedIndexType: ImpliedIndexType = (index, column) => {
  if (!index.unique) {
    return undefined;
  }
  let total = 0;
  let known = true;
  for (const term of index.terms) {
    const bytes = partBytes(term, column);
    if (bytes === Infinity) {
      return "HASH";
    }
    if (bytes === undefined) {
      known = false;
    } else {
      total += bytes;
    }
  }
  return known && total > maxBtreeKeyBytes ? "HASH" : undefined;
};

/** P14: `RENAME TABLE` keeps every constraint name. */
export const mariadbRenameRule: RenameRule = (name) => name;

/** `CONSTRAINT_<n>`: a table-level `CHECK` that declares no name. */
const checkName = (n: number): string => `CONSTRAINT_${n}`;

/** A column's `CHECK` takes its name; a table's, the lowest free `CONSTRAINT_<n>`. */
const derivedCheck = ({ column, taken }: Pick<DerivedNameContext, "column" | "taken">): string => {
  if (column !== undefined) {
    return column;
  }
  let n = 1;
  while (taken(checkName(n))) {
    n += 1;
  }
  return checkName(n);
};

/**
 * P12 and P13: a column-level `CHECK` is named after its column, a table-level one
 * `CONSTRAINT_<n>` with the lowest number free in the table. A foreign key takes its
 * `index_name`, else `1`, `2`, … counting only the table's foreign keys with neither.
 */
export const mariadbDerivedNames: DerivedNames = Object.freeze({
  check: derivedCheck,
  foreignKey: ({ constraint, previous }: DerivedNameContext) => {
    const index = constraint.properties["index"];
    if (typeof index === "string") {
      return index;
    }
    const numbered = previous.filter(
      (item) =>
        item.kind === "ForeignKey" &&
        item.derived &&
        typeof item.constraint.properties["index"] !== "string",
    );
    return String(numbered.length + 1);
  },
});

/**
 * The names `ALTER TABLE` gives (S6-5 probes): checks as in `CREATE TABLE`, the names the
 * statement drops being free again; a foreign key its `index_name`, else the number after the
 * highest numeric foreign-key name of the table, those the statement drops included.
 */
const mariadbAddedNames: AddedNames = Object.freeze({
  check: derivedCheck,
  foreignKey: ({ constraint, dropped, previous }: AddedNameContext) => {
    const index = constraint.properties["index"];
    if (typeof index === "string") {
      return index;
    }
    const names = previous.flatMap((item) => (item.kind === "ForeignKey" ? [item.name] : []));
    const numbers = [...names, ...dropped].filter((name) => /^[1-9]\d*$/.test(name)).map(Number);
    return String(Math.max(0, ...numbers) + 1);
  },
});

/** MariaDB 12.3.4's model profile. */
export const mariadbModelProfile: ModelProfile = Object.freeze({
  addedNames: mariadbAddedNames,
  charsets: mariadbCharsets,
  columnChecks: "attribute",
  constraintNameScope: mariadbConstraintNameScope,
  derivedNames: mariadbDerivedNames,
  dropListOrder: "childrenFirst",
  foreignKeyReplacement: "accepted",
  impliedIndexType: mariadbImpliedIndexType,
  indexTypes: Object.freeze(["HASH" as const]),
  renameRule: mariadbRenameRule,
  subsetName: "MariaDB",
  // MariaDB reads no data statements: the model refuses them even when a caller bypasses the
  // grammar hook and hands it the AST directly.
  supportsDataStatements: false,
  // MYF-03: external declarations are a MySQL-only capability in this roadmap; the model refuses
  // them even when a caller bypasses the grammar hook and hands it the AST directly.
  supportsExternalTables: false,
  usableKeyPart: mariadbUsableKeyPart,
});

const model: MysqlModel = mysqlModel(mariadbModelProfile);

/**
 * Maps a MariaDB schema document to the shared model: MySQL's mapping, with MariaDB's charset
 * table, per-table constraint names and `DESC`-covering key parts.
 */
export const toDatabaseSchema: MysqlModel["toDatabaseSchema"] = model.toDatabaseSchema;

/**
 * MariaDB's normal form (ADR 0036 Decision 5): MySQL's, with MariaDB's derived names and
 * key-part rule.
 */
export const normalizeSchema: MysqlModel["normalizeSchema"] = model.normalizeSchema;

/** Writes a model back as MariaDB statements, under the same profile. */
export const fromDatabaseSchema: MysqlModel["fromDatabaseSchema"] = model.fromDatabaseSchema;
