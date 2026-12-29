import { isRecord } from "@uncutsql/core/utils";

import { charsetTypes, integerNames } from "../codecs/type-name.ts";
import type { TypeNameKey } from "../codecs/type-name.ts";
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

/**
 * How lowering writes a type change: `guarded` asks the ADR 0042 questions, writes `CHECK` guards
 * and refuses a change it cannot guard (ADR 0065 Decision 6); `warned` writes the conversion with
 * a `TypeConversion` warning.
 */
export type TypeChangeForm = "guarded" | "warned";

/** Whether two column data types cannot be joined by a foreign key under a server. */
export type IncompatibleTypes = (left: unknown, right: unknown) => boolean;

/**
 * MySQL's foreign-key type compatibility, for managed and external targets alike, as the server
 * behaves (errno 3780; `externalTypeCases` of tests/native/externals.ts; ADR 0065 Decision 10.4):
 * - different numeric names are refused;
 * - the same integer name compares signedness only, not display width;
 * - DECIMAL ignores precision, scale and unsigned;
 * - strings ignore length, and compare charset and collation only when both sides declare a pair.
 */
const mysqlIncompatibleTypes: IncompatibleTypes = (left, right) => {
  if (!isRecord(left) || !isRecord(right)) {
    return false;
  }
  const name = (value: Readonly<Record<string, unknown>>) => String(value["name"]);
  const numeric = (value: Readonly<Record<string, unknown>>) =>
    integerNames.has(name(value) as TypeNameKey) || name(value) === "decimal";
  if (numeric(left) || numeric(right)) {
    if (name(left) !== name(right)) {
      return true;
    }
    // The same DECIMAL name joins whatever its precision, scale or signedness.
    if (name(left) === "decimal") {
      return false;
    }
    // The same integer name compares signedness only; display width is ignored.
    return left["unsigned"] !== right["unsigned"];
  }
  const string = (value: Readonly<Record<string, unknown>>) =>
    charsetTypes.has(name(value) as TypeNameKey) && value["charset"] !== undefined;
  return (
    string(left) &&
    string(right) &&
    (left["charset"] !== right["charset"] || left["collation"] !== right["collation"])
  );
};

/** The fields of `mysqlLowering(profile)`; each is optional and defaults to MySQL's. */
export interface LoweringProfile {
  /**
   * Whether the server's migrations may hold data statements (ADR 0065 Decision 5): an empty plan is
   * then written as the header line, and a `migrate` answer is refused.
   */
  readonly dataStatements: boolean;
  /** `CHECK` and foreign-key names for constraints that declare none. */
  readonly derivedNames: DerivedNames;
  /** How the server drops a `CHECK`. */
  readonly dropCheck: DropCheckForm;
  /** How the server drops several tables. */
  readonly dropTables: DropTablesForm;
  /**
   * The server's foreign-key column type compatibility. MySQL's profile sets the native alignment
   * proven on the pinned MySQL 8.4; every other profile states its own server's rule.
   */
  readonly incompatibleTypes: IncompatibleTypes;
  /**
   * The model profile: lowering refuses what `mysqlModel(model).fromDatabaseSchema` refuses,
   * and resolves charsets, name scopes and supporting indexes under it.
   */
  readonly model: ModelProfile;
  /** The action a foreign key without `ON DELETE` or `ON UPDATE` reports. */
  readonly omittedAction: OmittedActionForm;
  /** The name a `CHECK` or foreign key has after `RENAME TABLE`. */
  readonly renameRule: RenameRule;
  /** The first line of every script: a `--` comment on one line. */
  readonly scriptHeader: string;
  /** Whether a type change is guarded or only warned about. */
  readonly typeChanges: TypeChangeForm;
}

/** The first line of MySQL's scripts. */
const mysqlScriptHeader =
  "-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.";

/** MySQL's lowering profile, the default of `mysqlLowering`. */
export const mysqlLoweringProfile: LoweringProfile = Object.freeze({
  dataStatements: true,
  derivedNames: mysqlDerivedNames,
  dropCheck: "dropCheck",
  dropTables: "multiTable",
  incompatibleTypes: mysqlIncompatibleTypes,
  model: mysqlModelProfile,
  omittedAction: "NO ACTION",
  renameRule: renamedConstraintName,
  scriptHeader: mysqlScriptHeader,
  typeChanges: "guarded",
});

/** A profile with its model rules built once, as the lowering functions take it. */
export interface LoweringRules {
  readonly dataStatements: boolean;
  readonly derivedNames: DerivedNames;
  readonly dropCheck: DropCheckForm;
  readonly dropTables: DropTablesForm;
  readonly fromDatabaseSchema: MysqlModel["fromDatabaseSchema"];
  readonly incompatibleTypes: IncompatibleTypes;
  readonly model: ModelRules;
  readonly omittedAction: OmittedActionForm;
  readonly renameRule: RenameRule;
  readonly scriptHeader: string;
  readonly typeChanges: TypeChangeForm;
}

export const loweringRules = (profile: LoweringProfile): LoweringRules => ({
  dataStatements: profile.dataStatements,
  derivedNames: profile.derivedNames,
  dropCheck: profile.dropCheck,
  dropTables: profile.dropTables,
  fromDatabaseSchema: mysqlModel(profile.model).fromDatabaseSchema,
  incompatibleTypes: profile.incompatibleTypes,
  model: modelRules(profile.model),
  omittedAction: profile.omittedAction,
  renameRule: profile.renameRule,
  scriptHeader: profile.scriptHeader,
  typeChanges: profile.typeChanges,
});

/** The rules of MySQL's profile. */
export const mysqlLoweringRules: LoweringRules = loweringRules(mysqlLoweringProfile);
