// The applied-history table of ADR 0004 ("History table"): `public."__uncutsql_migrations"`, created
// in the first migration transaction after the advisory lock, and validated from `pg_attribute`
// before every read, as the SQLite driver validates `table_xinfo`. The progress table of ADR 0030
// Decision 5 is validated the same way.
import { Effect } from "effect";

import { decodeDatabaseSchema } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";

import type { CatalogFingerprint } from "./catalog.ts";
import { describeCause, PostgresExecutionError } from "./error.ts";
import { historySchema, historyTable, progressTable } from "./inspect.ts";
import type { ProgressState } from "./progress.ts";

/** The part of a client that history access uses: parameterized queries. */
export interface HistorySession {
  readonly query: (
    sql: string,
    values?: readonly unknown[],
  ) => Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
}

const historyName = `${historySchema}."${historyTable}"`;

const historyDdl = `CREATE TABLE ${historyName} (
  id integer CONSTRAINT "${historyTable}_pkey" PRIMARY KEY CHECK (id > 0),
  sha256 text NOT NULL,
  dialect text NOT NULL,
  format_version integer NOT NULL,
  database_json text NOT NULL,
  catalog_json text NOT NULL,
  server_version_num integer NOT NULL,
  applied_at timestamptz NOT NULL
)`;

const columns: readonly (readonly [string, string])[] = [
  ["id", "integer"],
  ["sha256", "text"],
  ["dialect", "text"],
  ["format_version", "integer"],
  ["database_json", "text"],
  ["catalog_json", "text"],
  ["server_version_num", "integer"],
  ["applied_at", "timestamp with time zone"],
];

/** The canonical model of an empty database: `public` and the default `plpgsql` (ADR 0061 Decision 13.4). */
export const emptySchema: DatabaseSchema = {
  extensions: [{ name: "plpgsql" }],
  namespaces: [
    { identity: { name: "public" }, name: "public", options: { "postgresql:predefined": true } },
  ],
  tables: [],
};

/** The catalog fingerprint of an empty database. */
export const emptyFingerprint: CatalogFingerprint = {
  accessMethods: [],
  casts: [],
  columns: [],
  comments: [],
  constraints: [],
  conversions: [],
  defaultPrivileges: [],
  enums: [],
  // `plpgsql` is installed in every database, at version 1.0 on every supported server.
  extensions: [{ name: "plpgsql", schema: "pg_catalog", version: "1.0" }],
  foreignData: [],
  foreignTables: [],
  functions: [],
  identitySequences: [],
  indexes: [],
  languages: [],
  operatorFamilies: [],
  operators: [],
  owners: [],
  privileges: [],
  publicationMembers: [],
  publications: [],
  relations: [],
  schemas: [{ name: "public", role: null }],
  securityLabels: [],
  sequences: [],
  statistics: [],
  subscriptions: [],
  textSearch: [],
  transforms: [],
  triggers: [],
  views: [],
};

/** Fingerprint entries added after 0.1.x, so absent from the history rows it wrote. */
const laterEntries: ReadonlySet<string> = new Set([
  "accessMethods",
  "casts",
  "comments",
  "conversions",
  "defaultPrivileges",
  "enums",
  "extensions",
  "foreignData",
  "foreignTables",
  "functions",
  "languages",
  "operatorFamilies",
  "operators",
  "owners",
  "privileges",
  "publicationMembers",
  "publications",
  "securityLabels",
  "sequences",
  "statistics",
  "subscriptions",
  "textSearch",
  "transforms",
  "triggers",
]);

/** A recorded state: the canonical live model and the catalog fingerprint. */
export interface HistoryState {
  readonly fingerprint: CatalogFingerprint;
  /** The server that recorded the state, undefined for the empty database. */
  readonly serverVersionNum: number | undefined;
  readonly snapshot: DatabaseSchema;
}

export interface History {
  readonly lastId: number;
  /** The state before the latest row (read for rollback only). */
  readonly previous: HistoryState;
  readonly sha256: string | null;
  readonly tip: HistoryState;
}

const empty: HistoryState = {
  fingerprint: emptyFingerprint,
  serverVersionNum: undefined,
  snapshot: emptySchema,
};

export const query = (
  session: HistorySession,
  label: string,
  sql: string,
  values?: readonly unknown[],
): Effect.Effect<readonly Record<string, unknown>[], PostgresExecutionError> =>
  Effect.tryPromise({
    catch: (cause) => new PostgresExecutionError({ message: `${label}: ${describeCause(cause)}` }),
    try: async () => (await session.query(sql, values)).rows,
  });

const fail = (message: string) => Effect.fail(new PostgresExecutionError({ message }));

const mismatch = () =>
  fail(
    "Applied migration history is not a matching prefix of the supplied files (ID, checksum, dialect or version mismatch)",
  );

const relationFilter = (table: string) =>
  `n.nspname = '${historySchema}' AND c.relname = '${table}'`;

/** Validates the columns of a driver table; every column but `nullable` ones is NOT NULL. */
const validateColumns = (
  session: HistorySession,
  table: string,
  expected: readonly (readonly [string, string])[],
  label: string,
  nullable: ReadonlySet<string> = new Set(),
) =>
  Effect.gen(function* () {
    const rows = yield* query(
      session,
      `Validate ${label} table`,
      `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
        a.attnotnull AS "notNull", a.atthasdef AS "hasDefault", a.attidentity AS identity,
        a.attgenerated AS generated,
        EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conrelid = c.oid AND con.contype = 'p'
          AND con.conkey = ARRAY[a.attnum]) AS "primaryKey"
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${relationFilter(table)} AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    );
    if (
      rows.length !== expected.length ||
      rows.some(
        (row, index) =>
          row["name"] !== expected[index]![0] ||
          row["type"] !== expected[index]![1] ||
          row["notNull"] !== !nullable.has(expected[index]![0]) ||
          row["hasDefault"] !== false ||
          row["identity"] !== "" ||
          row["generated"] !== "" ||
          row["primaryKey"] !== (index === 0),
      )
    ) {
      return yield* fail(`Unrecognized ${label} table format`);
    }
  });

/** The kind of the relation `table` of `historySchema`, or undefined without one. */
const relationKind = (session: HistorySession, label: string, table: string) =>
  Effect.map(
    query(
      session,
      label,
      `SELECT c.relkind AS kind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${relationFilter(table)}`,
    ),
    ([row]) => (row === undefined ? undefined : String(row["kind"])),
  );

const decodeState = (row: Record<string, unknown>) =>
  Effect.gen(function* () {
    const decodeFailure = (reason: string) =>
      new PostgresExecutionError({ message: `Decode applied schema snapshot: ${reason}` });
    const parse = (json: string) =>
      Effect.try({
        catch: (cause) => decodeFailure(describeCause(cause)),
        try: (): unknown => JSON.parse(json),
      });
    const databaseJson = row["database_json"];
    const catalogJson = row["catalog_json"];
    if (typeof databaseJson !== "string" || typeof catalogJson !== "string") {
      return yield* decodeFailure("Expected snapshot JSON");
    }
    const fingerprint = yield* parse(catalogJson);
    if (
      typeof fingerprint !== "object" ||
      fingerprint === null ||
      Object.keys(emptyFingerprint).some((key) => {
        const entry = (fingerprint as Record<string, unknown>)[key];
        // Rows written before an entry existed lack it. A missing `functions` or `sequences`
        // is then drift; a missing `comments`, `enums`, `extensions` or `triggers` decodes
        // as empty (ADR 0026 Decision 6, ADR 0027 Decision 5, ADR 0028 Decision 5,
        // ADR 0029 Decision 4).
        return !(Array.isArray(entry) || (laterEntries.has(key) && entry === undefined));
      })
    ) {
      return yield* decodeFailure("Expected a catalog fingerprint");
    }
    const parsed = {
      database: yield* parse(databaseJson),
      fingerprint: {
        accessMethods: [],
        casts: [],
        comments: [],
        conversions: [],
        defaultPrivileges: [],
        enums: [],
        extensions: [],
        foreignData: [],
        foreignTables: [],
        languages: [],
        operatorFamilies: [],
        operators: [],
        owners: [],
        privileges: [],
        publications: [],
        statistics: [],
        subscriptions: [],
        textSearch: [],
        transforms: [],
        triggers: [],
        ...fingerprint,
      } as unknown as CatalogFingerprint,
    };
    const snapshot = yield* decodeDatabaseSchema(parsed.database).pipe(
      Effect.mapError((error) => new PostgresExecutionError({ message: error.message })),
    );
    return {
      fingerprint: parsed.fingerprint,
      serverVersionNum: Number(row["server_version_num"]),
      snapshot,
    } satisfies HistoryState;
  });

/**
 * Reads the latest history row, or the latest two with `down`. Without the table, `initialize`
 * creates it (under the advisory lock); otherwise the history is empty. The columns, IDs,
 * checksums, dialect and format version are validated.
 */
export const readHistory = (
  session: HistorySession,
  down: boolean,
  initialize: boolean,
): Effect.Effect<History, PostgresExecutionError> =>
  Effect.gen(function* () {
    const kind = yield* relationKind(session, "Inspect applied history", historyTable);
    if (kind === undefined && !initialize) {
      return { lastId: 0, previous: empty, sha256: null, tip: empty };
    }
    if (kind === undefined) {
      yield* query(session, "Initialize applied history", historyDdl);
    } else if (kind !== "r") {
      return yield* fail("The reserved applied-history name is not a table");
    }
    yield* validateColumns(session, historyTable, columns, "applied-history");
    const rows = (yield* query(
      session,
      "Read applied history",
      `SELECT id, sha256, dialect, format_version, database_json, catalog_json, server_version_num
      FROM ${historyName} ORDER BY id DESC LIMIT ${down ? 2 : 1}`,
    )).toReversed();
    if (
      rows.some((row, index) => {
        const id = row["id"];
        return (
          typeof id !== "number" ||
          !Number.isSafeInteger(id) ||
          id < 1 ||
          (down && index === 0 && rows.length === 1 && id !== 1) ||
          (index > 0 && rows[index - 1]?.["id"] !== id - 1) ||
          typeof row["sha256"] !== "string" ||
          !/^[0-9a-f]{64}$/.test(row["sha256"]) ||
          row["dialect"] !== "postgresql" ||
          row["format_version"] !== 1
        );
      })
    ) {
      return yield* mismatch();
    }
    let tip = empty;
    let previous = empty;
    for (const row of rows) {
      previous = tip;
      tip = yield* decodeState(row);
    }
    const last = rows.at(-1);
    return {
      lastId: Number(last?.["id"] ?? 0),
      previous,
      sha256: last ? String(last["sha256"]) : null,
      tip,
    };
  });

/** The `server_version_num` of the server `session` is connected to. */
export const readServerVersionNum = (
  session: HistorySession,
): Effect.Effect<number, PostgresExecutionError> =>
  Effect.map(
    query(
      session,
      "Read server_version_num",
      "SELECT current_setting('server_version_num')::integer AS version",
    ),
    ([row]) => Number(row?.["version"]),
  );

/**
 * Refuses a database that already has the history table or the progress table, as a relation of
 * any kind (ADR 0032 Decisions 3 and 6).
 */
export const checkUntracked = (
  session: HistorySession,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.gen(function* () {
    for (const [table, held] of [
      [historyTable, "UncutSQL migration history"],
      [progressTable, "an unfinished migration"],
    ] as const) {
      if ((yield* relationKind(session, "Inspect applied history", table)) !== undefined) {
        return yield* fail(`Database already has ${held} (${table}); run apply instead of adopt`);
      }
    }
  });

/**
 * Records an applied migration with the canonical model, the catalog fingerprint and the
 * `server_version_num` of the server they were read on.
 */
export const recordMigration = (
  session: HistorySession,
  migration: MigrationSource,
  snapshot: DatabaseSchema,
  fingerprint: CatalogFingerprint,
  serverVersionNum: number,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.asVoid(
    query(
      session,
      "Record applied migration",
      `INSERT INTO ${historyName} (id, sha256, dialect, format_version, database_json,
        catalog_json, server_version_num, applied_at)
      VALUES ($1, $2, 'postgresql', 1, $3, $4, $5, now())`,
      [
        migration.id,
        migration.baselineCheckpoint ?? migration.sha256,
        JSON.stringify(snapshot),
        JSON.stringify(fingerprint),
        serverVersionNum,
      ],
    ),
  );

// The progress table of ADR 0030 Decision 5: created in the transaction of the first migration
// that has steps, then kept, empty. It holds at most one row: an unfinished migration.

const progressName = `${historySchema}."${progressTable}"`;

const progressDdl = `CREATE TABLE ${progressName} (
  id integer CONSTRAINT "${progressTable}_pkey" PRIMARY KEY CHECK (id > 0),
  sha256 text NOT NULL,
  direction text NOT NULL,
  steps_total integer NOT NULL,
  steps_done integer NOT NULL,
  database_json text NOT NULL,
  catalog_json text NOT NULL,
  last_error text,
  updated_at timestamptz NOT NULL
)`;

const progressColumns: readonly (readonly [string, string])[] = [
  ["id", "integer"],
  ["sha256", "text"],
  ["direction", "text"],
  ["steps_total", "integer"],
  ["steps_done", "integer"],
  ["database_json", "text"],
  ["catalog_json", "text"],
  ["last_error", "text"],
  ["updated_at", "timestamp with time zone"],
];

/** The progress row of an unfinished migration. */
export interface Progress {
  readonly direction: "down" | "up";
  readonly id: number;
  readonly lastError: string | null;
  readonly sha256: string;
  /** The state inspected at the commit of the migration's transaction. */
  readonly state: ProgressState;
  readonly stepsDone: number;
  readonly stepsTotal: number;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * The progress row, if any. The table, when it exists, is validated first; its absence means no
 * migration ever had steps.
 */
export const readProgress = (
  session: HistorySession,
): Effect.Effect<Progress | undefined, PostgresExecutionError> =>
  Effect.gen(function* () {
    const kind = yield* relationKind(session, "Inspect migration progress", progressTable);
    if (kind === undefined) {
      return undefined;
    }
    if (kind !== "r") {
      return yield* fail("The reserved migration-progress name is not a table");
    }
    yield* validateColumns(
      session,
      progressTable,
      progressColumns,
      "migration-progress",
      new Set(["last_error"]),
    );
    const rows = yield* query(
      session,
      "Read migration progress",
      `SELECT id, sha256, direction, steps_total, steps_done, database_json, catalog_json,
        last_error
      FROM ${progressName} ORDER BY id`,
    );
    if (rows.length > 1) {
      return yield* fail("The migration-progress table holds more than one row");
    }
    const [row] = rows;
    if (row === undefined) {
      return undefined;
    }
    const { direction, id, sha256 } = row;
    const done = row["steps_done"];
    const total = row["steps_total"];
    if (
      !isCount(id) ||
      id < 1 ||
      typeof sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(sha256) ||
      (direction !== "up" && direction !== "down") ||
      !isCount(total) ||
      total < 1 ||
      !isCount(done) ||
      done > total
    ) {
      return yield* fail("Unrecognized migration-progress row");
    }
    const { fingerprint, snapshot } = yield* decodeState(row);
    return {
      direction,
      id,
      lastError: typeof row["last_error"] === "string" ? row["last_error"] : null,
      sha256,
      state: { fingerprint, snapshot },
      stepsDone: done,
      stepsTotal: total,
    } satisfies Progress;
  });

/**
 * Inserts the progress row of `migration` at `steps_done = 0` with the state inspected in the
 * migration's transaction, creating the table on first use. {@link readProgress} has run in the
 * same transaction, so a relation of that name is a valid table.
 */
export const startProgress = (
  session: HistorySession,
  migration: MigrationSource,
  direction: "down" | "up",
  total: number,
  state: ProgressState,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.gen(function* () {
    if ((yield* relationKind(session, "Inspect migration progress", progressTable)) === undefined) {
      yield* query(session, "Initialize migration progress", progressDdl);
    }
    yield* query(
      session,
      "Record migration progress",
      `INSERT INTO ${progressName} (id, sha256, direction, steps_total, steps_done, database_json,
        catalog_json, updated_at)
      VALUES ($1, $2, $3, $4, 0, $5, $6, now())`,
      [
        migration.id,
        migration.sha256,
        direction,
        total,
        JSON.stringify(state.snapshot),
        JSON.stringify(state.fingerprint),
      ],
    );
  });

/** Moves the progress row to `done` steps; autocommitted outside a transaction. */
export const updateProgress = (
  session: HistorySession,
  id: number,
  done: number,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.asVoid(
    query(
      session,
      "Record migration progress",
      `UPDATE ${progressName} SET steps_done = $2, updated_at = now() WHERE id = $1`,
      [id, done],
    ),
  );

/** Records the error that stopped the migration in its progress row. */
export const recordProgressError = (
  session: HistorySession,
  id: number,
  message: string,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.asVoid(
    query(
      session,
      "Record migration progress",
      `UPDATE ${progressName} SET last_error = $2, updated_at = now() WHERE id = $1`,
      [id, message],
    ),
  );

/** Deletes the progress row of a completed migration, in its completion transaction. */
export const deleteProgress = (
  session: HistorySession,
  id: number,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.asVoid(
    query(session, "Complete migration progress", `DELETE FROM ${progressName} WHERE id = $1`, [
      id,
    ]),
  );

/** Removes a rolled-back migration's row. */
export const forgetMigration = (
  session: HistorySession,
  id: number,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.asVoid(
    query(session, "Record rolled back migration", `DELETE FROM ${historyName} WHERE id = $1`, [
      id,
    ]),
  );
