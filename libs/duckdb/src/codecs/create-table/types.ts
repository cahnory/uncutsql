import type { Expression } from "../expression/types.ts";
import type { TypeName } from "../type-name.ts";

/*
 * The AST of CREATE TABLE (ADR 0013 Decision 4). Absent optional fields are omitted, never
 * `undefined`, so every node survives a JSON round trip unchanged. Constraint names are not in
 * the subset: DuckDB derives them (P7).
 */

// Column attributes.

export interface NotNullAttribute {
  readonly _tag: "NotNull";
}

export interface NullAttribute {
  readonly _tag: "Null";
}

/** `DEFAULT expr`. */
export interface DefaultAttribute {
  readonly _tag: "Default";
  readonly expression: Expression;
}

/** `CHECK (expr)`. */
export interface CheckAttribute {
  readonly _tag: "Check";
  readonly expression: Expression;
}

export interface UniqueAttribute {
  readonly _tag: "Unique";
}

export interface PrimaryKeyAttribute {
  readonly _tag: "PrimaryKey";
}

/** `REFERENCES [schema.]table [(column)]`, an inline foreign key that DuckDB enforces. */
export interface ReferencesAttribute {
  readonly _tag: "References";
  /** Absent when the referenced table's primary key is meant. */
  readonly column?: string;
  readonly schema?: string;
  readonly table: string;
}

/**
 * `[GENERATED ALWAYS] AS (expr) [VIRTUAL]`: DuckDB has virtual generated columns only, so a
 * missing kind decodes as `VIRTUAL`, and the column takes no other attribute.
 */
export interface GeneratedAttribute {
  readonly _tag: "Generated";
  readonly expression: Expression;
  readonly storage: "VIRTUAL";
}

export type ColumnAttribute =
  | CheckAttribute
  | DefaultAttribute
  | GeneratedAttribute
  | NotNullAttribute
  | NullAttribute
  | PrimaryKeyAttribute
  | ReferencesAttribute
  | UniqueAttribute;

/** `name type [attribute …]`. The type is required. */
export interface ColumnDefinition {
  readonly _tag: "ColumnDefinition";
  readonly attributes: readonly ColumnAttribute[];
  readonly name: string;
  readonly type: TypeName;
}

// Table constraints.

/** `PRIMARY KEY (column, …)`. */
export interface PrimaryKeyConstraint {
  readonly _tag: "PrimaryKey";
  readonly columns: readonly string[];
}

/** `UNIQUE (column, …)`. */
export interface UniqueConstraint {
  readonly _tag: "Unique";
  readonly columns: readonly string[];
}

/** `CHECK (expr)`. */
export interface CheckConstraint {
  readonly _tag: "Check";
  readonly expression: Expression;
}

/** `FOREIGN KEY (column, …) REFERENCES [schema.]table [(column, …)]`. */
export interface ForeignKeyConstraint {
  readonly _tag: "ForeignKey";
  readonly columns: readonly string[];
  /** Absent when the referenced table's primary key is meant. */
  readonly referencedColumns?: readonly string[];
  readonly schema?: string;
  readonly table: string;
}

export type TableConstraint =
  | CheckConstraint
  | ForeignKeyConstraint
  | PrimaryKeyConstraint
  | UniqueConstraint;

export type TableElement = ColumnDefinition | TableConstraint;

/** `CREATE TABLE [IF NOT EXISTS] [schema.]name ( element [, …] )`. */
export interface CreateTable {
  readonly _tag: "CreateTable";
  readonly elements: readonly TableElement[];
  readonly ifNotExists: boolean;
  readonly name: string;
  readonly schema?: string;
}
