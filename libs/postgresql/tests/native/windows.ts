// `WINDOW` refusals (ADR 0054 Decision 3): the parser refuses what PostgreSQL does, in its words.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";

import { query } from "../../src/index.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const refused = [
  "w AS (v)",
  "w AS (w)",
  "w AS (), w AS ()",
  "w AS (), v AS (w PARTITION BY a)",
  "w AS (ORDER BY a), v AS (w ORDER BY a)",
  "w AS (ROWS CURRENT ROW), v AS (w)",
  "w AS (ROWS UNBOUNDED FOLLOWING)",
  "w AS (ROWS 1 FOLLOWING)",
  "w AS (ROWS BETWEEN CURRENT ROW AND UNBOUNDED PRECEDING)",
  "w AS (ROWS BETWEEN CURRENT ROW AND 1 PRECEDING)",
  "w AS (ROWS BETWEEN 1 FOLLOWING AND CURRENT ROW)",
  "w AS (RANGE 1 PRECEDING)",
  "w AS (GROUPS CURRENT ROW)",
];

/** PostgreSQL refuses `sql`, and the query codec does with the same message. */
export const assertRefusedAlike = async (
  client: { readonly query: (sql: string) => Promise<unknown> },
  sql: string,
): Promise<void> => {
  const { message } = (await client.query(sql).then(
    () => assert.fail(`${sql} was accepted`),
    (error: unknown) => error,
  )) as { message: string };
  const error = await Effect.runPromise(Effect.flip(document(query).decode(sql)));
  assert.ok(String(error).includes(`(${message})`), `${sql}: ${message} / ${String(error)}`);
};

export const windowTests = (native: Native, server: NativeServer): void => {
  native("WINDOW clauses are refused by PostgreSQL and the parser alike", () =>
    server.withDatabase(async (client) => {
      await client.query("CREATE TABLE t (a integer)");
      for (const clause of refused) {
        await assertRefusedAlike(client, `SELECT a FROM t WINDOW ${clause}`);
      }
    }),
  );
};
