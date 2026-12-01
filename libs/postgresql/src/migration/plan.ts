import { Data } from "effect";

import { tableKey } from "@uncutsql/core";
import type { TableIdentity } from "@uncutsql/core";

import type { CreateIndex } from "../codecs/create-index.ts";
import type {
  ColumnDefinition,
  CreateTable,
  IdentityColumnConstraint,
  SequenceOption,
  TableConstraint,
} from "../codecs/create-table/types.ts";
import type { CreateView } from "../codecs/create-view.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type { TypeName } from "../codecs/type-name.ts";

/*
 * The physical migration plan of ADR 0004 Decision 1. It is not serialized and never leaves the
 * dialect, except through `encodeMigration`. Payloads are ASTs of the dialect's own codecs, so
 * names, types and expressions are written by the same encoders as `format`.
 */

/** `ALWAYS` or `BY DEFAULT`, the generation of an identity column. */
export type Generation = IdentityColumnConstraint["generation"];

export interface MigrationPlan {
  /** Already in execution order (Decision 2). */
  readonly operations: readonly MigrationOperation[];
  readonly warnings: readonly MigrationWarning[];
}

/** One statement each, except `CheckEmpty` (Decision 4). Every name is schema-qualified. */
export type MigrationOperation =
  | { readonly _tag: "LockTable"; readonly table: TableIdentity } // drop guards only
  | { readonly _tag: "CheckEmpty"; readonly column?: string; readonly table: TableIdentity }
  | { readonly _tag: "CreateSchema" | "DropSchema"; readonly name: string }
  | { readonly _tag: "CreateTable"; readonly definition: CreateTable } // no foreign keys, all constraints named
  | { readonly _tag: "DropTables"; readonly tables: readonly TableIdentity[] }
  | { readonly _tag: "RenameTable"; readonly table: TableIdentity; readonly target: string }
  | {
      readonly _tag: "AlterTable";
      readonly action: AlterTableAction;
      readonly table: TableIdentity;
    }
  | { readonly _tag: "CreateIndex"; readonly definition: CreateIndex }
  | { readonly _tag: "DropIndex"; readonly index: TableIdentity }
  | { readonly _tag: "CreateView"; readonly definition: CreateView }
  | { readonly _tag: "DropView"; readonly materialized?: true; readonly view: TableIdentity };

/** One `ALTER TABLE` action: one statement per action keeps errors attributable. */
export type AlterTableAction =
  | { readonly _tag: "AddColumn"; readonly column: ColumnDefinition } // no REFERENCES
  | {
      readonly _tag: "DropColumn" | "DropDefault" | "SetNotNull" | "DropNotNull";
      readonly column: string;
    }
  | { readonly _tag: "DropIdentity" | "DropExpression"; readonly column: string }
  | { readonly _tag: "RenameColumn"; readonly column: string; readonly target: string }
  | {
      readonly _tag: "AlterColumnType";
      readonly collation?: string;
      readonly column: string;
      readonly type: TypeName;
    }
  | {
      readonly _tag: "SetDefault" | "SetExpression";
      readonly column: string;
      readonly expression: Expression;
    }
  | {
      readonly _tag: "AddIdentity";
      readonly column: string;
      readonly generation: Generation;
      readonly options: readonly SequenceOption[];
    }
  | {
      readonly _tag: "SetIdentity";
      readonly column: string;
      readonly generation?: Generation;
      readonly options: readonly SequenceOption[];
    }
  | { readonly _tag: "AddConstraint"; readonly constraint: TableConstraint } // always named
  | { readonly _tag: "DropConstraint"; readonly name: string }
  | { readonly _tag: "RenameConstraint"; readonly name: string; readonly target: string };

/** The diagnostic codes of ADR 0004 Decision 1. */
export type MigrationDiagnosticCode =
  | "DerivedNameCollision"
  | "GeneratedDependency"
  | "ImplicitSequenceNameCollision"
  | "PredefinedNamespace"
  | "ReservedName"
  | "RetainedForeignKey"
  | "UnresolvedReference"
  | "UnsupportedColumnOrder"
  | "UnsupportedColumnPosition"
  | "UnsupportedGeneratedChange"
  | "UnsupportedNamespace"
  | "UnsupportedNamespaceChange"
  | "UnsupportedSequence"
  | "UnsupportedTableOption"
  | "UnsupportedTrigger"
  | "UnsupportedTypeChange"
  | "ViewCycle"
  | "ViewReferencesMissingRelation";

/** A reason lowering or canonicalization refuses a model, naming the object and the remedy. */
export interface MigrationDiagnostic {
  readonly code: MigrationDiagnosticCode;
  readonly column?: string;
  readonly message: string;
  readonly table: TableIdentity;
}

export class MigrationPlanError extends Data.TaggedError("MigrationPlanError")<{
  readonly diagnostics: readonly MigrationDiagnostic[];
}> {
  override get message(): string {
    return this.diagnostics.map((item) => `${tableKey(item.table)}: ${item.message}`).join("\n");
  }
}

/** A risk of a valid plan, rendered as a `-- WARNING:` line before the script. */
export interface MigrationWarning {
  readonly code:
    | "ColumnDataLoss"
    | "MaterializedViewComputed"
    | "RowsMayFail"
    | "TableDataLoss"
    | "TypeConversion";
  readonly column?: string;
  readonly message: string;
  readonly table: TableIdentity;
}
