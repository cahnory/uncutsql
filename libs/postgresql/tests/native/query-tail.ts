// `FETCH` and locking clauses (ADR 0054 Decision 3): the parser accepts and refuses what
// PostgreSQL does, and its canonical print runs. Registered by `native.test.ts`.
import { Effect } from "effect";

import { document } from "@uncutsql/codec";

import { query } from "../../src/index.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { assertRefusedAlike } from "./windows.ts";

const accepted = [
  "SELECT a FROM t ORDER BY a USING OPERATOR(pg_catalog.<) NULLS FIRST",
  "SELECT a FROM t LIMIT ALL OFFSET 1 ROWS",
  "SELECT a FROM t OFFSET 1 FETCH NEXT ROW ONLY",
  "SELECT a FROM t ORDER BY a FETCH FIRST (1 + 1) ROWS WITH TIES",
  "SELECT a FROM t FOR UPDATE LIMIT 1",
  "SELECT t.a FROM t JOIN u ON true FOR UPDATE OF t FOR SHARE OF u NOWAIT",
  "SELECT 1 FROM t LEFT JOIN u ON true FOR NO KEY UPDATE OF t SKIP LOCKED",
  "WITH c AS (SELECT 1) SELECT 1 FROM c FOR KEY SHARE",
  "(SELECT a FROM t FOR UPDATE) LIMIT 1",
  "TABLE t FOR UPDATE OF t",
  "SELECT 1 FROM (t CROSS JOIN u) AS j FOR UPDATE OF t",
];

const refused = [
  "SELECT a FROM t FETCH FIRST 1 ROWS WITH TIES",
  "SELECT a FROM t ORDER BY a FETCH FIRST 1 ROWS WITH TIES FOR UPDATE SKIP LOCKED",
  "SELECT a FROM t UNION SELECT a FROM u FOR UPDATE",
  "(SELECT a FROM t FOR SHARE) UNION SELECT a FROM u",
  "VALUES (1) FOR UPDATE",
  "SELECT DISTINCT a FROM t FOR UPDATE",
  "SELECT a FROM t GROUP BY a FOR UPDATE",
  "SELECT a FROM t HAVING true FOR UPDATE",
  "SELECT count(*) FROM t FOR UPDATE",
  "SELECT 1 FROM t LEFT JOIN u ON true FOR UPDATE",
  "SELECT 1 FROM t RIGHT JOIN u ON true FOR UPDATE OF t",
  "WITH c AS (SELECT 1) SELECT 1 FROM c FOR UPDATE OF c",
  "SELECT a FROM t FOR UPDATE OF public.t",
  "SELECT 1 FROM (t CROSS JOIN u) AS j FOR UPDATE OF j",
  "SELECT 1 FROM t JOIN u USING (a) AS j FOR SHARE OF j",
  "SELECT 1 FROM t LEFT JOIN (u CROSS JOIN t AS x) AS j ON true FOR UPDATE OF u",
];

export const queryTailTests = (native: Native, server: NativeServer): void => {
  native("FETCH and locking clauses are accepted and refused as PostgreSQL does", () =>
    server.withDatabase(async (client) => {
      await client.query("CREATE TABLE t (a integer); CREATE TABLE u (a integer)");
      const codec = document(query);
      for (const sql of accepted) {
        await client.query(sql);
        const value = await Effect.runPromise(codec.decode(sql));
        await client.query(await Effect.runPromise(codec.encode(value)));
      }
      for (const sql of refused) {
        await assertRefusedAlike(client, sql);
      }
    }),
  );
};
