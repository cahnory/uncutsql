// Checked definitions → SQL. A node is a correlated subquery that aggregates its rows as JSON; a
// path is a chain of joins from the row it starts at; a `$alias` that names a value is inlined
// where it is defined. Literals are written in the SQL, params are placeholders.
import { comparisons, isNonZero, textTests } from "./ast.ts";
import type {
  arithmetics,
  Bound,
  CreateRow,
  Expr,
  Lock,
  NodeExpr,
  OrderItem,
  Query,
  ScalarFn,
} from "./ast.ts";
import { FROM_ID, isCut } from "./check.ts";
import type { Checker, Hop, ParamType, Resolution, Result, Scope, ValueType } from "./check.ts";
import type { SqlDialect } from "./schema.ts";

/** A placeholder's value: a named param, or a value the run already knows (a row just written). */
export type Slot =
  /** A foreign key a relation's row fills, known once that row is written (see Execution.fills). */
  | { readonly kind: "fill"; readonly name: string }
  | { readonly kind: "param"; readonly name: string }
  | { readonly kind: "value"; readonly value: unknown };

export interface Statement {
  /**
   * The tables of the nodes it locks. PostgreSQL locks them in the SQL (`FOR UPDATE OF`); SQLite
   * has no row locks, it takes the database's write lock first (see runQuery).
   */
  readonly locks?: readonly { readonly onLocked: Lock["onLocked"]; readonly table: string }[];
  readonly slots: readonly Slot[];
  readonly sql: string;
}

const lockSql = {
  keyShare: "KEY SHARE",
  noKeyUpdate: "NO KEY UPDATE",
  share: "SHARE",
  update: "UPDATE",
} as const;

/** How a read value comes back from the JSON: what to decode it as. */
export type Shape =
  | {
      readonly fields: Readonly<Record<string, Shape>>;
      readonly kind: "object";
      readonly many: boolean;
      readonly nullable: boolean;
    }
  | { readonly kind: "value"; readonly many?: true; readonly type: ValueType };

/**
 * What a scope's row is when compiling: a SQL alias of the statement, or a row the run already
 * has in hand (the parent row of a nested create), whose columns become placeholder values.
 */
export type RowRef =
  | {
      readonly alias: string;
      /**
       * The values an update writes to the row's columns, by name: a relation of the row is
       * joined on them, as the row is after the update (its own columns still read as before).
       */
      readonly written?: (column: string) => string | undefined;
    }
  | {
      readonly row: Readonly<Record<string, unknown>>;
      /** The values a row being created is given, by column (see `written` above). */
      readonly written?: (column: string) => string | undefined;
    };
export type Env = ReadonlyMap<string, RowRef>;

const marker = (index: number) => `\u0000${index}\u0000`;

/**
 * Text compiled first in a compiler of its own, with what it took from it: compiled once, it
 * starts the statements of later runs (`Compiler.resuming`) without being compiled again.
 */
export interface Fragment {
  readonly aliases: number;
  readonly locks: readonly { readonly onLocked: Lock["onLocked"]; readonly table: string }[];
  readonly slots: readonly Slot[];
  /** With its placeholders still marked, numbered from 0. */
  readonly sql: string;
}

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
  /** The rows the walk went through, in order (a node's own rows have none). */
  readonly rows?: readonly {
    readonly alias: string;
    readonly columns: Scope["columns"];
    readonly key: readonly string[] | undefined;
  }[];
}

/** One compiled sort key. */
interface Key {
  readonly direction: "ASC" | "DESC";
  readonly sql: string;
}

/** The rows of a node, with what reads its sort keys (compiled only where the order matters). */
interface NodeRows extends Source {
  readonly order: () => readonly Key[];
}

/**
 * A grouped node being compiled: its rows' keys and aggregate arguments become the columns of a
 * derived table (`k1...`, `a1...`) that the outer query groups by and aggregates.
 */
interface Group {
  readonly alias: string;
  readonly args: string[];
  readonly rows: Scope;
  readonly rowsEnv: Env;
}

export class Compiler {
  private aliases = 0;
  private readonly groups = new Map<string, Group>();
  private readonly slots: Slot[] = [];
  private readonly locks: { onLocked: Lock["onLocked"]; table: string }[] = [];

  readonly checker: Checker;
  readonly dialect: SqlDialect;
  private readonly paramTypes: ReadonlyMap<string, ParamType>;
  /** The definition targets several dialects: text is ordered by its bytes on each of them. */
  private readonly portable: boolean;

  constructor(
    checker: Checker,
    dialect: SqlDialect,
    paramTypes: ReadonlyMap<string, ParamType>,
    targets: readonly SqlDialect[],
  ) {
    this.checker = checker;
    this.dialect = dialect;
    this.paramTypes = paramTypes;
    this.portable = targets.length > 1;
  }

  /**
   * Text where its order matters (sorts, ranges, min and max). Each database orders it by its own
   * collation: across targets, by its bytes, which SQLite's BINARY and PostgreSQL's "C" agree on.
   * Equality needs none: a deterministic collation compares bytes.
   */
  private ordered(sql: string, text: boolean): string {
    return !this.portable || !text
      ? sql
      : `${sql} COLLATE ${this.dialect === "sqlite" ? "BINARY" : '"C"'}`;
  }

  /** Text, or a string of another column type (a date, a time): those take no collation. */
  private textOf(expr: Expr, scope: Scope): "other" | "text" | undefined {
    const type = this.checker.typeOf(expr, scope, []);
    if (type.kind !== "value" || type.type.scalar !== "string") {
      return undefined;
    }
    return type.type.column === undefined || type.type.column === "text" ? "text" : "other";
  }

  private isText(expr: Expr, scope: Scope): boolean {
    return this.textOf(expr, scope) === "text";
  }

  /** The columns of a table, and its first key. */
  private tableKey(name: string): {
    columns: Scope["columns"];
    key: readonly string[] | undefined;
  } {
    const table = this.checker.schema.tables[name];
    return { columns: table?.columns ?? {}, key: table?.keys[0] };
  }

  /** A column of a table, or of a derived row, that holds text. */
  private isTextColumn(columns: Scope["columns"], name: string): boolean {
    const column = columns[name];
    return column === undefined
      ? false
      : "scalar" in column
        ? column.scalar === "string" && (column.column === undefined || column.column === "text")
        : column.type === "text";
  }

  /** `sql`, compiled first in this compiler, as a fragment to start later statements with. */
  fragment(sql: string): Fragment {
    return { aliases: this.aliases, locks: [...this.locks], slots: [...this.slots], sql };
  }

  /**
   * A compiler that starts with `fragment`, as the compiler it was compiled in was after it: its
   * placeholders keep their numbers, the aliases it took stay taken.
   */
  static resuming(
    fragment: Fragment,
    checker: Checker,
    dialect: SqlDialect,
    paramTypes: ReadonlyMap<string, ParamType>,
    targets: readonly SqlDialect[],
  ): Compiler {
    const compiler = new Compiler(checker, dialect, paramTypes, targets);
    compiler.aliases = fragment.aliases;
    compiler.locks.push(...fragment.locks);
    compiler.slots.push(...fragment.slots);
    return compiler;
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
    return { ...(this.locks.length === 0 ? {} : { locks: [...this.locks] }), slots, sql: text };
  }

  /** Locks the rows of a node, those of its own table (`OF`), not those its path walks through. */
  private lock(node: NodeExpr, alias: string | undefined, table: string | null): string {
    if (node.lock === undefined || alias === undefined || table === null) {
      return "";
    }
    this.locks.push({ onLocked: node.lock.onLocked, table: this.table(table) });
    if (this.dialect === "sqlite") {
      return "";
    }
    const wait = { fail: " NOWAIT", skip: " SKIP LOCKED", wait: "" }[node.lock.onLocked];
    return ` FOR ${lockSql[node.lock.strength]} OF ${alias}${wait}`;
  }

  private fresh() {
    this.aliases += 1;
    return `t${this.aliases}`;
  }

  /** The placeholders compiled so far. */
  get slotCount(): number {
    return this.slots.length;
  }

  /** Forgets the placeholders compiled after the first `count` (a statement that will not be sent). */
  dropSlots(count: number): void {
    this.slots.length = count;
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
    const rows: {
      readonly alias: string;
      readonly columns: Scope["columns"];
      readonly key: readonly string[] | undefined;
    }[] = [];
    for (const hop of resolution.hops) {
      const next = this.hop(hop, current, items, conds, scopeEnv);
      current = next.row;
      scopeEnv = next.env;
      if ("alias" in next.row && hop.kind !== "new") {
        rows.push({
          alias: next.row.alias,
          ...(hop.kind === "node"
            ? { columns: hop.inner.columns, key: hop.inner.keys[0] }
            : this.tableKey(hop.table)),
        });
      }
    }
    return {
      alias: current !== undefined && "alias" in current ? current.alias : undefined,
      conds,
      env: scopeEnv,
      items,
      rows,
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
          const written =
            current !== undefined && "written" in current ? current.written?.(local) : undefined;
          conds.push(`${alias}.${quote(remote)} = ${written ?? this.column(current, local)}`);
        }
        return { env, row: { alias } };
      }
      case "node": {
        const rows = this.nodeRows(hop.node, hop.scope, hop.inner.id, env);
        if (!isCut(hop.node)) {
          items.push(...rows.items);
          conds.push(...rows.conds);
          return { env: rows.env, row: { alias: rows.alias! } };
        }
        // A limit or an offset applies to the node's own rows: they become a derived table.
        const alias = this.fresh();
        // `*` leaves hidden columns out: they are named, for the paths that read them.
        const hidden = Object.entries(hop.inner.columns).flatMap(([name, column]) =>
          "hidden" in column && column.hidden
            ? [`, ${rows.alias}.${quote(name)} AS ${quote(name)}`]
            : [],
        );
        items.push(
          derivedTable(
            `${rows.alias}.*${hidden.join("")}`,
            `${from(rows.items)}${where(rows.conds)}${orderBy(rows.order())}${this.bounds(hop.node)}`,
            alias,
          ),
        );
        return { env: new Map(env).set(hop.inner.id, { alias }), row: { alias } };
      }
    }
  }

  table(name: string): string {
    const table = this.checker.schema.tables[name];
    const sql = quote(table?.name ?? name);
    return table?.schema === undefined || this.dialect === "sqlite"
      ? sql
      : `${quote(table.schema)}.${sql}`;
  }

  /** The rows of a node: its `from` walked from the scope it is written in, and its `where`. */
  nodeRows(node: NodeExpr, scope: Scope, id: string, env: Env): NodeRows {
    const source =
      typeof node.from === "string"
        ? this.walk(this.checker.resolve(node.from, scope, []), env)
        : this.derivedSource(node.from, scope, `${id}/~source`, env);
    const inner = this.checker.nodeScope(node, scope, id, []);
    const innerEnv =
      source.alias === undefined
        ? source.env
        : new Map(source.env).set(id, { alias: source.alias });
    const conds = [...source.conds];
    if (node.where !== undefined && inner.kind === "rows") {
      conds.push(this.expr(node.where, inner.scope, innerEnv));
    }
    if (node.after !== undefined && inner.kind === "rows") {
      conds.push(this.after(node, node.after, inner.scope, innerEnv));
    }
    // A literal sorts nothing, and a bare integer in ORDER BY would name an output column. The key
    // of the rows comes last: rows the orderBy leaves equal, or all of them without one, come in
    // the same order on every database (a key-less table keeps the engine's order).
    const order = () => {
      if (inner.kind !== "rows") {
        return [];
      }
      const written = (node.orderBy ?? []).filter((item) => item.expr.kind !== "value");
      const sorted = new Set(
        written.flatMap((item) => (item.expr.kind === "ref" ? [item.expr.path] : [])),
      );
      const { columns } = inner.scope;
      const key = inner.scope.keys[0] ?? [];
      return [
        ...written.map((item): Key => ({
          direction: item.direction === "asc" ? "ASC" : "DESC",
          sql: this.ordered(
            this.expr(item.expr, inner.scope, innerEnv),
            this.isText(item.expr, inner.scope),
          ),
        })),
        ...(source.alias === undefined
          ? []
          : key
              .filter((name) => !sorted.has(name))
              .map((name): Key => ({
                direction: "ASC",
                sql: this.ordered(
                  `${source.alias}.${quote(name)}`,
                  this.isTextColumn(columns, name),
                ),
              }))),
      ];
    };
    return { alias: source.alias, conds, env: innerEnv, items: source.items, order };
  }

  /** A source projects SQL values using its field aliases. The reader embeds them when decoded. */
  private derivedSource(node: NodeExpr, scope: Scope, id: string, env: Env): Source {
    const projection = (inner: Scope, innerEnv: Env) =>
      Object.entries(node.select ?? {})
        .map(([name, field]) => `${this.expr(field, inner, innerEnv)} AS ${quote(name)}`)
        .join(", ") || "1";
    let columns: string;
    let clauses: string;
    if (node.groupBy === undefined) {
      const rows = this.nodeRows(node, scope, id, env);
      const inner = this.checker.nodeScope(node, scope, id, []);
      columns = inner.kind === "rows" ? projection(inner.scope, rows.env) : "1";
      clauses = `${from(rows.items)}${where(rows.conds)}${orderBy(rows.order())}`;
    } else {
      const grouped = this.groupedRows(node, node.groupBy, scope, id, env, projection);
      columns = grouped.columns;
      clauses = `${grouped.clauses}${orderBy(grouped.order)}`;
    }
    const alias = this.fresh();
    return {
      alias,
      conds: [],
      env,
      items: [derivedTable(columns, clauses + this.bounds(node), alias)],
    };
  }

  /**
   * The rows after the cursor in the node's order: a row comes after it when its sort keys equal the
   * cursor's up to one key that comes after the cursor's. NULL sorts last in both directions: a
   * cursor on NULL has nothing after it on that key, and NULL comes after any value.
   */
  private after(node: NodeExpr, after: readonly Expr[], scope: Scope, env: Env): string {
    const keys = (node.orderBy ?? []).flatMap((item, index) => {
      const cursor = after[index];
      if (item.expr.kind === "value" || cursor === undefined) {
        return []; // A literal sorts nothing.
      }
      const type = this.checker.typeOf(item.expr, scope, []);
      const nullable = type.kind === "value" && type.type.nullable;
      return [{ cursor, direction: item.direction, expr: item.expr, nullable }];
    });
    const value = (cursor: Expr, cast: boolean) =>
      cursor.kind === "param"
        ? this.slot(
            { kind: "param", name: cursor.name },
            cast ? (this.castOf(cursor.name) ?? "text") : undefined,
          )
        : this.expr(cursor, scope, env);
    const equal = ({ cursor, expr, nullable }: (typeof keys)[number]) => {
      const sql = this.expr(expr, scope, env);
      if (!nullable) {
        return `${sql} = ${value(cursor, false)}`;
      }
      return this.dialect === "sqlite"
        ? `${sql} IS ${value(cursor, false)}`
        : `${sql} IS NOT DISTINCT FROM ${value(cursor, false)}`;
    };
    const beyond = ({ cursor, direction, expr, nullable }: (typeof keys)[number]) => {
      const sql = this.ordered(this.expr(expr, scope, env), this.isText(expr, scope));
      const compared = `${sql} ${direction === "asc" ? ">" : "<"} ${value(cursor, false)}`;
      return nullable
        ? `(${value(cursor, true)} IS NOT NULL AND (${compared} OR ${this.expr(expr, scope, env)} IS NULL))`
        : compared;
    };
    const branches = keys.map((key, index) =>
      [...keys.slice(0, index).map(equal), beyond(key)].join(" AND "),
    );
    return branches.length === 0
      ? "TRUE"
      : `(${branches.map((branch) => `(${branch})`).join(" OR ")})`;
  }

  private bound(bound: Bound): string {
    return typeof bound === "number"
      ? String(bound)
      : this.slot({ kind: "param", name: bound.param });
  }

  /**
   * `ORDER BY ... LIMIT n` of the rows an update or a delete writes at most: sorted as a node's
   * rows are (NULL last, text by its bytes across targets).
   */
  limited(order: readonly OrderItem[], limit: Bound, scope: Scope, env: Env): string {
    const keys = order
      .filter((item) => item.expr.kind !== "value")
      .map((item): Key => ({
        direction: item.direction === "asc" ? "ASC" : "DESC",
        sql: this.ordered(this.expr(item.expr, scope, env), this.isText(item.expr, scope)),
      }));
    return `${orderBy(keys)} LIMIT ${this.bound(limit)}`;
  }

  /** `LIMIT` and `OFFSET`; SQLite needs a `LIMIT` before an `OFFSET` (-1 is none). */
  private bounds(node: NodeExpr): string {
    const limit = node.limit === undefined ? undefined : this.bound(node.limit);
    if (node.offset === undefined) {
      return limit === undefined ? "" : ` LIMIT ${limit}`;
    }
    const all = this.dialect === "sqlite" ? "-1" : "ALL";
    return ` LIMIT ${limit ?? all} OFFSET ${this.bound(node.offset)}`;
  }

  /**
   * `INSERT INTO t (columns) SELECT values FROM source` of a create with `from`: one statement for
   * all the rows. With a conflict, SQLite cannot parse `ON CONFLICT` after a bare `FROM` (it reads
   * it as a join's `ON`): a `WHERE` or an `ORDER BY` comes first. The rows then come in a total
   * order (a select-less node's `orderBy` then its key; a source with a `select`, the key it keeps),
   * so that the first of the rows with a key is the one written.
   */
  insertSelect(
    table: string,
    source: string | NodeExpr,
    row: CreateRow,
    conflict: boolean,
    /** Under the row of a relation: that row (`..`) and the values its relation fills. */
    under?: {
      readonly env: Env;
      readonly filled: readonly (readonly [string, unknown])[];
      readonly scope: Scope;
    },
  ): string {
    const { node } = this.checker.fromNode(source);
    const root = under?.scope ?? this.checker.mutationRoot();
    const env: Env = under?.env ?? new Map();
    const names = [...(under?.filled ?? []).map(([name]) => name), ...Object.keys(row.columns)];
    const given = (under?.filled ?? []).map(([, value]) => this.slot({ kind: "value", value }));
    const project = (inner: Scope, innerEnv: Env) =>
      [
        ...given,
        ...Object.values(row.columns).map((expr) =>
          this.expr(expr, { ...inner, write: "values" }, innerEnv),
        ),
      ].join(", ");
    const ordered = conflict || node.orderBy !== undefined || isCut(node);
    let columns: string;
    let clauses: string;
    if (node.groupBy === undefined) {
      const rows = this.nodeRows(node, root, FROM_ID, env);
      const inner = this.checker.nodeScope(node, root, FROM_ID, []);
      columns = inner.kind === "rows" ? project(inner.scope, rows.env) : "1";
      clauses = `${from(rows.items)}${rows.conds.length === 0 && conflict ? " WHERE TRUE" : where(rows.conds)}${ordered ? orderBy(rows.order()) : ""}`;
    } else {
      const grouped = this.groupedRows(node, node.groupBy, root, FROM_ID, env, project);
      columns = grouped.columns;
      clauses = `${grouped.clauses}${ordered ? orderBy(grouped.order) : ""}`;
    }
    return `INSERT INTO ${this.table(table)} (${names.map(quote).join(", ")}) SELECT ${columns}${clauses}${this.bounds(node)}`;
  }

  /** A path that gives one value. */
  private path(path: string, scope: Scope, env: Env): string {
    const resolution = this.checker.resolve(path, scope, []);
    const { end } = resolution;
    if (end.kind === "key") {
      const group = this.groups.get(resolution.anchor.id);
      return group === undefined ? "NULL" : `${group.alias}.k${end.index + 1}`;
    }
    if (resolution.hops.length === 0) {
      if (end.kind === "column") {
        return this.column(env.get(resolution.anchor.id), end.name);
      }
      if (end.kind === "field") {
        return "name" in end
          ? this.column(env.get(resolution.anchor.id), end.name)
          : this.expr(end.expr, end.scope, env);
      }
      return "NULL";
    }
    const { source, value } = this.walked(resolution, env);
    return `(SELECT ${value ?? "NULL"}${from(source.items)}${where(source.conds)})`;
  }

  /**
   * A path walked from its scope: the rows it goes through, and the value it ends on (a column,
   * a selected field), or `undefined` when it ends on rows.
   */
  private walked(
    resolution: Resolution,
    env: Env,
  ): { readonly source: Source; readonly value: string | undefined } {
    const source = this.walk(resolution, env);
    const { end } = resolution;
    const value =
      "name" in end
        ? this.column(
            source.alias === undefined ? env.get(resolution.anchor.id) : { alias: source.alias },
            end.name,
          )
        : end.kind === "field"
          ? this.expr(end.expr, end.scope, source.env)
          : undefined;
    return { source, value };
  }

  /** An aggregate over the set an expression gives: rows (count) or values. */
  private aggregate(fn: string, arg: Expr, scope: Scope, env: Env): string {
    const call = (value: string | undefined) =>
      fn === "exists"
        ? "1"
        : fn === "count"
          ? `COUNT(${value ?? "*"})`
          : fn === "countDistinct"
            ? `COUNT(DISTINCT ${value})`
            : fn === "sumDistinct"
              ? `SUM(DISTINCT ${value})`
              : fn === "avgDistinct"
                ? `AVG(DISTINCT ${value})`
                : `${fn.toUpperCase()}(${value})`;
    const text = (fn === "min" || fn === "max") && this.isText(arg, scope);
    const group = scope.group === undefined ? undefined : this.groups.get(scope.id);
    if (group !== undefined) {
      // Over a group: `.` is its rows, any other path a column of the derived table.
      const rows = this.checker.typeOf(arg, scope, []).kind === "rows";
      if (rows) {
        return fn === "exists" ? "TRUE" : "COUNT(*)";
      }
      const path = arg.kind === "ref" ? arg.path.replace(/^(\.\/)+/, "") : "";
      group.args.push(this.expr({ kind: "ref", path }, group.rows, group.rowsEnv));
      const column = `${group.alias}.a${group.args.length}`;
      return fn === "exists" ? `(COUNT(${column}) > 0)` : call(this.ordered(column, text));
    }
    // `exists` stops at the first row instead of counting them all.
    const wrap = (select: string) => (fn === "exists" ? `EXISTS ${select}` : select);
    if (arg.kind === "node") {
      const rows = this.nodeRows(arg, scope, `${scope.id}/~inline`, env);
      return wrap(
        isCut(arg)
          ? `(SELECT ${call(undefined)} FROM (SELECT 1 AS one${from(rows.items)}${where(rows.conds)}${orderBy(rows.order())}${this.bounds(arg)}) AS ${this.fresh()})`
          : `(SELECT ${call(undefined)}${from(rows.items)}${where(rows.conds)})`,
      );
    }
    if (arg.kind !== "ref") {
      return `${call(this.ordered(this.expr(arg, scope, env), text))}`;
    }
    const { source, value } = this.walked(this.checker.resolve(arg.path, scope, []), env);
    return wrap(
      `(SELECT ${call(value === undefined ? undefined : this.ordered(value, text))}${from(source.items)}${where(source.conds)})`,
    );
  }

  /** The values a path gives across a `many` relation, as a subquery. */
  private values(path: string, scope: Scope, env: Env): string {
    const { source, value } = this.walked(this.checker.resolve(path, scope, []), env);
    return `(SELECT ${value ?? "NULL"}${from(source.items)}${where(source.conds)})`;
  }

  /** `in`: a list of values, a list param, or the values of a path. */
  private inList(args: readonly Expr[], scope: Scope, env: Env): string {
    const [left, right] = args as [Expr, Expr];
    const value = this.expr(left, scope, env);
    if (right.kind === "list") {
      return right.items.length === 0
        ? "FALSE"
        : `(${value} IN (${right.items.map((item) => this.expr(item, scope, env)).join(", ")}))`;
    }
    if (right.kind === "param") {
      const slot = this.slot({ kind: "param", name: right.name });
      return this.dialect === "sqlite"
        ? `(${value} IN (SELECT value FROM json_each(${slot})))`
        : `(${value} = ANY(${slot}::${this.castOf(right.name) ?? "text"}[]))`;
    }
    return right.kind === "ref" ? `(${value} IN ${this.values(right.path, scope, env)})` : "NULL";
  }

  /**
   * Exact, case-sensitive text tests, without pattern characters: `LIKE` differs between engines
   * (case folding, escapes), these do not. Operands that may be NULL give NULL.
   */
  private textTest(fn: string, args: readonly Expr[], scope: Scope, env: Env): string {
    const [text, part] = args.map((arg) => this.operand(arg, scope, env, "text")) as [
      string,
      string,
    ];
    if (this.dialect === "postgresql") {
      return fn === "startsWith"
        ? `starts_with(${text}, ${part})`
        : fn === "contains"
          ? `(strpos(${text}, ${part}) > 0)`
          : `(right(${text}, length(${part})) = ${part})`;
    }
    return fn === "startsWith"
      ? `(substr(${text}, 1, length(${part})) = ${part} COLLATE BINARY)`
      : fn === "contains"
        ? `(instr(${text}, ${part}) > 0)`
        : `(length(${part}) = 0 OR substr(${text}, -length(${part})) = ${part} COLLATE BINARY)`;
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
      case "list":
        return `(${expr.items.map((item) => this.expr(item, scope, env)).join(", ")})`;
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

  /** A boolean reads `true` or `false` in a text, as PostgreSQL writes it (SQLite has 1 and 0). */
  private concatOperand(arg: Expr, scope: Scope, env: Env): string {
    const type = this.checker.typeOf(arg, scope, []);
    if (this.dialect === "sqlite" && type.kind === "value" && type.type.scalar === "boolean") {
      const sql = this.expr(arg, scope, env);
      return `(CASE WHEN ${sql} THEN 'true' WHEN NOT ${sql} THEN 'false' END)`;
    }
    return this.operand(arg, scope, env, "text");
  }

  private call(fn: ScalarFn, args: readonly Expr[], scope: Scope, env: Env): string {
    if (fn === "in") {
      return this.inList(args, scope, env);
    }
    if (isIn(textTests, fn)) {
      return this.textTest(fn, args, scope, env);
    }
    const sql = args.map((arg) => this.expr(arg, scope, env));
    if (isIn(comparisons, fn)) {
      const kinds = args.map((arg) => this.textOf(arg, scope));
      const range =
        fn !== "eq" && fn !== "neq" && kinds.includes("text") && !kinds.includes("other");
      return `(${this.ordered(sql[0]!, range)} ${operators[fn]} ${sql[1]})`;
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
        return `(${args.map((arg) => this.concatOperand(arg, scope, env)).join(" || ")})`;
      case "add":
      case "sub":
      case "mul":
        return `(${args.map((arg) => this.operand(arg, scope, env, "number")).join(` ${arithmeticOperators[fn]} `)})`;
      case "div":
        // Dividing by zero gives NULL: SQLite does, PostgreSQL fails the statement.
        return `(${args
          .map((arg, index) => {
            const operand = this.operand(arg, scope, env, "number");
            return index === 0 || isNonZero(arg) ? operand : `NULLIF(${operand}, 0)`;
          })
          .join(" / ")})`;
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
      if (field.kind === "ref" && this.isValueSet(field, scope)) {
        const array = this.valuesJson(field.path, field, scope, env);
        return [literal(alias), this.dialect === "sqlite" ? `json(${array})` : array];
      }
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

  private isValueSet(field: Expr, scope: Scope): boolean {
    const type = this.checker.typeOf(field, scope, []);
    return type.kind === "value" && type.many;
  }

  /**
   * A set of values as a JSON array, in the order of the walk: by the key of each row it goes
   * through, first hop first (the order of strings depends on each engine's collation, a key's
   * does not). Rows without a key add the value itself.
   */
  private valuesJson(path: string, field: Expr, scope: Scope, env: Env): string {
    const walked = this.walked(this.checker.resolve(path, scope, []), env);
    const { source } = walked;
    const value = walked.value ?? "NULL";
    const keyed = source.rows ?? [];
    const keys: readonly Key[] = [
      ...keyed.flatMap(({ alias, columns, key }) =>
        (key ?? []).map((name): Key => ({
          direction: "ASC",
          sql: this.ordered(`${alias}.${quote(name)}`, this.isTextColumn(columns, name)),
        })),
      ),
      ...(keyed.every(({ key }) => key !== undefined) && keyed.length > 0
        ? []
        : [{ direction: "ASC" as const, sql: this.ordered(value, this.isText(field, scope)) }]),
    ];
    const item = this.embed(value, field, scope);
    const rows = `${from(source.items)}${where(source.conds)}`;
    return this.dialect === "sqlite"
      ? `(SELECT json_group_array(${item}${orderBy(keys)})${rows})`
      : `(SELECT COALESCE(json_agg(${item}${orderBy(keys)}), '[]'::json)${rows})`;
  }

  /**
   * A value as the JSON object holds it. SQLite loses the JSON subtype across a subquery: a nested
   * JSON text is parsed again. A decimal or a wide integer travels as text: a JSON number would be
   * rounded to a double by the parser (a decimal stays a string, a wide integer is checked).
   */
  private embed(sql: string, field: Expr, scope: Scope): string {
    const type = field.kind === "node" ? undefined : this.checker.typeOf(field, scope, []);
    const value = type?.kind === "value" ? type.type : undefined;
    if (field.kind === "node" || value?.scalar === "json") {
      return this.dialect === "sqlite" ? `json(${sql})` : sql;
    }
    // JSON holds no bytes (SQLite refuses a BLOB): they travel as hex.
    if (value?.scalar === "binary") {
      return this.dialect === "sqlite" ? `hex(${sql})` : `encode(${sql}, 'hex')`;
    }
    return value?.column === "decimal" || value?.wide === true ? `CAST(${sql} AS TEXT)` : sql;
  }

  /** A selected node: an array of objects (`many`), or one object or NULL (`one`). */
  nodeJson(node: NodeExpr, scope: Scope, id: string, env: Env): string {
    if (node.groupBy !== undefined) {
      return this.groupedJson(node, node.groupBy, scope, id, env);
    }
    const rows = this.nodeRows(node, scope, id, env);
    const inner = this.checker.nodeScope(node, scope, id, []);
    if (inner.kind !== "rows") {
      return "NULL";
    }
    const object = this.object(node.select, inner.scope, rows.env);
    if (!inner.many) {
      const cut = isCut(node) ? this.bounds(node) : inner.nullable ? " LIMIT 1" : "";
      const lock = this.lock(node, rows.alias, inner.scope.table);
      return `(SELECT ${object}${from(rows.items)}${where(rows.conds)}${cut === "" ? "" : orderBy(rows.order())}${cut}${lock})`;
    }
    const keys = rows.order();
    // The sort keys are columns of the rows, read again by the aggregate: a JSON aggregate keeps no
    // order from its subquery, only its own ORDER BY (SQLite 3.44).
    const alias = this.fresh();
    const named = keys.map((key, index) => ({ ...key, sql: `k${index + 1}` }));
    const columns = keys.map((key, index) => `, ${key.sql} AS k${index + 1}`).join("");
    const cut = isCut(node) ? `${orderBy(named)}${this.bounds(node)}` : "";
    const lock = this.lock(node, rows.alias, inner.scope.table);
    const rowsSql = derivedTable(
      `${object} AS o${columns}`,
      `${from(rows.items)}${where(rows.conds)}${cut}${lock}`,
      alias,
    );
    const aggregateOrder = orderBy(named.map((key) => ({ ...key, sql: `${alias}.${key.sql}` })));
    return this.dialect === "sqlite"
      ? `(SELECT json_group_array(json(${alias}.o)${aggregateOrder}) FROM ${rowsSql})`
      : `(SELECT COALESCE(json_agg(${alias}.o${aggregateOrder}), '[]'::json) FROM ${rowsSql})`;
  }

  /**
   * A grouped node: its rows (from, where) with the values it groups by and aggregates as the
   * columns of a derived table, grouped, kept by `having` and `after`, sorted by its orderBy then by
   * its keys, cut by limit and offset, as a JSON array.
   */
  private groupedJson(
    node: NodeExpr,
    groupBy: readonly Expr[],
    scope: Scope,
    id: string,
    env: Env,
  ): string {
    const { clauses, columns, order } = this.groupedRows(
      node,
      groupBy,
      scope,
      id,
      env,
      (inner, innerEnv) => this.object(node.select, inner, innerEnv),
    );
    const named = order.map((key, index) => ({ ...key, sql: `s${index + 1}` }));
    const sorts = order.map((key, index) => `, ${key.sql} AS s${index + 1}`).join("");
    const cut = isCut(node) ? `${orderBy(named)}${this.bounds(node)}` : "";
    const outer = this.fresh();
    const groupsSql = derivedTable(`${columns} AS o${sorts}`, clauses + cut, outer);
    const aggregateOrder = orderBy(named.map((key) => ({ ...key, sql: `${outer}.${key.sql}` })));
    return this.dialect === "sqlite"
      ? `(SELECT json_group_array(json(${outer}.o)${aggregateOrder}) FROM ${groupsSql})`
      : `(SELECT COALESCE(json_agg(${outer}.o${aggregateOrder}), '[]'::json) FROM ${groupsSql})`;
  }

  private groupedRows(
    node: NodeExpr,
    groupBy: readonly Expr[],
    scope: Scope,
    id: string,
    env: Env,
    project: (inner: Scope, innerEnv: Env) => string,
  ): { readonly clauses: string; readonly columns: string; readonly order: readonly Key[] } {
    const inner = this.checker.nodeScope(node, scope, id, []);
    if (inner.kind !== "rows" || inner.scope.group === undefined) {
      return { clauses: "", columns: "NULL", order: [] };
    }
    const each = inner.scope.group.rows;
    const rows = this.nodeRows(
      {
        from: node.from,
        kind: "node",
        select: null,
        ...(node.where === undefined ? {} : { where: node.where }),
      },
      scope,
      each.id,
      env,
    );
    const alias = this.fresh();
    const group: Group = { alias, args: [], rows: each, rowsEnv: rows.env };
    this.groups.set(id, group);
    const keys = groupBy.map((key) => this.expr(key, each, rows.env));
    const groupEnv = new Map(env).set(id, { alias });
    const projection = project(inner.scope, groupEnv);
    const kept = [
      ...(node.having === undefined ? [] : [this.expr(node.having, inner.scope, groupEnv)]),
      ...(node.after === undefined ? [] : [this.after(node, node.after, inner.scope, groupEnv)]),
    ];
    const written = (node.orderBy ?? []).filter((item) => item.expr.kind !== "value");
    const sorted = new Set(
      written.flatMap((item) =>
        item.expr.kind === "ref" ? [item.expr.path.replace(/^(\.\/)+/, "")] : [],
      ),
    );
    const order: Key[] = [
      ...written.map((item): Key => ({
        direction: item.direction === "asc" ? "ASC" : "DESC",
        sql: this.ordered(
          this.expr(item.expr, inner.scope, groupEnv),
          this.isText(item.expr, inner.scope),
        ),
      })),
      ...inner.scope.group.keys.flatMap((key, index): Key[] =>
        sorted.has(key)
          ? []
          : [
              {
                direction: "ASC",
                sql: this.ordered(`${alias}.k${index + 1}`, this.isText(groupBy[index]!, each)),
              },
            ],
      ),
    ];
    // The columns are named once the outer query is compiled: its aggregates add their arguments.
    const columns = [
      ...keys.map((sql, index) => `${sql} AS k${index + 1}`),
      ...group.args.map((sql, index) => `${sql} AS a${index + 1}`),
    ];
    const derived = derivedTable(columns.join(", "), from(rows.items) + where(rows.conds), alias);
    const grouping = ` GROUP BY ${keys.map((_, index) => `${alias}.k${index + 1}`).join(", ")}`;
    const having = kept.length === 0 ? "" : ` HAVING ${kept.join(" AND ")}`;
    return { clauses: ` FROM ${derived}${grouping}${having}`, columns: projection, order };
  }

  /**
   * A query of one root node reads its rows as rows: aggregating the outer level into one JSON
   * value only costs (see DEVELOPMENT.md, read strategies). Any other query is one JSON object.
   */
  query(query: Query): QueryStatement {
    const scope = this.checker.queryScope(query);
    const [only, ...others] = Object.entries(query);
    if (only !== undefined && others.length === 0 && only[1].kind === "node") {
      const rows = this.rootRows(only[0], only[1], scope);
      if (rows !== undefined) {
        return rows;
      }
    }
    return this.finish(`SELECT ${this.object(query, scope, new Map())} AS result`);
  }

  private rootRows(alias: string, node: NodeExpr, scope: Scope): QueryStatement | undefined {
    const id = `${scope.id}/$${alias}`;
    const inner = this.checker.nodeScope(node, scope, id, []);
    const fields = Object.entries(node.select ?? {});
    if (inner.kind !== "rows" || !inner.many || fields.length === 0 || node.groupBy !== undefined) {
      return undefined;
    }
    const rows = this.nodeRows(node, scope, id, new Map());
    // Each column is the value the JSON object would hold: PostgreSQL gives it as JSON (`to_json`,
    // so dates and numbers come back as in a nested node), SQLite as is (a node or a json value is
    // JSON text, parsed when decoded).
    const columns = fields.map(([name, field]) => {
      if (field.kind === "node") {
        const json = this.nodeJson(field, inner.scope, `${inner.scope.id}/$${name}`, rows.env);
        return `${json} AS ${quote(name)}`;
      }
      if (field.kind === "ref" && this.isValueSet(field, inner.scope)) {
        return `${this.valuesJson(field.path, field, inner.scope, rows.env)} AS ${quote(name)}`;
      }
      const value = this.embed(this.expr(field, inner.scope, rows.env), field, inner.scope);
      return `${this.dialect === "postgresql" ? `to_json(${value})` : value} AS ${quote(name)}`;
    });
    const lock = this.lock(node, rows.alias, inner.scope.table);
    const sql = `SELECT ${columns.join(", ")}${from(rows.items)}${where(rows.conds)}${orderBy(rows.order())}${this.bounds(node)}${lock}`;
    return { ...this.finish(sql), rows: alias };
  }
}

/** A query's statement: `rows` names the root node when its rows come back as rows. */
export interface QueryStatement extends Statement {
  readonly rows?: string;
}

/** NULL sorts last in both directions: SQLite puts it first, PostgreSQL last, by default. */
const orderBy = (keys: readonly Key[]) =>
  keys.length === 0
    ? ""
    : ` ORDER BY ${keys.map((key) => `${key.sql} ${key.direction} NULLS LAST`).join(", ")}`;

const from = (items: readonly string[]) => (items.length === 0 ? "" : ` FROM ${items.join(", ")}`);
const where = (conds: readonly string[]) =>
  conds.length === 0 ? "" : ` WHERE ${conds.join(" AND ")}`;
const derivedTable = (columns: string, clauses: string, alias: string) =>
  `(SELECT ${columns}${clauses}) AS ${alias}`;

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
          ...(type.kind === "value" && type.many ? { many: true as const } : {}),
          type: type.kind === "value" ? type.type : { nullable: true, scalar: "unknown" },
        },
      ];
    }),
  );
