// The write side of the types: create (with nested rows and upserts), update, delete. The twin
// of the write rules of `check.ts`.
import type { GraphSchema } from "../schema.ts";
import type {
  Aggregate,
  ConflictScope,
  CoversKey,
  CreatingScope,
  Defined,
  FixesKey,
  FromId,
  FromNode,
  FromParent,
  FromScope,
  IsUnion,
  Join,
  KeysText,
  MutationRoot,
  NoKey,
  NonEmptyIfFails,
  NoRow,
  Operator,
  OrAbsent,
  OrderColumns,
  ReadNode,
  Scope as ReadScope,
  RelatedScope,
  RowScope,
  ScalarOfColumn,
  SelectResult,
  StringKey,
  TypeName,
  TypeOf,
  Validate,
  ValidateBound,
  ValidateFields,
  ValidateNode,
  ValidateOrderBy,
  Value,
} from "./read.ts";

type Tables<DB extends GraphSchema> = DB["tables"];
type Table = GraphSchema["tables"][string];
type Column = Table["columns"][string];
type Scope = ReadScope<Column>;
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
type ValidateWrite<X, S extends ReadScope, Name extends string, C extends Column> = X extends null
  ? C["nullable"] extends true
    ? X
    : `✗ '${Name}' is NOT NULL`
  : Validate<X, S, "value", [], ColumnPosition<C>> extends infer Mirror
    ? [X] extends [Mirror]
      ? TypeOf<X, S> extends Value<infer V, infer N, false, infer P, unknown, infer Real>
        ? [P] extends [never]
          ? V extends "null" | "unknown" | ScalarOfColumn<C["type"]>
            ? [Real, C["type"]] extends [true, "integer"]
              ? `✗ '${Name}' is an integer: a number that may not be whole would be rounded or refused, each database its own way`
              : [N, C["nullable"]] extends [true, false]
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

/** The paths written anywhere in a value, its nodes included (see pathsIn in check.ts). */
type PathsIn<X> = X extends string
  ? X
  : X extends readonly unknown[]
    ? PathsIn<X[number]>
    : X extends { value: unknown } | { param: unknown } | number | boolean | null
      ? never
      : { [P in keyof X]: PathsIn<X[P]> }[keyof X];

/** The first segment of a path that starts at the row, or never (see unreachedRelation). */
type HeadOf<P extends string> = P extends `./${infer R}`
  ? HeadOf<R>
  : P extends `..${string}` | `~${string}`
    ? never
    : P extends `${infer H}/${string}`
      ? H
      : P;

/** The columns of a relation's foreign key that are not `Given`, in order. */
type Missing<On, Given> = On extends readonly [
  readonly [infer Local extends string, unknown],
  ...infer Rest,
]
  ? Local extends Given
    ? Missing<Rest, Given>
    : [`'${Local}'`, ...Missing<Rest, Given>]
  : [];

/**
 * Why a value of a row being created cannot read through a `one` relation: its foreign key is not
 * given (see unreachedRelation in check.ts), or never.
 */
type Unreached<P, T extends Table, Given> = P extends string
  ? HeadOf<P> extends infer H extends StringKey<T["relations"]>
    ? T["relations"][H] extends { cardinality: "one"; on: infer On }
      ? Missing<On, Given> extends infer M extends string[]
        ? M extends []
          ? never
          : `✗ '${P}' reaches '${H}' through ${Join<M, ", ">}: give it in values`
        : never
      : never
    : never
  : never;

/** An object of a row's values that is a row to create, not an expression (see isRow in normalize.ts). */
type IsRowLike<X> = X extends string | number | boolean | null | readonly unknown[]
  ? false
  : X extends { from: unknown }
    ? false
    : [keyof X] extends [never]
      ? true
      : true extends IsUnion<keyof X>
        ? true
        : keyof X extends Operator | Aggregate | "value" | "param"
          ? false
          : true;

/**
 * What a relation of a written row takes: the mutations of its table (see relationKeys). A row
 * being created has no related row yet: its relations only create.
 */
type RelationKey = "connect" | "create" | "delete" | "disconnect" | "onConflict" | "update";
type RowContext = "create" | "update";
type RelationKeysText<Ctx extends RowContext> = Ctx extends "create"
  ? "create, onConflict and connect"
  : "create, onConflict, update, delete, connect and disconnect";

/** An object of a relation's mutations: one of its keys at least (see isRelationWrite). */
type IsRelationWrite<X> = X extends string | number | boolean | null | readonly unknown[]
  ? false
  : [Extract<keyof X, RelationKey>] extends [never]
    ? false
    : true;

/** What a column is given that is a row, not a value (see isRowForColumn in normalize.ts). */
type IsRowForColumn<X> = X extends readonly unknown[]
  ? true
  : X extends string | number | boolean | null
    ? false
    : X extends { from: unknown }
      ? false
      : [keyof X] extends [never]
        ? true
        : IsUnion<keyof X>;

/** What is written through a key of a row that is not a value: a relation's mutations, or rows. */
type IsNested<X> = X extends readonly unknown[]
  ? true
  : IsRelationWrite<X> extends true
    ? true
    : IsRowLike<X>;

/** The relations of `Row` whose row is created first: the row holds their foreign key. */
type Referred<T extends Table, Row> = {
  [K in keyof Row]: K extends StringKey<T["relations"]>
    ? T["relations"][K] extends { cardinality: "one"; foreignKey: "local" }
      ? Row[K] extends { create: unknown } | { connect: unknown }
        ? K
        : never
      : never
    : never;
}[keyof Row];

/** The columns those relations fill, and the relation that fills each one. */
type Fills<T extends Table, Row> = T["relations"][Referred<T, Row>]["on"][number][0];
type FillerOf<T extends Table, Row, C> = {
  [K in Referred<T, Row>]: C extends T["relations"][K]["on"][number][0] ? K : never;
}[Referred<T, Row>];

/** The row of a `one` relation whose key the row holds is created first: `..` cannot read it. */
type Before<S extends Scope, K extends string> = NoRow & {
  creating: false;
  db: S["db"];
  id: `${S["id"]}/${K}/..`;
  parent: null;
  proposed: null;
  root: S["root"];
  select: null;
  table: null;
  write: "values";
};

type NestedScope<
  DB extends GraphSchema,
  S extends Scope,
  K extends string,
  R extends Relation,
> = R["foreignKey"] extends "local"
  ? CreatingScope<DB, R["table"], Before<S, K>, `${S["id"]}/${K}`>
  : CreatingScope<DB, R["table"], S, `${S["id"]}/${K}`>;

type NestedFilled<R extends Relation> = R["foreignKey"] extends "local" ? never : FilledBy<R>;

type ValidateNestedRows<
  DB extends GraphSchema,
  Rows,
  K extends string,
  R extends Relation,
  S extends Scope,
> = R["cardinality"] extends "one"
  ? Rows extends readonly unknown[]
    ? `✗ '${K}' is a 'one' relation: it takes one row, not a list`
    : ValidateRow<Rows, NestedScope<DB, S, K, R>, NestedFilled<R>>
  : Rows extends readonly unknown[]
    ? ValidateChildren<Rows, NestedScope<DB, S, K, R>, NestedFilled<R>>
    : `✗ '${K}' is a 'many' relation: it takes a list of rows`;

/** The columns of `On` a row does not give, quoted, in order. */
type NotGiven<On, Given> = On extends readonly [infer Column extends string, ...infer Rest]
  ? Column extends Given
    ? NotGiven<Rest, Given>
    : [`'${Column}'`, ...NotGiven<Rest, Given>]
  : [];

/**
 * The onConflict of a relation's row created first: when it keeps the existing row as it is, that
 * row is read back by the conflict's key, which the row must give (see takenBy in check.ts).
 */
type ValidateNestedConflict<
  DB extends GraphSchema,
  C,
  K extends string,
  R extends Relation,
  Row,
> = [R["foreignKey"], C] extends ["local", { set: "nothing" } | { where: unknown }]
  ? ValidateConflict<DB, C, R["table"]> extends infer V
    ? {
        [P in keyof V]: P extends "on"
          ? [V[P], C] extends [readonly string[], { on: infer On }]
            ? NotGiven<On, keyof Row | Fills<Tables<DB>[R["table"]], Row>> extends infer M extends
                string[]
              ? M extends []
                ? V[P]
                : `✗ the existing row of '${K}' is read back by ${Join<M, ", ">}: give it in values`
              : V[P]
            : V[P]
          : V[P];
      }
    : never
  : ValidateConflict<DB, C, R["table"]>;

/** A `one` relation given a value: it takes its foreign key's columns, or the row to create. */
type OneRelationText<K extends string, R extends Relation> = R["foreignKey"] extends "local"
  ? `✗ '${K}' is a 'one' relation: write its foreign key ${ForeignKeys<R>}, or its row as { create: {...} }`
  : `✗ '${K}' is a 'one' relation: write its row as { create: {...} }`;

/** A relation given rows or a value, where it takes `{ create }` (see relationRows). */
type RelationRowsText<K extends string, R extends Relation> = R["cardinality"] extends "one"
  ? OneRelationText<K, R>
  : `✗ '${K}' is a 'many' relation: write its rows as { create: [...] }`;

/** What is written through the relation `K`: `{ create, onConflict, update, delete }`. */
type ValidateRelationWrite<
  DB extends GraphSchema,
  X,
  K extends string,
  R extends Relation,
  S extends Scope,
  Ctx extends RowContext,
  /** It writes one row at most: `connect` has one row to give the key of. */
  One extends boolean,
> = {
  [O in keyof X]: O extends "create"
    ? X[O] extends { from: infer F; values: unknown }
      ? R["cardinality"] extends "one"
        ? `✗ '${K}' is a 'one' relation: it takes one row, not a list`
        : One extends true
          ? ValidateNestedFrom<
              X[O],
              F,
              CreatingScope<DB, R["table"], null, "">,
              FromParent<S>,
              FilledBy<R>
            >
          : "✗ a create with from takes one row to write under: an update whose where fixes a key, or a create of one row"
      : ValidateNestedRows<DB, X[O], K, R, S>
    : O extends "onConflict"
      ? X extends { create: infer Row }
        ? Row extends { from: unknown; values: unknown }
          ? R["cardinality"] extends "one"
            ? X[O]
            : ValidateFromConflict<DB, X[O], R["table"], Row["from"], FromParent<S>>
          : ValidateNestedConflict<DB, X[O], K, R, Row>
        : "✗ onConflict needs a create"
      : O extends "connect"
        ? R extends { cardinality: "one"; foreignKey: "local" }
          ? ValidateConnectOne<DB, X, X[O], K, R, S>
          : ValidateLink<
              DB,
              X[O],
              K,
              R,
              S,
              "connect",
              [KeyedForeignKey<DB, R>] extends [never]
                ? One extends true
                  ? never
                  : "✗ connect takes one row to connect to: an update whose where fixes a key, or a create of one row"
                : `✗ '${K}' cannot be connected: '${KeyedForeignKey<DB, R> & string}' is in a key of '${R["table"]}', connecting would take its rows from their row: create them instead (onConflict with set "nothing" keeps those already there)`
            >
        : [Ctx, O] extends ["update", "disconnect"]
          ? ValidateLink<
              DB,
              X[O],
              K,
              R,
              S,
              "disconnect",
              NotNullForeignKey<DB, R> extends infer Column extends string
                ? `✗ '${K}' cannot be disconnected: '${Column}' is NOT NULL, delete its rows instead`
                : never
            >
          : [Ctx, O] extends ["update", "update"]
            ? ValidateNestedUpdate<DB, X[O], K, R, S>
            : [Ctx, O] extends ["update", "delete"]
              ? ValidateNestedDelete<DB, X[O], K, R, S>
              : `✗ '${K}' takes ${RelationKeysText<Ctx>}, not '${O & string}'`;
};

/** The columns of a relation's foreign key, on its rows, that cannot be NULL. */
type NotNullForeignKey<DB extends GraphSchema, R extends Relation> = {
  [I in keyof R["on"]]: R["on"][I] extends readonly [string, infer Remote extends string]
    ? Tables<DB>[R["table"]]["columns"][Remote]["nullable"] extends true
      ? never
      : Remote
    : never;
}[number];

/**
 * The columns of a relation's foreign key, on its rows, that are in a key of its table (a link
 * table): connecting would move the rows (see keyedConnect in check.ts).
 */
type KeyedForeignKey<DB extends GraphSchema, R extends Relation> = {
  [I in keyof R["on"]]: R["on"][I] extends readonly [string, infer Remote extends string]
    ? Remote extends Tables<DB>[R["table"]]["keys"][number][number]
      ? Remote
      : never
    : never;
}[number];

/**
 * `connect` or `disconnect` of a `many` relation: `{ where }`, the rows of its table (`connect`) or
 * the related rows (`disconnect`) it keeps; `..` reads the row. `Problem`: why it cannot be.
 */
type ValidateLink<
  DB extends GraphSchema,
  L,
  K extends string,
  R extends Relation,
  S extends Scope,
  Verb extends "connect" | "disconnect",
  Problem,
> = R["cardinality"] extends "one"
  ? `✗ '${K}' is a 'one' relation: ${Verb} takes a 'many' relation`
  : [Problem] extends [never]
    ? L extends readonly unknown[] | string | number | boolean | null
      ? `✗ ${Verb} takes where`
      : {
          [P in keyof L]: P extends "where"
            ? Validate<L[P], RelatedScope<DB, S, K, R["table"], "read">, "boolean", []>
            : [Verb, P] extends ["connect", "onMissing"]
              ? "✗ onMissing takes the connect of a 'one' relation whose foreign key the row holds"
              : `✗ ${Verb} takes ${Verb extends "connect" ? "where and onMissing" : "where"}, not '${P & string}'`;
        } & ([Verb, L] extends ["connect", { where: unknown }] | ["disconnect", unknown]
          ? unknown
          : {
              where: `✗ connect needs a where: the rows of '${R["table"]}' to connect (where: true for all)`;
            })
    : Problem;

/**
 * `connect` of a `one` relation whose foreign key the row holds: `{ where, onMissing }`, the row of
 * its table `where` keeps by a key (see checkConnectOne in check.ts).
 */
type ValidateConnectOne<
  DB extends GraphSchema,
  X,
  L,
  K extends string,
  R extends Relation,
  S extends Scope,
> = X extends { create: unknown }
  ? `✗ '${K}' connects a row or creates one, not both: create it when none matches with connect: { where, onMissing: { create: {...} } }`
  : L extends readonly unknown[] | string | number | boolean | null
    ? "✗ connect takes where"
    : {
        [P in keyof L]: P extends "where"
          ? ValidateOneWhere<DB, L[P], R["table"]>
          : P extends "onMissing"
            ? ValidateOneMissing<DB, L[P], K, R, S>
            : `✗ connect takes where and onMissing, not '${P & string}'`;
      } & (L extends { where: unknown }
        ? unknown
        : { where: `✗ connect needs a where: the row of '${R["table"]}' to connect, by a key` });

type ValidateOneWhere<DB extends GraphSchema, W, T extends string> =
  Validate<W, RowScope<DB, T, null, "read">, "boolean", []> extends infer Mirror
    ? [W] extends [Mirror]
      ? FixesKey<DB["tables"][T]["keys"], W> extends true
        ? W
        : `✗ connect takes one row of '${T}': its where fixes a key (${KeysText<DB["tables"][T]["keys"]>})`
      : Mirror
    : never;

type ValidateOneMissing<
  DB extends GraphSchema,
  M,
  K extends string,
  R extends Relation,
  S extends Scope,
> = M extends "fail"
  ? M
  : M extends { create: infer Row }
    ? {
        [Q in keyof M]: Q extends "create"
          ? Row extends readonly unknown[]
            ? `✗ '${K}' is a 'one' relation: it takes one row, not a list`
            : ValidateRow<Row, NestedScope<DB, S, K, R>, never>
          : `✗ onMissing takes create, not '${Q & string}'`;
      }
    : '✗ onMissing is "fail" or { create: {...} }';

/** `update: { set, where }` of a relation: the related rows it updates, `..` their row. */
type ValidateNestedUpdate<
  DB extends GraphSchema,
  U,
  K extends string,
  R extends Relation,
  S extends Scope,
> = U extends readonly unknown[] | string | number | boolean | null
  ? "✗ update takes set and where"
  : {
      [P in keyof U]: P extends "set"
        ? WritesNothing<U[P]> extends true
          ? "✗ an update writes at least one column or relation"
          : MovedKey<
              ValidateUpdateSet<
                U[P],
                RelatedScope<DB, S, K, R["table"], "setRead">,
                RelatedScope<DB, S, K, R["table"], "set">,
                false,
                true
              >,
              U[P],
              K,
              R
            >
        : P extends "where"
          ? Validate<U[P], RelatedScope<DB, S, K, R["table"], "read">, "boolean", []>
          : `✗ update takes set and where, not '${P & string}'`;
    } & (U extends { set: unknown }
      ? unknown
      : { set: "✗ an update writes at least one column or relation" });

/**
 * The foreign key of related rows written beside writes through their own relations: they are
 * matched to their row by that key, as written (see movedKey in check.ts).
 */
type MovedKey<V, Set, K extends string, R extends Relation> = true extends {
  [P in keyof Set]: IsRelationWrite<Set[P]>;
}[keyof Set]
  ? {
      [P in keyof V]: P extends R["on"][number][1]
        ? `✗ '${P & string}' ties the rows of '${K}' to their row: an update that writes through their relations cannot write it (connect or disconnect them instead)`
        : V[P];
    }
  : V;

/** `delete: { where }` of a relation: the related rows it deletes. */
type ValidateNestedDelete<
  DB extends GraphSchema,
  D,
  K extends string,
  R extends Relation,
  S extends Scope,
> = D extends readonly unknown[] | string | number | boolean | null
  ? "✗ delete takes where"
  : {
      [P in keyof D]: P extends "where"
        ? Validate<D[P], RelatedScope<DB, S, K, R["table"], "read">, "boolean", []>
        : `✗ delete takes where, not '${P & string}'`;
    };

type ValidateRow<
  Row,
  S extends Scope,
  Filled extends string,
  /** It is the only row written: `connect` has one row to give the key of. */
  One extends boolean = false,
  /** A create with `from`: the row of its source, which the values read (see checkCreateFrom). */
  Source extends ReadScope | null = null,
> = {
  [K in keyof Row]: K extends StringKey<S["columns"]>
    ? IsRowForColumn<Row[K]> extends true
      ? Source extends ReadScope
        ? NestedFrom
        : `✗ '${K}' is a column: it takes one value, not ${Row[K] extends readonly unknown[] ? "a list" : "a row"}`
      : K extends Filled
        ? `✗ '${K}' is filled from the parent row`
        : K extends Fills<S, Row>
          ? `✗ '${K}' is filled from the row of '${FillerOf<S, Row, K> & string}'`
          : S["columns"][K]["insert"] extends "forbidden"
            ? `✗ '${K}' is generated, it cannot be written`
            : Source extends ReadScope
              ? ValidateWrite<Row[K], Source, K, S["columns"][K]>
              : Unreached<PathsIn<Row[K]>, S, keyof Row | Filled | Fills<S, Row>> extends infer U
                ? [U] extends [never]
                  ? ValidateWrite<Row[K], S, K, S["columns"][K]>
                  : U
                : never
    : K extends StringKey<S["relations"]>
      ? S["relations"][K] extends infer R extends Relation
        ? Source extends ReadScope
          ? IsNested<Row[K]> extends true
            ? NestedFrom
            : RelationRowsText<K, R>
          : IsRelationWrite<Row[K]> extends true
            ? ValidateRelationWrite<S["db"], Row[K], K, R, S, "create", One>
            : RelationRowsText<K, R>
        : never
      : IsNested<Row[K]> extends true
        ? Source extends ReadScope
          ? NestedFrom
          : `✗ unknown relation '${K & string}' of '${S["table"] & string}'`
        : `✗ unknown column '${K & string}' of '${S["table"] & string}'`;
} & {
  [K in Required<S, Row, Filled | Fills<S, Row>>]: `✗ '${K}' is NOT NULL without default`;
};

// A homomorphic mapping over a type parameter keeps a tuple a tuple.
type ValidateChildren<Rows, S extends Scope, Filled extends string> = {
  [I in keyof Rows]: ValidateRow<Rows[I], S, Filled>;
};

type ValidateSet<Set, S extends Scope> = {
  [K in keyof Set]: K extends StringKey<S["columns"]>
    ? S["columns"][K]["update"] extends false
      ? `✗ '${K}' is generated, it cannot be written`
      : ValidateWrite<Set[K], S, K, S["columns"][K]>
    : K extends StringKey<S["relations"]>
      ? `✗ '${K}' is a relation: an update writes columns`
      : `✗ unknown column '${K & string}' of '${S["table"] & string}'`;
};

/** The message of a relation of an update's `set` that creates no row through it. */
type UpdateRelationText<K extends string, R extends Relation> = R["foreignKey"] extends "local"
  ? `✗ '${K}' gives its key to the updated row: write its foreign key ${ForeignKeys<R>}`
  : RelationRowsText<K, R>;

/**
 * The `set` of an update: its columns, and the rows created through the relations that take the
 * updated row's key (`..` reads the updated row).
 */
type ValidateUpdateSet<
  Set,
  S extends Scope,
  /** What the rows written through its relations read with `..`. */
  C extends Scope = S,
  /** It writes one row at most: `connect` has one row to give the key of. */
  One extends boolean = false,
  /** The mutation writes through relations: what its columns read through one is written last. */
  Late extends boolean = false,
  /** The root update: its `one` relations whose foreign key it holds take connect or create. */
  Root extends boolean = false,
> = {
  [K in keyof Set]: K extends StringKey<S["columns"]>
    ? [Root, K] extends [true, Fills<S, Set>]
      ? `✗ '${K}' is filled from the row of '${FillerOf<S, Set, K> & string}'`
      : IsRowForColumn<Set[K]> extends true
        ? `✗ '${K}' is a column: it takes one value, not ${Set[K] extends readonly unknown[] ? "a list" : "a row"}`
        : S["columns"][K]["update"] extends false
          ? `✗ '${K}' is generated, it cannot be written`
          : [Late, ReadsRelation<Set[K]>] extends [true, true]
            ? LastIssue<
                Set[K],
                K,
                S["table"] & string,
                S,
                FirstColumns<Set, S> | (Root extends true ? Fills<S, Set> : never)
              > extends infer Issue
              ? [Issue] extends [never]
                ? ValidateWrite<Set[K], S, K, S["columns"][K]>
                : Issue
              : never
            : ValidateWrite<Set[K], S, K, S["columns"][K]>
    : K extends StringKey<S["relations"]>
      ? S["relations"][K] extends infer R extends Relation
        ? R["foreignKey"] extends "local"
          ? [Root, IsRelationWrite<Set[K]>] extends [true, true]
            ? [Exclude<keyof Set[K], "connect" | "create" | "onConflict">] extends [never]
              ? ValidateRelationWrite<S["db"], Set[K], K, R, C, "create", One>
              : UpdateRelationText<K, R>
            : UpdateRelationText<K, R>
          : IsRelationWrite<Set[K]> extends true
            ? ValidateRelationWrite<S["db"], Set[K], K, R, C, "update", One>
            : UpdateRelationText<K, R>
        : never
      : IsNested<Set[K]> extends true
        ? `✗ unknown relation '${K & string}' of '${S["table"] & string}'`
        : `✗ unknown column '${K & string}' of '${S["table"] & string}'`;
};

/** A path through a relation: a `/` past the `.` and `..` it starts with (see relationPath). */
type RelationPath<P extends string> = P extends `./${infer R}` | `../${infer R}`
  ? RelationPath<R>
  : P extends `${string}/${string}`
    ? true
    : false;

/** Whether a value reads through a relation, from its syntax (see readsRelation in check.ts). */
type ReadsRelation<X> = X extends string
  ? RelationPath<X>
  : X extends readonly unknown[]
    ? true extends ReadsRelation<X[number]>
      ? true
      : false
    : X extends { value: unknown } | { param: unknown } | number | boolean | null
      ? false
      : [Extract<keyof X, Aggregate | "from">] extends [never]
        ? true extends { [P in keyof X]: ReadsRelation<X[P]> }[keyof X]
          ? true
          : false
        : true;

/** Whether a value reads `..`, its nodes included (see pathsIn in check.ts). */
type ReadsAbove<X> = X extends string
  ? X extends ".." | `../${string}`
    ? true
    : false
  : X extends readonly unknown[]
    ? true extends ReadsAbove<X[number]>
      ? true
      : false
    : X extends { value: unknown } | { param: unknown } | number | boolean | null
      ? false
      : true extends { [P in keyof X]: ReadsAbove<X[P]> }[keyof X]
        ? true
        : false;

/** Whether a value reads one of `Columns` of its row, outside its nodes (see ownColumns). */
type ReadsOwn<X, Columns extends string> = X extends string
  ? (X extends `./${infer R}` ? R : X) extends Columns
    ? true
    : false
  : X extends readonly unknown[]
    ? true extends ReadsOwn<X[number], Columns>
      ? true
      : false
    : X extends
          | { value: unknown }
          | { param: unknown }
          | { from: unknown }
          | number
          | boolean
          | null
      ? false
      : true extends { [P in keyof X]: ReadsOwn<X[P], Columns> }[keyof X]
        ? true
        : false;

/** The columns of a `set` its row's first statement writes: those that read no relation. */
type FirstColumns<Set, T extends Table> = {
  [K in keyof Set]: K extends StringKey<T["columns"]>
    ? ReadsRelation<Set[K]> extends true
      ? never
      : K
    : never;
}[keyof Set];

/** Why a column written last cannot be (see lastIssue in check.ts), or nothing. */
type LastIssue<
  X,
  K extends string,
  TName extends string,
  T extends Table,
  Written extends string,
> = T["keys"] extends readonly []
  ? `✗ '${K}' reads through a relation, so it is written last, after the writes through relations, by the row's key: '${TName}' has none`
  : ReadsAbove<X> extends true
    ? `✗ '${K}' reads through a relation, so it is written last, after the writes through relations: it cannot read '..' in v1`
    : ReadsOwn<X, Written> extends true
      ? `✗ '${K}' reads through a relation, so it is written last, after the writes through relations: it cannot read a column this set writes, it would read it as written`
      : never;

/**
 * Whether a `set` writes through relations: its columns that read through one are then written
 * last (see LastIssue).
 */
type WritesRelations<Set, T extends Table> = true extends {
  [P in keyof Set]: P extends StringKey<T["relations"]>
    ? T["relations"][P] extends { foreignKey: "local" }
      ? false
      : IsRelationWrite<Set[P]>
    : IsRelationWrite<Set[P]>;
}[keyof Set]
  ? true
  : false;

/**
 * Whether a `set` writes nothing: no column and no relation. An update may write through its
 * relations only: its rows are then read, not updated.
 */
type WritesNothing<Set> = [keyof Set] extends [never] ? true : false;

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
            : ValidateSet<C[K], ConflictScope<DB, TName>>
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
    ? ValidateFields<Sel, RowScope<DB, TName, Sel, "written">>
    : ValidateFields<Sel, RowScope<DB, TName, Sel, W>>;

// `where` in the keys, optional or not: while a definition is completed, M is the constraint, whose
// `where` is optional, and a message here would make the editor offer the methods of String.
type WhereRequired<M, Verb extends string, TName extends string> = "where" extends keyof M
  ? unknown
  : {
      where: `✗ ${Verb} without where changes every row of '${TName}': write where: true if that is the intent`;
    };

type ValidateValues<DB extends GraphSchema, V, TName extends string> = V extends readonly unknown[]
  ? ValidateChildren<V, CreatingScope<DB, TName, null, "">, never>
  : ValidateRow<V, CreatingScope<DB, TName, null, "">, never, true>;

/** A create with `from` writes one row per row of its source (see checkCreateFrom in check.ts). */
type ListFrom = "✗ a create with from writes one row per row of its source: values is one object";
type NestedFrom =
  "✗ a create with from writes no nested rows: each would need the key of each created row (write them in another mutation)";
type ConflictFrom =
  '✗ onConflict of a create with from is set: "nothing": a row of the source may meet the same key twice';
/** A node without select as `from` is a source: it writes no row missing from it, and locks none. */
type FromOnMissing =
  "✗ onMissing takes a node selected at the query's root, not the source of a create";
type FromLock = "✗ a create with from locks no row: lock the rows in a query first";

/** `values` of a create with `from`: one object, read in the row of its source. */
type ValidateFromValues<
  V,
  F,
  Target extends Scope,
  Parent extends ReadScope,
  Filled extends string = never,
> = V extends readonly unknown[]
  ? ListFrom
  : FromScope<F, Parent> extends infer Source extends ReadScope
    ? [Source] extends [never]
      ? V
      : ValidateRow<V, Target, Filled, true, Source>
    : V;

type ValidateNestedFrom<C, F, Target extends Scope, Parent extends Scope, Filled extends string> = {
  [K in keyof C]: K extends "from"
    ? ValidateFrom<F, Parent>
    : K extends "values"
      ? ValidateFromValues<C[K], F, Target, Parent, Filled>
      : K extends "create"
        ? C[K]
        : `✗ create takes from and values, not '${K & string}'`;
};

type ConflictKeyless =
  "✗ onConflict needs a source with a key: which of its duplicate rows is written would depend on the database";

/** `onConflict` of a create with `from`: `set: "nothing"` only (the `where` is not read then). */
type ValidateFromConflict<
  DB extends GraphSchema,
  C,
  TName extends string,
  F,
  Parent extends ReadScope,
> = {
  [K in keyof C]: K extends "on"
    ? FromScope<F, Parent> extends infer Source extends ReadScope
      ? [Source] extends [never]
        ? ValidateConflict<DB, C, TName>[K]
        : NoKey<Source> extends true
          ? ConflictKeyless
          : ValidateConflict<DB, C, TName>[K]
      : ValidateConflict<DB, C, TName>[K]
    : K extends "set"
      ? C[K] extends "nothing"
        ? C[K]
        : ConflictFrom
      : K extends "where"
        ? C extends { set: "nothing" }
          ? '✗ onConflict.where decides whether the existing row is updated: it needs a set, not "nothing"'
          : C[K]
        : ValidateConflict<DB, C, TName>[K];
};

/** `from` of a create: a path or a node (see fromNode in check.ts). */
type ValidateFrom<F, Parent extends ReadScope> =
  FromNode<F> extends infer N extends ReadNode
    ? ValidateNode<N, Parent, "field", [], FromId> extends infer V
      ? F extends string | { select: unknown }
        ? V extends { from: infer W }
          ? W
          : never
        : {
            [K in keyof V]: K extends "onMissing"
              ? FromOnMissing
              : K extends "lock"
                ? FromLock
                : V[K];
          }
      : never
    : never;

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
    : K extends "where"
      ? Verb extends "create"
        ? `✗ create takes values, onConflict and select, not 'where'`
        : // A where that may be absent would write every row: written undefined, it is missing.
          undefined extends M[K]
          ? `✗ ${Verb} without where changes every row of '${TName}': write where: true if that is the intent`
          : Validate<M[K], RowScope<DB, TName, null, "read">, "boolean", []>
      : [Verb, K] extends ["update" | "delete", "limit"]
        ? OrAbsent<M[K], ValidateMutationLimit<DB, Defined<M>, TName>>
        : [Verb, K] extends ["update" | "delete", "orderBy"]
          ? OrAbsent<
              M[K],
              M extends { limit: unknown }
                ? ValidateOrderBy<Exclude<M[K], undefined>, RowScope<DB, TName, null, "read">, []>
                : // On each item: a list given a string would be reported item by item, unread.
                  {
                    [
                      I in keyof Exclude<M[K], undefined>
                    ]: "✗ orderBy orders the rows a limit keeps: it needs a limit";
                  }
            >
          : OrAbsent<
              M[K],
              VerbKey<
                DB,
                Exclude<M[K], undefined>,
                K,
                Verb,
                TName,
                M extends { where: infer W } ? FixesKey<DB["tables"][TName]["keys"], W> : false,
                M extends { from: infer F } ? F : never
              >
            >;
};

/**
 * `limit` of an update or a delete: the first rows in an `orderBy` that covers a key, so the rows
 * written are the same on every database and at every run (see checkLimit in check.ts).
 */
type ValidateMutationLimit<
  DB extends GraphSchema,
  M,
  TName extends string,
> = DB["tables"][TName]["keys"] extends infer Keys extends readonly (readonly string[])[]
  ? Keys extends readonly []
    ? `✗ '${TName}' has no key: limit needs one to write rows in a stable order`
    : true extends CoversKey<
          Keys,
          OrderColumns<M extends { orderBy: infer O extends readonly unknown[] } ? O : []>
        >[number]
      ? ValidateBound<M["limit" & keyof M], "limit">
      : `✗ limit needs an orderBy that covers a key of '${TName}' (${KeysText<Keys>}): rows with equal sort keys would make the rows written depend on the database`
  : never;

/** The mirror of a key of a mutation other than its verb and its where, `undefined` taken out. */
type VerbKey<
  DB extends GraphSchema,
  V,
  K,
  Verb extends "create" | "delete" | "update",
  TName extends string,
  /** Its where fixes a key: `connect` has one row to give the key of. */
  One extends boolean,
  /** The `from` of a create, or never. */
  F = never,
> = K extends "select"
  ? ValidateSelect<DB, V, TName, Verb extends "delete" ? "returning" : "read">
  : [Verb, K] extends ["create", "from"]
    ? ValidateFrom<V, MutationRoot<DB>>
    : [Verb, K] extends ["create", "values"]
      ? [F] extends [never]
        ? ValidateValues<DB, V, TName>
        : ValidateFromValues<V, F, CreatingScope<DB, TName, null, "">, MutationRoot<DB>>
      : [Verb, K] extends ["create", "onConflict"]
        ? [F] extends [never]
          ? ValidateConflict<DB, V, TName>
          : ValidateFromConflict<DB, V, TName, F, MutationRoot<DB>>
        : [Verb, K] extends ["update", "set"]
          ? WritesNothing<V> extends true
            ? "✗ an update writes at least one column or relation"
            : ValidateUpdateSet<
                V,
                RowScope<DB, TName, null, "setRead">,
                RowScope<DB, TName, null, "set">,
                One,
                WritesRelations<V, Tables<DB>[TName]>,
                true
              >
          : [Verb, K] extends ["update" | "delete", "onMissing"]
            ? V extends "fail"
              ? V
              : '✗ onMissing is "fail"'
            : `✗ ${Verb} takes ${Verb extends "create" ? "values, onConflict and select" : Verb extends "update" ? "set, where, orderBy, limit, select and onMissing" : "where, orderBy, limit, select and onMissing"}, not '${K & string}'`;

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
        (M extends { set: unknown }
          ? unknown
          : { set: "✗ an update writes at least one column or relation" })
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

/**
 * An update or a delete whose `where` fixes a key writes at most one row: `Row | null`, or `Row`
 * when `onMissing: "fail"` fails the run rather than give no row (a list is then non-empty).
 */
type RowsOrRow<DB extends GraphSchema, M, TName extends string, Row> = M extends {
  where: infer W;
}
  ? FixesKey<DB["tables"][TName]["keys"], W> extends true
    ? Row | (M extends { onMissing: "fail" } ? never : null)
    : NonEmptyIfFails<M, Row>
  : NonEmptyIfFails<M, Row>;

/**
 * Without `select`: the number of rows written. A create of one row gives that row (or null when
 * `set: "nothing"` met a conflict, or `where` kept the existing row as it was), a list gives a list; update and delete give a list, or one row or
 * null when their `where` fixes a key.
 */
export type MutationResult<DB extends GraphSchema, M> =
  | (M extends { select: infer Sel }
      ? undefined extends Sel
        ? WriteCounts<Defined<M>>
        : never
      : never)
  | ResultOfWrite<DB, Defined<M>>;

/**
 * Without `select`: the rows written, or, when it writes through relations, `{ count, set }` /
 * `{ count, values }` with the rows each operation wrote where the definition writes it (see
 * Counts in execute.ts).
 */
type WriteCounts<M> = M extends { create: string; from: unknown }
  ? number
  : M extends { set: infer Set; update: string }
    ? Counted<Set, "set">
    : M extends { create: string; values: infer V }
      ? Counted<RowsOf<V>, "values">
      : number;

type RowsOf<V> = V extends readonly (infer R)[] ? R : V;
/** The keys of any member of a union (`keyof` of a union keeps the common ones only). */
type AllKeys<U> = U extends unknown ? keyof U : never;
type At<U, K> = U extends unknown ? (K extends keyof U ? U[K] : never) : never;

/** The relations rows write through (any of them), and what each operation counts. */
type RelationCounts<Row> = {
  [K in AllKeys<Row> as true extends IsRelationWrite<At<Row, K>> ? K : never]: OperationCounts<
    At<Row, K>
  >;
};

type OperationCounts<X> = {
  [O in Exclude<AllKeys<X>, "onConflict"> & RelationKey]: O extends "update"
    ? Counted<At<At<X, "update">, "set">, "set">
    : O extends "create"
      ? Counted<RowsOf<At<X, "create">>, "values">
      : number;
};

/** A number, or `{ count, set }` / `{ count, values }` when it writes through relations itself. */
type Counted<Row, Via extends "set" | "values"> = [keyof RelationCounts<Row>] extends [never]
  ? number
  : Via extends "set"
    ? { count: number; set: RelationCounts<Row> }
    : { count: number; values: RelationCounts<Row> };

type ResultOfWrite<DB extends GraphSchema, M> = M extends { select: unknown }
  ? M extends { create: infer TName extends string }
    ? M extends { from: unknown } | { values: readonly unknown[] }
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
  : WriteCounts<M>;
