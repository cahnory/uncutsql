// The applied-history table of ADR 0014 Decision 7 ("History table"): `main."__uncutsql_migrations"`,
// created in the first migration's transaction and validated from `duckdb_columns()` before every
// read, as the SQLite driver validates `table_xinfo`. Internal pieces here use `@duckdb/node-api`
// types; the entry point exports none of them.
import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import { Effect } from "effect";

import { decodeDatabaseSchema } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";

import { historyTable } from "./catalog.ts";
import type { CatalogFingerprint } from "./catalog.ts";
import { describeCause, DuckdbExecutionError } from "./error.ts";

/** The statements the driver sends, with an optional observer (tests record them). */
export interface Session {
  readonly connection: DuckDBConnection;
  readonly trace?: (sql: string) => void;
}

/** Sends `sql` and returns its rows with JSON-safe values; fails with `label` and the cause. */
export const query = (
  session: Session,
  label: string,
  sql: string,
  values?: readonly DuckDBValue[],
): Effect.Effect<readonly Record<string, unknown>[], DuckdbExecutionError> =>
  Effect.tryPromise({
    catch: (cause) => new DuckdbExecutionError({ message: `${label}: ${describeCause(cause)}` }),
    try: async () => {
      session.trace?.(sql);
      return (
        await session.connection.runAndReadAll(sql, values === undefined ? undefined : [...values])
      ).getRowObjectsJson();
    },
  });

export const historyName = `main."${historyTable}"`;

/** The exact DDL of ADR 0014 Decision 7. */
export const historyDdl = `CREATE TABLE ${historyName} (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  sha256 VARCHAR NOT NULL,
  dialect VARCHAR NOT NULL,
  format_version INTEGER NOT NULL,
  database_json VARCHAR NOT NULL,
  catalog_json VARCHAR NOT NULL,
  engine_version VARCHAR NOT NULL,
  applied_at TIMESTAMP WITH TIME ZONE NOT NULL
)`;

const columns: readonly (readonly [string, string])[] = [
  ["id", "INTEGER"],
  ["sha256", "VARCHAR"],
  ["dialect", "VARCHAR"],
  ["format_version", "INTEGER"],
  ["database_json", "VARCHAR"],
  ["catalog_json", "VARCHAR"],
  ["engine_version", "VARCHAR"],
  ["applied_at", "TIMESTAMP WITH TIME ZONE"],
];

/** The canonical model of an empty database: `main` only. */
const emptySchema: DatabaseSchema = {
  namespaces: [
    { identity: { name: "main" }, name: "main", options: { "duckdb:predefined": true } },
  ],
  tables: [],
};

/** The catalog fingerprint of an empty database. */
const emptyFingerprint: CatalogFingerprint = {
  columns: [],
  constraints: [],
  indexes: [],
  schemas: [],
  tables: [],
  views: [],
};

/** A recorded state: the canonical live model and the catalog fingerprint. */
export interface HistoryState {
  /** The `version()` that recorded the state, undefined for the empty database. */
  readonly engineVersion: string | undefined;
  readonly fingerprint: CatalogFingerprint;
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
  engineVersion: undefined,
  fingerprint: emptyFingerprint,
  snapshot: emptySchema,
};

/** The history of a database without the table. */
export const emptyHistory: History = { lastId: 0, previous: empty, sha256: null, tip: empty };

const fail = (message: string) => Effect.fail(new DuckdbExecutionError({ message }));

const mismatch = () =>
  fail(
    "Applied migration history is not a matching prefix of the supplied files (ID, checksum, dialect or version mismatch)",
  );

const inMain = `database_name = current_database() AND schema_name = 'main'`;

/** Whether the history table exists; fails when the reserved name is another object. */
const historyExists = (session: Session) =>
  Effect.gen(function* () {
    const [found] = yield* query(
      session,
      "Inspect applied history",
      `SELECT 'table' AS kind FROM duckdb_tables() WHERE ${inMain} AND table_name = '${historyTable}'
       UNION ALL
       SELECT 'view' FROM duckdb_views() WHERE ${inMain} AND view_name = '${historyTable}'`,
    );
    if (found !== undefined && found["kind"] !== "table") {
      return yield* fail("The reserved applied-history name is not a table");
    }
    return found !== undefined;
  });

const validateColumns = (session: Session) =>
  Effect.gen(function* () {
    const rows = yield* query(
      session,
      "Validate applied-history table",
      `SELECT column_name AS name, data_type AS type, is_nullable AS nullable,
         column_default AS "default", is_generated AS generated
       FROM duckdb_columns() WHERE ${inMain} AND table_name = '${historyTable}'
       ORDER BY column_index`,
    );
    const [key] = yield* query(
      session,
      "Validate applied-history table",
      `SELECT count(*)::INTEGER AS count FROM duckdb_constraints()
       WHERE ${inMain} AND table_name = '${historyTable}' AND constraint_type = 'PRIMARY KEY'
         AND constraint_column_names = ['id']`,
    );
    if (
      key?.["count"] !== 1 ||
      rows.length !== columns.length ||
      rows.some(
        (row, index) =>
          row["name"] !== columns[index]![0] ||
          row["type"] !== columns[index]![1] ||
          row["nullable"] !== false ||
          row["default"] !== null ||
          row["generated"] !== false,
      )
    ) {
      return yield* fail("Unrecognized applied-history table format");
    }
  });

const decodeState = (row: Record<string, unknown>) =>
  Effect.gen(function* () {
    const decodeFailure = (reason: string) =>
      new DuckdbExecutionError({ message: `Decode applied schema snapshot: ${reason}` });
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
      Object.keys(emptyFingerprint).some(
        (key) => !Array.isArray((fingerprint as Record<string, unknown>)[key]),
      )
    ) {
      return yield* decodeFailure("Expected a catalog fingerprint");
    }
    const parsed = {
      database: yield* parse(databaseJson),
      fingerprint: fingerprint as CatalogFingerprint,
    };
    const snapshot = yield* decodeDatabaseSchema(parsed.database).pipe(
      Effect.mapError((error) => new DuckdbExecutionError({ message: error.message })),
    );
    return {
      engineVersion: String(row["engine_version"]),
      fingerprint: parsed.fingerprint,
      snapshot,
    } satisfies HistoryState;
  });

/**
 * Reads the latest history row, or the latest two with `down`. Without the table, `initialize`
 * creates it (inside the caller's transaction); otherwise the history is empty. The columns, IDs,
 * checksums, dialect and format version are validated.
 */
export const readHistory = (
  session: Session,
  down: boolean,
  initialize: boolean,
): Effect.Effect<History, DuckdbExecutionError> =>
  Effect.gen(function* () {
    const exists = yield* historyExists(session);
    if (!exists && !initialize) {
      return emptyHistory;
    }
    if (!exists) {
      yield* query(session, "Initialize applied history", historyDdl);
    }
    yield* validateColumns(session);
    const rows = (yield* query(
      session,
      "Read applied history",
      `SELECT id, sha256, dialect, format_version, database_json, catalog_json, engine_version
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
          row["dialect"] !== "duckdb" ||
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

/** Records an applied migration with the canonical live model and the catalog fingerprint. */
export const recordMigration = (
  session: Session,
  migration: MigrationSource,
  snapshot: DatabaseSchema,
  fingerprint: CatalogFingerprint,
): Effect.Effect<void, DuckdbExecutionError> =>
  Effect.asVoid(
    query(
      session,
      "Record applied migration",
      `INSERT INTO ${historyName} (id, sha256, dialect, format_version, database_json,
         catalog_json, engine_version, applied_at)
       VALUES ($1::INTEGER, $2, 'duckdb', 1, $3, $4, version(), now())`,
      [
        migration.id,
        migration.baselineCheckpoint ?? migration.sha256,
        JSON.stringify(snapshot),
        JSON.stringify(fingerprint),
      ],
    ),
  );

/** Removes a rolled-back migration's row. */
export const forgetMigration = (
  session: Session,
  id: number,
): Effect.Effect<void, DuckdbExecutionError> =>
  Effect.asVoid(
    query(session, "Record rolled back migration", `DELETE FROM ${historyName} WHERE id = $1`, [
      id,
    ]),
  );
