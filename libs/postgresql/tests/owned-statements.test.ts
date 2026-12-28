// ADR 0074 Decisions 7 and 12 (PGP-07-2): REASSIGN OWNED, DROP OWNED and the role switches parse
// and are written back canonically; replay does not model them yet.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { schema } from "../src/index.ts";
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

test("malformed role switches and OWNED statements are refused", () => {
  const cases: readonly (readonly [string, RegExp])[] = [
    ["SET ROLE CURRENT_USER", /a role name or NONE/],
    ["SET ROLE", /a role name or NONE/],
    ["SET ROLE ''", /a role name or NONE/],
    ["SET ROLE DEFAULT", /a role name or NONE/],
    ["SET SESSION AUTHORIZATION CURRENT_USER", /a role name or DEFAULT/],
    ["REASSIGN OWNED BY a", /TO/],
    ["REASSIGN OWNED BY a TO b, c", /";" between statements/],
    ["DROP OWNED BY", /./],
  ];
  for (const [sql, message] of cases) {
    assert.match(failure(sql), message, sql);
  }
});

test("the OWNED statements have their command tags", () => {
  assert.equal(commandTag(parse("REASSIGN OWNED BY a TO b")[0]!), "REASSIGN OWNED");
  assert.equal(commandTag(parse("DROP OWNED BY a CASCADE")[0]!), "DROP OWNED");
});
