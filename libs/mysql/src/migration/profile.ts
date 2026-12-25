import { isRecord } from "@uncutsql/core/utils";

import { charsetTypes } from "../codecs/type-name.ts";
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

/** Whether two column data types cannot be joined by a foreign key under a server. */
export type IncompatibleTypes = (left: unknown, right: unknown) => boolean;

const integerNames: ReadonlySet<string> = new Set([
  "tinyint",
  "smallint",
  "mediumint",
  "int",
  "bigint",
]);

/**
 * The historic foreign-key type comparison, the default of every profile until its own server
 * behavior is proven and approved: integers or decimals that differ in name, sign, precision or
 * scale cannot be joined, and strings whose declared charset or collation pair differs cannot.
 * Types whose charset inherits a default are not compared. A derived target pins this rule
 * explicitly in its own lowering profile; the MySQL-native alignment below is MySQL-only.
 */
export const historicIncompatibleTypes: IncompatibleTypes = (left, right) => {
  if (!isRecord(left) || !isRecord(right)) {
    return false;
  }
  const name = (value: Readonly<Record<string, unknown>>) => String(value["name"]);
  const numeric = (value: Readonly<Record<string, unknown>>) =>
    integerNames.has(name(value)) || name(value) === "decimal";
  if (numeric(left) || numeric(right)) {
    return (
      name(left) !== name(right) ||
      left["unsigned"] !== right["unsigned"] ||
      left["precision"] !== right["precision"] ||
      left["scale"] !== right["scale"]
    );
  }
  const string = (value: Readonly<Record<string, unknown>>) =>
    charsetTypes.has(name(value) as TypeNameKey) && value["charset"] !== undefined;
  return (
    string(left) &&
    string(right) &&
    (left["charset"] !== right["charset"] || left["collation"] !== right["collation"])
  );
};

/**
 * MySQL's foreign-key type alignment, proven natively on the pinned MySQL 8.4 (the
 * `externalTypeCases` of tests/native/externals.ts; user decision 2026-12-24: the static generate
 * rule follows the proven server behavior for managed and external targets alike — the server
 * sees no difference between them):
 * - different numeric names are refused (errno 3780): INT/BIGINT, INT/DECIMAL;
 * - the same integer name compares signedness only (INT vs INT UNSIGNED is refused, errno 3780);
 *   display-width precision or scale a JSON-restored model may carry is ignored — native accepts
 *   INT(5)→INT(10). The grammar refuses INT(n) and UNSIGNED on DECIMAL altogether, so those two
 *   proofs are native-only and the rule is covered through direct model shapes in the pure tests;
 * - the same DECIMAL name ignores precision, scale and unsigned — native accepts DECIMAL
 *   precision and scale differences and DECIMAL signed↔UNSIGNED in both directions;
 * - strings keep the historic rule: length is ignored (native accepts VARCHAR length-only
 *   differences) and a declared charset or collation is compared only when both sides carry a
 *   pair (differences are refused, errno 3780); types whose charset inherits a default are not
 *   compared. Unproven types (FLOAT and the others) are not expanded.
 */
const mysqlNativeIncompatibleTypes: IncompatibleTypes = (left, right) => {
  if (!isRecord(left) || !isRecord(right)) {
    return false;
  }
  const name = (value: Readonly<Record<string, unknown>>) => String(value["name"]);
  const numeric = (value: Readonly<Record<string, unknown>>) =>
    integerNames.has(name(value)) || name(value) === "decimal";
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
  /** `CHECK` and foreign-key names for constraints that declare none. */
  readonly derivedNames: DerivedNames;
  /** How the server drops a `CHECK`. */
  readonly dropCheck: DropCheckForm;
  /** How the server drops several tables. */
  readonly dropTables: DropTablesForm;
  /**
   * The server's foreign-key column type compatibility. Optional: `loweringRules` defaults to the
   * historic comparison, so a derived target that omits it keeps its previous refusals until its
   * own server behavior is proven and approved. MySQL's profile sets the native alignment proven
   * on the pinned MySQL 8.4; a derived target that replaces MySQL's defaults wholesale must pin
   * its own rule explicitly, since the merge inherits this field.
   */
  readonly incompatibleTypes?: IncompatibleTypes;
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
  incompatibleTypes: mysqlNativeIncompatibleTypes,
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
  readonly incompatibleTypes: IncompatibleTypes;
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
  incompatibleTypes: profile.incompatibleTypes ?? historicIncompatibleTypes,
  model: modelRules(profile.model),
  omittedAction: profile.omittedAction,
  renameRule: profile.renameRule,
  scriptHeader: profile.scriptHeader,
});

/** The rules of MySQL's profile. */
export const mysqlLoweringRules: LoweringRules = loweringRules(mysqlLoweringProfile);
