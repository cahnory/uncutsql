// The round trip of a schema through `extract` (ADR 0065 Decision 11), for the native tests only.
import assert from "node:assert/strict";

import { Effect } from "effect";
import mysql from "mysql2/promise";
import type { Connection } from "mysql2/promise";

import { migrationSource } from "@uncutsql/conformance";
import {
  diffDatabases,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { DatabaseSchema, ExtractResult } from "@uncutsql/core";
import { dialect, toDatabaseSchema } from "@uncutsql/mysql";
import { quoteName } from "@uncutsql/mysql/native-testing";
import type { Cluster } from "@uncutsql/mysql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import { openConnection, parseTarget } from "../src/connection.ts";
import { executor } from "../src/index.ts";

export interface RoundTrip {
  readonly cluster: Cluster;
  /** The connection database, which must not exist yet. */
  readonly database: string;
  /** Builds the schema on a connection to `database`; the databases it creates are managed. */
  readonly setup: (client: Connection) => Promise<void>;
}

const rowsOf = async (client: Connection, sql: string, values: unknown[] = []) =>
  (await client.query(sql, values))[0] as Record<string, string>[];

const databasesOf = async (client: Connection): Promise<readonly string[]> =>
  (await rowsOf(client, "SHOW DATABASES")).map((row) => Object.values(row)[0]!);

const dropDatabases = async (client: Connection, names: readonly string[]): Promise<void> => {
  // Foreign keys may cross the databases, in any drop order.
  await client.query("SET SESSION foreign_key_checks = 0");
  for (const name of names) {
    await client.query(`DROP DATABASE IF EXISTS ${quoteName(name)}`);
  }
};

const fingerprint = async (target: string, managed: readonly string[]) => {
  const connection = await Effect.runPromise(
    Effect.flatMap(parseTarget(target, {}), openConnection),
  );
  try {
    return await Effect.runPromise(catalogFingerprint(connection, managed));
  } finally {
    await connection.close();
  }
};

/** The objects of the server in `databases`, as `[kind, database, name]`. */
const serverObjects = async (client: Connection, databases: readonly string[]) =>
  (
    await rowsOf(
      client,
      `SELECT IF(TABLE_TYPE = 'VIEW', 'view', 'table') AS kind, TABLE_SCHEMA AS db, TABLE_NAME AS name
         FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA IN (?)
       UNION ALL SELECT 'trigger', TRIGGER_SCHEMA, TRIGGER_NAME
         FROM INFORMATION_SCHEMA.TRIGGERS WHERE TRIGGER_SCHEMA IN (?)
       UNION ALL SELECT LOWER(ROUTINE_TYPE), ROUTINE_SCHEMA, ROUTINE_NAME
         FROM INFORMATION_SCHEMA.ROUTINES WHERE ROUTINE_SCHEMA IN (?)
       UNION ALL SELECT 'event', EVENT_SCHEMA, EVENT_NAME
         FROM INFORMATION_SCHEMA.EVENTS WHERE EVENT_SCHEMA IN (?)`,
      [databases, databases, databases, databases],
    )
  ).map((row) => [row["kind"]!, row["db"]!, row["name"]!] as const);

/** Every object of the server is in `model` or named by an omission. */
const assertNothingLost = (
  objects: Awaited<ReturnType<typeof serverObjects>>,
  model: DatabaseSchema,
  omitted: ExtractResult["omitted"],
  database: string,
): void => {
  const relations = new Set(
    [...model.tables, ...(model.views ?? [])].map(({ identity }) =>
      JSON.stringify([identity.schema ?? database, identity.name]),
    ),
  );
  const lost = objects.filter(([kind, db, name]) => {
    const relation = kind === "table" || kind === "view";
    const qualified = `${db}.${name}`;
    return (
      !(relation && relations.has(JSON.stringify([db, name]))) &&
      !omitted.some(
        (omission) =>
          (omission.name === qualified &&
            (relation ? /table|view/ : new RegExp(kind)).test(omission.kind)) ||
          // A refused column or constraint drops its table; an index or a comment does not.
          (relation &&
            omission.name.startsWith(`${qualified}.`) &&
            !/index|comment/.test(omission.kind)),
      )
    );
  });
  assert.deepEqual(lost, [], "objects neither written nor omitted");
};

/** The first migration of `desired`, applied to the empty database of `target`. */
const applyFirstMigration = (target: string, desired: DatabaseSchema) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const before: DatabaseSchema = { tables: [] };
      const pending = yield* prepareMigrationDecisions(before, desired);
      const { diff } = yield* resolveMigrationDecisions(before, desired, pending);
      const sql = yield* Effect.flatMap(
        dialect.lowerMigration(planDatabaseMigration(diff), before, desired),
        dialect.encodeMigration,
      );
      const file = migrationSource({ down: { reason: "No rollback." }, id: 1, up: sql });
      yield* executor.apply(target, [file], desired, (actual, expected) =>
        Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), ({ changes }) =>
          changes.length
            ? Effect.die(new Error(`Applied schema differs in ${changes.length} changes`))
            : Effect.void,
        ),
      );
    }),
  );

/**
 * Builds a schema, extracts it and checks that nothing is lost: every object is written or omitted,
 * each part reads back unchanged and the parts replay. Without omissions, the first migration of the
 * parts also rebuilds a database with the same catalog and the same parts. Every database that
 * appeared meanwhile is dropped.
 */
export const assertRoundTrip = async ({ cluster, database, setup }: RoundTrip): Promise<void> => {
  const admin = await mysql.createConnection(cluster.connection());
  try {
    const existing = new Set(await databasesOf(admin));
    const created = async () => (await databasesOf(admin)).filter((name) => !existing.has(name));
    try {
      await admin.query(`CREATE DATABASE ${quoteName(database)}`);
      const builder = await mysql.createConnection(cluster.connection(database));
      try {
        await setup(builder);
      } finally {
        await builder.end();
      }
      const managed = (await created()).filter((name) => name !== database).toSorted();
      const target = cluster.target(database);
      const extract = () =>
        Effect.runPromise(
          executor.extract!(target, managed.length ? { managedSchemas: managed } : {}),
        );
      const { omitted, parts } = await extract();
      for (const part of parts) {
        const formatted = await Effect.runPromise(
          Effect.flatMap(dialect.parse(part.sql), dialect.format),
        );
        assert.equal(formatted, part.sql, `${part.name} is not a fixed point`);
      }
      const model = await Effect.runPromise(
        Effect.flatMap(dialect.parse(parts.map((part) => part.sql).join("\n")), (statements) =>
          toDatabaseSchema(statements),
        ),
      );
      assertNothingLost(
        await serverObjects(admin, [database, ...managed]),
        model,
        omitted,
        database,
      );
      if (omitted.length || !parts.length) {
        return;
      }
      const before = await fingerprint(target, managed);
      await dropDatabases(admin, [database, ...managed]);
      await admin.query(`CREATE DATABASE ${quoteName(database)}`);
      await applyFirstMigration(target, model);
      assert.deepEqual(await fingerprint(target, managed), before);
      const again = await extract();
      assert.deepEqual(again.omitted, []);
      assert.deepEqual(again.parts, parts);
    } finally {
      await dropDatabases(admin, await created());
    }
  } finally {
    await admin.end();
  }
};
