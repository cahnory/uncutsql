// Fragment types: a `select`, a `where`, the `values` of a create or the `set` of an update, written
// apart from the definition that uses it and checked where it is written, with `satisfies`:
//
//   const userFields = { id: "id", name: "first_name" } as const satisfies SelectOf<typeof db, "users">;
//
// These types are fixed in advance, not computed from the fragment written: they check what the
// table alone decides (columns, relations, paths, the scalar types of operands, nested nodes, the
// columns a write may or must take), not what depends on the definition around the fragment or on
// its other keys (grouping, keys for paging, params used twice, NULL in a NOT NULL column). The
// definition that uses the fragment checks it again, completely. A path is enumerated up to `Depth`
// relations: longer paths are refused here and accepted by the definition.
import type { GraphRelation, GraphSchema } from "../schema.ts";
import type { MutationParams, QueryParams } from "./params.ts";
import type { ColumnTs, QueryResult, ScalarOfColumn, StringKey, TsOf } from "./read.ts";

type Schema = { readonly schema: GraphSchema };

/** The tables of a database, by name: `TableName<typeof db>`. */
export type TableName<D extends Schema> = StringKey<D["schema"]["tables"]>;

// ---------------------------------------------------------------------------
// The schema, as the fragments read it

type Kind = "binary" | "boolean" | "json" | "number" | "string";

/** The relations a path may cross, one element per relation. */
type Depth = [0, 0];

type Columns<DB extends GraphSchema, T extends string> = DB["tables"][T]["columns"];
type Relations<DB extends GraphSchema, T extends string> = DB["tables"][T]["relations"];
type RelationNames<DB extends GraphSchema, T extends string> = StringKey<Relations<DB, T>>;
type Target<DB extends GraphSchema, T extends string, R extends string> = Relations<
  DB,
  T
>[R]["table"] &
  string;
type KindOf<DB extends GraphSchema, T extends string, C extends string> = ScalarOfColumn<
  Columns<DB, T>[C]["type"]
>;

/**
 * A row the paths start from: its table, the table of the row above it, whether it is grouped, and
 * whether it is open: a row read from a source, whose columns are the fields of the source's
 * `select`. Those are not known here, so any path is accepted on it.
 */
type Ctx = { db: GraphSchema; grouped: boolean; open: boolean; parent: string; table: string };
type CtxOf<
  DB extends GraphSchema,
  T extends string,
  P extends string,
  G extends boolean,
  O extends boolean = false,
> = { db: DB; grouped: G; open: O; parent: P; table: T };

// ---------------------------------------------------------------------------
// Paths

/**
 * The paths from a row of `T` to a column of kind `K`. `Crossed`: whether a `many` relation was
 * crossed so far; `Many`: whether the path wanted gives a set (it crosses one) or a single value.
 */
type Path<
  DB extends GraphSchema,
  T extends string,
  K extends Kind,
  D extends unknown[],
  Crossed extends boolean,
  Many extends boolean,
> =
  | (Crossed extends Many
      ? {
          [C in StringKey<Columns<DB, T>>]: KindOf<DB, T, C> extends K ? C : never;
        }[StringKey<Columns<DB, T>>]
      : never)
  | (D extends [unknown, ...infer Rest extends unknown[]]
      ? {
          [R in RelationNames<DB, T>]: Relations<DB, T>[R]["cardinality"] extends "many"
            ? Many extends true
              ? `${R}/${Path<DB, Target<DB, T, R>, K, Rest, true, Many>}`
              : never
            : `${R}/${Path<DB, Target<DB, T, R>, K, Rest, Crossed, Many>}`;
        }[RelationNames<DB, T>]
      : never);

/** The paths from a row of `T` to a set of rows: they cross a `many` relation. */
type RowsPath<
  DB extends GraphSchema,
  T extends string,
  D extends unknown[],
  Crossed extends boolean,
> = D extends [unknown, ...infer Rest extends unknown[]]
  ? {
      [R in RelationNames<DB, T>]: Relations<DB, T>[R]["cardinality"] extends "many"
        ? R | `${R}/${RowsPath<DB, Target<DB, T, R>, Rest, true>}`
        :
            | (Crossed extends true ? R : never)
            | `${R}/${RowsPath<DB, Target<DB, T, R>, Rest, Crossed>}`;
    }[RelationNames<DB, T>]
  : never;

type Tables<DB extends GraphSchema> = StringKey<DB["tables"]>;

/** A table read from the root: `/posts`, and the values under it. */
type RootPath<DB extends GraphSchema, K extends Kind> = {
  [T in Tables<DB>]: `/${T}/${Path<DB, T, K, [0], true, boolean>}`;
}[Tables<DB>];

/** A field of the node's own select: its name is not known here. */
type Alias = `$${string}`;

/** The paths through `..`, when there is a row above: `keyof never` would accept any path. */
type Up<C extends Ctx, P> = [C["parent"]] extends [never] ? never : P;

/** A single value of kind `K`, read by a path from the row or the row above it. */
type ValuePath<C extends Ctx, K extends Kind> = C["open"] extends true
  ? string
  :
      | Path<C["db"], C["table"], K, Depth, false, false>
      | `./${Path<C["db"], C["table"], K, Depth, false, false>}`
      | Up<C, `../${Path<C["db"], C["parent"], K, Depth, false, false>}`>
      | Alias;

/** A set of values of kind `K`: in a grouped node, a column is the set of its group's values. */
type SetPath<C extends Ctx, K extends Kind> = C["open"] extends true
  ? string
  :
      | Path<C["db"], C["table"], K, Depth, false, true>
      | Up<C, `../${Path<C["db"], C["parent"], K, Depth, false, true>}`>
      | RootPath<C["db"], K>
      | Alias
      | (C["grouped"] extends true ? ValuePath<C, K> : never);

/** A set of rows. */
type Rows<C extends Ctx> =
  | (C["open"] extends true ? string : RowsPath<C["db"], C["table"], Depth, false>)
  | `/${Tables<C["db"]>}`
  | Alias
  | Node<C>
  | (C["grouped"] extends true ? "." : never);

// ---------------------------------------------------------------------------
// Values and expressions

type Param = { readonly param: string };

/** A value of kind `K`. */
type Operand<C extends Ctx, K extends Kind> =
  | ValuePath<C, K>
  | Param
  | { readonly value: TsOf<K> }
  | (K extends "number" ? number : K extends "boolean" ? boolean : never)
  | Expression<C, K>;

type AnyOperand<C extends Ctx> = Operand<C, Kind>;

type List<X> = readonly [X, X, ...X[]];

/** Two operands of the same kind. */
type Pair<C extends Ctx> = { [K in Kind]: readonly [Operand<C, K>, Operand<C, K>] }[Kind];

/** `in`: a value and a set of the same kind. */
type Membership<C extends Ctx> = {
  [K in Kind]: readonly [Operand<C, K>, SetPath<C, K> | Param | readonly Operand<C, K>[]];
}[Kind];

// Each operator is written out: an object type defers its properties, where a mapped type over the
// operators would resolve them, and `Pair` with them, while `Pair` is being resolved.
type Expression<C extends Ctx, K extends Kind> =
  | { readonly coalesce: List<Operand<C, K>> }
  | { readonly required: readonly [Operand<C, K>] }
  | { readonly max: SetPath<C, K> }
  | { readonly min: SetPath<C, K> }
  | (K extends "number" ? NumberExpression<C> : never)
  | (K extends "string" ? { readonly concat: readonly AnyOperand<C>[] } : never)
  | (K extends "boolean" ? BooleanExpression<C> : never);

type NumberExpression<C extends Ctx> =
  | { readonly add: List<Operand<C, "number">> }
  | { readonly avg: SetPath<C, "number"> }
  | { readonly avgDistinct: SetPath<C, "number"> }
  | { readonly count: Rows<C> | SetPath<C, Kind> }
  | { readonly countDistinct: SetPath<C, Kind> }
  | { readonly div: List<Operand<C, "number">> }
  | { readonly mul: List<Operand<C, "number">> }
  | { readonly sub: List<Operand<C, "number">> }
  | { readonly sum: SetPath<C, "number"> }
  | { readonly sumDistinct: SetPath<C, "number"> };

type Texts<C extends Ctx> = readonly [Operand<C, "string">, Operand<C, "string">];

type BooleanExpression<C extends Ctx> =
  | { readonly and: readonly Operand<C, "boolean">[] }
  | { readonly contains: Texts<C> }
  | { readonly endsWith: Texts<C> }
  | { readonly eq: Pair<C> }
  | { readonly exists: Rows<C> | SetPath<C, Kind> }
  | { readonly gt: Pair<C> }
  | { readonly gte: Pair<C> }
  | { readonly in: Membership<C> }
  | { readonly isDistinct: Pair<C> }
  | { readonly isNotDistinct: Pair<C> }
  | { readonly isNull: readonly [AnyOperand<C>] }
  | { readonly lt: Pair<C> }
  | { readonly lte: Pair<C> }
  | { readonly neq: Pair<C> }
  | { readonly not: readonly [Operand<C, "boolean">] }
  | { readonly or: readonly Operand<C, "boolean">[] }
  | { readonly startsWith: Texts<C> };

// ---------------------------------------------------------------------------
// Nodes

type Bound = number | Param;
type Order<C extends Ctx> = { readonly asc: AnyOperand<C> } | { readonly desc: AnyOperand<C> };

type NodeKeys<C extends Ctx> = {
  readonly after?: readonly AnyOperand<C>[];
  readonly limit?: Bound;
  readonly lock?: "keyShare" | "noKeyUpdate" | "share" | "update";
  readonly offset?: Bound;
  readonly onLocked?: "fail" | "skip" | "wait";
  readonly onMissing?: "fail";
  readonly orderBy?: Order<C> | readonly Order<C>[];
  readonly select?: Fields<C>;
  readonly where?: Operand<C, "boolean">;
};

/** A node reading rows of `T` under a row of `P`, from `From`, grouped or not. */
type NodeFrom<DB extends GraphSchema, T extends string, P extends string, From extends string> =
  | ({ readonly from: From; readonly groupBy?: undefined } & NodeKeys<CtxOf<DB, T, P, false>>)
  | ({
      readonly from: From;
      readonly groupBy: readonly [
        ValuePath<CtxOf<DB, T, P, false>, Kind>,
        ...ValuePath<CtxOf<DB, T, P, false>, Kind>[],
      ];
      readonly having?: Operand<CtxOf<DB, T, P, true>, "boolean">;
    } & NodeKeys<CtxOf<DB, T, P, true>>);

/**
 * The keys of a node reading open rows: from a source (a node in `from`), or through a relation of
 * a row read from one, which keeps the relations of its table that it copies. `from` is written by
 * each node type, in an object type: passed as an argument, `Node` would reference itself.
 */
type OpenNode<DB extends GraphSchema, P extends string> =
  | ({ readonly groupBy?: undefined } & NodeKeys<CtxOf<DB, never, P, false, true>>)
  | ({
      readonly groupBy: readonly [string, ...string[]];
      readonly having?: Operand<CtxOf<DB, never, P, true, true>, "boolean">;
    } & NodeKeys<CtxOf<DB, never, P, true, true>>);

/** The nodes a row reads: through its relations, from a table, or from a source. */
type Node<C extends Ctx> =
  | (C["open"] extends true
      ? { readonly from: string } & OpenNode<C["db"], never>
      : {
          [R in RelationNames<C["db"], C["table"]>]: NodeFrom<
            C["db"],
            Target<C["db"], C["table"], R>,
            C["table"],
            R | `./${R}`
          >;
        }[RelationNames<C["db"], C["table"]>])
  | { [T in Tables<C["db"]>]: NodeFrom<C["db"], T, C["table"], `/${T}`> }[Tables<C["db"]>]
  | ({ readonly from: Node<C> } & OpenNode<C["db"], C["table"]>);

type Fields<C extends Ctx> = {
  readonly [field: string]: AnyOperand<C> | Node<C> | SetPath<C, Kind>;
};

// ---------------------------------------------------------------------------
// Writes

type Relation<DB extends GraphSchema, T extends string, R extends string> = Relations<DB, T>[R];

/** The columns of `T` a relation fills: the target side of its pairs. */
type FilledBy<Rel extends GraphRelation> = Rel["on"][number][1];

/** The foreign key columns of `T` a `one` relation it holds may fill, by its own create or connect. */
type HeldKeys<DB extends GraphSchema, T extends string> = {
  [R in RelationNames<DB, T>]: Relation<DB, T, R> extends {
    cardinality: "one";
    foreignKey: "local";
  }
    ? Relation<DB, T, R>["on"][number][0]
    : never;
}[RelationNames<DB, T>];

type ColumnWrite<DB extends GraphSchema, T extends string, P extends string, Col extends string> =
  | Operand<CtxOf<DB, T, P, false>, KindOf<DB, T, Col>>
  | (Columns<DB, T>[Col]["nullable"] extends true ? null : never);

type ConflictOf<DB extends GraphSchema, T extends string, P extends string> = {
  readonly on?: readonly StringKey<Columns<DB, T>>[];
  readonly set?:
    | "nothing"
    | {
        readonly [Col in StringKey<Columns<DB, T>>]?:
          | ColumnWrite<DB, T, P, Col>
          | `~new/${Path<DB, T, KindOf<DB, T, Col>, [], false, false>}`;
      };
  readonly where?: Operand<CtxOf<DB, T, P, false>, "boolean">;
};

type Connect<DB extends GraphSchema, U extends string, T extends string, Rel> = {
  readonly onMissing?: Rel extends { cardinality: "one"; foreignKey: "local" }
    ? "fail" | { readonly create: Row<DB, U, T, never> }
    : never;
  readonly where: Operand<CtxOf<DB, U, T, false>, "boolean">;
};

/** The rows a create writes through a relation: one through a `one` relation, a list otherwise. */
type Created<
  DB extends GraphSchema,
  U extends string,
  T extends string,
  Rel extends GraphRelation,
> = Rel["cardinality"] extends "many"
  ? readonly Row<DB, U, T, FilledBy<Rel>>[]
  : Row<DB, U, T, Rel["foreignKey"] extends "target" ? FilledBy<Rel> : never>;

type CreateThrough<DB extends GraphSchema, T extends string, R extends string> = {
  readonly connect?: Connect<DB, Target<DB, T, R>, T, Relation<DB, T, R>>;
  readonly create?: Created<DB, Target<DB, T, R>, T, Relation<DB, T, R>>;
  readonly onConflict?: ConflictOf<DB, Target<DB, T, R>, T>;
};

type UpdateThrough<DB extends GraphSchema, T extends string, R extends string> = CreateThrough<
  DB,
  T,
  R
> & {
  readonly delete?: { readonly where?: Operand<CtxOf<DB, Target<DB, T, R>, T, false>, "boolean"> };
  readonly disconnect?: {
    readonly where?: Operand<CtxOf<DB, Target<DB, T, R>, T, false>, "boolean">;
  };
  readonly update?: {
    readonly set: SetRow<DB, Target<DB, T, R>, T>;
    readonly where?: Operand<CtxOf<DB, Target<DB, T, R>, T, false>, "boolean">;
  };
};

type Insert<DB extends GraphSchema, T extends string, Col extends string> = Columns<
  DB,
  T
>[Col]["insert"];

/**
 * A row created in `T` under a row of `P`: the columns an insert must write, those it may, the
 * writes through its relations. `Filled`: the columns the relation it is created through fills.
 */
type Row<DB extends GraphSchema, T extends string, P extends string, Filled> = {
  readonly [
    Col in StringKey<Columns<DB, T>> as Insert<DB, T, Col> extends "required"
      ? Col extends Filled | HeldKeys<DB, T>
        ? never
        : Col
      : never
  ]: ColumnWrite<DB, T, P, Col>;
} & {
  readonly [
    Col in StringKey<Columns<DB, T>> as Insert<DB, T, Col> extends "forbidden"
      ? never
      : Col extends Filled
        ? never
        : Insert<DB, T, Col> extends "required"
          ? Col extends HeldKeys<DB, T>
            ? Col
            : never
          : Col
  ]?: ColumnWrite<DB, T, P, Col>;
} & { readonly [R in RelationNames<DB, T>]?: CreateThrough<DB, T, R> };

/**
 * A row created in `T` for each row of a source (`create` with `from`): its values read the
 * source's fields, and it has no nested rows.
 */
type SourceRow<DB extends GraphSchema, T extends string> = {
  readonly [
    Col in StringKey<Columns<DB, T>> as Insert<DB, T, Col> extends "required" ? Col : never
  ]: SourceWrite<DB, T, Col>;
} & {
  readonly [
    Col in StringKey<Columns<DB, T>> as Insert<DB, T, Col> extends "optional" ? Col : never
  ]?: SourceWrite<DB, T, Col>;
};

type SourceWrite<DB extends GraphSchema, T extends string, Col extends string> =
  | Operand<CtxOf<DB, never, never, false, true>, KindOf<DB, T, Col>>
  | (Columns<DB, T>[Col]["nullable"] extends true ? null : never);

/** The `set` of an update of `T` under a row of `P`. */
type SetRow<DB extends GraphSchema, T extends string, P extends string> = {
  readonly [
    Col in StringKey<Columns<DB, T>> as Columns<DB, T>[Col]["update"] extends true ? Col : never
  ]?: ColumnWrite<DB, T, P, Col>;
} & { readonly [R in RelationNames<DB, T>]?: UpdateThrough<DB, T, R> };

// ---------------------------------------------------------------------------
// The fragments

/**
 * The `select` of a node on `T`: `SelectOf<typeof db, "users">`. `Parent`: the table of the row the
 * node is read under, for `..`.
 */
export type SelectOf<
  D extends Schema,
  T extends TableName<D>,
  Parent extends TableName<D> = never,
> = Fields<CtxOf<D["schema"], T, Parent, false>>;

/** A `where` on the rows of `T`: `WhereOf<typeof db, "posts">`. */
export type WhereOf<
  D extends Schema,
  T extends TableName<D>,
  Parent extends TableName<D> = never,
> = Operand<CtxOf<D["schema"], T, Parent, false>, "boolean">;

/** A row of the `values` of a create of `T`: `ValuesOf<typeof db, "posts">`. */
export type ValuesOf<D extends Schema, T extends TableName<D>> = Row<D["schema"], T, never, never>;

/**
 * The `values` of a create of `T` from a source (`create` and `from`): `SourceValuesOf<typeof db,
 * "readings">`. The source's fields are not known here: any path is accepted.
 */
export type SourceValuesOf<D extends Schema, T extends TableName<D>> = SourceRow<D["schema"], T>;

/** The `set` of an update of `T`: `SetOf<typeof db, "posts">`. */
export type SetOf<D extends Schema, T extends TableName<D>> = SetRow<D["schema"], T, never>;

// ---------------------------------------------------------------------------
// What a fragment gives and takes
//
// Computed from the fragment written, which must be written `as const`: through a definition that
// reads it, so that they are the row and the params the definition would have.

/** A node on `T` that reads `Keys`, under a row of `Parent` when there is one. */
type Wrapped<T extends string, Parent extends string, Keys> = [Parent] extends [never]
  ? { row: { from: T } & Keys }
  : { parent: { from: Parent; select: { row: { from: `/${T}` } & Keys } } };

type RowOfWrapped<DB extends GraphSchema, T extends string, Parent extends string, Sel> = [
  Parent,
] extends [never]
  ? ItemOf<QueryResult<DB, { row: { from: T; select: Sel } }>["row"]>
  : ItemOf<
        QueryResult<
          DB,
          { parent: { from: Parent; select: { row: { from: `/${T}`; select: Sel } } } }
        >["parent"]
      > extends { row: infer Read }
    ? ItemOf<Read>
    : never;

type ItemOf<L> = L extends readonly (infer Item)[] ? Item : never;

/**
 * The row a `select` of `T` gives: `RowOfSelect<typeof db, "users", typeof userFields>`.
 * `Parent`: the table of the row above, for `..`.
 */
export type RowOfSelect<
  D extends Schema,
  T extends TableName<D>,
  Sel,
  Parent extends TableName<D> = never,
> = RowOfWrapped<D["schema"], T, Parent, Sel>;

/**
 * A row of `T` with all its columns, as a query reads them: `RowOfTable<typeof db, "users">`. Read
 * from the columns as a path to each reads it (see ReadColumn in read.ts), not through a definition:
 * that would cost the declaration's check.
 */
export type RowOfTable<D extends Schema, T extends TableName<D>> = {
  -readonly [
    C in StringKey<Columns<D["schema"], T>> as Columns<D["schema"], T>[C] extends {
      readonly hidden: true;
    }
      ? never
      : C
  ]:
    | (unknown extends ColumnTs<D["schema"], T, C>
        ? TsOf<KindOf<D["schema"], T, C>>
        : ColumnTs<D["schema"], T, C>)
    | (Columns<D["schema"], T>[C]["nullable"] extends true ? null : never);
};

/** The params a `select` of `T` takes: `ParamsOfSelect<typeof db, "users", typeof userFields>`. */
export type ParamsOfSelect<
  D extends Schema,
  T extends TableName<D>,
  Sel,
  Parent extends TableName<D> = never,
> = QueryParams<D["schema"], Wrapped<T, Parent, { select: Sel }>>;

/** The params a `where` on `T` takes: `ParamsOfWhere<typeof db, "posts", typeof popular>`. */
export type ParamsOfWhere<
  D extends Schema,
  T extends TableName<D>,
  W,
  Parent extends TableName<D> = never,
> = QueryParams<D["schema"], Wrapped<T, Parent, { select: {}; where: W }>>;

/** The params a row of the `values` of a create of `T` takes. */
export type ParamsOfValues<D extends Schema, T extends TableName<D>, V> = MutationParams<
  D["schema"],
  { create: T; values: V }
>;

/** The params the `set` of an update of `T` takes. */
export type ParamsOfSet<D extends Schema, T extends TableName<D>, S> = MutationParams<
  D["schema"],
  { set: S; update: T }
>;
