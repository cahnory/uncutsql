import type { IndexTerm } from "../create-index.ts";
import type { Expression } from "../expression/types.ts";
import type { CreateOption } from "../options.ts";
import type { Query, SortOperator } from "../query/types.ts";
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

/** `ENFORCED` (`true`) or `NOT ENFORCED` (`false`), present when written. */
export interface Enforcement {
  readonly enforced?: boolean;
}

export type ReferentialAction = "NO ACTION" | "RESTRICT" | "CASCADE" | "SET NULL" | "SET DEFAULT";

/** `REFERENCES [schema.]table [(columns)] [MATCH …] [ON DELETE …] [ON UPDATE …]`. */
export interface ReferenceClause {
  readonly match?: "FULL" | "SIMPLE";
  readonly onDelete?: ReferentialAction;
  /** `ON DELETE SET NULL | SET DEFAULT (columns)`: at least one referencing column when present. */
  readonly onDeleteColumns?: readonly string[];
  readonly onUpdate?: ReferentialAction;
  readonly schema?: string;
  readonly table: string;
}

/** `NULLS DISTINCT` or `NULLS NOT DISTINCT` after UNIQUE. */
export type NullsTreatment = "DISTINCT" | "NOT DISTINCT";

// Column constraints.

/** `NOT NULL [NO INHERIT]`. */
export interface NotNullColumnConstraint extends ConstraintName {
  readonly _tag: "NotNull";
  readonly noInherit?: true;
}

export interface NullColumnConstraint extends ConstraintName {
  readonly _tag: "Null";
}

/** `CHECK (expr) [NO INHERIT] [ENFORCED | NOT ENFORCED]`. */
export interface CheckColumnConstraint extends ConstraintName, Enforcement {
  readonly _tag: "Check";
  readonly expression: Expression;
  readonly noInherit?: true;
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

/**
 * An identity option: a sequence option, `SEQUENCE NAME [schema.]name` or `LOGGED | UNLOGGED`
 * (ADR 0056 2.9).
 */
export type IdentityOption =
  | SequenceOption
  | { readonly _tag: "SequenceName"; readonly name: string; readonly schema?: string }
  | { readonly _tag: "Persistence"; readonly unlogged: boolean };

/** `GENERATED ALWAYS | BY DEFAULT AS IDENTITY [(option …)]`. */
export interface IdentityColumnConstraint extends ConstraintName {
  readonly _tag: "Identity";
  readonly generation: "ALWAYS" | "BY DEFAULT";
  readonly options?: readonly IdentityOption[];
}

/**
 * `[WITH (…)] [USING INDEX TABLESPACE name]` of `UNIQUE` and `PRIMARY KEY`: the parameters and
 * the tablespace of the constraint index, each present exactly when written.
 */
export interface ConstraintIndexParameters {
  /** At least one parameter when present. */
  readonly parameters?: readonly StorageParameter[];
  readonly tablespace?: string;
}

export interface UniqueColumnConstraint
  extends ConstraintName, ConstraintIndexParameters, Deferrability {
  readonly _tag: "Unique";
  readonly nulls?: NullsTreatment;
}

export interface PrimaryKeyColumnConstraint
  extends ConstraintName, ConstraintIndexParameters, Deferrability {
  readonly _tag: "PrimaryKey";
}

export interface ReferencesColumnConstraint
  extends ConstraintName, Deferrability, Enforcement, ReferenceClause {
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

/**
 * `name type [STORAGE mode] [COMPRESSION method] [COLLATE collation] [constraint …]`. `storage`
 * and `compression` are present exactly when written: the folded name, or `default` for the
 * `DEFAULT` keyword. PostgreSQL checks the names when it runs the statement.
 */
export interface ColumnDefinition {
  readonly _tag: "ColumnDefinition";
  readonly collation?: string;
  /** The schema of `COLLATE schema.collation`, as written. */
  readonly collationSchema?: string;
  readonly compression?: string;
  readonly constraints: readonly ColumnConstraint[];
  readonly name: string;
  /** `OPTIONS (…)` of a column of a foreign table (ADR 0073 Decision 9.1), after `COMPRESSION`. */
  readonly options?: readonly CreateOption[];
  readonly storage?: string;
  readonly type: SerialTypeName | TypeName;
}

// Table constraints.

/** `CHECK (expr)` with its `NO INHERIT`, `NOT VALID` and `[NOT] ENFORCED`, in any order. */
export interface CheckTableConstraint extends ConstraintName, Enforcement {
  readonly _tag: "Check";
  readonly expression: Expression;
  readonly noInherit?: true;
  readonly notValid?: true;
}

/** `NOT NULL column [NO INHERIT] [NOT VALID]`: the table form of a column's `NOT NULL`. */
export interface NotNullTableConstraint extends ConstraintName {
  readonly _tag: "NotNull";
  readonly column: string;
  readonly noInherit?: true;
  readonly notValid?: true;
}

export interface UniqueTableConstraint
  extends ConstraintName, ConstraintIndexParameters, Deferrability {
  readonly _tag: "Unique";
  readonly columns: readonly string[];
  /** `INCLUDE (…)`, at least one column when present, in written order. */
  readonly include?: readonly string[];
  readonly nulls?: NullsTreatment;
  /** `WITHOUT OVERLAPS` after the last of `columns` (replay refuses a single column). */
  readonly withoutOverlaps?: true;
}

export interface PrimaryKeyTableConstraint
  extends ConstraintName, ConstraintIndexParameters, Deferrability {
  readonly _tag: "PrimaryKey";
  readonly columns: readonly string[];
  /** `INCLUDE (…)`, at least one column when present, in written order. */
  readonly include?: readonly string[];
  /** `WITHOUT OVERLAPS` after the last of `columns` (replay refuses a single column). */
  readonly withoutOverlaps?: true;
}

/** `term WITH operator` of `EXCLUDE`: an index term and its operator, which is not resolved. */
export interface ExcludeElement extends IndexTerm {
  readonly operator: SortOperator;
}

/**
 * `EXCLUDE [USING method] (term WITH operator, …) [INCLUDE (…)] [WITH (…)] [USING INDEX
 * TABLESPACE name] [WHERE (predicate)]`. `method` is present exactly when written; PostgreSQL
 * defaults to btree.
 */
export interface ExcludeTableConstraint
  extends ConstraintName, ConstraintIndexParameters, Deferrability {
  readonly _tag: "Exclude";
  /** At least one element. */
  readonly elements: readonly ExcludeElement[];
  /** `INCLUDE (…)`, at least one column when present, in written order. */
  readonly include?: readonly string[];
  readonly method?: string;
  readonly where?: Expression;
}

export interface ForeignKeyTableConstraint
  extends ConstraintName, Deferrability, Enforcement, ReferenceClause {
  readonly _tag: "ForeignKey";
  readonly columns: readonly string[];
  readonly notValid?: true;
  /** `PERIOD` before the last of `columns` and of `referencedColumns` (when listed). */
  readonly period?: true;
  readonly referencedColumns?: readonly string[];
}

export type TableConstraint =
  | CheckTableConstraint
  | ExcludeTableConstraint
  | ForeignKeyTableConstraint
  | NotNullTableConstraint
  | PrimaryKeyTableConstraint
  | UniqueTableConstraint;

/** What `LIKE` can copy, as `INCLUDING` and `EXCLUDING` name it. */
export type LikeOptionKind =
  | "ALL"
  | "COMMENTS"
  | "COMPRESSION"
  | "CONSTRAINTS"
  | "DEFAULTS"
  | "GENERATED"
  | "IDENTITY"
  | "INDEXES"
  | "STATISTICS"
  | "STORAGE";

/** `INCLUDING option` or `EXCLUDING option`. */
export interface LikeOption {
  readonly include: boolean;
  readonly kind: LikeOptionKind;
}

/**
 * `LIKE source [{ INCLUDING | EXCLUDING } option …]`, an element of `CREATE TABLE` that copies the
 * columns of `source` where it stands. The options apply in the order written.
 */
export interface TableLike {
  readonly _tag: "Like";
  readonly options: readonly LikeOption[];
  readonly source: {
    readonly name: string;
    readonly schema?: string;
  };
}

/**
 * `name [WITH OPTIONS] [constraint …]`, a column of a typed table (`CREATE TABLE … OF type`): the
 * type comes from the composite type. `withOptions` is present when `WITH OPTIONS` is written.
 */
export interface ColumnOptions {
  readonly _tag: "ColumnOptions";
  readonly constraints: readonly ColumnConstraint[];
  readonly name: string;
  readonly withOptions?: true;
}

export type TableElement = ColumnDefinition | ColumnOptions | TableConstraint | TableLike;

/** `ON COMMIT` of a table: what happens to its rows at the end of a transaction. */
export type OnCommit = "DELETE ROWS" | "DROP" | "PRESERVE ROWS";

/**
 * `CREATE [GLOBAL | LOCAL] {TEMPORARY | TEMP} TABLE [schema.]name ( element [, …] ) [USING method]
 * [WITH (…) | WITHOUT OIDS] [ON COMMIT …] [TABLESPACE name]`. `GLOBAL` and `LOCAL`, which
 * PostgreSQL ignores, are not kept; the storage clauses are those of `table`.
 */
export interface CreateTemporaryTable {
  readonly _tag: "CreateTemporaryTable";
  /** `TEMP`, written instead of `TEMPORARY`. */
  readonly keyword?: "TEMP";
  /** Present when written. */
  readonly onCommit?: OnCommit;
  /** The definition; `ifNotExists` is false. */
  readonly table: CreateTable;
}

/**
 * One element of a partition key: a column, a function call or a parenthesized expression, then
 * `[COLLATE collation] [opclass]` (ADR 0056 Decision 5.1). A column is a `ColumnReference` without
 * table. The element takes no sort order and no operator class parameters.
 */
export interface PartitionKeyElement {
  readonly collation?: string;
  readonly collationSchema?: string;
  readonly expression: Expression;
  /** A built-in operator class, or one of the extension catalog, with the qualifier as written. */
  readonly opclass?: { readonly name: string; readonly schema?: string };
}

/** `PARTITION BY RANGE | LIST | HASH ( element [, …] )`: the strategy and the key, at least one element. */
export interface PartitionBy {
  readonly key: readonly PartitionKeyElement[];
  readonly strategy: "hash" | "list" | "range";
}

/** A datum of a range bound: an expression, `MINVALUE` or `MAXVALUE`. */
export type PartitionDatum =
  | Expression
  | { readonly _tag: "MaxValue" }
  | { readonly _tag: "MinValue" };

/**
 * The bound of a partition (ADR 0056 Decision 5.2), shared by `CREATE TABLE … PARTITION OF` and
 * `ATTACH PARTITION`: `FOR VALUES IN (…)`, `FROM (…) TO (…)`, `WITH (MODULUS m, REMAINDER r)` or
 * `DEFAULT`. The lists hold at least one value.
 */
export type PartitionBound =
  | { readonly _tag: "Default" }
  | { readonly _tag: "Hash"; readonly modulus: number; readonly remainder: number }
  | { readonly _tag: "In"; readonly values: readonly Expression[] }
  | {
      readonly _tag: "Range";
      readonly from: readonly PartitionDatum[];
      readonly to: readonly PartitionDatum[];
    };

/**
 * `CREATE [UNLOGGED] TABLE [IF NOT EXISTS] [schema.]name ( element [, …] ) [INHERITS (parent, …)]
 * [PARTITION BY …] [USING method] [WITH (parameter, …) | WITHOUT OIDS] [ON COMMIT …] [TABLESPACE name]`. Each
 * optional field is present exactly when written.
 */
export interface CreateTable {
  readonly _tag: "CreateTable";
  readonly elements: readonly TableElement[];
  readonly ifNotExists: boolean;
  /** `INHERITS (parent, …)`, read right after the element list; at least one parent when present. */
  readonly inherits?: readonly {
    readonly name: string;
    readonly schema?: string;
  }[];
  readonly name: string;
  /**
   * `OF type_name`, a typed table (ADR 0056 Decision 11.1): `elements` are then column options and
   * table constraints, and the parenthesised list is written only when it is not empty. Replay
   * refuses it until composite types are modelled.
   */
  readonly ofType?: {
    readonly name: string;
    readonly schema?: string;
  };
  /** Refused in replay unless the table is temporary. */
  readonly onCommit?: OnCommit;
  /** At least one parameter when present; never with `withoutOids`. */
  readonly parameters?: readonly StorageParameter[];
  /** `PARTITION BY`, read after `INHERITS` and before `USING` (PostgreSQL's clause order). */
  readonly partitionBy?: PartitionBy;
  /**
   * `PARTITION OF parent [( element, … )] bound` (ADR 0056 Decision 5.2): `elements` are then
   * column options and table constraints, as for a typed table, and the parenthesised list is
   * written only when it is not empty.
   */
  readonly partitionOf?: {
    readonly bound: PartitionBound;
    readonly parent: { readonly name: string; readonly schema?: string };
  };
  readonly schema?: string;
  readonly tablespace?: string;
  readonly unlogged?: true;
  readonly using?: string;
  readonly withoutOids?: true;
}

/** The value of a storage parameter: a number, a string or a word, as written. */
export type StorageValue =
  | { readonly _tag: "Number"; readonly value: string }
  | { readonly _tag: "String"; readonly value: string }
  | { readonly _tag: "Word"; readonly value: string };

/** `[namespace.]name [= value]` of `WITH ( … )`. */
export interface StorageParameter {
  readonly name: string;
  readonly namespace?: string;
  readonly value?: StorageValue;
}

/** `EXECUTE name [( argument [, …] )]`, the source of `CREATE TABLE … AS EXECUTE`. */
export interface ExecutePrepared {
  readonly _tag: "ExecutePrepared";
  /** At least one argument when present. */
  readonly arguments?: readonly Expression[];
  readonly name: string;
}

/**
 * `CREATE [TEMPORARY | TEMP | UNLOGGED] TABLE [IF NOT EXISTS] [schema.]name [(column, …)]
 * [USING method] [WITH (parameter, …) | WITHOUT OIDS] [ON COMMIT …] [TABLESPACE name] AS query
 * [WITH NO DATA]` (ADR 0054 Decision 6). `GLOBAL` and `LOCAL`, which PostgreSQL ignores, and the
 * default `WITH DATA` are not kept.
 */
export interface CreateTableAs {
  readonly _tag: "CreateTableAs";
  /** At least one name when present. */
  readonly columns?: readonly string[];
  readonly ifNotExists: boolean;
  readonly name: string;
  readonly noData?: true;
  readonly onCommit?: OnCommit;
  /** At least one parameter when present; never with `withoutOids`. */
  readonly parameters?: readonly StorageParameter[];
  readonly persistence?: "TEMP" | "TEMPORARY" | "UNLOGGED";
  readonly query: ExecutePrepared | Query;
  readonly schema?: string;
  readonly tablespace?: string;
  readonly using?: string;
  readonly withoutOids?: true;
}
