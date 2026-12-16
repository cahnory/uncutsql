// Base type properties that `ALTER TYPE … SET` changes in place (ADR 0057 Decisions 6.2 and 6.4):
// the generated migration, up and down, leaves the `pg_type` row of the other definition. Registered
// by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { downMigration, modelOf, script, upMigration } from "../workflow.ts";
import { declarations, engine, io } from "./base-types.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

/** The property lists before and after, each added to the input and output functions; PostgreSQL cannot set STORAGE back to PLAIN, so that change has no down. */
const alterations: readonly (readonly [string, string, string, boolean])[] = [
  ["receive and send functions", "", ", RECEIVE = ext.bt_recv, SEND = ext.bt_send", true],
  ["type modifier functions", "", ", TYPMOD_IN = ext.bt_tin, TYPMOD_OUT = ext.bt_tout", true],
  ["an analyze function", "", ", ANALYZE = ext.bt_an", true],
  ["storage", ", STORAGE = plain", ", STORAGE = main", false],
  ["a send function removed", ", SEND = ext.bt_send", "", true],
];

const definition = (properties: string) => `CREATE TYPE bt (${io}${properties});`;

export const baseTypeAlterationsTests = (native: Native, server: NativeServer): void => {
  for (const [name, before, after, reversible] of alterations) {
    native(
      `ALTER TYPE … SET changes ${name} of a base type${reversible ? ", up and down" : ", up"}`,
      () =>
        server.withDatabase(async (client) => {
          const beforeModel = modelOf(`${declarations}${definition(before)}`);
          const afterModel = modelOf(`${declarations}${definition(after)}`);
          const up = upMigration(beforeModel, afterModel);
          const down = downMigration(up);
          assert.ok(typeof down !== "string");
          const downScript = reversible
            ? Effect.runSync(script(down, afterModel, beforeModel))
            : undefined;
          await client.query(`${engine}${definition(before)}`);
          const original = await catalogSnapshot(client);
          const fresh = await server.withDatabase(async (other) => {
            await other.query(`${engine}${definition(after)}`);
            return catalogSnapshot(other);
          });
          assert.notDeepEqual(fresh, original);
          await client.query(Effect.runSync(script(up, beforeModel, afterModel)));
          assert.deepEqual(await catalogSnapshot(client), fresh);
          if (downScript === undefined) {
            return;
          }
          await client.query(downScript);
          assert.deepEqual(await catalogSnapshot(client), original);
        }),
    );
  }
};
