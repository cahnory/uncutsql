import type {
  ApplicationContract,
  CodegenDiagnostic,
  ColumnIdentity,
  SemanticFact,
  SemanticValueDomain,
  TableIdentity,
} from "@uncutsql/core";

export const typeScriptApplicationContract = {
  id: "@uncutsql/typescript",
  version: 5,
} as const satisfies ApplicationContract;

/** An opaque type-only import. Use "default" for a default export. */
export interface TypeScriptImportReference {
  readonly exportName: string;
  readonly moduleSpecifier: string;
}

export interface TypeScriptObjectProperty {
  /** Property key, unique within the object. Order is significant for rendering. */
  readonly name: string;
  readonly value: TypeScriptValueType;
}

export type TypeScriptNonFinite = "NaN" | "Infinity" | "-Infinity";

export type TypeScriptLimits = {
  /** At most `digits − scale` integral and `scale` fractional digits (number and string bases). */
  readonly decimal?: { readonly digits: number; readonly scale: number };
  /** A safe integer (number base only). */
  readonly integer?: true;
  /** Inclusive upper bound as an exact integer string (number and bigint bases). */
  readonly maximum?: string;
  /** The most code points (string base only), a positive integer. */
  readonly maxLength?: number;
  /** Inclusive lower bound as an exact integer string (number and bigint bases). */
  readonly minimum?: string;
};

type TypeScriptNonNullValueAtom =
  | {
      readonly kind: "limited";
      /** At least one field, allowed by the base primitive of `value`. */
      readonly limits: TypeScriptLimits;
      /** A primitive, a brand or a named brand. */
      readonly value: TypeScriptNonNullValueAtom;
    }
  | { readonly element: TypeScriptValueType; readonly kind: "array" }
  | { readonly kind: "object"; readonly properties: readonly TypeScriptObjectProperty[] }
  | {
      /** The base is the non-null domain for this use of the brand. */
      readonly base: TypeScriptNonNullValueType;
      readonly identity: string;
      readonly kind: "brand";
    }
  | { readonly kind: "binary"; readonly name: "Uint8Array" }
  | { readonly kind: "date"; readonly name: "Date" }
  | { readonly kind: "external"; readonly reference: TypeScriptImportReference }
  | { readonly kind: "literal"; readonly value: boolean | number | string | bigint }
  | { readonly id: string; readonly kind: "named" }
  | { readonly kind: "primitive"; readonly name: "bigint" | "boolean" | "string" }
  | {
      readonly kind: "primitive";
      readonly name: "number";
      /** Non-finite numbers accepted besides finite ones, in this order, non-empty. Absent: none. */
      readonly nonFinite?: readonly TypeScriptNonFinite[];
    };

type TypeScriptNull = { readonly kind: "null" };
type TypeScriptUnion<Member> = {
  readonly kind: "union";
  readonly members: readonly [Member, Member, ...Member[]];
};

/** A non-null value atom or a union of non-null atoms. */
export type TypeScriptNonNullValueType =
  | TypeScriptNonNullValueAtom
  | TypeScriptUnion<TypeScriptNonNullValueAtom>;

type TypeScriptValueAtom = TypeScriptNonNullValueAtom | TypeScriptNull;

/** A value may be NULL through a null atom. Omission belongs to the operation. */
export type TypeScriptValueType = TypeScriptValueAtom | TypeScriptUnion<TypeScriptValueAtom>;

export interface TypeScriptNamedType {
  /** Stable schema-local identity used by named references. */
  readonly id: string;
  /** Suggested declaration name. Consumers can allocate an equivalent alias. */
  readonly name: string;
  readonly value: TypeScriptNonNullValueType;
}

type TypeScriptWrite<Omission extends "allowed" | "required"> =
  | { readonly allowed: false }
  | {
      readonly allowed: true;
      readonly omission: Omission;
      readonly value: TypeScriptValueType;
    };

export type TypeScriptInsert = TypeScriptWrite<"allowed" | "required">;
export type TypeScriptUpdate = TypeScriptWrite<"allowed">;

/**
 * Facts of the database a generator may read for what it renders that is not a representation
 * (ADR 0059): a representation is the mapper's `select`, `insert` and `update`, never a reading of
 * these.
 */
export interface TypeScriptColumnFacts {
  /** The column's declared domain, as the semantic model gives it (unknown stays unknown). */
  readonly declared: SemanticFact<SemanticValueDomain | null>;
}

/** A key of a table, its columns by `propertyName`. */
export interface TypeScriptKey {
  readonly columns: readonly string[];
  readonly kind: "primary" | "unique";
}

/** A resolved foreign key, its columns and its target's columns by `propertyName`. */
export interface TypeScriptForeignKey {
  readonly columns: readonly string[];
  /** The constraint's name, when the SQL declares one. */
  readonly name?: string;
  readonly target: { readonly columns: readonly string[]; readonly table: TableIdentity };
}

export interface TypeScriptColumn {
  /** The column's comment, non-empty. Generators emit it as documentation. */
  readonly comment?: string;
  /** Facts of the database, passed through by the mapper (ADR 0059). */
  readonly database: TypeScriptColumnFacts;
  readonly identity: ColumnIdentity;
  readonly insert: TypeScriptInsert;
  /** Non-empty notes identifying the profile policies that supplied the value types. */
  readonly notes?: readonly string[];
  /** The application property key, preserving the original SQL column name in v1. */
  readonly propertyName: string;
  readonly select: TypeScriptValueType;
  readonly update: TypeScriptUpdate;
}

export type TypeScriptHiddenColumn = Pick<
  TypeScriptColumn,
  "database" | "identity" | "notes" | "propertyName"
> & {
  /** Absent when the domain is `opaque` and the profile gives `opaque` no representation. */
  readonly select?: TypeScriptValueType;
};

export interface TypeScriptTable {
  readonly columns: readonly TypeScriptColumn[];
  /** The table's comment, non-empty. Generators emit it as documentation. */
  readonly comment?: string;
  /** Its resolved foreign keys, in declaration order (ADR 0059). */
  readonly foreignKeys: readonly TypeScriptForeignKey[];
  /**
   * The columns that `SELECT *` does not return, read when named; absent when there are none. They
   * are not properties of a row, an insert or an update. A key may name one.
   */
  readonly hiddenColumns?: readonly TypeScriptHiddenColumn[];
  readonly identity: TableIdentity;
  /** Its keys, the primary key first (ADR 0059). */
  readonly keys: readonly TypeScriptKey[];
  readonly kind: "table" | "virtualTable";
  /** The application property key, preserving the original SQL table name in v1. */
  readonly propertyName: string;
  readonly status: "mapped";
}

export interface TypeScriptUnsupportedRelation {
  /** Original SQL column names when known. */
  readonly columnNames?: readonly string[];
  readonly identity: TableIdentity;
  readonly kind: "table" | "view" | "virtualTable";
  /** Original SQL relation name for diagnostics. */
  readonly name: string;
  readonly status: "unresolved" | "unsupported";
}

export type TypeScriptRelation = TypeScriptTable | TypeScriptUnsupportedRelation;

/**
 * The phantom property a `Brand` carries its identity in: the `unique symbol` of
 * `@uncutsql/typescript`, which generated modules then import, or a string key they declare
 * themselves, which needs no dependency. A string key is structural: modules that declare it
 * alike give the same types.
 */
export type TypeScriptBrandProperty =
  | { readonly kind: "string"; readonly name: string }
  | { readonly kind: "symbol" };

export interface TypeScriptApplicationSchema {
  /** How every generated module declares `Brand`: all of them alike, so their brands agree. */
  readonly brand: TypeScriptBrandProperty;
  readonly contract: typeof typeScriptApplicationContract;
  readonly diagnostics: readonly CodegenDiagnostic[];
  /** The dialect whose semantics the facts describe (ADR 0059). */
  readonly dialect: string;
  readonly namedTypes: readonly TypeScriptNamedType[];
  readonly relations: readonly TypeScriptRelation[];
}
