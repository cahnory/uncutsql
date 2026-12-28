import type { DatabaseColumn, TableIdentity } from "./model.ts";

/** A normalized column key scoped to its qualified relation. */
export interface ColumnIdentity {
  readonly key: DatabaseColumn["key"];
  readonly table: TableIdentity;
}

export type SemanticSubject =
  | { readonly table: TableIdentity }
  | { readonly column: ColumnIdentity };

/** A condition describes a dependency on database behavior, such as a default expression's result. */
export type SemanticFact<T> =
  | { readonly status: "known"; readonly value: T }
  | { readonly status: "unknown" }
  | { readonly reason: string; readonly status: "conditional" };

/** A nested value: its non-null domain and whether it may be NULL. */
export interface SemanticElement {
  readonly domain: SemanticValueDomain;
  /** False only when the dialect proves that the element is never NULL. */
  readonly nullable: boolean;
}

/** A struct field. Names are unique within a struct, compared exactly. */
export interface SemanticStructField extends SemanticElement {
  /** Original field name, as the database returns it. */
  readonly name: string;
}

/**
 * Dialect-neutral, non-null database values. Numeric bounds are inclusive and exact decimal strings.
 * Domains are equal when they are structurally equal, field and value order included.
 */
export type SemanticValueDomain =
  | {
      readonly kind: "decimal" | "integer" | "real";
      readonly maximum?: string;
      readonly minimum?: string;
      /**
       * The non-finite values the type stores unchanged, in the order NaN, Infinity, -Infinity,
       * non-empty. Absent: none.
       */
      readonly nonFinite?: readonly ("NaN" | "Infinity" | "-Infinity")[];
      readonly precision?: {
        readonly digits: number;
        readonly radix: 2 | 10;
        /** Decimal scale, when known. */
        readonly scale?: number;
      };
    }
  | {
      /**
       * A dialect's label for a subset of the kind, or for a nominal type when `kind` is `opaque`;
       * core compares labels without knowing what they mean. Absent: unlabelled.
       */
      readonly class?: string;
      /** The most fractional-second digits a value keeps. Absent: any. */
      readonly fractionalDigits?: number;
      readonly kind: "binary" | "boolean" | "date" | "json" | "opaque" | "time" | "timestamp";
    }
  | {
      /** A dialect's label for a subset of text, compared as on the scalar variant. */
      readonly class?: string;
      readonly kind: "text";
      /** The most characters (code points) a value may hold, a positive integer. Absent: any. */
      readonly maxLength?: number;
      /**
       * The only non-null values the type allows, in the type's order: unique, compared exactly,
       * possibly empty. Absent: any text.
       */
      readonly values?: readonly string[];
    }
  | {
      /** An ordered sequence. */
      readonly element: SemanticElement;
      readonly kind: "list";
      /** Exact number of elements, when the type fixes it. A positive integer. */
      readonly length?: number;
    }
  | {
      /** Fields in declaration order, always present (a NULL field holds NULL). At least one. */
      readonly fields: readonly SemanticStructField[];
      readonly kind: "struct";
    }
  | {
      /** A dictionary with unique keys. A map key is never NULL. */
      readonly key: SemanticValueDomain;
      readonly kind: "map";
      readonly value: SemanticElement;
    };

export interface SemanticColumnType {
  /** A known null means there is no declared expectation. Opaque describes an unclassified type. */
  readonly declared: SemanticFact<SemanticValueDomain | null>;
  /** Whether the declared expectation constrains stored values, after any coercion. */
  readonly enforcement: SemanticFact<"advisory" | "enforced" | "unconstrained">;
  /** Exhaustive non-null database value domains when known. Read nullability is separate. */
  readonly possibleValues: SemanticFact<readonly SemanticValueDomain[]>;
}

export interface SemanticWritePolicy {
  /** Whether an explicit value can be written to the column. */
  readonly allowed: SemanticFact<boolean>;
  /** Effect of supplying SQL NULL as an explicit value. */
  readonly explicitNull: SemanticFact<"accepted" | "generates-value" | "rejected">;
}

export interface SemanticInsertPolicy extends SemanticWritePolicy {
  /** Whether the caller may leave out the column. */
  readonly omission: SemanticFact<"allowed" | "required">;
}

export interface SemanticColumn {
  /** The column's comment: non-empty, as the database stores it. */
  readonly comment?: string;
  /** A known null means there is no computed expression. */
  readonly computed: SemanticFact<{
    readonly storage: SemanticFact<"stored" | "virtual">;
  } | null>;
  /** The kind of declared default, independently of whether omission succeeds. */
  readonly default: SemanticFact<"expression" | "none" | "null">;
  readonly identity: ColumnIdentity;
  /** Automatic identity behavior, independently of ordinary defaults and computed expressions. */
  readonly identityGeneration: SemanticFact<"always" | "by-default" | "none">;
  readonly insert: SemanticInsertPolicy;
  /** Original SQL column name. */
  readonly name: string;
  readonly readNullable: SemanticFact<boolean>;
  readonly type: SemanticColumnType;
  readonly update: SemanticWritePolicy;
}

export interface SemanticKey {
  /** Normalized column keys in key order, scoped to the containing relation. */
  readonly columns: readonly DatabaseColumn["key"][];
  readonly kind: "primary" | "unique";
}

export type SemanticForeignKeyTarget =
  | {
      readonly columns: readonly DatabaseColumn["key"][];
      readonly status: "resolved";
      readonly table: TableIdentity;
    }
  | {
      /** Original referenced column names when the declaration specifies them. */
      readonly columnNames?: readonly string[];
      readonly name: string;
      readonly status: "unresolved";
      /** Intended normalized target identity with qualification supplied by the resolver. */
      readonly table: TableIdentity;
    };

export interface SemanticForeignKey {
  /** Local column keys in declaration order, paired by position with resolved target columns. */
  readonly columns: readonly DatabaseColumn["key"][];
  /** The constraint's name, when the SQL declares one (`CONSTRAINT author FOREIGN KEY ...`). */
  readonly name?: string;
  readonly target: SemanticForeignKeyTarget;
}

interface SemanticRelationIdentity {
  /** The relation's comment: non-empty, as the database stores it. */
  readonly comment?: string;
  readonly identity: TableIdentity;
  readonly kind: "table" | "view" | "virtualTable";
  /** Original SQL relation name. */
  readonly name: string;
}

/** A column that `SELECT *` does not return, readable when named. It has no write facts. */
export type SemanticHiddenColumn = Pick<
  SemanticColumn,
  "identity" | "name" | "readNullable" | "type"
>;

export type SemanticRelation =
  | (SemanticRelationIdentity & {
      readonly columns: readonly SemanticColumn[];
      readonly foreignKeys: readonly SemanticForeignKey[];
      /** Absent when empty. A key may name one of them. */
      readonly hiddenColumns?: readonly SemanticHiddenColumn[];
      readonly keys: readonly SemanticKey[];
      readonly status: "resolved";
    })
  | (SemanticRelationIdentity & {
      /** Declared SQL column names, if available. */
      readonly columnNames?: readonly string[];
      readonly status: "unresolved" | "unsupported";
    });

/** Derived from the structural schema for consumers of database semantics. */
export interface SemanticDatabaseSchema {
  /** The name of the dialect whose semantics the facts describe (`sqlite`, `postgresql`, ...). */
  readonly dialect: string;
  readonly relations: readonly SemanticRelation[];
}

export type SemanticDiagnosticSubject =
  | { readonly identity: ColumnIdentity; readonly kind: "column" }
  | { readonly identity: TableIdentity; readonly kind: "relation" };

export interface SemanticDiagnostic {
  /** Stable diagnostic identifier owned by the producer. */
  readonly code: string;
  /** Explain the issue and how the caller can address it. */
  readonly message: string;
  readonly severity: "error" | "warning";
  readonly subjects: readonly SemanticDiagnosticSubject[];
}

/** Successful resolution can carry diagnostics alongside usable facts. */
export interface SemanticSchemaResolution {
  readonly diagnostics: readonly SemanticDiagnostic[];
  readonly schema: SemanticDatabaseSchema;
}
