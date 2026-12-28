// Canonical prints of data statements (ADR 0046 Decision 3, DMG-05-1): spellings of one statement
// print identically, and a print re-parses to itself.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DataStatementUse } from "@uncutsql/core";
import { dialect, grammar } from "@uncutsql/postgresql";

const structure =
  'CREATE TABLE t (id integer PRIMARY KEY, a integer, b text); CREATE TABLE u (x integer, y integer); CREATE TYPE inner_t AS (g integer); CREATE TYPE outer_t AS (f inner_t[]); CREATE TABLE c (id integer, a integer[], b outer_t); CREATE UNIQUE INDEX t_b ON t (lower(b), b COLLATE "C" text_pattern_ops);\n';

const prints = (sql: string): string[] => {
  // MERGE is not modelled yet, so replay tells no print of it.
  if (/^merge\b/i.test(sql)) {
    return Effect.runSync(dialect.parse(sql)).map((statement) =>
      Effect.runSync(grammar.statement.encode(statement)),
    );
  }
  const found: DataStatementUse[] = [];
  // LOCK TABLE runs only inside a transaction block.
  const block = /^lock\b/i.test(sql) ? "BEGIN;\n" : "";
  const run = Effect.flatMap(dialect.parse(`${structure}${block}${sql}`), (ast) =>
    dialect.toDatabaseSchema(ast, "after", { onDataStatement: (u) => found.push(u) }),
  );
  Effect.runSync(run);
  return found.map((use) => use.print);
};

const groups: Record<string, string[]> = {
  delete: [
    "DELETE FROM t WHERE a = 1;",
    "delete  from t where a=1",
    "DELETE FROM t WHERE (a = 1);",
  ],
  "delete all": ["DELETE FROM t;", "delete from t"],
  "delete returning": [
    "DELETE FROM t RETURNING *;",
    "delete from t returning *",
    "DELETE FROM t /* c */ RETURNING /* c */ *",
  ],
  "delete star": ["DELETE FROM t;", "delete from t *"],
  "delete using": [
    "DELETE FROM t USING u WHERE t.id = u.x;",
    "delete from t using u where t.id=u.x",
  ],
  "insert alias": ["INSERT INTO t AS x (a) VALUES (1);", "insert into t as x(a) values(1)"],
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
  "insert overriding system value": [
    "INSERT INTO t (id, a) OVERRIDING SYSTEM VALUE VALUES (1, 2);",
    "insert into t(id,a) overriding  system value values(1,2)",
    "INSERT INTO t (id, a) OVERRIDING /* c */ SYSTEM VALUE VALUES (1, 2);",
  ],
  "insert overriding user value": [
    "INSERT INTO t (id, a) OVERRIDING USER VALUE SELECT x, y FROM u;",
    "insert into t (id,a) overriding user\nvalue select x,y from u",
  ],
  "insert parenthesized query": [
    "INSERT INTO t SELECT 1 UNION SELECT 2;",
    "insert into t ((select 1) union (select 2))",
  ],
  "insert query": [
    "INSERT INTO t (a, b) SELECT x, 'k' FROM u WHERE x > 1;",
    "insert into t (a,b) select x,'k' from u where x>1",
    "INSERT INTO t (a, b) SELECT x, 'k' FROM u WHERE (x > 1);",
  ],
  "insert query returning": [
    "INSERT INTO t (a) SELECT x FROM u RETURNING old.a, new.*;",
    "insert into t(a) select x from u returning old.a,new.*",
  ],
  "insert returning": [
    "INSERT INTO t (a) VALUES (1) ON CONFLICT DO NOTHING RETURNING a AS x, a + 1 AS y, t.*, public.t.*;",
    "insert into t(a) values(1) on conflict do nothing returning a x,(a+1) y,t . *,public.t.*",
  ],
  "insert subscript": [
    "INSERT INTO c (a[1], b.f) VALUES (1, 2);",
    "insert into c(a[1],b.f)values(1,2)",
  ],
  "insert table": ["INSERT INTO t (id, a) TABLE u;", "insert into t(id,a) table u *"],
  "insert values": [
    "INSERT INTO t (id, a) VALUES (1, 2), (3, 4);",
    "insert  into t(id,a)\n values (1,2),\n (3,4)",
    "INSERT /* c */ INTO t (id, a) -- c\n VALUES (1, 2), (3, 4);",
  ],
  "insert values with clauses": [
    "INSERT INTO t (id) VALUES (1), (2) ORDER BY 1 LIMIT 1;",
    "insert into t(id) (values(1),(2)) order by 1 limit 1",
  ],
  lock: ["LOCK TABLE t IN ACCESS EXCLUSIVE MODE;", "lock table t in access exclusive mode"],
  "merge actions": [
    "MERGE INTO t USING u ON t.a = u.a WHEN MATCHED AND u.b > 0 THEN UPDATE SET b = u.b, (c, d) = (1, DEFAULT), e[1] = 2 WHEN MATCHED THEN DELETE WHEN NOT MATCHED BY SOURCE AND t.a > 1 THEN DO NOTHING WHEN NOT MATCHED THEN INSERT (a, b) VALUES (u.a, DEFAULT);",
    "merge into t * using u * on (t.a=u.a) when matched and u.b>0 then update set b=u.b,(c,d)=row(1,default),e[1]=2 when matched then delete when not matched by source and t.a>1 then do nothing when not matched by target then insert(a,b)values(u.a,default)",
  ],
  "merge default values": [
    "MERGE INTO t USING u ON t.a = u.a WHEN NOT MATCHED AND u.a > 0 THEN INSERT DEFAULT VALUES WHEN NOT MATCHED THEN DO NOTHING;",
    "merge into t using u on t.a=u.a when not matched by target and u.a>0 then insert default values when not matched then do nothing",
  ],
  "merge insert overriding": [
    "MERGE INTO t USING u ON t.a = u.a WHEN NOT MATCHED AND u.a > 0 THEN INSERT OVERRIDING SYSTEM VALUE VALUES (u.a) WHEN NOT MATCHED THEN INSERT (a) OVERRIDING USER VALUE VALUES (1);",
    "merge into t using u on t.a=u.a when not matched and u.a>0 then insert overriding system value values(u.a) when not matched then insert(a)overriding user value values(1)",
  ],
  "merge joined source": [
    "MERGE INTO t USING u INNER JOIN v ON u.a = v.a ON t.a = u.a WHEN MATCHED THEN DELETE;",
    "merge into t using u inner join v on u.a=v.a on t.a=u.a when matched then delete",
  ],
  "merge query source": [
    "MERGE INTO ONLY public.t AS x USING (SELECT a FROM u) AS s (k) ON x.a = s.k WHEN MATCHED THEN DELETE;",
    "merge into only (public.t) x using (select a from u) s(k) on x.a=s.k when matched then delete",
  ],
  "merge returning": [
    "MERGE INTO t USING u ON t.a = u.a WHEN MATCHED THEN DELETE RETURNING WITH (OLD AS o) merge_action() AS m, o.a, lower(merge_action()), (SELECT merge_action()), t.*;",
    "MERGE INTO t USING u ON t.a = u.a when matched then delete returning with(old as o) merge_action ( ) m,o.a,lower(merge_action()),(select merge_action()),t.*",
  ],
  "on conflict expression": [
    'INSERT INTO t (id) VALUES (1) ON CONFLICT (lower(b), b COLLATE "C" text_pattern_ops) DO NOTHING;',
    'insert into t(id) values(1) on conflict((lower(b)), (b) collate "C" text_pattern_ops) do nothing',
  ],
  "on conflict on constraint": [
    "INSERT INTO t (id) VALUES (1) ON CONFLICT ON CONSTRAINT t_pkey DO NOTHING;",
    "insert into t(id) values(1) on  conflict on constraint t_pkey do nothing",
  ],
  query: [
    "SELECT a FROM t WHERE a = 1;",
    "select a from t where (a=1)",
    "(SELECT a FROM t WHERE a = 1)",
  ],
  "query compound": ["TABLE u UNION VALUES (1, 2);", "(table u) union distinct (values (1,2))"],
  "query empty list": ["SELECT FROM t;", "select all from t"],
  "query table": ["TABLE t;", "table t *", "(table t)"],
  "query values": ["VALUES (1, 'a');", "values(1,'a')"],
  "returning with": [
    "UPDATE t SET a = 1 RETURNING WITH (OLD AS o, NEW AS n) o.a, n.*;",
    "update t set a=1 returning with(new as n,old as o) o.a,n.*",
  ],
  "returning with one alias": [
    "DELETE FROM t RETURNING WITH (OLD AS o) o.a;",
    "delete from t returning with ( old as o ) o.a",
  ],
  "row set": ["UPDATE t SET (a, b) = (1, DEFAULT);", "update t set (a,b) = row(1, default)"],
  "row set from a query": [
    "UPDATE t SET (a, b) = (SELECT x, 'k' FROM u);",
    "update t set (a,b)=((select x,'k' from u))",
  ],
  "row set of one column": ["UPDATE t SET (a) = ROW (1);", "update t set(a)=row(1)"],
  "subscript and subfield set": [
    "UPDATE c SET a[1] = 1, a[2:] = 2, a[:3] = 3, b.f[1].g = 4;",
    "update c set a [ 1 ]=1, a[2 :]=2, a[: 3]=3, b . f [1] . g=4",
  ],
  truncate: [
    "TRUNCATE t;",
    "TRUNCATE TABLE t;",
    "truncate  table t",
    "TRUNCATE /* c */ t",
    "TRUNCATE t *",
    "TRUNCATE t CONTINUE IDENTITY",
    "TRUNCATE t RESTRICT",
    "TRUNCATE TABLE t * CONTINUE IDENTITY RESTRICT",
  ],
  "truncate cascade": ["TRUNCATE t CASCADE;", "truncate table t * continue identity cascade"],
  "truncate only": ["TRUNCATE ONLY t;", "truncate table only (t)", "TRUNCATE ONLY ( t ) RESTRICT"],
  "truncate restart identity": [
    "TRUNCATE t RESTART IDENTITY;",
    "truncate t restart  identity restrict",
  ],
  "truncate several tables": ["TRUNCATE t, u;", "truncate table t,u"],
  update: [
    "UPDATE t SET a = 1, b = 'x' WHERE id = 3;",
    "update t set a=1,b='x' where id=3",
    "UPDATE t -- c\n SET a = 1, /* c */ b = 'x' WHERE (id = 3)",
  ],
  "update alias": ["UPDATE t AS z SET a = 1;", "UPDATE t z SET a = 1;", "update t as z set a = 1"],
  "update every from item": [
    "UPDATE t SET a = d.k FROM u, (SELECT 1 AS k) AS d, generate_series(1, 2) AS g;",
    "update t set a=d.k from u,(select 1 as k) d,generate_series(1,2) g",
  ],
  "update from": [
    "UPDATE t SET a = u.x FROM u WHERE t.id = u.y;",
    "update t set a = u.x from u where t.id=u.y",
  ],
  "update from returning": [
    "UPDATE t SET a = u.x FROM u WHERE t.id = u.y RETURNING t.a, u.*;",
    "update t set a=u.x from u where t.id=u.y returning t.a,u.*",
  ],
  "update star": ["UPDATE t SET a = 1;", "UPDATE t * SET a = 1;"],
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
    ["DELETE FROM t", "DELETE FROM public.t"],
    ["UPDATE t SET a = 1", "UPDATE public.t SET a = 1"],
    ["DELETE FROM t", "DELETE FROM ONLY t"],
    ["TRUNCATE t", "TRUNCATE ONLY t"],
    ["TRUNCATE t", "TRUNCATE t RESTART IDENTITY"],
    ["TRUNCATE t", "TRUNCATE t CASCADE"],
    ["INSERT INTO t VALUES (1)", "INSERT INTO t OVERRIDING SYSTEM VALUE VALUES (1)"],
    ["INSERT INTO t VALUES (1)", "INSERT INTO t OVERRIDING USER VALUE VALUES (1)"],
    [
      "INSERT INTO t OVERRIDING SYSTEM VALUE VALUES (1)",
      "INSERT INTO t OVERRIDING USER VALUE VALUES (1)",
    ],
  ] as const;
  for (const [left, right] of pairs) {
    const [a, b] = [prints(left)[0]!, prints(right)[0]!];
    assert.notEqual(a, b, right);
    assert.deepEqual(prints(b), [b]);
  }
});
