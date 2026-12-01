import { tableKey } from "@uncutsql/core";
import type { DatabaseTable } from "@uncutsql/core";
import { mysqlModel } from "@uncutsql/mysql";
import type { ConstraintNameScope, ModelProfile, MysqlModel, UsableKeyPart } from "@uncutsql/mysql";

import { mariadbCharsets } from "./charsets.ts";

/*
 * MariaDB's model profile (ADR 0012 Decision 4, rows 14, 15, 23 and 24 after P9, P12 and P13),
 * applied to MySQL's model. The option keys stay `mysql:charset` and `mysql:collation`.
 */

/**
 * The names a table's `CHECK` and `FOREIGN KEY` constraints claim. A foreign key's name is its
 * constraint name, else its `index_name` (P13), so two `FOREIGN KEY fx` collide.
 */
export const constraintNames = (table: DatabaseTable): readonly string[] =>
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

/** MariaDB 12.3.4's model profile. */
export const mariadbModelProfile: ModelProfile = Object.freeze({
  charsets: mariadbCharsets,
  constraintNameScope: mariadbConstraintNameScope,
  usableKeyPart: mariadbUsableKeyPart,
});

const model: MysqlModel = mysqlModel(mariadbModelProfile);

/**
 * Maps a MariaDB schema document to the shared model: MySQL's mapping, with MariaDB's charset
 * table, per-table constraint names and `DESC`-covering key parts.
 */
export const toDatabaseSchema: MysqlModel["toDatabaseSchema"] = model.toDatabaseSchema;

/** Writes a model back as MariaDB statements, under the same profile. */
export const fromDatabaseSchema: MysqlModel["fromDatabaseSchema"] = model.fromDatabaseSchema;
