// `WITH` (ADR 0054 Decision 4.1): PostgreSQL runs what the replay accepts and refuses the
// recursion the replay refuses, with the same words. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const tables = `CREATE TABLE t (a integer PRIMARY KEY, b integer);
CREATE TABLE u (a integer, d integer);`;

const recursive = (body: string, tail = "") =>
  `WITH RECURSIVE r (n) AS (${body}) ${tail}SELECT n FROM r`;
const tree = (tail: string) => recursive("SELECT 1 UNION ALL SELECT n FROM r", `${tail} `);

/** What both run. */
const accepted: readonly string[] = [
  "WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 3 AND s IS NOT NULL) SEARCH DEPTH FIRST BY n SET s SELECT n FROM r",
  "WITH w AS NOT MATERIALIZED (VALUES (1)), v AS MATERIALIZED (SELECT column1 FROM w) SELECT * FROM v",
  recursive("SELECT 1 UNION SELECT r.n + 1 FROM r WHERE r.n < 3"),
  recursive("SELECT 1 UNION ALL SELECT n FROM r WHERE FALSE INTERSECT SELECT 1"),
  "WITH RECURSIVE x AS (SELECT * FROM y), y AS (SELECT a FROM u) SELECT a FROM x",
  "WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n FROM r WHERE FALSE) SEARCH DEPTH FIRST BY n SET s CYCLE n SET m USING p SELECT s, m, p, n FROM r ORDER BY s",
  "WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n FROM r WHERE FALSE) SEARCH BREADTH FIRST BY n SET s CYCLE n SET m TO 'y' DEFAULT 'n' USING p SELECT * FROM r",
  "WITH w AS (SELECT a FROM u) INSERT INTO t (a) SELECT a FROM w RETURNING (SELECT count(*) FROM w)",
  "WITH w AS (SELECT a, d FROM u) UPDATE t SET b = w.d FROM w WHERE t.a = w.a",
  "WITH RECURSIVE r (n) AS (SELECT 1) DELETE FROM t WHERE a IN (SELECT n FROM r)",
  "WITH w AS (SELECT a FROM u) MERGE INTO t USING w ON t.a = w.a WHEN MATCHED THEN DELETE",
];

const refused: readonly string[] = [
  recursive("SELECT n FROM r UNION SELECT 1"),
  recursive("SELECT n FROM r"),
  recursive("SELECT 1 UNION ALL SELECT n FROM r ORDER BY 1"),
  recursive("SELECT 1 UNION ALL SELECT n FROM r LIMIT 1"),
  recursive("SELECT 1 UNION ALL (SELECT x.n FROM r AS x, r AS y)"),
  recursive("SELECT 1 UNION ALL SELECT (SELECT n FROM r) FROM u"),
  recursive("SELECT 1 UNION ALL SELECT r.n FROM u LEFT JOIN r ON TRUE"),
  recursive("SELECT 1 UNION ALL SELECT max(n) FROM r"),
  recursive("SELECT 1 UNION ALL (SELECT 1 EXCEPT SELECT n FROM r)"),
  "WITH RECURSIVE x AS (SELECT 1 FROM y), y AS (SELECT 1 FROM x) SELECT 1",
  "WITH w AS (SELECT 1 AS n) SEARCH DEPTH FIRST BY n SET s SELECT 1",
  tree("SEARCH DEPTH FIRST BY zz SET s"),
  tree("SEARCH DEPTH FIRST BY n, n SET s"),
  // The main query reads no column, whose name would then be ambiguous too.
  ...[
    "SEARCH DEPTH FIRST BY n SET n",
    "CYCLE n SET m USING m",
    "SEARCH DEPTH FIRST BY n SET m CYCLE n SET m USING p",
  ].map(
    (clause) =>
      `WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT 1 FROM r) ${clause} SELECT 1 FROM r`,
  ),
  "WITH w AS (SELECT a FROM w) DELETE FROM t",
];

const replay = (sql: string) =>
  Effect.flatMap(dialect.parse(`${tables}\n${sql};`), (ast) => dialect.toDatabaseSchema(ast));

export const withTests = (native: Native, server: NativeServer): void => {
  native("WITH forms and recursion refusals match PostgreSQL", () =>
    server.withDatabase(async (client) => {
      await client.query(tables);
      for (const sql of accepted) {
        await client.query(sql);
        await Effect.runPromise(replay(sql));
      }
      for (const sql of refused) {
        const { message } = (await client.query(sql).then(
          () => assert.fail(`${sql} was accepted`),
          (error: unknown) => error,
        )) as Error;
        const error = (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;
        // A missing relation is worded as for any statement.
        const expected = message.startsWith("relation ") ? "relation public.w" : message;
        assert.ok(
          error.diagnostics[0]!.message.includes(expected),
          `${sql}: ${error.message} / ${message}`,
        );
      }
      const merge =
        "WITH RECURSIVE w AS (SELECT 1) MERGE INTO t USING w ON TRUE WHEN MATCHED THEN DELETE";
      const { message } = (await client.query(merge).then(
        () => assert.fail("MERGE was accepted"),
        (error: unknown) => error,
      )) as Error;
      const error = await Effect.runPromise(Effect.flip(dialect.parse(merge)));
      assert.ok(error.message.includes(message), `${error.message} / ${message}`);
    }),
  );
};
