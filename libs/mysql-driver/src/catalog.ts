// The catalog fingerprint of ADR 0010 Decision 7 ("Live introspection", item 2): the
// INFORMATION_SCHEMA text that the canonical model drops. Relativization follows the dialect's
// native catalog snapshot (`libs/mysql/tests/native/catalog.ts`), copied as runtime code (ADR 0008).
import { Effect } from "effect";

import { compareCodePoints } from "@uncutsql/core/utils";

import type { MysqlSession } from "./connection.ts";
import type { MysqlExecutionError } from "./error.ts";
import { databaseList, historyTables, query, quoteName, quoteString, text } from "./inspect.ts";

/** The name the connection's database takes in a fingerprint. */
export const defaultDatabase = "<default>";

/**
 * Entries such as `check <default>.t.t_chk_1` or `view shop.v`, mapped to the server's text with
 * the connection's database renamed `<default>`. Keys are sorted. Equal schemas applied to
 * different connection databases give equal fingerprints.
 */
export type CatalogFingerprint = { readonly [entry: string]: string };

/** The fingerprint statements, by entry kind. */
export type FingerprintQuery = "check" | "column" | "expression" | "view";

const fingerprintKinds: readonly FingerprintQuery[] = ["check", "column", "expression", "view"];

/**
 * The fingerprint statements for `databases`, a list of string literals (`'shop', 'audit'`). Each
 * selects `db`, `tbl`, an entry `name` and its `value` (`column` selects `generation`, `dflt` and
 * `extra` instead). The kind prefixes the entry. A kind without a statement has no entries.
 */
export type FingerprintQueries = (
  databases: string,
) => Readonly<Partial<Record<FingerprintQuery, string>>>;

/** MySQL 8.4's fingerprint statements. */
export const mysqlFingerprintQueries: FingerprintQueries = (databases) => {
  const inList = (column: string) => `${column} IN (${databases})`;
  return {
    check: `SELECT t.CONSTRAINT_SCHEMA AS db, t.TABLE_NAME AS tbl, t.CONSTRAINT_NAME AS name,
      c.CHECK_CLAUSE AS value
    FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS t
    JOIN INFORMATION_SCHEMA.CHECK_CONSTRAINTS c
      ON c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME
    WHERE ${inList("t.CONSTRAINT_SCHEMA")} AND t.CONSTRAINT_TYPE = 'CHECK'`,
    column: `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl, COLUMN_NAME AS name,
      GENERATION_EXPRESSION AS generation, COLUMN_DEFAULT AS dflt, EXTRA AS extra
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE ${inList("TABLE_SCHEMA")}
      AND (COLUMN_DEFAULT IS NOT NULL OR EXTRA <> '' OR GENERATION_EXPRESSION <> '')`,
    expression: `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl,
      CONCAT(INDEX_NAME, '#', SEQ_IN_INDEX) AS name, EXPRESSION AS value
    FROM INFORMATION_SCHEMA.STATISTICS
    WHERE ${inList("TABLE_SCHEMA")} AND EXPRESSION IS NOT NULL`,
    view: `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl, NULL AS name, VIEW_DEFINITION AS value
    FROM INFORMATION_SCHEMA.VIEWS WHERE ${inList("TABLE_SCHEMA")}`,
  };
};

/** The statements the replay of `adopt` and `compact` reads besides the introspection and fingerprint ones. */
export interface MysqlReplayQueries {
  /**
   * The `kind` (`table`, `view`, `procedure`, `function` or `event`) and `name` of what the
   * connection's database holds, in that order of kinds.
   */
  readonly contents: () => string;
  /** One row when the server has the database `name`, none otherwise. */
  readonly database: (name: string) => string;
  /** The default `charset` and `coll` of the connection's database. */
  readonly databaseDefaults: () => string;
}

/** MySQL 8.4's replay statements. */
export const mysqlReplayQueries: MysqlReplayQueries = Object.freeze({
  contents: () =>
    `SELECT kind, name FROM (
        SELECT IF(TABLE_TYPE = 'VIEW', 'view', 'table') AS kind, TABLE_NAME AS name
          FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE()
        UNION ALL SELECT LOWER(ROUTINE_TYPE), ROUTINE_NAME
          FROM INFORMATION_SCHEMA.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()
        UNION ALL SELECT 'event', EVENT_NAME
          FROM INFORMATION_SCHEMA.EVENTS WHERE EVENT_SCHEMA = DATABASE()
      ) AS held
      ORDER BY FIELD(kind, 'table', 'view', 'procedure', 'function', 'event'), name`,
  database: (name: string) =>
    `SELECT 1 AS found FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ${quoteString(name)}`,
  databaseDefaults: () =>
    `SELECT DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS coll
      FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = DATABASE()`,
});

/** The statements `extract` reads besides the fingerprint's, which give the definitions. */
export interface ExtractCatalogQueries {
  /**
   * What the model does not hold of the base tables of `databases`, a list of string literals:
   * `kind` (`table comment`, `table options`, `column comment` or `index comment`), `db`,
   * `tbl`, the column's or index's `name` and the `value`.
   */
  readonly attributes: (databases: string) => string;
  /** The `name` of every database of the server. */
  readonly databases: () => string;
  /**
   * What the views of `databases` read: `db`, `view`, `refDb`, `refName` and `kind`
   * (`function`, `table` or `view`, or NULL for a relation the server no longer has).
   */
  readonly viewReadings: (databases: string) => string;
  /** The statement that created a view, in the `Create View` column. */
  readonly viewStatement: (database: string, view: string) => string;
}

/** MySQL 8.4's extract statements. */
export const mysqlExtractCatalogQueries: ExtractCatalogQueries = Object.freeze({
  attributes: (databases: string) => {
    const inList = `TABLE_SCHEMA IN (${databases})`;
    return `SELECT 'table comment' AS kind, TABLE_SCHEMA AS db, TABLE_NAME AS tbl, NULL AS name,
        TABLE_COMMENT AS value
      FROM INFORMATION_SCHEMA.TABLES
      WHERE ${inList} AND TABLE_TYPE = 'BASE TABLE' AND TABLE_COMMENT <> ''
    UNION ALL SELECT 'table options', TABLE_SCHEMA, TABLE_NAME, NULL, CREATE_OPTIONS
      FROM INFORMATION_SCHEMA.TABLES
      WHERE ${inList} AND TABLE_TYPE = 'BASE TABLE' AND CREATE_OPTIONS NOT IN ('', 'partitioned')
    UNION ALL SELECT 'column comment', TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_COMMENT
      FROM INFORMATION_SCHEMA.COLUMNS WHERE ${inList} AND COLUMN_COMMENT <> ''
    UNION ALL SELECT DISTINCT 'index comment', TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, INDEX_COMMENT
      FROM INFORMATION_SCHEMA.STATISTICS WHERE ${inList} AND INDEX_COMMENT <> ''`;
  },
  databases: () =>
    "SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA ORDER BY SCHEMA_NAME",
  viewReadings: (databases: string) =>
    `SELECT u.VIEW_SCHEMA AS db, u.VIEW_NAME AS view,
        COALESCE(t.TABLE_SCHEMA, u.TABLE_SCHEMA) AS refDb,
        COALESCE(t.TABLE_NAME, u.TABLE_NAME) AS refName,
        CASE WHEN t.TABLE_NAME IS NULL THEN NULL WHEN t.TABLE_TYPE = 'BASE TABLE' THEN 'table'
          ELSE 'view' END AS kind
      FROM INFORMATION_SCHEMA.VIEW_TABLE_USAGE u
      LEFT JOIN INFORMATION_SCHEMA.TABLES t
        ON t.TABLE_SCHEMA = u.TABLE_SCHEMA AND t.TABLE_NAME = u.TABLE_NAME
      WHERE u.VIEW_SCHEMA IN (${databases})
    UNION ALL SELECT TABLE_SCHEMA, TABLE_NAME, SPECIFIC_SCHEMA, SPECIFIC_NAME, 'function'
      FROM INFORMATION_SCHEMA.VIEW_ROUTINE_USAGE WHERE TABLE_SCHEMA IN (${databases})`,
  viewStatement: (database: string, view: string) =>
    `SHOW CREATE VIEW ${quoteName(database)}.${quoteName(view)}`,
});

/**
 * Reads the fingerprint of the connection's database and `databases`, as `inspectDatabase` does,
 * without the history tables and without view `DEFINER` and `SECURITY_TYPE` (the canonical model
 * covers `SECURITY_TYPE` and `CHECK_OPTION`, ADR 0021 Decision 5). Requires a session
 * set up by the driver. `queries` replace the statements.
 */
export const catalogFingerprint = (
  session: MysqlSession,
  databases: readonly string[] = [],
  queries: FingerprintQueries = mysqlFingerprintQueries,
): Effect.Effect<CatalogFingerprint, MysqlExecutionError> =>
  Effect.gen(function* () {
    const [current] = yield* query(session, "SELECT DATABASE() AS db", "Read DATABASE()");
    const database = text(current?.["db"]);
    // Replaces every occurrence of the connection's database name with `<default>`.
    const relative = (value: string): string =>
      database === "" ? value : value.replaceAll(database, defaultDatabase);
    const sql = queries(databaseList([...new Set([database, ...databases])]));
    const entries: [string, string][] = [];
    for (const kind of fingerprintKinds) {
      const statement = sql[kind];
      if (statement === undefined) {
        continue;
      }
      for (const row of yield* query(
        session,
        statement,
        `Read the catalog fingerprint (${kind})`,
      )) {
        const db = text(row["db"]);
        const table = text(row["tbl"]);
        if (db === database && historyTables.includes(table)) {
          continue;
        }
        const owner = `${db === database ? defaultDatabase : db}.${table}`;
        if (kind === "column") {
          const name = `${owner}.${text(row["name"])}`;
          const generation = text(row["generation"]);
          if (generation !== "") {
            entries.push([`generated ${name}`, relative(generation)]);
          }
          if (row["dflt"] !== null || text(row["extra"]) !== "") {
            entries.push([
              `default ${name}`,
              relative(
                JSON.stringify([
                  row["dflt"] === null ? null : text(row["dflt"]),
                  text(row["extra"]),
                ]),
              ),
            ]);
          }
        } else {
          const name = row["name"] === null ? owner : `${owner}.${text(row["name"])}`;
          entries.push([`${kind} ${name}`, relative(text(row["value"]))]);
        }
      }
    }
    return Object.fromEntries(
      entries.toSorted(([left], [right]) => compareCodePoints(left, right)),
    );
  });

/** One line per catalog entry of `actual` that differs from the `expected` state. */
export const differenceLines = (
  actual: CatalogFingerprint,
  expected: CatalogFingerprint,
): readonly string[] =>
  fingerprintDifferences(actual, expected).map((entry) => {
    const kind =
      actual[entry] === undefined
        ? "missing"
        : expected[entry] === undefined
          ? "unexpected"
          : "changed";
    return `  ${kind} ${entry.replace(`${defaultDatabase}.`, "")}`;
  });

/** The entries that differ between two fingerprints (added, removed or changed), sorted. */
export const fingerprintDifferences = (
  left: CatalogFingerprint,
  right: CatalogFingerprint,
): readonly string[] =>
  [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter((entry) => left[entry] !== right[entry])
    .toSorted(compareCodePoints);
