// Running checked definitions: one transaction per mutation (a savepoint inside a transaction), params checked against the codec of
// their position before they reach the database, results decoded from the JSON they come back as.
import { Context, Data, Effect, Exit, Semaphore } from "effect";

import type { CreateRow, GraphIssue, Mutation } from "./ast.ts";
import { Checker } from "./check.ts";
import type { ParamType, Scope } from "./check.ts";
import { Compiler, quote, shapeOf } from "./compile.ts";
import type { Env, Shape, Slot, Statement } from "./compile.ts";
import type { Checked, CheckedMutation, CheckedQuery } from "./define.ts";
import type { GraphRead, SqlDialect } from "./schema.ts";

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

/** The database refused a statement. */
export class GraphExecutionError extends Data.TaggedError("GraphExecutionError")<{
  readonly cause: unknown;
  readonly message: string;
  readonly sql: string;
}> {}

export type Row = Readonly<Record<string, unknown>>;

/**
 * One connection, as the graph uses it. `sqliteExecutor` and `postgresqlExecutor` adapt drivers,
 * `graphExecutor` any other.
 */
export interface GraphExecutor<D extends SqlDialect = SqlDialect> {
  readonly all: (
    sql: string,
    params: readonly unknown[],
  ) => Effect.Effect<readonly Row[], GraphExecutionError>;
  readonly dialect: D;
  /**
   * Runs `body` in a transaction: committed when it succeeds, rolled back when it fails or is
   * interrupted. What runs on this executor from the body's fibers takes part in it; inside another
   * transaction, it is a savepoint. Other fibers wait for it to end.
   */
  readonly transaction: <A, E, R>(
    body: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | GraphExecutionError, R>;
}

const executionError = (sql: string) => (cause: unknown) =>
  new GraphExecutionError({
    cause,
    message: cause instanceof Error ? cause.message : String(cause),
    sql,
  });

/** A transaction open on a connection: how deep it is, and the turn its statements take. */
interface Level {
  readonly depth: number;
  readonly turn: Semaphore.Semaphore;
}

/** The transactions the current fiber is inside, by connection. Forked fibers inherit them. */
const Levels = Context.Reference<ReadonlyMap<object, Level>>("@uncutsql/graph/Levels", {
  defaultValue: () => new Map(),
});

/**
 * An executor from a function that runs one statement on one connection. Statements take turns:
 * one at a time on the connection, and while a transaction is open, only those of its fibers.
 */
export const graphExecutor = <D extends SqlDialect>(
  dialect: D,
  statement: GraphExecutor["all"],
): GraphExecutor<D> => {
  const connection = {};
  const outside: Level = { depth: 0, turn: Semaphore.makeUnsafe(1) };
  const current = Effect.map(Levels, (levels) => levels.get(connection) ?? outside);
  const all: GraphExecutor["all"] = (sql, params) =>
    Effect.flatMap(current, ({ turn }) => turn.withPermit(statement(sql, params)));
  const transaction: GraphExecutor["transaction"] = (body) =>
    Effect.flatMap(current, (level) => {
      const name = `graph_${level.depth}`;
      const [begin, commit, rollback] =
        level.depth === 0
          ? ["BEGIN", "COMMIT", "ROLLBACK"]
          : [`SAVEPOINT ${name}`, `RELEASE SAVEPOINT ${name}`, `ROLLBACK TO SAVEPOINT ${name}`];
      const inner: Level = { depth: level.depth + 1, turn: Semaphore.makeUnsafe(1) };
      const run = (sql: string) => statement(sql, []);
      return level.turn.withPermit(
        Effect.acquireUseRelease(
          run(begin),
          () =>
            Effect.flatMap(Levels, (levels) =>
              Effect.provideService(body, Levels, new Map(levels).set(connection, inner)),
            ),
          (_, exit) =>
            Exit.isSuccess(exit)
              ? run(commit)
              : // A failed savepoint is rolled back to, then released; the failure stays the body's.
                Effect.ignore(
                  level.depth === 0 ? run(rollback) : Effect.andThen(run(rollback), run(commit)),
                ),
        ),
      );
    });
  return { all, dialect, transaction };
};

/** A `node:sqlite` `DatabaseSync`, or anything with the same `prepare(sql).all(...)`. */
export interface SqliteConnection {
  readonly prepare: (sql: string) => { readonly all: (...params: never[]) => unknown[] };
}

export const sqliteExecutor = (connection: SqliteConnection): GraphExecutor<"sqlite"> =>
  graphExecutor("sqlite", (sql, params) =>
    Effect.try({
      catch: executionError(sql),
      try: () => connection.prepare(sql).all(...(params as never[])) as Row[],
    }),
  );

/** A `pg` `Client`, or anything with the same `query(text, values)`. */
export interface PostgresqlConnection {
  readonly query: (text: string, values: unknown[]) => Promise<{ readonly rows: unknown[] }>;
}

export const postgresqlExecutor = (connection: PostgresqlConnection): GraphExecutor<"postgresql"> =>
  graphExecutor("postgresql", (sql, params) =>
    Effect.tryPromise({
      catch: executionError(sql),
      try: async () => (await connection.query(sql, [...params])).rows as Row[],
    }),
  );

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
export const checkParams = (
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
): unknown[] =>
  slots.map((slot) =>
    slot.kind === "param"
      ? driverValue(dialect, params[slot.name], types.get(slot.name))
      : driverValue(dialect, slot.value, undefined),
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

const refuse = (issues: readonly GraphIssue[]) =>
  new GraphCheckError({
    issues,
    message: issues
      .map(({ location, message }) => `${location.join(".") || "(root)"}: ${message}`)
      .join("\n"),
  });

/** The SQL of a query, for one dialect. */
export const compileQuery = (checked: CheckedQuery, dialect: SqlDialect): Statement => {
  const checker = new Checker(checked.schema);
  return new Compiler(checker, dialect, checked.params, checked.targets).query(checked.query);
};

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

const runStatement = (
  executor: GraphExecutor,
  statement: Statement,
  params: Readonly<Record<string, unknown>>,
  types: ReadonlyMap<string, ParamType>,
) => executor.all(statement.sql, bind(executor.dialect, statement.slots, params, types));

export const runQuery = (
  executor: GraphExecutor,
  checked: CheckedQuery,
  params: Readonly<Record<string, unknown>>,
): Effect.Effect<
  unknown,
  GraphCheckError | GraphDecodeError | GraphExecutionError | GraphParamError
> =>
  Effect.gen(function* () {
    yield* prepare(executor, checked, params);
    const checker = new Checker(checked.schema);
    const statement = new Compiler(
      checker,
      executor.dialect,
      checked.params,
      checked.targets,
    ).query(checked.query);
    const rows = yield* runStatement(executor, statement, params, checked.params);
    const shapes = shapeOf(checker, checked.query, checker.queryScope(checked.query));
    const root = statement.rows === undefined ? undefined : shapes[statement.rows];
    if (statement.rows === undefined || root?.kind !== "object") {
      return yield* decoded((problems) => decodeObject(rows[0]?.["result"], shapes, problems));
    }
    const alias = statement.rows;
    return yield* decoded((problems) => ({
      [alias]: rows.map((row, index) =>
        decodeRow(executor.dialect, row, root.fields, problems, `${alias}.${index}.`),
      ),
    }));
  });

/** Reads the written row back by its key, with the read grammar. */
const readBack = (
  executor: GraphExecutor,
  checked: CheckedMutation,
  mutation: Mutation,
  key: readonly string[],
  row: Row,
) =>
  Effect.gen(function* () {
    const checker = new Checker(checked.schema);
    const compiler = new Compiler(checker, executor.dialect, checked.params, checked.targets);
    const scope = checker.rowScope(mutation.table, mutation.select ?? {}, "read");
    const alias = "w";
    const env: Env = new Map([[scope.id, { alias }]]);
    const object = compiler.object(mutation.select ?? {}, scope, env);
    const conds = key.map(
      (name) =>
        `${alias}.${quote(name)} = ${compiler.slot({ kind: "value", value: row[name] ?? null })}`,
    );
    const statement = compiler.finish(
      `SELECT ${object} AS result FROM ${compiler.table(mutation.table)} AS ${alias} WHERE ${conds.join(" AND ")}`,
    );
    const rows = yield* runStatement(executor, statement, {}, checked.params);
    return yield* decoded((problems) =>
      decodeObject(rows[0]?.["result"], shapeOf(checker, mutation.select ?? {}, scope), problems),
    );
  });

export const runMutation = (
  executor: GraphExecutor,
  checked: CheckedMutation,
  params: Readonly<Record<string, unknown>>,
): Effect.Effect<
  unknown,
  GraphCheckError | GraphDecodeError | GraphExecutionError | GraphParamError
> =>
  Effect.gen(function* () {
    yield* prepare(executor, checked, params);
    const mutation = checked.mutation!;
    const table = checked.schema.tables[mutation.table]!;
    const key = table.keys[0] ?? [];
    const body = Effect.gen(function* () {
      const written = yield* write(executor, checked, mutation, params);
      if (mutation.select === undefined) {
        return written.count;
      }
      if (mutation.kind === "delete") {
        return written.rows;
      }
      const rows: unknown[] = [];
      for (const row of written.returned) {
        rows.push(
          row === undefined ? null : yield* readBack(executor, checked, mutation, key, row),
        );
      }
      if (mutation.kind === "create" && !Array.isArray(mutation.values)) {
        return rows[0] ?? null;
      }
      return rows.filter((row) => row !== null);
    });
    return yield* executor.transaction(body);
  });

interface Written {
  readonly count: number;
  /** The rows of a create or an update as the database returned them (undefined: not created). */
  readonly returned: readonly (Row | undefined)[];
  /** The decoded `select` of a delete. */
  readonly rows: readonly unknown[];
}

const write = (
  executor: GraphExecutor,
  checked: CheckedMutation,
  mutation: Mutation,
  params: Readonly<Record<string, unknown>>,
): Effect.Effect<Written, GraphDecodeError | GraphExecutionError> =>
  Effect.gen(function* () {
    const checker = new Checker(checked.schema);
    const compiler = () => new Compiler(checker, executor.dialect, checked.params, checked.targets);
    const target = quote(mutation.table);
    const run = (statement: Statement) => runStatement(executor, statement, params, checked.params);
    switch (mutation.kind) {
      case "create": {
        const rows = Array.isArray(mutation.values)
          ? mutation.values
          : [mutation.values as CreateRow];
        const returned: (Row | undefined)[] = [];
        for (const row of rows) {
          const scope = checker.creatingScope(mutation.table, null, "");
          returned.push(
            yield* createRow(
              executor,
              checked,
              checker,
              mutation,
              row,
              mutation.table,
              scope,
              new Map(),
              [],
              params,
              true,
            ),
          );
        }
        return { count: returned.filter((row) => row !== undefined).length, returned, rows: [] };
      }
      case "update": {
        const c = compiler();
        const scope = checker.rowScope(mutation.table, null, "set");
        const env: Env = new Map([[scope.id, { alias: target }]]);
        const set = Object.entries(mutation.set).map(
          ([name, expr]) => `${quote(name)} = ${c.expr(expr, scope, env)}`,
        );
        const where = c.expr(mutation.where!, checker.rowScope(mutation.table, null, "read"), env);
        const statement = c.finish(
          `UPDATE ${c.table(mutation.table)} SET ${set.join(", ")} WHERE ${where} RETURNING *`,
        );
        const returned = yield* run(statement);
        return { count: returned.length, returned, rows: [] };
      }
      case "delete": {
        const c = compiler();
        const scope = checker.rowScope(mutation.table, mutation.select ?? {}, "returning");
        const env: Env = new Map([[scope.id, { alias: target }]]);
        const where = c.expr(mutation.where!, checker.rowScope(mutation.table, null, "read"), env);
        const returning =
          mutation.select === undefined
            ? "1 AS result"
            : `${c.object(mutation.select, scope, env)} AS result`;
        const statement = c.finish(
          `DELETE FROM ${c.table(mutation.table)} WHERE ${where} RETURNING ${returning}`,
        );
        const deleted = yield* run(statement);
        const fields = shapeOf(checker, mutation.select ?? {}, scope);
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

/**
 * Creates one row, then the rows of its `many` relations: their foreign key is filled from the
 * row the database returned, and `..` reads that row.
 */
const createRow = (
  executor: GraphExecutor,
  checked: CheckedMutation,
  checker: Checker,
  mutation: Extract<Mutation, { kind: "create" }>,
  row: CreateRow,
  tableName: string,
  scope: Scope,
  env: Env,
  filled: readonly (readonly [string, unknown])[],
  params: Readonly<Record<string, unknown>>,
  root: boolean,
): Effect.Effect<Row | undefined, GraphExecutionError> =>
  Effect.gen(function* () {
    const c = new Compiler(checker, executor.dialect, checked.params, checked.targets);
    const names = [...filled.map(([name]) => name), ...Object.keys(row.columns)];
    const values = [
      ...filled.map(([, value]) => c.slot({ kind: "value", value })),
      ...Object.values(row.columns).map((expr) => c.expr(expr, scope, env)),
    ];
    const target = c.table(tableName);
    let sql =
      names.length === 0
        ? `INSERT INTO ${target} DEFAULT VALUES`
        : `INSERT INTO ${target} (${names.map(quote).join(", ")}) VALUES (${values.join(", ")})`;
    const conflict = root ? mutation.onConflict : undefined;
    if (conflict !== undefined) {
      const on = conflict.on.map(quote).join(", ");
      if (conflict.set === "nothing") {
        sql += ` ON CONFLICT (${on}) DO NOTHING`;
      } else {
        const existing = checker.conflictScope(tableName);
        const conflictEnv: Env = new Map([[existing.id, { alias: quote(tableName) }]]);
        const set = Object.entries(conflict.set).map(
          ([name, expr]) => `${quote(name)} = ${c.expr(expr, existing, conflictEnv)}`,
        );
        sql += ` ON CONFLICT (${on}) DO UPDATE SET ${set.join(", ")}`;
      }
    }
    const statement = c.finish(`${sql} RETURNING *`);
    const [created] = yield* runStatement(executor, statement, params, checked.params);
    if (created === undefined) {
      return undefined;
    }
    const table = checked.schema.tables[tableName]!;
    const childEnv: Env = new Map(env).set(scope.id, { row: created });
    for (const [name, children] of Object.entries(row.children)) {
      const relation = table.relations[name]!;
      const childFilled = relation.on.map(
        ([local, remote]) => [remote, created[local] ?? null] as const,
      );
      for (const child of children) {
        const childScope = checker.creatingScope(relation.table, scope, `${scope.id}/${name}`);
        yield* createRow(
          executor,
          checked,
          checker,
          mutation,
          child,
          relation.table,
          childScope,
          childEnv,
          childFilled,
          params,
          false,
        );
      }
    }
    return created;
  });
