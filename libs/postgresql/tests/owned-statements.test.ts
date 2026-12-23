// ADR 0074 Decisions 7 and 12 (PGP-07-2): REASSIGN OWNED, DROP OWNED and the role switches parse
// and are written back canonically; replay does not model them yet.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { schema, toDatabaseSchema } from "../src/index.ts";
import { commandTag } from "../src/model/command-tags.ts";
import { trivia } from "../src/tokens.ts";

const documents = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(documents.decode(sql));
const encode = (sql: string) => Effect.runSync(documents.encode(parse(sql)));
const nodes = (sql: string) =>
  parse(sql).map((statement) => {
    const { source: _source, ...node } = statement as typeof statement & { source?: unknown };
    return node;
  });
const failure = (sql: string) => {
  const result = Effect.runSync(Effect.result(documents.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} should be rejected`);
  return result.failure.message;
};

/** Each form and, when it differs, what it is written back as. */
const forms: readonly (readonly [string, string?])[] = [
  ["REASSIGN OWNED BY a TO b"],
  ["REASSIGN OWNED BY a, b TO b"],
  ["REASSIGN OWNED BY CURRENT_ROLE TO b"],
  ["REASSIGN OWNED BY CURRENT_USER, SESSION_USER TO b"],
  ["REASSIGN OWNED BY b TO CURRENT_ROLE"],
  ["REASSIGN OWNED BY b TO CURRENT_USER"],
  ["REASSIGN OWNED BY b TO SESSION_USER"],
  ['REASSIGN OWNED BY PUBLIC TO "Odd Name"', 'REASSIGN OWNED BY public TO "Odd Name"'],
  ["DROP OWNED BY b"],
  ["DROP OWNED BY a, b"],
  ["DROP OWNED BY CURRENT_ROLE"],
  ["DROP OWNED BY CURRENT_USER"],
  ["DROP OWNED BY SESSION_USER"],
  ["DROP OWNED BY b CASCADE"],
  ["DROP OWNED BY b RESTRICT", "DROP OWNED BY b"],
  ["SET ROLE pg_monitor"],
  ["SET SESSION ROLE pg_monitor"],
  ["SET LOCAL ROLE pg_monitor"],
  ["SET ROLE 'pg_monitor'", "SET ROLE pg_monitor"],
  ["SET ROLE 'Odd Name'", 'SET ROLE "Odd Name"'],
  ["SET ROLE left", 'SET ROLE "left"'],
  ["SET ROLE NONE"],
  ["SET SESSION ROLE NONE"],
  ["SET LOCAL ROLE NONE"],
  ["SET ROLE 'none'", "SET ROLE NONE"],
  ['SET ROLE "none"', "SET ROLE NONE"],
  ["SET ROLE 'None'", 'SET ROLE "None"'],
  ["RESET ROLE"],
  ["SET SESSION AUTHORIZATION st_user"],
  ["SET SESSION AUTHORIZATION 'st_user'", "SET SESSION AUTHORIZATION st_user"],
  ["SET SESSION SESSION AUTHORIZATION st_user"],
  ["SET LOCAL SESSION AUTHORIZATION st_user"],
  ["SET SESSION AUTHORIZATION DEFAULT"],
  ["SET SESSION SESSION AUTHORIZATION DEFAULT"],
  ["SET LOCAL SESSION AUTHORIZATION DEFAULT"],
  ["SET SESSION AUTHORIZATION 'default'", 'SET SESSION AUTHORIZATION "default"'],
  ["SET SESSION AUTHORIZATION 'none'", 'SET SESSION AUTHORIZATION "none"'],
  ["SET SESSION AUTHORIZATION 'current_user'", 'SET SESSION AUTHORIZATION "current_user"'],
  ["RESET SESSION AUTHORIZATION"],
];

test("every owned statement and role switch round-trips through canonical SQL", () => {
  for (const [sql, expected = sql] of forms) {
    const written = encode(sql);
    assert.equal(written, `${expected};`, sql);
    assert.deepEqual(nodes(written), nodes(sql), sql);
  }
});

test("the nodes are typed; defaults are absent", () => {
  assert.deepEqual(
    nodes(
      "REASSIGN OWNED BY a, CURRENT_USER TO b; DROP OWNED BY a CASCADE; SET LOCAL ROLE 'r'; SET ROLE none; SET SESSION AUTHORIZATION DEFAULT; SET SESSION SESSION AUTHORIZATION r",
    ),
    [
      { _tag: "ReassignOwned", roles: ["a", "CURRENT_USER"], target: "b" },
      { _tag: "DropOwned", cascade: true, roles: ["a"] },
      { _tag: "SetRole", role: "r", scope: "LOCAL" },
      { _tag: "SetRole" },
      { _tag: "SetSessionAuthorization" },
      { _tag: "SetSessionAuthorization", role: "r", scope: "SESSION" },
    ],
  );
});

test("other forms and every other SET and RESET are refused by name", () => {
  const cases: readonly (readonly [string, RegExp])[] = [
    ["SET ROLE CURRENT_USER", /a role name or NONE/],
    ["SET ROLE", /a role name or NONE/],
    ["SET ROLE ''", /a role name or NONE/],
    ["SET ROLE DEFAULT", /a role name or NONE/],
    ["SET SESSION AUTHORIZATION CURRENT_USER", /a role name or DEFAULT/],
    ["SET ROLE TO r", /The SET role TO statement at 1:1 is not supported yet/],
    ["SET role = r", /The SET role TO statement/],
    ["SET work_mem = '1MB'", /The SET WORK_MEM statement at 1:1 is not supported yet/],
    ["SET LOCAL search_path TO public", /The SET SEARCH_PATH statement/],
    ['SET "work_mem" TO 1', /The SET statement/],
    ["SET TIME ZONE 'UTC'", /The SET TIME statement/],
    ["SET TRANSACTION READ ONLY", /The SET TRANSACTION statement/],
    ["SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY", /The SET CHARACTERISTICS statement/],
    ["SET CONSTRAINTS ALL DEFERRED", /The SET CONSTRAINTS statement/],
    ["RESET SESSION", /The RESET SESSION statement/],
    ["RESET ALL", /The RESET ALL statement/],
    ["RESET work_mem", /The RESET WORK_MEM statement/],
    ["REASSIGN OWNED BY a", /TO/],
    ["REASSIGN OWNED BY a TO b, c", /";" between statements/],
    ["DROP OWNED BY", /./],
  ];
  for (const [sql, message] of cases) {
    assert.match(failure(sql), message, sql);
  }
});

test("replay does not model the statements yet and changes nothing", () => {
  const before = "CREATE TABLE t (a int)";
  const cases: readonly (readonly [string, string, string])[] = [
    ["REASSIGN OWNED BY a TO b", "REASSIGN OWNED", "REASSIGN OWNED"],
    ["DROP OWNED BY a CASCADE", "DROP OWNED", "DROP OWNED"],
    ["SET ROLE r", "SET ROLE", "SET"],
    ["RESET ROLE", "RESET ROLE", "RESET"],
    ["SET SESSION AUTHORIZATION r", "SET SESSION AUTHORIZATION", "SET"],
    ["RESET SESSION AUTHORIZATION", "RESET SESSION AUTHORIZATION", "RESET"],
  ];
  for (const [sql, verb, tag] of cases) {
    assert.equal(commandTag(parse(sql)[0]!), tag);
    const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(`${before}; ${sql}`))));
    assert.ok(Result.isFailure(result));
    assert.deepEqual(
      result.failure.diagnostics.map((item) => [item.code, item.message]),
      [["NotModelledYet", `${verb}: the statement is not modelled yet`]],
    );
  }
});
