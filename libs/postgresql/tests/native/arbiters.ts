// `ON CONFLICT` arbiters (ADR 0054 Decision 5.1): PostgreSQL accepts and refuses what the replay
// does, in the same words. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { arbiters, arbiterSetup, refusedArbiters } from "../fixtures/arbiters.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

// Planning infers the arbiter, so no row has to avoid the other keys.
const upsert = (target: string) =>
  `EXPLAIN INSERT INTO t (a, b) VALUES (1, 'x') ON CONFLICT ${target} DO NOTHING`;

export const arbiterTests = (native: Native, server: NativeServer): void => {
  native("PostgreSQL infers the ON CONFLICT arbiters that the replay accepts", () =>
    server.withDatabase(async (client) => {
      await client.query(arbiterSetup);
      for (const target of [...arbiters, "(d) WHERE d > 5"]) {
        await client.query(upsert(target));
      }
    }),
  );

  native("PostgreSQL refuses the ON CONFLICT targets that the replay refuses", () =>
    server.withDatabase(async (client) => {
      await client.query(arbiterSetup);
      for (const [target, , message] of refusedArbiters) {
        await assert.rejects(client.query(upsert(target)), { message }, target);
      }
    }),
  );
};
