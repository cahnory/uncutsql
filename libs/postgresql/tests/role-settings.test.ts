// ADR 0074 Decision 4.2: ALTER ROLE … SET | RESET in the cluster state of replay.
// `native/roles.ts` checks the same refusals on PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { ExternalUse } from "@uncutsql/core";

import { languageService, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));

const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));

const refused = (sql: string) => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  return Result.isSuccess(result)
    ? []
    : result.failure.diagnostics.map((item) => [item.code, item.message]);
};

const settings = (sql: string, role = "a") =>
  model(sql).environment?.roles?.find((item) => item.name === role)?.definition[
    "postgresql:settings"
  ];

const changes = (sql: string) =>
  (model(sql).environment?.changes ?? []).map(
    ({ action, kind, name }) => `${action} ${kind} ${name}`,
  );

test("a created role keeps its settings, per database or none", () => {
  const sql = `CREATE ROLE a; ALTER ROLE a SET WORK_MEM = '4MB';
    ALTER USER a SET search_path TO x, "Y z"; ALTER ROLE a SET a.B FROM CURRENT;
    ALTER ROLE a IN DATABASE template1 SET work_mem = '8MB'; ALTER ROLE a SET seed = 0.5;
    ALTER ROLE a SET work_mem = '6MB'`;
  assert.deepEqual(settings(sql), [
    { name: "a.b", value: { fromCurrent: true } },
    { name: "search_path", value: 'x, "Y z"' },
    { name: "seed", value: "0.5" },
    { name: "work_mem", value: "6MB" },
    { database: "template1", name: "work_mem", value: "8MB" },
  ]);
  assert.deepEqual(
    settings(`${sql}; ALTER ROLE a RESET A.b; ALTER ROLE a SET search_path TO DEFAULT;
      ALTER ROLE a IN DATABASE template1 RESET ALL; ALTER ROLE a RENAME TO b`),
    undefined,
  );
  assert.deepEqual(
    settings(
      `${sql}; ALTER ROLE a RESET A.b; ALTER ROLE a SET search_path TO DEFAULT;
        ALTER ROLE a IN DATABASE template1 RESET ALL; ALTER ROLE a RENAME TO b`,
      "b",
    ),
    [
      { name: "seed", value: "0.5" },
      { name: "work_mem", value: "6MB" },
    ],
  );
  assert.equal(
    settings("CREATE ROLE a; ALTER ROLE a SET work_mem = 1; ALTER ROLE a RESET ALL"),
    undefined,
  );
});

test("other targets record the change only", () => {
  const sql = `DECLARE EXTERNAL ROLE bob; ALTER ROLE bob SET work_mem = 1;
    ALTER ROLE CURRENT_USER IN DATABASE postgres SET work_mem = 1;
    ALTER ROLE ALL SET datestyle = iso; ALTER ROLE ALL IN DATABASE template0 RESET ALL`;
  assert.deepEqual(model(sql).environment?.roles, undefined);
  assert.deepEqual(changes(sql), [
    "alter role bob",
    "alter role CURRENT_USER",
    "alter parameter DateStyle",
    "alter parameter ALL",
  ]);
});

test("ALTER ROLE … SET is refused as PostgreSQL refuses it", () => {
  for (const [sql, code, message] of [
    ["SET nosuch = 1", "UndeclaredParameter", 'unrecognized configuration parameter "nosuch"'],
    ["RESET nosuch", "UndeclaredParameter", 'unrecognized configuration parameter "nosuch"'],
    ["SET nosuch TO DEFAULT", "UndeclaredParameter", "unrecognized configuration parameter"],
    ['SET "a-b.c" = 1', "IncompatibleChange", 'invalid configuration parameter name "a-b.c"'],
    ["SET work_mem = 1, 2", "IncompatibleChange", "SET work_mem takes only one argument"],
    ["SET block_size = 1", "IncompatibleChange", 'parameter "block_size" cannot be changed'],
    ["SET is_superuser = on", "IncompatibleChange", 'parameter "is_superuser" cannot be changed'],
    [
      "SET max_connections FROM CURRENT",
      "IncompatibleChange",
      'parameter "max_connections" cannot be changed without restarting the server',
    ],
    ["SET autovacuum = off", "IncompatibleChange", 'parameter "autovacuum" cannot be changed now'],
    [
      "SET log_connections = 'all'",
      "IncompatibleChange",
      'parameter "log_connections" cannot be set after connection start',
    ],
    [
      "SET post_auth_delay = 1",
      "IncompatibleChange",
      'parameter "post_auth_delay" cannot be set after connection start',
    ],
    [
      "SET transaction_deferrable = on",
      "IncompatibleChange",
      "SET TRANSACTION [NOT] DEFERRABLE must be called before any query",
    ],
  ] as const) {
    const found = refused(`CREATE ROLE a; ALTER ROLE a ${sql}`);
    assert.equal(found.length, 1, `${sql}: ${JSON.stringify(found)}`);
    assert.equal(found[0]![0], code, sql);
    assert.ok(found[0]![1]!.startsWith("ALTER ROLE a: "), found[0]![1]);
    assert.ok(found[0]![1]!.includes(message), `${sql}: ${found[0]![1]}`);
  }
  for (const [sql, code, message] of [
    ["ALTER ROLE b SET nosuch = 1", "UndeclaredRole", 'role "b" does not exist'],
    [
      "ALTER ROLE pg_monitor IN DATABASE d RESET ALL",
      "IncompatibleChange",
      'role name "pg_monitor" is reserved. Cannot alter reserved roles.',
    ],
    [
      "ALTER ROLE ALL IN DATABASE d SET nosuch = 1",
      "UndeclaredDatabase",
      'ALTER ROLE ALL: database "d" does not exist',
    ],
  ] as const) {
    const found = refused(sql);
    assert.equal(found.length, 1, `${sql}: ${JSON.stringify(found)}`);
    assert.equal(found[0]![0], code, sql);
    assert.ok(found[0]![1]!.includes(message), `${sql}: ${found[0]![1]}`);
  }
});

test("a RESET is checked by context only where the role has settings", () => {
  const stored = "CREATE ROLE a; ALTER ROLE a SET work_mem = 1;";
  for (const [name, message] of [
    ["block_size", 'parameter "block_size" cannot be changed'],
    ["seed", 'parameter "seed" cannot be reset'],
    ["transaction_deferrable", 'parameter "transaction_deferrable" cannot be reset'],
  ] as const) {
    assert.deepEqual(refused(`CREATE ROLE a; ALTER ROLE a RESET ${name}`), []);
    assert.deepEqual(refused(`${stored} ALTER ROLE a IN DATABASE template1 RESET ${name}`), []);
    assert.deepEqual(refused(`${stored} ALTER ROLE a SET ${name} TO DEFAULT`), [
      ["IncompatibleChange", `ALTER ROLE a: ${message}`],
    ]);
  }
});

test("IN DATABASE reads a declared external database and records its use", () => {
  const uses: ExternalUse[] = [];
  Effect.runSync(
    toDatabaseSchema(
      parse("ALTER ROLE ALL IN DATABASE app SET work_mem = 1; DECLARE EXTERNAL DATABASE app"),
      "after",
      { onExternalUse: (use) => uses.push(use) },
    ),
  );
  assert.deepEqual(
    uses.map((use) => use.externals.databases),
    [[{ name: "app" }]],
  );
});

test("the language service leaves a database to another document", () => {
  const source = "ALTER ROLE ALL IN DATABASE app SET work_mem = 1;";
  assert.deepEqual(languageService.analyze(source).diagnostics, []);
});
