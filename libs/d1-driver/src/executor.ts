// The D1 executor (ADR 0016 Decision 5): per migration, a read request, a replay on an in-memory
// `node:sqlite` database, one atomic write batch guarded by the history tip, and a read-back.
import { DatabaseSync } from "node:sqlite";

import { Effect } from "effect";

import {
  continuesRun,
  decodeDatabaseSchema,
  diffDatabases,
  migrationRun,
  nextMigration,
} from "@uncutsql/core";
import type {
  DatabaseDiff,
  DatabaseSchema,
  ExecutionResult,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";
import { lowercaseAscii } from "@uncutsql/core/utils";
import {
  createdShadowTables,
  reservedShadowNames,
  schema,
  toDatabaseSchema,
} from "@uncutsql/sqlite";

import { D1ExecutionError, describeCause } from "./error.ts";
import { remoteTransport, unknownOutcome } from "./remote.ts";
import type { RemoteOptions } from "./remote.ts";
import { splitScript } from "./script.ts";
import { parseTarget } from "./target.ts";
import { localTransport } from "./transport.ts";
import type { D1Statement, D1StatementResult, D1Transport } from "./transport.ts";

const historyName = "__uncutsql_migrations";
const historyTable = `main."${historyName}"`;
const historyDdl = `CREATE TABLE ${historyTable} (id INTEGER PRIMARY KEY, sha256 TEXT NOT NULL, dialect TEXT NOT NULL, format_version INTEGER NOT NULL, database_json TEXT NOT NULL, applied_at TEXT NOT NULL)`;
/** The write batch's scratch table: the tip guard and the foreign-key guard insert into it. */
const guardName = "__uncutsql_apply_guard";
const guardTable = `main."${guardName}"`;
const tipConstraint = "uncutsql_history_tip_moved";
const foreignKeyConstraint = "uncutsql_foreign_key_violations";
const schemaConstraint = "uncutsql_schema_changed";
const guardDdl = `CREATE TABLE ${guardTable} (tip INTEGER CONSTRAINT ${tipConstraint} CHECK (tip = 0), violations INTEGER CONSTRAINT ${foreignKeyConstraint} CHECK (violations = 0), schema INTEGER CONSTRAINT ${schemaConstraint} CHECK (schema = 0))`;

const fail = (message: string) => Effect.fail(new D1ExecutionError({ message }));

/**
 * The `main` objects of `sqlite_schema`, without `sqlite_…` and `_cf_…` (D1-11). A virtual table is
 * a table without a root page; they come after the ordinary tables, in creation order.
 */
const schemaQuery = String.raw`SELECT type, name, tbl_name, sql, type = 'table' AND rootpage = 0 AS virtual FROM main.sqlite_schema WHERE name NOT LIKE 'sqlite\_%' ESCAPE '\' AND name NOT LIKE '\_cf\_%' ESCAPE '\' ORDER BY CASE type WHEN 'table' THEN iif(rootpage = 0, 1, 0) WHEN 'view' THEN 2 WHEN 'index' THEN 3 ELSE 4 END, iif(type = 'table' AND rootpage = 0, rowid, 0), name`;
const columnsQuery = `SELECT name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo('${historyName}')`;
const historyQuery = (limit: number) =>
  `SELECT id, sha256, dialect, format_version, database_json FROM ${historyTable} ORDER BY id DESC LIMIT ${limit}`;

type Row = Readonly<Record<string, unknown>>;

/** The state of a D1 database, from one read request. */
interface LiveState {
  readonly hasHistory: boolean;
  readonly lastId: number;
  /** The live model. */
  readonly live: DatabaseSchema;
  /** The live objects other than the history table, for the replay and `extract`. */
  readonly objects: readonly Row[];
  /** The snapshot before the tip's, for rollback. */
  readonly previous: DatabaseSchema;
  readonly sha256: string | null;
  readonly snapshot: DatabaseSchema;
}

const sameName = (name: unknown, expected: string) =>
  typeof name === "string" && lowercaseAscii(name) === expected;

/** The statements of `sqlite_schema` rows, read with SQLite's grammar. */
const decodeStatements = (objects: readonly Row[]) =>
  schema
    .decode(objects.map((object) => String(object.sql)).join(";\n"))
    .pipe(
      Effect.mapError(
        (error) =>
          new D1ExecutionError({ message: `Unsupported live schema syntax: ${error.message}` }),
      ),
    );

/** Decodes `sqlite_schema` rows into the model. */
const decodeObjects = (objects: readonly Row[]) =>
  Effect.gen(function* () {
    const unsupported = objects.find(
      (object) => !["table", "index", "view", "trigger"].includes(String(object.type)),
    );
    if (unsupported) {
      return yield* fail(
        `Unsupported live schema object ${String(unsupported.type)} ${JSON.stringify(unsupported.name)}`,
      );
    }
    return yield* toDatabaseSchema(yield* decodeStatements(objects)).pipe(
      Effect.mapError((error) => new D1ExecutionError({ message: error.message })),
    );
  });

/**
 * The rows without the shadow tables that SQLite created with the virtual tables (ADR 0077 Decision
 * 11.2), told from the rows alone. The virtual tables are read without the ordinary tables that hold
 * a name their module reserves; of those, only the ones the module created are left out, so a user's
 * table may hold a reserved name. Without a virtual table, nothing is read.
 */
const withoutShadows = (rows: readonly Row[]) =>
  Effect.gen(function* () {
    const virtual = rows.filter((row) => row.virtual === 1);
    if (!virtual.length) {
      return rows;
    }
    const reserved = new Set(
      (yield* decodeStatements(virtual)).flatMap((statement) =>
        statement._tag === "CreateVirtualTable"
          ? reservedShadowNames({
              identity: { catalog: "main", name: lowercaseAscii(statement.name) },
              module: lowercaseAscii(statement.module),
            })
          : [],
      ),
    );
    const ordinary = (row: Row) => row.type === "table" && row.virtual !== 1;
    const { virtualTables = [] } = yield* decodeObjects(
      rows.filter(
        (row) =>
          row.type === "table" &&
          !(ordinary(row) && reserved.has(lowercaseAscii(String(row.name)))),
      ),
    );
    const created = new Set(
      virtualTables.flatMap((table) => createdShadowTables(table).map((item) => item.name)),
    );
    return rows.filter((row) => !(ordinary(row) && created.has(lowercaseAscii(String(row.name)))));
  });

const historyColumns = ["id", "sha256", "dialect", "format_version", "database_json", "applied_at"];

const validHistoryColumns = (columns: readonly Row[]) =>
  columns.length === historyColumns.length &&
  columns.every(
    (column, index) =>
      column.name === historyColumns[index] &&
      column.pk === (index === 0 ? 1 : 0) &&
      column.notnull === (index === 0 ? 0 : 1) &&
      column.hidden === 0 &&
      column.dflt_value === null &&
      column.type === (index === 0 || index === 3 ? "INTEGER" : "TEXT"),
  );

const validHistoryRows = (rows: readonly Row[], down: boolean) =>
  rows.every(
    (row, index) =>
      typeof row.id === "number" &&
      Number.isSafeInteger(row.id) &&
      row.id >= 1 &&
      !(down && index === 0 && rows.length === 1 && row.id !== 1) &&
      (index === 0 || rows[index - 1]?.id === row.id - 1) &&
      typeof row.sha256 === "string" &&
      /^[0-9a-f]{64}$/.test(row.sha256) &&
      row.dialect === "d1" &&
      row.format_version === 1,
  );

const decodeSnapshot = (row: Row) =>
  Effect.gen(function* () {
    const json = row.database_json;
    if (typeof json !== "string") {
      return yield* fail("Decode applied schema snapshot: Expected snapshot JSON");
    }
    const value: unknown = yield* Effect.try({
      catch: (cause) =>
        new D1ExecutionError({
          message: `Decode applied schema snapshot: ${describeCause(cause)}`,
        }),
      try: () => JSON.parse(json),
    });
    return yield* decodeDatabaseSchema(value).pipe(
      Effect.mapError((error) => new D1ExecutionError({ message: error.message })),
    );
  });

/**
 * Step 1, the read request. A first read of `sqlite_schema` tells whether the history exists; when
 * it does, one batch reads the schema, the history's columns and its last rows together.
 */
const readState = (transport: D1Transport, down: boolean) =>
  Effect.gen(function* () {
    const [probe] = yield* transport.batch([schemaQuery]);
    const reserved = probe!.rows.find((row) => sameName(row.name, historyName));
    let objects = probe!.rows;
    let rows: readonly Row[] = [];
    if (reserved) {
      if (reserved.type !== "table") {
        return yield* fail("The reserved applied-history name is not a table");
      }
      const [current, columns, history] = (yield* transport.batch([
        schemaQuery,
        columnsQuery,
        historyQuery(down ? 2 : 1),
      ])) as readonly [D1StatementResult, D1StatementResult, D1StatementResult];
      if (!validHistoryColumns(columns.rows)) {
        return yield* fail("Unrecognized applied-history table format");
      }
      objects = current.rows;
      rows = history.rows.toReversed();
      if (!validHistoryRows(rows, down)) {
        return yield* fail(
          "Applied migration history is not a matching prefix of the supplied files (ID, checksum, dialect or version mismatch)",
        );
      }
    }
    objects = yield* withoutShadows(objects.filter((row) => !sameName(row.name, historyName)));
    const empty: DatabaseSchema = { tables: [] };
    let snapshot = empty;
    let previous = empty;
    for (const row of rows) {
      previous = snapshot;
      snapshot = yield* decodeSnapshot(row);
    }
    const tip = rows.at(-1);
    return {
      hasHistory: reserved !== undefined,
      lastId: tip ? Number(tip.id) : 0,
      live: yield* decodeObjects(objects),
      objects,
      previous,
      sha256: tip ? String(tip.sha256) : null,
      snapshot,
    } satisfies LiveState;
  });

/**
 * Step 2, the expected model: the live schema's SQL and the statements on an in-memory SQLite
 * database with foreign keys on, decoded as the live model is.
 */
const replay = (objects: readonly Row[], statements: readonly string[], id: number) =>
  Effect.try({
    catch: (cause) =>
      new D1ExecutionError({ message: `Replay migration ${id}: ${describeCause(cause)}` }),
    try: () => {
      const database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
      try {
        for (const object of objects) {
          database.exec(String(object.sql));
        }
        for (const statement of statements) {
          database.exec(statement);
        }
        return database.prepare(schemaQuery).all() as Row[];
      } finally {
        database.close();
      }
    },
  }).pipe(Effect.flatMap(withoutShadows), Effect.flatMap(decodeObjects));

/** The objects a schema difference concerns. */
const changedObjects = (changes: DatabaseDiff["changes"]): string => {
  const names = changes.map((change) => {
    const item = change as {
      after?: { name?: string };
      namespace?: { name?: string };
      table?: { name?: string };
      trigger?: { name?: string };
      view?: { name?: string };
    };
    return (
      item.table?.name ??
      item.view?.name ??
      item.trigger?.name ??
      item.after?.name ??
      item.namespace?.name ??
      change._tag
    );
  });
  return [...new Set(names)].join(", ");
};

/**
 * The message of a failed write batch (ADR 0016 Decisions 3 and 5): the guards, then the limits
 * only execution can see, each with D1's message and a remedy.
 */
export const batchFailure = (id: number, cause: string): string => {
  if (cause.includes(unknownOutcome)) {
    return `Migration ${id} may have been applied: ${cause}. Run the command again: it reads the history and continues from the last applied migration.`;
  }
  if (cause.includes(tipConstraint)) {
    return `Migration ${id} was not applied: the migration history changed after it was read (another run applied or rolled back a migration). Run the command again.`;
  }
  if (cause.includes(foreignKeyConstraint) || /FOREIGN KEY constraint failed/i.test(cause)) {
    return `Migration ${id} was not applied: it produced foreign-key violations (${cause})`;
  }
  if (/SQLITE_TOOBIG|too big/i.test(cause)) {
    return `Migration ${id} was not applied: a row or statement exceeds D1's size limits (2 MB per row, 100,000 bytes per statement): ${cause}. Split the migration, or make the copied rows smaller.`;
  }
  if (/timeout|timed out|took too long|exceeded.*time/i.test(cause)) {
    return `Migration ${id} was not applied: it exceeded D1's 30-second request limit: ${cause}. Split the migration into smaller ones.`;
  }
  if (/not authorized|SQLITE_AUTH/i.test(cause)) {
    return `Migration ${id} was not applied: D1 refused an operation or function: ${cause}. Replace the function or statement D1 does not authorize.`;
  }
  return `Migration ${id} was not applied: ${cause}`;
};

/** Step 3: the guarded write batch of one migration. */
const writeBatch = (
  state: LiveState,
  migration: MigrationSource,
  statements: readonly string[],
  snapshot: DatabaseSchema,
  down: boolean,
): D1Statement[] => [
  ...(state.hasHistory ? [] : [historyDdl.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS")]),
  guardDdl,
  {
    params: [state.sha256 === null ? null : `${state.lastId} ${state.sha256}`],
    sql: `INSERT INTO ${guardTable} (tip) SELECT CASE WHEN (SELECT id || ' ' || sha256 FROM ${historyTable} ORDER BY id DESC LIMIT 1) IS ? THEN 0 ELSE 1 END`,
  },
  ...statements,
  `INSERT INTO ${guardTable} (violations) SELECT count(*) FROM pragma_foreign_key_check(NULL, 'main')`,
  down
    ? { params: [migration.id], sql: `DELETE FROM ${historyTable} WHERE id = ?` }
    : {
        params: [
          migration.id,
          migration.baselineCheckpoint ?? migration.sha256,
          JSON.stringify(snapshot),
          new Date().toISOString(),
        ],
        sql: `INSERT INTO ${historyTable} (id, sha256, dialect, format_version, database_json, applied_at) VALUES (?, ?, 'd1', 1, ?, ?)`,
      },
  `DROP TABLE ${guardTable}`,
];

/** The `sqlite_schema` rows read in step 1, as one string the adoption guard compares. */
const fingerprintQuery = `SELECT group_concat(type || ' ' || name || ' ' || coalesce(sql, ''), char(10)) FROM (${schemaQuery}) WHERE name NOT IN ('${historyName}', '${guardName}')`;
const fingerprint = (objects: readonly Row[]) =>
  objects.length
    ? objects
        .map((row) => `${String(row.type)} ${String(row.name)} ${String(row.sql ?? "")}`)
        .join("\n")
    : null;

/** The message of a failed adoption batch. */
const adoptFailure = (cause: string): string => {
  if (cause.includes(unknownOutcome)) {
    return `The database may have been adopted: ${cause}. Run the checkpoint command to see its history.`;
  }
  if (cause.includes(schemaConstraint) || /already exists/i.test(cause)) {
    return `The database was not adopted: its schema or history changed after it was read (another run applied a migration or changed the schema). Run the command again.`;
  }
  return `The database was not adopted: ${cause}`;
};

/**
 * Replays an adoption prefix on an in-memory `node:sqlite` database with foreign keys on, and
 * returns each migration with its replayed model.
 */
const replayPrefix = (prefix: readonly MigrationSource[]) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new DatabaseSync(":memory:", { enableForeignKeyConstraints: true })),
    (scratch) =>
      Effect.gen(function* () {
        if (!migrationRun("up", prefix, undefined)) {
          return yield* fail("Invalid migration IDs, SQL or checksums");
        }
        const snapshots: { migration: MigrationSource; schema: DatabaseSchema }[] = [];
        let current: readonly Row[] = [];
        for (const migration of prefix) {
          const statements = yield* splitScript(
            migration.sql,
            current.map((object) => String(object.sql)),
          );
          const replayed = <A>(operation: () => A) =>
            Effect.try({
              catch: (cause) =>
                new D1ExecutionError({
                  message: `Replay migration ${migration.id}: ${describeCause(cause)}`,
                }),
              try: operation,
            });
          yield* replayed(() => {
            for (const statement of statements) {
              scratch.exec(statement);
            }
          });
          if (yield* replayed(() => scratch.prepare("PRAGMA foreign_key_check").get())) {
            return yield* fail(`Replay migration ${migration.id}: foreign-key violation`);
          }
          current = yield* withoutShadows(
            yield* replayed(() => scratch.prepare(schemaQuery).all() as Row[]),
          );
          snapshots.push({ migration, schema: yield* decodeObjects(current) });
        }
        return snapshots;
      }),
    (scratch) => Effect.sync(() => scratch.close()),
  );

/** How the executor reaches a target: a transport, closed after each operation. */
export type OpenTarget = (target: string) => Effect.Effect<D1Transport, D1ExecutionError>;

/** `d1-local://` targets through Miniflare, `d1://` targets through the D1 REST API. */
export const targetOpener =
  (options: RemoteOptions = {}): OpenTarget =>
  (target) =>
    Effect.flatMap(parseTarget(target), (parsed) =>
      parsed.kind === "local" ? localTransport(parsed) : remoteTransport(parsed, options),
    );

const openTarget: OpenTarget = targetOpener();

const withTransport = <A, E, R>(
  open: OpenTarget,
  target: string,
  use: (transport: D1Transport) => Effect.Effect<A, E, R>,
) => Effect.acquireUseRelease(open(target), use, (transport) => transport.close());

/** Builds the executor over `open`; the tests inject transports to shared local databases. */
export const makeExecutor = (open: OpenTarget): MigrationExecutor<D1ExecutionError> => {
  const runMigrations = <V extends Error, RV>(
    direction: "up" | "down",
    target: string,
    migrations: readonly MigrationSource[],
    desired: DatabaseSchema,
    verifySchema: (
      actual: DatabaseSchema,
      expected: DatabaseSchema,
      stage: "applied" | "desired",
    ) => Effect.Effect<void, V, RV>,
    start?: MigrationCheckpoint,
  ): Effect.Effect<ExecutionResult, D1ExecutionError | V, RV> =>
    Effect.gen(function* () {
      if (
        [
          ...desired.tables,
          ...(desired.virtualTables ?? []),
          ...(desired.views ?? []),
          ...(desired.triggers ?? []),
        ].some(
          (object) =>
            object.identity.catalog !== "main" ||
            object.identity.schema !== undefined ||
            sameName(object.identity.name, historyName) ||
            sameName(object.identity.name, guardName),
        )
      ) {
        return yield* fail(
          `D1 migrations use the main database only, and reserve ${historyName} and ${guardName}`,
        );
      }
      const down = direction === "down";
      const run = migrationRun(direction, migrations, start);
      if (!run) {
        return yield* fail("Invalid migration IDs, SQL or checksums");
      }
      const appliedIds: number[] = [];
      let currentId: number | undefined;
      return yield* withTransport(open, target, (transport) =>
        Effect.gen(function* () {
          let state = yield* readState(transport, down);
          while (true) {
            currentId = undefined;
            if (!continuesRun(run, migrations, start, { id: state.lastId, sha256: state.sha256 })) {
              return yield* fail(
                "Database checkpoint is not a matching prefix of the supplied migrations",
              );
            }
            if (
              state.lastId === 0 &&
              (state.live.tables.length ||
                state.live.virtualTables?.length ||
                state.live.views?.length)
            ) {
              return yield* fail(
                "Refusing to adopt a nonempty database without applied migration history. Use adopt <database> <migration-number> to verify and initialize its history.",
              );
            }
            yield* verifySchema(state.live, state.snapshot, "applied");
            const next = nextMigration(run, migrations, state.lastId);
            if (!next) {
              if (!down) {
                yield* verifySchema(state.live, desired, "desired");
              }
              return { appliedIds, lastAppliedId: state.lastId };
            }
            currentId = next.id;
            let sql = next.sql;
            if (down) {
              if (!("sql" in next.down)) {
                return yield* fail(`Cannot roll back migration ${next.id}. ${next.down.reason}`);
              }
              sql = next.down.sql;
            }
            const statements = yield* splitScript(
              sql,
              state.objects.map((object) => String(object.sql)),
            );
            const snapshot = yield* replay(state.objects, statements, next.id);
            if (down) {
              yield* verifySchema(snapshot, state.previous, "applied");
            } else if (next.id === run.lastId) {
              yield* verifySchema(snapshot, desired, "desired");
            }
            yield* transport
              .batch(writeBatch(state, next, statements, snapshot, down))
              .pipe(
                Effect.mapError(
                  (error) =>
                    new D1ExecutionError({ message: batchFailure(next.id, error.message) }),
                ),
              );
            if (!down) {
              appliedIds.push(next.id);
            }
            // Step 4, the read-back; it is also the next migration's read request.
            state = yield* readState(transport, down);
            const diff = yield* diffDatabases(snapshot, state.live).pipe(
              Effect.mapError((error) => new D1ExecutionError({ message: error.message })),
            );
            if (diff.changes.length) {
              return yield* fail(
                `Migration ${next.id} committed, but the live schema differs from the replayed model: ${changedObjects(diff.changes)}`,
              );
            }
            if (down) {
              return { appliedIds, lastAppliedId: next.id - 1, rolledBackId: next.id };
            }
          }
        }),
      ).pipe(
        Effect.mapError((error) =>
          error instanceof D1ExecutionError
            ? new D1ExecutionError({
                ...(error.statement === undefined ? {} : { statement: error.statement }),
                appliedIds: [...appliedIds],
                message: `${error.message}${appliedIds.length ? `; migrations ${appliedIds.join(", ")} were committed before this failure` : ""}`,
                ...(currentId === undefined ? {} : { migrationId: currentId }),
              })
            : error,
        ),
      );
    });

  /**
   * Adoption, on the protocol of `apply`: the prefix is replayed on `node:sqlite`, one read
   * verifies the live model against the replayed tip, and one batch creates the history and
   * writes its rows, guarded by the schema read; a read-back checks the result.
   */
  const adopt: NonNullable<MigrationExecutor<D1ExecutionError>["adopt"]> = (
    target,
    prefix,
    verify,
    desired,
  ) =>
    Effect.gen(function* () {
      const snapshots = yield* replayPrefix(prefix);
      const tip = snapshots.at(-1);
      if (!tip) {
        return yield* fail("Expected a migration prefix");
      }
      if (desired) {
        yield* verify(tip.schema, desired);
      }
      yield* withTransport(open, target, (transport) =>
        Effect.gen(function* () {
          const [probe] = yield* transport.batch([schemaQuery]);
          const objects = probe!.rows;
          if (
            objects.some((row) => sameName(row.name, historyName) || sameName(row.name, guardName))
          ) {
            return yield* fail("Database already contains migration history or a reserved object");
          }
          // The guard and the reserved names compare every row; the model leaves out the shadows.
          yield* verify(yield* decodeObjects(yield* withoutShadows(objects)), tip.schema);
          // Without `IF NOT EXISTS`, the history's creation also fails if another run created it.
          yield* transport
            .batch([
              historyDdl,
              guardDdl,
              {
                params: [fingerprint(objects)],
                sql: `INSERT INTO ${guardTable} (schema) SELECT CASE WHEN (${fingerprintQuery}) IS ? THEN 0 ELSE 1 END`,
              },
              ...snapshots.map(({ migration, schema }) => ({
                params: [
                  migration.id,
                  migration.baselineCheckpoint ?? migration.sha256,
                  JSON.stringify(schema),
                  new Date().toISOString(),
                ],
                sql: `INSERT INTO ${historyTable} (id, sha256, dialect, format_version, database_json, applied_at) VALUES (?, ?, 'd1', 1, ?, ?)`,
              })),
              `DROP TABLE ${guardTable}`,
            ])
            .pipe(
              Effect.mapError(
                (error) => new D1ExecutionError({ message: adoptFailure(error.message) }),
              ),
            );
          const state = yield* readState(transport, false);
          const diff = yield* diffDatabases(tip.schema, state.live).pipe(
            Effect.mapError((error) => new D1ExecutionError({ message: error.message })),
          );
          if (
            state.lastId !== tip.migration.id ||
            state.sha256 !== (tip.migration.baselineCheckpoint ?? tip.migration.sha256) ||
            diff.changes.length
          ) {
            return yield* fail(
              `Adoption committed, but the live history or schema differs from the replayed prefix${diff.changes.length ? `: ${changedObjects(diff.changes)}` : ""}`,
            );
          }
        }),
      );
    });

  return {
    adopt,
    apply: (target, migrations, desired, verifySchema, checkpoint) =>
      runMigrations("up", target, migrations, desired, verifySchema, checkpoint),
    checkpoint: (target) =>
      withTransport(open, target, (transport) =>
        Effect.map(readState(transport, false), (state) => ({
          id: state.lastId,
          sha256: state.sha256,
        })),
      ),
    dialect: "d1",
    // A proof of concept: the CLI loads it only when the project accepts it (ADR 0040).
    experimental: true,
    extract: (target) =>
      withTransport(open, target, (transport) =>
        Effect.map(readState(transport, false), (state) => {
          const groups = new Map<string, { name: string; statements: string[] }>();
          for (const object of state.objects) {
            const owner = String(object.tbl_name);
            const key = lowercaseAscii(owner);
            const group = groups.get(key) ?? { name: owner, statements: [] };
            group.statements.push(`${String(object.sql)};\n`);
            groups.set(key, group);
          }
          const parts = Array.from(groups.values(), ({ name, statements }) => ({
            name,
            sql: statements.join(""),
          }));
          return { omitted: [], parts };
        }),
      ),
    name: "d1",
    rollback: (target, migrations, desired, verifySchema, checkpoint) =>
      runMigrations("down", target, migrations, desired, verifySchema, checkpoint),
  };
};

/** The executor of `d1-local://` targets (ADR 0016 Decisions 4 and 5). */
export const executor: MigrationExecutor<D1ExecutionError> = makeExecutor(openTarget);
