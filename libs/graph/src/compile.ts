// Checked definitions → SQL. A node is a correlated subquery that aggregates its rows as JSON; a
// path is a chain of joins from the row it starts at; a `$alias` that names a value is inlined
// where it is defined. Literals are written in the SQL, params are placeholders.
import { comparisons } from "./ast.ts";
import type { arithmetics, Expr, NodeExpr, Query, ScalarFn } from "./ast.ts";
import type { Checker, Hop, ParamType, Resolution, Result, Scope, ValueType } from "./check.ts";

export type SqlDialect = "postgresql" | "sqlite";

/** A placeholder's value: a named param, or a value the run already knows (a row just written). */
export type Slot =
  | { readonly kind: "param"; readonly name: string }
  | { readonly kind: "value"; readonly value: unknown };

export interface Statement {
  readonly slots: readonly Slot[];
  readonly sql: string;
}

/** How a read value comes back from the JSON: what to decode it as. */
export type Shape =
  | {
      readonly fields: Readonly<Record<string, Shape>>;
      readonly kind: "object";
      readonly many: boolean;
      readonly nullable: boolean;
    }
  | { readonly kind: "value"; readonly type: ValueType };

/**
 * What a scope's row is when compiling: a SQL alias of the statement, or a row the run already
 * has in hand (the parent row of a nested create), whose columns become placeholder values.
 */
export type RowRef =
  | { readonly alias: string }
  | { readonly row: Readonly<Record<string, unknown>> };
export type Env = ReadonlyMap<string, RowRef>;

const marker = (index: number) => `\u0000${index}\u0000`;

export const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

const literal = (value: boolean | null | number | string) =>
  value === null
    ? "NULL"
    : typeof value === "string"
      ? `'${value.replaceAll("'", "''")}'`
      : typeof value === "boolean"
        ? value
          ? "TRUE"
          : "FALSE"
        : String(value);

const operators: Record<(typeof comparisons)[number], string> = {
  eq: "=",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
  neq: "<>",
};

const arithmeticOperators: Record<(typeof arithmetics)[number], string> = {
  add: "+",
  div: "/",
  mul: "*",
  sub: "-",
};

const isIn = <T extends string>(list: readonly T[], key: string): key is T =>
  (list as readonly string[]).includes(key);

interface Source {
  readonly alias: string | undefined;
  readonly conds: readonly string[];
  readonly env: Env;
  readonly items: readonly string[];
}

export class Compiler {
  private aliases = 0;
  private readonly slots: Slot[] = [];

  readonly checker: Checker;
  readonly dialect: SqlDialect;
  private readonly paramTypes: ReadonlyMap<string, ParamType>;

  constructor(checker: Checker, dialect: SqlDialect, paramTypes: ReadonlyMap<string, ParamType>) {
    this.checker = checker;
    this.dialect = dialect;
    this.paramTypes = paramTypes;
  }

  /** Numbers the placeholders in the order they appear in `sql`. */
  finish(sql: string): Statement {
    const slots: Slot[] = [];
    // Placeholders are marked with NUL, which no literal holds (normalize refuses it in strings).
    // oxlint-disable-next-line no-control-regex
    const text = sql.replaceAll(/\u0000(\d+)\u0000/g, (_, index: string) => {
      slots.push(this.slots[Number(index)]!);
      return this.dialect === "sqlite" ? "?" : `$${slots.length}`;
    });
    return { slots, sql: text };
  }

  private fresh() {
    this.aliases += 1;
    return `t${this.aliases}`;
  }

  slot(slot: Slot, cast?: string): string {
    this.slots.push(slot);
    const placeholder = marker(this.slots.length - 1);
    return this.dialect === "postgresql" && cast !== undefined
      ? `${placeholder}::${cast}`
      : placeholder;
  }

  /** The PostgreSQL type a param is cast to where nothing around it gives one (arithmetic, concat). */
  private castOf(name: string): string | undefined {
    const type = this.paramTypes.get(name);
    if (type === undefined) {
      return undefined;
    }
    if (type.scalar === "number") {
      return type.column === "integer"
        ? "bigint"
        : type.column === "real"
          ? "double precision"
          : "numeric";
    }
    return type.scalar === "string" ? "text" : type.scalar === "boolean" ? "boolean" : undefined;
  }

  private column(row: RowRef | undefined, name: string): string {
    if (row === undefined) {
      return "NULL";
    }
    return "alias" in row
      ? `${row.alias === "excluded" ? row.alias : row.alias}.${quote(name)}`
      : this.slot({ kind: "value", value: row.row[name] ?? null });
  }

  // -------------------------------------------------------------------------
  // Paths

  private walk(resolution: Resolution, env: Env): Source {
    let current = env.get(resolution.anchor.id);
    let scopeEnv = env;
    const items: string[] = [];
    const conds: string[] = [];
    for (const hop of resolution.hops) {
      const next = this.hop(hop, current, items, conds, scopeEnv);
      current = next.row;
      scopeEnv = next.env;
    }
    return {
      alias: current !== undefined && "alias" in current ? current.alias : undefined,
      conds,
      env: scopeEnv,
      items,
    };
  }

  private hop(
    hop: Hop,
    current: RowRef | undefined,
    items: string[],
    conds: string[],
    env: Env,
  ): { readonly env: Env; readonly row: RowRef } {
    switch (hop.kind) {
      case "new":
        return { env, row: { alias: "excluded" } };
      case "table": {
        const alias = this.fresh();
        items.push(`${this.table(hop.table)} AS ${alias}`);
        return { env, row: { alias } };
      }
      case "relation": {
        const alias = this.fresh();
        items.push(`${this.table(hop.table)} AS ${alias}`);
        for (const [local, remote] of hop.relation.on) {
          conds.push(`${alias}.${quote(remote)} = ${this.column(current, local)}`);
        }
        return { env, row: { alias } };
      }
      case "node": {
        const rows = this.nodeRows(hop.node, hop.scope, hop.inner.id, env);
        if (hop.node.limit === undefined) {
          items.push(...rows.items);
          conds.push(...rows.conds);
          return { env: rows.env, row: { alias: rows.alias! } };
        }
        // A limit applies to the node's own rows: they become a derived table.
        const alias = this.fresh();
        items.push(
          `(SELECT ${rows.alias}.* FROM ${rows.items.join(", ")}${where(rows.conds)} LIMIT ${hop.node.limit}) AS ${alias}`,
        );
        return { env: new Map(env).set(hop.inner.id, { alias }), row: { alias } };
      }
    }
  }

  table(name: string): string {
    const schema = this.checker.schema.tables[name]?.schema;
    return schema === undefined || this.dialect === "sqlite"
      ? quote(name)
      : `${quote(schema)}.${quote(name)}`;
  }

  /** The rows of a node: its `from` walked from the scope it is written in, and its `where`. */
  nodeRows(node: NodeExpr, scope: Scope, id: string, env: Env): Source {
    const resolution = this.checker.resolve(node.from, scope, []);
    const source = this.walk(resolution, env);
    const inner = this.checker.nodeScope(node, scope, id, []);
    const innerEnv =
      source.alias === undefined
        ? source.env
        : new Map(source.env).set(id, { alias: source.alias });
    const conds = [...source.conds];
    if (node.where !== undefined && inner.kind === "rows") {
      conds.push(this.expr(node.where, inner.scope, innerEnv));
    }
    return { alias: source.alias, conds, env: innerEnv, items: source.items };
  }

  /** A path that gives one value. */
  private path(path: string, scope: Scope, env: Env): string {
    const resolution = this.checker.resolve(path, scope, []);
    const { end } = resolution;
    if (resolution.hops.length === 0) {
      if (end.kind === "column") {
        return this.column(env.get(resolution.anchor.id), end.name);
      }
      if (end.kind === "field") {
        return this.expr(end.expr, end.scope, env);
      }
      return "NULL";
    }
    const source = this.walk(resolution, env);
    const value =
      end.kind === "column"
        ? `${source.alias}.${quote(end.name)}`
        : end.kind === "field"
          ? this.expr(end.expr, end.scope, source.env)
          : "NULL";
    return `(SELECT ${value}${from(source.items)}${where(source.conds)})`;
  }

  /** An aggregate over the set an expression gives: rows (count) or values. */
  private aggregate(fn: string, arg: Expr, scope: Scope, env: Env): string {
    const call = (value: string | undefined) =>
      fn === "count" ? `COUNT(${value ?? "*"})` : `${fn.toUpperCase()}(${value})`;
    if (arg.kind === "node") {
      const rows = this.nodeRows(arg, scope, `${scope.id}/~inline`, env);
      return arg.limit === undefined
        ? `(SELECT ${call(undefined)}${from(rows.items)}${where(rows.conds)})`
        : `(SELECT ${call(undefined)} FROM (SELECT 1 AS one${from(rows.items)}${where(rows.conds)} LIMIT ${arg.limit}) AS ${this.fresh()})`;
    }
    if (arg.kind !== "ref") {
      return `${call(this.expr(arg, scope, env))}`;
    }
    const resolution = this.checker.resolve(arg.path, scope, []);
    const source = this.walk(resolution, env);
    const { end } = resolution;
    const value =
      end.kind === "column"
        ? `${source.alias}.${quote(end.name)}`
        : end.kind === "field"
          ? this.expr(end.expr, end.scope, source.env)
          : undefined;
    return `(SELECT ${call(value)}${from(source.items)}${where(source.conds)})`;
  }

  // -------------------------------------------------------------------------
  // Expressions

  expr(expr: Expr, scope: Scope, env: Env): string {
    switch (expr.kind) {
      case "ref":
        return this.path(expr.path, scope, env);
      case "value":
        return literal(expr.value);
      case "param":
        return this.slot({ kind: "param", name: expr.name });
      case "aggregate":
        return this.aggregate(expr.fn, expr.arg, scope, env);
      case "node":
        return this.nodeJson(expr, scope, `${scope.id}/~inline`, env);
      case "call":
        return this.call(expr.fn, expr.args, scope, env);
    }
  }

  private operand(expr: Expr, scope: Scope, env: Env, cast: "number" | "text"): string {
    if (expr.kind === "param") {
      return this.slot(
        { kind: "param", name: expr.name },
        cast === "text" ? "text" : this.castOf(expr.name),
      );
    }
    const sql = this.expr(expr, scope, env);
    return cast === "text" && this.dialect === "postgresql" ? `CAST(${sql} AS TEXT)` : sql;
  }

  private call(fn: ScalarFn, args: readonly Expr[], scope: Scope, env: Env): string {
    const sql = args.map((arg) => this.expr(arg, scope, env));
    if (isIn(comparisons, fn)) {
      return `(${sql[0]} ${operators[fn]} ${sql[1]})`;
    }
    switch (fn) {
      case "isDistinct":
        return this.dialect === "sqlite"
          ? `(${sql[0]} IS NOT ${sql[1]})`
          : `(${sql[0]} IS DISTINCT FROM ${sql[1]})`;
      case "isNotDistinct":
        return this.dialect === "sqlite"
          ? `(${sql[0]} IS ${sql[1]})`
          : `(${sql[0]} IS NOT DISTINCT FROM ${sql[1]})`;
      case "isNull":
        return `(${sql[0]} IS NULL)`;
      case "and":
        return sql.length === 0 ? "TRUE" : `(${sql.join(" AND ")})`;
      case "or":
        return sql.length === 0 ? "FALSE" : `(${sql.join(" OR ")})`;
      case "not":
        return `(NOT ${sql[0]})`;
      case "concat":
        return `(${args.map((arg) => this.operand(arg, scope, env, "text")).join(" || ")})`;
      case "add":
      case "sub":
      case "mul":
      case "div":
        return `(${args.map((arg) => this.operand(arg, scope, env, "number")).join(` ${arithmeticOperators[fn]} `)})`;
      case "coalesce":
        return `COALESCE(${sql.join(", ")})`;
      case "required":
        // `required` compiles to nothing: a NULL fails the NOT NULL constraint it is written to.
        return sql[0]!;
      default:
        return "NULL";
    }
  }

  // -------------------------------------------------------------------------
  // Selection

  /** The JSON object of a selection, its fields read in `scope` (the row is in `env`). */
  object(select: Readonly<Record<string, Expr>> | null, scope: Scope, env: Env): string {
    const entries = Object.entries(select ?? {}).flatMap(([alias, field]) => {
      const value =
        field.kind === "node"
          ? this.nodeJson(field, scope, `${scope.id}/$${alias}`, env)
          : this.expr(field, scope, env);
      return [literal(alias), this.embed(value, field, scope)];
    });
    return this.dialect === "sqlite"
      ? `json_object(${entries.join(", ")})`
      : `json_build_object(${entries.join(", ")})`;
  }

  /** SQLite loses the JSON subtype across a subquery: a nested JSON text is parsed again. */
  private embed(sql: string, field: Expr, scope: Scope): string {
    const type = field.kind === "node" ? undefined : this.checker.typeOf(field, scope, []);
    const json = field.kind === "node" || (type?.kind === "value" && type.type.scalar === "json");
    if (this.dialect === "sqlite") {
      return json ? `json(${sql})` : sql;
    }
    return type?.kind === "value" && type.type.column === "decimal" ? `CAST(${sql} AS TEXT)` : sql;
  }

  /** A selected node: an array of objects (`many`), or one object or NULL (`one`). */
  nodeJson(node: NodeExpr, scope: Scope, id: string, env: Env): string {
    const rows = this.nodeRows(node, scope, id, env);
    const inner = this.checker.nodeScope(node, scope, id, []);
    if (inner.kind !== "rows") {
      return "NULL";
    }
    const object = this.object(node.select, inner.scope, rows.env);
    const limit = node.limit === undefined ? "" : ` LIMIT ${node.limit}`;
    if (!inner.many) {
      return `(SELECT ${object}${from(rows.items)}${where(rows.conds)}${inner.nullable || limit !== "" ? limit || " LIMIT 1" : ""})`;
    }
    const alias = this.fresh();
    const rowsSql = `(SELECT ${object} AS o${from(rows.items)}${where(rows.conds)}${limit}) AS ${alias}`;
    return this.dialect === "sqlite"
      ? `(SELECT json_group_array(json(${alias}.o)) FROM ${rowsSql})`
      : `(SELECT COALESCE(json_agg(${alias}.o), '[]'::json) FROM ${rowsSql})`;
  }

  query(query: Query): Statement {
    const scope = this.checker.queryScope(query);
    return this.finish(`SELECT ${this.object(query, scope, new Map())} AS result`);
  }
}

const from = (items: readonly string[]) => (items.length === 0 ? "" : ` FROM ${items.join(", ")}`);
const where = (conds: readonly string[]) =>
  conds.length === 0 ? "" : ` WHERE ${conds.join(" AND ")}`;

/** The decoding shape of a selection, from the checker's types. */
export const shapeOf = (
  checker: Checker,
  select: Readonly<Record<string, Expr>> | null,
  scope: Scope,
): Readonly<Record<string, Shape>> =>
  Object.fromEntries(
    Object.entries(select ?? {}).map(([alias, field]): [string, Shape] => {
      if (field.kind === "node") {
        const rows: Result = checker.nodeScope(field, scope, `${scope.id}/$${alias}`, []);
        return rows.kind === "rows"
          ? [
              alias,
              {
                fields: shapeOf(checker, field.select, rows.scope),
                kind: "object",
                many: rows.many,
                nullable: !rows.many && rows.nullable,
              },
            ]
          : [alias, { kind: "value", type: { nullable: true, scalar: "unknown" } }];
      }
      const type = checker.typeOf(field, scope, []);
      return [
        alias,
        {
          kind: "value",
          type: type.kind === "value" ? type.type : { nullable: true, scalar: "unknown" },
        },
      ];
    }),
  );
