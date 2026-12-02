import type {
  BooleanLiteral,
  Expression,
  NullLiteral,
  StringLiteral,
} from "../expression/types.ts";
import type { TypeName } from "../type-name.ts";

/*
 * The AST of CREATE TABLE (ADR 0009 Decision 4). Absent optional fields are omitted, never
 * `undefined`, so every node survives a JSON round trip unchanged.
 */

/** `CONSTRAINT symbol`, the optional label of CHECK, PRIMARY KEY, UNIQUE and FOREIGN KEY. */
export interface ConstraintSymbol {
  /** Absent for a bare `CONSTRAINT`, which names nothing. */
  readonly constraint?: string;
}

/** A number of a literal default, kept as its signed source text without `+` (`-1`, `2.5`). */
export interface SignedNumericLiteral {
  readonly _tag: "NumericLiteral";
  readonly value: string;
}

/** The literal of `DEFAULT literal`: a signed number, a string, `TRUE`, `FALSE` or `NULL`. */
export type DefaultLiteral = BooleanLiteral | NullLiteral | SignedNumericLiteral | StringLiteral;

// Column attributes.

export interface NotNullAttribute {
  readonly _tag: "NotNull";
}

export interface NullAttribute {
  readonly _tag: "Null";
}

/** `DEFAULT literal`. */
export interface LiteralDefault {
  readonly _tag: "Default";
  readonly literal: DefaultLiteral;
}

/** `DEFAULT now`: `CURRENT_TIMESTAMP[(fsp)]` and its synonyms, as the precision. */
export interface NowDefault {
  readonly _tag: "Default";
  readonly now: number;
}

/** `DEFAULT (expr)`: an expression default, a different server state from a literal one. */
export interface ExpressionDefault {
  readonly _tag: "Default";
  readonly expression: Expression;
}

export type DefaultAttribute = ExpressionDefault | LiteralDefault | NowDefault;

/** `ON UPDATE now`, as the precision. */
export interface OnUpdateAttribute {
  readonly _tag: "OnUpdate";
  readonly now: number;
}

export interface AutoIncrementAttribute {
  readonly _tag: "AutoIncrement";
}

/** `[CONSTRAINT [symbol]] CHECK (expr)`. */
export interface CheckAttribute extends ConstraintSymbol {
  readonly _tag: "Check";
  readonly expression: Expression;
}

/** `UNIQUE [KEY]`. */
export interface UniqueAttribute {
  readonly _tag: "Unique";
}

/** `[PRIMARY] KEY`. */
export interface PrimaryKeyAttribute {
  readonly _tag: "PrimaryKey";
}

/**
 * `[GENERATED ALWAYS] AS (expr) [VIRTUAL | STORED]`: a missing keyword decodes as `VIRTUAL`. It
 * stands first among the attributes, as MySQL requires.
 */
export interface GeneratedAttribute {
  readonly _tag: "Generated";
  readonly expression: Expression;
  readonly storage: "STORED" | "VIRTUAL";
}

export type ColumnAttribute =
  | AutoIncrementAttribute
  | CheckAttribute
  | DefaultAttribute
  | GeneratedAttribute
  | NotNullAttribute
  | NullAttribute
  | OnUpdateAttribute
  | PrimaryKeyAttribute
  | UniqueAttribute;

/** `name type [attribute …]`; the type holds `CHARACTER SET` and `COLLATE`. */
export interface ColumnDefinition {
  readonly _tag: "ColumnDefinition";
  readonly attributes: readonly ColumnAttribute[];
  readonly name: string;
  readonly type: TypeName;
}

// Table elements.

/** `ASC` or `DESC` after a key part, kept when written. */
export type KeyOrder = "ASC" | "DESC";

/** `column [(length)] [ASC | DESC]`. */
export interface ColumnKeyPart {
  readonly column: string;
  readonly length?: number;
  readonly order?: KeyOrder;
}

/** `(expr) [ASC | DESC]`: a functional key part. */
export interface ExpressionKeyPart {
  readonly expression: Expression;
  readonly order?: KeyOrder;
}

export type KeyPart = ColumnKeyPart | ExpressionKeyPart;

/** The index types of `USING`. */
export type IndexType = "BTREE" | "HASH";

/**
 * `USING BTREE | HASH`, kept as written (ADR 0021 Decision 1): `before` the key parts (in CREATE
 * INDEX, between the name and `ON`) or `after` them, among the index options.
 */
export interface IndexUsing {
  readonly position: "after" | "before";
  readonly type: IndexType;
}

/** `[CONSTRAINT [symbol]] PRIMARY KEY [USING …] (key_part, …) [USING …]`. */
export interface PrimaryKeyElement extends ConstraintSymbol {
  readonly _tag: "PrimaryKey";
  readonly keyParts: readonly KeyPart[];
  readonly using?: IndexUsing;
}

/** `[CONSTRAINT [symbol]] UNIQUE [INDEX | KEY] [name] [USING …] (key_part, …) [USING …]`. */
export interface UniqueElement extends ConstraintSymbol {
  readonly _tag: "Unique";
  readonly keyParts: readonly KeyPart[];
  /** The index name. */
  readonly name?: string;
  readonly using?: IndexUsing;
}

/** `{INDEX | KEY} name [USING …] (key_part, …) [USING …]`; the name is required. */
export interface IndexElement {
  readonly _tag: "Index";
  readonly keyParts: readonly KeyPart[];
  readonly name: string;
  readonly using?: IndexUsing;
}

export type ReferentialAction = "CASCADE" | "NO ACTION" | "RESTRICT" | "SET NULL";

/**
 * `[CONSTRAINT [symbol]] FOREIGN KEY [name] (column, …) REFERENCES [db.]table (column, …)
 * [ON DELETE action] [ON UPDATE action]`.
 */
export interface ForeignKeyElement extends ConstraintSymbol {
  readonly _tag: "ForeignKey";
  readonly columns: readonly string[];
  /** The index name. */
  readonly name?: string;
  readonly onDelete?: ReferentialAction;
  readonly onUpdate?: ReferentialAction;
  readonly referencedColumns: readonly string[];
  readonly referencedDatabase?: string;
  readonly referencedTable: string;
}

/** `[CONSTRAINT [symbol]] CHECK (expr)`. */
export interface CheckElement extends ConstraintSymbol {
  readonly _tag: "Check";
  readonly expression: Expression;
}

export type TableConstraint =
  | CheckElement
  | ForeignKeyElement
  | IndexElement
  | PrimaryKeyElement
  | UniqueElement;

export type TableElement = ColumnDefinition | TableConstraint;

// Table options.

/** `ENGINE [=] InnoDB`, the only engine of the subset. */
export interface EngineOption {
  readonly _tag: "Engine";
}

/** `[DEFAULT] {CHARACTER SET | CHARSET} [=] charset`, lower-cased. */
export interface CharacterSetOption {
  readonly _tag: "CharacterSet";
  readonly charset: string;
}

/** `[DEFAULT] COLLATE [=] collation`, lower-cased. */
export interface CollateOption {
  readonly _tag: "Collate";
  readonly collation: string;
}

export type TableOption = CharacterSetOption | CollateOption | EngineOption;

/** `CREATE TABLE [IF NOT EXISTS] [db.]name ( element [, …] ) [option [[,] …]]`. */
export interface CreateTable {
  readonly _tag: "CreateTable";
  readonly database?: string;
  readonly elements: readonly TableElement[];
  readonly ifNotExists: boolean;
  readonly name: string;
  readonly options: readonly TableOption[];
}
