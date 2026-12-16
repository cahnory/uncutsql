// Query result typing (ADR 0054 Decision 6.3): the names and types the helper gives equal the
// ones PostgreSQL 18 gives the columns of `CREATE TABLE … AS`, one case per rule. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import {
  modelOf,
  queryResultCases,
  rejectedCases,
  resultLabels,
  structure,
  untypedCases,
  viewColumnCases,
} from "../fixtures/query-result-cases.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

export const queryResultTypesTests = (native: Native, server: NativeServer): void => {
  native("query result types equal the pg_attribute columns of CREATE TABLE AS", () =>
    server.withDatabase(async (client) => {
      await client.query(structure);
      const model = modelOf(structure);
      let count = 0;
      for (const { expected, rule, sql } of [...queryResultCases, ...viewColumnCases]) {
        const table = `result_${(count += 1)}`;
        await client.query(`CREATE TABLE ${table} AS ${sql}`);
        const { rows } = await client.query<{ attname: string; type: string }>(
          `SELECT attname, format_type(atttypid, atttypmod) AS type FROM pg_attribute
           WHERE attrelid = '${table}'::regclass AND attnum > 0 ORDER BY attnum`,
        );
        const engine = rows.map((row) => `${row.attname}:${row.type}`);
        assert.deepEqual(resultLabels(sql, model), engine, `${rule}: ${sql}`);
        assert.deepEqual(expected, engine, `${rule}: ${sql}`);
      }
      // What the helper does not type PostgreSQL still runs, and what it refuses it refuses too.
      for (const { sql } of untypedCases) {
        await client.query(`CREATE TABLE result_${(count += 1)} AS ${sql}`);
      }
      for (const { sql } of rejectedCases) {
        await assert.rejects(client.query(`CREATE TABLE result_${(count += 1)} AS ${sql}`), sql);
      }
    }),
  );
};
