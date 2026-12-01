import { mysqlLowering } from "@uncutsql/mysql";
import type {
  DerivedNameContext,
  DerivedNames,
  LoweringProfile,
  MysqlLowering,
  RenameRule,
} from "@uncutsql/mysql";

import { mariadbModelProfile } from "./model.ts";

/*
 * MariaDB's lowering profile (ADR 0012 Decision 4, rows 22, 25 and 31 after P12, P13, P14 and
 * P16), applied to MySQL's lowering. Generated-column conversions are MySQL's: only STORED ↔
 * plain and expression changes are lowered in place, which matches P11 (VIRTUAL ↔ STORED and
 * VIRTUAL ↔ plain fail with errno 1907), so the others stay `UnsupportedGeneratedChange`.
 */

/** `CONSTRAINT_<n>`: a table-level `CHECK` that declares no name. */
export const checkName = (n: number): string => `CONSTRAINT_${n}`;

/**
 * P12 and P13: a column-level `CHECK` is named after its column, a table-level one
 * `CONSTRAINT_<n>` with the lowest number free in the table. A foreign key takes its
 * `index_name`, else `1`, `2`, … counting only the table's foreign keys with neither.
 */
export const mariadbDerivedNames: DerivedNames = Object.freeze({
  check: ({ column, taken }: DerivedNameContext) => {
    if (column !== undefined) {
      return column;
    }
    let n = 1;
    while (taken(checkName(n))) {
      n += 1;
    }
    return checkName(n);
  },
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

/** P14: `RENAME TABLE` keeps every constraint name. */
export const mariadbRenameRule: RenameRule = (name) => name;

/** The first line of MariaDB's scripts. */
export const mariadbScriptHeader =
  "-- MariaDB commits each statement: a failed apply keeps the statements before it and resumes at the failed one.";

/**
 * MariaDB 12.3.4's lowering profile. P16: `DROP TABLE a, b` can drop `a` and fail on `b`. ADR
 * 0012 revision (DIA-11-12): `DROP CHECK` is a parse error, `DROP CONSTRAINT` drops a check.
 */
export const mariadbLoweringProfile: LoweringProfile = Object.freeze({
  derivedNames: mariadbDerivedNames,
  dropCheck: "dropConstraint",
  dropTables: "perTable",
  model: mariadbModelProfile,
  // Still MySQL's value: DIA-11-14's hook is set to RESTRICT by slice 9, with its native tests.
  omittedAction: "NO ACTION",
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
