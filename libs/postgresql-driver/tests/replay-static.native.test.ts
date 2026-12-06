// Static replay against native replay (ADR 0036, S5-6): for every conformance fixture, the model
// `toDatabaseSchema` gives for the generated up file equals the model the driver reads back after
// applying it. The environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import {
  diffDatabases,
  diffStructures,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { MigrationSource, TypeChangeLiteral } from "@uncutsql/core";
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

for (const [sourceType, targetType, fallback] of [
  ["numeric", "integer", undefined],
  [
    "numeric[][]",
    "integer[][]",
    [
      [7, null],
      [8, 9],
    ],
  ],
  ["bigint[]", "integer[]", undefined],
  ["bigint", "numeric(3,2)", 1.25],
  ["timestamptz", "timestamp", undefined],
  ["timestamptz", "timestamp(3)", "2000-01-02T03:04:05.123"],
  ["timestamp", "time(3)", undefined],
  ["timestamp", "time(3)", "12:00:00.123"],
  ["timestamp", "date", undefined],
  ["interval", "interval(3)", undefined],
  ["interval[][]", "interval(3)[][]", [["P1DT2.345S", null]]],
] as const satisfies readonly (readonly [string, string, TypeChangeLiteral | undefined])[]) {
  test(
    `${sourceType} to ${targetType} with ${fallback === undefined ? "guards" : "fallback"} replays statically and natively`,
    { skip: server.skip },
    () =>
      server.withDatabase(async (client) => {
        const table = (type: string) => `CREATE TABLE checked_retype (v ${type});`;
        const before = table(sourceType);
        const { source: base, target: original } = await Effect.runPromise(upFile(before));
        const { sql, target } = await Effect.runPromise(
          Effect.gen(function* () {
            const target = yield* model(table(targetType));
            const review = yield* prepareMigrationDecisions(original, target, dialect.typeChange);
            const { diff } = yield* resolveMigrationDecisions(
              original,
              target,
              {
                ...review,
                decisions: review.decisions.map((item) => ({
                  ...item,
                  resolution:
                    "kind" in item && item.kind === "type_change_loss"
                      ? { action: "guard" as const }
                      : fallback === undefined
                        ? { action: "accept_failure" as const }
                        : { fallback: { literal: fallback } },
                })),
              },
              dialect.typeChange,
            );
            const sql = yield* Effect.flatMap(
              lowerMigration(planDatabaseMigration(diff), original, target),
              encodeMigration,
            );
            return { sql, target };
          }),
        );
        const replayed = await Effect.runPromise(model(`${before}\n${sql}`));
        assert.deepEqual(
          (await Effect.runPromise(diffStructures(dialect, target, replayed))).changes,
          [],
        );
        const up = migrationSource({ down: { reason: "No rollback SQL." }, id: 2, up: sql });
        const url = (await server.cluster()).url(client.database!);
        await Effect.runPromise(applyMigrations(url, [base, up], target, () => Effect.void));
        await client.query("BEGIN");
        await Effect.runPromise(setUpTransaction(client));
        const scope = await Effect.runPromise(listUserNamespaces(client));
        const native = await Effect.runPromise(inspectDatabase(client, scope));
        await client.query("COMMIT");
        assert.deepEqual(
          (await Effect.runPromise(diffStructures(dialect, native, replayed))).changes,
          [],
        );
      }),
  );
}
