// The canonical form: what the checker and the compiler consume. The sugar form (what people write)
// is turned into it by `normalize.ts`.

export const comparisons = ["eq", "neq", "lt", "lte", "gt", "gte"] as const;
/** NULL is compared as a value: the result is never unknown (`IS [NOT] DISTINCT FROM`, SQLite `IS [NOT]`). */
export const nullSafeComparisons = ["isDistinct", "isNotDistinct"] as const;
const logicals = ["and", "or", "not", "isNull"] as const;
export const arithmetics = ["add", "sub", "mul", "div"] as const;
const valueFns = ["concat", "coalesce", "required"] as const;
/** Exact, case-sensitive text tests: no pattern characters, the same on every dialect. */
export const textTests = ["startsWith", "endsWith", "contains"] as const;
export const scalarFns = [
  ...comparisons,
  ...nullSafeComparisons,
  ...logicals,
  ...arithmetics,
  ...valueFns,
  ...textTests,
  "in",
] as const;
/**
 * Functions of a set: `exists` takes rows, `count` rows or values, the others values;
 * `countDistinct` counts the distinct values that are not NULL; `sumDistinct` and `avgDistinct`
 * add them up and average them.
 */
export const aggregateFns = [
  "count",
  "countDistinct",
  "exists",
  "sum",
  "avg",
  "sumDistinct",
  "avgDistinct",
  "min",
  "max",
] as const;

export type ScalarFn = (typeof scalarFns)[number];
export type AggregateFn = (typeof aggregateFns)[number];

export type Literal = boolean | null | number | string;

export type Expr =
  | { readonly arg: Expr; readonly fn: AggregateFn; readonly kind: "aggregate" }
  | { readonly args: readonly Expr[]; readonly fn: ScalarFn; readonly kind: "call" }
  | { readonly kind: "param"; readonly name: string }
  | { readonly kind: "ref"; readonly path: string }
  | { readonly kind: "value"; readonly value: Literal }
  /** A list of values, only as the second operand of `in`. */
  | { readonly items: readonly Expr[]; readonly kind: "list" }
  | NodeExpr;

/** A divisor written as a number other than zero: the division never gives NULL for it. */
export const isNonZero = (expr: Expr): boolean =>
  expr.kind === "value" && typeof expr.value === "number" && expr.value !== 0;

/** A row count (`limit`, `offset`): a literal, or a param given at run time. */
export type Bound = number | { readonly param: string };

/** One sort key of a node. NULL sorts last in both directions, on every dialect. */
export interface OrderItem {
  readonly direction: "asc" | "desc";
  readonly expr: Expr;
}

/** How strongly a node's rows are locked until the transaction ends: `FOR UPDATE`, ... */
export const lockStrengths = ["update", "noKeyUpdate", "share", "keyShare"] as const;
/** What a lock does with a row another transaction holds: wait, skip it, or fail. */
export const lockWaits = ["wait", "skip", "fail"] as const;

export interface Lock {
  readonly onLocked: (typeof lockWaits)[number];
  readonly strength: (typeof lockStrengths)[number];
}

/** What a node of the root or an update or a delete does when no row matches. */
export const onMissings = ["fail"] as const;
export type OnMissing = (typeof onMissings)[number];

export interface NodeExpr {
  /**
   * The sort keys of the last row read, one per `orderBy` item: the node's rows are those after it
   * in that order (keyset pagination).
   */
  readonly after?: readonly Expr[];
  readonly from: string | NodeExpr;
  /**
   * The paths the rows are grouped by: the node's rows are then its groups, one per distinct value
   * of those paths. A column the groupBy does not list is a set of values, to aggregate.
   */
  readonly groupBy?: readonly Expr[];
  /** The groups kept: a boolean over the groupBy's values and the aggregates of the group. */
  readonly having?: Expr;
  readonly kind: "node";
  readonly limit?: Bound;
  /** Only on a node selected as a field, run in a transaction. */
  readonly lock?: Lock;
  readonly offset?: Bound;
  /**
   * What a node of the query's root does when it has no row: `fail` fails the run
   * (`GraphMissingError`), and its result is not `null` (one row) or is never empty (a list).
   */
  readonly onMissing?: OnMissing;
  readonly orderBy?: readonly OrderItem[];
  /** Null when the node has no `select`: its rows are only counted or walked through. */
  readonly select: Readonly<Record<string, Expr>> | null;
  readonly where?: Expr;
}

/** The fields of a query: nodes, or single values read from the root (`{ count: "posts" }`). */
export type Query = Readonly<Record<string, Expr>>;

/**
 * What an insert does with a row whose key is taken. `set: "nothing"` keeps the existing row and
 * returns nothing for it. `where` updates the existing row only when it holds (`DO UPDATE ...
 * WHERE`), and returns nothing for it otherwise.
 */
export interface Conflict {
  readonly on: readonly string[];
  readonly set: Readonly<Record<string, Expr>> | "nothing";
  readonly where?: Expr;
}

/**
 * The rows a relation creates: a list for a `many` relation, one row (`single`) for a `one`
 * relation. A `one` relation whose foreign key the row holds creates its row first.
 */
export interface NestedCreate {
  /**
   * The rows to read, one row written for each (`INSERT ... SELECT`), as a create's `from`:
   * `rows` is then the one row of `values`.
   */
  readonly from?: string | NodeExpr;
  readonly onConflict?: Conflict;
  readonly rows: readonly CreateRow[];
  readonly single: boolean;
}

/**
 * The related rows an update's relation updates (in the `set` of an update): `where` keeps some of
 * them (all when left out), `..` reads the row they belong to.
 */
export interface NestedUpdate {
  /** The rows written through the relations of each updated related row. */
  readonly children: Readonly<Record<string, Nested>>;
  readonly set: Readonly<Record<string, Expr>>;
  readonly where?: Expr;
}

/** The related rows an update's relation deletes: those `where` keeps, all when left out. */
export interface NestedDelete {
  readonly where?: Expr;
}

/**
 * The rows of a `many` relation's table that `connect` gives the key of one row: `where` keeps
 * them among all the rows of the table, `..` reads that row. `disconnect` sets the foreign key of
 * the related rows `where` keeps (all when left out) to NULL.
 */
export interface NestedLink {
  /**
   * `connect` of a `one` relation whose foreign key the row holds, when no row matches: fail (the
   * default), or create the row given.
   */
  readonly onMissing?: "fail" | NestedCreate;
  readonly where?: Expr;
}

/**
 * What is written through a relation of a row: the mutations of the relation's table, without
 * naming it. A create's relation takes `{ create, onConflict, connect }`; an update's takes
 * `update`, `delete` and `disconnect` too, run in that order: `delete`, `update`, `disconnect`,
 * `connect`, then `create`.
 */
export interface Nested {
  /** Rows written without `{ create }`: the checker refuses them, with what to write instead. */
  readonly bare?: true;
  readonly connect?: NestedLink;
  readonly create?: NestedCreate;
  readonly delete?: NestedDelete;
  readonly disconnect?: NestedLink;
  readonly update?: NestedUpdate;
}

/** One row to create: its columns, and the rows to create through its relations. */
export interface CreateRow {
  readonly children: Readonly<Record<string, Nested>>;
  readonly columns: Readonly<Record<string, Expr>>;
}

export interface Create {
  /**
   * The rows to read, one row written for each (`INSERT ... SELECT`): a path, or a node. `values`
   * is then one row whose expressions read the source row.
   */
  readonly from?: string | NodeExpr;
  readonly kind: "create";
  readonly onConflict?: Conflict;
  readonly select?: Readonly<Record<string, Expr>>;
  readonly table: string;
  /** One row (the result is one row) or a list (the result is a list). */
  readonly values: CreateRow | readonly CreateRow[];
}

export interface Update {
  /**
   * The rows created through the relations of each updated row, written in `set` as in the values
   * of a create: those that take its key only (a `many` relation, a `one` whose key is the target's).
   */
  readonly children: Readonly<Record<string, Nested>>;
  readonly kind: "update";
  /** The number of rows it writes at most: the first ones in `orderBy`, which covers a key. */
  readonly limit?: Bound;
  /** `fail`: the run fails when no row matches (`GraphMissingError`). */
  readonly onMissing?: OnMissing;
  readonly orderBy?: readonly OrderItem[];
  readonly select?: Readonly<Record<string, Expr>>;
  /** The columns written. */
  readonly set: Readonly<Record<string, Expr>>;
  readonly table: string;
  /** Required: the checker refuses a write without one (`where: true` writes every row). */
  readonly where?: Expr;
}

export interface Delete {
  readonly kind: "delete";
  /** The number of rows it deletes at most: the first ones in `orderBy`, which covers a key. */
  readonly limit?: Bound;
  /** `fail`: the run fails when no row matches (`GraphMissingError`). */
  readonly onMissing?: OnMissing;
  readonly orderBy?: readonly OrderItem[];
  readonly select?: Readonly<Record<string, Expr>>;
  readonly table: string;
  readonly where?: Expr;
}

export type Mutation = Create | Delete | Update;

/** Where a problem is, as property keys and array indexes of the written definition. */
export type Location = readonly (number | string)[];

export interface GraphIssue {
  readonly location: Location;
  /** The message, as the types show it: `✗ ...`. */
  readonly message: string;
}
