// ADR 0074 Decision 4.3: membership GRANT and REVOKE and ALTER GROUP ADD | DROP USER in the cluster
// state of replay. `native/roles.ts` checks the refusals on PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { ExternalUse } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../src/index.ts";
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

interface Membership {
  readonly admin: boolean;
  readonly grantor: string;
  readonly inherit?: boolean;
  readonly member: string;
  readonly role: string;
  readonly set: boolean;
}

/** `role<member by grantor` and the options that are on, of every membership of a created role. */
const memberships = (sql: string): readonly string[] => {
  const found = (model(sql).environment?.roles ?? []).flatMap(({ definition }) =>
    ((definition["postgresql:memberships"] ?? []) as unknown as Membership[]).map((item) =>
      [
        `${item.role}<${item.member} by ${item.grantor}`,
        ...(item.admin ? ["admin"] : []),
        ...(item.inherit === true ? ["inherit"] : []),
        ...(item.inherit === undefined ? ["inherit?"] : []),
        ...(item.set ? ["set"] : []),
      ].join(" "),
    ),
  );
  // Each membership of two created roles is in both definitions.
  return [...new Set(found)].toSorted();
};

const roles = "CREATE ROLE g; CREATE ROLE a; CREATE ROLE b; CREATE ROLE c;";
const chain = `${roles} GRANT g TO a WITH ADMIN OPTION; GRANT g TO b WITH ADMIN OPTION GRANTED BY a;
  GRANT g TO c GRANTED BY b;`;

test("GRANT adds a membership with the defaults, and a re-grant changes the options written", () => {
  assert.deepEqual(memberships(`${roles} CREATE ROLE n NOINHERIT; GRANT g TO a, n, CURRENT_USER`), [
    "g<CURRENT_USER by CURRENT_USER inherit? set",
    "g<a by CURRENT_USER inherit set",
    "g<n by CURRENT_USER set",
  ]);
  const granted = `${roles} GRANT g TO a WITH ADMIN OPTION, SET FALSE;`;
  for (const [again, expected] of [
    ["GRANT g TO a", "g<a by CURRENT_USER admin inherit"],
    ["GRANT g TO a WITH INHERIT FALSE, SET TRUE", "g<a by CURRENT_USER admin set"],
    ["GRANT g TO a WITH ADMIN TRUE, ADMIN FALSE", "g<a by CURRENT_USER inherit"],
  ] as const) {
    assert.deepEqual(memberships(`${granted} ${again}`), [expected], again);
  }
});

test("REVOKE removes the membership or one option of the grantor's grant", () => {
  const granted = `${roles} GRANT g TO a WITH ADMIN OPTION;`;
  for (const [revoke, expected] of [
    ["REVOKE g FROM a", []],
    ["REVOKE ADMIN OPTION FOR g FROM a", ["g<a by CURRENT_USER inherit set"]],
    ["REVOKE INHERIT OPTION FOR g FROM a", ["g<a by CURRENT_USER admin set"]],
    ["REVOKE SET OPTION FOR g FROM a", ["g<a by CURRENT_USER admin inherit"]],
    // No such grant: accepted with no change, as PostgreSQL only warns.
    ["REVOKE g FROM b", ["g<a by CURRENT_USER admin inherit set"]],
    ["REVOKE g FROM a GRANTED BY b", ["g<a by CURRENT_USER admin inherit set"]],
    ["ALTER GROUP g DROP USER a, b", []],
  ] as const) {
    assert.deepEqual(memberships(`${granted} ${revoke}`), expected, revoke);
  }
});

test("dependent grants hold back a REVOKE, and CASCADE removes them", () => {
  for (const revoke of [
    "REVOKE g FROM a",
    "REVOKE ADMIN OPTION FOR g FROM a",
    "ALTER GROUP g DROP USER a",
  ]) {
    const found = refused(`${chain} ${revoke}`);
    assert.deepEqual(
      found.map(([code]) => code),
      ["DependentObject"],
      revoke,
    );
    assert.match(found[0]![1]!, /: dependent privileges exist$/);
  }
  assert.deepEqual(memberships(`${chain} REVOKE g FROM a CASCADE`), []);
  assert.deepEqual(memberships(`${chain} REVOKE ADMIN OPTION FOR g FROM a CASCADE`), [
    "g<a by CURRENT_USER inherit set",
  ]);
  assert.deepEqual(refused(`${chain} REVOKE SET OPTION FOR g FROM a`), []);
  // The member keeps the admin option by another grant.
  assert.deepEqual(
    refused(`${chain} GRANT g TO c WITH ADMIN OPTION; GRANT g TO a WITH ADMIN OPTION GRANTED BY c;
      REVOKE g FROM a`),
    [],
  );
});

test("membership statements are refused as PostgreSQL refuses them", () => {
  for (const [sql, code, message] of [
    [
      "GRANT g TO a; GRANT a TO b; GRANT b TO g",
      "IncompatibleChange",
      'role "b" is a member of role "g"',
    ],
    ["GRANT a TO a", "IncompatibleChange", 'role "a" is a member of role "a"'],
    [
      "GRANT g TO CURRENT_USER; ALTER GROUP CURRENT_USER ADD USER g",
      "IncompatibleChange",
      'role "CURRENT_USER" is a member of role "g"',
    ],
    [
      "GRANT pg_monitor TO pg_read_all_stats",
      "IncompatibleChange",
      'role "pg_monitor" is a member of role "pg_read_all_stats"',
    ],
    ["GRANT g TO PUBLIC", "UndeclaredRole", 'role "public" does not exist'],
    ["GRANT g TO a, missing", "UndeclaredRole", 'role "missing" does not exist'],
    ["GRANT g, missing TO a", "UndeclaredRole", 'role "missing" does not exist'],
    ["GRANT g TO a GRANTED BY missing", "UndeclaredRole", 'role "missing" does not exist'],
    ["REVOKE missing FROM a", "UndeclaredRole", 'role "missing" does not exist'],
    ["ALTER GROUP missing ADD USER a", "UndeclaredRole", 'role "missing" does not exist'],
    ["ALTER GROUP pg_monitor ADD USER a", "IncompatibleChange", "Cannot alter reserved roles."],
  ] as const) {
    const found = refused(`${roles} ${sql}`);
    assert.equal(found.length, 1, `${sql}: ${JSON.stringify(found)}`);
    assert.equal(found[0]![0], code, sql);
    assert.ok(found[0]![1]!.includes(message), `${sql}: ${found[0]![1]}`);
  }
});

test("a role that granted a membership is held back, and a rename follows the grantor", () => {
  assert.deepEqual(refused(`${chain} DROP ROLE b`), [
    [
      "DependentObject",
      'DROP ROLE b: role "b" cannot be dropped because some objects depend on it (privileges for membership of role c in role g)',
    ],
  ]);
  assert.deepEqual(refused(`${chain} DROP ROLE b, c`), []);
  assert.deepEqual(memberships(`${chain} ALTER ROLE b RENAME TO z; REVOKE g FROM c GRANTED BY z`), [
    "g<a by CURRENT_USER admin inherit set",
    "g<z by a admin inherit set",
  ]);
});

test("each granted role is altered, external roles are used, and a refusal changes nothing", () => {
  const sql = `DECLARE EXTERNAL ROLE bob; CREATE ROLE g; CREATE ROLE h;
    GRANT g, h TO bob; ALTER GROUP bob ADD USER g`;
  const found = refused(sql);
  assert.deepEqual(
    found.map(([code]) => code),
    ["IncompatibleChange"],
  );
  const accepted = sql.slice(0, sql.lastIndexOf(";"));
  assert.deepEqual(
    model(accepted).environment?.changes?.map(({ action, name }) => `${action} ${name}`),
    ["create g", "create h", "alter g", "alter h"],
  );
  const uses: ExternalUse[] = [];
  Effect.runSync(
    toDatabaseSchema(parse(accepted), "after", { onExternalUse: (use) => uses.push(use) }),
  );
  assert.equal(uses.length, 1);
});
