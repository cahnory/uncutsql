// Top-level VALUES and WITH, and the INSERT forms of SQG-06: alias, REPLACE INTO, WITH,
// row-value upsert SET, RETURNING and the trigger-body upsert.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { ParseError } from "@uncutsql/codec";
import type { DataFlow, DataStatementUse, SchemaDiffError } from "@uncutsql/core";

import { dialect, schema, toDatabaseSchema } from "../src/index.ts";
import { flows } from "./fit-verdict.ts";

const tables = `CREATE TABLE t (a, b, c);
  CREATE TABLE u (a, d);
  CREATE TABLE k (id INTEGER PRIMARY KEY, n, m UNIQUE);`;

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));
const found = (sql: string) =>
  (
    Effect.runSync(Effect.flip(toDatabaseSchema(parse(`${tables}${sql};`)))) as SchemaDiffError
  ).diagnostics.map(({ code, message }) => ({ code, message }));

const forms = [
  "VALUES (1, 2)",
  "VALUES (1), (2)",
  "WITH c AS (SELECT a FROM t) SELECT a FROM c",
  "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3) SELECT i FROM n",
  "WITH c AS (SELECT 1) VALUES ((SELECT * FROM c))",
  "INSERT INTO t AS z(a) VALUES (3)",
  "REPLACE INTO t(a) VALUES (1)",
  "REPLACE INTO t DEFAULT VALUES",
  "WITH c AS (SELECT 1 AS x) INSERT INTO t(a) SELECT x FROM c",
  "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 3) REPLACE INTO t(a) SELECT x FROM c",
  "INSERT INTO t(a) WITH c AS (SELECT 1 AS x) SELECT x FROM c",
  "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT (id) DO UPDATE SET (n, m) = (excluded.n, excluded.m)",
  "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT (id) DO UPDATE SET (n, m) = (SELECT 1, 2), id = 3",
  "INSERT INTO t(a) VALUES (1) RETURNING *",
  "INSERT INTO t(a) VALUES (1) RETURNING a, b",
  "INSERT INTO t(a) VALUES (1) RETURNING a + 1 AS next, b label",
  "INSERT INTO t(a) SELECT a FROM u RETURNING *",
  "INSERT INTO t(a) SELECT 1 RETURNING a",
  "INSERT INTO t DEFAULT VALUES RETURNING rowid",
  "INSERT INTO k VALUES (1, 1, 'a') ON CONFLICT (id) DO UPDATE SET n = 2 RETURNING id, n",
];

const triggers = [
  "INSERT INTO u(a) VALUES (new.a)",
  "REPLACE INTO u(a) VALUES (new.a)",
  "INSERT INTO k VALUES (new.a, 1, 2) ON CONFLICT (id) DO UPDATE SET n = n + 1",
  "REPLACE INTO k VALUES (new.a, 1, 2) ON CONFLICT (id) DO UPDATE SET (n, m) = (excluded.n, k.m) WHERE k.n > 0 ON CONFLICT DO NOTHING",
].map((body) => `CREATE TRIGGER x AFTER INSERT ON t BEGIN ${body}; END`);

test("queries and INSERT forms round-trip and run on SQLite", () => {
  for (const sql of [...forms, ...triggers]) {
    const database = new DatabaseSync(":memory:");
    database.exec(tables);
    database.exec(sql);
    const ast = parse(`${sql};`);
    const formatted = Effect.runSync(schema.encode(ast));
    assert.deepEqual(parse(formatted), ast, sql);
    assert.equal(Effect.runSync(schema.encode(parse(formatted))), formatted, sql);
    model(`${tables}${sql};`);
  }
});

test("REPLACE INTO stays distinct from INSERT OR REPLACE when printed", () => {
  const print = (sql: string) => Effect.runSync(schema.encode(parse(sql)));
  assert.match(print("REPLACE INTO t (a) VALUES (1);"), /^REPLACE INTO/);
  assert.match(print("INSERT OR REPLACE INTO t (a) VALUES (1);"), /^INSERT OR REPLACE INTO/);
});

test("a trigger body refuses what SQLite refuses there", () => {
  for (const body of [
    "WITH c AS (SELECT 1) INSERT INTO u(a) SELECT * FROM c",
    "INSERT INTO u(a) VALUES (1) RETURNING a",
    "INSERT INTO main.u(a) VALUES (1)",
    "INSERT INTO u DEFAULT VALUES",
  ]) {
    const sql = `CREATE TRIGGER x AFTER INSERT ON t BEGIN ${body}; END`;
    const database = new DatabaseSync(":memory:");
    database.exec(tables);
    assert.throws(() => database.exec(sql), body);
    const error = Effect.runSync(Effect.flip(dialect.parse(`${sql};`)));
    assert.ok(error instanceof ParseError, body);
  }
});

test("alias, CTE and RETURNING names resolve, and a missing one in each fails", () => {
  model(`${tables}
    INSERT INTO k AS z (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET n = z.n + excluded.n RETURNING k.n;
    WITH c (v) AS (SELECT 1) INSERT INTO t (a) VALUES ((SELECT v FROM c)) RETURNING (SELECT v FROM c);
    WITH t AS (SELECT 1 AS only) INSERT INTO t (a, b) SELECT only, only FROM t;`);
  for (const [sql, code, message] of [
    [
      "INSERT INTO k AS z (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET n = k.n",
      "UndeclaredTable",
      "INSERT INTO k: table k is not named by the query",
    ],
    [
      "INSERT INTO k AS z (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET n = z.nope",
      "UndeclaredColumn",
      "INSERT INTO k: column z.nope is not declared",
    ],
    [
      "WITH c AS (SELECT 1 AS v) INSERT INTO t (a) SELECT nope FROM c",
      "UndeclaredColumn",
      "INSERT INTO t: column nope is not declared",
    ],
    [
      "WITH c AS (SELECT nope FROM u) REPLACE INTO t (a) SELECT * FROM c",
      "UndeclaredColumn",
      "REPLACE INTO t: column nope is not declared",
    ],
    [
      "INSERT INTO t (a) VALUES (1) RETURNING nope",
      "UndeclaredColumn",
      "INSERT INTO t: column nope is not declared",
    ],
    // RETURNING reaches the table by its name only, and neither an alias nor excluded.
    [
      "INSERT INTO t AS z (a) VALUES (1) RETURNING z.a",
      "UndeclaredTable",
      "INSERT INTO t: table z is not named by the query",
    ],
    [
      "INSERT INTO t (a) VALUES (1) RETURNING a AS x, x",
      "UndeclaredColumn",
      "INSERT INTO t: column x is not declared",
    ],
    [
      "INSERT INTO k (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET (n, nope) = (1, 2)",
      "UndeclaredColumn",
      "INSERT INTO k: column nope is not declared",
    ],
    [
      "WITH c AS (SELECT a FROM t) SELECT nope FROM c",
      "UndeclaredColumn",
      "SELECT: column nope is not declared",
    ],
  ] as const) {
    assert.deepEqual(found(sql), [{ code, message }], sql);
  }
});

const use = (sql: string): DataStatementUse => {
  const uses: DataStatementUse[] = [];
  Effect.runSync(
    dialect.toDatabaseSchema(parse(`${tables}${sql};`), "after", {
      onDataStatement: (item) => uses.push(item),
    }),
  );
  return uses.at(-1)!;
};

const names = (value: DataStatementUse["reads"]) =>
  value === "every table"
    ? value
    : value.columns.map(({ column, table }) => `${table.name}.${column}`).toSorted();

test("the reported facts of the new forms", () => {
  const replaced = use("REPLACE INTO t (a) VALUES (1)");
  assert.equal(replaced.overwrites, "every column");
  assert.deepEqual(names(replaced.writes), ["t.a", "t.b", "t.c"]);
  assert.match(replaced.print, /^REPLACE INTO /);

  const returned = use("INSERT INTO t (a) VALUES (1) RETURNING b, (SELECT d FROM u)");
  assert.deepEqual(names(returned.reads), ["t.b", "u.d"]);
  assert.deepEqual(names(returned.writes), ["t.a"]);
  assert.deepEqual(returned.overwrites, []);
  assert.deepEqual(names(use("INSERT INTO t (a) VALUES (1) RETURNING *").reads), [
    "t.a",
    "t.b",
    "t.c",
  ]);

  const rows = use(
    "INSERT INTO k AS z (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET (n, m) = (z.m, excluded.n)",
  );
  assert.deepEqual(rows.overwrites, ["n", "m"]);
  assert.deepEqual(names(rows.reads), ["k.m"]);
  assert.deepEqual(names(rows.writes), ["k.id", "k.m", "k.n"]);

  const derived = use("WITH c AS (SELECT d FROM u) INSERT INTO t (a) SELECT d FROM c");
  assert.deepEqual(names(derived.reads), ["u.d"]);
  assert.deepEqual(names(derived.writes), ["t.a"]);

  assert.equal(use("VALUES (1)").kind, "query");
  assert.deepEqual(names(use("WITH c AS (SELECT d FROM u) SELECT * FROM c").reads), ["u.d"]);
});

test("a new form outside the transaction is refused", () => {
  for (const sql of [
    "VALUES (1)",
    "WITH c AS (SELECT 1) SELECT * FROM c",
    "REPLACE INTO t (a) VALUES (1)",
    "WITH c AS (SELECT 1) INSERT INTO t (a) SELECT * FROM c",
  ]) {
    assert.deepEqual(
      found(`BEGIN; COMMIT; ${sql}`).map(({ code }) => code),
      ["DataStatementOutsideTransaction"],
      sql,
    );
  }
});

const structure = `${tables}
  CREATE TABLE log (x);
  CREATE TRIGGER gone AFTER DELETE ON k BEGIN INSERT INTO log VALUES (old.id); END;`;

const flow = (sql: string) => flows(`${structure}${sql};`).at(-1) as DataFlow;

test("REPLACE INTO lowers exactly as INSERT OR REPLACE", () => {
  const replaced = flow("REPLACE INTO k (id, n) VALUES (1, 2)");
  assert.deepEqual(replaced, flow("INSERT OR REPLACE INTO k (id, n) VALUES (1, 2)"));
  assert.ok(replaced.sideWrites !== "every table");
  assert.deepEqual(
    replaced.sideWrites.map(({ name }) => name),
    ["log"],
  );
});

test("an alias and RETURNING change nothing of what is written", () => {
  const plain = flow(
    "INSERT INTO k (id, n) VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET n = CAST(k.n AS TEXT)",
  );
  const other = flow(
    "INSERT INTO k AS z (id, n) VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET n = CAST(z.n AS TEXT) RETURNING m",
  );
  assert.deepEqual(other.assignments, plain.assignments);
  assert.deepEqual(other.rows, plain.rows);
  assert.deepEqual(other.sideWrites, plain.sideWrites);
});

test("a row-value SET lowers column by column, and one from a subquery is opaque", () => {
  const into = "INSERT INTO k (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET";
  assert.deepEqual(
    flow(`${into} (n, m) = (CAST('1' AS INTEGER), excluded.m)`),
    flow(`${into} n = CAST('1' AS INTEGER), m = excluded.m`),
  );
  const subquery = flow(`${into} (n, m) = (SELECT x, x FROM log)`);
  for (const column of ["n", "m"]) {
    const { value } = subquery.assignments.find((item) => item.column === column)!;
    assert.match(JSON.stringify(value), /"Opaque"/, column);
  }
});

test("a WITH before an insert is a derived source", () => {
  for (const source of ["SELECT x FROM c", "VALUES (1)"]) {
    const derived = flow(`WITH c AS (SELECT x FROM log) INSERT INTO t (a) ${source}`);
    assert.equal(derived.rows.shape._tag, "Opaque", source);
    assert.equal(derived.assignments[0]!.value._tag, "Opaque", source);
  }
});

test("a trigger's REPLACE and upsert are side writes", () => {
  const written = (body: string) => {
    const { sideWrites } = flows(`${structure}
      CREATE TRIGGER x AFTER INSERT ON t BEGIN ${body}; END;
      CREATE TRIGGER changed AFTER UPDATE OF n ON k BEGIN DELETE FROM u; END;
      INSERT INTO t (a) VALUES (1);`).at(-1) as DataFlow;
    assert.ok(sideWrites !== "every table");
    return sideWrites.map(({ name }) => name).toSorted();
  };
  assert.deepEqual(written("INSERT INTO k (id) VALUES (1)"), ["k"]);
  assert.deepEqual(written("REPLACE INTO k (id) VALUES (1)"), ["k", "log"]);
  assert.deepEqual(
    written("INSERT INTO k (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET (n, m) = (1, 2)"),
    ["k", "u"],
  );
});

test("renames rewrite a trigger's upsert as SQLite does", () => {
  const trigger =
    "CREATE TRIGGER x AFTER INSERT ON t BEGIN INSERT INTO k (id, n) VALUES (new.a, new.b) ON CONFLICT (id) WHERE n > 0 DO UPDATE SET (n, m) = (k.n + excluded.n, excluded.m) WHERE k.id > excluded.id; END";
  for (const rename of [
    "ALTER TABLE k RENAME COLUMN n TO n2",
    "ALTER TABLE k RENAME COLUMN id TO key",
    "ALTER TABLE k RENAME COLUMN m TO m2",
    "ALTER TABLE k RENAME TO k2",
    "ALTER TABLE u RENAME TO u2",
  ]) {
    const database = new DatabaseSync(":memory:");
    database.exec(`${tables}${trigger};${rename};`);
    const stored = database
      .prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type")
      .all()
      .map((row) => `${row["sql"] as string};`)
      .join("");
    assert.deepEqual(model(`${tables}${trigger};${rename};`), model(stored), rename);
  }
});
