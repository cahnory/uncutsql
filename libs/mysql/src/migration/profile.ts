import { mysqlModel } from "../database.ts";
import type { MysqlModel } from "../database.ts";
import { mysqlDerivedNames } from "../model/constraint-names.ts";
import type { DerivedNames } from "../model/constraint-names.ts";
import { modelRules, mysqlModelProfile } from "../model/profile.ts";
import type { ModelProfile, ModelRules } from "../model/profile.ts";
import { renamedConstraintName } from "../model/rename.ts";
import type { RenameRule } from "../model/rename.ts";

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

/**
 * The referential action a server reports for a foreign key's omitted `ON DELETE` or `ON UPDATE`:
 * `NO ACTION` (MySQL's) or `RESTRICT`. The live model and the canonical form both fill an absent
 * action with it, so an omitted action equals the explicit one the server reports.
 */
export type OmittedActionForm = "NO ACTION" | "RESTRICT";

/** The fields of `mysqlLowering(profile)`; each is optional and defaults to MySQL's. */
export interface LoweringProfile {
  /** `CHECK` and foreign-key names for constraints that declare none. */
  readonly derivedNames: DerivedNames;
  /** How the server drops a `CHECK`. */
  readonly dropCheck: DropCheckForm;
  /** How the server drops several tables. */
  readonly dropTables: DropTablesForm;
  /**
   * The model profile: lowering refuses what `mysqlModel(model).fromDatabaseSchema` refuses,
   * and resolves charsets, name scopes and supporting indexes under it.
   */
  readonly model: ModelProfile;
  /** The action a foreign key without `ON DELETE` or `ON UPDATE` reports. */
  readonly omittedAction: OmittedActionForm;
  /** The name a `CHECK` or foreign key has after `RENAME TABLE`. */
  readonly renameRule: RenameRule;
  /** The first line of every nonempty script: a `--` comment on one line. */
  readonly scriptHeader: string;
}

/** The first line of MySQL's scripts. */
const mysqlScriptHeader =
  "-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.";

/** MySQL's lowering profile, the default of `mysqlLowering`. */
export const mysqlLoweringProfile: LoweringProfile = Object.freeze({
  derivedNames: mysqlDerivedNames,
  dropCheck: "dropCheck",
  dropTables: "multiTable",
  model: mysqlModelProfile,
  omittedAction: "NO ACTION",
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
  readonly omittedAction: OmittedActionForm;
  readonly renameRule: RenameRule;
  readonly scriptHeader: string;
}

export const loweringRules = (profile: LoweringProfile): LoweringRules => ({
  derivedNames: profile.derivedNames,
  dropCheck: profile.dropCheck,
  dropTables: profile.dropTables,
  fromDatabaseSchema: mysqlModel(profile.model).fromDatabaseSchema,
  model: modelRules(profile.model),
  omittedAction: profile.omittedAction,
  renameRule: profile.renameRule,
  scriptHeader: profile.scriptHeader,
});

/** The rules of MySQL's profile. */
export const mysqlLoweringRules: LoweringRules = loweringRules(mysqlLoweringProfile);
