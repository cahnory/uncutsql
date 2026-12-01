import { Data } from "effect";

import type { TableIdentity } from "@uncutsql/core";

import type { CreateIndex } from "../codecs/create-index.ts";
import type { CreateSchema } from "../codecs/create-schema.ts";
import type { ColumnDefinition, CreateTable } from "../codecs/create-table/types.ts";
import type { CreateView } from "../codecs/create-view.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type { TypeName } from "../codecs/type-name.ts";

/*
 * The physical migration plan of ADR 0014 Decision 1. It is never serialized and leaves the
 * dialect only through `encodeMigration`. Payloads are ASTs of the dialect's own codecs, so names,
 * types and expressions are written by the same encoders as `format`. Identities of a plan carry
 * declared spellings, since DuckDB resolves names case-insensitively.
 */

export interface MigrationPlan {
  /** Execution order (Decision 2), one statement each. */
  readonly statements: readonly PlannedStatement[];
  readonly warnings: readonly MigrationWarning[];
}

export type PlannedStatement =
  | {
      readonly _tag: "Guard";
      readonly column?: string;
      readonly message: string;
      readonly table: TableIdentity;
    }
  | { readonly _tag: "CreateSchema"; readonly definition: CreateSchema }
  | { readonly _tag: "DropSchema"; readonly name: string }
  | { readonly _tag: "DropView"; readonly view: TableIdentity }
  | { readonly _tag: "DropIndex"; readonly name: string; readonly schema: string }
  | {
      /** `CREATE TEMPORARY TABLE copy AS SELECT columns FROM table`. */
      readonly _tag: "CopyOut";
      readonly columns: readonly string[];
      readonly copy: string;
      readonly table: TableIdentity;
    }
  /** One table per statement: DuckDB drops one object at a time. */
  | { readonly _tag: "DropTable"; readonly table: TableIdentity }
  | { readonly _tag: "RenameTable"; readonly table: TableIdentity; readonly target: string }
  | { readonly _tag: "AlterTable"; readonly action: AlterAction; readonly table: TableIdentity }
  /** Keys, checks and foreign keys inline: DuckDB cannot add them later. */
  | { readonly _tag: "CreateTable"; readonly definition: CreateTable }
  | {
      /** `INSERT INTO table (columns) SELECT values FROM temp.copy`. */
      readonly _tag: "CopyIn";
      readonly columns: readonly string[];
      readonly copy: string;
      readonly table: TableIdentity;
      /** A source column, or `CAST(column AS type)`. */
      readonly values: readonly Expression[];
    }
  | { readonly _tag: "DropCopy"; readonly copy: string }
  | { readonly _tag: "CreateIndex"; readonly definition: CreateIndex }
  | { readonly _tag: "CreateView"; readonly definition: CreateView };

/** One `ALTER TABLE` action: DuckDB accepts one per statement. */
export type AlterAction =
  /** `DEFAULT` and `NOT NULL` only. */
  | { readonly _tag: "AddColumn"; readonly column: ColumnDefinition }
  | {
      readonly _tag: "DropColumn" | "DropDefault" | "DropNotNull" | "SetNotNull";
      readonly column: string;
    }
  | { readonly _tag: "RenameColumn"; readonly column: string; readonly target: string }
  | { readonly _tag: "SetDataType"; readonly column: string; readonly type: TypeName }
  | { readonly _tag: "SetDefault"; readonly column: string; readonly value: Expression }
  | { readonly _tag: "AddPrimaryKey" | "AddUnique"; readonly columns: readonly string[] };

/**
 * The diagnostic codes of ADR 0014 Decision 1 that lowering reports so far. `UnsupportedAlteration`
 * is temporary: it refuses tables that need a rebuild, nested type changes and drop guards until
 * nested types and rebuilds exist (Decision 10, slices 3 and 4).
 */
export type MigrationDiagnosticCode =
  | "ForeignKeyCycle"
  | "PredefinedNamespace"
  | "ReservedName"
  | "RetainedForeignKey"
  | "UnsupportedAlteration"
  | "UnsupportedNamespace"
  | "UnsupportedNamespaceChange"
  | "UnsupportedTableOption"
  | "UnsupportedTrigger"
  | "ViewCycle"
  | "ViewReferencesMissingRelation";

/** A reason lowering or canonicalization refuses a model, naming the object and the remedy. */
export interface MigrationDiagnostic {
  readonly code: MigrationDiagnosticCode;
  readonly column?: string;
  readonly message: string;
  readonly table?: TableIdentity;
}

export class MigrationPlanError extends Data.TaggedError("MigrationPlanError")<{
  readonly diagnostics: readonly MigrationDiagnostic[];
}> {
  override get message(): string {
    return this.diagnostics.map((item) => item.message).join("\n");
  }
}

/** A risk of a valid plan, rendered as a `-- WARNING:` line before the script. */
export interface MigrationWarning {
  readonly code:
    | "ColumnDataLoss"
    | "RowsMayFail"
    | "TableDataLoss"
    | "TableRebuilt"
    | "TypeConversion";
  readonly column?: string;
  readonly message: string;
  readonly table: TableIdentity;
}
