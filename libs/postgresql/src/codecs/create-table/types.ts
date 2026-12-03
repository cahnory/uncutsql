import type { Expression } from "../expression/types.ts";
import type { SerialTypeName, TypeName } from "../type-name.ts";

/*
 * The AST of CREATE TABLE (ADR 0003 Decision 3). Absent optional fields are omitted, never
 * `undefined`, so every node survives a JSON round trip unchanged.
 */

/** `CONSTRAINT name`, the optional label of every constraint. */
export interface ConstraintName {
  readonly name?: string;
}

/** `[NOT] DEFERRABLE` and `INITIALLY DEFERRED | IMMEDIATE`, written in that order. */
export interface Deferrability {
  readonly deferrable?: boolean;
  readonly initially?: "DEFERRED" | "IMMEDIATE";
}

export type ReferentialAction = "NO ACTION" | "RESTRICT" | "CASCADE" | "SET NULL" | "SET DEFAULT";

/** `REFERENCES [schema.]table [(columns)] [MATCH …] [ON DELETE …] [ON UPDATE …]`. */
export interface ReferenceClause {
  readonly match?: "FULL" | "SIMPLE";
  readonly onDelete?: ReferentialAction;
  readonly onUpdate?: ReferentialAction;
  readonly schema?: string;
  readonly table: string;
}

/** `NULLS DISTINCT` or `NULLS NOT DISTINCT` after UNIQUE. */
export type NullsTreatment = "DISTINCT" | "NOT DISTINCT";

// Column constraints.

export interface NotNullColumnConstraint extends ConstraintName {
  readonly _tag: "NotNull";
}

export interface NullColumnConstraint extends ConstraintName {
  readonly _tag: "Null";
}

export interface CheckColumnConstraint extends ConstraintName {
  readonly _tag: "Check";
  readonly expression: Expression;
}

/** `DEFAULT b_expr`. */
export interface DefaultColumnConstraint extends ConstraintName {
  readonly _tag: "Default";
  readonly expression: Expression;
}

/** `GENERATED ALWAYS AS (expr) STORED | VIRTUAL`; a missing keyword decodes as `VIRTUAL`. */
export interface GeneratedColumnConstraint extends ConstraintName {
  readonly _tag: "Generated";
  readonly expression: Expression;
  readonly storage: "STORED" | "VIRTUAL";
}

/** A sequence option of an identity column. Values keep their signed integer text. */
export type SequenceOption =
  | { readonly _tag: "Start"; readonly value: string }
  | { readonly _tag: "Increment"; readonly value: string }
  | { readonly _tag: "MinValue"; readonly value: string }
  | { readonly _tag: "NoMinValue" }
  | { readonly _tag: "MaxValue"; readonly value: string }
  | { readonly _tag: "NoMaxValue" }
  | { readonly _tag: "Cache"; readonly value: string }
  | { readonly _tag: "Cycle"; readonly cycle: boolean };

/** `GENERATED ALWAYS | BY DEFAULT AS IDENTITY [(option …)]`. */
export interface IdentityColumnConstraint extends ConstraintName {
  readonly _tag: "Identity";
  readonly generation: "ALWAYS" | "BY DEFAULT";
  readonly options?: readonly SequenceOption[];
}

export interface UniqueColumnConstraint extends ConstraintName, Deferrability {
  readonly _tag: "Unique";
  readonly nulls?: NullsTreatment;
}

export interface PrimaryKeyColumnConstraint extends ConstraintName, Deferrability {
  readonly _tag: "PrimaryKey";
}

export interface ReferencesColumnConstraint extends ConstraintName, Deferrability, ReferenceClause {
  readonly _tag: "References";
  readonly column?: string;
}

export type ColumnConstraint =
  | CheckColumnConstraint
  | DefaultColumnConstraint
  | GeneratedColumnConstraint
  | IdentityColumnConstraint
  | NotNullColumnConstraint
  | NullColumnConstraint
  | PrimaryKeyColumnConstraint
  | ReferencesColumnConstraint
  | UniqueColumnConstraint;

/** `name type [COLLATE collation] [constraint …]`. */
export interface ColumnDefinition {
  readonly _tag: "ColumnDefinition";
  readonly collation?: string;
  readonly constraints: readonly ColumnConstraint[];
  readonly name: string;
  readonly type: SerialTypeName | TypeName;
}

// Table constraints.

export interface CheckTableConstraint extends ConstraintName {
  readonly _tag: "Check";
  readonly expression: Expression;
}

export interface UniqueTableConstraint extends ConstraintName, Deferrability {
  readonly _tag: "Unique";
  readonly columns: readonly string[];
  readonly nulls?: NullsTreatment;
}

export interface PrimaryKeyTableConstraint extends ConstraintName, Deferrability {
  readonly _tag: "PrimaryKey";
  readonly columns: readonly string[];
}

export interface ForeignKeyTableConstraint extends ConstraintName, Deferrability, ReferenceClause {
  readonly _tag: "ForeignKey";
  readonly columns: readonly string[];
  readonly referencedColumns?: readonly string[];
}

export type TableConstraint =
  | CheckTableConstraint
  | ForeignKeyTableConstraint
  | PrimaryKeyTableConstraint
  | UniqueTableConstraint;

export type TableElement = ColumnDefinition | TableConstraint;

/** `CREATE TEMPORARY TABLE [schema.]name ( element [, …] ) [ON COMMIT DROP]`. */
export interface CreateTemporaryTable {
  readonly _tag: "CreateTemporaryTable";
  /** `TEMP`, written instead of `TEMPORARY`. */
  readonly keyword?: "TEMP";
  readonly onCommitDrop?: true;
  /** The definition; `ifNotExists` is false. */
  readonly table: CreateTable;
}

/** `CREATE TABLE [IF NOT EXISTS] [schema.]name ( element [, …] )`. */
export interface CreateTable {
  readonly _tag: "CreateTable";
  readonly elements: readonly TableElement[];
  readonly ifNotExists: boolean;
  readonly name: string;
  readonly schema?: string;
}
