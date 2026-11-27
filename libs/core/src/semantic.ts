import type { DatabaseColumn, TableIdentity } from "./model.ts";

/** A normalized column key scoped to its qualified relation. */
export interface ColumnIdentity {
  readonly key: DatabaseColumn["key"];
  readonly table: TableIdentity;
}

/** A condition describes a dependency on database behavior, such as a default expression's result. */
export type SemanticFact<T> =
  | { readonly status: "known"; readonly value: T }
  | { readonly status: "unknown" }
  | { readonly reason: string; readonly status: "conditional" };

/** Dialect-neutral, non-null database values. Numeric bounds are inclusive and exact decimal strings. */
export type SemanticValueDomain =
  | {
      readonly kind: "decimal" | "integer" | "real";
      readonly maximum?: string;
      readonly minimum?: string;
      readonly precision?: {
        readonly digits: number;
        readonly radix: 2 | 10;
        /** Decimal scale, when known. */
        readonly scale?: number;
      };
    }
  | {
      readonly kind:
        | "binary"
        | "boolean"
        | "date"
        | "json"
        | "opaque"
        | "text"
        | "time"
        | "timestamp";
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
  readonly target: SemanticForeignKeyTarget;
}

interface SemanticRelationIdentity {
  readonly identity: TableIdentity;
  readonly kind: "table" | "view";
  /** Original SQL relation name. */
  readonly name: string;
}

export type SemanticRelation =
  | (SemanticRelationIdentity & {
      readonly columns: readonly SemanticColumn[];
      readonly foreignKeys: readonly SemanticForeignKey[];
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
