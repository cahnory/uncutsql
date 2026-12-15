// Params: each `{ param }` gets its type from the position it is written in (a column, the other
// operand of a comparison, an arithmetic or logical operand). The same param in several positions
// must have one scalar; it may be NULL only if every position takes NULL.
import type { GraphSchema } from "../schema.ts";
import type {
  AliasId,
  ColumnTs,
  ConflictScope,
  CreatingScope,
  Defined,
  NodeScope,
  OrderExprAt,
  Position,
  QueryScope,
  RelatedScope,
  Rows,
  RowScope,
  Scalar,
  ScalarOfColumn,
  Scope,
  StringKey,
  TsOf,
  TypeOf,
  Value,
} from "./read.ts";

type TsOfPosition<P> = P extends { ts: infer T } ? T : unknown;
type Entry<N, P> = P extends Position
  ? { name: N; nullable: P["nullable"]; scalar: P["scalar"]; ts: TsOfPosition<P> }
  : never;
type ListEntry<N, P> = P extends Position
  ? { list: true; name: N; nullable: false; scalar: P["scalar"]; ts: TsOfPosition<P> }
  : never;
type SingleOf<R> = R extends Value<infer V, infer N, boolean, infer P> ? Value<V, N, false, P> : R;

type Comparison = "eq" | "gt" | "gte" | "lt" | "lte" | "neq" | "isDistinct" | "isNotDistinct";

type Other<Op, R> =
  R extends Value<infer V, infer N, false, infer P, infer Ts>
    ? [P] extends [never]
      ? V extends "null" | "unknown"
        ? never
        : { nullable: Op extends "isDistinct" | "isNotDistinct" ? N : false; scalar: V; ts: Ts }
      : never
    : never;

type Known<A, S extends Scope> = A extends readonly [infer Head, ...infer Rest]
  ? TypeOf<Head, S> extends Value<infer V, boolean, boolean, infer P>
    ? [P] extends [never]
      ? V extends "null" | "unknown"
        ? Known<Rest, S>
        : V
      : Known<Rest, S>
    : Known<Rest, S>
  : never;

type CollectEach<A, S extends Scope, P> = A extends readonly unknown[]
  ? { [I in keyof A]: Collect<A[I], S, P> }[number]
  : never;

type Boolean = { nullable: false; scalar: "boolean" };
type Count = { nullable: false; scalar: "number" };

/** The params of an expression, as entries `{ name, scalar, nullable }`. */
type Collect<X, S extends Scope, P> = X extends { param: infer N }
  ? Entry<N, P>
  : X extends string | number | boolean | null | { value: unknown }
    ? never
    : X extends { from: string }
      ? CollectNode<X, S, `${S["id"]}/~inline`>
      : X extends
            | { count: infer A }
            | { countDistinct: infer A }
            | { exists: infer A }
            | { sum: infer A }
            | { avg: infer A }
            | { avgDistinct: infer A }
            | { sumDistinct: infer A }
            | { min: infer A }
            | { max: infer A }
        ? Collect<A, S, never>
        : X extends { in: readonly [infer L, infer R] }
          ? R extends { param: infer N }
            ? Collect<L, S, never> | ListEntry<N, Other<"eq", TypeOf<L, S>>>
            : R extends readonly unknown[]
              ?
                  | Collect<L, S, Other<"eq", SingleOf<TypeOf<R, S>>>>
                  | CollectEach<R, S, Other<"eq", TypeOf<L, S>>>
              : Collect<L, S, Other<"eq", SingleOf<TypeOf<R, S>>>> | Collect<R, S, never>
          : X extends { startsWith: infer A } | { endsWith: infer A } | { contains: infer A }
            ? CollectEach<A, S, { nullable: false; scalar: "string" }>
            : keyof X extends infer Op
              ? X[Op & keyof X] extends infer A
                ? Op extends Comparison
                  ? A extends readonly [infer L, infer R]
                    ?
                        | Collect<L, S, Other<Op, TypeOf<R, S>>>
                        | Collect<R, S, Other<Op, TypeOf<L, S>>>
                    : never
                  : Op extends "and" | "or" | "not"
                    ? CollectEach<A, S, Boolean>
                    : Op extends "concat"
                      ? CollectEach<A, S, { nullable: false; scalar: "string" }>
                      : Op extends "add" | "sub" | "mul" | "div"
                        ? CollectEach<A, S, { nullable: false; scalar: "number" }>
                        : Op extends "required"
                          ? CollectEach<
                              A,
                              S,
                              P extends Position ? { nullable: false; scalar: P["scalar"] } : never
                            >
                          : Op extends "coalesce"
                            ? CollectEach<
                                A,
                                S,
                                [Known<A, S>] extends [never]
                                  ? P
                                  : { nullable: false; scalar: Known<A, S> }
                              >
                            : never
                : never
              : never;

type CollectFields<Sel, S extends Scope> = {
  [F in keyof Sel]: Sel[F] extends { from: string }
    ? CollectNode<Sel[F], S, AliasId<S, F & string>>
    : Collect<Sel[F], S, never>;
}[keyof Sel];

type CollectNode<X extends { from: string }, S extends Scope, Id extends string> =
  Defined<X> extends infer D extends { from: string }
    ? NodeScope<D, S, Id> extends Rows<infer Inner extends Scope, boolean, boolean>
      ?
          | Optional<
              X,
              "where",
              D extends { where: infer W } ? Collect<W, RowsScope<Inner>, Boolean> : never
            >
          | Optional<
              X,
              "having",
              D extends { having: infer H } ? Collect<H, Inner, Boolean> : never
            >
          | Optional<
              X,
              "select",
              D extends { select: infer Sel } ? CollectFields<Sel, Inner> : never
            >
          | Optional<
              X,
              "after",
              D extends { after: infer A extends readonly unknown[] }
                ? CollectAfter<A, D extends { orderBy: infer O } ? O : [], Inner>
                : never
            >
          | Optional<X, "limit", D extends { limit: { param: infer N } } ? Entry<N, Count> : never>
          | Optional<
              X,
              "offset",
              D extends { offset: { param: infer N } } ? Entry<N, Count> : never
            >
      : never
    : never;

/** The scope a grouped node's rows are read in; a node's own otherwise. */
type RowsScope<S extends Scope> = S extends { group: { rows: infer R extends Scope } } ? R : S;

/** The params of a key that may be `undefined`: optional, as the key may not be written. */
type Optional<X, K extends string, E> = X extends { [P in K]: infer V }
  ? undefined extends V
    ? E & { optional: true }
    : E
  : E;

/** A param of `after` takes the type of its orderBy item; NULL when that one may be NULL. */
type CollectAfter<A extends readonly unknown[], O, S extends Scope> = {
  [I in keyof A]: A[I] extends { param: infer N }
    ? Entry<N, Other<"isNotDistinct", TypeOf<OrderExprAt<O, I>, S>>>
    : never;
}[number];

type Columns<DB extends GraphSchema, T extends string> = DB["tables"][T]["columns"];

type CollectRow<DB extends GraphSchema, Row, T extends string, S extends Scope> = {
  [K in keyof Row]: K extends StringKey<Columns<DB, T>>
    ? Collect<
        Row[K],
        S,
        {
          nullable: Columns<DB, T>[K]["nullable"];
          scalar: ScalarOfColumn<Columns<DB, T>[K]["type"]>;
          ts: ColumnTs<Columns<DB, T>[K]>;
        }
      >
    : K extends StringKey<DB["tables"][T]["relations"]>
      ? DB["tables"][T]["relations"][K]["table"] extends infer Target extends string
        ?
            | (Row[K] extends { create: infer Rows }
                ?
                    | CollectNested<
                        DB,
                        Rows,
                        Target,
                        CreatingScope<DB, Target, S, `${S["id"]}/${K}`>
                      >
                    | (Row[K] extends { onConflict: infer C }
                        ? CollectConflict<DB, C, Target>
                        : never)
                : never)
            | (Row[K] extends { update: infer U }
                ?
                    | (U extends { set: infer Set }
                        ? CollectRow<
                            DB,
                            Set,
                            Target,
                            RelatedScope<DB, S, K & string, Target, "setRead">
                          >
                        : never)
                    | (U extends { where: infer W }
                        ? Collect<W, RelatedScope<DB, S, K & string, Target, "read">, Boolean>
                        : never)
                : never)
            | (Row[K] extends
                | { delete: { where: infer W } }
                | { connect: { where: infer W } }
                | { disconnect: { where: infer W } }
                ? Collect<W, RelatedScope<DB, S, K & string, Target, "read">, Boolean>
                : never)
            | (Row[K] extends { connect: { onMissing: { create: infer Created } } }
                ? CollectNested<
                    DB,
                    Created,
                    Target,
                    CreatingScope<DB, Target, S, `${S["id"]}/${K & string}`>
                  >
                : never)
        : never
      : never;
}[keyof Row];

/** The rows created through a relation: a list or one row. */
type CollectNested<
  DB extends GraphSchema,
  Rows,
  T extends string,
  S extends Scope,
> = Rows extends readonly unknown[]
  ? CollectRow<DB, Rows[number], T, S>
  : Rows extends object
    ? CollectRow<DB, Rows, T, S>
    : never;

type CollectConflict<DB extends GraphSchema, C, T extends string> =
  | (C extends { set: infer Set }
      ? Set extends "nothing"
        ? never
        : CollectSet<DB, Set, T, ConflictScope<DB, T>>
      : never)
  | (C extends { where: infer W } ? Collect<W, ConflictScope<DB, T>, Boolean> : never);

type CollectSet<DB extends GraphSchema, Set, T extends string, S extends Scope> = {
  [K in keyof Set]: K extends StringKey<Columns<DB, T>>
    ? Collect<
        Set[K],
        S,
        {
          nullable: Columns<DB, T>[K]["nullable"];
          scalar: ScalarOfColumn<Columns<DB, T>[K]["type"]>;
          ts: ColumnTs<Columns<DB, T>[K]>;
        }
      >
    : never;
}[keyof Set];

type CollectMutation<DB extends GraphSchema, M> =
  Defined<M> extends infer D
    ? D extends { create: infer T extends string }
      ?
          | (D extends { values: infer V }
              ? CollectRow<
                  DB,
                  V extends readonly unknown[] ? V[number] : V,
                  T,
                  CreatingScope<DB, T, null, "">
                >
              : never)
          | Optional<
              M,
              "onConflict",
              D extends { onConflict: infer C } ? CollectConflict<DB, C, T> : never
            >
          | Optional<
              M,
              "select",
              D extends { select: infer Sel }
                ? CollectFields<Sel, RowScope<DB, T, Sel, "read">>
                : never
            >
      : D extends { update: infer T extends string }
        ?
            | (D extends { set: infer Set }
                ? CollectRow<DB, Set, T, RowScope<DB, T, null, "setRead">>
                : never)
            | (D extends { where: infer W }
                ? Collect<W, RowScope<DB, T, null, "read">, Boolean>
                : never)
            | Optional<
                M,
                "select",
                D extends { select: infer Sel }
                  ? CollectFields<Sel, RowScope<DB, T, Sel, "read">>
                  : never
              >
            | Optional<
                M,
                "limit",
                D extends { limit: { param: infer N } } ? Entry<N, Count> : never
              >
        : D extends { delete: infer T extends string }
          ?
              | (D extends { where: infer W }
                  ? Collect<W, RowScope<DB, T, null, "read">, Boolean>
                  : never)
              | Optional<
                  M,
                  "limit",
                  D extends { limit: { param: infer N } } ? Entry<N, Count> : never
                >
              | Optional<
                  M,
                  "select",
                  D extends { select: infer Sel }
                    ? CollectFields<Sel, RowScope<DB, T, Sel, "returning">>
                    : never
                >
          : never
    : never;

type ParamsOfEntries<E> = [E] extends [never]
  ? Record<never, never>
  : Simplify<
      {
        -readonly [N in Exclude<Names<E>, OptionalNames<E>>]: ParamTs<Extract<E, { name: N }>>;
      } & {
        -readonly [N in OptionalNames<E>]?: ParamTs<Extract<E, { name: N }>>;
      }
    >;

type Names<E> = E extends { name: infer Name extends string } ? Name : never;
/** The params whose every position is under a key that may be absent. */
type OptionalNames<E> = Exclude<Names<E>, Names<Exclude<E, { optional: true }>>>;
type Simplify<T> = { [K in keyof T]: T[K] };

type ParamTs<Of> = Of extends { scalar: infer S extends Scalar }
  ? [Extract<Of, { list: true }>] extends [never]
    ? EntryTs<Of, S> | (Extract<Of, { nullable: false }> extends never ? null : never)
    : readonly EntryTs<Of, S>[]
  : never;

/** The TypeScript type of a param's positions: its column's (a profile), or its scalar's. */
type EntryTs<Of, S extends Scalar> = Of extends { ts: infer T }
  ? unknown extends T
    ? TsOf<S>
    : T
  : TsOf<S>;

/** Params used with two scalars: each becomes a required key named by the message. */
type Conflicts<E> = {
  [N in E extends { name: infer Name extends string } ? Name : never]: Extract<
    E,
    { name: N }
  > extends { scalar: infer S }
    ? Ordered<S> extends [infer A extends string, infer B extends string, ...string[]]
      ? `✗ param '${N}' is used as ${A} and as ${B}`
      : [Extract<E, { list: true; name: N }>] extends [never]
        ? never
        : [Exclude<Extract<E, { name: N }>, { list: true }>] extends [never]
          ? never
          : `✗ param '${N}' is used as a list and as a single value`
    : never;
}[E extends { name: infer Name extends string } ? Name : never];

/** The scalars of a union in alphabetical order (the checker sorts them the same way). */
type Ordered<
  S,
  All extends readonly string[] = [
    "binary",
    "boolean",
    "json",
    "null",
    "number",
    "string",
    "unknown",
  ],
> = All extends readonly [infer Head extends string, ...infer Rest extends readonly string[]]
  ? Head extends S
    ? [Head, ...Ordered<S, Rest>]
    : Ordered<S, Rest>
  : [];

export type QueryParams<DB extends GraphSchema, Q> = ParamsOfEntries<
  CollectFields<Q, QueryScope<DB, Q>>
>;
export type MutationParams<DB extends GraphSchema, M> = ParamsOfEntries<CollectMutation<DB, M>>;

export type ParamConflicts<E> = [Conflicts<E>] extends [never]
  ? unknown
  : { [K in Conflicts<E> & string]: never };
export type QueryParamConflicts<DB extends GraphSchema, Q> = ParamConflicts<
  CollectFields<Q, QueryScope<DB, Q>>
>;
export type MutationParamConflicts<DB extends GraphSchema, M> = ParamConflicts<
  CollectMutation<DB, M>
>;
