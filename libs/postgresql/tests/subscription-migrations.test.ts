// `generate` for subscriptions (ADR 0073 Decision 12.4, PGC-08-7): a new subscription is created with
// `connect = false` and warns `SubscriptionNotConnected`; the other changes are `ALTER SUBSCRIPTION`
// forms that run in a transaction; a removal is `DROP SUBSCRIPTION`; a rename is a drop and a
// create; subscriptions come last. The native runs are the `subscriptions-*` fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { diffDatabases, diffStructures, planDatabaseMigration } from "@uncutsql/core";

import { dialect, lowerMigration } from "../src/index.ts";
import { modelOf, script, upMigration } from "./workflow.ts";

const generated = (before: string, after: string): string[] => {
  const up = upMigration(modelOf(before), modelOf(after));
  assert.ok(typeof up !== "string");
  return Effect.runSync(script(up, modelOf(before), modelOf(after)))
    .split("\n")
    .filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line) && !line.startsWith("--"));
};

const subscriptions = (lines: readonly string[]) =>
  lines.filter((line) => /SUBSCRIPTION/.test(line));

const warningsOf = (before: string, after: string) => {
  const plan = planDatabaseMigration(
    Effect.runSync(diffDatabases(modelOf(before), modelOf(after))),
  );
  return Effect.runSync(lowerMigration(plan, modelOf(before), modelOf(after))).warnings;
};

const conn = "CONNECTION 'host=h dbname=d'";
const table = "CREATE TABLE t (id integer PRIMARY KEY);";

test("a new subscription is created with connect = false and warns SubscriptionNotConnected", () => {
  const after = `${table} CREATE SUBSCRIPTION s ${conn} PUBLICATION a, b
    WITH (connect = false, binary = true, streaming = off, synchronous_commit = remote_write);`;
  assert.deepEqual(subscriptions(generated(table, after)), [
    "CREATE SUBSCRIPTION s CONNECTION 'host=h dbname=d' PUBLICATION a, b WITH (connect = false, binary = true, streaming = off, synchronous_commit = 'remote_write');",
  ]);
  const warnings = warningsOf(table, after);
  assert.deepEqual(
    warnings.map((warning) => warning.code),
    ["SubscriptionNotConnected"],
  );
  assert.equal(
    warnings[0]!.message,
    "Subscription s is created with connect = false: the replication slot and the first ALTER SUBSCRIPTION s REFRESH PUBLICATION happen outside the migration.",
  );
});

test("an enabled model is created with connect = false, then enabled in the migration", () => {
  const enabled = `${table} CREATE SUBSCRIPTION s ${conn} PUBLICATION a;`;
  const owned = `${enabled} ALTER SUBSCRIPTION s OWNER TO pg_read_all_data;`;
  assert.deepEqual(subscriptions(generated(table, owned)), [
    "CREATE SUBSCRIPTION s CONNECTION 'host=h dbname=d' PUBLICATION a WITH (connect = false);",
    "ALTER SUBSCRIPTION s ENABLE;",
    "ALTER SUBSCRIPTION s OWNER TO pg_read_all_data;",
  ]);
  assert.equal(
    warningsOf(table, enabled)[0]!.message,
    "Subscription s is created with connect = false and enabled: the replication slot and the first ALTER SUBSCRIPTION s REFRESH PUBLICATION happen outside the migration, and its worker waits for the slot.",
  );
});

for (const [name, after] of [
  ["without an owner", `${table} CREATE SUBSCRIPTION s ${conn} PUBLICATION a;`],
  [
    "with an owner",
    `${table} CREATE SUBSCRIPTION s ${conn} PUBLICATION a; ALTER SUBSCRIPTION s OWNER TO pg_read_all_data;`,
  ],
] as const) {
  test(`the up of a new enabled subscription replays to the model, ${name}`, () => {
    const up = upMigration(modelOf(table), modelOf(after));
    assert.ok(typeof up !== "string");
    const written = Effect.runSync(script(up, modelOf(table), modelOf(after)));
    const replayed = Effect.runSync(
      dialect.toDatabaseSchema(
        dialect.combineSchemas!([table, written].map((sql) => Effect.runSync(dialect.parse(sql)))),
      ),
    );
    assert.deepEqual(Effect.runSync(diffStructures(dialect, modelOf(after), replayed)).changes, []);
  });
}

test("a subscription comes after the tables, the publications and the comment follows it", () => {
  const lines = generated(
    "",
    `${table} CREATE PUBLICATION p FOR TABLE t;
     CREATE SUBSCRIPTION s ${conn} PUBLICATION a WITH (connect = false);
     COMMENT ON SUBSCRIPTION s IS 'remote';`,
  );
  const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
  assert.ok(at("CREATE PUBLICATION") < at("CREATE SUBSCRIPTION"));
  assert.ok(at("CREATE TABLE") < at("CREATE SUBSCRIPTION"));
  assert.ok(at("CREATE SUBSCRIPTION") < at("COMMENT ON SUBSCRIPTION"));
});

test("changes use the forms that run in a transaction", () => {
  const before = `${table} CREATE SUBSCRIPTION s ${conn} PUBLICATION a, b WITH (connect = false, binary = true);`;
  const after = `${table} CREATE SUBSCRIPTION s CONNECTION 'host=other' PUBLICATION c
    WITH (connect = false, streaming = on, synchronous_commit = local, origin = none);
    ALTER SUBSCRIPTION s OWNER TO pg_read_all_data;`;
  assert.deepEqual(subscriptions(generated(before, after)), [
    "ALTER SUBSCRIPTION s CONNECTION 'host=other';",
    "ALTER SUBSCRIPTION s SET PUBLICATION c WITH (refresh = false);",
    "ALTER SUBSCRIPTION s SET (binary = false, streaming = on, synchronous_commit = 'local', origin = 'none');",
    "ALTER SUBSCRIPTION s OWNER TO pg_read_all_data;",
  ]);
  assert.deepEqual(warningsOf(before, after), []);
});

test("a parameter back to its default is set, and a removed owner is CURRENT_USER", () => {
  const before = `${table} CREATE SUBSCRIPTION s ${conn} PUBLICATION a WITH (connect = false, streaming = on, password_required = false);
    ALTER SUBSCRIPTION s OWNER TO pg_read_all_data;`;
  const after = `${table} CREATE SUBSCRIPTION s ${conn} PUBLICATION a WITH (connect = false);`;
  assert.deepEqual(subscriptions(generated(before, after)), [
    "ALTER SUBSCRIPTION s SET (streaming = parallel, password_required = true);",
    "ALTER SUBSCRIPTION s OWNER TO CURRENT_USER;",
  ]);
});

test("enabling and disabling use ENABLE and DISABLE, the disable first", () => {
  const enabled = `${table} CREATE SUBSCRIPTION s ${conn} PUBLICATION a WITH (connect = false);
    ALTER SUBSCRIPTION s ENABLE;`;
  const disabled = `${table} CREATE SUBSCRIPTION s ${conn} PUBLICATION a WITH (connect = false, binary = true);`;
  assert.deepEqual(subscriptions(generated(enabled, disabled)), [
    "ALTER SUBSCRIPTION s DISABLE;",
    "ALTER SUBSCRIPTION s SET (binary = true);",
  ]);
  assert.deepEqual(subscriptions(generated(disabled, enabled)), [
    "ALTER SUBSCRIPTION s SET (binary = false);",
    "ALTER SUBSCRIPTION s ENABLE;",
  ]);
});

test("failover and two_phase are written alone, for the driver to refuse", () => {
  assert.deepEqual(
    subscriptions(
      generated(
        `${table} CREATE SUBSCRIPTION s ${conn} PUBLICATION a WITH (connect = false);`,
        `${table} CREATE SUBSCRIPTION s ${conn} PUBLICATION a WITH (connect = false, failover = true, two_phase = true, binary = true);`,
      ),
    ),
    [
      "ALTER SUBSCRIPTION s SET (binary = true);",
      "ALTER SUBSCRIPTION s SET (two_phase = true, failover = true);",
    ],
  );
});

test("a removed subscription is DROP SUBSCRIPTION; a rename is a drop and a create", () => {
  const sub = (name: string) =>
    `CREATE SUBSCRIPTION ${name} ${conn} PUBLICATION a WITH (connect = false);`;
  assert.deepEqual(subscriptions(generated(`${table} ${sub("s")}`, table)), [
    "DROP SUBSCRIPTION s;",
  ]);
  assert.deepEqual(
    subscriptions(
      generated(
        `${table} ${sub("s")} COMMENT ON SUBSCRIPTION s IS 'c';`,
        `${table} ${sub("r")} COMMENT ON SUBSCRIPTION r IS 'c';`,
      ),
    ),
    [
      "DROP SUBSCRIPTION s;",
      "CREATE SUBSCRIPTION r CONNECTION 'host=h dbname=d' PUBLICATION a WITH (connect = false);",
      "COMMENT ON SUBSCRIPTION r IS 'c';",
    ],
  );
});

test("a model without subscriptions has no subscription statement and no warning", () => {
  assert.deepEqual(subscriptions(generated(table, `${table} CREATE TABLE u (id integer);`)), []);
  assert.deepEqual(warningsOf(table, `${table} CREATE TABLE u (id integer);`), []);
});
