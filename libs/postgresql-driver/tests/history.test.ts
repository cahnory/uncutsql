import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";

import { catalogFingerprint } from "../src/catalog.ts";
import type { PostgresSession } from "../src/connection.ts";
import { emptyFingerprint, emptySchema, readHistory, recordMigration } from "../src/history.ts";
import type { HistorySession } from "../src/history.ts";
import { wholeObjects } from "./whole-scope.ts";

/** The `pg_attribute` rows of a well-formed history table. */
const historyColumns = [
  ["id", "integer"],
  ["sha256", "text"],
  ["dialect", "text"],
  ["format_version", "integer"],
  ["database_json", "text"],
  ["catalog_json", "text"],
  ["server_version_num", "integer"],
  ["applied_at", "timestamp with time zone"],
].map(([name, type], index) => ({
  attgenerated: "",
  generated: "",
  hasDefault: false,
  identity: "",
  name,
  notNull: true,
  primaryKey: index === 0,
  type,
}));

/** A history table holding one row with `fingerprint`. */
const history = (fingerprint: object): HistorySession => ({
  query: async (sql) => {
    if (sql.includes("c.relkind AS kind")) {
      return { rows: [{ kind: "r" }] };
    }
    if (sql.includes("FROM pg_attribute")) {
      return { rows: historyColumns };
    }
    return {
      rows: [
        {
          catalog_json: JSON.stringify(fingerprint),
          database_json: JSON.stringify(emptySchema),
          dialect: "postgresql",
          format_version: 1,
          id: 1,
          server_version_num: 180007,
          sha256: "0".repeat(64),
        },
      ],
    };
  },
});

test("a history row written before the fingerprint had enums decodes them as empty", async () => {
  const { enums, ...older } = emptyFingerprint;
  assert.deepEqual(enums, []);
  const { tip } = await Effect.runPromise(readHistory(history(older), false, false));
  assert.deepEqual(tip.fingerprint, emptyFingerprint);
});

test("a history row written before the fingerprint had comments decodes them as empty", async () => {
  const { comments, ...older } = emptyFingerprint;
  assert.deepEqual(comments, []);
  const { tip } = await Effect.runPromise(readHistory(history(older), false, false));
  assert.deepEqual(tip.fingerprint, emptyFingerprint);
});

test("a history row takes the baseline checkpoint and the given server version", async () => {
  let values: readonly unknown[] | undefined;
  const session: HistorySession = {
    query: async (_, given) => {
      values = given;
      return { rows: [] };
    },
  };
  const migration = migrationSource({
    baselineCheckpoint: "b".repeat(64),
    down: { reason: "Compacted baseline." },
    id: 3,
    up: "SELECT 1;",
  });
  await Effect.runPromise(
    recordMigration(session, migration, emptySchema, emptyFingerprint, 180099),
  );
  assert.deepEqual(values, [
    3,
    "b".repeat(64),
    JSON.stringify(emptySchema),
    JSON.stringify(emptyFingerprint),
    180099,
  ]);
});

test("the fingerprint has the entries of the empty one, with one row per enum", async () => {
  const row = { labels: '["a", "b"]', name: "status", schema: "public" };
  const queries: string[] = [];
  let searchPath = "public";
  const session = {
    query: async (sql: string) => {
      if (sql.includes("set_config")) {
        searchPath = sql.includes("pg_catalog") ? "pg_catalog" : "public";
      }
      if (sql.includes("current_setting") || sql.includes("set_config")) {
        return { rows: [{ value: searchPath }] };
      }
      queries.push(sql);
      return { rows: sql.includes("pg_enum") ? [row] : [] };
    },
  } as unknown as PostgresSession;
  const fingerprint = await Effect.runPromise(
    catalogFingerprint(session, wholeObjects(["public"])),
  );
  assert.deepEqual(Object.keys(fingerprint).toSorted(), Object.keys(emptyFingerprint).toSorted());
  assert.deepEqual(fingerprint.enums, [row]);
  const [query] = queries.filter((sql) => sql.includes("pg_enum"));
  assert.match(query!, /ORDER BY e\.enumsortorder/);
  assert.match(query!, /LEFT JOIN pg_enum/);
});
