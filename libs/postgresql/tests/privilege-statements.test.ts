// ADR 0074 Decisions 5 and 10 (PGP-05-3): every GRANT and REVOKE target and ALTER LARGE OBJECT
// parse and are written back canonically; replay refuses the large-object statements and does not
// model the targets of the database yet.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { dialect, schema, toDatabaseSchema } from "../src/index.ts";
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
const rejected = (sql: string) =>
  Result.isFailure(Effect.runSync(Effect.result(documents.decode(sql))));
const refused = (sql: string) => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  return Result.isSuccess(result)
    ? []
    : result.failure.diagnostics.map((item) => [item.code, item.message]);
};

const forms = [
  "GRANT SELECT ON t TO r",
  "GRANT SELECT ON TABLE t, s.u TO r",
  "GRANT SELECT (a), UPDATE (a, b) ON t TO r",
  "GRANT INSERT (a), REFERENCES (a), DELETE (a), EXECUTE (a) ON s.t TO r",
  "GRANT ALL (a) ON t TO r",
  "GRANT ALL (a, b) ON TABLE t, u TO r WITH GRANT OPTION",
  "GRANT SELECT (a) ON SEQUENCE s TO r",
  "GRANT SELECT (a) ON DATABASE d TO r",
  "GRANT USAGE ON SEQUENCE s, app.s2 TO r",
  "GRANT SELECT ON ALL TABLES IN SCHEMA a, b TO r",
  "GRANT USAGE ON ALL SEQUENCES IN SCHEMA a TO r",
  "GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA a TO r",
  "GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA a TO r",
  "GRANT EXECUTE ON ALL ROUTINES IN SCHEMA a TO r",
  "GRANT USAGE ON DOMAIN app.d, e TO r",
  "GRANT USAGE ON TYPE app.t, u TO r",
  "GRANT USAGE ON FOREIGN DATA WRAPPER w, x TO r",
  "GRANT USAGE ON FOREIGN SERVER s TO r",
  "GRANT EXECUTE ON FUNCTION f, app.g(), h(INTEGER, IN a app.mood) TO r",
  "GRANT EXECUTE ON PROCEDURE p(INTEGER) TO r",
  "GRANT EXECUTE ON ROUTINE f TO r",
  "GRANT USAGE ON LANGUAGE plpgsql TO PUBLIC",
  "GRANT USAGE, CREATE ON SCHEMA a TO r GRANTED BY CURRENT_USER",
  "GRANT SELECT, UPDATE ON LARGE OBJECT 1, 2 TO r",
  "REVOKE GRANT OPTION FOR SELECT (a) ON TABLE t FROM r CASCADE",
  "REVOKE ALL ON ALL TABLES IN SCHEMA a FROM r",
  "REVOKE ALL ON LARGE OBJECT 16400 FROM r",
  "ALTER LARGE OBJECT 16400 OWNER TO r",
  "ALTER LARGE OBJECT 1 OWNER TO CURRENT_USER",
  // Unreserved words that are relation names when no name follows them.
  "GRANT SELECT ON type TO r",
  "GRANT SELECT ON sequence, large TO r",
  "GRANT SELECT ON schema.t TO r",
  "REVOKE SELECT ON database FROM r",
];

test("every privilege statement round-trips through canonical SQL", () => {
  for (const sql of forms) {
    const written = encode(sql);
    assert.equal(written, `${sql.replace("IN a app.mood", "IN a app.mood")};`);
    assert.deepEqual(nodes(written), nodes(sql), sql);
  }
});

test("the targets and privileges are typed", () => {
  const [grant] = nodes("GRANT ALL PRIVILEGES (a) ON app.t TO r");
  assert.deepEqual(grant, {
    _tag: "GrantPrivileges",
    grantees: [{ _tag: "Role", role: "r" }],
    privileges: { columns: ["a"] },
    target: { kind: "TABLE", objects: [{ name: "t", schema: "app" }] },
  });
  assert.deepEqual(nodes("ALTER LARGE OBJECT +5 OWNER TO R"), [
    { _tag: "AlterLargeObject", oid: "5", role: "r" },
  ]);
});

test("forms PostgreSQL's grammar refuses do not parse", () => {
  for (const sql of [
    "GRANT SELECT ON TO r",
    "GRANT SELECT () ON t TO r",
    "GRANT ALTER SYSTEM (a) ON PARAMETER work_mem TO r",
    "GRANT SELECT ON ALL TABLES a TO r",
    "GRANT SELECT ON ALL TYPES IN SCHEMA a TO r",
    "GRANT SELECT ON TABLE t",
    "GRANT SELECT ON LARGE OBJECT x TO r",
    "ALTER LARGE OBJECT x OWNER TO r",
    "ALTER LARGE OBJECT 1 OWNER r",
    "CREATE SCHEMA s GRANT r TO b",
    "CREATE SCHEMA s REVOKE SELECT ON t FROM r",
  ]) {
    assert.ok(rejected(sql), sql);
  }
});

test("command tags", () => {
  assert.deepEqual(
    parse("GRANT SELECT ON t TO r; REVOKE SELECT ON t FROM r; ALTER LARGE OBJECT 1 OWNER TO r").map(
      commandTag,
    ),
    ["GRANT", "REVOKE", "ALTER LARGE OBJECT"],
  );
});

const data = "large objects are data: change them from the application, not from a migration";

test("statements on large objects check their roles, then are refused", () => {
  for (const [sql, verb] of [
    ["ALTER LARGE OBJECT 7 OWNER TO r", "ALTER LARGE OBJECT 7"],
    ["GRANT SELECT ON LARGE OBJECT 7, 8 TO r, PUBLIC", "GRANT ON LARGE OBJECT 7, 8"],
    ["REVOKE ALL ON LARGE OBJECT 7 FROM r GRANTED BY CURRENT_USER", "REVOKE ON LARGE OBJECT 7"],
  ] as const) {
    assert.deepEqual(refused(`CREATE ROLE r; ${sql}`), [["OpaqueStatement", `${verb}: ${data}`]]);
    assert.deepEqual(
      refused(sql).map(([code]) => code),
      ["UndeclaredRole"],
      sql,
    );
  }
  assert.deepEqual(
    refused("GRANT SELECT ON LARGE OBJECT 7 TO PUBLIC GRANTED BY nobody").map(([code]) => code),
    ["UndeclaredRole"],
  );
});

test("the targets of the database are not modelled yet", () => {
  for (const [sql, verb] of [
    ["GRANT SELECT ON t TO PUBLIC", "GRANT ON TABLE t"],
    ["REVOKE ALL ON ALL TABLES IN SCHEMA a, b FROM PUBLIC", "REVOKE ON ALL TABLES IN SCHEMA a, b"],
    ["GRANT EXECUTE ON FUNCTION app.f(integer) TO PUBLIC", "GRANT ON FUNCTION app.f"],
  ] as const) {
    assert.deepEqual(
      refused(sql),
      [["NotModelledYet", `${verb}: the statement is not modelled yet`]],
      sql,
    );
  }
});

test("a column list on an object of the cluster is refused as PostgreSQL does", () => {
  for (const privileges of ["CONNECT (a)", "ALL (a)"]) {
    assert.deepEqual(refused(`CREATE DATABASE d; GRANT ${privileges} ON DATABASE d TO PUBLIC`), [
      ["IncompatibleChange", "GRANT ON DATABASE d: column privileges are only valid for relations"],
    ]);
  }
});

test("a grant needs the relation, type or schema it names", () => {
  const needs = (sql: string) =>
    dialect.schemaDependencies!(Effect.runSync(dialect.parse(sql))).needs.map((item) => item.label);
  assert.deepEqual(needs("GRANT SELECT ON TABLE a.t, u TO PUBLIC;"), [
    "relation a.t",
    "relation public.u",
  ]);
  assert.deepEqual(needs("REVOKE USAGE ON SEQUENCE s FROM PUBLIC;"), ["relation public.s"]);
  assert.deepEqual(needs("GRANT USAGE ON TYPE a.m TO PUBLIC;"), ["type a.m"]);
  assert.deepEqual(needs("GRANT USAGE ON DOMAIN d TO PUBLIC;"), ["type public.d"]);
  assert.deepEqual(needs("GRANT USAGE ON SCHEMA a, public TO PUBLIC;"), ["schema a"]);
  assert.deepEqual(needs("GRANT SELECT ON ALL TABLES IN SCHEMA a TO PUBLIC;"), ["schema a"]);
  assert.deepEqual(needs("GRANT EXECUTE ON FUNCTION f(app.mood) TO PUBLIC;"), ["type app.mood"]);
});
