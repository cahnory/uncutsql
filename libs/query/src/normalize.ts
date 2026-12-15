// Sugar form → canonical form. Only the shape is checked here (one operator per object, known
// operators, arrays where arrays go); what the shape means is the checker's job.
import { aggregateFns, lockStrengths, lockWaits, scalarFns } from "./ast.ts";
import type {
  AggregateFn,
  Bound,
  Conflict,
  CreateRow,
  Expr,
  GraphIssue,
  Location,
  Lock,
  Mutation,
  Nested,
  NodeExpr,
  OrderItem,
  Query,
  ScalarFn,
} from "./ast.ts";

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

/** `{ values, onConflict }`: the rows of a relation, with what to do when their key is taken. */
const isWrapper = (value: unknown): value is Readonly<Record<string, unknown>> =>
  isRecord(value) &&
  "values" in value &&
  Object.keys(value).every((key) => key === "values" || key === "onConflict");

const LOCK_STRENGTHS = 'lock is "update", "noKeyUpdate", "share" or "keyShare"';
const LOCK_WAITS = 'onLocked is "wait", "skip" or "fail"';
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
  "orderBy",
  "select",
  "where",
];
const nodeKeysText =
  "from, select, where, groupBy, having, orderBy, after, limit, offset, lock and onLocked";

class Normalizer {
  readonly issues: GraphIssue[] = [];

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
    const from = typeof value["from"] === "string" ? value["from"] : "";
    if (typeof value["from"] !== "string") {
      this.fail([...at, "from"], "from is a path");
    }
    const limit = this.bound(value["limit"], [...at, "limit"]);
    const offset = this.bound(value["offset"], [...at, "offset"]);
    const lock = this.lock(value, at);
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

  row(value: unknown, at: Location): CreateRow {
    if (!isRecord(value)) {
      this.fail(at, "a row is an object of columns and relations");
      return { children: {}, columns: {} };
    }
    const columns: Record<string, Expr> = {};
    const children: Record<string, Nested> = {};
    for (const [key, item] of Object.entries(value)) {
      if (isWrapper(item)) {
        children[key] = {
          ...this.nested(item["values"], [...at, key, "values"]),
          ...this.onConflict(item["onConflict"], [...at, key, "onConflict"]),
          wrapped: true,
        };
      } else if (Array.isArray(item) || isRow(item)) {
        children[key] = { ...this.nested(item, [...at, key]), wrapped: false };
      } else {
        columns[key] = this.expr(item, [...at, key]);
      }
    }
    return { children, columns };
  }

  /** The rows of a relation: a list, or one row. */
  private nested(value: unknown, at: Location): Omit<Nested, "wrapped"> {
    return Array.isArray(value)
      ? {
          rows: value.map((child: unknown, index) => this.row(child, [...at, index])),
          single: false,
        }
      : { rows: [this.row(value, at)], single: true };
  }

  table(value: unknown, at: Location): string {
    if (typeof value !== "string") {
      this.fail(at, "the target is a table name");
      return "";
    }
    return value;
  }

  allowed(value: Readonly<Record<string, unknown>>, keys: readonly string[], verb: string): void {
    for (const key of Object.keys(value)) {
      if (!keys.includes(key)) {
        this.fail([key], `${verb} takes ${keys.join(", ")}, not '${key}'`);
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
      this.allowed(value, ["create", "values", "onConflict", "select"], "create");
      const values = value["values"];
      const rows = Array.isArray(values)
        ? values.map((row: unknown, index) => this.row(row, ["values", index]))
        : this.row(values, ["values"]);
      return {
        kind: "create",
        table: this.table(value["create"], ["create"]),
        values: rows,
        ...this.onConflict(value["onConflict"]),
        ...select,
      };
    }
    if ("update" in value) {
      this.allowed(value, ["update", "set", "where", "select"], "update");
      const set = value["set"] ?? {};
      const { children, columns } = isRecord(set)
        ? this.row(set, ["set"])
        : { children: {}, columns: this.fields(set, ["set"]) };
      return {
        children,
        kind: "update",
        set: columns,
        table: this.table(value["update"], ["update"]),
        ...where,
        ...select,
      };
    }
    if ("delete" in value) {
      this.allowed(value, ["delete", "where", "select"], "delete");
      return {
        kind: "delete",
        table: this.table(value["delete"], ["delete"]),
        ...where,
        ...select,
      };
    }
    this.fail([], "a mutation is a create, an update or a delete");
    return undefined;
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
): { readonly issues: readonly GraphIssue[]; readonly mutation: Mutation | undefined } => {
  const normalizer = new Normalizer();
  const mutation = normalizer.mutation(value);
  return { issues: normalizer.issues, mutation };
};
