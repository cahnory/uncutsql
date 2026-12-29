import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import { composeFlows } from "@uncutsql/core";
import type { StatementFlow, ValueExpression } from "@uncutsql/core";

import { dialect, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

// ADR 0048 Decision 9: mutations of MySQL data statements.

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (source: string) => run(document(schema, trivia).decode(source));
const model = (sql: string) => run(toDatabaseSchema(parse(sql)));

const tables = `CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT, s VARCHAR(10));
CREATE TABLE u (id INT PRIMARY KEY, a INT, b INT, s VARCHAR(10));`;

const flowsOf = (script: string) =>
  run(dialect.toDataFlow!(parse(`${tables}\n${script}`))).slice(parse(tables).length);

/** What the flows leave in the tables, apart from where they are written. */
const netOf = (flows: readonly StatementFlow[]) =>
  JSON.parse(
    JSON.stringify(composeFlows({ flows, schema: model(tables) }), (key, value) =>
      key === "statement" || key === "document" || key === "domain" ? undefined : value,
    ),
  ) as unknown;
const net = (statement: string) => netOf(flowsOf(`${statement};`));

const layouts: Record<string, (sql: string) => string> = {
  "block comments": (sql) => sql.replaceAll(" ", " /* note */ "),
  "line comments": (sql) => sql.replaceAll(" ", " -- note\n"),
  "lower case": (sql) => sql.toLowerCase(),
  "quoted names": (sql) => sql.replaceAll(/\b[abstu]\b/g, "`$&`"),
  whitespace: (sql) => sql.replaceAll(" ", "\n\t  "),
};

const update = "UPDATE t SET a = b, b = a WHERE id > 1";
const statements: Record<string, Record<string, string>> = {
  [update]: {
    "a dropped condition": "UPDATE t SET a = b, b = a",
    "a wrong column": "UPDATE t SET a = id, b = a WHERE id > 1",
    "a wrong target": "UPDATE u SET a = b, b = a WHERE id > 1",
    "a wrong written column": "UPDATE t SET a = b, id = a WHERE id > 1",
  },
  "DELETE FROM t WHERE a = 1": {
    "a dropped condition": "DELETE FROM t",
    "a wrong column": "DELETE FROM t WHERE b = 1",
    "a wrong target": "DELETE FROM u WHERE a = 1",
  },
  "INSERT INTO t (id, a) VALUES (1, 2)": {
    "a wrong column": "INSERT INTO t (id, b) VALUES (1, 2)",
    "a wrong target": "INSERT INTO u (id, a) VALUES (1, 2)",
  },
  "TRUNCATE TABLE t": { "a wrong target": "TRUNCATE TABLE u" },
};

for (const [statement, mutations] of Object.entries(statements)) {
  test(`mysql: superficial mutations of ${statement} leave the flows`, () => {
    for (const [mutation, layout] of Object.entries(layouts)) {
      const mutated = layout(statement);
      assert.notEqual(mutated, statement, mutation);
      assert.deepEqual(net(mutated), net(statement), mutation);
    }
  });

  test(`mysql: mutations of ${statement} change the flows`, () => {
    for (const [mutation, mutated] of Object.entries(mutations)) {
      assert.notDeepEqual(net(mutated), net(statement), mutation);
    }
  });
}

test("mysql: a plain read in place of a version changes the flows", () => {
  const flows = flowsOf(`${update};`);
  let versions = 0;
  const plain = JSON.parse(JSON.stringify(flows), (key, value: ValueExpression) => {
    if (key === "version") {
      versions += 1;
      return undefined;
    }
    return value;
  }) as readonly StatementFlow[];
  assert.equal(versions, 1);
  assert.notDeepEqual(netOf(plain), netOf(flows));
});
