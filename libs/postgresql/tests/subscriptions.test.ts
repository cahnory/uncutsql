// ADR 0073 Decision 12 (PGC-08-5): CREATE, ALTER and DROP SUBSCRIPTION in the codec, replay and
// write-back. PostgreSQL's side is in native/subscriptions.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { withRoles } from "./declared-roles.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const documents = document(schema, trivia);
const parse = (sql: string) => run(documents.decode(sql));
const convert = (sql: string): DatabaseSchema => run(toDatabaseSchema(parse(withRoles(sql))));
const failures = (sql: string) => {
  const result = run(Effect.result(toDatabaseSchema(parse(withRoles(sql)))));
  assert.ok(Result.isFailure(result), sql);
  return result.failure.diagnostics.map((item) => [item.code, item.message]);
};
/** The model written as SQL and read again, which must be the same model. */
const roundTrip = (model: DatabaseSchema): string => {
  const statements: readonly Statement[] = run(
    fromDatabaseSchema(JSON.parse(JSON.stringify(model))),
  );
  const text = run(documents.encode(statements));
  assert.deepEqual(convert(text), model, text);
  return text;
};
const spelled = (sql: string) => run(documents.encode(parse(sql))).replace(/;$/, "");

const create = (parameters = "connect = false") =>
  `CREATE SUBSCRIPTION s CONNECTION 'dbname=x' PUBLICATION p WITH (${parameters});`;
const definitionOf = (model: DatabaseSchema, name = "s") =>
  model.subscriptions!.find((item) => item.name === name)!.definition as Record<string, unknown>;

test("every form parses and is written back canonically", () => {
  for (const sql of [
    "CREATE SUBSCRIPTION s CONNECTION 'dbname=x' PUBLICATION p",
    "CREATE SUBSCRIPTION s CONNECTION 'dbname=x' PUBLICATION p, q WITH (connect = false, create_slot = false, enabled = false, slot_name = NONE, binary = true, copy_data = false, streaming = parallel, synchronous_commit = 'remote_write', two_phase = true, disable_on_error = true, password_required = false, run_as_owner = true, origin = 'none', failover = true)",
    "CREATE SUBSCRIPTION s CONNECTION 'dbname=x' PUBLICATION p WITH (slot_name = 'abc')",
    "ALTER SUBSCRIPTION s CONNECTION 'dbname=y'",
    "ALTER SUBSCRIPTION s SET PUBLICATION p, q WITH (refresh = false, copy_data = false)",
    "ALTER SUBSCRIPTION s ADD PUBLICATION p",
    "ALTER SUBSCRIPTION s DROP PUBLICATION p WITH (refresh = false)",
    "ALTER SUBSCRIPTION s REFRESH PUBLICATION",
    "ALTER SUBSCRIPTION s REFRESH PUBLICATION WITH (copy_data = false)",
    "ALTER SUBSCRIPTION s ENABLE",
    "ALTER SUBSCRIPTION s DISABLE",
    "ALTER SUBSCRIPTION s SET (slot_name = NONE, binary = false, streaming = off, synchronous_commit = 'off', two_phase = false, disable_on_error = false, password_required = true, run_as_owner = false, origin = 'any', failover = false)",
    "ALTER SUBSCRIPTION s SKIP (lsn = '0/12345678')",
    "ALTER SUBSCRIPTION s SKIP (lsn = NONE)",
    "ALTER SUBSCRIPTION s OWNER TO CURRENT_ROLE",
    "ALTER SUBSCRIPTION s RENAME TO q",
    "DROP SUBSCRIPTION IF EXISTS s CASCADE",
    "DROP SUBSCRIPTION s",
  ]) {
    assert.equal(spelled(sql), sql, sql);
  }
  // Spellings that are not canonical: bare names, words, integers, other cases, RESTRICT.
  assert.equal(
    spelled(
      "create subscription s connection 'c' publication p with (connect = FALSE, binary, streaming, disable_on_error = 1, two_phase = ON, slot_name = 'none', origin = NONE)",
    ),
    "CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH (connect = false, slot_name = NONE, binary = true, streaming = on, two_phase = true, disable_on_error = true, origin = 'none')",
  );
  assert.equal(spelled("DROP SUBSCRIPTION s RESTRICT"), "DROP SUBSCRIPTION s");
});

test("unknown, repeated and malformed parameters are parse errors", () => {
  for (const parameters of [
    "bogus = 1",
    "lsn = 1",
    "refresh = true",
    "binary, binary = false",
    "slot_name = 'a', slot_name = 'b'",
    "slot_name",
    "origin",
    "synchronous_commit",
    "binary = 2",
    "binary = 'tr'",
    "binary = '1'",
    "binary = yes",
    "streaming = maybe",
    "connect = 'x'",
  ]) {
    assert.throws(
      () => parse(`CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH (${parameters})`),
      parameters,
    );
  }
  // What PostgreSQL refuses with 42601 for a combination.
  for (const [parameters, message] of [
    [
      "connect = false, enabled = true",
      "connect = false and enabled = true are mutually exclusive options",
    ],
    [
      "connect = false, create_slot = true",
      "connect = false and create_slot = true are mutually exclusive options",
    ],
    [
      "connect = false, copy_data = true",
      "connect = false and copy_data = true are mutually exclusive options",
    ],
    ["slot_name = NONE", "subscription with slot_name = NONE must also set enabled = false"],
    [
      "slot_name = NONE, enabled = false",
      "subscription with slot_name = NONE must also set create_slot = false",
    ],
    [
      "slot_name = NONE, enabled = true, create_slot = false",
      "slot_name = NONE and enabled = true are mutually exclusive options",
    ],
    [
      "slot_name = NONE, enabled = false, create_slot = true",
      "slot_name = NONE and create_slot = true are mutually exclusive options",
    ],
  ] as const) {
    assert.throws(
      () => parse(`CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH (${parameters})`),
      (error: unknown) =>
        String(error).includes(message) || JSON.stringify(error).includes(message),
      parameters,
    );
  }
  for (const accepted of [
    "connect = false, slot_name = NONE",
    "connect = false, enabled = false, create_slot = false, copy_data = false",
    "slot_name = NONE, enabled = false, create_slot = false",
  ]) {
    parse(`CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH (${accepted})`);
  }
  // The parameters of ALTER SUBSCRIPTION ... SET are fewer, and the other forms have their own.
  for (const sql of [
    "ALTER SUBSCRIPTION s SET (connect = false)",
    "ALTER SUBSCRIPTION s SET (enabled = true)",
    "ALTER SUBSCRIPTION s SET (copy_data = true)",
    "ALTER SUBSCRIPTION s SET (create_slot = true)",
    "ALTER SUBSCRIPTION s SET ()",
    "ALTER SUBSCRIPTION s SET PUBLICATION p WITH (slot_name = 'x')",
    "ALTER SUBSCRIPTION s SET PUBLICATION p WITH (refresh = false, refresh = true)",
    "ALTER SUBSCRIPTION s REFRESH PUBLICATION WITH (refresh = false)",
    "ALTER SUBSCRIPTION s SKIP (binary = true)",
    "ALTER SUBSCRIPTION s SKIP (lsn)",
    "ALTER SUBSCRIPTION s SKIP ()",
    "DROP SUBSCRIPTION s, t",
    "CREATE OR REPLACE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p",
  ]) {
    assert.throws(() => parse(sql), sql);
  }
});

test("the model holds what PostgreSQL stores, defaults absent", () => {
  assert.deepEqual(definitionOf(convert(create())), {
    "postgresql:connection": "dbname=x",
    "postgresql:enabled": false,
    "postgresql:publications": ["p"],
  });
  // A connecting CREATE leaves the subscription enabled; the creation options are not stored.
  assert.deepEqual(
    definitionOf(
      convert("CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p, q WITH (copy_data = false)"),
    ),
    {
      "postgresql:connection": "c",
      "postgresql:publications": ["p", "q"],
    },
  );
  assert.deepEqual(
    definitionOf(
      convert(
        create(
          "connect = false, slot_name = NONE, binary, streaming = on, synchronous_commit = 'Remote_Write', two_phase, disable_on_error, password_required = false, run_as_owner, origin = 'NONE', failover",
        ),
      ),
    ),
    {
      "postgresql:binary": true,
      "postgresql:connection": "dbname=x",
      "postgresql:disableOnError": true,
      "postgresql:enabled": false,
      "postgresql:failover": true,
      "postgresql:origin": "none",
      "postgresql:passwordRequired": false,
      "postgresql:publications": ["p"],
      "postgresql:runAsOwner": true,
      "postgresql:slotName": null,
      "postgresql:streaming": "on",
      "postgresql:synchronousCommit": "remote_write",
      "postgresql:twoPhase": true,
    },
  );
  // Values equal to the defaults are absent, whatever their spelling.
  assert.deepEqual(
    definitionOf(
      convert(
        create(
          "connect = false, slot_name = 's', binary = false, streaming = parallel, synchronous_commit = false, origin = 'ANY', password_required = true, failover = false",
        ),
      ),
    ),
    {
      "postgresql:connection": "dbname=x",
      "postgresql:enabled": false,
      "postgresql:publications": ["p"],
    },
  );
  // The slot keeps its name when the subscription is renamed.
  const renamed = convert(`${create()} ALTER SUBSCRIPTION s RENAME TO t;`);
  assert.equal(renamed.subscriptions!.length, 1);
  assert.equal(definitionOf(renamed, "t")["postgresql:slotName"], "s");
  assert.equal(
    definitionOf(
      convert(`${create("connect = false, slot_name = 't'")} ALTER SUBSCRIPTION s RENAME TO t;`),
      "t",
    )["postgresql:slotName"],
    undefined,
  );
  // OWNER TO is recorded; the words for the running role clear it.
  assert.equal(
    definitionOf(convert(`${create()} ALTER SUBSCRIPTION s OWNER TO someone;`))["postgresql:owner"],
    "someone",
  );
  assert.equal(
    definitionOf(
      convert(
        `${create()} ALTER SUBSCRIPTION s OWNER TO someone; ALTER SUBSCRIPTION s OWNER TO CURRENT_USER;`,
      ),
    )["postgresql:owner"],
    undefined,
  );
});

test("alterations replay as PostgreSQL does", () => {
  const enabled = `${create("connect = false, slot_name = 'abc'")} ALTER SUBSCRIPTION s ENABLE;`;
  assert.equal(definitionOf(convert(enabled))["postgresql:enabled"], undefined);
  assert.equal(
    definitionOf(convert(`${enabled} ALTER SUBSCRIPTION s DISABLE;`))["postgresql:enabled"],
    false,
  );
  assert.deepEqual(
    definitionOf(
      convert(`${create()} ALTER SUBSCRIPTION s SET PUBLICATION q, r WITH (refresh = false);`),
    )["postgresql:publications"],
    ["q", "r"],
  );
  assert.deepEqual(
    definitionOf(
      convert(
        `${create()} ALTER SUBSCRIPTION s ADD PUBLICATION q WITH (refresh = false); ALTER SUBSCRIPTION s ADD PUBLICATION r WITH (refresh = false); ALTER SUBSCRIPTION s DROP PUBLICATION p WITH (refresh = false);`,
      ),
    )["postgresql:publications"],
    ["q", "r"],
  );
  assert.equal(
    definitionOf(convert(`${create()} ALTER SUBSCRIPTION s CONNECTION 'dbname=y';`))[
      "postgresql:connection"
    ],
    "dbname=y",
  );
  // REFRESH and SKIP change no structure; refreshing forms run on an enabled subscription.
  assert.deepEqual(
    convert(
      `${enabled} ALTER SUBSCRIPTION s REFRESH PUBLICATION; ALTER SUBSCRIPTION s SKIP (lsn = '0/1'); ALTER SUBSCRIPTION s SET PUBLICATION p;`,
    ),
    convert(enabled),
  );
  assert.deepEqual(
    convert(`${create()} ALTER SUBSCRIPTION s SKIP (lsn = NONE);`),
    convert(create()),
  );
  // SET reads the subscription as it was.
  assert.equal(
    definitionOf(
      convert(
        `${create("connect = false, slot_name = NONE")} ALTER SUBSCRIPTION s SET (slot_name = 'x');`,
      ),
    )["postgresql:slotName"],
    "x",
  );
  const dropped = convert(`${create()} DROP SUBSCRIPTION s;`);
  assert.equal(dropped.subscriptions, undefined);
  assert.equal(convert("DROP SUBSCRIPTION IF EXISTS s;").subscriptions, undefined);
  // A comment attaches to the subscription.
  const commented = convert(`${create()} COMMENT ON SUBSCRIPTION s IS 'x';`);
  assert.equal(commented.subscriptions![0]!.comment, "x");
});

test("refusals carry PostgreSQL's messages", () => {
  const enabled = `${create("connect = false, slot_name = 'abc'")} ALTER SUBSCRIPTION s ENABLE;`;
  const refused = (sql: string, code: string, message: string) => {
    const [first] = failures(sql);
    assert.equal(first![0], code, sql);
    assert.ok(first![1]!.includes(message), `${sql}: ${first![1]}`);
  };
  refused(`${create()} ${create()}`, "DuplicateSubscription", 'subscription "s" already exists');
  refused(
    `${create()} CREATE SUBSCRIPTION r CONNECTION 'c' PUBLICATION p WITH (connect = false); ALTER SUBSCRIPTION s RENAME TO r;`,
    "DuplicateSubscription",
    'subscription "r" already exists',
  );
  refused(
    `${create()} ALTER SUBSCRIPTION s RENAME TO s;`,
    "DuplicateSubscription",
    'subscription "s" already exists',
  );
  refused(
    "ALTER SUBSCRIPTION s ENABLE;",
    "UndeclaredSubscription",
    'subscription "s" does not exist',
  );
  refused("DROP SUBSCRIPTION s;", "UndeclaredSubscription", 'subscription "s" does not exist');
  refused(
    "COMMENT ON SUBSCRIPTION s IS 'x';",
    "UndeclaredSubscription",
    'subscription "s" does not exist',
  );
  const incompatible = (sql: string, message: string) =>
    refused(sql, "IncompatibleChange", message);
  incompatible(
    "CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p, q, p WITH (connect = false);",
    'publication name "p" used more than once',
  );
  incompatible(create("connect = false, origin = 'x'"), 'unrecognized origin value: "x"');
  incompatible(
    create("connect = false, synchronous_commit = 'x'"),
    'invalid value for parameter "synchronous_commit": "x"',
  );
  incompatible(
    create("connect = false, synchronous_commit = '12'"),
    'invalid value for parameter "synchronous_commit": "12"',
  );
  incompatible(
    create("connect = false, slot_name = 'AbC'"),
    'replication slot name "AbC" contains invalid character',
  );
  incompatible(create("connect = false, slot_name = ''"), 'replication slot name "" is too short');
  incompatible(create(`connect = false, slot_name = '${"a".repeat(64)}'`), "is too long");
  incompatible(
    `${create()} ALTER SUBSCRIPTION s SET (origin = 'x');`,
    'unrecognized origin value: "x"',
  );
  incompatible(
    `${create()} ALTER SUBSCRIPTION s SET PUBLICATION q, q WITH (refresh = false);`,
    'publication name "q" used more than once',
  );
  incompatible(
    `${create()} ALTER SUBSCRIPTION s ADD PUBLICATION p WITH (refresh = false);`,
    'publication "p" is already in subscription "s"',
  );
  incompatible(
    `${create()} ALTER SUBSCRIPTION s DROP PUBLICATION q WITH (refresh = false);`,
    'publication "q" is not in subscription "s"',
  );
  incompatible(
    `${create()} ALTER SUBSCRIPTION s DROP PUBLICATION p WITH (refresh = false);`,
    "cannot drop all the publications from a subscription",
  );
  incompatible(
    `${create("connect = false, slot_name = NONE")} ALTER SUBSCRIPTION s ENABLE;`,
    "cannot enable subscription that does not have a slot name",
  );
  incompatible(
    `${enabled} ALTER SUBSCRIPTION s SET (failover = true);`,
    'cannot set option "failover" for enabled subscription',
  );
  incompatible(
    `${enabled} ALTER SUBSCRIPTION s SET (two_phase = true);`,
    'cannot set option "two_phase" for enabled subscription',
  );
  incompatible(
    `${enabled} ALTER SUBSCRIPTION s SET (slot_name = NONE);`,
    "cannot set slot_name = NONE for enabled subscription",
  );
  incompatible(
    `${create("connect = false, slot_name = NONE")} ALTER SUBSCRIPTION s SET (failover = true);`,
    'cannot set option "failover" for a subscription that does not have a slot name',
  );
  for (const sql of [
    "ALTER SUBSCRIPTION s REFRESH PUBLICATION",
    "ALTER SUBSCRIPTION s REFRESH PUBLICATION WITH (copy_data = false)",
  ]) {
    incompatible(
      `${create()} ${sql};`,
      "ALTER SUBSCRIPTION ... REFRESH is not allowed for disabled subscriptions",
    );
  }
  for (const sql of [
    "ALTER SUBSCRIPTION s SET PUBLICATION q",
    "ALTER SUBSCRIPTION s ADD PUBLICATION q WITH (refresh = true)",
    "ALTER SUBSCRIPTION s DROP PUBLICATION p, q WITH (copy_data = false)",
  ]) {
    assert.ok(failures(`${create("connect = false")} ${sql};`).length > 0, sql);
  }
  incompatible(
    `${create()} ALTER SUBSCRIPTION s SET PUBLICATION q;`,
    "ALTER SUBSCRIPTION with refresh is not allowed for disabled subscriptions",
  );
  incompatible(
    `${create()} ALTER SUBSCRIPTION s SKIP (lsn = 'bad');`,
    'invalid input syntax for type pg_lsn: "bad"',
  );
  incompatible(
    `${create()} ALTER SUBSCRIPTION s SKIP (lsn = '0/0');`,
    "invalid WAL location (LSN): 0/0",
  );
});

test("fromDatabaseSchema writes subscriptions that replay to the same model", () => {
  for (const sql of [
    create(),
    "CREATE SUBSCRIPTION s CONNECTION 'dbname=x' PUBLICATION p, q;",
    create(
      "connect = false, slot_name = NONE, binary, streaming = on, synchronous_commit = 'local', two_phase, disable_on_error, password_required = false, run_as_owner, origin = none, failover",
    ),
    `${create("connect = false, slot_name = 'abc'")} ALTER SUBSCRIPTION s ENABLE; ALTER SUBSCRIPTION s OWNER TO someone;`,
    `${create()} ALTER SUBSCRIPTION s RENAME TO t; COMMENT ON SUBSCRIPTION t IS 'text';`,
    `${create()} CREATE SUBSCRIPTION r CONNECTION 'dbname=z' PUBLICATION p, q WITH (connect = false);`,
  ]) {
    const model = convert(sql);
    const text = roundTrip(model);
    assert.ok(text.includes("CREATE SUBSCRIPTION"), text);
    // A subscription is created without connecting; the slot and ENABLE are written separately.
    assert.ok(!text.includes("create_slot"), text);
    assert.ok(
      text
        .split("CREATE SUBSCRIPTION")
        .every((part) => !part.startsWith(" ") || part.includes("connect = false")),
      text,
    );
  }
  assert.throws(() =>
    run(
      fromDatabaseSchema({
        subscriptions: [{ definition: { "postgresql:connection": "c" }, name: "s" }],
        tables: [],
      }),
    ),
  );
});

test("models without subscriptions are written as before", () => {
  const model = convert("CREATE TABLE t (a int);");
  assert.equal(model.subscriptions, undefined);
  assert.ok(!roundTrip(model).includes("SUBSCRIPTION"));
});
