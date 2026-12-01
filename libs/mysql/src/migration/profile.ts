import { mysqlModel } from "../database.ts";
import type { MysqlModel } from "../database.ts";
import { modelRules, mysqlModelProfile } from "../model/profile.ts";
import type { ModelProfile, ModelRules } from "../model/profile.ts";
import { mysqlDerivedNames, renamedConstraintName } from "./names.ts";
import type { DerivedNames, RenameRule } from "./names.ts";

/*
 * The lowering profile of ADR 0012 Decision 4: the data and rules that `mysqlLowering(profile)`
 * parameterizes. Each field's default is MySQL's; a derived target replaces only what differs.
 */

/**
 * How lowering drops several tables: `multiTable` writes one `DROP TABLE a, b` (atomic on
 * MySQL, ADR 0010 fact 2); `perTable` writes one `DROP TABLE` per table, in the same order.
 */
export type DropTablesForm = "multiTable" | "perTable";

/**
 * How lowering drops a `CHECK`: `dropCheck` writes `DROP CHECK name` (MySQL); `dropConstraint`
 * writes `DROP CONSTRAINT name`, which a server that rejects `DROP CHECK` accepts.
 */
export type DropCheckForm = "dropCheck" | "dropConstraint";

/** The fields of `mysqlLowering(profile)`; each is optional and defaults to MySQL's. */
export interface LoweringProfile {
  /** `CHECK` and foreign-key names for constraints that declare none. */
  readonly derivedNames: DerivedNames;
  /** How the server drops a `CHECK`. */
  readonly dropCheck: DropCheckForm;
  /** How the server writes several table drops. */
  readonly dropTables: DropTablesForm;
  /**
   * The model profile: lowering refuses what `mysqlModel(model).fromDatabaseSchema` refuses,
   * and resolves charsets, name scopes and supporting indexes under it.
   */
  readonly model: ModelProfile;
  /** The name a `CHECK` or foreign key has after `RENAME TABLE`. */
  readonly renameRule: RenameRule;
  /** The first line of every nonempty script: a `--` comment on one line. */
  readonly scriptHeader: string;
}

/** The first line of MySQL's scripts. */
export const mysqlScriptHeader =
  "-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.";

/** MySQL's lowering profile, the default of `mysqlLowering`. */
export const mysqlLoweringProfile: LoweringProfile = Object.freeze({
  derivedNames: mysqlDerivedNames,
  dropCheck: "dropCheck",
  dropTables: "multiTable",
  model: mysqlModelProfile,
  renameRule: renamedConstraintName,
  scriptHeader: mysqlScriptHeader,
});

/** A profile with its model rules built once, as the lowering functions take it. */
export interface LoweringRules {
  readonly derivedNames: DerivedNames;
  readonly dropCheck: DropCheckForm;
  readonly dropTables: DropTablesForm;
  readonly fromDatabaseSchema: MysqlModel["fromDatabaseSchema"];
  readonly model: ModelRules;
  readonly renameRule: RenameRule;
  readonly scriptHeader: string;
}

export const loweringRules = (profile: LoweringProfile): LoweringRules => ({
  derivedNames: profile.derivedNames,
  dropCheck: profile.dropCheck,
  dropTables: profile.dropTables,
  fromDatabaseSchema: mysqlModel(profile.model).fromDatabaseSchema,
  model: modelRules(profile.model),
  renameRule: profile.renameRule,
  scriptHeader: profile.scriptHeader,
});

/** The rules of MySQL's profile. */
export const mysqlLoweringRules: LoweringRules = loweringRules(mysqlLoweringProfile);
