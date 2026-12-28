// ADR 0075 Decision 5.4 (PGS-03-7): `session_replication_role` decides which triggers, rules and
// foreign-key actions a data flow has, and `row_security = off` keeps the policy filter.
// PostgreSQL's side is in native/session-settings.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseTable } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { foreignKeyActions } from "../src/model/partition-foreign-keys.ts";
import { firesIn } from "../src/model/trigger-states.ts";
import type { ReplicationRole, TriggerState } from "../src/model/trigger-states.ts";

const base = `CREATE TABLE p (a int PRIMARY KEY);
CREATE TABLE c (a int REFERENCES p ON DELETE CASCADE);
CREATE TABLE t (a int);
CREATE TABLE u (a int);
CREATE TABLE log (a int);
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TRIGGER g AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();
CREATE RULE r AS ON INSERT TO u DO ALSO INSERT INTO log VALUES (NEW.a);
`;

const flowsOf = (sql: string) =>
  Effect.runSync(
    Effect.flatMap(dialect.parse(`${base}${sql};`), (ast) => dialect.toDataFlow!(ast)),
  ).filter((flow) => flow._tag === "DataFlow");

const last = (sql: string) => flowsOf(sql).at(-1)!;

const cascades = (sql: string) => {
  const { sideWrites } = last(`${sql}; DELETE FROM p`);
  assert.ok(sideWrites !== "every table");
  return sideWrites.map((table) => table.name).join() === "c";
};

const roles: readonly ReplicationRole[] = ["origin", "local", "replica"];

/** The states, as the statements name them, with the roles each one fires in. */
const states: readonly (readonly [string, TriggerState | undefined, readonly ReplicationRole[]])[] =
  [
    ["ENABLE", undefined, ["origin", "local"]],
    ["ENABLE REPLICA", "replica", ["replica"]],
    ["ENABLE ALWAYS", "always", roles],
    ["DISABLE", "disabled", []],
  ];

test("a user trigger and a rule fire by their state and the role at the statement", () => {
  for (const [mode, state, fired] of states) {
    for (const role of roles) {
      const set = `SET session_replication_role = ${role}`;
      const label = `${mode} in ${role}`;
      const expected = fired.includes(role);
      assert.equal(firesIn(state, role), expected, label);

      const triggered = last(`ALTER TABLE t ${mode} TRIGGER g; ${set}; INSERT INTO t VALUES (1)`);
      assert.equal(triggered.sideWrites === "every table", expected, label);
      assert.equal(
        triggered.costs?.some((item) => item._tag === "TriggersFire") ?? false,
        expected,
        label,
      );

      const ruled = flowsOf(`ALTER TABLE u ${mode} RULE r; ${set}; INSERT INTO u VALUES (1)`);
      assert.equal(
        ruled.some((flow) => flow.target?.name === "log"),
        expected,
        label,
      );
    }
  }
});

test("a MERGE is refused only by the rules that fire in the role", () => {
  const merge = `MERGE INTO u USING t ON u.a = t.a WHEN MATCHED THEN DELETE`;
  const refused = (sql: string) =>
    Result.isFailure(
      Effect.runSync(
        Effect.result(
          Effect.flatMap(dialect.parse(`${base}${sql};`), (ast) =>
            dialect.toDatabaseSchema(ast, "after"),
          ),
        ),
      ),
    );
  assert.equal(refused(merge), true);
  assert.equal(refused(`SET session_replication_role = replica; ${merge}`), false);
  assert.equal(
    refused(
      `ALTER TABLE u ENABLE REPLICA RULE r; SET session_replication_role = replica; ${merge}`,
    ),
    true,
  );
});

test("under replica a foreign key with default triggers runs no action", () => {
  assert.equal(cascades("SELECT 1"), true);
  assert.equal(cascades("SET session_replication_role = local"), true);
  assert.equal(cascades("SET session_replication_role = replica"), false);
  assert.equal(cascades("SELECT set_config('session_replication_role', 'replica', false)"), false);
});

// Statements cannot set an internal trigger to `replica` or `always`: a model can hold them.
test("foreign-key actions follow the state of the action triggers and the role", () => {
  for (const [, state, fired] of states) {
    for (const role of roles) {
      const child = {
        columns: [],
        constraints: [
          {
            kind: "ForeignKey",
            properties: {
              columns: ["a"],
              onDelete: "CASCADE",
              referencedColumns: ["a"],
              schema: "public",
              table: "p",
              ...(state === undefined ? {} : { actionTriggers: state }),
            },
          },
        ],
        identity: { name: "c", schema: "public" },
        name: "c",
      } as unknown as DatabaseTable;
      const found = foreignKeyActions(
        { externalTables: [], relations: new Map([["c", child]]), replicationRole: role },
        { kind: "delete", table: { name: "p", schema: "public" } },
      );
      assert.equal(found.length === 1, fired.includes(role), `${state} in ${role}`);
    }
  }
});

test("the role lasts as SET and SET LOCAL do, and a rollback gives it back", () => {
  const set = "SET session_replication_role = replica";
  const local = "SET LOCAL session_replication_role = replica";
  assert.equal(cascades(local), true);
  assert.equal(cascades(`BEGIN; ${local}`), false);
  assert.equal(cascades(`BEGIN; ${local}; COMMIT AND CHAIN`), true);
  assert.equal(cascades(`BEGIN; ${set}; ROLLBACK AND CHAIN`), true);
  assert.equal(cascades(`BEGIN; SAVEPOINT s; ${local}; ROLLBACK TO s`), true);
  assert.equal(cascades(`${set}; RESET session_replication_role`), true);
});

test("under row_security = off the flows keep the policy filter and may abort", () => {
  const secured = `ALTER TABLE t ENABLE ROW LEVEL SECURITY;
    CREATE POLICY q ON t USING (a > 0)`;
  for (const sql of [
    "INSERT INTO log SELECT a FROM t",
    "INSERT INTO t VALUES (1)",
    "UPDATE t SET a = 1",
    "DELETE FROM t",
    "MERGE INTO log USING t ON log.a = t.a WHEN MATCHED THEN DELETE",
  ]) {
    const on = flowsOf(`${secured}; ${sql}`);
    const off = flowsOf(`${secured}; SET row_security = off; ${sql}`);
    const strip = (flows: typeof on) => flows.map((flow) => ({ ...flow, statement: 0 }));
    assert.deepEqual(strip(off), strip(on), sql);
    assert.ok(
      off.every((flow) => flow.mayAbort),
      sql,
    );
  }
  const read = last(`${secured}; SET row_security = off; INSERT INTO log SELECT a FROM t`);
  assert.equal(read.rows.shape._tag, "Filtered");
});
