// Static replay against native replay (ADR 0036, S5-6): for every conformance fixture, the model
// `toDatabaseSchema` gives for the generated up file equals the model the driver reads back after
// applying it. The environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, diffStructures, planDatabaseMigration } from "@uncutsql/core";
import type { MigrationSource } from "@uncutsql/core";
import {
  canonicalDatabaseSchema,
  dialect,
  encodeMigration,
  lowerMigration,
} from "@uncutsql/postgresql";
import { schemas } from "@uncutsql/postgresql/conformance";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { setUpTransaction } from "../src/connection.ts";
import { applyMigrations, inspectDatabase } from "../src/index.ts";
import { listUserNamespaces } from "../src/inspect.ts";

const server = nativeServer();

const model = (text: string) => Effect.flatMap(dialect.parse(text), dialect.toDatabaseSchema);

const upFile = (text: string) =>
  Effect.gen(function* () {
    const empty = dialect.emptyDatabaseSchema!;
    const target = yield* model(text);
    const plan = planDatabaseMigration(yield* diffDatabases(empty, target));
    const sql = yield* Effect.flatMap(lowerMigration(plan, empty, target), encodeMigration);
    const source: MigrationSource = migrationSource({
      down: { reason: "Fixture has no rollback SQL." },
      id: 1,
      up: sql,
    });
    return { source, target };
  });

for (const fixture of schemas) {
  test(`${fixture.file}: static replay equals native replay`, { skip: server.skip }, () =>
    server.withDatabase(async (client) => {
      const { source, target } = await Effect.runPromise(upFile(fixture.text));
      const url = (await server.cluster()).url(client.database!);
      await Effect.runPromise(applyMigrations(url, [source], target, () => Effect.void));
      await client.query("BEGIN");
      await Effect.runPromise(setUpTransaction(client));
      const scope = await Effect.runPromise(listUserNamespaces(client));
      const native = await Effect.runPromise(inspectDatabase(client, scope));
      await client.query("COMMIT");
      // The catalog deparses expressions in its own spelling: the read-back model is canonical,
      // so the replayed one takes the same form.
      const replayed = await Effect.runPromise(
        Effect.flatMap(model(source.sql), canonicalDatabaseSchema),
      );
      const diff = await Effect.runPromise(diffStructures(dialect, native, replayed));
      assert.deepEqual(diff.changes, []);
    }),
  );
}
