import { historicIncompatibleTypes, mysqlLowering } from "@uncutsql/mysql";
import type { LoweringProfile, MysqlLowering } from "@uncutsql/mysql";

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

/**
 * MariaDB 12.3.4's lowering profile. P16: `DROP TABLE a, b` can drop `a` and fail on `b`. ADR
 * 0012 revision (DIA-11-12): `DROP CHECK` is a parse error, `DROP CONSTRAINT` drops a check.
 */
const mariadbLoweringProfile: LoweringProfile = Object.freeze({
  derivedNames: mariadbDerivedNames,
  dropCheck: "dropConstraint",
  dropTables: "perTable",
  // MariaDB pins the historic foreign-key type comparison — numeric name, sign, precision and
  // scale all compared — explicitly: the rule is shared through mysqlLowering, whose merge would
  // otherwise inherit MySQL's native alignment of 2026-12-24. MariaDB's own server behavior is
  // not yet proven and approved, so its previous refusals and their precedence are preserved.
  incompatibleTypes: historicIncompatibleTypes,
  model: mariadbModelProfile,
  // REFERENTIAL_CONSTRAINTS reports an omitted action as RESTRICT (DIA-11-14).
  omittedAction: "RESTRICT",
  renameRule: mariadbRenameRule,
  scriptHeader: mariadbScriptHeader,
});

const lowering: MysqlLowering = mysqlLowering(mariadbLoweringProfile);

/** Lowers a migration to MariaDB statements: MySQL's lowering under MariaDB's profile. */
export const lowerMigration: MysqlLowering["lowerMigration"] = lowering.lowerMigration;

/** Writes a plan as a MariaDB script. */
export const encodeMigration: MysqlLowering["encodeMigration"] = lowering.encodeMigration;

/** The canonical form of a model, with MariaDB's names, key-part rule and charsets. */
export const canonicalDatabaseSchema: MysqlLowering["canonicalDatabaseSchema"] =
  lowering.canonicalDatabaseSchema;
