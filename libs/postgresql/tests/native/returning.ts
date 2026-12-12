// `RETURNING` names (ADR 0054 Decision 5.1): PostgreSQL accepts and refuses what the replay does.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { refusedReturned, returned, returningSetup } from "../fixtures/returning.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

// Planning analyses every name, so nothing has to run.
export const returningTests = (native: Native, server: NativeServer): void => {
  native("PostgreSQL resolves the RETURNING names that the replay accepts", () =>
    server.withDatabase(async (client) => {
      await client.query(returningSetup);
      for (const statement of returned) {
        await client.query(`EXPLAIN ${statement}`);
      }
    }),
  );

  native("PostgreSQL refuses the RETURNING names that the replay refuses", () =>
    server.withDatabase(async (client) => {
      await client.query(returningSetup);
      for (const [statement, , code] of refusedReturned) {
        await assert.rejects(client.query(`EXPLAIN ${statement}`), { code }, statement);
      }
      await assert.rejects(client.query("DELETE FROM t RETURNING WITH (OLD AS o, OLD AS p) 1"), {
        code: "42601",
      });
    }),
  );
};
