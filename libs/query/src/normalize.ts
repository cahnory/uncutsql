// Sugar form → canonical form. Only the shape is checked here (one operator per object, known
// operators, arrays where arrays go); what the shape means is the checker's job.
import { aggregateFns, lockStrengths, lockWaits, onMissings, scalarFns } from "./ast.ts";
import type {
  AggregateFn,
  Bound,
  Conflict,
  Create,
  CreateRow,
  Expr,
  GraphIssue,
  Location,
  Lock,
  Mutation,
  Nested,
  NestedCreate,
  NestedDelete,
  NestedLink,
  NestedUpdate,
  NodeExpr,
  OnMissing,
  OrderItem,
  Query,
  ScalarFn,
} from "./ast.ts";
import type { GraphSchema } from "./schema.ts";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isIn = <T extends string>(list: readonly T[], key: unknown): key is T =>
  typeof key === "string" && (list as readonly string[]).includes(key);

/** The single key of an expression object: an operator, a literal or a param. */
const expressionKeys: readonly string[] = [...aggregateFns, ...scalarFns, "value", "param"];

/**
 * An object written in a row's values is a row to create through a relation, unless it is an
 * expression: a node, or one operator key.
 */
const isRow = (value: unknown): value is Readonly<Record<string, unknown>> => {
  if (!isRecord(value) || "from" in value) {
    return false;
  }
  const keys = Object.keys(value);
  return keys.length !== 1 || !expressionKeys.includes(keys[0]!);
};

/**
 * What a column is given that is not a value: a list, or an object that is no expression (no key,
 * or several). One key is an expression, whatever its name: a misspelled operator is reported as
 * one, not as a row.
 */
const isRowForColumn = (value: unknown): boolean =>
  Array.isArray(value) ||
  (isRecord(value) && !("from" in value) && Object.keys(value).length !== 1);

/**
 * What a relation of a written row takes: the mutations of its table, without naming it. A row
 * being created has no related row yet: its relations only create.
 */
const relationKeys = {
  create: ["create", "onConflict", "connect"],
  update: ["create", "onConflict", "update", "delete", "connect", "disconnect"],
} as const;
type RowContext = keyof typeof relationKeys;
const allRelationKeys: readonly string[] = relationKeys.update;
const andList = (items: readonly string[]) =>
  `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** An object of a relation's mutations: one of its keys at least is one of them. */
const isRelationWrite = (value: unknown): value is Readonly<Record<string, unknown>> =>
  isRecord(value) && Object.keys(value).some((key) => allRelationKeys.includes(key));

const tableName = (value: unknown) => (typeof value === "string" ? value : undefined);

const LOCK_STRENGTHS = 'lock is "update", "noKeyUpdate", "share" or "keyShare"';
const LOCK_WAITS = 'onLocked is "wait", "skip" or "fail"';
const ON_MISSING = 'onMissing is "fail"';
const GROUP_BY =
  'groupBy lists the paths the rows are grouped by, at least one: the aggregates of every row are read from the root ({ count: "posts" })';

const nodeKeys = [
  "after",
  "from",
  "groupBy",
  "having",
  "limit",
  "lock",
  "offset",
  "onLocked",
  "onMissing",
  "orderBy",
  "select",
  "where",
];
const nodeKeysText =
  "from, select, where, groupBy, having, orderBy, after, limit, offset, lock, onLocked and onMissing";

class Normalizer {
  readonly issues: GraphIssue[] = [];
  /** The schema a mutation is written for: it says which keys of a row are columns or relations. */
  private readonly schema: GraphSchema | undefined;

  constructor(schema?: GraphSchema) {
    this.schema = schema;
  }

  fail(location: Location, message: string): Expr {
    this.issues.push({ location, message: `✗ ${message}` });
    return { kind: "value", value: null };
  }

  expr(value: unknown, at: Location): Expr {
    if (typeof value === "string") {
      return { kind: "ref", path: value };
    }
    if (value === null || typeof value === "boolean") {
      return { kind: "value", value };
    }
    if (typeof value === "number") {
      return Number.isFinite(value)
        ? { kind: "value", value }
        : this.fail(at, `${value} is not a finite number`);
    }
    if (!isRecord(value)) {
      return this.fail(at, "an expression is a path, a literal or an object with one operator");
    }
    if ("from" in value) {
      return this.node(value, at);
    }
    const keys = Object.keys(value);
    if (keys.length !== 1) {
      return this.fail(
        at,
        keys.length === 0
          ? "an expression holds one operator, got none"
          : `an expression holds one operator, got ${keys.join(", ")}`,
      );
    }
    const key = keys[0]!;
    const arg = value[key];
    if (key === "value") {
      if (typeof arg === "string" && arg.includes("\u0000")) {
        return this.fail([...at, key], "a string literal cannot hold NUL");
      }
      return typeof arg === "string" ||
        typeof arg === "boolean" ||
        arg === null ||
        (typeof arg === "number" && Number.isFinite(arg))
        ? { kind: "value", value: arg }
        : this.fail([...at, key], "a literal is a string, a finite number, a boolean or null");
    }
    if (key === "param") {
      return typeof arg === "string" && arg.length > 0
        ? { kind: "param", name: arg }
        : this.fail([...at, key], "a param is named by a non-empty string");
    }
    if (isIn<AggregateFn>(aggregateFns, key)) {
      return { arg: this.expr(arg, [...at, key]), fn: key, kind: "aggregate" };
    }
    if (isIn<ScalarFn>(scalarFns, key)) {
      if (!Array.isArray(arg)) {
        return this.fail([...at, key], `${key} takes a list of operands`);
      }
      return {
        args: arg.map((item: unknown, index) =>
          key === "in" && index === 1 && Array.isArray(item)
            ? {
                items: item.map((value: unknown, position) =>
                  this.expr(value, [...at, key, index, position]),
                ),
                kind: "list" as const,
              }
            : this.expr(item, [...at, key, index]),
        ),
        fn: key,
        kind: "call",
      };
    }
    return this.fail(at, `unknown operator '${key}'`);
  }

  node(value: Readonly<Record<string, unknown>>, at: Location): NodeExpr {
    for (const key of Object.keys(value)) {
      if (!nodeKeys.includes(key)) {
        this.fail([...at, key], `a node holds ${nodeKeysText}, not '${key}'`);
      }
    }
    const writtenFrom = value["from"];
    let from: NodeExpr["from"] = "";
    if (typeof writtenFrom === "string") {
      from = writtenFrom;
    } else if (isRecord(writtenFrom) && "from" in writtenFrom) {
      from = this.node(writtenFrom, [...at, "from"]);
    } else {
      this.fail([...at, "from"], "from is a path");
    }
    const limit = this.bound(value["limit"], [...at, "limit"]);
    const offset = this.bound(value["offset"], [...at, "offset"]);
    const lock = this.lock(value, at);
    const onMissing = this.onMissing(value, at);
    const orderBy =
      value["orderBy"] === undefined
        ? undefined
        : this.orderBy(value["orderBy"], [...at, "orderBy"]);
    const after = value["after"];
    if (after !== undefined && !Array.isArray(after)) {
      this.fail([...at, "after"], "after lists the sort keys of the last row read");
    }
    const groupBy = value["groupBy"];
    if (groupBy !== undefined && (!Array.isArray(groupBy) || groupBy.length === 0)) {
      this.fail([...at, "groupBy"], GROUP_BY);
    }
    return {
      ...(Array.isArray(after)
        ? { after: after.map((item: unknown, index) => this.expr(item, [...at, "after", index])) }
        : {}),
      from,
      ...(Array.isArray(groupBy) && groupBy.length > 0
        ? {
            groupBy: groupBy.map((item: unknown, index) =>
              this.expr(item, [...at, "groupBy", index]),
            ),
          }
        : {}),
      ...(value["having"] === undefined
        ? {}
        : { having: this.expr(value["having"], [...at, "having"]) }),
      kind: "node",
      select:
        value["select"] === undefined ? null : this.fields(value["select"], [...at, "select"]),
      ...(limit === undefined ? {} : { limit }),
      ...(lock === undefined ? {} : { lock }),
      ...(offset === undefined ? {} : { offset }),
      ...onMissing,
      ...(orderBy === undefined ? {} : { orderBy }),
      ...(value["where"] === undefined
        ? {}
        : { where: this.expr(value["where"], [...at, "where"]) }),
    };
  }

  /** `lock` and `onLocked` (`wait` when left out). */
  private lock(value: Readonly<Record<string, unknown>>, at: Location): Lock | undefined {
    const { lock, onLocked } = value;
    if (onLocked !== undefined && !isIn(lockWaits, onLocked)) {
      this.fail([...at, "onLocked"], LOCK_WAITS);
    }
    if (lock === undefined) {
      if (onLocked !== undefined) {
        this.fail([...at, "onLocked"], "onLocked needs a lock");
      }
      return undefined;
    }
    if (!isIn(lockStrengths, lock)) {
      this.fail([...at, "lock"], LOCK_STRENGTHS);
      return undefined;
    }
    return { onLocked: isIn(lockWaits, onLocked) ? onLocked : "wait", strength: lock };
  }

  /** `onMissing`, when written. */
  private onMissing(
    value: Readonly<Record<string, unknown>>,
    at: Location,
  ): { onMissing?: OnMissing } {
    const { onMissing } = value;
    if (onMissing === undefined) {
      return {};
    }
    if (!isIn(onMissings, onMissing)) {
      this.fail([...at, "onMissing"], ON_MISSING);
      return {};
    }
    return { onMissing };
  }

  /** `limit` and `offset`: a non-negative integer, or a param. */
  private bound(value: unknown, at: Location): Bound | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      return value;
    }
    if (
      isRecord(value) &&
      Object.keys(value).length === 1 &&
      typeof value["param"] === "string" &&
      value["param"].length > 0
    ) {
      return { param: value["param"] };
    }
    this.fail(at, `${at.at(-1) as string} is a non-negative integer or { param: "..." }`);
    return undefined;
  }

  private orderBy(value: unknown, at: Location): readonly OrderItem[] {
    if (!Array.isArray(value)) {
      this.fail(at, "orderBy is a list of { asc: ... } or { desc: ... }");
      return [];
    }
    return value.flatMap((item: unknown, index): OrderItem[] => {
      const keys = isRecord(item) ? Object.keys(item) : [];
      const direction = keys[0];
      if (!isRecord(item) || keys.length !== 1 || (direction !== "asc" && direction !== "desc")) {
        this.fail([...at, index], "an orderBy item is { asc: ... } or { desc: ... }");
        return [];
      }
      return [{ direction, expr: this.expr(item[direction], [...at, index, direction]) }];
    });
  }

  fields(value: unknown, at: Location): Readonly<Record<string, Expr>> {
    if (!isRecord(value)) {
      this.fail(at, "a selection is an object of fields");
      return {};
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [key, this.expr(field, [...at, key])]),
    );
  }

  /**
   * A row to create (or the `set` of an update) of `table`: a key that is a column takes a value, a
   * key that is a relation takes rows. A key of neither is read by the shape of what it is given.
   */
  row(value: unknown, at: Location, table?: string, context: RowContext = "create"): CreateRow {
    if (!isRecord(value)) {
      this.fail(at, "a row is an object of columns and relations");
      return { children: {}, columns: {} };
    }
    const columns: Record<string, Expr> = {};
    const children: Record<string, Nested> = {};
    const graphTable = table === undefined ? undefined : this.schema?.tables[table];
    for (const [key, item] of Object.entries(value)) {
      const isColumn = graphTable !== undefined && Object.hasOwn(graphTable.columns, key);
      const relation =
        graphTable !== undefined && Object.hasOwn(graphTable.relations, key)
          ? graphTable.relations[key]
          : undefined;
      const target = relation?.table;
      if (isColumn) {
        if (isRowForColumn(item)) {
          children[key] = { create: this.nested(item, [...at, key], undefined) };
        } else {
          columns[key] = this.expr(item, [...at, key]);
        }
      } else if (isRelationWrite(item)) {
        children[key] = this.relationWrite(item, [...at, key], key, target, context);
      } else if (Array.isArray(item) || isRow(item)) {
        // Rows without `{ create }`, or a key that is neither a column nor a relation.
        children[key] = { bare: true, create: this.nested(item, [...at, key], target) };
      } else {
        columns[key] = this.expr(item, [...at, key]);
      }
    }
    return { children, columns };
  }

  /** What is written through the relation `name`: `{ create, onConflict, update, delete }`. */
  private relationWrite(
    value: Readonly<Record<string, unknown>>,
    at: Location,
    name: string,
    table: string | undefined,
    context: RowContext,
  ): Nested {
    const allowed: readonly string[] = relationKeys[context];
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) {
        this.fail([...at, key], `'${name}' takes ${andList(allowed)}, not '${key}'`);
      }
    }
    if (value["create"] === undefined && value["onConflict"] !== undefined) {
      this.fail([...at, "onConflict"], "onConflict needs a create");
    }
    const update =
      context === "update" && value["update"] !== undefined
        ? this.nestedUpdate(value["update"], [...at, "update"], table)
        : undefined;
    const remove =
      context === "update" && value["delete"] !== undefined
        ? this.whereOnly(value["delete"], [...at, "delete"], "delete")
        : undefined;
    const connect =
      value["connect"] === undefined
        ? undefined
        : this.connect(value["connect"], [...at, "connect"], table);
    const disconnect =
      context === "update" && value["disconnect"] !== undefined
        ? this.whereOnly(value["disconnect"], [...at, "disconnect"], "disconnect")
        : undefined;
    return {
      ...(connect === undefined ? {} : { connect }),
      ...(disconnect === undefined ? {} : { disconnect }),
      ...(value["create"] === undefined
        ? {}
        : {
            create: {
              ...this.nestedOrFrom(value["create"], [...at, "create"], table),
              ...this.onConflict(value["onConflict"], [...at, "onConflict"]),
            },
          }),
      ...(remove === undefined ? {} : { delete: remove }),
      ...(update === undefined ? {} : { update }),
    };
  }

  /** `update: { set, where }` of a relation: the related rows it updates. */
  private nestedUpdate(
    value: unknown,
    at: Location,
    table: string | undefined,
  ): NestedUpdate | undefined {
    if (!isRecord(value)) {
      this.fail(at, "update takes set and where");
      return undefined;
    }
    for (const key of Object.keys(value)) {
      if (key !== "set" && key !== "where") {
        this.fail([...at, key], `update takes set and where, not '${key}'`);
      }
    }
    const set = value["set"] ?? {};
    const { children, columns } = isRecord(set)
      ? this.row(set, [...at, "set"], table, "update")
      : { children: {}, columns: this.fields(set, [...at, "set"]) };
    return {
      children,
      set: columns,
      ...(value["where"] === undefined
        ? {}
        : { where: this.expr(value["where"], [...at, "where"]) }),
    };
  }

  /** `connect` of a relation: `{ where }`, and `onMissing` for a `one` relation's. */
  private connect(value: unknown, at: Location, table: string | undefined): NestedLink | undefined {
    if (!isRecord(value) || value["onMissing"] === undefined) {
      return this.whereOnly(value, at, "connect");
    }
    const { onMissing, ...rest } = value;
    const link = this.whereOnly(rest, at, "connect");
    if (onMissing === "fail") {
      return { ...link, onMissing };
    }
    if (isRecord(onMissing) && onMissing["create"] !== undefined) {
      for (const key of Object.keys(onMissing)) {
        if (key !== "create") {
          this.fail([...at, "onMissing", key], `onMissing takes create, not '${key}'`);
        }
      }
      return {
        ...link,
        onMissing: this.nested(onMissing["create"], [...at, "onMissing", "create"], table),
      };
    }
    this.fail([...at, "onMissing"], 'onMissing is "fail" or { create: {...} }');
    return link;
  }

  /** `delete`, `connect` or `disconnect` of a relation: `{ where }`. */
  private whereOnly(value: unknown, at: Location, verb: string): NestedDelete | undefined {
    if (!isRecord(value)) {
      this.fail(at, `${verb} takes where`);
      return undefined;
    }
    for (const key of Object.keys(value)) {
      if (key !== "where" && !(verb === "connect" && key === "onMissing")) {
        this.fail(
          [...at, key],
          `${verb} takes ${verb === "connect" ? "where and onMissing" : "where"}, not '${key}'`,
        );
      }
    }
    return value["where"] === undefined
      ? {}
      : { where: this.expr(value["where"], [...at, "where"]) };
  }

  /** The rows of a relation, or `{ from, values }`: the one row written for each row of a source. */
  private nestedOrFrom(value: unknown, at: Location, table: string | undefined): NestedCreate {
    if (!isRecord(value) || !("from" in value) || !("values" in value)) {
      return this.nested(value, at, table);
    }
    this.allowed(value, ["create", "from", "values"], [], at);
    const values = value["values"];
    const from = this.source(value["from"], [...at, "from"]);
    return {
      ...(from === undefined ? {} : { from }),
      rows: Array.isArray(values)
        ? values.map((row: unknown, index) => this.row(row, [...at, "values", index], table))
        : [this.row(values, [...at, "values"], table)],
      single: !Array.isArray(values),
    };
  }

  /** The `from` of a create: a path, or a node. */
  private source(value: unknown, at: Location): Create["from"] {
    if (typeof value === "string") {
      return value;
    }
    if (isRecord(value) && "from" in value) {
      return this.node(value, at);
    }
    this.fail(at, "from is a path or a node");
    return undefined;
  }

  /** The rows of a relation: a list, or one row. */
  private nested(value: unknown, at: Location, table: string | undefined): NestedCreate {
    return Array.isArray(value)
      ? {
          rows: value.map((child: unknown, index) => this.row(child, [...at, index], table)),
          single: false,
        }
      : { rows: [this.row(value, at, table)], single: true };
  }

  table(value: unknown, at: Location): string {
    if (typeof value !== "string") {
      this.fail(at, "the target is a table name");
      return "";
    }
    return value;
  }

  /** Refuses the keys of a mutation its verb does not take (`keys`, the verb's own first). */
  allowed(
    value: Readonly<Record<string, unknown>>,
    keys: readonly string[],
    /** Keys taken too, left out of the message. */
    also: readonly string[] = [],
    at: Location = [],
  ): void {
    const [verb, ...taken] = keys;
    const text = `${taken.slice(0, -1).join(", ")} and ${taken.at(-1)}`;
    for (const key of Object.keys(value)) {
      if (!keys.includes(key) && !also.includes(key)) {
        this.fail([...at, key], `${verb} takes ${text}, not '${key}'`);
      }
    }
  }

  mutation(value: unknown): Mutation | undefined {
    if (!isRecord(value)) {
      this.fail([], "a mutation is an object");
      return undefined;
    }
    const select =
      value["select"] === undefined ? {} : { select: this.fields(value["select"], ["select"]) };
    const where =
      value["where"] === undefined ? {} : { where: this.expr(value["where"], ["where"]) };
    if ("create" in value) {
      this.allowed(value, ["create", "values", "onConflict", "select"], ["from"]);
      const from = value["from"] === undefined ? undefined : this.source(value["from"], ["from"]);
      const values = value["values"];
      const rows = Array.isArray(values)
        ? values.map((row: unknown, index) =>
            this.row(row, ["values", index], tableName(value["create"])),
          )
        : this.row(values, ["values"], tableName(value["create"]));
      return {
        ...(from === undefined ? {} : { from }),
        kind: "create",
        table: this.table(value["create"], ["create"]),
        values: rows,
        ...this.onConflict(value["onConflict"]),
        ...select,
      };
    }
    if ("update" in value) {
      this.allowed(value, ["update", "set", "where", "orderBy", "limit", "select", "onMissing"]);
      const set = value["set"] ?? {};
      const { children, columns } = isRecord(set)
        ? this.row(set, ["set"], tableName(value["update"]), "update")
        : { children: {}, columns: this.fields(set, ["set"]) };
      return {
        children,
        kind: "update",
        ...this.onMissing(value, []),
        set: columns,
        table: this.table(value["update"], ["update"]),
        ...this.limited(value),
        ...where,
        ...select,
      };
    }
    if ("delete" in value) {
      this.allowed(value, ["delete", "where", "orderBy", "limit", "select", "onMissing"]);
      return {
        kind: "delete",
        ...this.onMissing(value, []),
        table: this.table(value["delete"], ["delete"]),
        ...this.limited(value),
        ...where,
        ...select,
      };
    }
    this.fail([], "a mutation is a create, an update or a delete");
    return undefined;
  }

  /** `orderBy` and `limit` of an update or a delete: the first rows it writes. */
  private limited(value: Readonly<Record<string, unknown>>): {
    limit?: Bound;
    orderBy?: readonly OrderItem[];
  } {
    const limit = this.bound(value["limit"], ["limit"]);
    return {
      ...(limit === undefined ? {} : { limit }),
      ...(value["orderBy"] === undefined
        ? {}
        : { orderBy: this.orderBy(value["orderBy"], ["orderBy"]) }),
    };
  }

  onConflict(value: unknown, at: Location = ["onConflict"]): { onConflict?: Conflict } {
    if (value === undefined) {
      return {};
    }
    if (!isRecord(value)) {
      this.fail(at, "onConflict is { on, set }");
      return {};
    }
    const on = value["on"];
    if (!Array.isArray(on) || !on.every((item) => typeof item === "string")) {
      this.fail([...at, "on"], "on lists the columns of a key");
    }
    for (const key of Object.keys(value)) {
      if (key !== "on" && key !== "set" && key !== "where") {
        this.fail([...at, key], `onConflict takes on, set and where, not '${key}'`);
      }
    }
    const set =
      value["set"] === "nothing" ? ("nothing" as const) : this.fields(value["set"], [...at, "set"]);
    return {
      onConflict: {
        on: Array.isArray(on) ? on.map(String) : [],
        set,
        ...(value["where"] === undefined
          ? {}
          : { where: this.expr(value["where"], [...at, "where"]) }),
      },
    };
  }
}

export const normalizeQuery = (
  value: unknown,
): { readonly issues: readonly GraphIssue[]; readonly query: Query } => {
  const normalizer = new Normalizer();
  if (!isRecord(value)) {
    normalizer.fail([], "a query is an object of nodes");
    return { issues: normalizer.issues, query: {} };
  }
  return { issues: normalizer.issues, query: normalizer.fields(value, []) };
};

export const normalizeMutation = (
  value: unknown,
  schema?: GraphSchema,
): { readonly issues: readonly GraphIssue[]; readonly mutation: Mutation | undefined } => {
  const normalizer = new Normalizer(schema);
  const mutation = normalizer.mutation(value);
  return { issues: normalizer.issues, mutation };
};
