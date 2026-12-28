// `DO` and `CALL` (ADR 0075 Decision 12): PostgreSQL 18.7 runs the forms replay accepts before its
// refusal by design, and refuses the others with the message and SQLSTATE replay mirrors.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { acceptedCalls, refusedCalls, setup } from "../do-call-forms.ts";
import { rejected } from "./alter-index.ts";
import type { Native } from "./expand-contract.ts";
import { run } from "./materialized-view-indexes.ts";
import type { NativeServer } from "./server.ts";

export const doCallTests = (native: Native, server: NativeServer): void => {
  native("DO and CALL: PostgreSQL runs the forms replay resolves", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      for (const sql of acceptedCalls) {
        await client.query(sql);
      }
    }),
  );

  native("DO and CALL: allowed read-only, and each counts as a query", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      for (const sql of ["DO $$ BEGIN END $$", "CALL noargs()"]) {
        await client.query("BEGIN READ ONLY");
        await client.query(sql);
        const refusal = await rejected(client, "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
        assert.equal(refusal.code, "25001", sql);
        await client.query("ROLLBACK");
      }
    }),
  );

  native("DO and CALL: replay's refusals are PostgreSQL's", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      for (const { engine, message, sql, sqlState } of refusedCalls) {
        const refusal = await rejected(client, sql);
        assert.equal(refusal.code, sqlState, sql);
        assert.ok(refusal.message.includes(engine ?? message), `${sql}: ${refusal.message}`);
      }
    }),
  );
};
