// Static replay of the ALTER TABLE and DROP TABLE forms where MariaDB differs from MySQL
// (ADR 0036 S6-5).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";
import { dialect as mysql } from "@uncutsql/mysql";
import type { Statement } from "@uncutsql/mysql";

import { dialect } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const replay = (script: string) =>
  run(Effect.result(Effect.flatMap(dialect.parse(script), (ast) => dialect.toDatabaseSchema(ast))));

const diagnostics = (script: string): readonly string[] => {
  const result = replay(script);
  assert.ok(Result.isFailure(result), script);
  const failure = result.failure as {
    readonly diagnostics: readonly { readonly code: string; readonly message: string }[];
  };
  return failure.diagnostics.map((item) => `${item.code}: ${item.message}`);
};

const parent = "CREATE TABLE p (id INT PRIMARY KEY, u INT, UNIQUE KEY pu (u));";

test("DROP CONSTRAINT formats to a fixed point; MySQL's grammar does not read it", () => {
  const text = run(
    dialect.format!(run(dialect.parse("alter table t drop constraint `c`, add check (a)"))),
  );
  assert.equal(text, "ALTER TABLE t DROP CONSTRAINT c, ADD CHECK (a);");
  const refused = run(Effect.result(mysql.parse("ALTER TABLE t DROP CONSTRAINT c")));
  assert.ok(Result.isFailure(refused));
  assert.match(refused.failure.message, /DROP CONSTRAINT at 1:15 is not supported yet/);
  assert.ok(Result.isFailure(run(Effect.result(mysql.format!(run(dialect.parse(text)))))));
});

test("DROP CONSTRAINT drops a table CHECK only", () => {
  const table = `${parent} CREATE TABLE t (a INT CHECK (a > 0), b INT, UNIQUE KEY k (b), CONSTRAINT f FOREIGN KEY (b) REFERENCES p (id));`;
  for (const [action, expected] of [
    ["DROP CONSTRAINT nothing", /nothing is not a CHECK of t/],
    ["DROP CONSTRAINT a", /only redefining the column removes/],
    ["DROP CHECK a", /only redefining the column removes/],
    ["DROP CONSTRAINT f", /not supported yet/],
    ["DROP CONSTRAINT k", /not supported yet/],
  ] as const) {
    const found = diagnostics(`${table} ALTER TABLE t ${action}`);
    assert.equal(found.length, 1, action);
    assert.match(found[0]!, /^UndeclaredConstraint: /, action);
    assert.match(found[0]!, expected, action);
  }
});

test("DROP TABLE of a list needs each child before its parent", () => {
  const tables = `${parent} CREATE TABLE c (a INT, FOREIGN KEY (a) REFERENCES p (id));`;
  assert.ok(Result.isSuccess(replay(`${tables} DROP TABLE c, p`)));
  assert.match(diagnostics(`${tables} DROP TABLE p, c`)[0]!, /^DependentObject: DROP TABLE p/);
});

test("an added CHECK may not take a name the statement declares", () => {
  assert.ok(
    Result.isSuccess(
      replay(
        "CREATE TABLE t (a INT, CHECK (a > 0)); ALTER TABLE t ADD CHECK (a > 1), ADD CONSTRAINT CONSTRAINT_2 CHECK (a > 2); ALTER TABLE t DROP CONSTRAINT CONSTRAINT_3",
      ),
    ),
  );
});

test("a column CHECK that reads another column refuses that column's drop", () => {
  const found = diagnostics(
    "CREATE TABLE t (a INT, b INT, d INT CHECK (b > 0)); ALTER TABLE t DROP COLUMN b",
  );
  assert.equal(found.length, 1);
  assert.match(found[0]!, /^DependentObject/);
  assert.ok(
    Result.isSuccess(
      replay("CREATE TABLE t (a INT, b INT CHECK (b > 0)); ALTER TABLE t DROP COLUMN b"),
    ),
  );
});

test("a hand-built DELETE fails closed in the shared walk; MariaDB gains no data statement", () => {
  // MariaDB shares mysqlModel's walk (model.ts), so the internal Delete tag reaches the same
  // switch: without an internal data handler it must fail closed, and the public grammar still
  // rejects DELETE FROM.
  const parsed = run(Effect.result(dialect.parse("CREATE TABLE t (id INT)")));
  assert.ok(Result.isSuccess(parsed), "the DDL document is refused");
  const result = run(
    Effect.result(
      dialect.toDatabaseSchema([
        ...parsed.success,
        { _tag: "Delete", table: { name: "t" } } as unknown as Statement,
      ]),
    ),
  );
  assert.ok(Result.isFailure(result), "the hand-built Delete is accepted");
  const failure = result.failure as SchemaDiffError;
  assert.equal(failure.diagnostics.length, 1, JSON.stringify(failure.diagnostics));
  assert.equal(failure.diagnostics[0]!.code, "NotModelledYet");
  assert.equal(
    failure.diagnostics[0]!.message,
    "DELETE FROM t: data statements are not supported yet",
  );
  assert.equal(failure.diagnostics[0]!.statement, 1);
  // The public grammar still rejects the form.
  const refused = run(Effect.result(dialect.parse("DELETE FROM t")));
  assert.ok(Result.isFailure(refused), "DELETE FROM is accepted by the public grammar");
});

test("a hand-built INSERT fails closed in the shared walk; MariaDB gains no data statement", () => {
  // MariaDB shares mysqlModel/toDatabaseSchema, so the internal Insert tag reaches the same
  // switch: without an internal data handler it must fail closed, and the public grammar still
  // rejects INSERT INTO.
  const parsed = run(Effect.result(dialect.parse("CREATE TABLE t (id INT)")));
  assert.ok(Result.isSuccess(parsed), "the DDL document is refused");
  const result = run(
    Effect.result(
      dialect.toDatabaseSchema([
        ...parsed.success,
        {
          _tag: "Insert",
          columns: ["id"],
          table: { name: "t" },
          values: [{ _tag: "Integer", text: "1" }],
        } as unknown as Statement,
      ]),
    ),
  );
  assert.ok(Result.isFailure(result), "the hand-built Insert is accepted");
  const failure = result.failure as SchemaDiffError;
  assert.equal(failure.diagnostics.length, 1, JSON.stringify(failure.diagnostics));
  assert.equal(failure.diagnostics[0]!.code, "NotModelledYet");
  assert.equal(
    failure.diagnostics[0]!.message,
    "INSERT INTO t: data statements are not supported yet",
  );
  assert.equal(failure.diagnostics[0]!.statement, 1);
  // The public grammar still rejects the form with its own exact diagnostic.
  const refused = run(Effect.result(dialect.parse("INSERT INTO t VALUES (1)")));
  assert.ok(Result.isFailure(refused), "INSERT INTO is accepted by the public grammar");
  assert.equal(refused.failure.message, "The INSERT INTO statement at 1:1 is not supported yet");
});
