// The write side of the types: create (with nested rows and upserts), update, delete. The twin
// of the write rules of `check.ts`.
import type { GraphSchema } from "../schema.ts";
import type {
  ConflictScope,
  CreatingScope,
  FixesKey,
  Join,
  KeysText,
  RowScope,
  ScalarOfColumn,
  Scope,
  SelectResult,
  StringKey,
  TypeName,
  TypeOf,
  Validate,
  ValidateFields,
  Value,
} from "./read.ts";

type Tables<DB extends GraphSchema> = DB["tables"];
type Table = GraphSchema["tables"][string];
type Column = Table["columns"][string];
type Relation = Table["relations"][string];

type TableNames<DB extends GraphSchema> = StringKey<Tables<DB>>;

type ColumnPosition<C extends Column> = {
  nullable: C["nullable"];
  scalar: ScalarOfColumn<C["type"]>;
};

type LocalTexts<On> = {
  [I in keyof On]: On[I] extends readonly [infer Local extends string, unknown]
    ? `'${Local}'`
    : never;
};
type ForeignKeys<R extends Relation> =
  LocalTexts<R["on"]> extends infer Texts extends readonly string[] ? Join<Texts, ", "> : never;

/** A value written into a column: its type, its nullability; a param takes the column's type. */
type ValidateWrite<X, S extends Scope, Name extends string, C extends Column> = X extends null
  ? C["nullable"] extends true
    ? X
    : `✗ '${Name}' is NOT NULL`
  : Validate<X, S, "value", [], ColumnPosition<C>> extends infer Mirror
    ? [X] extends [Mirror]
      ? TypeOf<X, S> extends Value<infer V, infer N, false, infer P>
        ? [P] extends [never]
          ? V extends "null" | "unknown" | ScalarOfColumn<C["type"]>
            ? [N, C["nullable"]] extends [true, false]
              ? `✗ ${X extends string ? `'${X}': ` : ""}got a single ${TypeName<V, N>}, '${Name}' is NOT NULL: use { coalesce: [...] } or { required: [...] }`
              : X
            : `✗ cannot write a ${V} into '${Name}' (${ScalarOfColumn<C["type"]>})`
          : X
        : X
      : Mirror
    : never;

type Required<T extends Table, Row, Filled extends string> = Exclude<
  {
    [K in StringKey<T["columns"]>]: T["columns"][K]["insert"] extends "required" ? K : never;
  }[StringKey<T["columns"]>],
  keyof Row | Filled
>;

type FilledBy<R extends Relation> = R["on"][number][1];

type ValidateRow<
  DB extends GraphSchema,
  Row,
  TName extends string,
  S extends Scope,
  Filled extends string,
> = Tables<DB>[TName] extends infer T extends Table
  ? {
      [K in keyof Row]: K extends StringKey<T["columns"]>
        ? Row[K] extends readonly unknown[]
          ? `✗ '${K}' is a column: it takes one value, not a list`
          : K extends Filled
            ? `✗ '${K}' is filled from the parent row`
            : T["columns"][K]["insert"] extends "forbidden"
              ? `✗ '${K}' is generated, it cannot be written`
              : ValidateWrite<Row[K], S, K, T["columns"][K]>
        : K extends StringKey<T["relations"]>
          ? T["relations"][K] extends infer R extends Relation
            ? R["cardinality"] extends "one"
              ? `✗ '${K}' is a 'one' relation: write its foreign key ${ForeignKeys<R>}`
              : Row[K] extends readonly unknown[]
                ? ValidateChildren<
                    DB,
                    Row[K],
                    R["table"],
                    CreatingScope<DB, R["table"], S, `${S["id"]}/${K}`>,
                    FilledBy<R>
                  >
                : `✗ '${K}' is a 'many' relation: it takes a list of rows`
            : never
          : Row[K] extends readonly unknown[]
            ? `✗ unknown relation '${K & string}' of '${TName}'`
            : `✗ unknown column '${K & string}' of '${TName}'`;
    } & { [K in Required<T, Row, Filled>]: `✗ '${K}' is NOT NULL without default` }
  : never;

// A homomorphic mapping over a type parameter keeps a tuple a tuple.
type ValidateChildren<
  DB extends GraphSchema,
  Rows,
  TName extends string,
  S extends Scope,
  Filled extends string,
> = {
  [I in keyof Rows]: ValidateRow<DB, Rows[I], TName, S, Filled>;
};

type ValidateSet<
  DB extends GraphSchema,
  Set,
  TName extends string,
  S extends Scope,
> = Tables<DB>[TName] extends infer T extends Table
  ? {
      [K in keyof Set]: K extends StringKey<T["columns"]>
        ? T["columns"][K]["update"] extends false
          ? `✗ '${K}' is generated, it cannot be written`
          : ValidateWrite<Set[K], S, K, T["columns"][K]>
        : K extends StringKey<T["relations"]>
          ? `✗ '${K}' is a relation: an update writes columns`
          : `✗ unknown column '${K & string}' of '${TName}'`;
    }
  : never;

type KeyMatches<Keys, On extends readonly string[]> = {
  [I in keyof Keys]: Keys[I] extends readonly string[]
    ? Keys[I]["length"] extends On["length"]
      ? [Keys[I][number]] extends [On[number]]
        ? true
        : false
      : false
    : false;
};
type IsKey<T extends Table, On extends readonly string[]> =
  KeyMatches<T["keys"], On> extends infer Matches extends readonly boolean[]
    ? true extends Matches[number]
      ? true
      : false
    : false;

type ValidateConflict<
  DB extends GraphSchema,
  C,
  TName extends string,
> = Tables<DB>[TName] extends infer T extends Table
  ? {
      [K in keyof C]: K extends "on"
        ? C[K] extends infer On extends readonly string[]
          ? IsKey<T, On> extends true
            ? On
            : `✗ '${Join<On, ", ">}' is not a key of '${TName}': on needs one (${KeysText<T["keys"]>})`
          : "✗ on lists the columns of a key"
        : K extends "set"
          ? C[K] extends "nothing"
            ? C[K]
            : ValidateSet<DB, C[K], TName, ConflictScope<DB, TName>>
          : K extends "where"
            ? C extends { set: "nothing" }
              ? '✗ onConflict.where decides whether the existing row is updated: it needs a set, not "nothing"'
              : Validate<C[K], ConflictScope<DB, TName>, "boolean", []>
            : `✗ onConflict takes on, set and where, not '${K & string}'`;
    }
  : never;

type ValidateSelect<
  DB extends GraphSchema,
  Sel,
  TName extends string,
  W extends Scope["write"],
> = W extends "returning"
  ? ValidateFields<Sel, RowScope<DB, TName, Sel, W>>
  : DB["tables"][TName]["keys"] extends readonly []
    ? `✗ '${TName}' has no key: reading the written rows needs one`
    : ValidateFields<Sel, RowScope<DB, TName, Sel, W>>;

// `where` in the keys, optional or not: while a definition is completed, M is the constraint, whose
// `where` is optional, and a message here would make the editor offer the methods of String.
type WhereRequired<M, Verb extends string, TName extends string> = "where" extends keyof M
  ? unknown
  : {
      where: `✗ ${Verb} without where changes every row of '${TName}': write where: true if that is the intent`;
    };

type ValidateValues<DB extends GraphSchema, V, TName extends string> = V extends readonly unknown[]
  ? { [I in keyof V]: ValidateRow<DB, V[I], TName, CreatingScope<DB, TName, null, "">, never> }
  : ValidateRow<DB, V, TName, CreatingScope<DB, TName, null, "">, never>;

// One homomorphic mapping over the mutation's own keys (a mapping over other keys would make the
// constraint of `mutation(...)` circular), plus the keys it must have.
type ValidateVerb<
  DB extends GraphSchema,
  M,
  Verb extends "create" | "delete" | "update",
  TName extends string,
> = {
  [K in keyof M]: K extends Verb
    ? M[K]
    : K extends "select"
      ? ValidateSelect<DB, M[K], TName, Verb extends "delete" ? "returning" : "read">
      : K extends "where"
        ? Verb extends "create"
          ? `✗ create takes values, onConflict and select, not 'where'`
          : Validate<M[K], RowScope<DB, TName, null, "read">, "boolean", []>
        : [Verb, K] extends ["create", "values"]
          ? ValidateValues<DB, M[K], TName>
          : [Verb, K] extends ["create", "onConflict"]
            ? ValidateConflict<DB, M[K], TName>
            : [Verb, K] extends ["update", "set"]
              ? keyof M[K] extends never
                ? "✗ an update writes at least one column"
                : ValidateSet<DB, M[K], TName, RowScope<DB, TName, null, "set">>
              : `✗ ${Verb} takes ${Verb extends "create" ? "values, onConflict and select" : Verb extends "update" ? "set, where and select" : "where and select"}, not '${K & string}'`;
};

type Mirror<DB extends GraphSchema, M> = M extends { create: infer TName extends string }
  ? TName extends TableNames<DB>
    ? ValidateVerb<DB, M, "create", TName>
    : { create: `✗ unknown table '${TName}'` | TableNames<DB> }
  : M extends { update: infer TName extends string }
    ? TName extends TableNames<DB>
      ? ValidateVerb<DB, M, "update", TName>
      : { update: `✗ unknown table '${TName}'` | TableNames<DB> }
    : M extends { delete: infer TName extends string }
      ? TName extends TableNames<DB>
        ? ValidateVerb<DB, M, "delete", TName>
        : { delete: `✗ unknown table '${TName}'` | TableNames<DB> }
      : never;

/**
 * The mirror of a mutation, for the constraint of `mutation(...)`: a homomorphic mapping over its
 * own keys, so the constraint is not circular.
 */
export type ValidateMutation<DB extends GraphSchema, M> = {
  [K in keyof M]: Mirror<DB, M> extends infer V ? (K extends keyof V ? V[K] : never) : never;
};

/** The keys a mutation must have, for its parameter: a missing key cannot clash with a literal. */
export type MissingKeys<M> = M extends { create: string }
  ? M extends { values: unknown }
    ? unknown
    : { values: "✗ create needs values" }
  : M extends { update: infer TName extends string }
    ? WhereRequired<M, "update", TName> &
        (M extends { set: unknown } ? unknown : { set: "✗ an update writes at least one column" })
    : M extends { delete: infer TName extends string }
      ? WhereRequired<M, "delete", TName>
      : unknown;

// ---------------------------------------------------------------------------
// Results

type RowResult<
  DB extends GraphSchema,
  M,
  TName extends string,
  W extends Scope["write"],
> = M extends { select: infer Sel } ? SelectResult<Sel, RowScope<DB, TName, Sel, W>> : never;

/** An update or a delete whose `where` fixes a key writes at most one row: `Row | null`. */
type RowsOrRow<DB extends GraphSchema, M, TName extends string, Row> = M extends {
  where: infer W;
}
  ? FixesKey<DB["tables"][TName]["keys"], W> extends true
    ? Row | null
    : Row[]
  : Row[];

/**
 * Without `select`: the number of rows written. A create of one row gives that row (or null when
 * `set: "nothing"` met a conflict, or `where` kept the existing row as it was), a list gives a list; update and delete give a list, or one row or
 * null when their `where` fixes a key.
 */
export type MutationResult<DB extends GraphSchema, M> = M extends { select: unknown }
  ? M extends { create: infer TName extends string }
    ? M extends { values: readonly unknown[] }
      ? RowResult<DB, M, TName, "read">[]
      :
          | RowResult<DB, M, TName, "read">
          | (M extends { onConflict: { set: "nothing" } } | { onConflict: { where: unknown } }
              ? null
              : never)
    : M extends { update: infer TName extends string }
      ? RowsOrRow<DB, M, TName, RowResult<DB, M, TName, "read">>
      : M extends { delete: infer TName extends string }
        ? RowsOrRow<DB, M, TName, RowResult<DB, M, TName, "returning">>
        : never
  : number;
