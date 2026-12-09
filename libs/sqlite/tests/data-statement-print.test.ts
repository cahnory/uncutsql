// Canonical prints of data statements (ADR 0046 Decision 3, DMG-05-1): spellings of one statement
// print identically, and a print re-parses to itself.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DataStatementUse } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const structure = "CREATE TABLE t (id INTEGER PRIMARY KEY, a, b); CREATE TABLE u (x, y);\n";

const prints = (sql: string): string[] => {
  const found: DataStatementUse[] = [];
  const ast = Effect.runSync(dialect.parse(`${structure}${sql}`));
  Effect.runSync(dialect.toDatabaseSchema(ast, "after", { onDataStatement: (u) => found.push(u) }));
  return found.map((use) => use.print);
};

const groups: Record<string, string[]> = {
  delete: [
    "DELETE FROM t WHERE a = 1;",
    "delete  from t where a=1",
    "DELETE FROM t WHERE (a = 1);",
  ],
  "delete all": ["DELETE FROM t;", "delete from t"],
  "insert default values": ["INSERT INTO t DEFAULT VALUES;", "insert into t default  values"],
  "insert on conflict": [
    "INSERT INTO t (id, a) VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET a = excluded.a;",
    "insert into t(id,a) values(1,2) on conflict(id) do update set a=excluded.a",
    "INSERT INTO t (id, a) VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET a = excluded.a /* c */;",
  ],
  "insert on conflict do nothing": [
    "INSERT INTO t (id, a) VALUES (1, 2) ON CONFLICT DO NOTHING;",
    "insert into t (id,a) values (1,2) on conflict do nothing",
  ],
  "insert query": [
    "INSERT INTO t (a, b) SELECT x, y FROM u WHERE x > 1;",
    "insert into t (a,b) select x,y from u where x>1",
    "INSERT INTO t (a, b) SELECT x, y FROM u WHERE (x > 1);",
  ],
  "insert values": [
    "INSERT INTO t (id, a) VALUES (1, 'x'), (2, 'y');",
    "insert  into t(id,a)\n values (1,'x'),\n (2,'y')",
    "INSERT /* c */ INTO t (id, a) -- c\n VALUES (1, 'x'), (2, 'y');",
  ],
  select: [
    "SELECT a, b FROM t WHERE id > 1 ORDER BY a LIMIT 2;",
    "select a,b from t where id>1 order by a limit 2",
    "SELECT a, b FROM t /* c */ WHERE (id > 1) ORDER BY a LIMIT 2",
  ],
  "select join": [
    "SELECT t.a FROM t JOIN u ON u.x = t.id;",
    "select t.a from t join u on u.x=t.id",
  ],
  update: [
    "UPDATE t SET a = 1, b = 2 WHERE id = 3;",
    "update t set a=1,b=2 where id=3",
    "UPDATE t -- c\n SET a = 1, /* c */ b = 2 WHERE (id = 3)",
  ],
  "update from": [
    "UPDATE t SET a = u.x FROM u WHERE t.id = u.y;",
    "update t set a = u.x from u where t.id=u.y",
  ],
};

for (const [name, spellings] of Object.entries(groups)) {
  test(`${name}: spellings print identically and stably`, () => {
    const results = spellings.map((sql) => {
      const found = prints(sql);
      assert.equal(found.length, 1, sql);
      return found[0]!;
    });
    for (const [index, print] of results.entries()) {
      assert.equal(print, results[0], spellings[index]);
    }
    assert.deepEqual(prints(results[0]!), [results[0]], "print is stable");
  });
}

// Spellings the AST keeps apart print differently, and each print is stable on its own.
test("spellings the AST distinguishes print differently", () => {
  const pairs = [
    ["DELETE FROM t", "DELETE FROM main.t"],
    ["UPDATE t SET a = 1", "UPDATE main.t SET a = 1"],
    ["SELECT a FROM t", "SELECT a FROM t AS t"],
    ["SELECT t.a FROM t JOIN u ON u.x = t.id", "SELECT t.a FROM t INNER JOIN u ON u.x = t.id"],
  ] as const;
  for (const [left, right] of pairs) {
    const [a, b] = [prints(left)[0]!, prints(right)[0]!];
    assert.notEqual(a, b, right);
    assert.deepEqual(prints(b), [b]);
  }
});
