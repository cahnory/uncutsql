// Subscriptions on PostgreSQL 18.7 (ADR 0073 Decision 12, PGC-08-5): `CREATE | ALTER | DROP
// SUBSCRIPTION` with the engine's SQLSTATE and message, and the rows of `pg_subscription` against
// the model. Every statement runs in a transaction block that is rolled back (the database is
// thrown away), so no slot is created and nothing connects: `connect = false`, or a form that
// PostgreSQL refuses inside a block, which the driver refuses too (Decision 12.5).
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";
import type pg from "pg";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import type { Native } from "./expand-contract.ts";
import { outcome } from "./function-languages.ts";
import { effects } from "./publications.ts";
import type { NativeServer } from "./server.ts";

interface Case {
  /** Statements run before `sql`, on the engine and in the model. */
  readonly before?: string;
  /** PostgreSQL refuses inside a transaction block (25001); the model accepts, the driver refuses. */
  readonly block?: string;
  /** Our diagnostic code, when we refuse. */
  readonly code?: string;
  /** The engine's SQLSTATE and message, when it refuses. */
  readonly refused?: readonly [string, string];
  readonly sql: string;
}

const schemaDocument = document(schema, trivia);

const create = (parameters = "connect = false", name = "s", publications = "p") =>
  `CREATE SUBSCRIPTION ${name} CONNECTION 'dbname=x' PUBLICATION ${publications} WITH (${parameters});`;
const base = create();
const enabled = `${create("connect = false, slot_name = 'abc'")} ALTER SUBSCRIPTION s ENABLE;`;
const one = (sql: string, extra: Partial<Case> = {}): Case => ({ ...extra, sql });
const refuses = (
  sql: string,
  refused: readonly [string, string],
  more: Partial<Case> = {},
): Case => ({ code: "IncompatibleChange", refused, sql, ...more });
const syntax = (sql: string, message: string, before?: string): Case => ({
  ...(before === undefined ? {} : { before }),
  code: "ParseError",
  refused: ["42601", message],
  sql,
});
const mutual = (left: string, right: string): string =>
  `${left} and ${right} are mutually exclusive options`;
const noRefresh = (verb: string): readonly [string, string] => [
  "55000",
  `ALTER SUBSCRIPTION ${verb} is not allowed for disabled subscriptions`,
];
const inBlock = (what: string) => `${what} cannot run inside a transaction block`;

const cases: readonly Case[] = [
  // CREATE: accepted forms.
  one(create()),
  one(create("connect = false, slot_name = NONE")),
  one(create("connect = false, slot_name = 'none'")),
  one(create("connect = false, slot_name = 12")),
  one(create("connect = false, slot_name = 's'")),
  one(create("connect = false, slot_name = 'other_slot'")),
  one(
    create(
      "connect = false, binary, streaming = parallel, synchronous_commit = 'ON', two_phase = 1, disable_on_error, password_required = false, run_as_owner = on, origin = 'ANY', failover = true",
    ),
  ),
  one(create("connect = false, streaming = off, synchronous_commit = false, origin = none")),
  one(create("connect = false, synchronous_commit = 1, streaming = true, binary = 'on'")),
  one(create("connect = false, enabled = false, create_slot = false, copy_data = false")),
  one(create("connect = false, slot_name = NONE, failover = true")),
  one(create("connect = false", "s", "p, q")),
  one(create("connect = false", "s", '"P q"')),
  // CREATE: refusals of the engine (parse errors for us).
  syntax(create("connect = false, enabled = true"), mutual("connect = false", "enabled = true")),
  syntax(
    create("connect = false, create_slot = true"),
    mutual("connect = false", "create_slot = true"),
  ),
  syntax(
    create("connect = false, copy_data = true"),
    mutual("connect = false", "copy_data = true"),
  ),
  syntax(
    create("slot_name = NONE"),
    "subscription with slot_name = NONE must also set enabled = false",
  ),
  syntax(
    create("slot_name = NONE, enabled = false"),
    "subscription with slot_name = NONE must also set create_slot = false",
  ),
  syntax(create("slot_name = NONE, enabled = true"), mutual("slot_name = NONE", "enabled = true")),
  syntax(
    create("slot_name = NONE, create_slot = true, enabled = false"),
    mutual("slot_name = NONE", "create_slot = true"),
  ),
  syntax(create("connect = false, bogus = 1"), 'unrecognized subscription parameter: "bogus"'),
  syntax(create("connect = false, lsn = 1"), 'unrecognized subscription parameter: "lsn"'),
  syntax(
    create("connect = false, refresh = true"),
    'unrecognized subscription parameter: "refresh"',
  ),
  syntax(create("connect = false, binary, binary = false"), "conflicting or redundant options"),
  syntax(
    create("connect = false, slot_name = 'a', slot_name = 'b'"),
    "conflicting or redundant options",
  ),
  syntax(create("connect = false, slot_name"), "slot_name requires a parameter"),
  syntax(create("connect = false, origin"), "origin requires a parameter"),
  syntax(create("connect = false, synchronous_commit"), "synchronous_commit requires a parameter"),
  syntax(create("connect = false, binary = 2"), "binary requires a Boolean value"),
  syntax(create("connect = false, binary = 'tr'"), "binary requires a Boolean value"),
  syntax(create("connect = false, binary = yes"), "binary requires a Boolean value"),
  syntax(
    create("connect = false, streaming = x"),
    'streaming requires a Boolean value or "parallel"',
  ),
  // CREATE: refusals of replay.
  refuses(create("connect = false, slot_name = 'AbC'"), [
    "42602",
    'replication slot name "AbC" contains invalid character',
  ]),
  refuses(create("connect = false, slot_name = 'NONE'"), [
    "42602",
    'replication slot name "NONE" contains invalid character',
  ]),
  refuses(create("connect = false, slot_name = ''"), [
    "42602",
    'replication slot name "" is too short',
  ]),
  refuses(create(`connect = false, slot_name = '${"a".repeat(64)}'`), [
    "42622",
    `replication slot name "${"a".repeat(64)}" is too long`,
  ]),
  refuses(create("connect = false, origin = x"), ["22023", 'unrecognized origin value: "x"']),
  refuses(create("connect = false, synchronous_commit = x"), [
    "22023",
    'invalid value for parameter "synchronous_commit": "x"',
  ]),
  refuses(create("connect = false, synchronous_commit = 12"), [
    "22023",
    'invalid value for parameter "synchronous_commit": "12"',
  ]),
  refuses(create("connect = false", "s", "p, q, p"), [
    "42710",
    'publication name "p" used more than once',
  ]),
  refuses(create("connect = false", "s", "p, P"), [
    "42710",
    'publication name "p" used more than once',
  ]),
  {
    before: base,
    code: "DuplicateSubscription",
    refused: ["42710", 'subscription "s" already exists'],
    sql: create(),
  },
  // ALTER: CONNECTION, ENABLE, DISABLE, SET.
  one("ALTER SUBSCRIPTION s CONNECTION 'dbname=y'", { before: base }),
  one("ALTER SUBSCRIPTION s ENABLE", { before: base }),
  one("ALTER SUBSCRIPTION s ENABLE", { before: enabled }),
  one("ALTER SUBSCRIPTION s DISABLE", { before: enabled }),
  one("ALTER SUBSCRIPTION s DISABLE", { before: create("connect = false, slot_name = NONE") }),
  one("ALTER SUBSCRIPTION s SET (slot_name = 'abc')", { before: base }),
  one("ALTER SUBSCRIPTION s SET (slot_name = 'abc')", { before: enabled }),
  one("ALTER SUBSCRIPTION s SET (slot_name = NONE)", { before: base }),
  one("ALTER SUBSCRIPTION s SET (slot_name = 'def')", { before: enabled }),
  one(
    "ALTER SUBSCRIPTION s SET (synchronous_commit = 'Remote_Write', origin = NONE, streaming, binary = off)",
    { before: base },
  ),
  one(
    "ALTER SUBSCRIPTION s SET (disable_on_error = true, run_as_owner, password_required = false, binary)",
    {
      before: enabled,
    },
  ),
  one("ALTER SUBSCRIPTION s SET (two_phase = true)", { before: base }),
  one("ALTER SUBSCRIPTION s SET (streaming = off)", { before: base }),
  one("ALTER SUBSCRIPTION s OWNER TO CURRENT_USER", { before: base }),
  one("ALTER SUBSCRIPTION s SKIP (lsn = '0/1')", { before: base }),
  one("ALTER SUBSCRIPTION s SKIP (lsn = '0/12345678')", { before: enabled }),
  one("ALTER SUBSCRIPTION s SKIP (lsn = NONE)", { before: base }),
  refuses(
    "ALTER SUBSCRIPTION s SKIP (lsn = 'bad')",
    ["22P02", 'invalid input syntax for type pg_lsn: "bad"'],
    {
      before: base,
    },
  ),
  refuses("ALTER SUBSCRIPTION s SKIP (lsn = '0/0')", ["22023", "invalid WAL location (LSN): 0/0"], {
    before: base,
  }),
  refuses(
    "ALTER SUBSCRIPTION s SET (origin = bad)",
    ["22023", 'unrecognized origin value: "bad"'],
    {
      before: base,
    },
  ),
  refuses(
    "ALTER SUBSCRIPTION s ENABLE",
    ["55000", "cannot enable subscription that does not have a slot name"],
    { before: create("connect = false, slot_name = NONE") },
  ),
  refuses(
    "ALTER SUBSCRIPTION s ENABLE",
    ["55000", "cannot enable subscription that does not have a slot name"],
    { before: `${base} ALTER SUBSCRIPTION s SET (slot_name = NONE);` },
  ),
  refuses(
    "ALTER SUBSCRIPTION s SET (failover = true)",
    ["55000", 'cannot set option "failover" for enabled subscription'],
    { before: enabled },
  ),
  refuses(
    "ALTER SUBSCRIPTION s SET (two_phase = true)",
    ["55000", 'cannot set option "two_phase" for enabled subscription'],
    { before: enabled },
  ),
  refuses(
    "ALTER SUBSCRIPTION s SET (two_phase = false)",
    ["55000", 'cannot set option "two_phase" for enabled subscription'],
    { before: enabled },
  ),
  refuses(
    "ALTER SUBSCRIPTION s SET (slot_name = NONE)",
    ["55000", "cannot set slot_name = NONE for enabled subscription"],
    { before: enabled },
  ),
  refuses(
    "ALTER SUBSCRIPTION s SET (failover = true)",
    ["55000", 'cannot set option "failover" for a subscription that does not have a slot name'],
    { before: create("connect = false, slot_name = NONE") },
  ),
  // The checks read the subscription as it was: the slot name is still there.
  one("ALTER SUBSCRIPTION s SET (failover = true)", {
    before: base,
    block: inBlock("ALTER SUBSCRIPTION ... SET (failover)"),
  }),
  one("ALTER SUBSCRIPTION s SET (slot_name = NONE, failover = true)", {
    before: base,
    block: inBlock("ALTER SUBSCRIPTION ... SET (failover)"),
  }),
  one("ALTER SUBSCRIPTION s SET (two_phase = false)", {
    before: `${base} ALTER SUBSCRIPTION s SET (two_phase = true);`,
    block: inBlock("ALTER SUBSCRIPTION ... SET (two_phase)"),
  }),
  one("ALTER SUBSCRIPTION s SET (two_phase = true)", {
    before: `${base} ALTER SUBSCRIPTION s SET (two_phase = true);`,
  }),
  syntax(
    "ALTER SUBSCRIPTION s SET (connect = false)",
    'unrecognized subscription parameter: "connect"',
    base,
  ),
  syntax(
    "ALTER SUBSCRIPTION s SET (enabled = true)",
    'unrecognized subscription parameter: "enabled"',
    base,
  ),
  syntax(
    "ALTER SUBSCRIPTION s SET (copy_data = true)",
    'unrecognized subscription parameter: "copy_data"',
    base,
  ),
  syntax("ALTER SUBSCRIPTION s SET (lsn = 1)", 'unrecognized subscription parameter: "lsn"', base),
  syntax(
    "ALTER SUBSCRIPTION s SET (slot_name = 'a', slot_name = 'b')",
    "conflicting or redundant options",
    base,
  ),
  syntax("ALTER SUBSCRIPTION s SET ()", 'syntax error at or near ")"', base),
  syntax(
    "ALTER SUBSCRIPTION s SKIP (binary = true)",
    'unrecognized subscription parameter: "binary"',
    base,
  ),
  syntax("ALTER SUBSCRIPTION s SKIP (lsn)", "lsn requires a parameter", base),
  // ALTER: publications.
  one("ALTER SUBSCRIPTION s SET PUBLICATION q WITH (refresh = false)", { before: base }),
  one("ALTER SUBSCRIPTION s SET PUBLICATION q, r WITH (refresh = false, copy_data = false)", {
    before: base,
  }),
  one("ALTER SUBSCRIPTION s SET PUBLICATION q WITH (refresh = false, copy_data = true)", {
    before: base,
  }),
  one("ALTER SUBSCRIPTION s ADD PUBLICATION q, r WITH (refresh = false, copy_data = false)", {
    before: base,
  }),
  one("ALTER SUBSCRIPTION s DROP PUBLICATION p WITH (refresh = false)", {
    before: create("connect = false", "s", "p, q"),
  }),
  one("ALTER SUBSCRIPTION s DROP PUBLICATION p WITH (refresh = false, copy_data = false)", {
    before: create("connect = false", "s", "p, q"),
  }),
  one("ALTER SUBSCRIPTION s ADD PUBLICATION q WITH (refresh = false)", { before: enabled }),
  one("ALTER SUBSCRIPTION s DROP PUBLICATION q WITH (refresh = false)", {
    before: `${create("connect = false, slot_name = 'abc'", "s", "p, q")} ALTER SUBSCRIPTION s ENABLE;`,
  }),
  refuses(
    "ALTER SUBSCRIPTION s SET PUBLICATION q, q WITH (refresh = false)",
    ["42710", 'publication name "q" used more than once'],
    { before: base },
  ),
  refuses(
    "ALTER SUBSCRIPTION s ADD PUBLICATION q, q WITH (refresh = false)",
    ["42710", 'publication name "q" used more than once'],
    { before: base },
  ),
  refuses(
    "ALTER SUBSCRIPTION s DROP PUBLICATION p, p WITH (refresh = false)",
    ["42710", 'publication name "p" used more than once'],
    { before: base },
  ),
  refuses(
    "ALTER SUBSCRIPTION s ADD PUBLICATION p WITH (refresh = false)",
    ["42710", 'publication "p" is already in subscription "s"'],
    { before: base },
  ),
  refuses(
    "ALTER SUBSCRIPTION s DROP PUBLICATION q WITH (refresh = false)",
    ["42P17", 'publication "q" is not in subscription "s"'],
    { before: base },
  ),
  refuses(
    "ALTER SUBSCRIPTION s DROP PUBLICATION p WITH (refresh = false)",
    ["42P17", "cannot drop all the publications from a subscription"],
    { before: base },
  ),
  refuses(
    "ALTER SUBSCRIPTION s DROP PUBLICATION p, q WITH (refresh = false)",
    ["42P17", "cannot drop all the publications from a subscription"],
    { before: create("connect = false", "s", "p, q") },
  ),
  // The list is checked before the state, as the engine does.
  refuses(
    "ALTER SUBSCRIPTION s ADD PUBLICATION p",
    ["42710", 'publication "p" is already in subscription "s"'],
    {
      before: base,
    },
  ),
  refuses(
    "ALTER SUBSCRIPTION s DROP PUBLICATION q",
    ["42P17", 'publication "q" is not in subscription "s"'],
    {
      before: base,
    },
  ),
  refuses("ALTER SUBSCRIPTION s SET PUBLICATION q", noRefresh("with refresh"), { before: base }),
  refuses(
    "ALTER SUBSCRIPTION s SET PUBLICATION q WITH (refresh = true)",
    noRefresh("with refresh"),
    {
      before: base,
    },
  ),
  refuses("ALTER SUBSCRIPTION s ADD PUBLICATION q", noRefresh("with refresh"), { before: base }),
  refuses("ALTER SUBSCRIPTION s DROP PUBLICATION q", noRefresh("with refresh"), {
    before: create("connect = false", "s", "p, q"),
  }),
  one("ALTER SUBSCRIPTION s SET PUBLICATION q", {
    before: enabled,
    block: inBlock("ALTER SUBSCRIPTION with refresh"),
  }),
  syntax(
    "ALTER SUBSCRIPTION s SET PUBLICATION q WITH (slot_name = 'x')",
    'unrecognized subscription parameter: "slot_name"',
    base,
  ),
  syntax(
    "ALTER SUBSCRIPTION s SET PUBLICATION q WITH (refresh = false, refresh = true)",
    "conflicting or redundant options",
    base,
  ),
  // ALTER: REFRESH.
  refuses("ALTER SUBSCRIPTION s REFRESH PUBLICATION", noRefresh("... REFRESH"), { before: base }),
  refuses(
    "ALTER SUBSCRIPTION s REFRESH PUBLICATION WITH (copy_data = false)",
    noRefresh("... REFRESH"),
    {
      before: base,
    },
  ),
  one("ALTER SUBSCRIPTION s REFRESH PUBLICATION", {
    before: enabled,
    block: inBlock("ALTER SUBSCRIPTION ... REFRESH"),
  }),
  one("ALTER SUBSCRIPTION s REFRESH PUBLICATION WITH (copy_data = false)", {
    before: enabled,
    block: inBlock("ALTER SUBSCRIPTION ... REFRESH"),
  }),
  // ALTER: RENAME.
  one("ALTER SUBSCRIPTION s RENAME TO t", { before: base }),
  one("ALTER SUBSCRIPTION s RENAME TO t", { before: create("connect = false, slot_name = NONE") }),
  one("ALTER SUBSCRIPTION s RENAME TO t", { before: create("connect = false, slot_name = 't'") }),
  one("ALTER SUBSCRIPTION s RENAME TO t", { before: enabled }),
  refuses("ALTER SUBSCRIPTION s RENAME TO s", ["42710", 'subscription "s" already exists'], {
    before: base,
    code: "DuplicateSubscription",
  }),
  refuses("ALTER SUBSCRIPTION s RENAME TO r", ["42710", 'subscription "r" already exists'], {
    before: `${base} ${create("connect = false", "r")}`,
    code: "DuplicateSubscription",
  }),
  // Missing subscriptions.
  ...[
    "ALTER SUBSCRIPTION s CONNECTION 'dbname=y'",
    "ALTER SUBSCRIPTION s ENABLE",
    "ALTER SUBSCRIPTION s DISABLE",
    "ALTER SUBSCRIPTION s SET (binary = true)",
    "ALTER SUBSCRIPTION s SET PUBLICATION p WITH (refresh = false)",
    "ALTER SUBSCRIPTION s REFRESH PUBLICATION",
    "ALTER SUBSCRIPTION s SKIP (lsn = NONE)",
    "ALTER SUBSCRIPTION s OWNER TO CURRENT_USER",
    "ALTER SUBSCRIPTION s RENAME TO t",
    "DROP SUBSCRIPTION s",
  ].map((sql): Case => ({
    code: "UndeclaredSubscription",
    refused: ["42704", 'subscription "s" does not exist'],
    sql,
  })),
  one("DROP SUBSCRIPTION IF EXISTS s"),
  // DROP: with no slot name the engine drops inside the block; with one it refuses (the driver too).
  one("DROP SUBSCRIPTION s", { before: create("connect = false, slot_name = NONE") }),
  one("DROP SUBSCRIPTION IF EXISTS s CASCADE", {
    before: create("connect = false, slot_name = NONE"),
  }),
  one("DROP SUBSCRIPTION s RESTRICT", { before: create("connect = false, slot_name = NONE") }),
  one("DROP SUBSCRIPTION s", { before: base, block: inBlock("DROP SUBSCRIPTION") }),
  syntax("DROP SUBSCRIPTION s, t", 'syntax error at or near ","', base),
];

const commits: ReadonlyMap<string, string> = new Map([
  ["1", "on"],
  ["0", "off"],
  ["true", "on"],
  ["yes", "on"],
  ["false", "off"],
  ["no", "off"],
]);

/** `pg_subscription` of the engine, one text per subscription, the model's values normalized. */
const catalogRows = async (client: pg.Client): Promise<readonly string[]> => {
  const { rows } = await client.query(
    `SELECT subname, subenabled, subbinary, substream, subtwophasestate, subdisableonerr,
            subpasswordrequired, subrunasowner, subfailover, subslotname, subsynccommit, suborigin,
            subconninfo, subpublications
       FROM pg_subscription ORDER BY subname`,
  );
  return rows.map((row) =>
    JSON.stringify([
      row.subname,
      row.subenabled,
      row.subbinary,
      row.substream === "f" ? "off" : row.substream === "t" ? "on" : "parallel",
      row.subtwophasestate !== "d",
      row.subdisableonerr,
      row.subpasswordrequired,
      row.subrunasowner,
      row.subfailover,
      row.subslotname,
      commits.get(String(row.subsynccommit).toLowerCase()) ??
        String(row.subsynccommit).toLowerCase(),
      String(row.suborigin).toLowerCase(),
      row.subconninfo,
      row.subpublications,
    ]),
  );
};

const modelRows = (model: DatabaseSchema): readonly string[] =>
  [...(model.subscriptions ?? [])]
    .sort((left, right) => (left.name < right.name ? -1 : 1))
    .map((item) => {
      const d = item.definition as Record<string, unknown>;
      return JSON.stringify([
        item.name,
        d["postgresql:enabled"] !== false,
        d["postgresql:binary"] === true,
        d["postgresql:streaming"] ?? "parallel",
        d["postgresql:twoPhase"] === true,
        d["postgresql:disableOnError"] === true,
        d["postgresql:passwordRequired"] !== false,
        d["postgresql:runAsOwner"] === true,
        d["postgresql:failover"] === true,
        d["postgresql:slotName"] === undefined ? item.name : d["postgresql:slotName"],
        d["postgresql:synchronousCommit"] ?? "off",
        d["postgresql:origin"] ?? "any",
        d["postgresql:connection"],
        d["postgresql:publications"],
      ]);
    });

/** Runs `sql` in a block that is never committed: the database is thrown away afterwards. */
const inTransaction = async (client: pg.Client, before: string): Promise<void> => {
  await client.query("BEGIN");
  await client.query(before);
};

export const subscriptionTests = (native: Native, server: NativeServer): void => {
  native("subscriptions: acceptance and messages match the engine", async () => {
    const failures: string[] = [];
    for (const item of cases) {
      try {
        await server.withDatabase(async (client) => {
          const before = item.before ?? "";
          await inTransaction(client, before);
          const engine = await outcome(client, item.sql);
          const ours = effects(`${before} ${item.sql}`);
          if (item.block !== undefined) {
            assert.deepEqual(
              engine && [engine.code, engine.text],
              ["25001", item.block],
              `engine runs ${item.sql} outside a block only`,
            );
            assert.deepEqual(ours.refusals, [], `model accepts ${item.sql}`);
            return;
          }
          if (item.refused === undefined) {
            assert.equal(engine, undefined, `engine accepts ${item.sql}`);
            assert.deepEqual(ours.refusals, [], `model accepts ${item.sql}`);
            return;
          }
          assert.deepEqual(
            engine && [engine.code, engine.text],
            item.refused,
            `engine refuses ${item.sql}`,
          );
          const [first] = ours.refusals;
          assert.ok(first !== undefined, `model refuses ${item.sql}`);
          assert.equal(first[0], item.code, item.sql);
          if (item.code !== "ParseError") {
            assert.ok(first[1]!.includes(item.refused[1]), `${item.sql}: ${first[1]}`);
          }
        });
      } catch (error) {
        failures.push(
          String((error as Error).message)
            .split("\n")
            .filter(
              (line) =>
                line.startsWith("+ ") ||
                line.startsWith("- ") ||
                line.includes("accepts") ||
                line.includes("refuses") ||
                line.includes("outside a block"),
            )
            .slice(0, 6)
            .join(" | "),
        );
      }
    }
    assert.deepEqual(failures, []);
  });

  native("subscriptions: the model holds the rows of pg_subscription", async () => {
    const failures: string[] = [];
    for (const item of cases.filter(
      (entry) => entry.refused === undefined && entry.block === undefined,
    )) {
      const sql = `${item.before ?? ""} ${item.sql};`;
      try {
        await server.withDatabase(async (client) => {
          await inTransaction(client, sql);
          const { model, refusals } = effects(sql);
          if (refusals.length > 0) {
            failures.push(`${sql}: model refuses ${JSON.stringify(refusals)}`);
            return;
          }
          const expected = JSON.stringify(await catalogRows(client));
          const actual = JSON.stringify(modelRows(model!));
          if (actual !== expected) {
            failures.push(`${sql}\n  model  ${actual}\n  engine ${expected}`);
          }
        });
      } catch (error) {
        failures.push(String((error as Error).message).slice(0, 300));
      }
    }
    assert.deepEqual(failures, []);
  });

  native("subscriptions: the written model creates the same subscriptions", async () => {
    const failures: string[] = [];
    for (const item of cases.filter(
      (entry) => entry.refused === undefined && entry.block === undefined,
    )) {
      const sql = `${item.before ?? ""} ${item.sql};`;
      try {
        const { model } = effects(sql);
        const statements = Effect.runSync(fromDatabaseSchema(JSON.parse(JSON.stringify(model))));
        const written = Effect.runSync(schemaDocument.encode(statements));
        await server.withDatabase(async (client) => {
          await inTransaction(client, sql);
          const expected = await catalogRows(client);
          await client.query("ROLLBACK");
          await inTransaction(client, written);
          const restored = await catalogRows(client);
          if (JSON.stringify(restored) !== JSON.stringify(expected)) {
            failures.push(
              `${written}\n  written ${JSON.stringify(restored)}\n  engine  ${JSON.stringify(expected)}`,
            );
          }
        });
      } catch (error) {
        failures.push(
          `${sql}: ${String((error as Error).message)
            .split("\n")
            .slice(0, 3)
            .join(" | ")}`,
        );
      }
    }
    assert.deepEqual(failures, []);
  });
};
