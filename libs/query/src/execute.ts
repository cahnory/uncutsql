// Running checked definitions: one transaction per mutation (a savepoint inside a transaction), params checked against the codec of
// their position before they reach the database, results decoded from the JSON they come back as.
import { Context, Data, Effect, Exit, Semaphore } from "effect";

import type {
  Conflict,
  Create,
  CreateRow,
  Delete,
  Expr,
  GraphIssue,
  Mutation,
  Nested,
  NestedCreate,
  Update,
} from "./ast.ts";
import { Checker, readsRelation } from "./check.ts";
import type { ParamType, Scope } from "./check.ts";
import { Compiler, quote, shapeOf } from "./compile.ts";
import type { Env, Fragment, QueryStatement, Shape, Slot, Statement } from "./compile.ts";
import type { Checked, CheckedMutation, CheckedQuery } from "./define.ts";
import type { GraphRead, GraphRelation, GraphTable, SqlDialect } from "./schema.ts";

/** The definition does not check: run is refused before anything reaches the database. */
export class GraphCheckError extends Data.TaggedError("GraphCheckError")<{
  readonly issues: readonly GraphIssue[];
  readonly message: string;
}> {}

/** A param is missing, unknown, or does not fit its position. */
export class GraphParamError extends Data.TaggedError("GraphParamError")<{
  readonly issues: readonly GraphIssue[];
  readonly message: string;
}> {}

/** A value its result type cannot hold exactly (an integer beyond 2^53): refused, never rounded. */
export class GraphDecodeError extends Data.TaggedError("GraphDecodeError")<{
  readonly message: string;
  /** Where the value is in the result, as `field.index.field`. */
  readonly path: string;
}> {}

/**
 * A node of the query's root, an update or a delete with `onMissing: "fail"` found no row. In a
 * transaction, the transaction is rolled back with it.
 */
export class GraphMissingError extends Data.TaggedError("GraphMissingError")<{
  readonly message: string;
  /** The field of the query's root that has no row; empty for a mutation. */
  readonly path: string;
  /** The table no row was found in, by its name in the schema. */
  readonly table: string;
}> {}

/**
 * A constraint the database refused a write by, as far as it says: SQLite names the table and the
 * columns of a unique or NOT NULL constraint and the name of a CHECK, not those of a foreign key;
 * PostgreSQL names them all. The table is its SQL name.
 */
export interface ConstraintViolation {
  readonly columns?: readonly string[];
  /** Its name: PostgreSQL's, or a SQLite CHECK's. */
  readonly constraint?: string;
  /** A primary key is a unique constraint. */
  readonly kind: "check" | "foreignKey" | "notNull" | "unique";
  readonly table?: string;
}

/**
 * Another transaction was in the way: nothing is wrong with the data, the transaction may be run
 * again as it is. `deadlock`: each waited for the other, the database gave up this one.
 * `serialization`: a serializable transaction (or a SQLite WAL snapshot) read what another changed
 * since. `locked`: a lock was not available in time (`onLocked: "fail"`, a lock or busy timeout).
 */
export interface Contention {
  readonly kind: "deadlock" | "locked" | "serialization";
}

/** The database refused a statement. */
export class GraphExecutionError extends Data.TaggedError("GraphExecutionError")<{
  readonly cause: unknown;
  /** Set when another transaction was in the way: the transaction may be run again. */
  readonly contention?: Contention;
  readonly message: string;
  readonly sql: string;
  /** Set when the database refused the statement by a constraint. */
  readonly violation?: ConstraintViolation;
}> {}

export type Row = Readonly<Record<string, unknown>>;

/**
 * One connection, as the graph uses it. `sqliteExecutor` and `postgresqlExecutor` adapt drivers,
 * `graphExecutor` any other.
 */
/**
 * How a statement may be run: `name` is given to the statement of a definition, the same text
 * under the same name every time, so a driver can prepare it once (PostgreSQL's named statements).
 */
export interface StatementOptions {
  /**
   * Only the number of rows it changed is used: a driver may run it without reading rows, and must
   * give that number in `changes`.
   */
  readonly changes?: boolean;
  readonly name?: string;
}

/** What a statement gave: its rows, and the number of rows it inserted, updated or deleted. */
export interface Ran {
  /**
   * The rows it inserted, updated or deleted, when `changes: true` asked for it; read only then
   * (`sqliteExecutor` gives the number of rows returned otherwise).
   */
  readonly changes: number;
  readonly rows: readonly Row[];
}

export interface GraphExecutor<D extends SqlDialect = SqlDialect> {
  /** Runs a statement and gives its rows. */
  readonly all: (
    sql: string,
    params: readonly unknown[],
    options?: StatementOptions,
  ) => Effect.Effect<readonly Row[], GraphExecutionError>;
  readonly dialect: D;
  /** Whether the current fiber is inside a transaction of this executor. */
  readonly inTransaction: Effect.Effect<boolean>;
  /** Runs a statement and gives the number of rows it inserted, updated or deleted. */
  readonly run: (
    sql: string,
    params: readonly unknown[],
    options?: StatementOptions,
  ) => Effect.Effect<number, GraphExecutionError>;
  /**
   * Runs `body` in a transaction: committed when it succeeds, rolled back when it fails or is
   * interrupted. What runs on this executor from the body's fibers takes part in it; inside another
   * transaction, it is a savepoint, which takes no options. Other fibers wait for it to end, except
   * on a pool.
   */
  readonly transaction: <A, E, R>(
    body: Effect.Effect<A, E, R>,
    options?: TransactionOptions<D>,
  ) => Effect.Effect<A, E | GraphExecutionError, R>;
}

/** The options of a PostgreSQL transaction (`BEGIN ISOLATION LEVEL ... READ ONLY`). */
export interface PostgresqlTransaction {
  readonly isolation?: "read committed" | "repeatable read" | "serializable";
  readonly readOnly?: boolean;
}

/** The options of an SQLite transaction: always serializable, `mode` says when it locks. */
export interface SqliteTransaction {
  readonly isolation?: "serializable";
  readonly mode?: "deferred" | "exclusive" | "immediate";
}

/**
 * The options of a transaction on an executor of `D`: those of its dialect, or those every dialect
 * has when it may be of several (a portable database's).
 */
export type TransactionOptions<D extends SqlDialect> = [D] extends ["postgresql"]
  ? PostgresqlTransaction
  : [D] extends ["sqlite"]
    ? SqliteTransaction
    : { readonly isolation?: "serializable" };

const postgresqlKinds: Readonly<Record<string, ConstraintViolation["kind"]>> = {
  "23502": "notNull",
  "23503": "foreignKey",
  "23505": "unique",
  "23514": "check",
};

const sqliteKinds: readonly (readonly [string, ConstraintViolation["kind"]])[] = [
  ["UNIQUE", "unique"],
  ["NOT NULL", "notNull"],
  ["CHECK", "check"],
  ["FOREIGN KEY", "foreignKey"],
];

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);

/**
 * The constraint a driver's error reports, read from what pg and node:sqlite give: pg's `code`,
 * `constraint`, `table`, `column` and `detail` (`Key (a, b)=(...)`), SQLite's message
 * (`UNIQUE constraint failed: t.a, t.b`).
 */
export const violationOf = (cause: unknown): ConstraintViolation | undefined => {
  if (typeof cause !== "object" || cause === null) {
    return undefined;
  }
  const error = cause as Readonly<Record<string, unknown>>;
  const kind = typeof error["code"] === "string" ? postgresqlKinds[error["code"]] : undefined;
  if (kind !== undefined) {
    const key = /Key \((.+?)\)=/.exec(text(error["detail"]) ?? "")?.[1];
    const column = text(error["column"]);
    const columns = key?.split(", ") ?? (column === undefined ? undefined : [column]);
    const constraint = text(error["constraint"]);
    const table = text(error["table"]);
    return {
      kind,
      ...(columns === undefined ? {} : { columns }),
      ...(constraint === undefined ? {} : { constraint }),
      ...(table === undefined ? {} : { table }),
    };
  }
  const message = text(error["message"]) ?? "";
  const failed = /^(UNIQUE|NOT NULL|CHECK|FOREIGN KEY) constraint failed(?:: (.+))?$/.exec(message);
  const sqlite = failed === null ? undefined : sqliteKinds.find(([name]) => name === failed[1]);
  if (failed === null || sqlite === undefined) {
    return undefined;
  }
  const detail = failed[2];
  if (detail === undefined || sqlite[1] === "foreignKey") {
    return { kind: sqlite[1] };
  }
  if (sqlite[1] === "check") {
    return { constraint: detail, kind: "check" };
  }
  const columns = detail.split(", ").map((column) => column.slice(column.indexOf(".") + 1));
  const table = detail.slice(0, detail.indexOf("."));
  return { columns, kind: sqlite[1], ...(table === "" ? {} : { table }) };
};

const postgresqlContentions: Readonly<Record<string, Contention["kind"]>> = {
  "40001": "serialization",
  "40P01": "deadlock",
  "55P03": "locked",
};

/** SQLite's result codes: `SQLITE_BUSY`, `SQLITE_LOCKED`, and `SQLITE_BUSY_SNAPSHOT` among the first. */
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_BUSY_SNAPSHOT = 517;

/**
 * The contention a driver's error reports, read from what pg and the SQLite drivers give: pg's
 * `code`, node:sqlite's `errcode` (extended codes included), the `SQLITE_*` code of others.
 */
export const contentionOf = (cause: unknown): Contention | undefined => {
  if (typeof cause !== "object" || cause === null) {
    return undefined;
  }
  const error = cause as Readonly<Record<string, unknown>>;
  const code = text(error["code"]);
  const postgresql = code === undefined ? undefined : postgresqlContentions[code];
  if (postgresql !== undefined) {
    return { kind: postgresql };
  }
  const errcode =
    typeof error["errcode"] === "number"
      ? error["errcode"]
      : code === "SQLITE_BUSY_SNAPSHOT"
        ? SQLITE_BUSY_SNAPSHOT
        : code?.startsWith("SQLITE_BUSY") === true
          ? SQLITE_BUSY
          : code?.startsWith("SQLITE_LOCKED") === true
            ? SQLITE_LOCKED
            : undefined;
  if (errcode === SQLITE_BUSY_SNAPSHOT) {
    return { kind: "serialization" };
  }
  // The low byte of an extended code is its primary code.
  return errcode !== undefined && [SQLITE_BUSY, SQLITE_LOCKED].includes(errcode & 0xff)
    ? { kind: "locked" }
    : undefined;
};

const executionError = (sql: string) => (cause: unknown) => {
  const violation = violationOf(cause);
  const contention = contentionOf(cause);
  return new GraphExecutionError({
    cause,
    message: cause instanceof Error ? cause.message : String(cause),
    sql,
    ...(contention === undefined ? {} : { contention }),
    ...(violation === undefined ? {} : { violation }),
  });
};

/** Runs one statement on a connection: what a driver's adapter gives `graphExecutor`. */
export type GraphStatement = (
  sql: string,
  params: readonly unknown[],
  options?: StatementOptions,
) => Effect.Effect<Ran, GraphExecutionError>;
type Run = GraphStatement;

/**
 * Where the statements of a fiber go: outside a transaction, or inside one at `depth`. `turn` lets
 * one statement or one nested transaction through at a time; a pool has none outside
 * transactions, where each statement takes a client of its own.
 */
interface Level {
  readonly depth: number;
  readonly statement: Run;
  readonly turn: Semaphore.Semaphore | undefined;
}

/** The transactions the current fiber is inside, by executor. Forked fibers inherit them. */
const Levels = Context.Reference<ReadonlyMap<object, Level>>("@uncutsql/query/Levels", {
  defaultValue: () => new Map(),
});

/** Holds a connection for one transaction: the turn of the only one, or a client of a pool. */
type Session = <A, E, R>(
  use: (statement: Run) => Effect.Effect<A, E | GraphExecutionError, R>,
) => Effect.Effect<A, E | GraphExecutionError, R>;

const taking = <A, E, R>(turn: Semaphore.Semaphore | undefined, effect: Effect.Effect<A, E, R>) =>
  turn === undefined ? effect : turn.withPermit(effect);

const transactionError = (message: string) =>
  new GraphExecutionError({ cause: undefined, message, sql: "BEGIN" });

const isolations = {
  "read committed": "READ COMMITTED",
  "repeatable read": "REPEATABLE READ",
  serializable: "SERIALIZABLE",
} as const;
const modes = { deferred: "DEFERRED", exclusive: "EXCLUSIVE", immediate: "IMMEDIATE" } as const;

/** The statement that opens a transaction with its options, or why they are refused. */
const beginOf = (
  dialect: SqlDialect,
  options: Readonly<Record<string, unknown>>,
): Effect.Effect<string, GraphExecutionError> => {
  const allowed = dialect === "postgresql" ? ["isolation", "readOnly"] : ["isolation", "mode"];
  const unknown = Object.keys(options).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    return Effect.fail(
      transactionError(`'${unknown}' is not an option of ${dialect} transactions`),
    );
  }
  const { isolation, mode, readOnly } = options;
  const levels: readonly string[] =
    dialect === "postgresql" ? Object.keys(isolations) : ["serializable"];
  if (isolation !== undefined && !levels.includes(String(isolation))) {
    return Effect.fail(
      transactionError(`isolation '${String(isolation)}' is not one of ${dialect}'s`),
    );
  }
  if (mode !== undefined && !Object.hasOwn(modes, String(mode))) {
    return Effect.fail(transactionError(`mode '${String(mode)}' is not one of SQLite's`));
  }
  if (readOnly !== undefined && typeof readOnly !== "boolean") {
    return Effect.fail(transactionError("readOnly is a boolean"));
  }
  if (dialect === "sqlite") {
    // An SQLite transaction is always serializable: the mode only says when it takes its lock.
    return Effect.succeed(
      mode === undefined ? "BEGIN" : `BEGIN ${modes[mode as keyof typeof modes]}`,
    );
  }
  return Effect.succeed(
    [
      "BEGIN",
      ...(isolation === undefined
        ? []
        : [`ISOLATION LEVEL ${isolations[isolation as keyof typeof isolations]}`]),
      ...(readOnly === undefined ? [] : [readOnly ? "READ ONLY" : "READ WRITE"]),
    ].join(" "),
  );
};

const executorOf = <D extends SqlDialect>(
  dialect: D,
  outside: Level,
  session: Session,
): GraphExecutor<D> => {
  const executor = {};
  const current = Effect.map(Levels, (levels) => levels.get(executor) ?? outside);
  const ran: Run = (sql, params, options) =>
    Effect.flatMap(current, (level) => taking(level.turn, level.statement(sql, params, options)));
  const all: GraphExecutor["all"] = (sql, params, options) =>
    Effect.map(ran(sql, params, options), ({ rows }) => rows);
  const run: GraphExecutor["run"] = (sql, params, options) =>
    Effect.map(ran(sql, params, { ...options, changes: true }), ({ changes }) => changes);
  const transaction = <A, E, R>(
    body: Effect.Effect<A, E, R>,
    options: Readonly<Record<string, unknown>> = {},
  ): Effect.Effect<A, E | GraphExecutionError, R> =>
    Effect.flatMap(current, (level) => {
      const nested = level.depth > 0;
      if (nested && Object.keys(options).length > 0) {
        return Effect.fail(
          transactionError("a transaction inside another is a savepoint: it takes no options"),
        );
      }
      const name = `graph_${level.depth}`;
      const open = (statement: Run) => {
        const run = (sql: string) => statement(sql, []);
        const inner: Level = {
          depth: level.depth + 1,
          statement,
          turn: Semaphore.makeUnsafe(1),
        };
        return Effect.flatMap(
          nested ? Effect.succeed(`SAVEPOINT ${name}`) : beginOf(dialect, options),
          (begin) =>
            Effect.acquireUseRelease(
              run(begin),
              () =>
                Effect.flatMap(Levels, (levels) =>
                  Effect.provideService(body, Levels, new Map(levels).set(executor, inner)),
                ),
              (_, exit) =>
                Exit.isSuccess(exit)
                  ? run(nested ? `RELEASE SAVEPOINT ${name}` : "COMMIT")
                  : // A savepoint is rolled back to, then released; the failure stays the body's.
                    Effect.ignore(
                      nested
                        ? Effect.andThen(
                            run(`ROLLBACK TO SAVEPOINT ${name}`),
                            run(`RELEASE SAVEPOINT ${name}`),
                          )
                        : run("ROLLBACK"),
                    ),
            ),
        );
      };
      return nested ? taking(level.turn, open(level.statement)) : session(open);
    });
  const inTransaction = Effect.map(current, (level) => level.depth > 0);
  return { all, dialect, inTransaction, run, transaction } as GraphExecutor<D>;
};

/**
 * An executor from a function that runs one statement on one connection and gives its rows and the
 * number of rows it changed. Statements take turns: one at a time on the connection, and while a
 * transaction is open, only those of its fibers.
 */
export const graphExecutor = <D extends SqlDialect>(
  dialect: D,
  statement: GraphStatement,
): GraphExecutor<D> => {
  const turn = Semaphore.makeUnsafe(1);
  return executorOf(dialect, { depth: 0, statement, turn }, (use) =>
    turn.withPermit(use(statement)),
  );
};

/**
 * A `node:sqlite` `DatabaseSync`. Another driver needs `setReadBigInts` on its statements, so that
 * an integer beyond 2^53 is read exactly; adapt it with `graphExecutor` otherwise.
 */
export interface SqliteConnection {
  readonly prepare: (sql: string) => {
    readonly all: (...params: never[]) => unknown[];
    readonly run: (...params: never[]) => { readonly changes: bigint | number };
    readonly setReadBigInts: (enabled: boolean) => void;
  };
}

/** The statements a SQLite connection keeps prepared. */
const PREPARED = 256;

/** An integer a number holds exactly becomes a number; one beyond 2^53 stays a bigint. */
const exactInteger = (value: unknown): unknown =>
  typeof value === "bigint" &&
  value >= BigInt(Number.MIN_SAFE_INTEGER) &&
  value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value;

/**
 * Integers are read as bigints, then as numbers when they fit: a key beyond 2^53 that a create
 * returns fills the foreign keys of its nested rows exactly, where a number would round it.
 */
export const sqliteExecutor = (connection: SqliteConnection): GraphExecutor<"sqlite"> => {
  // Prepared once per text: a definition's statement is the same from one run to the next. The
  // least recently used goes first past the limit (savepoints, for one, are named each time).
  const prepared = new Map<string, ReturnType<SqliteConnection["prepare"]>>();
  const statementOf = (sql: string) => {
    const cached = prepared.get(sql);
    if (cached !== undefined) {
      prepared.delete(sql);
      prepared.set(sql, cached);
      return cached;
    }
    const statement = connection.prepare(sql);
    statement.setReadBigInts(true);
    prepared.set(sql, statement);
    if (prepared.size > PREPARED) {
      prepared.delete(prepared.keys().next().value!);
    }
    return statement;
  };
  return graphExecutor("sqlite", (sql, params, options) =>
    Effect.try({
      catch: executionError(sql),
      try: (): Ran => {
        const statement = statementOf(sql);
        if (options?.changes === true) {
          return { changes: Number(statement.run(...(params as never[])).changes), rows: [] };
        }
        const rows = statement.all(...(params as never[])) as Record<string, unknown>[];
        // The driver's rows are its own, fresh: their integers are made numbers in place.
        for (const row of rows) {
          for (const name in row) {
            if (typeof row[name] === "bigint") {
              row[name] = exactInteger(row[name]);
            }
          }
        }
        return { changes: rows.length, rows };
      },
    }),
  );
};

/** A `pg` `Client`, or anything with the same `query({ name, text, values })`. */
export interface PostgresqlConnection {
  readonly query: (config: {
    readonly name?: string;
    readonly text: string;
    readonly values: unknown[];
  }) => Promise<{ readonly rowCount: number | null; readonly rows: unknown[] }>;
}

/** The statement names an executor gives `pg`, past which a new text runs unnamed. */
const NAMED = 256;

/**
 * A named statement is prepared once per client, then only bound and run; a client keeps it until
 * it closes. `names` bounds them per executor: a definition rebuilt with values written in its text
 * (`limit: pageSize`) would otherwise prepare one more statement at each new value.
 */
const postgresqlStatement =
  (connection: PostgresqlConnection, names: Set<string>): Run =>
  (sql, params, options) => {
    const name =
      options?.name !== undefined && (names.has(options.name) || names.size < NAMED)
        ? options.name
        : undefined;
    if (name !== undefined) {
      names.add(name);
    }
    return Effect.tryPromise({
      catch: executionError(sql),
      try: async (): Promise<Ran> => {
        const result = await connection.query({
          ...(name === undefined ? {} : { name }),
          text: sql,
          values: [...params],
        });
        return { changes: result.rowCount ?? 0, rows: result.rows as Row[] };
      },
    });
  };

/** One PostgreSQL connection: its statements take turns (see `graphExecutor`). */
export const postgresqlExecutor = (connection: PostgresqlConnection): GraphExecutor<"postgresql"> =>
  graphExecutor("postgresql", postgresqlStatement(connection, new Set()));

/** A `pg` `Pool`, or anything with the same `query`, and `connect` that lends a client. */
export interface PostgresqlPool extends PostgresqlConnection {
  readonly connect: () => Promise<PostgresqlConnection & { readonly release: () => void }>;
}

/**
 * A PostgreSQL pool: a transaction holds a client of its own until it ends, other statements run
 * on any client. Fibers outside a transaction do not wait for it.
 */
export const postgresqlPoolExecutor = (pool: PostgresqlPool): GraphExecutor<"postgresql"> => {
  const names = new Set<string>();
  return executorOf(
    "postgresql",
    { depth: 0, statement: postgresqlStatement(pool, names), turn: undefined },
    (use) =>
      Effect.acquireUseRelease(
        Effect.tryPromise({ catch: executionError("connect"), try: () => pool.connect() }),
        (client) => use(postgresqlStatement(client, names)),
        (client) => Effect.sync(() => client.release()),
      ),
  );
};

// ---------------------------------------------------------------------------
// Params

/** A param written where a profile gives the column a representation. */
const fitsRead = (value: unknown, read: GraphRead): string | undefined => {
  if (read.literals !== undefined && !read.literals.includes(value as number | string)) {
    return `is not one of ${read.literals.map((item) => JSON.stringify(item)).join(", ")}`;
  }
  switch (read.as) {
    case "bigint":
      return typeof value === "bigint" ? undefined : "is not a bigint";
    case "date":
      return value instanceof Date && !Number.isNaN(value.getTime())
        ? undefined
        : "is not a valid Date";
    case "binary":
      return value instanceof Uint8Array ? undefined : "is not a Uint8Array";
    case "boolean":
      return typeof value === "boolean" ? undefined : "is not a boolean";
    case "string":
      return typeof value === "string" ? undefined : "is not a string";
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? undefined
        : "is not a finite number";
  }
};

const fitsParam = (value: unknown, type: ParamType): string | undefined => {
  if (type.list === true) {
    if (!Array.isArray(value)) {
      return "is not a list";
    }
    const { list: _, ...element } = type;
    for (const [index, item] of value.entries()) {
      const problem = fitsParam(item, { ...element, nullable: false });
      if (problem !== undefined) {
        return `element ${index} ${problem}`;
      }
    }
    return undefined;
  }
  if (value === null) {
    return type.nullable ? undefined : "is NULL, its position is NOT NULL";
  }
  if (type.read !== undefined) {
    return fitsRead(value, type.read);
  }
  switch (type.scalar) {
    case "string":
      return typeof value === "string" ? undefined : "is not a string";
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return "is not a finite number";
      }
      if (type.column === "integer" && !Number.isSafeInteger(value)) {
        return "is not an integer";
      }
      return type.count === true && value < 0 ? "is a row count, it cannot be negative" : undefined;
    case "boolean":
      return typeof value === "boolean" ? undefined : "is not a boolean";
    case "binary":
      return value instanceof Uint8Array ? undefined : "is not a Uint8Array";
    default:
      return undefined;
  }
};

/** Checks the params against their positions; refuses missing and unknown ones. */
const checkParams = (
  types: ReadonlyMap<string, ParamType>,
  params: Readonly<Record<string, unknown>>,
): readonly GraphIssue[] => {
  const issues: GraphIssue[] = [];
  for (const [name, type] of types) {
    if (!Object.hasOwn(params, name)) {
      issues.push({ location: [name], message: `✗ missing param '${name}'` });
      continue;
    }
    const problem = fitsParam(params[name], type);
    if (problem !== undefined) {
      issues.push({ location: [name], message: `✗ param '${name}' ${problem}` });
    }
  }
  for (const name of Object.keys(params)) {
    if (!types.has(name)) {
      issues.push({ location: [name], message: `✗ unknown param '${name}'` });
    }
  }
  return issues;
};

const driverValue = (dialect: SqlDialect, value: unknown, type: ParamType | undefined): unknown => {
  if (value === undefined) {
    return null;
  }
  if (type?.scalar === "json" && value !== null) {
    return JSON.stringify(value);
  }
  // pg cannot send a bigint or a Uint8Array as such; SQLite cannot bind a Date.
  if (typeof value === "bigint" && dialect === "postgresql") {
    return String(value);
  }
  if (value instanceof Uint8Array && dialect === "postgresql") {
    return Buffer.from(value);
  }
  if (value instanceof Date && dialect === "sqlite") {
    return value.toISOString();
  }
  // A list param: an array for pg, JSON text for SQLite's json_each.
  if (type?.list === true && dialect === "sqlite") {
    return JSON.stringify(value);
  }
  if (dialect === "sqlite" && typeof value === "boolean") {
    return value ? 1 : 0;
  }
  return value;
};

const bind = (
  dialect: SqlDialect,
  slots: readonly Slot[],
  params: Readonly<Record<string, unknown>>,
  types: ReadonlyMap<string, ParamType>,
  fills: ReadonlyMap<string, unknown> = new Map(),
): unknown[] =>
  slots.map((slot) =>
    slot.kind === "param"
      ? driverValue(dialect, params[slot.name], types.get(slot.name))
      : driverValue(
          dialect,
          slot.kind === "fill" ? (fills.get(slot.name) ?? null) : slot.value,
          undefined,
        ),
  );

// ---------------------------------------------------------------------------
// Decoding

interface Problem {
  readonly message: string;
  readonly path: string;
}

/** A wide integer travels as text: it becomes a number only when the number holds it exactly. */
const decodeNumber = (value: unknown, shape: Shape, problems: Problem[], path: string): unknown => {
  if (typeof value !== "string" || shape.kind !== "value" || shape.type.wide !== true) {
    return value;
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    problems.push({
      message: `${path}: ${value} does not fit a JavaScript number exactly (beyond 2^53), it is not rounded`,
      path,
    });
  }
  return number;
};

const fromHex = (hex: string): Uint8Array =>
  Uint8Array.from({ length: hex.length / 2 }, (_, index) =>
    Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16),
  );

/** A value as its column's profile reads it: bigint, Date, string, ... checked, never guessed. */
const decodeRead = (
  value: unknown,
  read: GraphRead,
  shape: Shape,
  problems: Problem[],
  path: string,
): unknown => {
  const refuse = (what: string) => {
    problems.push({ message: `${path}: ${JSON.stringify(value)} is not ${what}`, path });
    return value;
  };
  switch (read.as) {
    case "bigint":
      return typeof value === "bigint"
        ? value
        : (typeof value === "string" && /^-?\d+$/.test(value)) ||
            (typeof value === "number" && Number.isInteger(value))
          ? BigInt(value)
          : refuse("an integer");
    case "date": {
      const date = new Date(value as string);
      return Number.isNaN(date.getTime()) ? refuse("a date") : date;
    }
    case "string":
      return typeof value === "string" ? value : String(value);
    case "boolean":
      return value === true || value === 1;
    case "binary":
      return typeof value === "string" ? fromHex(value) : value;
    case "number":
      return decodeNumber(value, shape, problems, path);
  }
};

const decodeValue = (value: unknown, shape: Shape, problems: Problem[], path: string): unknown => {
  if (value === null || value === undefined) {
    return null;
  }
  if (shape.kind === "object") {
    const fields = (row: unknown, at: string) =>
      Object.fromEntries(
        Object.entries(shape.fields).map(([alias, field]) => [
          alias,
          decodeValue((row as Record<string, unknown>)[alias], field, problems, `${at}${alias}`),
        ]),
      );
    const prefix = path === "" ? "" : `${path}.`;
    return shape.many
      ? (value as unknown[]).map((row, index) => fields(row, `${prefix}${index}.`))
      : fields(value, prefix);
  }
  if (shape.many === true) {
    const { many: _, ...item } = shape;
    return (value as unknown[]).map((element, index) =>
      decodeValue(element, item, problems, `${path}.${index}`),
    );
  }
  if (shape.type.read !== undefined) {
    return decodeRead(value, shape.type.read, shape, problems, path);
  }
  if (shape.type.scalar === "binary" && typeof value === "string") {
    return fromHex(value);
  }
  if (shape.type.scalar === "boolean") {
    return value === true || value === 1;
  }
  return shape.type.scalar === "number" ? decodeNumber(value, shape, problems, path) : value;
};

/** A decoding that reports the values its types cannot hold exactly, instead of rounding them. */
const decoded = <A>(build: (problems: Problem[]) => A): Effect.Effect<A, GraphDecodeError> => {
  const problems: Problem[] = [];
  const value = build(problems);
  const [first] = problems;
  return first === undefined
    ? Effect.succeed(value)
    : Effect.fail(new GraphDecodeError({ message: first.message, path: first.path }));
};

/**
 * A row of a root node read as rows: each column holds what the JSON object would. SQLite gives a
 * node or a json value as JSON text; pg has parsed the JSON columns already.
 */
const decodeRow = (
  dialect: SqlDialect,
  row: Row,
  fields: Readonly<Record<string, Shape>>,
  problems: Problem[],
  path: string,
): unknown =>
  Object.fromEntries(
    Object.entries(fields).map(([alias, field]) => {
      const value = row[alias];
      const json =
        dialect === "sqlite" &&
        typeof value === "string" &&
        (field.kind === "object" || field.many === true || field.type.scalar === "json");
      return [
        alias,
        decodeValue(json ? JSON.parse(value) : value, field, problems, `${path}${alias}`),
      ];
    }),
  );

const decodeObject = (
  value: unknown,
  fields: Readonly<Record<string, Shape>>,
  problems: Problem[],
  path = "",
): unknown =>
  decodeValue(
    typeof value === "string" ? JSON.parse(value) : value,
    { fields, kind: "object", many: false, nullable: false },
    problems,
    path,
  );

// ---------------------------------------------------------------------------
// Checked definitions

/**
 * SQLite has no row locks: a write that touches no row takes the database's write lock, which holds
 * every row until the transaction ends. It waits as the connection's busy timeout says, or not at
 * all when a node fails on a locked row (`onLocked: "fail"`).
 */
const sqliteLock = (
  executor: GraphExecutor,
  locks: NonNullable<Statement["locks"]>,
): Effect.Effect<void, GraphExecutionError> => {
  const take = executor.all(`DELETE FROM ${locks[0]!.table} WHERE 0`, []);
  if (!locks.some(({ onLocked }) => onLocked === "fail")) {
    return Effect.asVoid(take);
  }
  return Effect.flatMap(executor.all("PRAGMA busy_timeout", []), ([row]) => {
    const timeout = Number(Object.values(row ?? {})[0] ?? 0);
    return executor
      .all("PRAGMA busy_timeout = 0", [])
      .pipe(
        Effect.andThen(take),
        Effect.ensuring(Effect.ignore(executor.all(`PRAGMA busy_timeout = ${timeout}`, []))),
        Effect.asVoid,
      );
  });
};

/** A lock ends with its transaction: outside one, it would end with the statement. */
const LOCK_OUTSIDE = "✗ a query that locks rows runs in a transaction";

const refuse = (issues: readonly GraphIssue[]) =>
  new GraphCheckError({
    issues,
    message: issues
      .map(({ location, message }) => `${location.join(".") || "(root)"}: ${message}`)
      .join("\n"),
  });

const prepare = (
  executor: GraphExecutor,
  checked: Checked,
  params: Readonly<Record<string, unknown>>,
) => {
  if (checked.issues.length > 0) {
    return Effect.fail(refuse(checked.issues));
  }
  if (!checked.targets.includes(executor.dialect)) {
    return Effect.fail(
      refuse([
        {
          location: [],
          message: `✗ the definition targets ${checked.targets.join(" and ")}, not ${executor.dialect}`,
        },
      ]),
    );
  }
  const issues = checkParams(checked.params, params);
  return issues.length > 0
    ? Effect.fail(
        new GraphParamError({ issues, message: issues.map(({ message }) => message).join("\n") }),
      )
    : Effect.succeed(executor);
};

/**
 * One run of a definition: where its statements go, what it was checked into, the params it was
 * given. Every statement of the run is bound from it, so none can be bound without the params.
 */
interface Execution<C extends Checked = Checked> {
  readonly checked: C;
  readonly executor: GraphExecutor;
  /** The foreign keys the rows of an update's relations fill, by column (`fill` slots). */
  readonly fills?: ReadonlyMap<string, unknown>;
  readonly params: Readonly<Record<string, unknown>>;
}

/**
 * Why a statement's param slot cannot be bound, if it cannot: the checker did not type it, or the
 * run was not given it. The params were checked against their types before the run, so either is a
 * bug of the compiler or the executor, refused rather than bound as NULL.
 */
const unbound = (
  slots: readonly Slot[],
  params: Readonly<Record<string, unknown>>,
  types: ReadonlyMap<string, ParamType>,
): string | undefined => {
  for (const slot of slots) {
    if (slot.kind !== "param") {
      continue;
    }
    if (!types.has(slot.name)) {
      return `the statement reads param '${slot.name}', which its definition does not have`;
    }
    if (!Object.hasOwn(params, slot.name)) {
      return `the statement reads param '${slot.name}', which its run was not given`;
    }
  }
  return undefined;
};

/**
 * Sends a statement with its slots bound, or refuses one whose param slot cannot be bound (see
 * unbound): `send` is the executor's `all` or `run`.
 */
const sending =
  <A>(
    send: (
      executor: GraphExecutor,
    ) => (
      sql: string,
      values: readonly unknown[],
      options?: StatementOptions,
    ) => Effect.Effect<A, GraphExecutionError>,
  ) =>
  (
    { checked, executor, fills, params }: Execution,
    statement: Statement & { readonly name?: string },
  ): Effect.Effect<A, GraphExecutionError> => {
    const problem = unbound(statement.slots, params, checked.params);
    return problem === undefined
      ? send(executor)(
          statement.sql,
          bind(executor.dialect, statement.slots, params, checked.params, fills),
          statement.name === undefined ? undefined : { name: statement.name },
        )
      : Effect.fail(
          new GraphExecutionError({
            cause: undefined,
            message: `uncutsql bug: ${problem}`,
            sql: statement.sql,
          }),
        );
  };

const runStatement = sending((executor) => executor.all);

/** Runs a statement whose rows are not read: the number of rows it changed. */
const countStatement = sending((executor) => executor.run);

/**
 * The name of a definition's statement: a hash of its text (FNV-1a, two seeds), so one text has
 * one name in every client. Only a definition's statement is named: a statement built at runtime
 * with its literals inline would leave one prepared statement per text on each client.
 */
const statementName = (sql: string) => {
  const hash = (seed: number) => {
    let value = seed;
    for (let index = 0; index < sql.length; index += 1) {
      value = Math.imul(value ^ sql.charCodeAt(index), 0x01000193) >>> 0;
    }
    return value.toString(16).padStart(8, "0");
  };
  return `uncutsql_${hash(0x811c9dc5)}${hash(0x01000193)}`;
};

/**
 * A query's statement and the shapes its result is decoded by, compiled once per definition and
 * dialect: a definition is a value, only its params change from one run to the next.
 */
const queries = new WeakMap<
  CheckedQuery,
  Map<
    SqlDialect,
    {
      readonly shapes: Readonly<Record<string, Shape>>;
      readonly statement: QueryStatement & { readonly name: string };
    }
  >
>();

const compiled = (checked: CheckedQuery, dialect: SqlDialect) => {
  const byDialect = queries.get(checked) ?? new Map();
  queries.set(checked, byDialect);
  const cached = byDialect.get(dialect);
  if (cached !== undefined) {
    return cached;
  }
  const checker = new Checker(checked.schema);
  const query = new Compiler(checker, dialect, checked.params, checked.targets).query(
    checked.query,
  );
  const statement = { ...query, name: statementName(query.sql) };
  const shapes = shapeOf(checker, checked.query, checker.queryScope(checked.query));
  const entry = { shapes, statement };
  byDialect.set(dialect, entry);
  return entry;
};

export const runQuery = (
  executor: GraphExecutor,
  checked: CheckedQuery,
  params: Readonly<Record<string, unknown>>,
): Effect.Effect<
  unknown,
  GraphCheckError | GraphDecodeError | GraphExecutionError | GraphMissingError | GraphParamError
> =>
  Effect.gen(function* () {
    yield* prepare(executor, checked, params);
    const { shapes, statement } = compiled(checked, executor.dialect);
    if (statement.locks !== undefined) {
      if (!(yield* executor.inTransaction)) {
        return yield* Effect.fail(refuse([{ location: [], message: LOCK_OUTSIDE }]));
      }
      if (executor.dialect === "sqlite") {
        yield* sqliteLock(executor, statement.locks);
      }
    }
    const rows = yield* runStatement({ checked, executor, params }, statement);
    const root = statement.rows === undefined ? undefined : shapes[statement.rows];
    const alias = statement.rows;
    const result =
      alias === undefined || root?.kind !== "object"
        ? yield* decoded((problems) => decodeObject(rows[0]?.["result"], shapes, problems))
        : yield* decoded((problems) => ({
            [alias]: rows.map((row, index) =>
              decodeRow(executor.dialect, row, root.fields, problems, `${alias}.${index}.`),
            ),
          }));
    const missing = missingOf(checked, result);
    return missing === undefined ? result : yield* Effect.fail(missing);
  });

/** The first node of the query's root with `onMissing: "fail"` that gave no row, as an error. */
const missingOf = (checked: CheckedQuery, result: unknown): GraphMissingError | undefined => {
  const fields = result as Readonly<Record<string, unknown>>;
  for (const [alias, expr] of Object.entries(checked.query)) {
    const value = fields[alias];
    if (
      expr.kind !== "node" ||
      expr.onMissing !== "fail" ||
      (value !== null && !(Array.isArray(value) && value.length === 0))
    ) {
      continue;
    }
    const checker = new Checker(checked.schema);
    let scope = checker.queryScope(checked.query);
    let from = expr.from;
    for (;;) {
      while (typeof from !== "string") {
        from = from.from;
      }
      const { hops, result } = checker.resolve(from, scope, []);
      if (result.kind === "rows" && result.scope.table !== null) {
        return missingError(result.scope.table, alias);
      }
      // The path can start at a selected node that itself reads an inline source.
      const last = hops.at(-1);
      if (last?.kind !== "node") {
        return missingError(from, alias);
      }
      scope = last.scope;
      from = last.node.from;
    }
  }
  return undefined;
};

const missingError = (table: string, path: string) =>
  new GraphMissingError({
    message: `no row of '${table}'${path === "" ? "" : ` for '${path}'`} (onMissing: "fail")`,
    path,
    table,
  });

/** A row's key as one text, to find it again among the rows read back. */
const keyText = (row: Row, names: readonly string[]) =>
  JSON.stringify(
    names.map((name) => row[name] ?? null),
    (_, value: unknown) => (typeof value === "bigint" ? `${value}n` : value),
  );

/**
 * The written rows read back by their key, with the read grammar, in the order they were written
 * (`null` for a row not created). One statement per chunk of keys (`IN`, a row value for a key of
 * several columns), not one per row.
 */
const readBack = (
  execution: Execution<CheckedMutation>,
  selected: Selected,
  mutation: Mutation,
  key: readonly string[],
  written: readonly (Row | undefined)[],
) =>
  Effect.gen(function* () {
    const { checked, executor } = execution;
    const checker = new Checker(checked.schema);
    const rows = written.filter((row): row is Row => row !== undefined);
    const found = new Map<string, unknown>();
    const size = Math.max(1, Math.min(1000, Math.floor(MAX_SLOTS / Math.max(1, key.length))));
    for (let start = 0; start < rows.length; start += size) {
      const chunk = rows.slice(start, start + size);
      const compiler = Compiler.resuming(
        selected.object,
        checker,
        executor.dialect,
        checked.params,
        checked.targets,
      );
      const alias = READ_BACK;
      const object = selected.object.sql;
      const value = (row: Row, name: string) =>
        compiler.slot({ kind: "value", value: row[name] ?? null });
      const keys = key.map((name, index) => `${alias}.${quote(name)} AS "~k${index}"`);
      const columns = key.map((name) => `${alias}.${quote(name)}`);
      const matched =
        key.length === 1
          ? `${columns[0]} IN (${chunk.map((row) => value(row, key[0]!)).join(", ")})`
          : `(${columns.join(", ")}) IN (${chunk
              .map((row) => `(${key.map((name) => value(row, name)).join(", ")})`)
              .join(", ")})`;
      const statement = compiler.finish(
        `SELECT ${object} AS result, ${keys.join(", ")} FROM ${compiler.table(mutation.table)} AS ${alias} WHERE ${matched}`,
      );
      for (const row of yield* runStatement(execution, statement)) {
        const named = Object.fromEntries(key.map((name, index) => [name, row[`~k${index}`]]));
        found.set(keyText(named, key), row["result"]);
      }
    }
    return yield* decoded((problems) =>
      written.map((row) =>
        row === undefined
          ? null
          : decodeObject(found.get(keyText(row, key)), selected.shape, problems),
      ),
    );
  });

export const runMutation = (
  executor: GraphExecutor,
  checked: CheckedMutation,
  params: Readonly<Record<string, unknown>>,
): Effect.Effect<
  unknown,
  GraphCheckError | GraphDecodeError | GraphExecutionError | GraphMissingError | GraphParamError
> =>
  Effect.gen(function* () {
    yield* prepare(executor, checked, params);
    const mutation = checked.mutation!;
    const table = checked.schema.tables[mutation.table]!;
    const key = table.keys[0] ?? [];
    const plan = planOf(checked, executor.dialect);
    const { direct, keyed, selected, single } = plan;
    const execution: Execution<CheckedMutation> = { checked, executor, params };
    const body = Effect.gen(function* () {
      if (keyed !== undefined && mutation.kind === "create") {
        const rows = mutation.values as readonly CreateRow[];
        yield* insertBatches(execution, new Checker(checked.schema), mutation, rows);
        const read = yield* readBackKeyed(execution, selected!, mutation, keyed);
        return read.filter((row) => row !== null);
      }
      const written = yield* write(execution, plan, mutation);
      if (mutation.kind !== "create" && mutation.onMissing === "fail" && written.count === 0) {
        return yield* Effect.fail(missingError(mutation.table, ""));
      }
      if (mutation.select === undefined) {
        // What it wrote through its relations, where its definition writes it.
        return written.counts === undefined
          ? written.count
          : mutation.kind === "update"
            ? { count: written.count, set: written.counts }
            : { count: written.count, values: written.counts };
      }
      if (mutation.kind === "delete") {
        return single ? (written.rows[0] ?? null) : written.rows;
      }
      const rows: unknown[] = [];
      if (direct) {
        const fields = plan.returned!;
        const returned = written.returned;
        rows.push(
          ...(yield* decoded((problems) =>
            returned.map((row, index) =>
              row === undefined
                ? null
                : decodeObject(row[SELECTED], fields, problems, String(index)),
            ),
          )),
        );
      }
      if (!direct) {
        rows.push(...(yield* readBack(execution, selected!, mutation, key, written.returned)));
      }
      if (
        (mutation.kind === "create" &&
          mutation.from === undefined &&
          !Array.isArray(mutation.values)) ||
        single
      ) {
        return rows[0] ?? null;
      }
      return rows.filter((row) => row !== null);
    });
    return yield* executor.transaction(body);
  });

interface Written {
  readonly count: number;
  /** What it wrote through its relations, when it writes through some. */
  readonly counts?: Counts;
  /** The rows of a create or an update as the database returned them (undefined: not created). */
  readonly returned: readonly (Row | undefined)[];
  /** The decoded `select` of a delete. */
  readonly rows: readonly unknown[];
}

/** The column `RETURNING` gives a write's select in, next to the row (`*`). */
const SELECTED = "~select";

const write = (
  execution: Execution<CheckedMutation>,
  plan: MutationPlan,
  mutation: Mutation,
): Effect.Effect<Written, GraphDecodeError | GraphExecutionError | GraphMissingError> =>
  Effect.gen(function* () {
    const { checked, executor } = execution;
    const checker = new Checker(checked.schema);
    switch (mutation.kind) {
      case "create": {
        if (mutation.from !== undefined) {
          // One `INSERT ... SELECT` writes a row for each row of the source.
          const c = new Compiler(checker, executor.dialect, checked.params, checked.targets);
          const conflict = mutation.onConflict;
          const insert = c.insertSelect(
            mutation.table,
            mutation.from,
            mutation.values as CreateRow,
            conflict !== undefined,
          );
          const onConflict =
            conflict === undefined ? "" : conflictSql(c, checker, mutation.table, conflict);
          const returning = returningOf(
            checker,
            mutation,
            plan.direct,
            targetOf(checked, mutation),
          );
          const returned = yield* runStatement(
            execution,
            c.finish(`${insert}${onConflict}${returning(c, false)}`),
          );
          return { count: returned.length, returned, rows: [] };
        }
        const rows = Array.isArray(mutation.values)
          ? mutation.values
          : [mutation.values as CreateRow];
        if (batches(mutation, rows)) {
          const count = yield* insertBatches(execution, checker, mutation, rows);
          return { count, returned: [], rows: [] };
        }
        const returned: (Row | undefined)[] = [];
        const counts = rowsCountsOf(rows);
        for (const row of rows) {
          const scope = checker.creatingScope(mutation.table, null, "");
          returned.push(
            yield* createRow(
              execution,
              checker,
              row,
              mutation.table,
              scope,
              new Map(),
              [],
              mutation.onConflict,
              returningOf(checker, mutation, plan.direct, targetOf(checked, mutation)),
              counts,
            ),
          );
        }
        return {
          count: returned.filter((row) => row !== undefined).length,
          ...(counts === undefined ? {} : { counts }),
          returned,
          rows: [],
        };
      }
      case "update": {
        const { env, scope, statement } = plan.updated!;
        const table = checked.schema.tables[mutation.table]!;
        const counts = countsOf(mutation.children);
        // The rows of its `one` relations whose foreign key it holds come first: they fill it.
        const update = Effect.gen(function* () {
          const fills = new Map<string, unknown>();
          for (const [name, nested] of Object.entries(mutation.children)) {
            const relation = table.relations[name]!;
            if (relation.foreignKey !== "local") {
              continue;
            }
            const referred = yield* referredRow(
              execution,
              checker,
              scope,
              new Map(),
              name,
              nested,
              relation,
              counts,
            );
            for (const [local, remote] of relation.on) {
              fills.set(local, referred?.[remote] ?? null);
            }
          }
          return yield* runStatement({ ...execution, fills }, statement);
        });
        const returned = writesFirst(mutation.children, table)
          ? yield* withoutOrphans(execution.executor, counts, update, (rows) => rows.length > 0, [])
          : yield* update;
        const lasts: Last[] = [];
        yield* writeRelations(
          execution,
          checker,
          mutation.children,
          checked.schema.tables[mutation.table]!,
          scope,
          undefined,
          returned.map((row) => ({ env, row })),
          counts,
          lasts,
        );
        // What reads through relations, as they leave the rows: the deepest level first.
        for (const last of lasts.toSorted((a, b) => b.depth - a.depth)) {
          yield* last.write;
        }
        const late = lastColumns(mutation.set, throughOf(mutation.children, table));
        if (late !== undefined) {
          yield* writeLast(
            execution,
            checker,
            mutation.table,
            checker.updateScope(mutation),
            late,
            returned,
          );
        }
        return {
          count: returned.length,
          ...(counts === undefined ? {} : { counts }),
          returned,
          rows: [],
        };
      }
      case "delete": {
        const deleted = yield* runStatement(execution, plan.deleted!);
        const fields = plan.returned!;
        return {
          count: deleted.length,
          returned: [],
          rows: yield* decoded((problems) =>
            deleted.map((row, index) =>
              decodeObject(row["result"], fields, problems, String(index)),
            ),
          ),
        };
      }
    }
  });

/** The written table, by its SQL name in its own statement: `audit.users` is "users". */
const targetOf = (checked: CheckedMutation, mutation: Mutation) =>
  quote(checked.schema.tables[mutation.table]?.name ?? mutation.table);

/**
 * What a write returns: the whole row when rows are created through it or it is read back, else
 * only its select (compiled into the RETURNING, see runMutation), or a mark that it was written.
 */
const returningOf =
  (checker: Checker, mutation: Mutation, direct: boolean, target: string) =>
  (c: Compiler, nested: boolean) => {
    const selected =
      direct && mutation.select !== undefined
        ? `${c.object(mutation.select, checker.selectScope(mutation), new Map([["", { alias: target }]]))} AS ${quote(SELECTED)}`
        : undefined;
    if (nested || (mutation.select !== undefined && !direct)) {
      return ` RETURNING *${selected === undefined ? "" : `, ${selected}`}`;
    }
    return ` RETURNING ${selected ?? "1 AS written"}`;
  };

/** The alias of a written row read back. */
const READ_BACK = "w";

/** A mutation's select, compiled once to read written rows back, and the shapes it decodes by. */
interface Selected {
  readonly object: Fragment;
  readonly shape: Readonly<Record<string, Shape>>;
}

/**
 * What every run of a mutation on a dialect shares, worked out on the first: what it gives, the
 * shapes its result is decoded by, the statement of an update or a delete, its select compiled to
 * read rows back. A create's statements depend on its rows: they are compiled at each run.
 */
interface MutationPlan {
  /** A delete: its statement. */
  readonly deleted: Named | undefined;
  /** Its select comes back with the write (`RETURNING`): it reads only the written row's columns. */
  readonly direct: boolean;
  /** A list created several rows at a time, then read back by the keys it gives (`keyedRows`). */
  readonly keyed: readonly string[] | undefined;
  /** The shapes of a select that comes back with the write, or of a delete's. */
  readonly returned: Readonly<Record<string, Shape>> | undefined;
  /** Its select, to read the written rows back after the write. */
  readonly selected: Selected | undefined;
  /** An update or a delete whose where fixes a key writes at most one row: that row, or null. */
  readonly single: boolean;
  /** An update: its statement, and where the rows it creates are compiled. */
  readonly updated:
    | { readonly env: Env; readonly scope: Scope; readonly statement: Named }
    | undefined;
}

type Named = Statement & { readonly name?: string };

/**
 * A statement every run sends as it is, named like a query's, except a `RETURNING *`: its columns
 * would change under the plan a client keeps when the table does.
 */
const named = (statement: Statement): Named =>
  statement.sql.includes("RETURNING *")
    ? statement
    : { ...statement, name: statementName(statement.sql) };

const mutationPlans = new WeakMap<CheckedMutation, Map<SqlDialect, MutationPlan>>();

const planOf = (checked: CheckedMutation, dialect: SqlDialect): MutationPlan => {
  const byDialect = mutationPlans.get(checked) ?? new Map<SqlDialect, MutationPlan>();
  mutationPlans.set(checked, byDialect);
  const cached = byDialect.get(dialect);
  if (cached !== undefined) {
    return cached;
  }
  const plan = newPlan(checked, dialect);
  byDialect.set(dialect, plan);
  return plan;
};

const newPlan = (checked: CheckedMutation, dialect: SqlDialect): MutationPlan => {
  const mutation = checked.mutation!;
  const checker = new Checker(checked.schema);
  const compiler = () => new Compiler(checker, dialect, checked.params, checked.targets);
  const table = checked.schema.tables[mutation.table]!;
  const single =
    mutation.kind !== "create" &&
    mutation.where !== undefined &&
    checker.fixesKey(mutation.where, table.keys);
  const keyed = keyedRows(checked, mutation);
  // The columns it writes in its own statement: those that read through relations beside writes
  // through relations are written last (see writeLast).
  const through = mutation.kind === "update" ? throughOf(mutation.children, table) : {};
  const now =
    mutation.kind === "update"
      ? firstColumns(mutation.set, through)
      : ({} as Readonly<Record<string, Expr>>);
  // The foreign keys the rows of its `one` relations fill, created or connected before it.
  const filled = mutation.kind === "update" ? filledColumns(mutation.children, table) : [];
  // An update that writes through its relations only reads its rows: no RETURNING to select from.
  const readOnly =
    mutation.kind === "update" && Object.keys(now).length === 0 && filled.length === 0;
  const direct =
    keyed === undefined &&
    mutation.kind !== "delete" &&
    !readOnly &&
    (mutation.kind !== "update" || lastColumns(mutation.set, through) === undefined) &&
    mutation.select !== undefined &&
    checker.readsWrittenRow(mutation.select, mutation.table);
  const target = targetOf(checked, mutation);
  const read = checker.rowScope(mutation.table, null, "read");
  const plan = {
    deleted: undefined,
    direct,
    keyed,
    returned:
      direct && mutation.select !== undefined
        ? shapeOf(checker, mutation.select, checker.selectScope(mutation))
        : undefined,
    selected: undefined,
    single,
    updated: undefined,
  };
  if (mutation.kind === "delete") {
    const c = compiler();
    const scope = checker.rowScope(mutation.table, mutation.select ?? {}, "returning");
    const env: Env = new Map([[scope.id, { alias: target }]]);
    const where = limitedWhere(c, checked, mutation, read, env, target);
    const returning =
      mutation.select === undefined
        ? "1 AS result"
        : `${c.object(mutation.select, scope, env)} AS result`;
    return {
      ...plan,
      deleted: named(
        c.finish(`DELETE FROM ${c.table(mutation.table)} WHERE ${where} RETURNING ${returning}`),
      ),
      returned: shapeOf(checker, mutation.select ?? {}, scope),
    };
  }
  const selected =
    mutation.select === undefined || direct
      ? undefined
      : (() => {
          const scope = checker.rowScope(mutation.table, mutation.select, "read");
          const c = compiler();
          const object = c.object(
            mutation.select,
            scope,
            new Map([[scope.id, { alias: READ_BACK }]]),
          );
          return { object: c.fragment(object), shape: shapeOf(checker, mutation.select, scope) };
        })();
  if (mutation.kind === "create") {
    return { ...plan, selected };
  }
  const c = compiler();
  const scope = checker.rowScope(mutation.table, null, "set");
  const env: Env = new Map([[scope.id, { alias: target }]]);
  // A relation of the row is read as the update leaves it: joined on the foreign key it writes.
  const columns = checker.updateScope(mutation);
  const written = (column: string) => {
    if (filled.includes(column)) {
      return c.slot({ kind: "fill", name: column });
    }
    const expr = Object.hasOwn(mutation.set, column) ? mutation.set[column] : undefined;
    return expr === undefined ? undefined : c.expr(expr, columns, env);
  };
  const setEnv: Env = new Map([[scope.id, { alias: target, written }]]);
  const set = [
    ...filled.map((name) => `${quote(name)} = ${c.slot({ kind: "fill", name })}`),
    ...Object.entries(now).map(
      ([name, expr]) => `${quote(name)} = ${c.expr(expr, columns, setEnv)}`,
    ),
  ];
  const where = limitedWhere(c, checked, mutation, read, env, target);
  if (readOnly) {
    // Not named: the columns of a `*` would change under the plan a client keeps.
    const statement = c.finish(`SELECT ${target}.* FROM ${c.table(mutation.table)} WHERE ${where}`);
    return { ...plan, selected, updated: { env, scope, statement } };
  }
  const returning = returningOf(checker, mutation, direct, target);
  const statement = c.finish(
    `UPDATE ${c.table(mutation.table)} SET ${set.join(", ")} WHERE ${where}${returning(c, Object.keys(mutation.children).length > 0)}`,
  );
  return { ...plan, selected, updated: { env, scope, statement: named(statement) } };
};

/** The alias of the rows an update or a delete with a limit keeps, in their subquery. */
const LIMITED = quote("~limited");

/**
 * The where of an update or a delete: its own, or, with a `limit`, its rows' key among the first
 * rows its where keeps in its order (`key IN (SELECT key ... ORDER BY ... LIMIT n)`): neither
 * dialect limits an `UPDATE` or a `DELETE` itself (SQLite only with a compile-time option).
 */
const limitedWhere = (
  c: Compiler,
  checked: CheckedMutation,
  mutation: Delete | Update,
  read: Scope,
  env: Env,
  target: string,
): string => {
  if (mutation.limit === undefined) {
    return c.expr(mutation.where!, read, env);
  }
  const key = checked.schema.tables[mutation.table]!.keys[0]!;
  const inner: Env = new Map([[read.id, { alias: LIMITED }]]);
  const columns = (alias: string) => key.map((name) => `${alias}.${quote(name)}`).join(", ");
  const kept = `SELECT ${columns(LIMITED)} FROM ${c.table(mutation.table)} AS ${LIMITED} WHERE ${c.expr(mutation.where!, read, inner)}${c.limited(mutation.orderBy ?? [], mutation.limit, read, inner)}`;
  // The where again outside: a concurrent transaction that took a kept row first changes it, and
  // PostgreSQL checks the outer condition again on the row it waited for, not the subquery.
  const outer = c.expr(mutation.where!, read, env);
  return key.length === 1
    ? `${outer} AND ${columns(target)} IN (${kept})`
    : `${outer} AND (${columns(target)}) IN (${kept})`;
};

/** The placeholders a statement may hold: SQLite's default limit, under PostgreSQL's. */
const MAX_SLOTS = 32_766;
/** The rows of one `INSERT ... VALUES`, as SQLite once limited a compound select. */
const MAX_ROWS = 500;

/**
 * Whether a create writes its rows several at a time (`INSERT ... VALUES (...), (...)`): rows that
 * have no nested rows, and no select. Nothing says in which order a multi-row `RETURNING` gives its
 * rows, so a select would not know which written row is which; nor can `DO UPDATE` meet the same
 * key twice in one statement, which one row at a time does.
 */
/**
 * A list created with a `select`, each row giving its key (a param or a literal for each of its
 * columns), without nested rows or onConflict: its rows are created several at a time, then read
 * back by those keys. Gives the key's columns, or `undefined` when one row at a time it is.
 */
const keyedRows = (checked: CheckedMutation, mutation: Mutation): readonly string[] | undefined => {
  if (
    mutation.kind !== "create" ||
    mutation.select === undefined ||
    mutation.onConflict !== undefined ||
    !Array.isArray(mutation.values) ||
    mutation.values.length < 2
  ) {
    return undefined;
  }
  const key = checked.schema.tables[mutation.table]?.keys[0];
  const rows = mutation.values as readonly CreateRow[];
  const given = (expr: Expr | undefined) =>
    expr !== undefined && (expr.kind === "param" || (expr.kind === "value" && expr.value !== null));
  return key !== undefined &&
    key.length > 0 &&
    rows.every(
      (row) =>
        Object.keys(row.children).length === 0 && key.every((name) => given(row.columns[name])),
    )
    ? key
    : undefined;
};

/**
 * The rows `keyedRows` created, read back in the order they were written. The database finds the
 * position of each row it reads (`CASE` on the keys written), so a key is compared as the column
 * compares it (an int8 pg gives as text, a UUID in capitals), not as JavaScript would.
 */
const readBackKeyed = (
  execution: Execution<CheckedMutation>,
  selected: Selected,
  mutation: Create,
  key: readonly string[],
) =>
  Effect.gen(function* () {
    const { checked, executor } = execution;
    const checker = new Checker(checked.schema);
    const rows = mutation.values as readonly CreateRow[];
    const found: unknown[] = Array.from({ length: rows.length }, () => undefined);
    for (let start = 0; start < rows.length; start += MAX_ROWS) {
      const chunk = rows.slice(start, start + MAX_ROWS);
      const compiler = Compiler.resuming(
        selected.object,
        checker,
        executor.dialect,
        checked.params,
        checked.targets,
      );
      const alias = READ_BACK;
      const object = selected.object.sql;
      const creating = checker.creatingScope(mutation.table, null, "");
      const matches = (row: CreateRow) =>
        key
          .map(
            (name) =>
              `${alias}.${quote(name)} = ${compiler.expr(row.columns[name]!, creating, new Map())}`,
          )
          .join(" AND ");
      const position = `CASE ${chunk.map((row, index) => `WHEN ${matches(row)} THEN ${start + index}`).join(" ")} END`;
      const statement = compiler.finish(
        `SELECT ${object} AS result, ${position} AS "~position" FROM ${compiler.table(mutation.table)} AS ${alias} WHERE ${chunk.map((row) => `(${matches(row)})`).join(" OR ")}`,
      );
      for (const row of yield* runStatement(execution, statement)) {
        found[Number(row["~position"])] = row["result"];
      }
    }
    return yield* decoded((problems) =>
      found.map((result) =>
        result === undefined ? null : decodeObject(result, selected.shape, problems),
      ),
    );
  });

const batches = (mutation: Create, rows: readonly CreateRow[]): boolean =>
  mutation.select === undefined &&
  rows.length > 1 &&
  (mutation.onConflict === undefined || mutation.onConflict.set === "nothing") &&
  rows.every((row) => Object.keys(row.children).length === 0);

/**
 * Creates rows several at a time: consecutive rows that write the same columns share one
 * `INSERT ... VALUES`, cut to the placeholders and rows a statement may hold. A row that writes no
 * column is created alone (`DEFAULT VALUES`). Gives the number of rows created.
 */
const insertBatches = (
  execution: Execution<CheckedMutation>,
  checker: Checker,
  mutation: Create,
  rows: readonly CreateRow[],
): Effect.Effect<number, GraphExecutionError> =>
  Effect.gen(function* () {
    const { checked, executor } = execution;
    const compiler = () => new Compiler(checker, executor.dialect, checked.params, checked.targets);
    const conflict =
      mutation.onConflict === undefined
        ? ""
        : ` ON CONFLICT (${mutation.onConflict.on.map(quote).join(", ")}) DO NOTHING`;
    let count = 0;
    let c = compiler();
    let names: readonly string[] | undefined;
    let tuples: string[] = [];
    const flush = function* () {
      if (names === undefined || tuples.length === 0) {
        return;
      }
      const sql =
        names.length === 0
          ? `INSERT INTO ${c.table(mutation.table)} DEFAULT VALUES`
          : `INSERT INTO ${c.table(mutation.table)} (${names.map(quote).join(", ")}) VALUES ${tuples.join(", ")}`;
      const created = yield* runStatement(
        execution,
        c.finish(`${sql}${conflict} RETURNING 1 AS one`),
      );
      count += created.length;
      c = compiler();
      tuples = [];
    };
    for (const row of rows) {
      const columns = Object.keys(row.columns);
      const same =
        names !== undefined &&
        names.length > 0 &&
        names.length === columns.length &&
        names.every((name, index) => columns[index] === name);
      if (!same || tuples.length >= MAX_ROWS) {
        yield* flush();
        names = columns;
      }
      const scope = checker.creatingScope(mutation.table, null, "");
      const before = c.slotCount;
      const values = Object.values(row.columns).map((expr) =>
        c.expr(expr, scope, creatingEnv(c, scope, new Map(), row, {})),
      );
      if (c.slotCount > MAX_SLOTS && tuples.length > 0) {
        // This row's placeholders go past the limit: the rows before it go first, it starts the next.
        c.dropSlots(before);
        yield* flush();
        names = columns;
        tuples.push(
          `(${Object.values(row.columns)
            .map((expr) => c.expr(expr, scope, creatingEnv(c, scope, new Map(), row, {})))
            .join(", ")})`,
        );
        continue;
      }
      tuples.push(`(${values.join(", ")})`);
    }
    yield* flush();
    return count;
  });

/**
 * The row of a `one` relation whose foreign key the row holds, before the row is written: the row
 * it creates (or the existing one its conflict keeps), or the row `connect` finds by a key, or the
 * one its `onMissing` creates when none matches.
 */
const referredRow = (
  execution: Execution<CheckedMutation>,
  checker: Checker,
  scope: Scope,
  env: Env,
  name: string,
  children: Nested,
  relation: GraphRelation,
  counts: Counts | undefined,
): Effect.Effect<Row | undefined, GraphExecutionError | GraphMissingError> =>
  Effect.gen(function* () {
    const create = (created: NestedCreate, conflict: Conflict | undefined) =>
      createRow(
        execution,
        checker,
        created.rows[0]!,
        relation.table,
        checker.nestedScope(scope, name, relation),
        env,
        [],
        conflict,
        undefined,
        belowOf(counts?.[name], "create"),
        true,
      );
    const created = children.create;
    if (created !== undefined) {
      const referred = yield* create(created, created.onConflict);
      if (referred !== undefined) {
        bump(counts?.[name], "create", 1);
      }
      return referred;
    }
    const link = children.connect;
    if (link?.where === undefined) {
      return undefined;
    }
    const { checked, executor } = execution;
    const c = new Compiler(checker, executor.dialect, checked.params, checked.targets);
    const target = quote(checked.schema.tables[relation.table]?.name ?? relation.table);
    const read = checker.rowScope(relation.table, null, "read");
    const [found] = yield* runStatement(
      execution,
      c.finish(
        `SELECT ${target}.* FROM ${c.table(relation.table)} WHERE ${c.expr(link.where, read, new Map([[read.id, { alias: target }]]))}`,
      ),
    );
    const connected =
      found ??
      (link.onMissing === undefined || link.onMissing === "fail"
        ? yield* Effect.fail(missingError(relation.table, name))
        : yield* create(link.onMissing, undefined));
    if (connected !== undefined) {
      bump(counts?.[name], "connect", 1);
    }
    return connected;
  });

/** The existing row a conflict kept as it was, read by the conflict's key as the row gives it. */
const existingRow = (
  execution: Execution<CheckedMutation>,
  checker: Checker,
  row: CreateRow,
  tableName: string,
  scope: Scope,
  env: Env,
  given: readonly (readonly [string, unknown])[],
  conflict: Conflict,
): Effect.Effect<Row | undefined, GraphExecutionError> =>
  Effect.gen(function* () {
    const { checked, executor } = execution;
    const c = new Compiler(checker, executor.dialect, checked.params, checked.targets);
    const rowEnv = creatingEnv(c, scope, env, row, Object.fromEntries(given));
    const known = new Map(given);
    const match = conflict.on.map((column) => {
      const expr = Object.hasOwn(row.columns, column) ? row.columns[column] : undefined;
      const value =
        expr === undefined
          ? c.slot({ kind: "value", value: known.get(column) ?? null })
          : c.expr(expr, scope, rowEnv);
      return `${quote(column)} = ${value}`;
    });
    const [existing] = yield* runStatement(
      execution,
      c.finish(`SELECT * FROM ${c.table(tableName)} WHERE ${match.join(" AND ")}`),
    );
    return existing;
  });

/**
 * The env a row being created compiles its values in: the row reaches its `one` relations through
 * the foreign key it is given, a value of its own (`written`) or one the run has in hand (`given`:
 * from its parent row, or the row of a relation created first).
 */
const creatingEnv = (
  c: Compiler,
  scope: Scope,
  env: Env,
  row: CreateRow,
  given: Readonly<Record<string, unknown>>,
): Env =>
  new Map(env).set(scope.id, {
    row: given,
    written: (column) => {
      const expr = Object.hasOwn(row.columns, column) ? row.columns[column] : undefined;
      return expr === undefined ? undefined : c.expr(expr, scope, env);
    },
  });

/** `ON CONFLICT ...` of an insert into `tableName`, compiled with `c`. */
const conflictSql = (c: Compiler, checker: Checker, tableName: string, conflict: Conflict) => {
  const on = conflict.on.map(quote).join(", ");
  if (conflict.set === "nothing") {
    return ` ON CONFLICT (${on}) DO NOTHING`;
  }
  const existing = checker.conflictScope(tableName);
  const sqlName = checker.schema.tables[tableName]?.name ?? tableName;
  const env: Env = new Map([[existing.id, { alias: quote(sqlName) }]]);
  const set = Object.entries(conflict.set).map(
    ([name, expr]) => `${quote(name)} = ${c.expr(expr, existing, env)}`,
  );
  const where =
    conflict.where === undefined ? "" : ` WHERE ${c.expr(conflict.where, existing, env)}`;
  return ` ON CONFLICT (${on}) DO UPDATE SET ${set.join(", ")}${where}`;
};

/**
 * Creates one row and the rows of its relations. The row of a `one` relation whose foreign key the
 * row holds is created first: its key fills those columns. Then the row, then the rows that hold its
 * key (a `many` relation, or a `one` relation whose foreign key is the target's): their foreign key
 * is filled from the row the database returned, and `..` reads that row.
 */
const createRow = (
  execution: Execution<CheckedMutation>,
  checker: Checker,
  row: CreateRow,
  tableName: string,
  scope: Scope,
  env: Env,
  filled: readonly (readonly [string, unknown])[],
  conflict: Conflict | undefined,
  /** What the root row's RETURNING also gives (see `write`). */
  returning: ((c: Compiler, nested: boolean) => string) | undefined,
  /** What its relations write is counted in. */
  counts: Counts | undefined,
  /**
   * It gives its key to the row it belongs to: when its conflict leaves the existing row as it is
   * (`set: "nothing"`, a `where` that keeps it), that row is read back by the conflict's key.
   */
  taken = false,
): Effect.Effect<Row | undefined, GraphExecutionError | GraphMissingError> =>
  Effect.gen(function* () {
    const { checked, executor } = execution;
    const table = checked.schema.tables[tableName]!;
    const inserted = insertRow(
      execution,
      checker,
      row,
      tableName,
      scope,
      env,
      filled,
      conflict,
      returning,
      counts,
      taken,
    );
    // A conflict may keep the row out: the rows written first for it then belong to nothing.
    const created =
      conflict !== undefined && writesFirst(row.children, table)
        ? yield* withoutOrphans(executor, counts, inserted, (row) => row !== undefined, undefined)
        : yield* inserted;
    if (created === undefined) {
      return undefined;
    }
    yield* writeRelations(
      execution,
      checker,
      row.children,
      table,
      scope,
      undefined,
      [{ env, row: created }],
      counts,
    );
    return created;
  });

/**
 * The insert of `createRow`, after the rows of its `one` relations whose foreign key it holds: the
 * row created, the existing one its conflict keeps when `taken`, or `undefined` when none.
 */
const insertRow = (
  execution: Execution<CheckedMutation>,
  checker: Checker,
  row: CreateRow,
  tableName: string,
  scope: Scope,
  env: Env,
  filled: readonly (readonly [string, unknown])[],
  conflict: Conflict | undefined,
  returning: ((c: Compiler, nested: boolean) => string) | undefined,
  counts: Counts | undefined,
  taken: boolean,
): Effect.Effect<Row | undefined, GraphExecutionError | GraphMissingError> =>
  Effect.gen(function* () {
    const { checked, executor } = execution;
    const table = checked.schema.tables[tableName]!;
    const nested = Object.entries(row.children).map(
      ([name, children]) => [name, children, table.relations[name]!] as const,
    );
    const fills: (readonly [string, unknown])[] = [];
    for (const [name, children, relation] of nested) {
      if (relation.foreignKey !== "local") {
        continue;
      }
      const referred = yield* referredRow(
        execution,
        checker,
        scope,
        env,
        name,
        children,
        relation,
        counts,
      );
      for (const [local, remote] of relation.on) {
        fills.push([local, referred?.[remote] ?? null]);
      }
    }
    const c = new Compiler(checker, executor.dialect, checked.params, checked.targets);
    const given = [...filled, ...fills];
    const names = [...given.map(([name]) => name), ...Object.keys(row.columns)];
    const rowEnv = creatingEnv(c, scope, env, row, Object.fromEntries(given));
    const values = [
      ...given.map(([, value]) => c.slot({ kind: "value", value })),
      ...Object.values(row.columns).map((expr) => c.expr(expr, scope, rowEnv)),
    ];
    const target = c.table(tableName);
    const sql =
      names.length === 0
        ? `INSERT INTO ${target} DEFAULT VALUES`
        : `INSERT INTO ${target} (${names.map(quote).join(", ")}) VALUES (${values.join(", ")})`;
    const onConflict = conflict === undefined ? "" : conflictSql(c, checker, tableName, conflict);
    // A nested row returns itself: its key fills the foreign keys of the rows around it.
    const statement = c.finish(
      `${sql}${onConflict}${returning === undefined ? " RETURNING *" : returning(c, Object.keys(row.children).length > 0)}`,
    );
    const [inserted] = yield* runStatement(execution, statement);
    return inserted === undefined && taken && conflict !== undefined
      ? yield* existingRow(execution, checker, row, tableName, scope, env, given, conflict)
      : inserted;
  });

/** A row's own write wrote nothing: the rows written first for it go with it (see withoutOrphans). */
class Unwritten extends Data.TaggedError("Unwritten") {}

/**
 * Whether a row writes rows before itself: those of its `one` relations whose foreign key it holds,
 * created, or created by a `connect` that finds none.
 */
const writesFirst = (children: Readonly<Record<string, Nested>>, table: GraphTable): boolean =>
  Object.entries(children).some(
    ([name, nested]) =>
      table.relations[name]?.foreignKey === "local" &&
      (nested.create !== undefined || typeof nested.connect?.onMissing === "object"),
  );

/**
 * Writes a row after the rows of its `one` relations whose foreign key it holds. When the row
 * itself is not written (an update that matches none, an insert its conflict keeps out), those rows
 * would belong to nothing: a savepoint rolls them back, their counts go back to what they were, and
 * the write gives `nothing`, as it would have without them. A failure rolls back as before.
 */
const withoutOrphans = <A, E, R>(
  executor: GraphExecutor,
  counts: Counts | undefined,
  write: Effect.Effect<A, E, R>,
  written: (result: A) => boolean,
  nothing: A,
): Effect.Effect<A, E | GraphExecutionError, R> => {
  const before = counts === undefined ? undefined : structuredClone(counts);
  return executor
    .transaction(
      Effect.flatMap(write, (result) =>
        written(result) ? Effect.succeed(result) : Effect.fail(new Unwritten()),
      ),
    )
    .pipe(
      Effect.catchTag("Unwritten", () => {
        if (counts !== undefined && before !== undefined) {
          restoreCounts(counts, before);
        }
        return Effect.succeed(nothing);
      }),
    );
};

/** Puts counts back to what they were, in place: the counts above hold them. */
const restoreCounts = (counts: Counts, before: Counts): void => {
  for (const [name, operations] of Object.entries(before)) {
    for (const [operation, count] of Object.entries(operations)) {
      const now = counts[name]![operation]!;
      if (typeof count === "number" || typeof now === "number") {
        counts[name]![operation] = count;
        continue;
      }
      now.count = count.count;
      if (count.set !== undefined) {
        restoreCounts(now.set!, count.set);
      }
      if (count.values !== undefined) {
        restoreCounts(now.values!, count.values);
      }
    }
  }
};

/**
 * The values of a key and of the foreign key that refers to it, as one text that matches across
 * their representations: an `int4` key and an `int8` foreign key come from pg as `1` and `"1"`.
 */
const linkText = (values: readonly unknown[]) =>
  JSON.stringify(
    values.map((value) =>
      typeof value === "number" || typeof value === "bigint" ? String(value) : (value ?? null),
    ),
  );

/**
 * What a mutation wrote through its relations, where its definition writes it: per relation, per
 * operation, the rows it wrote, or `{ count, set }` / `{ count, values }` for an operation that
 * writes through relations itself. Built with every operation at 0, then counted as they run.
 */
type Counts = Record<string, Record<string, Count>>;
type Count = number | { count: number; set?: Counts; values?: Counts };

/** The counts of the relations of a row, or `undefined` when it writes through none. */
const countsOf = (children: Readonly<Record<string, Nested>>): Counts | undefined => {
  const counts: Counts = {};
  for (const [name, nested] of Object.entries(children)) {
    const operations: Record<string, Count> = {};
    if (nested.delete !== undefined) {
      operations["delete"] = 0;
    }
    if (nested.update !== undefined) {
      const set = countsOf(nested.update.children);
      operations["update"] = set === undefined ? 0 : { count: 0, set };
    }
    if (nested.disconnect !== undefined) {
      operations["disconnect"] = 0;
    }
    if (nested.connect !== undefined) {
      operations["connect"] = 0;
    }
    if (nested.create !== undefined) {
      const values = rowsCountsOf(nested.create.rows);
      operations["create"] = values === undefined ? 0 : { count: 0, values };
    }
    if (Object.keys(operations).length > 0) {
      counts[name] = operations;
    }
  }
  return Object.keys(counts).length === 0 ? undefined : counts;
};

/** The counts of rows created together: what any of them writes through its relations. */
const rowsCountsOf = (rows: readonly CreateRow[]): Counts | undefined =>
  rows
    .map((row) => countsOf(row.children))
    .reduce<Counts | undefined>((merged, counts) => mergeCounts(merged, counts), undefined);

const mergeCounts = (a: Counts | undefined, b: Counts | undefined): Counts | undefined => {
  if (a === undefined || b === undefined) {
    return a ?? b;
  }
  const merged: Counts = { ...a };
  for (const [name, operations] of Object.entries(b)) {
    const into: Record<string, Count> = { ...merged[name] };
    for (const [operation, count] of Object.entries(operations)) {
      into[operation] = mergeCount(into[operation], count);
    }
    merged[name] = into;
  }
  return merged;
};

const mergeCount = (a: Count | undefined, b: Count): Count => {
  if (typeof b === "number" && (a === undefined || typeof a === "number")) {
    return 0;
  }
  const set = mergeCounts(countsIn(a, "set"), countsIn(b, "set"));
  const values = mergeCounts(countsIn(a, "values"), countsIn(b, "values"));
  return {
    count: 0,
    ...(set === undefined ? {} : { set }),
    ...(values === undefined ? {} : { values }),
  };
};

/** What a count writes through relations itself, via `set` or `values`. */
const countsIn = (count: Count | undefined, via: "set" | "values"): Counts | undefined =>
  count === undefined || typeof count === "number" ? undefined : count[via];

/** Adds `rows` to the count of an operation. */
const bump = (operations: Record<string, Count> | undefined, operation: string, rows: number) => {
  const count = operations?.[operation];
  if (operations === undefined || count === undefined) {
    return;
  }
  if (typeof count === "number") {
    operations[operation] = count + rows;
  } else {
    count.count += rows;
  }
};

/** The counts of what an operation writes through relations itself. */
const belowOf = (
  operations: Record<string, Count> | undefined,
  operation: string,
  via: "set" | "values" = "values",
): Counts | undefined => countsIn(operations?.[operation], via);

/**
 * A row just written, and what reads the rows above it (`../..`, ...): the env its own relations
 * are compiled in, its row added.
 */
interface WrittenRow {
  readonly env: Env;
  readonly row: Row;
}

/**
 * The rows above the rows of a level, as statements join them: the scope of the level above, the
 * relation it reached this level through, and the level above that.
 */
interface Up {
  readonly relation: GraphRelation;
  readonly scope: Scope;
  readonly up: Up | undefined;
}

/**
 * What is written through the relations of rows just written (`rows`): for each relation, its
 * `delete`, its `update` (then what its updated rows write through theirs), its `disconnect`, its
 * `connect`, then its `create`, row by row. A `delete`, an `update` or a `disconnect` is one
 * statement for all the rows (their keys `IN` a list, cut in chunks), not one per row; a
 * `connect` has one row (the checker sees to it). The rows created take the key of their row, and
 * `..` reads that row, `../..` the one above it.
 */
const writeRelations = (
  execution: Execution<CheckedMutation>,
  checker: Checker,
  children: Readonly<Record<string, Nested>>,
  table: GraphTable,
  scope: Scope,
  up: Up | undefined,
  rows: readonly WrittenRow[],
  /** What they write is counted in. */
  counts: Counts | undefined,
  /** The columns their updates read through relations, written once every write is done. */
  lasts: Last[] = [],
  /** How many relations below the mutation's rows these rows are. */
  depth = 0,
): Effect.Effect<void, GraphExecutionError | GraphMissingError> =>
  Effect.gen(function* () {
    for (const [name, nested] of Object.entries(children)) {
      const relation = table.relations[name]!;
      // The row of a relation whose key the row holds is created before it (see createRow).
      if (relation.foreignKey === "local" || rows.length === 0) {
        continue;
      }
      const operations = counts?.[name];
      const related = (
        mode: "count" | "rows",
        compile: (c: Compiler, related: Related) => Statement,
      ) => writeRelated(execution, checker, scope, up, name, relation, rows, mode, compile);
      if (nested.delete !== undefined) {
        const { count } = yield* related("count", (c, at) =>
          at.statement(
            `DELETE FROM ${c.table(relation.table)} WHERE ${at.match}${at.where(nested.delete!.where)}`,
          ),
        );
        bump(operations, "delete", count);
      }
      const update = nested.update;
      if (update !== undefined) {
        const deeper = Object.keys(update.children).length > 0;
        // A relation's update is beside writes through relations: always written last.
        const late = lastColumns(update.set, { [name]: nested });
        const { count, rows: updated } = yield* related(
          deeper || late !== undefined ? "rows" : "count",
          (c, at) => {
            const set = Object.entries(firstColumns(update.set, { [name]: nested })).map(
              ([column, expr]) => `${quote(column)} = ${at.value(expr)}`,
            );
            // An update that writes through their relations only reads the related rows.
            return at.statement(
              set.length === 0
                ? `SELECT ${at.alias}.* FROM ${c.table(relation.table)} WHERE ${at.match}${at.where(update.where)}`
                : `UPDATE ${c.table(relation.table)} SET ${set.join(", ")} WHERE ${at.match}${at.where(update.where)}${deeper || late !== undefined ? " RETURNING *" : ""}`,
            );
          },
        );
        bump(operations, "update", count);
        if (late !== undefined) {
          lasts.push({
            depth: depth + 1,
            write: writeLast(
              execution,
              checker,
              relation.table,
              checker.relatedScope(scope, name, relation.table, "setRead"),
              late,
              updated,
            ),
          });
        }
        if (deeper) {
          // Each updated row reads the row it belongs to, and the rows above that one.
          const parents = new Map(
            rows.map((written) => [
              linkText(relation.on.map(([local]) => written.row[local])),
              written,
            ]),
          );
          const below = updated.flatMap((row): WrittenRow[] => {
            const parent = parents.get(linkText(relation.on.map(([, remote]) => row[remote])));
            return parent === undefined
              ? []
              : [{ env: new Map(parent.env).set(scope.id, { row: parent.row }), row }];
          });
          yield* writeRelations(
            execution,
            checker,
            update.children,
            execution.checked.schema.tables[relation.table]!,
            checker.relatedScope(scope, name, relation.table, "set"),
            { relation, scope, up },
            below,
            belowOf(operations, "update", "set"),
            lasts,
            depth + 1,
          );
        }
      }
      if (nested.disconnect !== undefined) {
        const where = nested.disconnect.where;
        const { count } = yield* related("count", (c, at) =>
          at.statement(
            `UPDATE ${c.table(relation.table)} SET ${relation.on.map(([, remote]) => `${quote(remote)} = NULL`).join(", ")} WHERE ${at.match}${at.where(where)}`,
          ),
        );
        bump(operations, "disconnect", count);
      }
      if (nested.connect?.where !== undefined) {
        const where = nested.connect.where;
        const { checked, executor } = execution;
        const child = quote(checked.schema.tables[relation.table]?.name ?? relation.table);
        const read = checker.relatedScope(scope, name, relation.table, "read");
        for (const { env, row } of rows) {
          const c = new Compiler(checker, executor.dialect, checked.params, checked.targets);
          const connectEnv: Env = new Map(env)
            .set(scope.id, { row })
            .set(read.id, { alias: child });
          const key = (local: string) => c.slot({ kind: "value", value: row[local] ?? null });
          const set = relation.on.map(([local, remote]) => `${quote(remote)} = ${key(local)}`);
          // The rows already connected to it are neither written again nor counted.
          const other = relation.on
            .map(
              ([local, remote]) =>
                `${child}.${quote(remote)} ${executor.dialect === "sqlite" ? "IS NOT" : "IS DISTINCT FROM"} ${key(local)}`,
            )
            .join(" OR ");
          bump(
            operations,
            "connect",
            yield* countStatement(
              execution,
              c.finish(
                `UPDATE ${c.table(relation.table)} SET ${set.join(", ")} WHERE (${c.expr(where, read, connectEnv)}) AND (${other})`,
              ),
            ),
          );
        }
      }
      const created = nested.create;
      if (created !== undefined) {
        for (const { env, row } of rows) {
          const childEnv: Env = new Map(env).set(scope.id, { row });
          const childFilled = relation.on.map(
            ([local, remote]) => [remote, row[local] ?? null] as const,
          );
          if (created.from !== undefined) {
            // One `INSERT ... SELECT` for the rows of the source, under the key of this row.
            const { checked, executor } = execution;
            const c = new Compiler(checker, executor.dialect, checked.params, checked.targets);
            const insert = c.insertSelect(
              relation.table,
              created.from,
              created.rows[0]!,
              created.onConflict !== undefined,
              { env: childEnv, filled: childFilled, scope: checker.fromParent(scope) },
            );
            const onConflict =
              created.onConflict === undefined
                ? ""
                : conflictSql(c, checker, relation.table, created.onConflict);
            const written = yield* runStatement(
              execution,
              c.finish(`${insert}${onConflict} RETURNING 1 AS one`),
            );
            bump(operations, "create", written.length);
            continue;
          }
          for (const child of created.rows) {
            const inserted = yield* createRow(
              execution,
              checker,
              child,
              relation.table,
              checker.nestedScope(scope, name, relation),
              childEnv,
              childFilled,
              created.onConflict,
              undefined,
              belowOf(operations, "create", "values"),
            );
            if (inserted !== undefined) {
              bump(operations, "create", 1);
            }
          }
        }
      }
    }
  });

/** Columns of an update's `set` written last, once every write through relations is done. */
interface Last {
  readonly depth: number;
  readonly write: Effect.Effect<void, GraphExecutionError | GraphMissingError>;
}

/**
 * The columns of a `set` that read through a relation, in a mutation that writes through
 * relations (`children`, or a relation's update): written last, or none.
 */
const lastColumns = (
  set: Readonly<Record<string, Expr>>,
  children: Readonly<Record<string, unknown>>,
): Readonly<Record<string, Expr>> | undefined => {
  if (Object.keys(children).length === 0) {
    return undefined;
  }
  const late = Object.entries(set).filter(([, expr]) => readsRelation(expr));
  return late.length === 0 ? undefined : Object.fromEntries(late);
};

/** The relations written through after the row: not those whose foreign key the row holds. */
const throughOf = (
  children: Readonly<Record<string, Nested>>,
  table: GraphTable,
): Readonly<Record<string, Nested>> =>
  Object.fromEntries(
    Object.entries(children).filter(([name]) => table.relations[name]?.foreignKey !== "local"),
  );

/** The foreign keys the rows of the `one` relations an update creates or connects fill. */
const filledColumns = (
  children: Readonly<Record<string, Nested>>,
  table: GraphTable,
): readonly string[] =>
  Object.keys(children).flatMap((name) => {
    const relation = table.relations[name];
    return relation?.foreignKey === "local" ? relation.on.map(([local]) => local) : [];
  });

/** The columns of a `set` written in its own statement: those not written last. */
const firstColumns = (
  set: Readonly<Record<string, Expr>>,
  children: Readonly<Record<string, unknown>>,
): Readonly<Record<string, Expr>> => {
  const late = lastColumns(set, children);
  return late === undefined
    ? set
    : Object.fromEntries(Object.entries(set).filter(([name]) => !Object.hasOwn(late, name)));
};

/**
 * Writes the columns that read through relations once every write through relations is done:
 * one `UPDATE` of the rows written, by their key (cut in chunks), the relations read as the
 * mutation leaves them (see lastIssue in check.ts).
 */
const writeLast = (
  execution: Execution<CheckedMutation>,
  checker: Checker,
  tableName: string,
  scope: Scope,
  set: Readonly<Record<string, Expr>>,
  rows: readonly Row[],
): Effect.Effect<void, GraphExecutionError> =>
  Effect.gen(function* () {
    const { checked, executor } = execution;
    const table = checked.schema.tables[tableName]!;
    const key = table.keys[0]!;
    const target = quote(table.name ?? tableName);
    const size = chunkSize(key.length);
    for (let start = 0; start < rows.length; start += size) {
      const chunk = rows.slice(start, start + size);
      const c = new Compiler(checker, executor.dialect, checked.params, checked.targets);
      const env: Env = new Map([[scope.id, { alias: target }]]);
      const columns = Object.entries(set).map(
        ([name, expr]) => `${quote(name)} = ${c.expr(expr, scope, env)}`,
      );
      const match = valuesIn(c, key.map(quote), chunk, key);
      yield* countStatement(
        execution,
        c.finish(`UPDATE ${c.table(tableName)} SET ${columns.join(", ")} WHERE ${match}`),
      );
    }
  });

/** How many rows of `width` values one statement lists: the slots stay under the limit. */
const chunkSize = (width: number) => Math.max(1, Math.min(1000, Math.floor(MAX_SLOTS / 2 / width)));

/** `columns` among the values `names` of `rows`: `col IN (...)`, or `(a, b) IN ((...), ...)`. */
const valuesIn = (
  c: Compiler,
  columns: readonly string[],
  rows: readonly Row[],
  names: readonly string[],
) => {
  const value = (row: Row, name: string) => c.slot({ kind: "value", value: row[name] ?? null });
  return names.length === 1
    ? `${columns[0]} IN (${rows.map((row) => value(row, names[0]!)).join(", ")})`
    : `(${columns.join(", ")}) IN (${rows
        .map((row) => `(${names.map((name) => value(row, name)).join(", ")})`)
        .join(", ")})`;
};

/** The alias of the row a related row belongs to (`..`), and of the rows above it (`../..`, ...). */
const ancestor = (level: number) => quote(level === 0 ? "~parent" : `~parent_${level}`);

/** What compiles the statement that updates or deletes the related rows of a chunk of rows. */
interface Related {
  /** The related table's name in the statement. */
  readonly alias: string;
  /** Keeps the related rows of the chunk: their foreign key is one of the rows' keys. */
  readonly match: string;
  readonly statement: (sql: string) => Statement;
  /** A value of the related row: `..`, `../..` read the rows above, through a subquery on them. */
  readonly value: (expr: Expr) => string;
  /** ` AND ...` of a where, or nothing: the rows above are read through `EXISTS`. */
  readonly where: (expr: Expr | undefined) => string;
}

/**
 * Runs one statement per chunk of `rows` on their related rows through `relation`, and gives the
 * rows the statements returned. The related rows are those whose foreign key is the key of one of
 * the rows. A value or a where that reads the rows above (`..`, `../..`) reads them through a
 * subquery that joins them, as updated, from the row (`"~parent"`) up to the highest one it reads
 * (`"~parent_1"`, ...), each through the relation that reached the level below it.
 */
const writeRelated = (
  execution: Execution<CheckedMutation>,
  checker: Checker,
  scope: Scope,
  up: Up | undefined,
  name: string,
  relation: GraphRelation,
  rows: readonly WrittenRow[],
  /** `count`: only the number of rows changed is used; `rows`: the rows it returns too. */
  mode: "count" | "rows",
  compile: (c: Compiler, related: Related) => Statement,
): Effect.Effect<{ readonly count: number; readonly rows: Row[] }, GraphExecutionError> =>
  Effect.gen(function* () {
    const { checked, executor } = execution;
    const child = quote(checked.schema.tables[relation.table]?.name ?? relation.table);
    const read = checker.relatedScope(scope, name, relation.table, "read");
    // The rows above, from the row the related rows belong to: their scope and alias, and how each
    // joins the one below it.
    const levels: { readonly on: string; readonly scope: Scope }[] = [
      {
        on: relation.on
          .map(([local, remote]) => `${ancestor(0)}.${quote(local)} = ${child}.${quote(remote)}`)
          .join(" AND "),
        scope,
      },
    ];
    for (let level = up; level !== undefined; level = level.up) {
      const index = levels.length;
      levels.push({
        on: level.relation.on
          .map(
            ([local, remote]) =>
              `${ancestor(index)}.${quote(local)} = ${ancestor(index - 1)}.${quote(remote)}`,
          )
          .join(" AND "),
        scope: level.scope,
      });
    }
    const env: Env = new Map([
      [read.id, { alias: child }],
      ...levels.map(({ scope: above }, index) => [above.id, { alias: ancestor(index) }] as const),
    ]);
    // The highest row a compiled value or where reads, or -1.
    const highest = (sql: string) =>
      levels.findLastIndex((_, index) => sql.includes(ancestor(index)));
    const columns = relation.on.map(([, remote]) => `${child}.${quote(remote)}`);
    // The statement's own placeholders (its set, its where) take part of the limit.
    const size = chunkSize(relation.on.length);
    const written: Row[] = [];
    let count = 0;
    for (let start = 0; start < rows.length; start += size) {
      const chunk = rows.slice(start, start + size);
      const c = new Compiler(checker, executor.dialect, checked.params, checked.targets);
      /** `FROM` the rows above, up to `top`, and the condition that ties them to the related row. */
      const above = (top: number) => ({
        from: levels
          .slice(0, top + 1)
          .map(({ scope: level }, index) =>
            index === 0
              ? `${c.table(level.table!)} AS ${ancestor(0)}`
              : `JOIN ${c.table(level.table!)} AS ${ancestor(index)} ON ${levels[index]!.on}`,
          )
          .join(" "),
        on: levels[0]!.on,
      });
      const match = valuesIn(
        c,
        columns,
        chunk.map(({ row }) => row),
        relation.on.map(([local]) => local),
      );
      const statement = compile(c, {
        alias: child,
        match,
        statement: (sql) => c.finish(sql),
        value: (expr) => {
          const sql = c.expr(expr, { ...read, write: "set" }, env);
          const top = highest(sql);
          if (top < 0) {
            return sql;
          }
          const { from, on } = above(top);
          return `(SELECT ${sql} FROM ${from} WHERE ${on})`;
        },
        where: (expr) => {
          if (expr === undefined) {
            return "";
          }
          const sql = c.expr(expr, read, env);
          const top = highest(sql);
          if (top < 0) {
            return ` AND (${sql})`;
          }
          const { from, on } = above(top);
          return ` AND EXISTS (SELECT 1 FROM ${from} WHERE ${on} AND (${sql}))`;
        },
      });
      if (mode === "count") {
        count += yield* countStatement(execution, statement);
      } else {
        written.push(...(yield* runStatement(execution, statement)));
      }
    }
    return { count: mode === "count" ? count : written.length, rows: written };
  });

// ---------------------------------------------------------------------------
// Advisory locks

/** The key of an advisory lock: one 64-bit integer, or two 32-bit ones. */
export type AdvisoryKey = bigint | number | readonly [number, number];

export interface AdvisoryLockOptions {
  /** What to do when another transaction holds it: wait (default), give `false`, or fail. */
  readonly onLocked?: "fail" | "skip" | "wait";
  /** Shared: held with other shared holders, never with an exclusive one. */
  readonly shared?: boolean;
}

const ADVISORY_OUTSIDE = "✗ an advisory lock is held until its transaction ends: take it in one";

/**
 * Takes a PostgreSQL advisory lock until the transaction ends (`pg_advisory_xact_lock`): it locks a
 * key of the application's, not rows. `true` when taken; `false` when skipped (`onLocked: "skip"`).
 */
export const advisoryLock = (
  executor: GraphExecutor<"postgresql">,
  key: AdvisoryKey,
  options: AdvisoryLockOptions = {},
): Effect.Effect<boolean, GraphCheckError | GraphExecutionError> =>
  Effect.gen(function* () {
    if (!(yield* executor.inTransaction)) {
      return yield* Effect.fail(refuse([{ location: [], message: ADVISORY_OUTSIDE }]));
    }
    const keys = typeof key === "object" ? key : [key];
    const ints = keys.length === 2 ? "integer" : "bigint";
    const args = keys.map((_, index) => `$${index + 1}::${ints}`).join(", ");
    const values = keys.map((part) => (typeof part === "bigint" ? String(part) : part));
    const onLocked = options.onLocked ?? "wait";
    const name = `pg_${onLocked === "wait" ? "" : "try_"}advisory_xact_lock${options.shared === true ? "_shared" : ""}`;
    const sql = `SELECT ${name}(${args})${onLocked === "wait" ? "" : " AS taken"}`;
    const [row] = yield* executor.all(sql, values);
    if (onLocked === "wait") {
      return true;
    }
    const taken = row?.["taken"] === true;
    if (!taken && onLocked === "fail") {
      return yield* Effect.fail(
        new GraphExecutionError({
          cause: undefined,
          contention: { kind: "locked" },
          message: "the advisory lock is held by another transaction",
          sql,
        }),
      );
    }
    return taken;
  });
