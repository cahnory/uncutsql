import { Data } from "effect";

import type { TableIdentity } from "@uncutsql/core";

import type { ColumnPosition } from "../codecs/alter-table.ts";
import type { CreateDatabase } from "../codecs/create-database.ts";
import type {
  CheckElement,
  ColumnAttribute,
  ColumnDefinition,
  CreateTable,
  ForeignKeyElement,
  IndexElement,
  KeyPart,
  UniqueElement,
} from "../codecs/create-table/types.ts";
import type { CreateView } from "../codecs/create-view.ts";
import type { Insert, Update } from "../codecs/data-statements.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { relationLabel } from "../model/identity.ts";

/*
 * The physical migration plan of ADR 0010 Decision 1. It is never serialized and leaves the
 * dialect only through `encodeMigration`. Payloads are ASTs of the dialect's own codecs, so
 * names, types and expressions are written by the same encoders as `format`.
 */

export interface MigrationPlan {
  /**
   * The expand, fill and contract layout (ADR 0047): where contract starts in `statements`, and
   * the tables and columns the fill comment names.
   */
  readonly phases?: {
    readonly contract: number;
    /** The fill holds generated statements alone, so no fill comment is written. */
    readonly generated?: boolean;
    /** The columns a down re-creates without values. */
    readonly recreated?: readonly string[];
    readonly subjects: readonly string[];
  };
  /** Execution order (Decision 2), one statement each. */
  readonly statements: readonly PlannedStatement[];
  readonly warnings: readonly MigrationWarning[];
}

export type PlannedStatement =
  | {
      readonly _tag: "Guard";
      readonly column?: string;
      readonly name: string;
      /** A type-change guard's CHECK; absent for a drop guard. */
      readonly predicate?: Expression;
      readonly table: TableIdentity;
    }
  | { readonly _tag: "CreateDatabase"; readonly definition: CreateDatabase }
  | {
      readonly _tag: "AlterDatabase";
      readonly charset: string;
      readonly collation: string;
      readonly name: string;
    }
  | { readonly _tag: "DropDatabase"; readonly name: string }
  | { readonly _tag: "DropViews"; readonly views: readonly TableIdentity[] }
  /** Children first. */
  | { readonly _tag: "DropTables"; readonly tables: readonly TableIdentity[] }
  | { readonly _tag: "RenameTables"; readonly pairs: readonly (readonly [TableIdentity, string])[] }
  /** Explicit constraint names and supporting indexes. */
  | { readonly _tag: "CreateTable"; readonly definition: CreateTable }
  | {
      readonly _tag: "AlterTable";
      readonly actions: readonly AlterAction[];
      readonly table: TableIdentity;
    }
  | { readonly _tag: "CreateView"; readonly definition: CreateView }
  /** The fallback of a type change. */
  | { readonly _tag: "Update"; readonly definition: Update }
  /** The rows of a table of a baseline. */
  | { readonly _tag: "Insert"; readonly definition: Insert };

export type AlterAction =
  | { readonly _tag: "DropForeignKey" | "DropCheck" | "DropIndex"; readonly name: string }
  | { readonly _tag: "DropPrimaryKey" }
  | { readonly _tag: "DropColumn"; readonly column: string }
  | {
      readonly _tag: "RenameColumn" | "RenameIndex";
      readonly name: string;
      readonly target: string;
    }
  | {
      readonly _tag: "AddColumn" | "ModifyColumn";
      readonly column: ColumnDefinition;
      readonly position?: ColumnPosition;
    }
  /**
   * `CHANGE COLUMN name definition`: a renamed column that also changes or moves, which `MODIFY`
   * cannot name in the statement that renames it. Ordered with `ModifyColumn`.
   */
  | {
      readonly _tag: "ChangeColumn";
      readonly column: ColumnDefinition;
      readonly name: string;
      readonly position?: ColumnPosition;
    }
  | { readonly _tag: "SetDefault"; readonly column: string; readonly value: ColumnAttribute }
  | { readonly _tag: "DropDefault"; readonly column: string }
  | { readonly _tag: "AddPrimaryKey"; readonly keyParts: readonly KeyPart[] }
  | { readonly _tag: "AddIndex"; readonly element: IndexElement | UniqueElement }
  /** Always named. */
  | { readonly _tag: "AddCheck"; readonly element: CheckElement }
  /** Always named. */
  | { readonly _tag: "AddForeignKey"; readonly element: ForeignKeyElement }
  | { readonly _tag: "DefaultCharset"; readonly charset: string; readonly collation: string };

export type { ColumnPosition };

/**
 * The diagnostic codes of ADR 0010 Decision 1. `UnprovenCaseAlias` refuses a reference or
 * procedure target that matches no declaration exactly and may alias a non-ASCII spelling, since
 * no Unicode fold is proven.
 */
export type MigrationDiagnosticCode =
  | "DanglingColumnReference"
  | "DerivedNameCollision"
  | "DerivedNameTooLong"
  | "IncompatibleForeignKey"
  | "ReservedName"
  | "RetainedForeignKey"
  | "TemporaryNameCollision"
  | "TemporaryNameTooLong"
  | "UnprovenCaseAlias"
  | "UnsatisfiableOrder"
  | "UnresolvedCharset"
  | "UnresolvedTypeChange"
  | "UnsupportedComment"
  | "UnsupportedEnum"
  | "UnsupportedEventTrigger"
  | "UnsupportedLanguage"
  | "UnsupportedTransform"
  | "UnsupportedAccessMethod"
  | "UnsupportedConversion"
  | "UnsupportedPublication"
  | "UnsupportedSecurityLabel"
  | "UnsupportedSubscription"
  | "UnsupportedOperator"
  | "UnsupportedCast"
  | "UnsupportedOperatorFamily"
  | "UnsupportedTextSearch"
  | "UnsupportedForeignData"
  | "UnsupportedRule"
  | "UnsupportedPolicy"
  | "UnsupportedStatistics"
  | "UnsupportedExtension"
  | "UnsupportedExternal"
  | "UnsupportedFunction"
  | "UnsupportedGeneratedChange"
  | "UnsupportedNamespace"
  | "UnsupportedSequence"
  | "UnsupportedTableOption"
  | "UnsupportedTypeChange"
  | "UnsupportedTrigger"
  | "ViewCycle"
  | "ViewReferencesMissingRelation";

/** A reason lowering refuses a migration, naming the object and the remedy. */
export interface MigrationDiagnostic {
  readonly code: MigrationDiagnosticCode;
  readonly column?: string;
  readonly message: string;
  /** The relation, or `{ name }` of a database. */
  readonly table?: TableIdentity;
}

export class MigrationPlanError extends Data.TaggedError("MigrationPlanError")<{
  readonly diagnostics: readonly MigrationDiagnostic[];
}> {
  override get message(): string {
    return this.diagnostics
      .map((item) =>
        item.table === undefined ? item.message : `${relationLabel(item.table)}: ${item.message}`,
      )
      .join("\n");
  }
}

/** A risk of a valid plan, rendered as a `-- WARNING:` line before the statements. */
export interface MigrationWarning {
  readonly code:
    | "AutoIncrementValues"
    | "ColumnDataLoss"
    | "ConstraintRecreated"
    | "RowsMayFail"
    | "TableDataLoss"
    | "TypeConversion";
  readonly column?: string;
  readonly message: string;
  readonly table: TableIdentity;
}
