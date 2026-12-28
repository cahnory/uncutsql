// CREATE SCHEMA with AUTHORIZATION and schema elements (ADR 0061 Decision 6.1, PGO-03-2).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { createSchema, schema, toDatabaseSchema } from "../src/index.ts";
import type { CreateSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { withRoles } from "./declared-roles.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const schemaDocument = document(schema, trivia);
const parse = (sql: string) => run(schemaDocument.decode(sql));

const roundTrip = (source: string, expected: string): CreateSchema => {
  const whole = document(createSchema as Codec<CreateSchema>, trivia);
  const value = run(whole.decode(source));
  const rendered = run(whole.encode(value));
  assert.equal(rendered, expected, source);
  assert.deepEqual(run(whole.decode(rendered)), value, source);
  return value;
};

const failure = (source: string): string => {
  const result = run(Effect.result(document(createSchema, trivia).decode(source)));
  assert.ok(Result.isFailure(result), `${source} should be rejected`);
  return String(result.failure);
};

const replay = (sql: string) => run(Effect.result(toDatabaseSchema(parse(withRoles(sql)))));
const convert = (sql: string): DatabaseSchema => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${Result.isFailure(result) ? JSON.stringify(result.failure.diagnostics) : ""}`,
  );
  return result.success;
};
const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} should fail`);
  return result.failure.diagnostics;
};

const relationNames = (model: DatabaseSchema, namespace: string) =>
  [...model.tables, ...(model.views ?? []), ...(model.sequences ?? [])]
    .filter((item) => item.identity.schema === namespace)
    .map((item) => item.name)
    .sort();

test("AUTHORIZATION reads a role or a role word, with or without a name", () => {
  assert.deepEqual(
    roundTrip("create schema s authorization Bob", "CREATE SCHEMA s AUTHORIZATION bob"),
    {
      _tag: "CreateSchema",
      authorization: "bob",
      ifNotExists: false,
      name: "s",
    },
  );
  roundTrip("CREATE SCHEMA AUTHORIZATION bob", "CREATE SCHEMA AUTHORIZATION bob");
  roundTrip(
    "CREATE SCHEMA IF NOT EXISTS AUTHORIZATION CURRENT_ROLE",
    "CREATE SCHEMA IF NOT EXISTS AUTHORIZATION CURRENT_ROLE",
  );
  roundTrip(
    "CREATE SCHEMA s AUTHORIZATION SESSION_USER",
    "CREATE SCHEMA s AUTHORIZATION SESSION_USER",
  );
  roundTrip(
    `CREATE SCHEMA s AUTHORIZATION "Mixed Role"`,
    `CREATE SCHEMA s AUTHORIZATION "Mixed Role"`,
  );
  failure("CREATE SCHEMA AUTHORIZATION");
});

test("schema elements keep their written order and encode canonically", () => {
  const value = roundTrip(
    "CREATE SCHEMA s CREATE VIEW v AS SELECT a FROM t CREATE TABLE t (a integer) CREATE INDEX i ON t (a) CREATE SEQUENCE q CREATE TRIGGER g BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION public.f() GRANT SELECT, UPDATE (a) ON TABLE t TO PUBLIC, GROUP g, bob WITH GRANT OPTION GRANTED BY CURRENT_USER",
    "CREATE SCHEMA s CREATE VIEW v AS SELECT a FROM t CREATE TABLE t (\n  a INTEGER\n) CREATE INDEX i ON t (a) CREATE SEQUENCE q CREATE TRIGGER g BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION public.f() GRANT SELECT, UPDATE (a) ON TABLE t TO PUBLIC, GROUP g, bob WITH GRANT OPTION GRANTED BY CURRENT_USER",
  );
  assert.deepEqual(
    value.elements?.map((element) => element._tag),
    [
      "CreateView",
      "CreateTable",
      "CreateIndex",
      "CreateSequence",
      "CreateTrigger",
      "GrantPrivileges",
    ],
  );
  const grant = value.elements?.at(-1);
  assert.deepEqual(grant, {
    _tag: "GrantPrivileges",
    grantedBy: "CURRENT_USER",
    grantees: [
      { _tag: "Public" },
      { _tag: "Role", group: true, role: "g" },
      { _tag: "Role", role: "bob" },
    ],
    grantOption: true,
    privileges: [{ name: "SELECT" }, { columns: ["a"], name: "UPDATE" }],
    target: { kind: "TABLE", objects: [{ name: "t" }], tableKeyword: true },
  });
  roundTrip(
    "CREATE SCHEMA s CREATE TABLE t (a int) GRANT ALL PRIVILEGES ON SEQUENCE q, s.r TO bob",
    "CREATE SCHEMA s CREATE TABLE t (\n  a INTEGER\n) GRANT ALL ON SEQUENCE q, s.r TO bob",
  );
  roundTrip(
    "CREATE SCHEMA s GRANT USAGE ON SCHEMA s TO bob",
    "CREATE SCHEMA s GRANT USAGE ON SCHEMA s TO bob",
  );
});

test("IF NOT EXISTS with elements, and other elements, are parse errors", () => {
  assert.match(
    failure("CREATE SCHEMA IF NOT EXISTS s CREATE TABLE t (a int)"),
    /without schema elements/,
  );
  assert.match(
    failure("CREATE SCHEMA s CREATE FUNCTION f() RETURNS int AS 'select 1' LANGUAGE sql"),
    /schema element/,
  );
  assert.match(failure("CREATE SCHEMA s GRANT r TO bob"), /schema element/);
});

test("elements replay by kind, in the new schema, which comes first for names", () => {
  const model = convert(
    "CREATE SCHEMA s CREATE VIEW v AS SELECT a FROM t CREATE INDEX i ON t (a) CREATE TABLE t (a int DEFAULT nextval('q'), b int REFERENCES t2 (b)) CREATE TABLE t2 (b int PRIMARY KEY) CREATE SEQUENCE q",
  );
  assert.deepEqual(relationNames(model, "s"), ["q", "t", "t2", "v"]);
  assert.equal(
    model.tables.find((item) => item.name === "t")?.indexes?.some((index) => index.name === "i"),
    true,
  );
});

test("an element of another schema is refused with PostgreSQL's 42P15 message", () => {
  for (const sql of [
    "CREATE SCHEMA s CREATE TABLE other.t (a int)",
    "CREATE SCHEMA s CREATE TABLE s.t (a int) CREATE VIEW public.v AS SELECT 1",
  ]) {
    const [first] = diagnostics(sql);
    assert.equal(first?.code, "IncompatibleChange");
    assert.match(
      first?.message ?? "",
      /^CREATE specifies a schema \((other|public)\) different from the one being created \(s\)$/,
    );
  }
  assert.equal(
    relationNames(convert("CREATE SCHEMA s9 CREATE TABLE s9.t (a int)"), "s9").length,
    1,
  );
});

test("the owner is an option, and a role word leaves it absent", () => {
  const owned = convert("CREATE SCHEMA s AUTHORIZATION bob");
  assert.equal(
    owned.namespaces?.find((item) => item.name === "s")?.options?.["postgresql:owner"],
    "bob",
  );
  const named = convert("CREATE SCHEMA AUTHORIZATION bob CREATE TABLE t (a int)");
  assert.deepEqual(relationNames(named, "bob"), ["t"]);
  const word = convert("CREATE SCHEMA s AUTHORIZATION CURRENT_USER");
  assert.deepEqual(word.namespaces?.find((item) => item.name === "s")?.options, {});
  assert.equal(
    diagnostics(
      "CREATE SCHEMA s AUTHORIZATION bob; CREATE SCHEMA IF NOT EXISTS s AUTHORIZATION alice",
    )[0]?.code,
    "IgnoredIfNotExists",
  );
});

test("an unnamed role word is refused: the schema's name depends on the environment", () => {
  for (const word of ["CURRENT_USER", "CURRENT_ROLE", "SESSION_USER"]) {
    for (const sql of [
      `CREATE SCHEMA AUTHORIZATION ${word}`,
      `CREATE SCHEMA IF NOT EXISTS AUTHORIZATION ${word}`,
      `CREATE SCHEMA AUTHORIZATION ${word} CREATE TABLE t (a int)`,
    ]) {
      const [problem, ...others] = diagnostics(sql);
      assert.equal(problem?.code, "OpaqueStatement", sql);
      assert.equal(
        problem?.message,
        `CREATE SCHEMA AUTHORIZATION ${word}: write the schema's name: CREATE SCHEMA name AUTHORIZATION CURRENT_USER`,
      );
      assert.deepEqual(others, [], sql);
    }
  }
});
