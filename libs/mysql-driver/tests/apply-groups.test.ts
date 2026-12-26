// Stateful pure proofs for internal data-only groups. No server runs here. The fake separates
// pending and committed data/progress/history, commits both atomically, and exposes committed state
// through an independent observer; a SQL recorder alone would not prove these outcomes.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import type { DatabaseSchema, MigrationCheckpoint, MigrationSource } from "@uncutsql/core";

import { ConnectionOpener } from "../src/connection-opener.ts";
import type { MysqlConnection } from "../src/connection.ts";
import { sessionSqlMode } from "../src/connection.ts";
import { MysqlExecutionError } from "../src/error.ts";
import { GroupHook } from "../src/group-hook.ts";
import type { GroupEvent } from "../src/group-hook.ts";
import {
  recordProgressError,
  updateProgress,
  updateProgressInGroup,
  validateProgressUpdateInGroup,
} from "../src/history.ts";
import type { LiveState } from "../src/history.ts";
import { StatementHook } from "../src/hook.ts";
import type { StatementEvent } from "../src/hook.ts";
import { mysqlExecutor, mysqlProfile } from "../src/index.ts";
import type { MysqlDriverProfile } from "../src/index.ts";
import { databaseList } from "../src/inspect.ts";
import {
  capabilityOf,
  internalTestProfile,
  isUnknownOutcome,
  runGroup,
  splitSteps,
} from "../src/steps.ts";
import type { InternalStepCapability, StepStatement } from "../src/steps.ts";

type Row = Readonly<Record<string, unknown>>;
type Direction = "down" | "up";

const INSERT_1 = "INSERT INTO t VALUES (1)";
const INSERT_2 = "INSERT INTO t VALUES (2)";
const UPDATE_2 = "UPDATE t SET a = 2";
const DELETE_1 = "DELETE FROM t WHERE id = 1";
const DELETE_2 = "DELETE FROM t WHERE id = 2";
const DELETE_ALL = "DELETE FROM t";
const DATA_SQL = new Set([INSERT_1, INSERT_2, UPDATE_2, DELETE_1, DELETE_2, DELETE_ALL]);
const EMPTY_SNAPSHOT = JSON.stringify({ namespaces: [], tables: [] });
const TARGET = "mysql://app@localhost/shop?socket=%2Ftmp%2Ffake.sock";
const PROOF = "hand-built-InnoDB-data-only-v1";

const groupProfile = internalTestProfile(mysqlProfile, {
  allowed: true,
  classify: (statement) =>
    DATA_SQL.has(statement.sql) ? { kind: "transactional", proof: PROOF } : undefined,
});

const migration = (id: number, up: string, down = DELETE_ALL): MigrationSource =>
  migrationSource({ down, id, up });

const clone = <T>(value: T): T => structuredClone(value);
const unquote = (value: string): string => value.replaceAll("''", "'").replaceAll("\\\\", "\\");

interface ProgressRow extends Readonly<Record<string, unknown>> {
  readonly catalog_json: string;
  readonly database_json: string;
  readonly direction: Direction;
  readonly id: number;
  last_error: string | null;
  readonly sha256: string;
  statements_done: number;
  readonly statements_total: number;
}

interface HistoryRow extends Readonly<Record<string, unknown>> {
  readonly catalog_json: string;
  readonly database_json: string;
  readonly dialect: string;
  readonly format_version: number;
  readonly id: number;
  readonly server_version: string;
  readonly sha256: string;
}

interface CommittedState {
  readonly ddl: string[];
  readonly executed: string[];
  readonly history: HistoryRow[];
  historyTable: boolean;
  readonly progress: ProgressRow | undefined;
  progressTable: boolean;
  readonly rows: number[];
}

interface Observer {
  state: CommittedState;
  version: number;
}

const emptyState = (): CommittedState => ({
  ddl: [],
  executed: [],
  history: [],
  historyTable: false,
  progress: undefined,
  progressTable: false,
  rows: [],
});

// The fake mutates progress fields in pending state, so the readonly view above is only a convenience
// for fixtures; replacement of the whole observer state is the sole group COMMIT path.
type MutableProgress = {
  -readonly [K in keyof ProgressRow]: ProgressRow[K];
};

const progressFixture = (
  id: number,
  direction: Direction,
  done: number,
  total: number,
  sha256 = "a".repeat(64),
): ProgressRow => ({
  catalog_json: "{}",
  database_json: EMPTY_SNAPSHOT,
  direction,
  id,
  last_error: null,
  sha256,
  statements_done: done,
  statements_total: total,
});

const historyFixture = (source: MigrationSource): HistoryRow => ({
  catalog_json: "{}",
  database_json: EMPTY_SNAPSHOT,
  dialect: "mysql",
  format_version: 1,
  id: source.id,
  server_version: "8.4.13",
  sha256: source.sha256,
});

const historyColumns: readonly (readonly [string, string])[] = [
  ["id", "int"],
  ["sha256", "char(64)"],
  ["dialect", "varchar(64)"],
  ["format_version", "int"],
  ["database_json", "longtext"],
  ["catalog_json", "longtext"],
  ["server_version", "varchar(64)"],
  ["applied_at", "datetime(6)"],
];
const progressColumns: readonly (readonly [string, string])[] = [
  ["id", "int"],
  ["sha256", "char(64)"],
  ["direction", "varchar(4)"],
  ["statements_total", "int"],
  ["statements_done", "int"],
  ["database_json", "longtext"],
  ["catalog_json", "longtext"],
  ["last_error", "text"],
  ["updated_at", "datetime(6)"],
];
const validationRows = (table: string): Row[] =>
  (table === "__uncutsql_migrations" ? historyColumns : progressColumns).map(
    ([name, type], index) => ({
      col_key: index === 0 ? "PRI" : "",
      coll: /^(char|varchar|text|longtext)\b/.test(type) ? "utf8mb4_bin" : null,
      dflt: null,
      extra: "",
      generation: "",
      name,
      nullable: name === "last_error" ? "YES" : "NO",
      type,
    }),
  );

const introspection = new Map(
  Object.entries(mysqlProfile.introspection.queries(databaseList(["shop"]))).map(([key, sql]) => [
    sql,
    key,
  ]),
);
const fingerprint = new Set(Object.values(mysqlProfile.fingerprint(databaseList(["shop"]))));
const DEFAULTS_QUERY =
  "SELECT DATABASE() AS db, @@character_set_server AS charset, @@collation_server AS coll";
const INSPECTION_SQL = new Set([
  DEFAULTS_QUERY,
  "SELECT DATABASE() AS db",
  ...introspection.keys(),
  ...fingerprint,
]);

interface FailureSpec {
  readonly cause?: unknown;
  readonly loss?: boolean;
  readonly serverCommit?: boolean;
}
interface ConnectionPlan {
  readonly affectedRows?: unknown;
  readonly failures?: ReadonlyMap<string, FailureSpec>;
  readonly rowCountRows?: readonly Row[];
}

const lostError = () =>
  Object.assign(new Error("Connection lost: the server closed the connection"), {
    code: "PROTOCOL_CONNECTION_LOST",
  });

/** One session over an independent committed-state observer. */
class StatefulConnection implements MysqlConnection {
  readonly observer: Observer;
  readonly operations: string[] = [];
  affectedRows: unknown;
  rowCountRows: readonly Row[] | undefined;
  private readonly failures: Map<string, FailureSpec>;
  private lastAffected = 0;
  private lost = false;
  private closed = false;
  private destroyed = false;
  private pending: CommittedState | undefined;
  private transactionData = false;

  constructor(observer: Observer, plan: ConnectionPlan = {}) {
    this.observer = observer;
    this.failures = new Map(plan.failures);
    this.affectedRows = plan.affectedRows;
    this.rowCountRows = plan.rowCountRows;
  }

  get current(): CommittedState {
    return this.pending ?? this.observer.state;
  }

  mark(operation: string): void {
    this.operations.push(operation);
  }

  fail(label: string, cause: unknown = new Error(`${label} failed`), spec: FailureSpec = {}): void {
    this.failures.set(label, { ...spec, cause });
  }

  boundary(label: string): void {
    this.maybeFail(label);
  }

  private maybeFail(label: string): void {
    const spec = this.failures.get(label);
    if (spec === undefined) {
      return;
    }
    this.failures.delete(label);
    if ((label === "COMMIT" || label === "GROUP_COMMIT") && spec.serverCommit === true) {
      this.commitPending();
    }
    if (spec.loss === true) {
      this.lost = true;
    }
    throw spec.cause ?? new Error(`${label} failed`);
  }

  private commitPending(): void {
    assert.ok(this.pending, "COMMIT requires pending state");
    // One object replacement atomically publishes rows, executed log, progress and history.
    this.observer.state = clone(this.pending);
    this.observer.version++;
    this.pending = undefined;
    this.transactionData = false;
  }

  close = async (): Promise<void> => {
    this.operations.push("CLOSE");
    this.closed = true;
    this.pending = undefined;
    this.transactionData = false;
  };

  destroy = (): void => {
    this.operations.push("DESTROY");
    this.destroyed = true;
    this.lost = true;
    this.pending = undefined;
    this.transactionData = false;
  };

  private applyData(sql: string): boolean {
    if (!DATA_SQL.has(sql)) {
      return false;
    }
    const state = this.current;
    if (sql === INSERT_1 || sql === INSERT_2) {
      const row = sql === INSERT_1 ? 1 : 2;
      if (state.rows.includes(row)) {
        throw new Error(`Duplicate entry '${row}' for key 't.PRIMARY'`);
      }
      state.rows.push(row);
    } else if (sql === UPDATE_2) {
      for (let index = 0; index < state.rows.length; index++) {
        state.rows[index] = 2;
      }
    } else if (sql === DELETE_1 || sql === DELETE_2) {
      const row = sql === DELETE_1 ? 1 : 2;
      const index = state.rows.indexOf(row);
      if (index >= 0) {
        state.rows.splice(index, 1);
      }
    } else if (sql === DELETE_ALL) {
      state.rows.length = 0;
    }
    state.executed.push(sql);
    this.transactionData = true;
    return true;
  }

  query = async (sql: string): Promise<readonly Row[]> => {
    this.operations.push(`SQL:${sql}`);
    if (this.lost || this.closed || this.destroyed) {
      throw lostError();
    }
    if (sql === "START TRANSACTION") {
      const label =
        this.failures.has("GROUP_START") && this.current.progress !== undefined
          ? "GROUP_START"
          : "START";
      this.maybeFail(label);
      assert.equal(this.pending, undefined, "nested START TRANSACTION");
      this.pending = clone(this.observer.state);
      this.transactionData = false;
      return [];
    }
    if (sql === "COMMIT") {
      if (this.transactionData && this.failures.has("GROUP_COMMIT")) {
        this.maybeFail("GROUP_COMMIT");
      } else {
        this.maybeFail("COMMIT");
      }
      this.commitPending();
      return [];
    }
    if (sql === "ROLLBACK") {
      this.maybeFail("ROLLBACK");
      this.pending = undefined;
      this.transactionData = false;
      return [];
    }
    if (sql === "SELECT ROW_COUNT() AS affected") {
      this.maybeFail("ROW_COUNT");
      if (this.rowCountRows !== undefined) {
        return this.rowCountRows;
      }
      return [
        { affected: this.affectedRows === undefined ? this.lastAffected : this.affectedRows },
      ];
    }
    if (sql.startsWith("UPDATE `__uncutsql_progress` SET last_error")) {
      this.maybeFail("last_error");
      const message = /SET last_error = '((?:[^']|'')*)',\s*updated_at/.exec(sql)?.[1];
      const progress = this.current.progress as MutableProgress | undefined;
      if (progress !== undefined) {
        progress.last_error = message === undefined ? null : unquote(message);
      }
      this.lastAffected = progress === undefined ? 0 : 1;
      return [];
    }
    if (sql.startsWith("UPDATE `__uncutsql_progress` SET statements_done")) {
      this.maybeFail("UPDATE");
      const done = Number(/SET statements_done = (\d+)/.exec(sql)?.[1]);
      const json = /database_json = '((?:[^']|'')*)', catalog_json = '((?:[^']|'')*)'/.exec(sql);
      const progress = this.current.progress as MutableProgress | undefined;
      if (progress !== undefined) {
        progress.statements_done = done;
        progress.last_error = null;
        if (json !== null) {
          progress.database_json = unquote(json[1]!);
          progress.catalog_json = unquote(json[2]!);
        }
      }
      this.lastAffected = progress === undefined ? 0 : 1;
      return [];
    }
    if (DATA_SQL.has(sql)) {
      this.maybeFail(`statement:${sql}`);
      this.applyData(sql);
      return [];
    }
    if (this.pending !== undefined && this.transactionData && INSPECTION_SQL.has(sql)) {
      this.maybeFail("inspection");
    }

    // Session setup, identity and locks.
    if (sql === "SELECT @@SESSION.lock_wait_timeout AS lock_wait_timeout") {
      return [{ lock_wait_timeout: 31536000 }];
    }
    if (sql.startsWith("SELECT @@SESSION.character_set_client")) {
      return [
        {
          character_set_client: "utf8mb4",
          character_set_connection: "utf8mb4",
          character_set_results: "utf8mb4",
          collation_connection: "utf8mb4_0900_ai_ci",
          foreign_key_checks: 1,
          lock_wait_timeout: 5,
          sql_mode: sessionSqlMode,
        },
      ];
    }
    if (sql.startsWith("SET ")) {
      return [];
    }
    if (sql === "SELECT VERSION() AS version") {
      return [{ version: "8.4.13" }];
    }
    if (
      sql === "SELECT DATABASE() AS db, @@GLOBAL.lower_case_table_names AS lower_case_table_names"
    ) {
      return [{ db: "shop", lower_case_table_names: 0 }];
    }
    if (sql.startsWith("SELECT GET_LOCK(")) {
      return [{ acquired: 1 }];
    }
    if (sql.startsWith("SELECT RELEASE_LOCK(")) {
      this.maybeFail("RELEASE_LOCK");
      return [];
    }

    // Full model + fingerprint inspection, with data rows deliberately absent from the schema.
    if (sql === DEFAULTS_QUERY) {
      return [{ charset: "utf8mb4", coll: "utf8mb4_0900_ai_ci", db: "shop" }];
    }
    if (sql === "SELECT DATABASE() AS db") {
      return [{ db: "shop" }];
    }
    const inspected = introspection.get(sql);
    if (inspected !== undefined) {
      return inspected === "schemata"
        ? [{ charset: "utf8mb4", coll: "utf8mb4_0900_ai_ci", name: "shop" }]
        : [];
    }
    if (fingerprint.has(sql)) {
      return [];
    }

    // Reserved-table validation, reads and writes.
    if (sql.startsWith("SELECT TABLE_TYPE AS type FROM INFORMATION_SCHEMA.TABLES")) {
      const table = /TABLE_NAME = '([^']+)'/.exec(sql)?.[1] ?? "";
      const exists =
        table === "__uncutsql_migrations" ? this.current.historyTable : this.current.progressTable;
      return exists ? [{ type: "BASE TABLE" }] : [];
    }
    if (
      sql.includes("GENERATION_EXPRESSION AS generation") &&
      sql.includes("TABLE_SCHEMA = DATABASE()")
    ) {
      const table = /TABLE_NAME = '([^']+)'/.exec(sql)?.[1] ?? "";
      const exists =
        table === "__uncutsql_migrations" ? this.current.historyTable : this.current.progressTable;
      return exists ? validationRows(table) : [];
    }
    const historyRead = /FROM `__uncutsql_migrations` ORDER BY id DESC LIMIT (\d+)/.exec(sql);
    if (historyRead) {
      return [...this.current.history]
        .sort((left, right) => right.id - left.id)
        .slice(0, Number(historyRead[1]));
    }
    if (sql.includes("FROM `__uncutsql_progress` ORDER BY id")) {
      return this.current.progress === undefined ? [] : [this.current.progress];
    }
    if (sql.startsWith("CREATE TABLE IF NOT EXISTS `__uncutsql_migrations`")) {
      this.current.historyTable = true;
      return [];
    }
    if (sql.startsWith("CREATE TABLE IF NOT EXISTS `__uncutsql_progress`")) {
      this.current.progressTable = true;
      return [];
    }
    const progressInsert =
      /INSERT INTO `__uncutsql_progress`[\s\S]*?VALUES \(\s*(\d+),\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*(\d+),\s*(\d+),\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*NULL,\s*UTC_TIMESTAMP\(6\)\s*\)/.exec(
        sql,
      );
    if (progressInsert) {
      (this.current as { progress: ProgressRow | undefined }).progress = {
        catalog_json: unquote(progressInsert[7]!),
        database_json: unquote(progressInsert[6]!),
        direction: unquote(progressInsert[3]!) as Direction,
        id: Number(progressInsert[1]),
        last_error: null,
        sha256: unquote(progressInsert[2]!),
        statements_done: Number(progressInsert[5]),
        statements_total: Number(progressInsert[4]),
      };
      this.lastAffected = 1;
      return [];
    }
    const historyInsert =
      /INSERT INTO `__uncutsql_migrations`[\s\S]*?VALUES \(\s*(\d+),\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*1,\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*UTC_TIMESTAMP\(6\)\s*\)/.exec(
        sql,
      );
    if (historyInsert) {
      this.current.history.push({
        catalog_json: unquote(historyInsert[5]!),
        database_json: unquote(historyInsert[4]!),
        dialect: unquote(historyInsert[3]!),
        format_version: 1,
        id: Number(historyInsert[1]),
        server_version: unquote(historyInsert[6]!),
        sha256: unquote(historyInsert[2]!),
      });
      this.lastAffected = 1;
      return [];
    }
    if (sql.startsWith("DELETE FROM `__uncutsql_progress`")) {
      (this.current as { progress: ProgressRow | undefined }).progress = undefined;
      this.lastAffected = 1;
      return [];
    }
    const historyDelete = /DELETE FROM `__uncutsql_migrations` WHERE id = (\d+)/.exec(sql);
    if (historyDelete) {
      const id = Number(historyDelete[1]);
      const index = this.current.history.findIndex((row) => row.id === id);
      if (index >= 0) {
        this.current.history.splice(index, 1);
      }
      this.lastAffected = index >= 0 ? 1 : 0;
      return [];
    }
    if (/^(CREATE|ALTER|DROP|RENAME)\b/.test(sql)) {
      this.current.ddl.push(sql);
      return [];
    }
    throw new Error(`unexpected statement: ${sql}`);
  };
}

interface Hooks {
  readonly group?: (event: GroupEvent) => boolean | Promise<boolean>;
  readonly start?: MigrationCheckpoint;
  readonly statement?: (event: StatementEvent) => boolean | Promise<boolean>;
}

class Harness {
  readonly connections: StatefulConnection[] = [];
  readonly observer: Observer;
  readonly verifications: { actual: DatabaseSchema; expected: DatabaseSchema; stage: string }[] =
    [];
  private plan: ConnectionPlan = {};

  constructor(init: Partial<CommittedState> = {}) {
    this.observer = { state: clone({ ...emptyState(), ...init }), version: 0 };
  }

  get current(): StatefulConnection {
    return this.connections.at(-1)!;
  }

  get operations(): string[] {
    return this.connections.flatMap((connection) => connection.operations);
  }

  planNext(plan: ConnectionPlan): void {
    this.plan = {
      ...this.plan,
      ...plan,
      failures: new Map([...(this.plan.failures ?? []), ...(plan.failures ?? [])]),
    };
  }

  failNext(label: string, cause: unknown, spec: FailureSpec = {}): void {
    this.planNext({ failures: new Map([[label, { ...spec, cause }]]) });
  }

  private opener = () => {
    const connection = new StatefulConnection(this.observer, this.plan);
    this.connections.push(connection);
    this.plan = {};
    return Effect.succeed(connection);
  };

  private verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) => {
    this.connections.at(-1)?.mark(`VERIFY:${stage}`);
    this.verifications.push({ actual: clone(actual), expected: clone(expected), stage });
    return Effect.void;
  };

  run(
    direction: Direction,
    profile: MysqlDriverProfile,
    migrations: readonly MigrationSource[],
    hooks: Hooks = {},
  ) {
    const executor = mysqlExecutor(profile);
    const run = direction === "up" ? executor.apply : executor.rollback;
    return Effect.runPromise(
      run(TARGET, migrations, { tables: [] }, this.verify, hooks.start).pipe(
        Effect.provideService(ConnectionOpener, this.opener),
        Effect.provideService(GroupHook, hooks.group ?? (() => false)),
        Effect.provideService(StatementHook, hooks.statement ?? (() => false)),
      ),
    );
  }

  apply(profile: MysqlDriverProfile, migrations: readonly MigrationSource[], hooks: Hooks = {}) {
    return this.run("up", profile, migrations, hooks);
  }

  rollback(profile: MysqlDriverProfile, migrations: readonly MigrationSource[], hooks: Hooks = {}) {
    return this.run("down", profile, migrations, hooks);
  }
}

const failure = async (promise: Promise<unknown>): Promise<MysqlExecutionError> => {
  try {
    await promise;
  } catch (cause) {
    assert.ok(cause instanceof MysqlExecutionError);
    return cause;
  }
  assert.fail("expected the run to fail");
};

const INSPECTED_STATE: LiveState = {
  fingerprint: { "check <default>.t": "inspected-after-group" },
  snapshot: { namespaces: [], tables: [] },
};

interface DirectOptions {
  readonly afterCommit?: () => boolean | Promise<boolean>;
  readonly beforeCommit?: () => boolean | Promise<boolean>;
  readonly down?: boolean;
  readonly first?: number;
  readonly inspect?: () => LiveState | Promise<LiveState>;
  readonly total?: number;
}

const direct = (sql: readonly string[], options: DirectOptions = {}) => {
  const first = options.first ?? 1;
  const total = options.total ?? sql.length;
  const down = options.down ?? false;
  const statements: StepStatement[] = sql.map((text, index) => ({
    classification: { kind: "transactional", proof: PROOF },
    statement: { number: first + index, sql: text },
  }));
  const group = splitSteps(statements)[0]!;
  const observer: Observer = {
    state: {
      ...emptyState(),
      historyTable: true,
      progress: progressFixture(7, down ? "down" : "up", first - 1, total),
      progressTable: true,
    },
    version: 0,
  };
  const connection = new StatefulConnection(observer);
  const effect = <A>(run: () => A | Promise<A>) =>
    Effect.tryPromise({ catch: (cause) => cause, try: async () => run() });
  const run = () =>
    Effect.runPromise(
      runGroup({
        afterCommit: () =>
          effect(async () => {
            connection.mark("HOOK:afterCommit");
            connection.boundary("afterCommit");
            return (options.afterCommit ?? (() => false))();
          }),
        beforeCommit: () =>
          effect(async () => {
            connection.mark("HOOK:beforeCommit");
            connection.boundary("beforeCommit");
            return (options.beforeCommit ?? (() => false))();
          }),
        connection,
        down,
        group,
        inspect: () =>
          effect(() => {
            connection.mark("INSPECT");
            connection.boundary("inspection");
            return (options.inspect ?? (() => INSPECTED_STATE))();
          }),
        migrationId: 7,
        recordError: (message) => recordProgressError(connection, 7, message),
        statementCount: total,
        stateOf: (state) => state,
        updateProgress: (done, state) => updateProgressInGroup(connection, 7, done, state),
        validateProgressUpdate: () => validateProgressUpdateInGroup(connection),
      }),
    );
  return { connection, observer, run };
};

const sqlOperations = (operations: readonly string[]) =>
  operations.filter((operation) => operation.startsWith("SQL:"));
const isLastErrorWrite = (operation: string) =>
  operation.startsWith("SQL:UPDATE `__uncutsql_progress` SET last_error");

// ---------------------------------------------------------------------------
// Exact group protocol and legacy progress helper characterization.

test("group order is START, statements, ONE inspection, UPDATE, ROW_COUNT, beforeCommit, COMMIT", async () => {
  const run = direct([INSERT_1, INSERT_2]);
  await run.run();
  assert.deepEqual(run.connection.operations, [
    "SQL:START TRANSACTION",
    `SQL:${INSERT_1}`,
    `SQL:${INSERT_2}`,
    "INSPECT",
    ...sqlOperations(run.connection.operations).filter((operation) =>
      operation.startsWith("SQL:UPDATE `__uncutsql_progress` SET statements_done"),
    ),
    "SQL:SELECT ROW_COUNT() AS affected",
    "HOOK:beforeCommit",
    "SQL:COMMIT",
    "HOOK:afterCommit",
  ]);
  assert.equal(run.connection.operations.filter((operation) => operation === "INSPECT").length, 1);
  assert.equal(
    run.connection.operations.filter((operation) => operation === "SQL:START TRANSACTION").length,
    1,
  );
  assert.deepEqual(run.observer.state.rows, [1, 2]);
  assert.equal(run.observer.state.progress?.statements_done, 2);
  assert.equal(
    run.observer.state.progress?.catalog_json,
    JSON.stringify(INSPECTED_STATE.fingerprint),
  );
  assert.equal(
    run.observer.state.progress?.database_json,
    JSON.stringify(INSPECTED_STATE.snapshot),
  );
  assert.equal(run.observer.version, 1);
});

test("legacy updateProgress keeps START/UPDATE/COMMIT; the group helper is UPDATE-only", async () => {
  const legacy = direct([INSERT_1]);
  await Effect.runPromise(updateProgress(legacy.connection, 7, 1, INSPECTED_STATE));
  assert.deepEqual(
    sqlOperations(legacy.connection.operations).map((operation) => operation.split(" ")[0]),
    ["SQL:START", "SQL:UPDATE", "SQL:COMMIT"],
  );

  const group = direct([INSERT_1]);
  await Effect.runPromise(updateProgressInGroup(group.connection, 7, 1, INSPECTED_STATE));
  await Effect.runPromise(validateProgressUpdateInGroup(group.connection));
  assert.deepEqual(sqlOperations(group.connection.operations), [
    sqlOperations(group.connection.operations)[0],
    "SQL:SELECT ROW_COUNT() AS affected",
  ]);
  assert.match(sqlOperations(group.connection.operations)[0]!, /^SQL:UPDATE `__uncutsql_progress`/);
  assert.equal(group.connection.operations.includes("SQL:START TRANSACTION"), false);
  assert.equal(group.connection.operations.includes("SQL:COMMIT"), false);
});

// ---------------------------------------------------------------------------
// Known failures, unknown outcomes, hooks and connection loss at every boundary.

test("known START failure proves START -> confirmed ROLLBACK -> last_error", async () => {
  const run = direct([INSERT_1], { first: 5, total: 9 });
  run.connection.fail("START", new Error("start refused"));
  const error = await failure(run.run());
  assert.match(
    error.message,
    /stopped at START TRANSACTION before any group statement was attempted/,
  );
  assert.match(
    error.message,
    /The group was rolled back before any statement was attempted; statements 1–4 are committed/,
  );
  assert.match(error.message, /resume at statement 5/);
  assert.equal(error.statementNumber, undefined);
  assert.equal(error.statementCount, undefined);
  assert.equal(isUnknownOutcome(error), false);
  assert.deepEqual(run.observer.state.rows, []);
  assert.equal(run.observer.state.progress?.statements_done, 4);
  assert.equal(run.observer.state.progress?.last_error, error.message);
  assert.equal(run.connection.operations.length, 3);
  assert.equal(run.connection.operations[0], "SQL:START TRANSACTION");
  assert.equal(run.connection.operations[1], "SQL:ROLLBACK");
  assert.ok(isLastErrorWrite(run.connection.operations[2]!));
  assert.equal(
    run.connection.operations.some((operation) => operation === "INSPECT"),
    false,
  );
});

test("START plus ROLLBACK failure is unknown with one cleanup attempt and no last_error", async () => {
  const run = direct([INSERT_1], { first: 5, total: 9 });
  run.connection.fail("START", new Error("start refused"));
  run.connection.fail("ROLLBACK", new Error("rollback failed"));
  const error = await failure(run.run());
  assert.match(error.message, /during ROLLBACK after the failure at START TRANSACTION/);
  assert.match(error.message, /outcome is unknown/);
  assert.equal(isUnknownOutcome(error), true);
  assert.equal(error.statementNumber, undefined);
  assert.equal(error.statementCount, undefined);
  assert.deepEqual(run.connection.operations, ["SQL:START TRANSACTION", "SQL:ROLLBACK", "DESTROY"]);
  assert.equal(
    run.connection.operations.filter((operation) => operation === "SQL:ROLLBACK").length,
    1,
  );
  assert.equal(run.connection.operations.some(isLastErrorWrite), false);
  assert.deepEqual(run.observer.state.rows, []);
  assert.equal(run.observer.state.progress?.statements_done, 4);
  assert.equal(run.observer.state.progress?.last_error, null);
});

test("first/middle/last statement failures roll back only attempted statements and restart the group", async () => {
  const sql = [INSERT_1, INSERT_2, UPDATE_2];
  for (const [index, expectedRange] of [
    [0, "Statement 5 was rolled back with its group"],
    [1, "Statements 5–6 were rolled back with their group"],
    [2, "Statements 5–7 were rolled back with their group"],
  ] as const) {
    const run = direct(sql, { first: 5, total: 9 });
    run.connection.fail(`statement:${sql[index]}`, new Error(`bad statement ${index + 5}`));
    const error = await failure(run.run());
    assert.equal(error.statementNumber, index + 5);
    assert.equal(error.statementCount, 9);
    assert.match(error.message, new RegExp(expectedRange.replace(/[–]/g, "–")));
    assert.match(error.message, /statements 1–4 are committed/);
    assert.match(error.message, /resume at statement 5/);
    assert.equal(isUnknownOutcome(error), false);
    assert.deepEqual(run.observer.state.rows, []);
    assert.equal(run.observer.state.progress?.statements_done, 4);
    assert.equal(run.observer.state.progress?.last_error, error.message);
    const operations = run.connection.operations;
    assert.equal(operations.includes("SQL:ROLLBACK"), true);
    assert.equal(operations.includes("SQL:COMMIT"), false);
    assert.equal(operations.includes("INSPECT"), false);
    assert.equal(
      operations.some((operation) => operation.includes("SELECT ROW_COUNT")),
      false,
    );
    for (const later of sql.slice(index + 1)) {
      assert.equal(operations.includes(`SQL:${later}`), false, "unexecuted SQL was attempted");
      assert.equal(error.message.includes(later), false, "unexecuted SQL was blamed");
    }
  }
});

test("known messages cover singular, plural, zero-prefix and down variants exactly", async () => {
  const singular = direct([INSERT_1]);
  singular.connection.fail(`statement:${INSERT_1}`, new Error("boom"));
  const one = await failure(singular.run());
  assert.equal(
    one.message,
    "Migration 7 stopped at statement 1 of 1 (INSERT INTO t VALUES (1)): boom. Statement 1 was rolled back with its group; no statement is committed. Fix the cause, then run apply again to resume at statement 1.",
  );

  const down = direct([INSERT_1, INSERT_2], { down: true });
  down.connection.fail(`statement:${INSERT_2}`, new Error("boom"));
  const rolledBack = await failure(down.run());
  assert.equal(
    rolledBack.message,
    "The rollback of migration 7 stopped at statement 2 of 2 (INSERT INTO t VALUES (2)): boom. Statements 1–2 were rolled back with their group; no statement is committed. Fix the cause, then run down again to resume at statement 1.",
  );
});

test("inspection failure rolls back after all attempted statements without inventing a statement error", async () => {
  const run = direct([INSERT_1, INSERT_2]);
  run.connection.fail("inspection", new Error("catalog unavailable"));
  const error = await failure(run.run());
  assert.match(error.message, /during inspection after statements 1–2/);
  assert.match(error.message, /Statements 1–2 were rolled back with their group/);
  assert.equal(error.statementNumber, undefined);
  assert.equal(error.statementCount, undefined);
  assert.deepEqual(run.observer.state.rows, []);
  assert.equal(run.observer.state.progress?.statements_done, 0);
  assert.deepEqual(
    run.connection.operations.slice(-2).map((operation) => operation.split(" ")[0]),
    ["SQL:ROLLBACK", "SQL:UPDATE"],
  );
  assert.equal(run.connection.operations.includes("SQL:COMMIT"), false);
  assert.equal(
    run.connection.operations.some((operation) => operation.includes("statements_done")),
    false,
  );
});

test("progress UPDATE failure rolls back before last_error and never reads ROW_COUNT or commits", async () => {
  const run = direct([INSERT_1]);
  run.connection.fail("UPDATE", new Error("progress write refused"));
  const error = await failure(run.run());
  assert.match(error.message, /during the progress UPDATE after statement 1/);
  assert.equal(error.statementNumber, undefined);
  assert.equal(run.connection.operations.includes("INSPECT"), true);
  assert.equal(
    run.connection.operations.some((operation) => operation.includes("SELECT ROW_COUNT")),
    false,
  );
  assert.equal(run.connection.operations.includes("SQL:COMMIT"), false);
  assert.equal(run.connection.operations.includes("SQL:ROLLBACK"), true);
  assert.equal(run.observer.state.progress?.last_error, error.message);
  assert.deepEqual(run.observer.state.rows, []);
});

test("ROW_COUNT query failure rolls back and never reaches COMMIT", async () => {
  const run = direct([INSERT_1]);
  run.connection.fail("ROW_COUNT", new Error("count unavailable"));
  const error = await failure(run.run());
  assert.match(error.message, /during ROW_COUNT validation after statement 1/);
  assert.equal(error.statementNumber, undefined);
  assert.equal(run.connection.operations.includes("SQL:COMMIT"), false);
  assert.equal(run.connection.operations.includes("SQL:COMMIT"), false);
  assert.equal(run.connection.operations.includes("SQL:ROLLBACK"), true);
  assert.equal(run.observer.state.progress?.last_error, error.message);
  assert.deepEqual(run.observer.state.rows, []);
});

test("ROW_COUNT zero, greater-than-one, malformed, missing and multi-row results never commit", async () => {
  const cases: readonly [string, readonly Row[]][] = [
    ["zero", [{ affected: 0 }]],
    ["greater than one", [{ affected: 2 }]],
    ["malformed", [{ affected: "1" }]],
    ["missing", []],
    ["multiple rows", [{ affected: 1 }, { affected: 1 }]],
  ];
  for (const [label, rows] of cases) {
    const run = direct([INSERT_1]);
    run.connection.rowCountRows = rows;
    const error = await failure(run.run());
    assert.match(error.message, /ROW_COUNT/, label);
    assert.equal(error.statementNumber, undefined, label);
    assert.equal(run.connection.operations.includes("SQL:COMMIT"), false, label);
    assert.equal(run.connection.operations.includes("SQL:ROLLBACK"), true, label);
    assert.equal(run.observer.state.progress?.last_error, error.message, label);
    assert.deepEqual(run.observer.state.rows, [], label);
    assert.equal(run.observer.state.progress?.statements_done, 0, label);
  }
});

test("beforeCommit failure rolls back; interruption before COMMIT is unknown and does no cleanup SQL", async () => {
  const refused = direct([INSERT_1]);
  refused.connection.fail("beforeCommit", new Error("hook refused"));
  const known = await failure(refused.run());
  assert.match(known.message, /beforeCommit hook before COMMIT/);
  assert.equal(isUnknownOutcome(known), false);
  assert.equal(refused.connection.operations.includes("SQL:ROLLBACK"), true);
  assert.equal(refused.connection.operations.includes("SQL:COMMIT"), false);
  assert.equal(refused.observer.state.progress?.last_error, known.message);
  assert.deepEqual(refused.observer.state.rows, []);

  const interrupted = direct([INSERT_1], { beforeCommit: () => true });
  const unknown = await failure(interrupted.run());
  assert.match(unknown.message, /beforeCommit hook before COMMIT/);
  assert.match(unknown.message, /outcome is unknown/);
  assert.equal(isUnknownOutcome(unknown), true);
  assert.equal(interrupted.connection.operations.at(-1), "DESTROY");
  assert.equal(interrupted.connection.operations.includes("SQL:ROLLBACK"), false);
  assert.equal(interrupted.connection.operations.includes("SQL:COMMIT"), false);
  assert.equal(
    interrupted.connection.operations.some((operation) => isLastErrorWrite(operation)),
    false,
  );
  assert.deepEqual(interrupted.observer.state.rows, []);
  assert.equal(interrupted.observer.state.progress?.last_error, null);
});

test("afterCommit failure/interruption is a known advanced boundary, never a rollback", async () => {
  for (const mode of ["failure", "interruption", "loss"] as const) {
    const options: DirectOptions = mode === "interruption" ? { afterCommit: () => true } : {};
    const run = direct([INSERT_1, INSERT_2], options);
    if (mode === "failure") {
      run.connection.fail("afterCommit", new Error("hook failed"));
    } else if (mode === "loss") {
      run.connection.fail("afterCommit", lostError(), { loss: true });
    }
    const error = await failure(run.run());
    assert.match(error.message, /afterCommit hook after statements 1–2 of 2 committed/);
    assert.match(error.message, /Statements 1–2 are committed/);
    assert.match(error.message, /finish from the recorded progress/);
    assert.doesNotMatch(error.message, /outcome is unknown/);
    assert.equal(isUnknownOutcome(error), false);
    assert.equal(error.statementNumber, undefined);
    assert.deepEqual(run.observer.state.rows, [1, 2]);
    assert.equal(run.observer.state.progress?.statements_done, 2);
    assert.equal(run.observer.state.progress?.last_error, null);
    assert.equal(run.connection.operations.includes("SQL:ROLLBACK"), false);
    assert.equal(
      run.connection.operations.some((operation) => isLastErrorWrite(operation)),
      false,
    );
    if (mode !== "failure") {
      assert.equal(run.connection.operations.at(-1), "DESTROY");
    }
  }
});

test("failed ROLLBACK is unknown and is followed only by connection destruction", async () => {
  const run = direct([INSERT_1]);
  run.connection.fail(`statement:${INSERT_1}`, new Error("statement failed"));
  run.connection.fail("ROLLBACK", new Error("rollback failed"));
  const error = await failure(run.run());
  assert.match(error.message, /during ROLLBACK after the failure at statement 1 of 1/);
  assert.match(error.message, /outcome is unknown/);
  assert.equal(isUnknownOutcome(error), true);
  assert.equal(error.statementNumber, 1);
  assert.equal(error.statementCount, 1);
  assert.deepEqual(run.connection.operations.slice(-2), ["SQL:ROLLBACK", "DESTROY"]);
  assert.equal(
    run.connection.operations.filter((operation) => operation === "SQL:ROLLBACK").length,
    1,
  );
  assert.equal(
    run.connection.operations.some((operation) => isLastErrorWrite(operation)),
    false,
  );
  assert.equal(run.connection.operations.includes("SQL:COMMIT"), false);
  assert.deepEqual(run.observer.state.rows, []);
  assert.equal(run.observer.state.progress?.last_error, null);
});

test("uncertain COMMIT never rolls back or writes last_error; observer proves both atomic outcomes", async () => {
  for (const serverCommit of [false, true]) {
    const run = direct([INSERT_1, INSERT_2]);
    run.connection.fail("COMMIT", lostError(), { loss: true, serverCommit });
    const error = await failure(run.run());
    assert.match(error.message, /while committing statements 1–2 of 2/);
    assert.match(error.message, /outcome is unknown/);
    assert.equal(isUnknownOutcome(error), true);
    assert.equal(error.statementNumber, undefined);
    assert.deepEqual(run.connection.operations.slice(-2), ["SQL:COMMIT", "DESTROY"]);
    assert.equal(run.connection.operations.includes("SQL:ROLLBACK"), false);
    assert.equal(
      run.connection.operations.some((operation) => isLastErrorWrite(operation)),
      false,
    );
    assert.deepEqual(run.observer.state.rows, serverCommit ? [1, 2] : []);
    assert.equal(run.observer.state.progress?.statements_done, serverCommit ? 2 : 0);
    assert.equal(run.observer.state.progress?.last_error, null);
    assert.equal(run.observer.version, serverCommit ? 1 : 0);
  }
});

test("connection loss at every pre-COMMIT boundary is unknown with no rollback or last_error", async () => {
  for (const label of [
    "START",
    `statement:${INSERT_1}`,
    "inspection",
    "UPDATE",
    "ROW_COUNT",
    "beforeCommit",
  ]) {
    const run = direct([INSERT_1]);
    run.connection.fail(label, lostError(), { loss: true });
    const error = await failure(run.run());
    assert.equal(isUnknownOutcome(error), true, label);
    assert.match(error.message, /connection was lost|outcome is unknown/, label);
    assert.equal(run.connection.operations.at(-1), "DESTROY", label);
    assert.equal(run.connection.operations.includes("SQL:ROLLBACK"), false, label);
    assert.equal(run.connection.operations.includes("SQL:COMMIT"), false, label);
    assert.equal(
      run.connection.operations.some((operation) => isLastErrorWrite(operation)),
      false,
      label,
    );
    assert.deepEqual(run.observer.state.rows, [], label);
    assert.equal(run.observer.state.progress?.last_error, null, label);
  }
});

test("connection loss during best-effort last_error preserves confirmed rollback and ends cleanup", async () => {
  const run = direct([INSERT_1]);
  run.connection.fail(`statement:${INSERT_1}`, new Error("statement failed"));
  run.connection.fail("last_error", lostError(), { loss: true });
  const error = await failure(run.run());
  assert.match(error.message, /Statement 1 was rolled back with its group/);
  assert.equal(isUnknownOutcome(error), false);
  assert.equal(run.connection.operations.at(-1), "DESTROY");
  assert.equal(
    run.connection.operations.filter((operation) => operation === "SQL:ROLLBACK").length,
    1,
  );
  assert.equal(run.connection.operations.includes("SQL:COMMIT"), false);
  assert.deepEqual(run.observer.state.rows, []);
});

// ---------------------------------------------------------------------------
// Whole executor: closed surfaces, DDL compatibility, exact group integration and outer cleanup.

test("whole-loop data-only group commits rows and progress atomically with one full inspection", async () => {
  const harness = new Harness();
  const source = migration(1, `${INSERT_1}; ${INSERT_2}`);
  const result = await harness.apply(groupProfile, [source], {
    group: (event) => {
      harness.current.mark(`HOOK:${event.point}`);
      return false;
    },
  });
  assert.deepEqual(result, { appliedIds: [1], lastAppliedId: 1 });
  assert.deepEqual(harness.observer.state.rows, [1, 2]);
  assert.deepEqual(harness.observer.state.executed, [INSERT_1, INSERT_2]);
  assert.equal(harness.observer.state.history.length, 1);
  assert.equal(harness.observer.state.progress, undefined);
  assert.equal(harness.observer.version, 3, "startProgress + group + finishMigration");

  const operations = harness.operations;
  const first = operations.indexOf(`SQL:${INSERT_1}`);
  const second = operations.indexOf(`SQL:${INSERT_2}`);
  assert.equal(operations[first - 1], "SQL:START TRANSACTION");
  assert.equal(
    operations.slice(first + 1, second).some((operation) => INSPECTION_SQL.has(operation.slice(4))),
    false,
    "no inspection between group statements",
  );
  const update = operations.findIndex((operation) => operation.includes("SET statements_done = 2"));
  const count = operations.indexOf("SQL:SELECT ROW_COUNT() AS affected", update);
  const before = operations.indexOf("HOOK:beforeCommit", count);
  const commit = operations.indexOf("SQL:COMMIT", before);
  const after = operations.indexOf("HOOK:afterCommit", commit);
  assert.deepEqual([count, before, commit, after], [update + 1, count + 1, before + 1, commit + 1]);
  const inspection = operations.slice(second + 1, update);
  for (const sql of INSPECTION_SQL) {
    if (typeof sql === "string") {
      assert.equal(
        inspection.filter((operation) => operation === `SQL:${sql}`).length,
        1,
        `one full inspection query: ${sql.slice(0, 80)}`,
      );
    }
  }
  assert.equal(
    operations.filter((operation) => operation === "SQL:SELECT ROW_COUNT() AS affected").length,
    1,
  );
  assert.ok(harness.verifications.some((verification) => verification.stage === "desired"));
  assert.ok(harness.verifications.some((verification) => verification.stage === "applied"));
});

test("production, legacy custom and spread internal profiles all refuse DML before any write", async () => {
  for (const profile of [mysqlProfile, { ...mysqlProfile }, { ...groupProfile }]) {
    const harness = new Harness();
    const error = await failure(harness.apply(profile, [migration(1, INSERT_1)]));
    assert.match(error.message, /Invalid migration script: statement 1 is not allowed/);
    assert.deepEqual(harness.observer.state.rows, []);
    assert.deepEqual(harness.observer.state.history, []);
    assert.equal(harness.observer.state.progress, undefined);
    assert.equal(harness.operations.includes(`SQL:${INSERT_1}`), false);
    assert.equal(harness.operations.includes("SQL:START TRANSACTION"), false);
    assert.equal(
      harness.operations.some((operation) =>
        operation.includes("CREATE TABLE IF NOT EXISTS `__uncutsql_"),
      ),
      false,
    );
  }
});

test("mixed, implicit, temporary, transaction-control, SELECT/SET and near-miss forms refuse before execution", async () => {
  for (const sql of [
    `CREATE TABLE t (id INT); ${INSERT_1}`,
    `${INSERT_1}; CREATE TABLE t (id INT)`,
    `${INSERT_1}; TRUNCATE TABLE t`,
    "CREATE TEMPORARY TABLE t (id INT)",
    "DROP TEMPORARY TABLE t",
    "START TRANSACTION",
    "COMMIT",
    "SELECT 1",
    "SET foreign_key_checks = 0",
    "UPDATE IGNORE t SET a = 2",
    "INSERT INTO t SELECT a FROM u",
    "REPLACE INTO t VALUES (1)",
  ]) {
    const harness = new Harness();
    const error = await failure(harness.apply(groupProfile, [migration(1, sql)]));
    assert.match(error.message, /Invalid migration script:/, sql);
    assert.deepEqual(harness.observer.state.rows, [], sql);
    assert.deepEqual(harness.observer.state.history, [], sql);
    assert.equal(harness.observer.state.progress, undefined, sql);
    assert.equal(harness.operations.includes("SQL:START TRANSACTION"), false, sql);
    assert.equal(
      harness.operations.some((operation) =>
        operation.includes("CREATE TABLE IF NOT EXISTS `__uncutsql_"),
      ),
      false,
      sql,
    );
    for (const data of DATA_SQL) {
      assert.equal(harness.operations.includes(`SQL:${data}`), false, sql);
    }
  }
});

test("DDL-only scripts keep the legacy singleton inspection and self-transacting progress order", async () => {
  const harness = new Harness();
  const create = "CREATE TABLE t (id INT)";
  const result = await harness.apply(groupProfile, [migration(1, create, "DROP TABLE t")]);
  assert.deepEqual(result, { appliedIds: [1], lastAppliedId: 1 });
  const operations = harness.operations;
  const ddl = operations.indexOf(`SQL:${create}`);
  assert.ok(ddl > 0);
  assert.equal(operations[ddl - 1], "SQL:COMMIT", "startProgress committed before legacy DDL");
  const start = operations.indexOf("SQL:START TRANSACTION", ddl + 1);
  const update = operations.findIndex(
    (operation, index) => index > ddl && operation.includes("SET statements_done = 1"),
  );
  assert.ok(start > ddl && start < update, "legacy inspection precedes self-transacting UPDATE");
  assert.equal(operations[update - 1], "SQL:START TRANSACTION");
  assert.equal(operations[update + 1], "SQL:COMMIT");
  assert.equal(
    operations.some((operation) => operation.includes("SELECT ROW_COUNT")),
    false,
  );
  assert.deepEqual(harness.observer.state.ddl, [create]);
});

test("known group failure keeps rollback, best-effort last_error, RELEASE_LOCK and close order", async () => {
  const harness = new Harness();
  harness.failNext(`statement:${INSERT_1}`, new Error("statement failed"));
  const error = await failure(harness.apply(groupProfile, [migration(1, INSERT_1)]));
  assert.match(error.message, /Statement 1 was rolled back with its group/);
  const operations = harness.operations;
  const rollback = operations.indexOf("SQL:ROLLBACK");
  const lastError = operations.findIndex(isLastErrorWrite);
  const release = operations.findIndex((operation) =>
    operation.startsWith("SQL:SELECT RELEASE_LOCK"),
  );
  assert.ok(rollback >= 0 && rollback < lastError && lastError < release);
  assert.equal(operations.at(-1), "CLOSE");
  assert.deepEqual(harness.observer.state.rows, []);
  assert.equal(harness.observer.state.progress?.statements_done, 0);
  assert.equal(harness.observer.state.progress?.last_error, error.message);
});

test("whole-loop START cleanup confirms ROLLBACK or destroys after ROLLBACK failure", async () => {
  const known = new Harness();
  known.failNext("GROUP_START", new Error("start refused"));
  const knownError = await failure(known.apply(groupProfile, [migration(1, INSERT_1)]));
  assert.match(knownError.message, /The group was rolled back before any statement was attempted/);
  const knownOperations = known.operations;
  const starts = knownOperations.flatMap((operation, index) =>
    operation === "SQL:START TRANSACTION" ? [index] : [],
  );
  const groupStart = starts[1]!;
  assert.equal(knownOperations[groupStart + 1], "SQL:ROLLBACK");
  assert.ok(isLastErrorWrite(knownOperations[groupStart + 2]!));
  assert.ok(knownOperations[groupStart + 3]!.startsWith("SQL:SELECT RELEASE_LOCK"));
  assert.equal(knownOperations[groupStart + 4], "CLOSE");
  assert.equal(knownOperations.length, groupStart + 5);
  assert.equal(known.observer.state.progress?.last_error, knownError.message);
  assert.equal(known.operations.includes(`SQL:${INSERT_1}`), false);

  const unknown = new Harness();
  unknown.failNext("GROUP_START", new Error("start refused"));
  unknown.failNext("ROLLBACK", new Error("rollback failed"));
  const unknownError = await failure(unknown.apply(groupProfile, [migration(1, INSERT_1)]));
  assert.match(unknownError.message, /during ROLLBACK after the failure at START TRANSACTION/);
  assert.match(unknownError.message, /outcome is unknown/);
  const operations = unknown.operations;
  const rollback = operations.lastIndexOf("SQL:ROLLBACK");
  assert.deepEqual(operations.slice(rollback), ["SQL:ROLLBACK", "DESTROY", "CLOSE"]);
  assert.equal(operations.filter((operation) => operation === "SQL:ROLLBACK").length, 1);
  assert.equal(operations.some(isLastErrorWrite), false);
  assert.equal(
    operations.some((operation) => operation.startsWith("SQL:SELECT RELEASE_LOCK")),
    false,
  );
  assert.equal(operations.includes(`SQL:${INSERT_1}`), false);
  assert.equal(unknown.observer.state.progress?.last_error, null);
  assert.deepEqual(unknown.observer.state.history, []);
});

test("failed COMMIT and ROLLBACK propagate through ALL outer cleanup and stop later migrations", async () => {
  for (const phase of ["COMMIT", "ROLLBACK"] as const) {
    const harness = new Harness();
    const first = migration(1, INSERT_1);
    const second = migration(2, INSERT_2);
    if (phase === "COMMIT") {
      harness.failNext("GROUP_COMMIT", new Error("uncertain commit"));
    } else {
      harness.failNext(`statement:${INSERT_1}`, new Error("statement failed"));
      harness.failNext("ROLLBACK", new Error("rollback failed"));
    }
    const error = await failure(harness.apply(groupProfile, [first, second]));
    assert.match(error.message, /outcome is unknown/);
    assert.deepEqual(error.appliedIds, []);
    const operations = harness.operations;
    const terminal = operations.lastIndexOf(`SQL:${phase}`);
    assert.deepEqual(operations.slice(terminal), [`SQL:${phase}`, "DESTROY", "CLOSE"]);
    assert.equal(operations.includes(`SQL:${INSERT_2}`), false, "no continuation after unknown");
    assert.equal(
      operations.some(
        (operation) =>
          operation.startsWith("SQL:SELECT RELEASE_LOCK") &&
          operations.indexOf(operation) > terminal,
      ),
      false,
    );
    assert.equal(operations.slice(terminal).some(isLastErrorWrite), false);
    assert.equal(
      operations.filter((operation) => operation === "SQL:ROLLBACK").length,
      phase === "ROLLBACK" ? 1 : 0,
    );
    assert.deepEqual(harness.observer.state.history, []);
  }
});

// ---------------------------------------------------------------------------
// Resumption from independent committed state: restart, recorded markers and done=total finish.

const resumable = (
  source: MigrationSource,
  direction: Direction,
  done: number,
  total: number,
  rows: readonly number[],
  executed: readonly string[],
  history: readonly HistoryRow[] = [],
) =>
  new Harness({
    executed: [...executed],
    history: [...history],
    historyTable: true,
    progress: progressFixture(source.id, direction, done, total, source.sha256),
    progressTable: true,
    rows: [...rows],
  });

test("a rolled-back group restarts at its first statement and commits exactly once", async () => {
  const harness = new Harness();
  const source = migration(1, `${INSERT_1}; ${INSERT_2}`);
  harness.failNext(`statement:${INSERT_2}`, new Error("second statement failed"));
  const stopped = await failure(harness.apply(groupProfile, [source]));
  assert.match(stopped.message, /Statements 1–2 were rolled back with their group/);
  assert.deepEqual(harness.observer.state.rows, []);
  assert.equal(harness.observer.state.progress?.statements_done, 0);

  const result = await harness.apply(groupProfile, [source]);
  assert.deepEqual(result, { appliedIds: [1], lastAppliedId: 1 });
  const resumed = harness.connections[1]!.operations;
  assert.equal(resumed.filter((operation) => operation === `SQL:${INSERT_1}`).length, 1);
  assert.equal(resumed.filter((operation) => operation === `SQL:${INSERT_2}`).length, 1);
  assert.deepEqual(harness.observer.state.rows, [1, 2]);
  assert.deepEqual(harness.observer.state.executed, [INSERT_1, INSERT_2]);
  assert.equal(harness.observer.state.history.length, 1);
  assert.equal(harness.observer.state.progress, undefined);
});

test("afterCommit interruption resumes the advanced marker without rerunning the committed group", async () => {
  const harness = new Harness();
  const source = migration(1, `${INSERT_1}; ${INSERT_2}`);
  const error = await failure(
    harness.apply(groupProfile, [source], {
      group: (event) => {
        harness.current.mark(`HOOK:${event.point}`);
        return event.point === "afterCommit";
      },
    }),
  );
  assert.match(error.message, /afterCommit hook/);
  assert.match(error.message, /Statements 1–2 are committed/);
  assert.doesNotMatch(error.message, /outcome is unknown/);
  assert.deepEqual(harness.observer.state.rows, [1, 2]);
  assert.equal(harness.observer.state.progress?.statements_done, 2);
  assert.equal(
    harness.operations.some((operation) => operation.startsWith("SQL:SELECT RELEASE_LOCK")),
    false,
  );

  const result = await harness.apply(groupProfile, [source]);
  assert.deepEqual(result, { appliedIds: [1], lastAppliedId: 1 });
  const resumed = harness.connections[1]!.operations;
  assert.equal(resumed.includes(`SQL:${INSERT_1}`), false);
  assert.equal(resumed.includes(`SQL:${INSERT_2}`), false);
  assert.deepEqual(harness.observer.state.rows, [1, 2]);
  assert.deepEqual(harness.observer.state.executed, [INSERT_1, INSERT_2]);
  assert.equal(harness.observer.state.history.length, 1);
});

test("unknown COMMIT resumes only the recorded marker for both atomic server outcomes", async () => {
  for (const serverCommit of [false, true]) {
    const harness = new Harness();
    const source = migration(1, `${INSERT_1}; ${INSERT_2}`);
    harness.failNext("GROUP_COMMIT", lostError(), { loss: true, serverCommit });
    const error = await failure(harness.apply(groupProfile, [source]));
    assert.match(error.message, /outcome is unknown/);
    assert.deepEqual(harness.observer.state.rows, serverCommit ? [1, 2] : []);
    assert.equal(harness.observer.state.progress?.statements_done, serverCommit ? 2 : 0);
    assert.equal(harness.observer.state.progress?.last_error, null);

    const result = await harness.apply(groupProfile, [source]);
    assert.deepEqual(result, { appliedIds: [1], lastAppliedId: 1 });
    const resumed = harness.connections[1]!.operations;
    assert.equal(resumed.includes(`SQL:${INSERT_1}`), !serverCommit);
    assert.equal(resumed.includes(`SQL:${INSERT_2}`), !serverCommit);
    assert.deepEqual(harness.observer.state.rows, [1, 2]);
    assert.deepEqual(harness.observer.state.executed, [INSERT_1, INSERT_2]);
    assert.equal(harness.observer.state.history.length, 1);
    assert.equal(harness.observer.state.progress, undefined);
  }
});

test("an interior group offset is refused even when rows structurally suggest partial progress", async () => {
  const source = migration(1, `${INSERT_1}; ${INSERT_2}`);
  const harness = resumable(source, "up", 1, 2, [1], [INSERT_1]);
  const error = await failure(harness.apply(groupProfile, [source]));
  assert.equal(
    error.message,
    "Migration 1 cannot resume at statement 1 of 2: that offset is inside group statements 1–2; only recorded step boundaries are valid. Restore the progress marker, then run apply again.",
  );
  assert.equal(harness.operations.includes(`SQL:${INSERT_1}`), false);
  assert.equal(harness.operations.includes(`SQL:${INSERT_2}`), false);
  assert.equal(harness.operations.includes("SQL:START TRANSACTION"), false);
  assert.deepEqual(harness.observer.state.rows, [1]);
  assert.equal(harness.observer.state.progress?.statements_done, 1);
  assert.deepEqual(harness.observer.state.history, []);
});

test("done=total last up reruns no DML but performs desired verification and finish", async () => {
  const source = migration(1, `${INSERT_1}; ${INSERT_2}`);
  const harness = resumable(source, "up", 2, 2, [1, 2], [INSERT_1, INSERT_2]);
  const result = await harness.apply(groupProfile, [source]);
  assert.deepEqual(result, { appliedIds: [1], lastAppliedId: 1 });
  assert.equal(harness.operations.includes(`SQL:${INSERT_1}`), false);
  assert.equal(harness.operations.includes(`SQL:${INSERT_2}`), false);
  const finish = harness.operations.findIndex((operation) =>
    operation.startsWith("SQL:INSERT INTO `__uncutsql_migrations`"),
  );
  const verified = harness.operations.indexOf("VERIFY:desired");
  assert.ok(finish >= 0 && verified >= 0 && verified < finish, "verification precedes finish");
  assert.ok(harness.verifications.some((verification) => verification.stage === "desired"));
  assert.equal(harness.observer.state.history.length, 1);
  assert.equal(harness.observer.state.progress, undefined);
  assert.deepEqual(harness.observer.state.rows, [1, 2]);
});

test("done=total non-last up checks equality and finishes before the next migration", async () => {
  const first = migration(1, INSERT_1);
  const second = migration(2, INSERT_2);
  const harness = resumable(first, "up", 1, 1, [1], [INSERT_1]);
  const result = await harness.apply(groupProfile, [first, second]);
  assert.deepEqual(result, { appliedIds: [1, 2], lastAppliedId: 2 });
  assert.equal(harness.operations.includes(`SQL:${INSERT_1}`), false);
  assert.equal(harness.operations.filter((operation) => operation === `SQL:${INSERT_2}`).length, 1);
  assert.deepEqual(
    harness.observer.state.history.map((row) => row.id),
    [1, 2],
  );
  assert.deepEqual(harness.observer.state.rows, [1, 2]);

  const drift = resumable(first, "up", 1, 1, [1], [INSERT_1]);
  (drift.observer.state.progress as MutableProgress).database_json = JSON.stringify({
    namespaces: [],
    tables: [
      {
        columns: [{ constraints: [], dataType: "int", key: "id", name: "id" }],
        constraints: [],
        identity: { name: "drift" },
        name: "drift",
        options: {},
      },
    ],
  });
  const error = await failure(drift.apply(groupProfile, [first, second]));
  assert.match(error.message, /database differs from the recorded state/);
  assert.deepEqual(drift.observer.state.history, []);
  assert.equal(drift.operations.includes(`SQL:${INSERT_1}`), false);
  assert.equal(drift.operations.includes(`SQL:${INSERT_2}`), false);
});

test("done=total last and non-last down verify the previous state and finish without DML", async () => {
  const first = migration(1, INSERT_1, DELETE_1);
  const second = migration(2, INSERT_2, DELETE_2);
  const third = migration(3, UPDATE_2, DELETE_ALL);
  for (const migrations of [
    [first, second],
    [first, second, third],
  ]) {
    const harness = resumable(
      second,
      "down",
      1,
      1,
      [],
      [DELETE_2],
      [historyFixture(first), historyFixture(second)],
    );
    const result = await harness.rollback(groupProfile, migrations);
    assert.deepEqual(result, { appliedIds: [], lastAppliedId: 1, rolledBackId: 2 });
    assert.equal(harness.operations.includes(`SQL:${DELETE_2}`), false);
    assert.equal(harness.operations.includes(`SQL:${UPDATE_2}`), false);
    assert.equal(harness.operations.includes(`SQL:${DELETE_ALL}`), false);
    const finish = harness.operations.findIndex((operation) =>
      operation.startsWith("SQL:DELETE FROM `__uncutsql_migrations`"),
    );
    const verified = harness.operations.indexOf("VERIFY:applied");
    assert.ok(finish >= 0 && verified >= 0 && verified < finish, "verification precedes finish");
    assert.ok(harness.verifications.some((verification) => verification.stage === "applied"));
    assert.deepEqual(
      harness.observer.state.history.map((row) => row.id),
      [1],
    );
    assert.equal(harness.observer.state.progress, undefined);
  }
});

test("withCommitted preserves singular and plural earlier migration IDs on group failures", async () => {
  const singular = new Harness();
  const first = migration(1, INSERT_1);
  const second = migration(2, INSERT_2);
  singular.failNext(`statement:${INSERT_2}`, new Error("second failed"));
  const one = await failure(singular.apply(groupProfile, [first, second]));
  assert.match(one.message, /Migration 1 was committed before this failure\.$/);
  assert.deepEqual(one.appliedIds, [1]);

  const plural = new Harness();
  const third = migration(3, UPDATE_2);
  plural.failNext(`statement:${UPDATE_2}`, new Error("third failed"));
  const many = await failure(plural.apply(groupProfile, [first, second, third]));
  assert.match(many.message, /Migrations 1, 2 were committed before this failure\.$/);
  assert.deepEqual(many.appliedIds, [1, 2]);
  assert.deepEqual(
    plural.observer.state.history.map((row) => row.id),
    [1, 2],
  );
  assert.deepEqual(plural.observer.state.rows, [1, 2]);
});

test("StatementHook keeps per-statement points inside a group without extra inspection or progress", async () => {
  const harness = new Harness();
  const source = migration(1, `${INSERT_1}; ${INSERT_2}`);
  await harness.apply(groupProfile, [source], {
    statement: (event) => {
      harness.current.mark(`STATEMENT:${event.point}:${event.statement}`);
      return false;
    },
  });
  const operations = harness.operations;
  const before = operations.indexOf("STATEMENT:before:1");
  const start = before - 1;
  assert.deepEqual(operations.slice(start, start + 8), [
    "SQL:START TRANSACTION",
    "STATEMENT:before:1",
    `SQL:${INSERT_1}`,
    "STATEMENT:after:1",
    "STATEMENT:before:2",
    `SQL:${INSERT_2}`,
    "STATEMENT:after:2",
    `SQL:${DEFAULTS_QUERY}`,
  ]);
  assert.equal(
    operations.filter((operation) => operation.includes("SET statements_done = 2")).length,
    1,
  );
});

test("StatementHook connection loss before/after a group statement is unknown and stops all cleanup SQL", async () => {
  for (const point of ["before", "after"] as const) {
    const harness = new Harness();
    const first = migration(1, INSERT_1);
    const second = migration(2, INSERT_2);
    const error = await failure(
      harness.apply(groupProfile, [first, second], {
        statement: (event) => {
          harness.current.mark(`STATEMENT:${event.point}:${event.statement}`);
          return event.point === point && event.statement === 1;
        },
      }),
    );
    assert.match(error.message, /outcome is unknown/);
    assert.match(
      error.message,
      point === "before"
        ? /connection was lost at statement 1/
        : /connection was lost during inspection/,
    );
    assert.equal(error.statementNumber, point === "before" ? 1 : undefined);
    const operations = harness.operations;
    assert.equal(operations.at(-1), "CLOSE");
    assert.equal(operations.at(-2), "DESTROY");
    assert.equal(operations.includes("SQL:ROLLBACK"), false);
    assert.equal(
      operations.some((operation) => operation.startsWith("SQL:SELECT RELEASE_LOCK")),
      false,
    );
    assert.equal(operations.some(isLastErrorWrite), false);
    assert.equal(operations.includes(`SQL:${INSERT_2}`), false);
    assert.deepEqual(harness.observer.state.rows, []);
    assert.equal(harness.observer.state.progress?.last_error, null);
  }
});

test("explicit and malformed close hold before constructing a new executor", async () => {
  for (const mode of ["closed", "malformed"] as const) {
    const active = internalTestProfile(mysqlProfile, {
      allowed: true,
      classify: (statement) =>
        DATA_SQL.has(statement.sql) ? { kind: "transactional", proof: PROOF } : undefined,
    });
    assert.equal(capabilityOf(active).allowed, true);
    let closed: MysqlDriverProfile;
    if (mode === "closed") {
      closed = internalTestProfile(active, { allowed: false });
    } else {
      // @ts-expect-error deliberately malformed allowed capability must close the active profile.
      const malformed: InternalStepCapability = { allowed: true };
      closed = internalTestProfile(active, malformed);
    }
    assert.deepEqual(
      capabilityOf(closed),
      { allowed: false },
      "closed before executor construction",
    );

    const harness = new Harness();
    const error = await failure(harness.apply(closed, [migration(1, INSERT_1)]));
    assert.match(error.message, /Invalid migration script: statement 1 is not allowed/);
    assert.equal(harness.operations.includes(`SQL:${INSERT_1}`), false);
    assert.equal(harness.operations.includes("SQL:START TRANSACTION"), false);
    assert.deepEqual(harness.observer.state.rows, []);
    assert.deepEqual(harness.observer.state.history, []);
  }
});

// __MYF06_TESTS__
