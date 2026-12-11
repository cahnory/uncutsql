// Name resolution and read/write sets of data statements (ADR 0046 Decisions 1.2–1.4, DMG-03-4).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { SchemaDiffError } from "@uncutsql/core";
import type { DataStatementUse, DiffDiagnostic, TableIdentity } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";

const structure = `CREATE TABLE t (id integer PRIMARY KEY, a integer, b text);
  CREATE TABLE u (x integer, y integer);
  CREATE TABLE w (k integer);
  CREATE VIEW v AS SELECT x FROM u;
  CREATE VIEW vv AS SELECT x FROM v JOIN w ON w.k = v.x;`;

const run = (sql: string, found: DataStatementUse[] = []) =>
  Effect.runSync(
    Effect.result(
      Effect.flatMap(dialect.parse(`${structure}\n${sql}`), (ast) =>
        dialect.toDatabaseSchema(ast, "after", { onDataStatement: (use) => found.push(use) }),
      ),
    ),
  );

const uses = (sql: string, fail = false): DataStatementUse[] => {
  const found: DataStatementUse[] = [];
  assert.equal(run(sql, found)._tag, fail ? "Failure" : "Success", sql);
  return found;
};

const one = (sql: string, fail = false) => {
  const found = uses(sql, fail);
  assert.equal(found.length, 1, sql);
  return found[0]!;
};

const diagnostics = (sql: string): readonly DiffDiagnostic[] => {
  const result = run(sql);
  assert.equal(result._tag, "Failure", sql);
  assert.ok(
    result._tag === "Failure" && result.failure instanceof SchemaDiffError,
    String(result._tag === "Failure" && result.failure),
  );
  return (result.failure as SchemaDiffError).diagnostics;
};

const id = (name: string) => ({ name, schema: "public" });
const cols = (table: string, ...names: string[]) =>
  names.map((column) => ({ column, table: id(table) }));
type Set_ = DataStatementUse["reads"];
const sorted = (value: Set_) =>
  value === "every table"
    ? value
    : {
        columns: value.columns.toSorted((a, b) =>
          `${a.table.name}.${a.column}`.localeCompare(`${b.table.name}.${b.column}`),
        ),
        tables: value.tables.map((table) => table.name).toSorted(),
      };
const set = (tables: string[], columns: readonly { column: string; table: TableIdentity }[]) =>
  sorted({ columns, tables: tables.map(id) });

// Each form reports an undeclared table and an undeclared column at its own statement.
const forms: readonly (readonly [string, string])[] = [
  ["UPDATE", "UPDATE gone SET a = 1"],
  ["UPDATE SET", "UPDATE t SET nope = 1"],
  ["UPDATE value", "UPDATE t SET a = nope"],
  ["UPDATE FROM", "UPDATE t SET a = 1 FROM gone"],
  ["UPDATE WHERE", "UPDATE t SET a = 1 WHERE nope = 1"],
  ["DELETE", "DELETE FROM gone"],
  ["DELETE USING", "DELETE FROM t USING gone"],
  ["DELETE WHERE", "DELETE FROM t WHERE nope = 1"],
  ["INSERT", "INSERT INTO gone VALUES (1)"],
  ["INSERT column", "INSERT INTO t (nope) VALUES (1)"],
  ["INSERT query", "INSERT INTO t (a) SELECT nope FROM u"],
  ["DEFAULT VALUES", "INSERT INTO gone DEFAULT VALUES"],
  ["ON CONFLICT target", "INSERT INTO t VALUES (1) ON CONFLICT (nope) DO NOTHING"],
  ["ON CONFLICT SET", "INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET nope = 1"],
  [
    "ON CONFLICT value",
    "INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET a = excluded.nope",
  ],
  ["TRUNCATE", "TRUNCATE gone"],
  ["TRUNCATE second", "TRUNCATE t, gone"],
  ["LOCK", "LOCK TABLE gone IN ACCESS EXCLUSIVE MODE"],
];

for (const [name, sql] of forms) {
  test(`${name}: an undeclared name is reported at its statement`, () => {
    const found = diagnostics(`${sql};`);
    assert.ok(found.length > 0, sql);
    // The structure above holds five statements: the data statement is the sixth.
    assert.ok(
      found.every((item) => item.statement === 5),
      JSON.stringify(found),
    );
    assert.ok(
      found.every((item) => item.code === "UndeclaredTable" || item.code === "UndeclaredColumn"),
      JSON.stringify(found),
    );
    assert.equal(
      found.some((item) => item.code === "UndeclaredTable"),
      /gone/.test(sql),
    );
  });
}

test("an undeclared table and column carry what retarget needs", () => {
  const [table] = diagnostics("UPDATE gone SET a = 1;");
  assert.equal(table?.code, "UndeclaredTable");
  assert.deepEqual(table?.table, id("gone"));
  const [column] = diagnostics("DELETE FROM t WHERE nope = 1;");
  assert.equal(column?.code, "UndeclaredColumn");
  assert.equal(column?.column, "nope");
  assert.deepEqual(column?.table, id("t"));
});

test("an unresolved statement is reported with every table and every column", () => {
  const use = one("UPDATE t SET a = 1 FROM gone WHERE t.id = gone.k;", true);
  assert.equal(use.reads, "every table");
  assert.equal(use.writes, "every table");
  assert.equal(use.overwrites, "every column");
  assert.deepEqual(use.target, id("t"));
  const insert = one("INSERT INTO gone VALUES (1);", true);
  assert.equal(insert.writes, "every table");
  assert.equal(insert.overwrites, "every column");
  assert.equal(one("TRUNCATE gone;", true).writes, "every table");
});

test("UPDATE … FROM with a join reports the columns read and the tables", () => {
  const use = one("UPDATE t SET a = u.x FROM u JOIN w ON w.k = u.y WHERE t.id = w.k;");
  assert.equal(use.kind, "update");
  assert.deepEqual(use.target, id("t"));
  assert.deepEqual(
    sorted(use.reads),
    set(["t", "u", "w"], [...cols("t", "id"), ...cols("u", "x", "y"), ...cols("w", "k")]),
  );
  assert.deepEqual(use.writes, { columns: cols("t", "a"), tables: [id("t")] });
  assert.deepEqual(use.overwrites, ["a"]);
  assert.match(use.print, /^UPDATE /);
  assert.match(use.condition!, /id/);
  assert.equal(use.statement, 5);
});

test("an alias scopes the columns", () => {
  const use = one("UPDATE ONLY t AS x SET b = 'z' FROM u AS y WHERE x.a = y.x;");
  assert.deepEqual(sorted(use.reads), set(["t", "u"], [...cols("t", "a"), ...cols("u", "x")]));
  assert.deepEqual(use.overwrites, ["b"]);
});

test("DELETE … USING and subqueries are reads; DELETE overwrites nothing", () => {
  const using = one("DELETE FROM t USING u WHERE t.a = u.x;");
  assert.equal(using.kind, "delete");
  assert.deepEqual(sorted(using.reads), set(["t", "u"], [...cols("t", "a"), ...cols("u", "x")]));
  assert.deepEqual(using.writes, { columns: [], tables: [id("t")] });
  assert.deepEqual(using.overwrites, []);
  const sub = one(
    "DELETE FROM t WHERE a = (SELECT max(x) FROM u) AND b IN (SELECT 'k' FROM w) AND EXISTS (SELECT 1 FROM u WHERE u.y = t.id);",
  );
  assert.deepEqual(
    sorted(sub.reads),
    set(["t", "u", "w"], [...cols("t", "a", "b", "id"), ...cols("u", "x", "y")]),
  );
  assert.ok(sub.condition?.length);
});

test("INSERT … VALUES reads nothing and writes the listed or every column", () => {
  const listed = one("INSERT INTO t (id, a) VALUES (1, 2);");
  assert.equal(listed.kind, "insert");
  assert.deepEqual(sorted(listed.reads), { columns: [], tables: [] });
  assert.deepEqual(listed.writes, { columns: cols("t", "id", "a"), tables: [id("t")] });
  assert.deepEqual(listed.overwrites, []);
  assert.deepEqual(one("INSERT INTO t DEFAULT VALUES;").writes, {
    columns: cols("t", "id", "a", "b"),
    tables: [id("t")],
  });
  assert.equal(listed.condition, undefined);
});

test("ON CONFLICT DO UPDATE overwrites its SET columns; excluded.* is not a read", () => {
  const use = one(
    "INSERT INTO t (id, a) VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET a = excluded.a, b = t.b WHERE t.a < 3;",
  );
  assert.deepEqual(use.overwrites, ["a", "b"]);
  assert.deepEqual(sorted(use.reads), set(["t"], cols("t", "a", "b")));
  assert.deepEqual(use.writes, { columns: cols("t", "id", "a", "b"), tables: [id("t")] });
  const repeated = one(
    "INSERT INTO t (id, a) VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET a = excluded.a;",
  );
  assert.deepEqual(repeated.writes, { columns: cols("t", "id", "a"), tables: [id("t")] });
  const nothing = one("INSERT INTO t (id) VALUES (1) ON CONFLICT DO NOTHING;");
  assert.deepEqual(nothing.overwrites, []);
  assert.deepEqual(sorted(nothing.reads), set(["t"], []));
});

test("INSERT … SELECT reads its query", () => {
  const use = one("INSERT INTO t (id, a) SELECT x, y FROM u;");
  assert.deepEqual(sorted(use.reads), set(["u"], cols("u", "x", "y")));
  const star = one("INSERT INTO u SELECT * FROM u;");
  assert.deepEqual(sorted(star.reads), set(["u"], cols("u", "x", "y")));
});

test("TRUNCATE of several tables lists them all", () => {
  const use = one("TRUNCATE TABLE t, u;");
  assert.equal(use.kind, "truncate");
  assert.deepEqual(use.writes, { columns: [], tables: [id("t"), id("u")] });
  assert.deepEqual(use.reads, { columns: [], tables: [] });
  assert.deepEqual(use.overwrites, []);
  assert.deepEqual(use.target, id("t"));
});

const references = `CREATE TABLE p (id integer PRIMARY KEY, self integer REFERENCES p);
  CREATE TABLE c (id integer PRIMARY KEY, p integer REFERENCES p);
  CREATE TABLE g (c integer REFERENCES c);`;

test("TRUNCATE of a referenced table without CASCADE is refused as PostgreSQL does", () => {
  for (const [sql, table, other] of [
    ["TRUNCATE p", "p", "c"],
    ["TRUNCATE p, c RESTRICT", "c", "g"],
    ["TRUNCATE ONLY c", "c", "g"],
  ] as const) {
    const [found, ...rest] = diagnostics(`${references}\n${sql};`);
    assert.deepEqual(rest, [], sql);
    assert.equal(found?.code, "DependentObject", sql);
    assert.deepEqual(found?.table, id(table), sql);
    assert.equal(
      found?.message,
      `TRUNCATE public.${table}: cannot truncate a table referenced in a foreign key constraint. Table "${other}" references "${table}". Truncate table "${other}" at the same time, or use TRUNCATE ... CASCADE.`,
    );
  }
  // A self-reference holds nothing back.
  assert.deepEqual(one(`${references}\nTRUNCATE g, c, p;`).writes, {
    columns: [],
    tables: [id("g"), id("c"), id("p")],
  });
});

test("TRUNCATE CASCADE writes the referencing tables, recursively", () => {
  const use = one(`${references}\nTRUNCATE p CASCADE;`);
  assert.deepEqual(use.writes, { columns: [], tables: [id("p"), id("c"), id("g")] });
  assert.deepEqual(use.target, id("p"));
});

test("TRUNCATE of a view is the wrong kind of object", () => {
  assert.deepEqual(
    diagnostics("TRUNCATE v CASCADE;").map((item) => item.code),
    ["WrongObjectKind"],
  );
});

test("a view read expands to the tables its query reads, recursively", () => {
  const use = one("DELETE FROM t WHERE a IN (SELECT x FROM vv);");
  assert.notEqual(use.reads, "every table");
  const { tables } = use.reads as Exclude<Set_, "every table">;
  assert.deepEqual(tables.map((table) => table.name).toSorted(), ["t", "u", "v", "vv", "w"]);
});

test("LOCK TABLE is reported with empty sets", () => {
  const use = one("LOCK TABLE t IN ACCESS EXCLUSIVE MODE;");
  assert.equal(use.kind, "lock");
  assert.equal(use.target, undefined);
  assert.deepEqual(use.writes, { columns: [], tables: [] });
});

test("statements are reported in order with document and statement indexes", () => {
  const found = uses("INSERT INTO t (id) VALUES (1);\nDELETE FROM t;\nTRUNCATE u;");
  assert.deepEqual(
    found.map((use) => [use.kind, use.statement]),
    [
      ["insert", 5],
      ["delete", 6],
      ["truncate", 7],
    ],
  );
});

test("a failing replay still reports its data statements, and the result does not depend on it", () => {
  const found: DataStatementUse[] = [];
  const failed = run("DELETE FROM gone;", found);
  assert.equal(failed._tag, "Failure");
  assert.equal(found.length, 1);
  const plain = Effect.runSync(
    Effect.result(
      Effect.flatMap(dialect.parse(`${structure}\nDELETE FROM gone;`), (ast) =>
        dialect.toDatabaseSchema(ast),
      ),
    ),
  );
  assert.deepEqual(plain, failed);
});

test("temporary tables resolve, and a guard INSERT into one reports pg_temp", () => {
  const [use, update, remove] = uses(
    "CREATE TEMPORARY TABLE guard (a integer);\nINSERT INTO pg_temp.guard SELECT a FROM t;\nUPDATE guard SET a = 1;\nDELETE FROM pg_temp.guard;",
  );
  assert.equal(use!.kind, "insert");
  assert.deepEqual(use!.target, { name: "guard", schema: "pg_temp" });
  assert.deepEqual(sorted(use!.reads), set(["t"], cols("t", "a")));
  assert.deepEqual(update?.target, { name: "guard", schema: "pg_temp" });
  assert.deepEqual(remove?.writes, { columns: [], tables: [{ name: "guard", schema: "pg_temp" }] });
  assert.deepEqual(
    diagnostics("CREATE TEMPORARY TABLE guard (a integer);\nUPDATE guard SET nope = 1;").map(
      (item) => item.code,
    ),
    ["UndeclaredColumn"],
  );
});

test("a write to a view is refused as not supported yet", () => {
  for (const sql of ["UPDATE v SET x = 1", "DELETE FROM v", "INSERT INTO v VALUES (1)"]) {
    const [first] = diagnostics(`${sql};`);
    assert.equal(first?.code, "UnsupportedStatement", sql);
  }
});

// The label a transaction adds to an enum cannot be used in the same transaction.
const enumHead = `CREATE TYPE public.s AS ENUM ('a');\nCREATE TABLE public.e (a public.s, n integer UNIQUE);\nBEGIN;\nALTER TYPE public.s ADD VALUE 'b';\n`;
const labelCodes = (statement: string) =>
  diagnostics(`${enumHead}${statement};\nCOMMIT;`).map((item) => `${item.code}@${item.statement}`);

for (const sql of [
  "INSERT INTO public.e (a) VALUES ('b')",
  "INSERT INTO public.e (a, n) VALUES ('a', 1), ('b', 2)",
  "INSERT INTO public.e (a, n) VALUES ('a', 1) ON CONFLICT (n) DO UPDATE SET a = 'b'",
  "INSERT INTO public.e (a, n) VALUES ('a', 1) ON CONFLICT (n) DO UPDATE SET n = 2 WHERE e.a = 'b'",
  "UPDATE public.e SET a = 'b'",
  "UPDATE public.e SET n = 1 WHERE a = 'b'",
  "UPDATE public.e AS x SET n = 1 FROM public.e AS y WHERE y.a = 'b'",
  "DELETE FROM public.e WHERE a = 'b'",
  "DELETE FROM public.e WHERE a IN ('a', 'b')",
  "DELETE FROM public.e AS x USING public.e AS y WHERE y.a = 'b'",
]) {
  test(`NewEnumValueUsed covers ${sql}`, () => {
    assert.deepEqual(labelCodes(sql), ["NewEnumValueUsed@9"]);
  });
}

test("a label that existed before the transaction is not diagnosed in any data form", () => {
  for (const sql of [
    "INSERT INTO public.e (a) VALUES ('a')",
    "UPDATE public.e SET a = 'a' WHERE a = 'a'",
    "DELETE FROM public.e WHERE a = 'a'",
    "TRUNCATE public.e",
  ]) {
    const result = run(`${enumHead.replace("BEGIN;", "BEGIN;")}${sql};\nCOMMIT;`);
    assert.equal(result._tag, "Success", sql);
  }
});

test("a data statement after COMMIT is diagnosed in every form", () => {
  const forms = [
    "UPDATE public.t SET a = 1",
    "DELETE FROM public.t",
    "TRUNCATE public.t",
    "INSERT INTO public.t (a) VALUES (1)",
  ];
  for (const sql of forms) {
    const found = diagnostics(`BEGIN;\nCOMMIT;\n${sql};`);
    assert.deepEqual(
      found.map((item) => item.code),
      ["DataStatementAfterCommit"],
      sql,
    );
  }
});

test("OVERRIDING changes no read or write set", () => {
  const facts = (clause: string, source: string) => {
    const { print: _print, ...use } = one(`INSERT INTO t (id, a) ${clause} ${source};`);
    return use;
  };
  for (const source of [
    "VALUES (1, 2)",
    "SELECT x, y FROM u",
    "VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET a = excluded.a",
  ]) {
    for (const kind of ["SYSTEM", "USER"]) {
      assert.deepEqual(facts(`OVERRIDING ${kind} VALUE`, source), facts("", source), source);
    }
  }
});
