// The graph schema as this generator writes it: the input of `database(schema)` in
// `@uncutsql/query`. The generator does not depend on the package it writes for: the module it
// writes checks the schema with `satisfies GraphSchema`, where the application compiles it.

/**
 * What a column holds, as the graph reads and writes it. It decides the TypeScript type of the
 * column and how a value is decoded and checked at execution.
 */
export type GraphColumnType =
  | "binary"
  | "boolean"
  | "date"
  | "decimal"
  | "integer"
  | "json"
  | "opaque"
  | "real"
  | "text"
  | "time"
  | "timestamp";

/**
 * The JavaScript value a column is read and written as, from a @uncutsql/typescript profile.
 * Absent: the value as JSON gives it (`number`, `string`, `boolean`, ...).
 */
export interface GraphRead {
  readonly as: "bigint" | "binary" | "boolean" | "date" | "number" | "string";
  /** A brand identity: the value is `Brand<T, identity>` in the types. */
  readonly brand?: string;
  /** The only values the column holds (an enum), as a union of literals in the types. */
  readonly literals?: readonly (number | string)[];
}

export interface GraphColumn {
  /** Whether an insert must, may or cannot write the column (NOT NULL without default, default, generated). */
  readonly insert: "forbidden" | "optional" | "required";
  readonly nullable: boolean;
  /** The representation a profile gives the column. */
  readonly read?: GraphRead;
  readonly type: GraphColumnType;
  /** Whether an update can write the column (false for generated columns). */
  readonly update: boolean;
  /**
   * An integer column that may hold values beyond 2^53: they travel as text and are checked when
   * decoded, never rounded silently.
   */
  readonly wide?: true;
}

export interface GraphRelation {
  readonly cardinality: "many" | "one";
  /**
   * Which side holds the foreign key: the table of the relation (`local`, the side named after the
   * constraint), or the target (`target`, the reverse side).
   */
  readonly foreignKey: "local" | "target";
  /** A `one` relation is nullable when the row may have no match (nullable foreign key, reverse side). */
  readonly nullable: boolean;
  /** Column pairs `[local, target]`: the target rows are those whose target columns equal the local ones. */
  readonly on: readonly (readonly [string, string])[];
  readonly table: string;
}

export interface GraphTable {
  readonly columns: { readonly [name: string]: GraphColumn };
  /** The primary key first, then the unique keys, each as column names. */
  readonly keys: readonly (readonly string[])[];
  /**
   * The SQL name of the table, when the graph names it otherwise: a name that several namespaces
   * hold is qualified in the graph (`audit.users`).
   */
  readonly name?: string;
  readonly relations: { readonly [name: string]: GraphRelation };
  /** The namespace that holds the table, when the dialect has one. */
  readonly schema?: string;
}

/** The dialects the graph compiles for. */
export type SqlDialect = "postgresql" | "sqlite";

export const sqlDialects: readonly SqlDialect[] = ["postgresql", "sqlite"];

/** The schema the graph grammar checks and compiles against. Keys are SQL names. */
export interface GraphSchema {
  /** The dialect whose SQL the schema is replayed from. */
  readonly dialect: SqlDialect;
  readonly tables: { readonly [name: string]: GraphTable };
}

export interface GraphSchemaDiagnostic {
  readonly message: string;
  readonly severity: "error" | "warning";
}
