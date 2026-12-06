// The catalog fingerprint of ADR 0010 Decision 7 ("Live introspection", item 2): the
// INFORMATION_SCHEMA text that the canonical model drops. Relativization follows the dialect's
// native catalog snapshot (`libs/mysql/tests/native/catalog.ts`), copied as runtime code (ADR 0008).
import { Effect } from "effect";

import { compareCodePoints } from "@uncutsql/core/utils";

import type { MysqlSession } from "./connection.ts";
import type { MysqlExecutionError } from "./error.ts";
import { databaseList, historyTables, query } from "./inspect.ts";

/** The name the connection's database takes in a fingerprint. */
export const defaultDatabase = "<default>";

/**
 * Entries such as `check <default>.t.t_chk_1` or `view shop.v`, mapped to the server's text with
 * the connection's database renamed `<default>`. Keys are sorted. Equal schemas applied to
 * different connection databases give equal fingerprints.
 */
export type CatalogFingerprint = { readonly [entry: string]: string };

const text = (value: unknown): string => {
  if (value === null || value === undefined) {
    return "";
  }
  return value instanceof Uint8Array ? new TextDecoder().decode(value) : String(value);
};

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

/** The entries that differ between two fingerprints (added, removed or changed), sorted. */
export const fingerprintDifferences = (
  left: CatalogFingerprint,
  right: CatalogFingerprint,
): readonly string[] =>
  [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter((entry) => left[entry] !== right[entry])
    .toSorted(compareCodePoints);
