// The applied-history table of ADR 0004 ("History table"): `public."__uncutsql_migrations"`, created
// in the first migration transaction after the advisory lock, and validated from `pg_attribute`
// before every read, as the SQLite driver validates `table_xinfo`.
import { Effect } from "effect";

import { decodeDatabaseSchema } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";

import type { CatalogFingerprint } from "./catalog.ts";
import { describeCause, PostgresExecutionError } from "./error.ts";
import { historySchema, historyTable } from "./inspect.ts";

/** The part of a client that history access uses: parameterized queries. */
export interface HistorySession {
  readonly query: (
    sql: string,
    values?: readonly unknown[],
  ) => Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
}

export const historyName = `${historySchema}."${historyTable}"`;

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

/** The canonical model of an empty database: `public` only. */
export const emptySchema: DatabaseSchema = {
  namespaces: [
    { identity: { name: "public" }, name: "public", options: { "postgresql:predefined": true } },
  ],
  tables: [],
};

/** The catalog fingerprint of an empty database. */
export const emptyFingerprint: CatalogFingerprint = {
  columns: [],
  comments: [],
  constraints: [],
  enums: [],
  extensions: [],
  functions: [],
  identitySequences: [],
  indexes: [],
  relations: [],
  schemas: [{ name: "public" }],
  sequences: [],
  triggers: [],
  views: [],
};

/** Fingerprint entries added after 0.1.x, so absent from the history rows it wrote. */
const laterEntries: ReadonlySet<string> = new Set([
  "comments",
  "enums",
  "extensions",
  "functions",
  "sequences",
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

const relationFilter = `n.nspname = '${historySchema}' AND c.relname = '${historyTable}'`;

const validateColumns = (session: HistorySession) =>
  Effect.gen(function* () {
    const rows = yield* query(
      session,
      "Validate applied-history table",
      `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
        a.attnotnull AS "notNull", a.atthasdef AS "hasDefault", a.attidentity AS identity,
        a.attgenerated AS generated,
        EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conrelid = c.oid AND con.contype = 'p'
          AND con.conkey = ARRAY[a.attnum]) AS "primaryKey"
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${relationFilter} AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    );
    if (
      rows.length !== columns.length ||
      rows.some(
        (row, index) =>
          row["name"] !== columns[index]![0] ||
          row["type"] !== columns[index]![1] ||
          row["notNull"] !== true ||
          row["hasDefault"] !== false ||
          row["identity"] !== "" ||
          row["generated"] !== "" ||
          row["primaryKey"] !== (index === 0),
      )
    ) {
      return yield* fail("Unrecognized applied-history table format");
    }
  });

const decodeState = (row: Record<string, unknown>) =>
  Effect.gen(function* () {
    const parsed = yield* Effect.try({
      catch: (cause) =>
        new PostgresExecutionError({
          message: `Decode applied schema snapshot: ${describeCause(cause)}`,
        }),
      try: () => {
        if (typeof row["database_json"] !== "string" || typeof row["catalog_json"] !== "string") {
          throw new Error("Expected snapshot JSON");
        }
        const fingerprint: unknown = JSON.parse(row["catalog_json"]);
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
          throw new Error("Expected a catalog fingerprint");
        }
        return {
          database: JSON.parse(row["database_json"]) as unknown,
          fingerprint: {
            comments: [],
            enums: [],
            extensions: [],
            triggers: [],
            ...fingerprint,
          } as unknown as CatalogFingerprint,
        };
      },
    });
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
    const [object] = yield* query(
      session,
      "Inspect applied history",
      `SELECT c.relkind AS kind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${relationFilter}`,
    );
    if (!object && !initialize) {
      return { lastId: 0, previous: empty, sha256: null, tip: empty };
    }
    if (!object) {
      yield* query(session, "Initialize applied history", historyDdl);
    } else if (object["kind"] !== "r") {
      return yield* fail("The reserved applied-history name is not a table");
    }
    yield* validateColumns(session);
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

/** Records an applied migration with the canonical live model and the catalog fingerprint. */
export const recordMigration = (
  session: HistorySession,
  migration: MigrationSource,
  snapshot: DatabaseSchema,
  fingerprint: CatalogFingerprint,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.asVoid(
    query(
      session,
      "Record applied migration",
      `INSERT INTO ${historyName} (id, sha256, dialect, format_version, database_json,
        catalog_json, server_version_num, applied_at)
      VALUES ($1, $2, 'postgresql', 1, $3, $4, current_setting('server_version_num')::integer,
        now())`,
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
  session: HistorySession,
  id: number,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.asVoid(
    query(session, "Record rolled back migration", `DELETE FROM ${historyName} WHERE id = $1`, [
      id,
    ]),
  );
