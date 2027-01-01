import { isRecord } from "@uncutsql/core/utils";
import { mysqlLowering } from "@uncutsql/mysql";
import type { IncompatibleTypes, LoweringProfile, MysqlLowering } from "@uncutsql/mysql";

import { mariadbDerivedNames, mariadbModelProfile, mariadbRenameRule } from "./model.ts";

/*
 * MariaDB's lowering profile (ADR 0012 Decision 4, rows 22, 25 and 31 after P12, P13, P14 and
 * P16), applied to MySQL's lowering. Generated-column conversions are MySQL's: only STORED ↔
 * plain and expression changes are lowered in place, which matches P11 (VIRTUAL ↔ STORED and
 * VIRTUAL ↔ plain fail with errno 1907), so the others stay `UnsupportedGeneratedChange`.
 */

/** The first line of MariaDB's scripts. */
export const mariadbScriptHeader =
  "-- MariaDB commits each statement: a failed apply keeps the statements before it and resumes at the failed one.";

/** The numeric type names MariaDB compares by name, sign, precision and scale. */
const numericNames: ReadonlySet<string> = new Set([
  "bigint",
  "decimal",
  "int",
  "mediumint",
  "smallint",
  "tinyint",
]);

/**
 * MariaDB's foreign-key type rule (MYF-03 review), held here rather than inherited from MySQL's
 * native alignment, whose MariaDB behavior is not proven: integers and decimals that differ in
 * name, sign, precision or scale cannot be joined, and two columns that both carry a declared
 * charset differ on charset or collation. The model gives a charset only to character types.
 */
const incompatibleTypes: IncompatibleTypes = (left, right) => {
  if (!isRecord(left) || !isRecord(right)) {
    return false;
  }
  const name = (value: Readonly<Record<string, unknown>>) => String(value["name"]);
  const numeric = (value: Readonly<Record<string, unknown>>) => numericNames.has(name(value));
  if (numeric(left) || numeric(right)) {
    return (
      name(left) !== name(right) ||
      left["unsigned"] !== right["unsigned"] ||
      left["precision"] !== right["precision"] ||
      left["scale"] !== right["scale"]
    );
  }
  return (
    left["charset"] !== undefined &&
    right["charset"] !== undefined &&
    (left["charset"] !== right["charset"] || left["collation"] !== right["collation"])
  );
};

/**
 * MariaDB 12.3.4's lowering profile. P16: `DROP TABLE a, b` can drop `a` and fail on `b`. ADR
 * 0012 revision (DIA-11-12): `DROP CHECK` is a parse error, `DROP CONSTRAINT` drops a check.
 */
const mariadbLoweringProfile: LoweringProfile = Object.freeze({
  // MariaDB's migrations hold no data statement (ADR 0065 Decision 4.6).
  dataStatements: false,
  derivedNames: mariadbDerivedNames,
  dropCheck: "dropConstraint",
  dropTables: "perTable",
  incompatibleTypes,
  model: mariadbModelProfile,
  // REFERENTIAL_CONSTRAINTS reports an omitted action as RESTRICT (DIA-11-14).
  omittedAction: "RESTRICT",
  renameRule: mariadbRenameRule,
  scriptHeader: mariadbScriptHeader,
  // MariaDB has no type-change question: a conversion is written unguarded, with a warning.
  typeChanges: "warned",
});

const lowering: MysqlLowering = mysqlLowering(mariadbLoweringProfile);

/** Lowers a migration to MariaDB statements: MySQL's lowering under MariaDB's profile. */
export const lowerMigration: MysqlLowering["lowerMigration"] = lowering.lowerMigration;

/** Writes a plan as a MariaDB script. */
export const encodeMigration: MysqlLowering["encodeMigration"] = lowering.encodeMigration;

/** The canonical form of a model, with MariaDB's names, key-part rule and charsets. */
export const canonicalDatabaseSchema: MysqlLowering["canonicalDatabaseSchema"] =
  lowering.canonicalDatabaseSchema;
