// The read side of the types: scopes, the path walk, expression typing, validation as a mirror of
// the definition, result types. The twin of `check.ts`: same rules, same messages.
//
// Resolution does not carry the alias trail: TypeScript caches an instantiation by its arguments,
// and a trail argument would make every reference to an alias a new instantiation that retypes
// its whole definition. The trail lives in a separate, syntactic cycle walk (`CyclePath`), which
// only runs to name a cycle once a path fails; resolution is guarded by `CycleAt`.
import type { GraphColumn, GraphSchema } from "../schema.ts";

// ---------------------------------------------------------------------------
// Values

export type Scalar = "binary" | "boolean" | "json" | "null" | "number" | "string" | "unknown";

export type ScalarOfColumn<T> = T extends "integer" | "real"
  ? "number"
  : T extends "boolean"
    ? "boolean"
    : T extends "json"
      ? "json"
      : T extends "binary"
        ? "binary"
        : "string";

/** The TypeScript type of a scalar. */
export type TsOf<S> = S extends "number"
  ? number
  : S extends "string"
    ? string
    : S extends "boolean"
      ? boolean
      : S extends "binary"
        ? Uint8Array
        : S extends "null"
          ? null
          : unknown;

/**
 * A value: its scalar, nullability, cardinality, the param it is, `T`, the TypeScript type of the
 * column it comes from when a profile gives one (`unknown`: the scalar's type), and `R`, whether it
 * is a number that may not be whole (real, decimal: `true`; `boolean` when nothing says).
 */
export type Value<
  S extends Scalar,
  N extends boolean,
  M extends boolean,
  P = never,
  T = unknown,
  R extends boolean = boolean,
> = {
  kind: "value";
  many: M;
  nullable: N;
  param: P;
  real: R;
  scalar: S;
  ts: T;
};

/** A real or a decimal (see `real` in check.ts): each dialect writes it its own way as text. */
type RealOf<R> = R extends Value<Scalar, boolean, boolean, unknown, unknown, true> ? true : false;

/** A number literal that is not whole: written with a fraction or a negative exponent. */
type RealLiteral<V> = V extends number
  ? `${V}` extends `${string}.${string}` | `${string}e-${string}`
    ? true
    : false
  : false;

/**
 * The TypeScript type the generated module gives a column (see `~columns` in GraphSchema),
 * `unknown` without one: the type of its scalar.
 */
export type ColumnTs<DB, T, C> = DB extends { "~columns"?: infer Columns }
  ? T extends keyof NonNullable<Columns>
    ? C extends keyof NonNullable<Columns>[T]
      ? NonNullable<Columns>[T][C]
      : unknown
    : unknown
  : unknown;

export type Rows<S extends Scope, M extends boolean, N extends boolean> = {
  kind: "rows";
  many: M;
  nullable: N;
  scope: S;
};

export type Fail<Message extends string, H = never> = { hint: H; kind: "fail"; message: Message };
type Hint<Prefix extends string, S extends Scope> = { prefix: Prefix; scope: S };

export type Then<R, Out> = R extends Fail<string, unknown> ? R : Out;

// ---------------------------------------------------------------------------
// Scopes

/** The scope at the query root and the unavailable parent of a nested create have no row. */
export type NoRow = { columns: {}; keys: never; relations: {} };

export type TableRow<DB extends GraphSchema, T extends string> = {
  columns: DB["tables"][T]["columns"];
  keys: DB["tables"][T]["keys"];
  relations: DB["tables"][T]["relations"];
};

type SourceValue = Value<Scalar, boolean, false, unknown>;

/** A row the paths start from. Writes require physical columns. */
export type Scope<C extends GraphColumn | SourceValue = GraphColumn | SourceValue> = Omit<
  TableRow<GraphSchema, string>,
  "columns"
> & {
  columns: Readonly<Record<string, C>>;
  creating: boolean;
  db: GraphSchema;
  /** A grouped node (see Scope.group in check.ts): its keys, and the scope of its rows. */
  group?: GroupOf;
  id: string;
  /**
   * A derived row: the relations of its rows it does not keep, each with the columns it does not
   * copy as the message lists them (see Kept).
   */
  lost?: Readonly<Record<string, string>>;
  parent: Scope | null;
  proposed: Scope | null;
  root: Scope | null;
  select: unknown;
  table: string | null;
  write: "conflict" | "read" | "returning" | "set" | "setRead" | "values" | "written";
};

type GroupOf = { keys: string; rows: Scope };

/** The paths a grouped node groups by, as written without a leading `./`. */
type GroupKeys<X> = X extends { groupBy: infer G extends readonly unknown[] }
  ? G[number] extends infer K
    ? K extends `./${infer C}`
      ? C
      : K extends string
        ? K
        : never
    : never
  : never;

type GroupKeysText<X> = X extends { groupBy: infer G extends readonly unknown[] }
  ? {
      [I in keyof G]: G[I] extends `./${infer C}`
        ? `'${C}'`
        : G[I] extends string
          ? `'${G[I]}'`
          : never;
    } extends infer Texts extends readonly string[]
    ? Join<Texts, ", ">
    : never
  : never;

/** A path read from a group: a key's value, or the set of its rows' values (see resolveInGroup). */
type ResolveInGroup<P extends string, Rest extends string, G extends GroupOf> =
  ResolvePath<Rest, G["rows"]> extends infer R
    ? R extends Fail<string, unknown>
      ? R
      : Rest extends G["keys"]
        ? R
        : R extends Value<infer V, infer N, false, infer Pm, infer Ts, infer Real>
          ? Value<V, N, true, Pm, Ts, Real>
          : Fail<`'${P}': a group reads the columns of its rows and of their 'one' relations: count its rows with { count: "." }`>
    : never;

export type QueryScope<DB extends GraphSchema, Q> = NoRow & {
  creating: false;
  db: DB;
  id: "";
  parent: null;
  proposed: null;
  root: null;
  select: Q;
  table: null;
  write: "read";
};

export type RootOf<S extends Scope> = S["root"] extends infer R extends Scope ? R : S;

export type MutationRoot<DB extends GraphSchema> = QueryScope<DB, null>;

/** The id of the source of a create with `from` (see FROM_ID in check.ts). */
export type FromId = "/~from";

/** The node a create with `from` reads: a path or a derived source is the `from` of a bare node. */
export type FromNode<F> = F extends string | { select: unknown } ? { from: F } : F;

/** A nested source reads the parent after its row is written (see fromParent). */
export type FromParent<S extends Scope> = S extends Scope
  ? { [K in keyof S]: K extends "creating" ? false : K extends "write" ? "read" : S[K] }
  : never;

/** The row of the source of a create with `from`, which its values read (see fromScope). */
export type FromScope<F, Parent extends Scope> =
  FromNode<F> extends infer N extends ReadNode
    ? NodeScope<N, Parent, FromId> extends Rows<infer Inner extends Scope, boolean, boolean>
      ? Omit<Inner, "write"> & { write: "values" }
      : never
    : never;

/**
 * The rows of the relation `K` of the rows of `S`, updated or deleted through it (see relatedScope
 * in check.ts): `..` reads the row they belong to, `../..` the one above it.
 */
export type RelatedScope<
  DB extends GraphSchema,
  S extends Scope,
  K extends string,
  T extends string,
  W extends Scope["write"],
> = TableRow<DB, T> & {
  creating: false;
  db: DB;
  id: `${S["id"]}/${K}`;
  parent: Readable<S>;
  proposed: null;
  root: MutationRoot<DB>;
  select: null;
  table: T;
  write: W;
};

export type RowScope<
  DB extends GraphSchema,
  T extends string,
  Sel,
  W extends Scope["write"],
> = TableRow<DB, T> & {
  creating: false;
  db: DB;
  id: "";
  parent: null;
  proposed: null;
  root: MutationRoot<DB>;
  select: Sel;
  table: T;
  write: W;
};

export type CreatingScope<
  DB extends GraphSchema,
  T extends string,
  Parent extends Scope | null,
  Id extends string,
> = TableRow<DB, T> & {
  creating: true;
  db: DB;
  id: Id;
  parent: Parent extends Scope ? Readable<Parent> : null;
  proposed: null;
  root: MutationRoot<DB>;
  select: null;
  table: T;
  write: "values";
};

/** The parent of rows written through a relation is read as an existing row. */
type Readable<S extends Scope> = S extends Scope
  ? { [K in keyof S]: K extends "creating" ? false : S[K] }
  : never;

export type ConflictScope<DB extends GraphSchema, T extends string> = Omit<
  RowScope<DB, T, null, "conflict">,
  "proposed"
> & {
  proposed: {
    [K in keyof RowScope<DB, T, null, "conflict">]: K extends "id"
      ? "/~new"
      : RowScope<DB, T, null, "conflict">[K];
  };
};

type NoRead<S extends Scope> = S["write"] extends "values"
  ? "values reads other rows through the 'one' relations of the row only"
  : S["write"] extends "conflict"
    ? "onConflict reads other rows through the 'one' relations of the row only"
    : S["write"] extends "set"
      ? "set cannot read other rows in v1, pass it as a param"
      : S["write"] extends "setRead"
        ? "set reads other rows through the row's relations only"
        : S["write"] extends "written"
          ? `'${S["table"] & string}' has no key: the select of a create or an update reads the columns of the written row only`
          : "the select of a delete reads the columns of the deleted row only";

export type AliasId<S extends { id: string }, Alias extends string> = `${S["id"]}/$${Alias}`;

export type StringKey<T> = Extract<keyof T, string>;
type Or<A extends boolean, B extends boolean> = A extends true ? true : B;
type SelectOf<X> = X extends { select: infer Sel } ? Exclude<Sel, undefined> : null;

/**
 * A key written `undefined` is absent, as at runtime: the rest of its type is what is validated.
 * (`limit: n` with `n: number | undefined` is a limit or none.)
 */
export type Defined<X> = undefined extends X[keyof X]
  ? { [K in keyof X as [X[K]] extends [undefined] ? never : K]: Exclude<X[K], undefined> }
  : X;

/** The mirror of a key that may be `undefined`: `undefined` itself, or the mirror of the rest. */
export type OrAbsent<V, Mirror> = [V] extends [undefined]
  ? V
  : undefined extends V
    ? Mirror | undefined
    : Mirror;

export type Join<T extends readonly string[], Sep extends string = " → "> = T extends readonly [
  infer Head extends string,
]
  ? Head
  : T extends readonly [infer Head extends string, ...infer Rest extends readonly string[]]
    ? `${Head}${Sep}${Join<Rest, Sep>}`
    : "";

export type Split<P extends string> = P extends `${infer Head}/${infer Rest}`
  ? [Head, ...Split<Rest>]
  : [P];

// ---------------------------------------------------------------------------
// Cycle walk: alias references only, syntactically, with the trail.

type Ok = { kind: "ok" };
/**
 * A walk that found no cycle, with the aliases it proved free of one (`AliasId`s): a later step of
 * the same walk skips them. Without it, an alias read through several paths was walked once per
 * path, and a select whose aliases each read several earlier ones cost exponentially.
 */
type Done<V extends string> = { kind: "ok"; visited: V };
type VisitedOf<R> = [R] extends [Done<infer V extends string>] ? V : never;
type CScope = { id: string; parent: unknown; root: unknown; select: unknown };
type CRoot<S extends CScope> = S["root"] extends infer R extends CScope ? R : S;

type CyclePath<
  P extends string,
  S extends CScope,
  T extends string[],
  V extends string = never,
> = P extends `/${infer Rest}`
  ? CycleWalk<P, Split<Rest>, CRoot<S>, T, false, V>
  : CycleWalk<P, Split<P>, S, T, false, V>;

type CycleWalk<
  P extends string,
  Segments extends string[],
  S extends CScope,
  T extends string[],
  Descended extends boolean,
  V extends string,
> = Segments extends [infer Head extends string, ...infer Rest extends string[]]
  ? Head extends "."
    ? CycleWalk<P, Rest, S, T, Descended, V>
    : Head extends ".."
      ? Descended extends false
        ? S["parent"] extends infer Up extends CScope
          ? CycleWalk<P, Rest, Up, T, false, V>
          : Done<V>
        : Done<V>
      : Head extends `$${infer Alias}`
        ? CycleAlias<P, Alias, Rest, S, T, V>
        : Done<V>
  : Done<V>;

type CycleAlias<
  P extends string,
  Alias extends string,
  Rest extends string[],
  S extends CScope,
  T extends string[],
  V extends string,
> =
  Alias extends StringKey<S["select"]>
    ? AliasId<S, Alias> extends T[number]
      ? Fail<`'${P}': cycle ${Join<[...T, AliasId<S, Alias>]>}`>
      : S["select"][Alias] extends infer Field
        ? Field extends ReadNode
          ? (
              AliasId<S, Alias> extends V
                ? Done<V>
                : CycleRows<Field, S, AliasId<S, Alias>, [...T, AliasId<S, Alias>], V>
            ) extends infer R
            ? R extends Fail<infer Message, unknown>
              ? Fail<`'${P}' → ${Message}`>
              : CycleWalk<
                  P,
                  Rest,
                  { id: AliasId<S, Alias>; parent: S; root: CRoot<S>; select: SelectOf<Field> },
                  T,
                  true,
                  VisitedOf<R> | AliasId<S, Alias>
                >
            : never
          : Rest extends []
            ? AliasId<S, Alias> extends V
              ? Done<V>
              : CycleExpr<Field, S, [...T, AliasId<S, Alias>], V> extends infer R
                ? R extends Fail<infer Message, unknown>
                  ? Fail<`'${P}' → ${Message}`>
                  : Done<VisitedOf<R> | AliasId<S, Alias>>
                : never
            : Done<V>
        : never
    : Done<V>;

/** A source starts in the same scope as its consumer, however many sources are nested. */
type CycleFrom<F, S extends CScope, T extends string[], V extends string> = F extends {
  from: infer Inner;
}
  ? CycleFrom<Inner, S, T, V>
  : F extends string
    ? CyclePath<F, S, T, V>
    : Done<V>;

type CycleRows<
  X extends ReadNode,
  S extends CScope,
  Id extends string,
  T extends string[],
  V extends string,
> =
  CycleFrom<X["from"], S, T, V> extends infer R
    ? R extends Fail<string, unknown>
      ? R
      : CycleEach<
          Depends<X>,
          { id: Id; parent: S; root: CRoot<S>; select: SelectOf<X> },
          T,
          VisitedOf<R>
        >
    : never;

/** What a node's rows depend on: its `where`, and its sort keys when it is cut. */
type Depends<X> = [
  ...(X extends { where: infer W } ? ([W] extends [undefined] ? [] : [Exclude<W, undefined>]) : []),
  ...(X extends { limit: unknown } | { offset: unknown }
    ? X extends { orderBy: infer O extends readonly unknown[] }
      ? OrderExprs<O>
      : []
    : []),
];

type OrderExprs<O extends readonly unknown[]> = {
  [I in keyof O]: O[I] extends { asc: infer E } | { desc: infer E } ? E : never;
};

type CycleExpr<X, S extends CScope, T extends string[], V extends string> = X extends string
  ? CyclePath<X, S, T, V>
  : X extends boolean | null | number | { value: unknown } | { param: unknown }
    ? Done<V>
    : X extends ReadNode
      ? CycleRows<X, S, `${S["id"]}/~inline`, T, V>
      : X[keyof X] extends infer A
        ? A extends readonly unknown[]
          ? CycleEach<A, S, T, V>
          : CycleExpr<A, S, T, V>
        : never;

type CycleEach<
  A extends readonly unknown[],
  S extends CScope,
  T extends string[],
  V extends string,
> = A extends readonly [infer Head, ...infer Rest]
  ? CycleExpr<Head, S, T, V> extends infer R
    ? R extends Fail<string, unknown>
      ? R
      : CycleEach<Rest, S, T, VisitedOf<R>>
    : never
  : Done<V>;

/** Is this alias on a cycle, or does it lead to one? Keyed by scope and alias only. */
type CycleAt<S extends Scope, Alias extends string> = CycleAlias<
  `$${Alias}`,
  Alias,
  [],
  S,
  [],
  never
>;

// ---------------------------------------------------------------------------
// Path walk

type LiteralHint<Prefix extends string> = Prefix extends ""
  ? ' (a string is a path; a string literal is written { value: "..." })'
  : "";

export type ResolvePath<P extends string, S extends Scope> = P extends `/${infer Rest}`
  ? S["write"] extends "read"
    ? Walk<P, Split<Rest>, RootOf<S>, false, false, "/", false, false>
    : Fail<`'${P}': ${NoRead<S>}`>
  : Walk<P, Split<P>, S, false, false, "", false, true>;

type Walk<
  P extends string,
  Segments extends string[],
  S extends Scope,
  Many extends boolean,
  Nullable extends boolean,
  Prefix extends string,
  Descended extends boolean,
  Self extends boolean,
> = Segments extends [infer Head extends string, ...infer Rest extends string[]]
  ? Head extends "."
    ? Walk<P, Rest, S, Many, Nullable, `${Prefix}./`, Descended, Self>
    : Head extends ".."
      ? Descended extends true
        ? Fail<`'${P}': '..' is only allowed at the start of a path`>
        : S["parent"] extends infer Up extends Scope
          ? [Up["write"], Up["keys"]] extends ["values", never]
            ? Fail<`'${P}': the row of a 'one' relation is created before the row it belongs to, '..' cannot read that row`>
            : Walk<P, Rest, Up, Many, Nullable, `${Prefix}../`, false, false>
          : Fail<`'${P}': nothing above the query root`>
      : Head extends "~new"
        ? [Descended, S["proposed"]] extends [false, infer New extends Scope]
          ? Walk<P, Rest, New, Many, Nullable, `${Prefix}~new/`, true, false>
          : Fail<`'${P}': '~new' is the row proposed to an upsert, it only starts a path in onConflict (set, where)`>
        : Head extends `$${infer Alias}`
          ? S["write"] extends "read"
            ? WalkAlias<P, Alias, Rest, S, Many, Nullable, Prefix, Descended>
            : Fail<`'${P}': ${NoRead<S>}`>
          : [Descended, S] extends [false, { group: infer G extends GroupOf }]
            ? ResolveInGroup<P, Join<[Head, ...Rest], "/">, G>
            : WalkSchema<P, Head, Rest, S, Many, Nullable, Prefix, Self>
  : [Descended, S] extends [false, { group: infer G extends GroupOf }]
    ? Rows<G["rows"], true, false>
    : Rows<S, Many, Nullable>;

type PathScope<S extends Scope, T extends string, Id extends string> = TableRow<S["db"], T> & {
  creating: false;
  db: S["db"];
  id: Id;
  parent: S;
  proposed: null;
  root: RootOf<S>;
  select: null;
  table: T;
  write: "read";
};

type WalkSchema<
  P extends string,
  Name extends string,
  Rest extends string[],
  S extends Scope,
  Many extends boolean,
  Nullable extends boolean,
  Prefix extends string,
  Self extends boolean,
> = [S["keys"]] extends [never]
  ? // At the root: a table.
    S["write"] extends "read"
    ? Name extends StringKey<S["db"]["tables"]>
      ? Walk<P, Rest, PathScope<S, Name, `/${Name}`>, true, false, `${Prefix}${Name}/`, true, false>
      : Fail<`'${P}': unknown segment '${Name}'${LiteralHint<Prefix>}`, Hint<Prefix, S>>
    : Fail<`'${P}': ${NoRead<S>}`, Hint<Prefix, S>>
  : Name extends StringKey<S["columns"]>
    ? Rest extends []
      ? [S["creating"], Self] extends [true, true]
        ? Fail<`'${P}': the row being created cannot be read in its own values, use '..' for the parent row or a param`>
        : ReadColumn<S["columns"][Name], S, Name, Nullable, Many>
      : Fail<`'${P}': '${Name}' is a column, the path cannot go further`>
    : Name extends StringKey<S["relations"]>
      ? [S["write"], S["relations"][Name]["cardinality"]] extends ["values" | "conflict", "many"]
        ? Fail<`'${P}': ${NoRead<S>}`>
        : S["write"] extends "read" | "setRead" | "values" | "conflict"
          ? S["relations"][Name] extends infer Relation extends
              GraphSchema["tables"][string]["relations"][string]
            ? Walk<
                P,
                Rest,
                PathScope<S, Relation["table"], `${S["id"]}/${Name}`>,
                Or<Many, Relation["cardinality"] extends "many" ? true : false>,
                Or<Nullable, Relation["nullable"]>,
                `${Prefix}${Name}/`,
                true,
                false
              >
            : never
          : Fail<`'${P}': ${NoRead<S>}`>
      : Fail<`'${P}': unknown segment '${Name}'${LostText<S, Name, Prefix>}`, Hint<Prefix, S>>;

/** A relation a derived row does not keep names the columns it misses (see Checker.resolve). */
type LostText<S extends Scope, Name extends string, Prefix extends string> = S extends {
  lost: infer L;
}
  ? Name extends keyof L
    ? L[Name] extends ""
      ? LiteralHint<Prefix>
      : `: the source does not copy ${L[Name] & string}`
    : LiteralHint<Prefix>
  : LiteralHint<Prefix>;

type ReadColumn<
  C,
  S extends Scope,
  Name,
  N extends boolean,
  M extends boolean,
> = C extends GraphColumn
  ? Value<
      ScalarOfColumn<C["type"]>,
      Or<C["nullable"], N>,
      M,
      never,
      ColumnTs<S["db"], S["table"], Name>,
      C["type"] extends "decimal" | "real" ? true : false
    >
  : C extends SourceValue
    ? Value<C["scalar"], Or<C["nullable"], N>, M, never, C["ts"], C["real"]>
    : never;

type WalkAlias<
  P extends string,
  Alias extends string,
  Rest extends string[],
  S extends Scope,
  Many extends boolean,
  Nullable extends boolean,
  Prefix extends string,
  Descended extends boolean,
> =
  Alias extends StringKey<S["select"]>
    ? [Descended, S["select"][Alias]] extends [true, { from: ReadNode }]
      ? Fail<`'${P}': '$${Alias}' reads a source, it can only start a path in v1`>
      : [Descended, S["select"][Alias]] extends [
            true,
            ReadNode & ({ limit: unknown } | { offset: unknown }),
          ]
        ? Fail<`'${P}': '$${Alias}' has a limit or an offset, it can only start a path in v1`>
        : CycleAt<S, Alias> extends Fail<infer Message, unknown>
          ? Fail<`'${P}' → ${Message}`, Hint<Prefix, S>>
          : S["select"][Alias] extends infer Field
            ? Field extends ReadNode & { groupBy: unknown }
              ? Fail<`'${P}': '$${Alias}' is a grouped node: its groups are selected, not counted, tested or walked through`>
              : Field extends ReadNode
                ? NodeOf<Field, S, AliasId<S, Alias>> extends infer R
                  ? R extends Rows<infer Inner extends Scope, infer M, infer N>
                    ? [Descended, IsDerived<Inner>] extends [true, true]
                      ? Fail<`'${P}': '$${Alias}' reads a source, it can only start a path in v1`>
                      : Walk<
                          P,
                          Rest,
                          Inner,
                          Or<Many, M>,
                          Or<Nullable, N>,
                          `${Prefix}$${Alias}/`,
                          true,
                          false
                        >
                    : R extends Fail<infer Message, unknown>
                      ? Fail<`'${P}' → ${Message}`, Hint<Prefix, S>>
                      : never
                  : never
                : Rest extends []
                  ? TypeOf<Field, S> extends infer R
                    ? R extends Value<infer V, infer N, false, unknown, infer Ts, infer Real>
                      ? Value<V, Or<N, Nullable>, Many, never, Ts, Real>
                      : R extends Fail<infer Message, unknown>
                        ? Fail<`'${P}' → ${Message}`, Hint<Prefix, S>>
                        : Fail<`'${P}': '$${Alias}' is not a single value`>
                    : never
                  : Fail<`'${P}': '$${Alias}' is a value, the path cannot go further`>
            : never
    : Fail<`'${P}': unknown segment '$${Alias}'`, Hint<Prefix, S>>;

export type ReadNode = { from: string | ReadNode };

// A node resolves its `from` in the scope around it. A filtered `one` node becomes nullable.
export type NodeScope<X extends ReadNode, S extends Scope, Id extends string> = X extends {
  groupBy: unknown;
}
  ? GroupedScope<X, S, Id>
  : PlainScope<X, S, Id>;

/** A grouped node: its groups, over the scope of its rows (`from`, `where`). */
type GroupedScope<X extends ReadNode, S extends Scope, Id extends string> =
  PlainScope<
    { from: X["from"] } & (X extends { where: infer W } ? { where: W } : unknown),
    S,
    `${Id}/~rows`
  > extends infer R
    ? R extends Rows<infer GroupRows extends Scope, boolean, boolean>
      ? Rows<
          {
            columns: GroupRows["columns"];
            creating: false;
            db: S["db"];
            group: { keys: GroupKeys<X>; rows: GroupRows };
            id: Id;
            keys: GroupRows["keys"];
            parent: S;
            proposed: null;
            relations: GroupRows["relations"];
            root: RootOf<S>;
            select: SelectOf<X>;
            table: GroupRows["table"];
            write: "read";
          },
          true,
          false
        >
      : R
    : never;

type RowData = Pick<Scope, "columns" | "keys" | "lost" | "relations" | "table">;
type DerivedRows<Source extends ReadNode, S extends Scope, Id extends string> = {
  kind: "rows";
  many: true;
  nullable: false;
  scope: {
    columns: SourceColumns<SelectOf<Source>, Source, S, Id>;
    table: null;
  } & (NodeScope<Source, S, Id> extends Rows<infer Inner extends Scope, boolean, boolean>
    ? Kept<Source, RowsOf<Inner>>
    : { keys: []; lost: {}; relations: {} });
};

/**
 * The ONE rule of what a derived row keeps (ADR 0063 Decision 3, the twin of Checker.copied): the
 * column of `Own` a field copies, when it is a plain path (no `/`, no `..`, no `$alias`) naming
 * one. `Own` is the source's own scope, a table's row or a derived row, so the rule composes.
 */
type Copied<F, Own extends Scope> = F extends `./${infer Rest}`
  ? Copied<Rest, Own>
  : F extends "" | `${string}/${string}` | `.${string}` | `$${string}`
    ? never
    : Extract<F, StringKey<Own["columns"]>>;

/** Each field of `Sel`, to the column it copies. */
type Copies<Sel, Own extends Scope> = { [F in StringKey<Sel>]: Copied<Sel[F], Own> };

/** The columns several fields of a source copy: a key holding one is not kept (see Checker.keptOf). */
type Twice<Cs> = { [F in keyof Cs]: Extract<Cs[F], Cs[Exclude<keyof Cs, F>]> }[keyof Cs];

/** The fields that copy the column `C`. */
type NameOf<C, Cs> = { [F in keyof Cs]: C extends Cs[F] ? F : never }[keyof Cs];

type Renamed<K, Cs> = { [I in keyof K]: NameOf<K[I], Cs> };

/** The keys of `Own` a non-grouped source copies whole, in its field names (see Checker.keptOf). */
type KeptKeys<Keys, Set, Cs, Acc extends readonly unknown[] = []> = Keys extends readonly [
  infer K extends readonly string[],
  ...infer Rest,
]
  ? KeptKeys<Rest, Set, Cs, [K[number]] extends [Set] ? [...Acc, Renamed<K, Cs>] : Acc>
  : Acc;

/** A grouped source's key: the fields copying every group key, when each is a plain column path. */
type GroupedKey<G, Own extends Scope, Set, Cs> = G extends readonly [unknown, ...unknown[]]
  ? { [I in keyof G]: Copied<G[I], Own> } extends infer Groups extends readonly unknown[]
    ? true extends {
        [I in keyof Groups]: [Groups[I]] extends [never]
          ? true
          : [Groups[I]] extends [Set]
            ? false
            : true;
      }[number]
      ? []
      : [Renamed<Groups, Cs>]
    : []
  : [];

/** The columns of `On` the source does not copy, as the message lists them: `'a', 'b'`. */
type Missing<On, Set, Acc extends string = ""> = On extends readonly [
  readonly [infer L extends string, string],
  ...infer Rest,
]
  ? Missing<Rest, Set, L extends Set ? Acc : Acc extends "" ? `'${L}'` : `${Acc}, '${L}'`>
  : Acc;

/** Whether a source keeps `R`: a `one` relation's columns are copied; a `many` one's are a kept key. */
type Keeps<R extends Relation, Set, KeptKey> = [R["on"][number][0]] extends [Set]
  ? R["cardinality"] extends "one"
    ? true
    : true extends (
          KeptKey extends readonly string[]
            ? KeptKey["length"] extends R["on"]["length"]
              ? [KeptKey[number]] extends [R["on"][number][0]]
                ? true
                : false
              : false
            : false
        )
      ? true
      : false
  : false;

type Relation = GraphSchema["tables"][string]["relations"][string];

/**
 * The keys and relations a source keeps, in the names of its fields, and the columns each other
 * relation misses (see Checker.keptOf). `Set`: the columns copied; `Once`: those copied by one
 * field, which alone make a key.
 */
type Kept<Source, Own extends Scope> =
  Copies<SelectOf<Source>, Own> extends infer Cs
    ? [Cs[keyof Cs], Exclude<Cs[keyof Cs], Twice<Cs>>] extends [infer Set, infer Once]
      ? {
          keys: Source extends { groupBy: infer G }
            ? GroupedKey<G, Own, Once, Cs>
            : KeptKeys<Own["keys"], Once, Cs>;
          lost: {
            [
              N in keyof Own["relations"] as Keeps<
                Own["relations"][N],
                Set,
                KeptKeyOf<Own["keys"][number], Once>
              > extends true
                ? never
                : N
            ]: Missing<Own["relations"][N]["on"], Set>;
          } & (Own extends { lost: infer L } ? L : {});
          relations: {
            [
              N in keyof Own["relations"] as Keeps<
                Own["relations"][N],
                Set,
                KeptKeyOf<Own["keys"][number], Once>
              > extends true
                ? N
                : never
            ]: Omit<Own["relations"][N], "on"> & {
              on: RenamedOn<Own["relations"][N]["on"], Cs>;
            };
          };
        }
      : never
    : never;

/** The keys of `Own`, as columns, a source copies whole. */
type KeptKeyOf<K, Set> = K extends readonly string[]
  ? [K[number]] extends [Set]
    ? K
    : never
  : never;

/**
 * A kept relation's columns on the row, renamed to the fields that copy them (all of them for a
 * column copied twice, where the checker joins on the first: the types cannot see field order).
 */
type RenamedOn<On, Cs> = {
  [I in keyof On]: On[I] extends readonly [infer Local, infer Remote]
    ? [NameOf<Local, Cs>, Remote]
    : On[I];
};

type PlainScope<X extends ReadNode, S extends Scope, Id extends string> = (
  X["from"] extends infer Source extends ReadNode
    ? DerivedRows<Source, S, `${Id}/~source`>
    : ResolvePath<X["from"] & string, S>
) extends infer R
  ? R extends {
      kind: "rows";
      many: infer M extends boolean;
      nullable: infer N extends boolean;
      scope: infer Inner extends RowData;
    }
    ? Rows<
        {
          columns: Inner["columns"];
          creating: false;
          db: S["db"];
          id: Id;
          keys: Inner["keys"];
          lost: Inner extends { lost: infer L } ? L : {};
          parent: S;
          proposed: null;
          relations: Inner["relations"];
          root: RootOf<S>;
          select: SelectOf<X>;
          table: Inner["table"];
          write: "read";
        },
        ManyOf<X, M, Inner["keys"]>,
        ManyOf<X, M, Inner["keys"]> extends true
          ? false
          : // `onMissing: "fail"` fails the run rather than give no row.
            X extends { onMissing: "fail" }
            ? false
            : X extends { where: unknown }
              ? true
              : N
      >
    : R extends Fail<infer Message, infer H>
      ? Fail<Message, H>
      : Fail<`'${X["from"] & string}': 'from' must lead to rows, not to a value`>
  : never;

/** Project fields lazily so constructing a row does not expand the source chain. */
type SourceColumns<Sel, Source extends ReadNode, S extends Scope, Id extends string> = {
  [K in keyof Sel]: NodeScope<Source, S, Id> extends Rows<infer Inner, boolean, boolean>
    ? Extract<TypeOf<Sel[K], Inner>, SourceValue>
    : never;
};

// A where that fixes a whole key leaves at most one row (see fixesKey in check.ts).
type ManyOf<X, M extends boolean, Keys extends Scope["keys"]> = M extends true
  ? X extends { where: infer W }
    ? undefined extends W
      ? true
      : true extends CoversKey<Keys, Pinned<W>>[number]
        ? false
        : true
    : true
  : false;

/** Whether `where` fixes every column of one of `Keys` (see fixesKey in check.ts). */
export type FixesKey<Keys, W> =
  CoversKey<Keys, Pinned<W>> extends infer C extends readonly boolean[]
    ? true extends C[number]
      ? true
      : false
    : false;

type Pinned<W> = W extends { eq: readonly [infer A, infer B] }
  ? PinnedPair<A, B> | PinnedPair<B, A>
  : W extends { and: infer Items extends readonly unknown[] }
    ? Pinned<Items[number]>
    : never;

type PinnedPair<C, V> = FixedValue<V> extends true ? ColumnName<C> : never;

type ColumnName<C> = C extends `./${infer Name}`
  ? ColumnName<Name>
  : C extends `${string}/${string}` | `$${string}` | `.${string}`
    ? never
    : C extends string
      ? C
      : never;

type FixedValue<V> = V extends number | boolean | { param: string } | `../${string}`
  ? true
  : V extends { value: infer L }
    ? L extends null
      ? false
      : true
    : false;

// Referencing a node depends on its rows: its `from`, its `where`, and its order when it is cut.
type NodeOf<X extends ReadNode, S extends Scope, Id extends string> =
  NodeScope<X, S, Id> extends infer R
    ? R extends Rows<infer Inner extends Scope, boolean, boolean>
      ? Depends<X> extends []
        ? R
        : Then<FirstFail<Depends<X>, Inner>, R>
      : R
    : never;

// ---------------------------------------------------------------------------
// Expression typing

type Comparison = "eq" | "gt" | "gte" | "lt" | "lte" | "neq";
type NullSafe = "isDistinct" | "isNotDistinct";
type Arithmetic = "add" | "div" | "mul" | "sub";
export type Operator =
  | Arithmetic
  | Comparison
  | NullSafe
  | "and"
  | "coalesce"
  | "concat"
  | "isNull"
  | "not"
  | "or"
  | "required"
  | "in"
  | TextTest;
type TextTest = "contains" | "endsWith" | "startsWith";
export type Aggregate =
  | "avg"
  | "avgDistinct"
  | "count"
  | "countDistinct"
  | "exists"
  | "max"
  | "min"
  | "sum"
  | "sumDistinct";

type ScalarOfLiteral<V> = V extends null
  ? "null"
  : V extends string
    ? "string"
    : V extends number
      ? "number"
      : V extends boolean
        ? "boolean"
        : "unknown";

type HasNull<A, S extends Scope> = A extends readonly [infer Head, ...infer Rest]
  ? TypeOf<Head, S> extends Value<Scalar, true, boolean, unknown>
    ? true
    : HasNull<Rest, S>
  : false;

type FirstFail<A, S extends Scope> = A extends readonly [infer Head, ...infer Rest]
  ? TypeOf<Head, S> extends infer R
    ? R extends Fail<string, unknown>
      ? R
      : FirstFail<Rest, S>
    : never
  : Ok;

/** The first operand whose scalar is known: it types the others (coalesce). */
type KnownScalar<A, S extends Scope> = A extends readonly [infer Head, ...infer Rest]
  ? TypeOf<Head, S> extends Value<infer V, boolean, boolean, infer P>
    ? [P] extends [never]
      ? V extends "null" | "unknown"
        ? KnownScalar<Rest, S>
        : V
      : KnownScalar<Rest, S>
    : KnownScalar<Rest, S>
  : never;

type AnyReal<A, S extends Scope> = A extends readonly [infer Head, ...infer Rest]
  ? RealOf<TypeOf<Head, S>> extends true
    ? true
    : AnyReal<Rest, S>
  : false;

type AllNull<A, S extends Scope> = A extends readonly [infer Head, ...infer Rest]
  ? TypeOf<Head, S> extends Value<Scalar, true, boolean, unknown>
    ? AllNull<Rest, S>
    : false
  : true;

export type TypeOf<X, S extends Scope> = X extends string
  ? ResolvePath<X, S>
  : X extends readonly unknown[]
    ? ListOf<X, S>
    : X extends boolean | null | number
      ? Value<
          ScalarOfLiteral<X>,
          X extends null ? true : false,
          false,
          never,
          unknown,
          RealLiteral<X>
        >
      : X extends { value: infer V }
        ? Value<
            ScalarOfLiteral<V>,
            V extends null ? true : false,
            false,
            never,
            unknown,
            RealLiteral<V>
          >
        : X extends { param: infer N }
          ? Value<"unknown", false, false, N>
          : X extends ReadNode
            ? NodeOf<X, S, `${S["id"]}/~inline`>
            : X extends { exists: infer A }
              ? Then<TypeOf<A, S>, Value<"boolean", false, false>>
              : X extends { count: infer A } | { countDistinct: infer A }
                ? Then<TypeOf<A, S>, Value<"number", false, false>>
                : X extends { avg: infer A } | { avgDistinct: infer A }
                  ? Then<TypeOf<A, S>, Value<"number", true, false, never, unknown, true>>
                  : X extends { sum: infer A } | { sumDistinct: infer A }
                    ? Then<
                        TypeOf<A, S>,
                        Value<"number", true, false, never, unknown, RealOf<TypeOf<A, S>>>
                      >
                    : X extends { min: infer A } | { max: infer A }
                      ? TypeOf<A, S> extends infer R
                        ? R extends Value<infer V, boolean, boolean, unknown, infer Ts, infer Real>
                          ? Value<V, true, false, never, Ts, Real>
                          : Then<R, Fail<"min/max takes a set of values">>
                        : never
                      : TypeOfCall<X, S>;

/** A list of values (`in`): the first known scalar types it, NULL if any item may be NULL. */
type ListOf<X extends readonly unknown[], S extends Scope> =
  FirstFail<X, S> extends infer F extends Fail<string, unknown>
    ? F
    : Value<
        [KnownScalar<X, S>] extends [never] ? "unknown" : KnownScalar<X, S>,
        HasNull<X, S>,
        true
      >;

/** A division by zero gives NULL: a divisor other than a literal may be zero (see isNonZero). */
type ByZero<A> = A extends readonly [unknown, ...infer Divisors]
  ? [Divisors[number]] extends [number | { value: number }]
    ? 0 extends NumberOf<Divisors[number]>
      ? true
      : false
    : true
  : true;

type NumberOf<D> = D extends { value: infer V } ? V : D;

type TypeOfCall<X, S extends Scope> = keyof X extends infer Op extends Operator
  ? X[Op & keyof X] extends infer A
    ? FirstFail<A, S> extends infer F extends Fail<string, unknown>
      ? F
      : Op extends NullSafe | "isNull"
        ? Value<"boolean", false, false>
        : Op extends Comparison | TextTest | "in" | "and" | "or" | "not"
          ? Value<"boolean", HasNull<A, S>, false>
          : Op extends "concat"
            ? Value<"string", HasNull<A, S>, false>
            : Op extends Arithmetic
              ? Value<
                  "number",
                  Op extends "div" ? Or<ByZero<A>, HasNull<A, S>> : HasNull<A, S>,
                  false,
                  never,
                  unknown,
                  AnyReal<A, S>
                >
              : Op extends "required"
                ? A extends readonly [infer Only]
                  ? TypeOf<Only, S> extends Value<
                      infer V,
                      boolean,
                      false,
                      unknown,
                      infer Ts,
                      infer Real
                    >
                    ? Value<V, false, false, never, Ts, Real>
                    : Fail<"required takes one value">
                  : Fail<"required takes one value">
                : // coalesce: NULL only when every operand may be NULL.
                  Value<
                    [KnownScalar<A, S>] extends [never] ? "unknown" : KnownScalar<A, S>,
                    AllNull<A, S>,
                    false,
                    never,
                    unknown,
                    AnyReal<A, S>
                  >
    : never
  : Fail<"unknown expression">;

// ---------------------------------------------------------------------------
// Validation: mirror the definition, replacing each wrong leaf with a message.

export type Expectation =
  | "boolean"
  | "distinct"
  | "field"
  | "known"
  | "number"
  | "numbers"
  | "ordered"
  | "rows"
  | "set"
  | "string"
  | "value"
  | "values";

type Expected = {
  boolean: "a boolean";
  distinct: "a set of values that compare (json cannot)";
  field: "a value, a set of values or a node";
  known: "a boolean that is never unknown (NOT unknown stays unknown, the NULL rows would be dropped): compare with isDistinct/isNotDistinct or test isNull";
  number: "a number";
  numbers: "a set of numbers";
  ordered: "a single value that can be sorted (json cannot)";
  rows: "rows";
  set: "a set of rows or values";
  string: "a string";
  value: "a single value";
  values: "a set of values";
};

export type TypeName<S extends Scalar, N extends boolean> = S extends "null"
  ? "null"
  : `${S}${N extends true ? " | null" : ""}`;

type Describe<R> =
  R extends Value<infer S, infer N, infer M, unknown>
    ? M extends true
      ? `a set of ${TypeName<S, N>} (the path crosses a 'many' relation)`
      : `a single ${TypeName<S, N>}`
    : R extends Rows<Scope, infer M, boolean>
      ? M extends true
        ? "a set of rows"
        : "a row"
      : "an invalid expression";

type Fits<R, E extends Expectation> = E extends "field"
  ? R extends Value<Scalar, boolean, boolean, unknown>
    ? true
    : false
  : E extends "value"
    ? R extends Value<Scalar, boolean, false, unknown>
      ? true
      : false
    : E extends "boolean"
      ? R extends Value<"boolean" | "unknown" | "null", boolean, false, unknown>
        ? true
        : false
      : E extends "known"
        ? R extends Value<"boolean" | "unknown", false, false, unknown>
          ? true
          : false
        : E extends "number"
          ? R extends Value<"number" | "unknown", boolean, false, unknown>
            ? true
            : false
          : E extends "numbers"
            ? R extends Value<"number" | "unknown", boolean, true, unknown>
              ? true
              : false
            : E extends "string"
              ? R extends Value<"string" | "unknown", boolean, false, unknown>
                ? true
                : false
              : E extends "ordered"
                ? R extends Value<Exclude<Scalar, "json">, boolean, false, unknown>
                  ? true
                  : false
                : E extends "values"
                  ? R extends Value<Scalar, boolean, true, unknown>
                    ? true
                    : false
                  : E extends "distinct"
                    ? R extends Value<Exclude<Scalar, "json">, boolean, true, unknown>
                      ? true
                      : false
                    : E extends "set"
                      ? R extends Rows<Scope, true, boolean> | Value<Scalar, boolean, true, unknown>
                        ? true
                        : false
                      : R extends Rows<Scope, boolean, boolean>
                        ? true
                        : false;

type MismatchText<R, E extends Expectation> = `got ${Describe<R>}, expected ${Expected[E]}`;
export type Mismatch<R, E extends Expectation> = `✗ ${MismatchText<R, E>}`;

/** The type a param gets from its position: a scalar and whether it may be NULL. */
export type Position = { nullable: boolean; scalar: Scalar; ts?: unknown };

type ParamFrom<E extends Expectation> = E extends "boolean" | "known"
  ? { nullable: false; scalar: "boolean" }
  : E extends "number"
    ? { nullable: false; scalar: "number" }
    : E extends "string"
      ? { nullable: false; scalar: "string" }
      : never;

export type Validate<
  X,
  S extends Scope,
  E extends Expectation,
  T extends string[],
  Pos = never,
  Id extends string = `${S["id"]}/~inline`,
  Want extends Scalar = Scalar,
> = X extends string
  ? ValidatePath<X, S, E, T, Want>
  : X extends { param: infer N extends string }
    ? [Pos | ParamFrom<E>] extends [never]
      ? {
          param: `✗ cannot infer the type of '${N}': write it where a column or an operand gives it a type`;
        }
      : X
    : X extends ReadNode
      ? ValidateNode<X, S, E, T, Id>
      : X extends boolean | null | number | { value: unknown }
        ? Fits<TypeOf<X, S>, E> extends true
          ? X
          : Mismatch<TypeOf<X, S>, E>
        : ValidateOperator<X, S, E, T, Pos>;

type Suggest<H, T extends string[], E extends Expectation, Want extends Scalar> = H extends {
  prefix: infer Prefix extends string;
  scope: infer S extends Scope;
}
  ? `${Prefix}${Candidates<S, T, Leads<E>, Narrow<E, Want>>}`
  : never;

/** The scalars a path may end on at a position: its own, and the other operand's for a comparison. */
type Narrow<E extends Expectation, Want extends Scalar> = E extends "boolean" | "known"
  ? "boolean"
  : E extends "number" | "string"
    ? E
    : E extends "numbers"
      ? "number"
      : E extends "ordered" | "distinct"
        ? Exclude<Want, "json">
        : Want;

/** The columns of a table whose values are one of the scalars wanted. */
type Columns<Columns, Want extends Scalar> = Columns extends infer C
  ? {
      [N in StringKey<C>]: C[N] extends { type: infer Type }
        ? ScalarOfColumn<Type> extends Want
          ? N
          : never
        : C[N] extends Value<Want, boolean, false, unknown>
          ? N
          : never;
    }[StringKey<C>]
  : never;

/**
 * What a path written at a position must lead to: rows (`from`, count, exists), a set of values
 * (sum, min, max), a value or a set of values (a field), or a single value (everywhere else).
 */
type Leads<E extends Expectation> = E extends "rows" | "set"
  ? "rows"
  : E extends "values" | "distinct" | "numbers"
    ? "values"
    : E extends "field"
      ? "field"
      : "value";

/**
 * The paths, one step deep, that end where the position wants: a column ends a path to a value; a
 * table, a relation or a node ends a path to rows, and leads through its columns (`author/id`) to a
 * value. Each one is complete: a step that still has to go on (`author/`) would be refused once
 * chosen. Deeper paths are offered once their first step is written.
 */
type Candidates<
  S extends Scope,
  T extends string[],
  To extends "field" | "rows" | "value" | "values",
  Want extends Scalar = Scalar,
> =
  | ([S["keys"]] extends [never]
      ? S["write"] extends "read"
        ? To extends "rows"
          ? StringKey<S["db"]["tables"]>
          : never
        : never
      :
          | (To extends "field" | "value" ? Columns<S["columns"], Want> : never)
          | (S["write"] extends "read" | "setRead" | "values" | "conflict"
              ? {
                  // Inline, not an alias: an error message then lists the names.
                  [N in StringKey<S["relations"]>]: [To, S["relations"][N]] extends
                    | ["value", { cardinality: "many" }]
                    | ["values", { cardinality: "one" }]
                    ? never
                    : [S["write"], S["relations"][N]] extends [
                          "values" | "conflict",
                          { cardinality: "many" },
                        ]
                      ? never
                      : Goes<N, S["db"]["tables"][S["relations"][N]["table"]]["columns"], To, Want>;
                }[StringKey<S["relations"]>]
              : never))
  | (S["write"] extends "read"
      ? {
          [A in StringKey<S["select"]>]: CyclePath<`$${A}`, S, T> extends Fail<string, unknown>
            ? never
            : ResolvePath<`$${A}`, S> extends infer R
              ? R extends Rows<infer Inner extends Scope, infer M, boolean>
                ? [To, M] extends ["value", true] | ["values", false]
                  ? never
                  : Goes<`$${A}`, Inner["columns"], To, Want>
                : R extends Value<infer V, boolean, false, unknown>
                  ? [To, V] extends ["value", Want]
                    ? `$${A}`
                    : never
                  : never
              : never;
        }[StringKey<S["select"]>]
      : never);

/** A name that leads to rows: itself where rows are wanted, through a column of them elsewhere. */
type Goes<Name extends string, C, To, Want extends Scalar> = To extends "rows"
  ? Name
  : `${Name}/${Columns<C, Want>}`;

// The trail only matters once a path fails: a cycle is then named from the field being validated.
type ValidatePath<
  P extends string,
  S extends Scope,
  E extends Expectation,
  T extends string[],
  Want extends Scalar = Scalar,
> =
  ResolvePath<P, S> extends infer R
    ? R extends Fail<infer Message, infer H>
      ?
          | (CyclePath<P, S, T> extends Fail<infer Cycle, unknown> ? `✗ ${Cycle}` : `✗ ${Message}`)
          | Suggest<H, T, E, Want>
      : [E, S, R] extends ["field", { group: GroupOf }, Value<Scalar, boolean, true, unknown>]
        ? `✗ '${P}': a group holds several values of it: aggregate it ({ max: ... }) or add it to the groupBy`
        : Fits<R, E> extends true
          ? P
          :
              | `✗ '${P}': ${MismatchText<R, E>}`
              // Rows where a value is wanted: the path goes on (`author` → `author/first_name`).
              | (R extends Rows<infer Inner extends Scope, boolean, boolean>
                  ? Suggest<{ prefix: `${P}/`; scope: Inner }, T, E, Want>
                  : never)
    : never;

type IsDerived<S extends Scope> = [S["keys"]] extends [never]
  ? false
  : S["table"] extends null
    ? true
    : false;
/** A source that keeps no key of its rows pages in no stable order. */
type Keyless<S extends Scope> = IsDerived<S> extends true ? NoKey<S> : false;
/** A source whose rows have no key: a table without one, or a derived source that keeps none. */
export type NoKey<S extends Scope> = S["keys"] extends readonly [] ? true : false;
/** Who owns a key in a message: a table, or the source. */
type KeyOwner<S extends Scope> = S["table"] extends string ? `'${S["table"]}'` : "the source";
type SourcePage<K extends "after" | "offset"> =
  `✗ the source has no key: ${K} needs one to page in a stable order`;
type SourceLock = "✗ lock takes the rows of a table, not of a source";
export type SourceId<X, Id extends string> = X extends { groupBy: unknown }
  ? `${Id}/~rows/~source`
  : `${Id}/~source`;
type ValidateSource<
  X extends ReadNode,
  S extends Scope,
  T extends string[],
  Id extends string,
> = X extends { select: unknown }
  ? ValidateNode<X, S, "field", T, Id, true>
  : "✗ a source needs a select: its fields are the columns read from it";

export type ValidateNode<
  X extends ReadNode,
  S extends Scope,
  E extends Expectation,
  T extends string[],
  Id extends string,
  Source extends boolean = false,
> = E extends "field" | "rows" | "set"
  ? [Id extends T[number] ? T : [...T, Id]] extends [infer NodeTrail extends string[]]
    ? Defined<X> extends infer D extends ReadNode
      ? NodeScope<D, S, Id> extends infer R
        ? R extends Rows<infer Inner extends Scope, infer M, boolean>
          ? [E, M] extends ["set", false]
            ? Mismatch<R, E>
            : NodeHints & {
                [K in keyof X]: OrAbsent<
                  X[K],
                  K extends "select"
                    ? ValidateFields<D[K & keyof D], Inner, Source>
                    : K extends "where"
                      ? Validate<D[K & keyof D], RowsOf<Inner>, "boolean", NodeTrail>
                      : K extends "groupBy"
                        ? ValidateGroupBy<D[K & keyof D], RowsOf<Inner>, E, NodeTrail>
                        : K extends "having"
                          ? D extends { groupBy: unknown }
                            ? Validate<D[K & keyof D], Inner, "boolean", NodeTrail>
                            : "✗ having keeps groups: it needs a groupBy"
                          : K extends "orderBy"
                            ? ValidateOrderBy<D[K & keyof D], Inner, NodeTrail>
                            : K extends "offset"
                              ? D extends { groupBy: unknown }
                                ? ValidateGroupedOffset<D>
                                : Keyless<Inner> extends true
                                  ? SourcePage<"offset">
                                  : ValidateOffset<D, Inner>
                              : K extends "limit"
                                ? ValidateBound<D[K & keyof D], K>
                                : K extends "from"
                                  ? X[K] extends ReadNode
                                    ? ValidateSource<X[K], S, NodeTrail, SourceId<D, Id>>
                                    : [S, X[K]] extends [{ group: GroupOf }, "." | "./"]
                                      ? `✗ '${X[K] & string}': a node does not read a group's rows: count them ({ count: "." }), or read them from the root with '..' for the keys`
                                      : X[K]
                                  : K extends "lock"
                                    ? true extends Source | IsDerived<Inner>
                                      ? SourceLock
                                      : D extends { groupBy: unknown }
                                        ? "✗ a grouped node locks no row: its rows are groups"
                                        : ValidateLock<D[K & keyof D], E>
                                    : K extends "onLocked"
                                      ? ValidateOnLocked<D>
                                      : K extends "onMissing"
                                        ? Source extends true
                                          ? "✗ onMissing takes a node selected at the query's root, not a source"
                                          : ValidateOnMissing<D[K & keyof D], E, S>
                                        : K extends "after"
                                          ? D extends { groupBy: unknown }
                                            ? ValidateGroupedAfter<D, Inner>
                                            : Keyless<Inner> extends true
                                              ? SourcePage<"after">
                                              : ValidateAfter<D, Inner>
                                          : `✗ a node holds from, select, where, groupBy, having, orderBy, after, limit, offset, lock, onLocked and onMissing, not '${K & string}'`
                >;
              }
          : {
              [K in keyof X]: K extends "from"
                ? X["from"] extends ReadNode
                  ? ValidateSource<X["from"], S, NodeTrail, SourceId<D, Id>>
                  : ValidatePath<X["from"] & string, S, "rows", NodeTrail>
                : X[K];
            }
        : never
      : never
    : never
  : `✗ got a node, expected ${Expected[E]}`;

/** The scope a grouped node's rows are read in (`where`, `groupBy`); a node's own otherwise. */
type RowsOf<S extends Scope> = S extends { group: infer G extends GroupOf } ? G["rows"] : S;

type ValidateGroupBy<
  G,
  S extends Scope,
  E extends Expectation,
  T extends string[],
> = E extends "field"
  ? G extends readonly [unknown, ...unknown[]]
    ? {
        [I in keyof G]: G[I] extends string
          ? Validate<G[I], S, "ordered", T>
          : "✗ groupBy lists paths: columns, or columns through 'one' relations";
      }
    : '✗ groupBy lists the paths the rows are grouped by, at least one: the aggregates of every row are read from the root ({ count: "posts" })'
  : "✗ a grouped node is selected as a field: its groups are selected, not counted, tested or walked through";

type CoversGroupBy<X> = [GroupKeys<X>] extends [OrderColumns<OrderOf<X>>] ? true : false;

type ValidateGroupedOffset<X> =
  CoversGroupBy<X> extends true
    ? ValidateBound<X["offset" & keyof X], "offset">
    : `✗ offset needs an orderBy that covers the groupBy (${GroupKeysText<X>}): groups with equal sort keys would move between pages`;

type ValidateGroupedAfter<X, S extends Scope> = X extends { offset: unknown }
  ? "✗ after and offset both skip rows: write one of them"
  : CoversGroupBy<X> extends true
    ? AfterItems<X["after" & keyof X], OrderOf<X>, S>
    : `✗ after needs an orderBy that covers the groupBy (${GroupKeysText<X>}): a group that ties with the cursor would be skipped or read twice`;

type LockStrength = "keyShare" | "noKeyUpdate" | "share" | "update";

type ValidateLock<L, E extends Expectation> = L extends LockStrength
  ? E extends "field"
    ? L
    : "✗ lock takes the rows of a node selected as a field, not of one counted or tested"
  : '✗ lock is "update", "noKeyUpdate", "share" or "keyShare"';

type ValidateOnLocked<X> = X extends { onLocked: infer W }
  ? W extends "fail" | "skip" | "wait"
    ? X extends { lock: unknown }
      ? W
      : "✗ onLocked needs a lock"
    : '✗ onLocked is "wait", "skip" or "fail"'
  : never;

// onMissing fails the whole run: a missing row inside a row's fields would fail all the others.
type ValidateOnMissing<W, E extends Expectation, S extends Scope> = W extends "fail"
  ? [E, S["keys"], S["parent"]] extends ["field", never, null]
    ? W
    : "✗ onMissing takes a node selected at the query's root, not one inside a row, counted or tested"
  : '✗ onMissing is "fail"';

export type ValidateBound<B, K extends string> = B extends number | { param: string }
  ? B
  : `✗ ${K} is a non-negative integer or { param: "..." }`;

type KeyTexts<Keys> = {
  [I in keyof Keys]: Keys[I] extends readonly string[] ? `"${Join<Keys[I], ", ">}"` : never;
};
/** The keys of a table as messages list them: `"id" | "email"`. */
export type KeysText<Keys> =
  KeyTexts<Keys> extends infer Texts extends readonly string[] ? Join<Texts, " | "> : never;

/** The columns an orderBy sorts on directly: `"id"` or `"./id"`, not an expression or an alias. */
export type OrderColumns<O> = O extends readonly unknown[]
  ? {
      [I in keyof O]: O[I] extends { asc: infer E } | { desc: infer E }
        ? E extends `./${infer C}`
          ? C
          : E extends string
            ? E
            : never
        : never;
    }[number]
  : never;

export type CoversKey<Keys, Columns> = {
  [I in keyof Keys]: Keys[I] extends readonly string[]
    ? [Keys[I][number]] extends [Columns]
      ? true
      : false
    : false;
};

// Rows with equal sort keys have no order between them: a page boundary could split them anywhere.
type ValidateOffset<
  X,
  S extends Scope,
  Keys extends Scope["keys"] = S["keys"],
> = Keys extends readonly []
  ? `✗ '${S["table"] & string}' has no key: offset needs one to page in a stable order`
  : true extends CoversKey<Keys, OrderColumns<X extends { orderBy: infer O } ? O : []>>[number]
    ? ValidateBound<X["offset" & keyof X], "offset">
    : `✗ offset needs an orderBy that covers a key of ${KeyOwner<S>} (${KeysText<Keys>}): rows with equal sort keys would move between pages`;

type OrderOf<X> = X extends { orderBy: infer O extends readonly unknown[] } ? O : [];

/** The expression of the orderBy item at `I`. */
export type OrderExprAt<O, I> = I extends keyof O
  ? O[I] extends { asc: infer E } | { desc: infer E }
    ? E
    : never
  : never;

// The sort keys of the last row read, one per orderBy item (see checkAfter in check.ts).
type ValidateAfter<X, S extends Scope, Keys extends Scope["keys"] = S["keys"]> = X extends {
  offset: unknown;
}
  ? "✗ after and offset both skip rows: write one of them"
  : Keys extends readonly []
    ? `✗ '${S["table"] & string}' has no key: after needs one to page in a stable order`
    : true extends CoversKey<Keys, OrderColumns<OrderOf<X>>>[number]
      ? AfterItems<X["after" & keyof X], OrderOf<X>, S>
      : `✗ after needs an orderBy that covers a key of ${KeyOwner<S>} (${KeysText<Keys>}): a row that ties with the cursor would be skipped or read twice`;

type AfterItems<A, O extends readonly unknown[], S extends Scope> = A extends readonly unknown[]
  ? A["length"] extends O["length"]
    ? { [I in keyof A]: AfterItem<A[I], OrderExprAt<O, I>, S> }
    : `✗ after takes one value per orderBy item (${O["length"]}), got ${A["length"]}`
  : "✗ after lists the sort keys of the last row read";

type AfterItem<V, E, S extends Scope> = V extends { param: string }
  ? V
  : TypeOf<E, S> extends Value<infer Key, infer N, boolean, unknown>
    ? V extends null | { value: null }
      ? N extends true
        ? V
        : "✗ the sort key is never NULL: its after value cannot be null"
      : V extends number | boolean | { value: unknown }
        ? TypeOf<V, S> extends Value<infer Given, boolean, boolean, unknown>
          ? [Key] extends ["unknown" | "null"]
            ? V
            : [Given] extends [Key]
              ? V
              : `✗ cannot compare ${Key} with ${Given}`
          : V
        : "✗ an after item is a literal or a param: the sort key of the last row read"
    : V;

export type ValidateOrderBy<O, S extends Scope, T extends string[]> = O extends readonly unknown[]
  ? { [I in keyof O]: ValidateOrderItem<O[I], S, T> }
  : "✗ orderBy is a list of { asc: ... } or { desc: ... }";

type ValidateOrderItem<X, S extends Scope, T extends string[]> = [keyof X] extends ["asc"]
  ? { [K in keyof X]: Validate<X[K], S, "ordered", T> }
  : [keyof X] extends ["desc"]
    ? { [K in keyof X]: Validate<X[K], S, "ordered", T> }
    : "✗ an orderBy item is { asc: ... } or { desc: ... }";

type SourceSet<X, S extends Scope> = X extends ReadNode
  ? true
  : TypeOf<X, S> extends { kind: "rows" } | { many: true }
    ? true
    : false;

export type ValidateFields<Sel, Inner extends Scope, Source extends boolean = false> = {
  [F in keyof Sel]: (Source extends true ? SourceSet<Sel[F], Inner> : false) extends true
    ? `✗ '${Sel[F] extends string ? Sel[F] : F & string}' gives a set: a field of a source is a value (take the relation as the source)`
    : Validate<
        Sel[F],
        Inner,
        "field",
        [AliasId<Inner, F & string>],
        never,
        AliasId<Inner, F & string>
      >;
};

// As the types of a whole operator: one that does not fit is reported whole.
type Accept<R, E extends Expectation, Mirror> =
  R extends Fail<string, unknown> ? Mirror : Fits<R, E> extends true ? Mirror : Mismatch<R, E>;

export type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never;

type ValidateEach<A, S extends Scope, E extends Expectation, T extends string[], Pos = never> = {
  [I in keyof A]: Validate<A[I], S, E, T, Pos>;
};

// ---------------------------------------------------------------------------
// Completion: an object being written is incomplete (`{}`, `{ fr }`). Refused as a string, it would
// make the editor propose the methods of String; refused as an object, the message sits on its
// keys (or is a missing key for `{}`) and the keys of the grammar are offered beside it.

type NodeHints = {
  after?: unknown;
  from?: unknown;
  groupBy?: unknown;
  having?: unknown;
  limit?: unknown;
  lock?: unknown;
  offset?: unknown;
  onLocked?: unknown;
  onMissing?: unknown;
  orderBy?: unknown;
  select?: unknown;
  where?: unknown;
};

/** What gives a boolean: where, and/or/not operands. */
type BooleanKeys =
  | Comparison
  | NullSafe
  | TextTest
  | "and"
  | "coalesce"
  | "exists"
  | "in"
  | "isNull"
  | "not"
  | "or"
  | "param"
  | "required"
  | "value";
/** What gives a number: arithmetic operands. */
type NumberKeys =
  | Arithmetic
  | "avg"
  | "avgDistinct"
  | "coalesce"
  | "count"
  | "countDistinct"
  | "max"
  | "min"
  | "param"
  | "required"
  | "sum"
  | "sumDistinct"
  | "value";
/** What gives a string: concat and text test operands. */
type StringKeys = "coalesce" | "concat" | "max" | "min" | "param" | "required" | "value";
/** What gives a single value to compare or sort: a number or a string. */
type OperandKeys = NumberKeys | StringKeys;

type KeyHints<K extends string> = { [P in K]?: unknown };
type Hints<E extends Expectation> = E extends "field"
  ? NodeHints & KeyHints<BooleanKeys | OperandKeys>
  : E extends "rows" | "set"
    ? NodeHints
    : E extends "boolean" | "known"
      ? KeyHints<BooleanKeys>
      : E extends "number"
        ? KeyHints<NumberKeys>
        : E extends "string"
          ? KeyHints<StringKeys>
          : E extends "value" | "ordered"
            ? KeyHints<OperandKeys>
            : unknown;

/** An object refused with `Message`: on each of its keys, or as the key `{}` lacks. */
// `object`: met with the constraint's scalars (a path is a string), it reduces them to never instead
// of offering the methods of String.
type Refused<X, Message extends string, E extends Expectation> = object &
  ([keyof X] extends [never] ? { [K in Message]: never } : { [K in keyof X]: Message }) &
  Hints<E>;

type ValidateOperator<X, S extends Scope, E extends Expectation, T extends string[], Pos> = [
  keyof X,
] extends [never]
  ? Refused<X, "✗ an expression holds one operator, got none", E>
  : true extends IsUnion<keyof X>
    ? UnionToTuple<StringKey<X>> extends infer Keys extends readonly string[]
      ? Refused<X, `✗ an expression holds one operator, got ${Join<Keys, ", ">}`, E>
      : never
    : keyof X extends infer Op extends string
      ? Op extends Aggregate
        ? Accept<
            TypeOf<X, S>,
            E,
            {
              [K in Op]: Validate<
                X[K & keyof X],
                S,
                Op extends "count"
                  ? "set"
                  : Op extends "exists"
                    ? "rows"
                    : Op extends "countDistinct"
                      ? "distinct"
                      : Op extends "sum" | "avg" | "sumDistinct" | "avgDistinct"
                        ? "numbers"
                        : "values",
                T
              >;
            }
          >
        : Op extends Operator
          ? X[Op & keyof X] extends infer A extends readonly unknown[]
            ? Accept<TypeOf<X, S>, E, { [K in Op]: ValidateArgs<Op, A, S, T, Pos> }>
            : { [K in Op]: `✗ ${Op} takes a list of operands` }
          : Refused<X, `✗ unknown operator '${Op}'`, E>
      : never;

type Arity<
  Op extends string,
  A extends readonly unknown[],
  N extends number,
  Text extends string,
> = A["length"] extends N ? true : `✗ ${Op} takes ${Text}`;

type ValidateArgs<
  Op extends Operator,
  A extends readonly unknown[],
  S extends Scope,
  T extends string[],
  Pos,
> = Op extends Comparison | NullSafe
  ? ValidateComparison<Op, A, S, T>
  : Op extends "in"
    ? ValidateIn<A, S, T>
    : Op extends TextTest
      ? Arity<Op, A, 2, "exactly two operands"> extends infer Check extends string
        ? Check
        : ValidateEach<A, S, "string", T>
      : Op extends "and" | "or"
        ? ValidateEach<A, S, "boolean", T>
        : Op extends "not"
          ? Arity<Op, A, 1, "exactly one operand"> extends infer Check extends string
            ? Check
            : ValidateEach<A, S, "known", T>
          : Op extends "isNull"
            ? Arity<Op, A, 1, "exactly one operand"> extends infer Check extends string
              ? Check
              : ValidateEach<A, S, "value", T>
            : Op extends "concat"
              ? ValidateConcat<A, S, T>
              : Op extends Arithmetic
                ? A extends readonly [unknown, unknown, ...unknown[]]
                  ? ValidateEach<A, S, "number", T>
                  : `✗ ${Op} takes at least two operands`
                : Op extends "required"
                  ? Arity<Op, A, 1, "exactly one operand"> extends infer Check extends string
                    ? Check
                    : ValidateEach<
                        A,
                        S,
                        "value",
                        T,
                        Pos extends Position ? { nullable: false; scalar: Pos["scalar"] } : never
                      >
                  : A extends readonly [unknown, unknown, ...unknown[]]
                    ? ValidateCoalesce<A, S, T, Pos>
                    : `✗ coalesce takes at least two operands`;

/**
 * Across several targets (`~portable`, see graph.ts), a real or a decimal is refused once the
 * operand is otherwise right (see REAL_IN_TEXT).
 */
type ValidateConcat<A extends readonly unknown[], S extends Scope, T extends string[]> = {
  [I in keyof A]: Validate<
    A[I],
    S,
    "value",
    T,
    { nullable: false; scalar: "string" }
  > extends infer V
    ? [V] extends [A[I]]
      ? [S["db"], RealOf<TypeOf<A[I], S>>] extends [{ "~portable": true }, true]
        ? "✗ concat takes no real or decimal number across several targets: each dialect writes it its own way"
        : V
      : V
    : never;
};

type ValidateCoalesce<A extends readonly unknown[], S extends Scope, T extends string[], Pos> = {
  [I in keyof A]: TypeOf<A[I], S> extends Value<infer V, boolean, boolean, never>
    ? [KnownScalar<A, S>] extends [never]
      ? Validate<A[I], S, "value", T, Pos>
      : V extends KnownScalar<A, S> | "null" | "unknown"
        ? Validate<A[I], S, "value", T, { nullable: false; scalar: KnownScalar<A, S> }>
        : `✗ cannot mix ${KnownScalar<A, S>} and ${V} in coalesce`
    : Validate<
        A[I],
        S,
        "value",
        T,
        [KnownScalar<A, S>] extends [never] ? Pos : { nullable: false; scalar: KnownScalar<A, S> }
      >;
};

type IsNullValue<R> = R extends Value<Scalar, true, boolean, never> ? true : false;

/** The position an operand gives to a param on the other side of a comparison. */
type PositionFrom<Op, Other> =
  Other extends Value<infer V, infer N, false, infer P, infer Ts>
    ? [P] extends [never]
      ? V extends "null" | "unknown"
        ? never
        : { nullable: Op extends NullSafe ? N : false; scalar: V; ts: Ts }
      : never
    : never;

type Operand<Op, X, Other, S extends Scope, T extends string[]> = X extends null | { value: null }
  ? Op extends NullSafe
    ? X
    : "✗ comparing with null never matches in SQL, use { isNull: [...] } or { isNotDistinct: [...] }"
  : Op extends "neq"
    ? IsNullValue<TypeOf<X, S>> extends true
      ? "✗ neq on a nullable operand is unknown for NULL, those rows never match: use { isDistinct: [...] }"
      : Validate<X, S, "value", T, PositionFrom<Op, Other>, `${S["id"]}/~inline`, Comparable<Other>>
    : Validate<X, S, "value", T, PositionFrom<Op, Other>, `${S["id"]}/~inline`, Comparable<Other>>;

/** The scalars a value compares with: the other operand's, or any while that one is unknown. */
type Comparable<Other> =
  Other extends Value<infer V, boolean, boolean, unknown>
    ? V extends "null" | "unknown"
      ? Scalar
      : V
    : Scalar;

type SingleOf<R> = R extends Value<infer V, infer N, boolean, infer P> ? Value<V, N, false, P> : R;

type NullItem =
  "✗ comparing with null never matches in SQL, use { isNull: [...] } or { isNotDistinct: [...] }";

/** `in`: a value and a list, a list param, or a set of values (see validateIn in check.ts). */
type ValidateIn<
  A extends readonly unknown[],
  S extends Scope,
  T extends string[],
> = A extends readonly [infer L, infer R]
  ? R extends { param: infer M extends string }
    ? L extends { param: infer N extends string }
      ? readonly [{ param: `✗ cannot infer the type of '${N}': both operands are params` }, R]
      : readonly [
          Validate<L, S, "value", T>,
          [PositionFrom<"eq", TypeOf<L, S>>] extends [never]
            ? {
                param: `✗ cannot infer the type of '${M}': write it where a column or an operand gives it a type`;
              }
            : R,
        ]
    : readonly [
        Validate<L, S, "value", T, PositionFrom<"eq", SingleOf<TypeOf<R, S>>>>,
        R extends readonly unknown[] ? InItems<R, L, S, T> : InSet<L, R, S, T>,
      ]
  : "✗ in takes exactly two operands: a value and a list, a param or a set of values";

type InItems<R extends readonly unknown[], L, S extends Scope, T extends string[]> = {
  [I in keyof R]: InItem<R[I], L, S, T>;
};

type Compared<VL, VR> = [VL | VR] extends [VL & VR]
  ? true
  : VL extends "null" | "unknown"
    ? true
    : VR extends "null" | "unknown"
      ? true
      : `✗ cannot compare ${VL & string} with ${VR & string}`;

type InItem<X, L, S extends Scope, T extends string[]> = X extends null | { value: null }
  ? NullItem
  : [TypeOf<L, S>, TypeOf<X, S>] extends [
        Value<infer VL, boolean, false, never>,
        Value<infer VX, boolean, false, never>,
      ]
    ? Compared<VL, VX> extends infer C extends string
      ? C
      : Validate<X, S, "value", T, PositionFrom<"eq", TypeOf<L, S>>>
    : Validate<X, S, "value", T, PositionFrom<"eq", TypeOf<L, S>>>;

type InSet<L, R, S extends Scope, T extends string[]> =
  Validate<R, S, "values", T> extends infer V
    ? [V] extends [R]
      ? [TypeOf<L, S>, TypeOf<R, S>] extends [
          Value<infer VL, boolean, false, unknown>,
          Value<infer VR, boolean, true, unknown>,
        ]
        ? Compared<VL, VR> extends infer C extends string
          ? C
          : R
        : R
      : V
    : never;

type ValidateComparison<
  Op extends Comparison | NullSafe,
  A extends readonly unknown[],
  S extends Scope,
  T extends string[],
> = A extends readonly [infer L, infer R]
  ? [L, R] extends [{ param: infer N extends string }, { param: string }]
    ? readonly [{ param: `✗ cannot infer the type of '${N}': both operands are params` }, R]
    : readonly [
        Operand<Op, L, TypeOf<R, S>, S, T>,
        [TypeOf<L, S>, TypeOf<R, S>] extends [
          Value<infer VL, boolean, false, never>,
          Value<infer VR, boolean, false, never>,
        ]
          ? [VL | VR] extends [VL & VR]
            ? Operand<Op, R, TypeOf<L, S>, S, T>
            : VL extends "null" | "unknown"
              ? Operand<Op, R, TypeOf<L, S>, S, T>
              : VR extends "null" | "unknown"
                ? Operand<Op, R, TypeOf<L, S>, S, T>
                : `✗ cannot compare ${VL} with ${VR}`
          : Operand<Op, R, TypeOf<L, S>, S, T>,
      ]
  : `✗ ${Op} takes exactly two operands`;

// ---------------------------------------------------------------------------
// Results

export type ResultOfField<X, S extends Scope, Id extends string> = X extends ReadNode
  ? NodeScope<X, S, Id> extends Rows<infer Inner extends Scope, infer M, infer N>
    ? M extends true
      ? NonEmptyIfFails<X, RowOf<X, Inner>>
      : RowOf<X, Inner> | (N extends true ? null : never)
    : never
  : TypeOf<X, S> extends Value<infer V, infer N, infer M, unknown, infer Ts>
    ? (unknown extends Ts ? TsOf<V> : Ts) | (N extends true ? null : never) extends infer Item
      ? M extends true
        ? Item[]
        : Item
      : never
    : never;

/** Rows that `onMissing: "fail"` keeps from being empty: the run fails rather than give none. */
export type NonEmptyIfFails<X, Row> = X extends { onMissing: "fail" } ? [Row, ...Row[]] : Row[];

export type RowOf<X, Inner extends Scope> = X extends { select: infer Sel }
  ? { -readonly [K in keyof Sel]: ResultOfField<Sel[K], Inner, AliasId<Inner, K & string>> }
  : Record<never, never>;

export type SelectResult<Sel, S extends Scope> = {
  -readonly [K in keyof Sel]: ResultOfField<Sel[K], S, AliasId<S, K & string>>;
};

export type ValidateQuery<DB extends GraphSchema, Q> = ValidateFields<Q, QueryScope<DB, Q>>;

export type QueryResult<DB extends GraphSchema, Q> = SelectResult<Q, QueryScope<DB, Q>>;

// ---------------------------------------------------------------------------
// Union to tuple, for messages that list keys.

type UnionToIntersection<U> = (U extends unknown ? (arg: U) => void : never) extends (
  arg: infer I,
) => void
  ? I
  : never;
type LastOf<U> =
  UnionToIntersection<U extends unknown ? () => U : never> extends () => infer R ? R : never;
type UnionToTuple<U, Last = LastOf<U>> = [U] extends [never]
  ? []
  : [...UnionToTuple<Exclude<U, Last>>, Last];
