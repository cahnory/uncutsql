import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type {
  DataStatementUse,
  DiffDiagnostic,
  ExternalUse,
  SchemaDiffError,
  TableIdentity,
} from "@uncutsql/core";

import { combineDocuments } from "../src/documents.ts";
import { schema, toDatabaseSchema } from "../src/index.ts";
import type { ReplayOptions, Statement } from "../src/index.ts";
import { schemaDependencies } from "../src/schema-dependencies.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (source: string) => run(document(schema, trivia).decode(source));

/** The replay of the documents, with the data statements and external uses it tells. */
const replay = (sources: readonly string[], options: ReplayOptions = {}) => {
  const uses: DataStatementUse[] = [];
  const externalUses: ExternalUse[] = [];
  const result = run(
    Effect.result(
      toDatabaseSchema(combineDocuments(sources.map(parse)), "after", {
        ...options,
        onDataStatement: (use) => uses.push(use),
        onExternalUse: (use) => externalUses.push(use),
      }),
    ),
  );
  return { externalUses, result, uses };
};

const accepted = (source: string, options: ReplayOptions = {}) => {
  const found = replay([source], options);
  assert.ok(Result.isSuccess(found.result), `${source}: ${JSON.stringify(found.result)}`);
  return found;
};

const diagnosticsOf = (source: string, options: ReplayOptions = {}): readonly DiffDiagnostic[] => {
  const found = replay([source], options);
  assert.ok(Result.isFailure(found.result), `${source} is accepted`);
  assert.deepEqual(found.uses, [], source);
  return (found.result.failure as SchemaDiffError).diagnostics;
};

const t: TableIdentity = { name: "t" };
const of = (...columns: readonly string[]) => columns.map((column) => ({ column, table: t }));
const table = "CREATE TABLE t (id INT, a INT, b INT);\n";

test("each data statement is told with its sets, print and condition", () => {
  const { uses } = accepted(
    `${table}
    insert into t (B, id) values (1, id + 1), (NULL, t.a);
    INSERT INTO t VALUES (1, 2, 3);
    UPDATE t AS x SET x.a = x.b + 1, a = 2, id = 3 WHERE b = 1;
    delete from \`t\` where (id = 1);
    DELETE FROM t;
    TRUNCATE t;`,
  );
  const inserted = { kind: "insert", overwrites: [], target: t };
  assert.deepEqual(uses, [
    {
      ...inserted,
      print: "INSERT INTO t (B, id) VALUES (1, id + 1), (NULL, t.a)",
      reads: { columns: of("id", "a"), tables: [t] },
      statement: 1,
      writes: { columns: of("b", "id"), tables: [t] },
    },
    {
      ...inserted,
      print: "INSERT INTO t VALUES (1, 2, 3)",
      reads: { columns: [], tables: [] },
      statement: 2,
      writes: { columns: of("id", "a", "b"), tables: [t] },
    },
    {
      condition: "b = 1",
      kind: "update",
      overwrites: ["a", "id"],
      print: "UPDATE t AS x SET x.a = x.b + 1, a = 2, id = 3 WHERE b = 1",
      reads: { columns: of("b"), tables: [t] },
      statement: 3,
      target: t,
      writes: { columns: of("a", "id"), tables: [t] },
    },
    {
      condition: "id = 1",
      kind: "delete",
      overwrites: [],
      print: "DELETE FROM t WHERE id = 1",
      reads: { columns: of("id"), tables: [t] },
      statement: 4,
      target: t,
      writes: { columns: [], tables: [t] },
    },
    {
      kind: "delete",
      overwrites: [],
      print: "DELETE FROM t",
      reads: { columns: [], tables: [t] },
      statement: 5,
      target: t,
      writes: { columns: [], tables: [t] },
    },
    {
      kind: "truncate",
      overwrites: [],
      print: "TRUNCATE TABLE t",
      reads: { columns: [], tables: [] },
      statement: 6,
      target: t,
      writes: { columns: [], tables: [t] },
    },
  ]);
});

test("combined documents locate each data statement in its own document", () => {
  const { uses } = replayed([`${table}INSERT INTO t VALUES (1, 2, 3);`, "TRUNCATE t"]);
  assert.deepEqual(
    uses.map(({ document: at, kind, statement }) => [at, kind, statement]),
    [
      [0, "insert", 1],
      [1, "truncate", 0],
    ],
  );
});

const replayed = (sources: readonly string[]) => {
  const found = replay(sources);
  assert.ok(Result.isSuccess(found.result), JSON.stringify(found.result));
  return found;
};

test("the result and the diagnostics do not depend on the callback, which needs success", () => {
  const source = `${table}UPDATE t SET a = 1; TRUNCATE t;`;
  const silent = run(toDatabaseSchema(parse(source)));
  const told = accepted(source);
  assert.ok(Result.isSuccess(told.result));
  assert.deepEqual(told.result.success, silent);
  assert.deepEqual(silent, run(toDatabaseSchema(parse(table))));

  // A later failure discards every statement told so far.
  const failing = `${source} DROP TABLE missing;`;
  const result = run(Effect.result(toDatabaseSchema(parse(failing))));
  assert.ok(Result.isFailure(result));
  assert.deepEqual(diagnosticsOf(failing), (result.failure as SchemaDiffError).diagnostics);
});

test("names resolve in the structure at the statement", () => {
  for (const [source, code, column] of [
    ["TRUNCATE missing", "UndeclaredTable"],
    ["CREATE VIEW v AS SELECT 1 AS a; DELETE FROM v", "WrongObjectKind"],
    ["TRUNCATE T", "CaseMismatch"],
    ["DELETE FROM nowhere.t", "UndeclaredNamespace"],
    ["INSERT INTO t (nope) VALUES (1)", "UndeclaredColumn", "nope"],
    ["UPDATE t SET nope = 1", "UndeclaredColumn", "nope"],
    ["UPDATE t SET a = nope", "UndeclaredColumn", "nope"],
    ["DELETE FROM t WHERE nope = 1", "UndeclaredColumn", "nope"],
    ["INSERT INTO t VALUES (nope, 1, 1)", "UndeclaredColumn", "nope"],
    ["UPDATE t SET u.a = 1", "UndeclaredTable"],
    ["UPDATE t AS x SET t.a = 1", "UndeclaredTable"],
    ["DELETE FROM t WHERE T.a = 1", "UndeclaredTable"],
    ["UPDATE t SET db.t.a = 1", "NotModelledYet"],
    ["INSERT INTO t (a, A) VALUES (1, 2)", "DuplicateColumn", "a"],
    ["INSERT INTO t (a, b) VALUES (1, 2), (3)", "IncompatibleChange"],
    ["INSERT INTO t VALUES (1, 2)", "IncompatibleChange"],
  ] as const) {
    const found = diagnosticsOf(`${table}${source};`);
    assert.deepEqual(
      found.map((item) => [item.code, item.column, item.statement]),
      [[code, column, source.startsWith("CREATE") ? 2 : 1]],
      source,
    );
    if (code === "UndeclaredColumn") {
      assert.deepEqual(found[0]!.missing, { column, table: t }, source);
    }
  }
});

test("a generated column takes no explicit value", () => {
  const generated = "CREATE TABLE g (a INT, b INT AS (a + 1));\n";
  for (const source of [
    "INSERT INTO g (a, b) VALUES (1, 2)",
    "INSERT INTO g VALUES (1, 2)",
    "UPDATE g SET b = 1",
  ]) {
    assert.deepEqual(
      diagnosticsOf(`${generated}${source}`).map((item) => [item.code, item.column]),
      [["IncompatibleChange", "b"]],
      source,
    );
  }
  accepted(`${generated}INSERT INTO g (a) VALUES (1); UPDATE g SET a = b;`);
});

test("foreign keys, defaults and AUTO_INCREMENT do not limit data statements", () => {
  accepted(
    `CREATE TABLE p (id INT AUTO_INCREMENT PRIMARY KEY, n INT DEFAULT 1);
    CREATE TABLE c (p INT, FOREIGN KEY (p) REFERENCES p (id));
    INSERT INTO p (n) VALUES (2); INSERT INTO c VALUES (1); UPDATE c SET p = 1;
    UPDATE p SET n = 3; DELETE FROM p; DELETE FROM c; TRUNCATE c;`,
  );
});

test("TRUNCATE of a referenced table is refused, a self-reference allowed", () => {
  const referenced = `CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE c (p INT, FOREIGN KEY (p) REFERENCES p (id));`;
  const found = diagnosticsOf(`${referenced} TRUNCATE p;`);
  assert.deepEqual(
    found.map((item) => [item.code, item.message]),
    [["DependentObject", "TRUNCATE TABLE p: a foreign key of table c references it"]],
  );
  accepted(`${referenced} DROP TABLE c; TRUNCATE p;`);
  accepted(
    `CREATE TABLE s (id INT PRIMARY KEY, up INT, FOREIGN KEY (up) REFERENCES s (id));
    TRUNCATE s;`,
  );
});

test("an INSERT into a table with a CHECK is not modelled yet; other statements are", () => {
  for (const create of [
    "CREATE TABLE k (a INT CHECK (a > 0))",
    "CREATE TABLE k (a INT, CHECK (a > 0))",
  ]) {
    assert.deepEqual(
      diagnosticsOf(`${create}; INSERT INTO k VALUES (1);`).map((item) => item.code),
      ["NotModelledYet"],
      create,
    );
    accepted(`${create}; UPDATE k SET a = 2; DELETE FROM k; TRUNCATE k;`);
  }
});

test("an external table is a data target, and its use is told", () => {
  const source = `DECLARE EXTERNAL TABLE ext.u (id INT, a INT, b INT);
    INSERT INTO ext.u (a) VALUES (1); UPDATE ext.u SET b = 1 WHERE id = 1;`;
  const { externalUses, uses } = accepted(source);
  const u = { name: "u", schema: "ext" };
  assert.deepEqual(
    uses.map((use) => [use.kind, use.target]),
    [
      ["insert", u],
      ["update", u],
    ],
  );
  assert.deepEqual(
    externalUses.map((use) => [
      use.statement,
      use.externals.tables![0]!.columns.map((column) => column.key),
    ]),
    [
      [1, ["a"]],
      [2, ["id", "b"]],
    ],
  );
  // The declaration may leave columns out, so only the rows' widths are compared.
  accepted("DECLARE EXTERNAL TABLE ext.u (id INT); INSERT INTO ext.u VALUES (1, 2), (3, 4);");
  assert.deepEqual(
    diagnosticsOf(
      "DECLARE EXTERNAL TABLE ext.u (id INT); INSERT INTO ext.u VALUES (1, 2), (3);",
    ).map((item) => item.code),
    ["IncompatibleChange"],
  );
  assert.deepEqual(
    diagnosticsOf("DECLARE EXTERNAL TABLE ext.u (id INT); TRUNCATE ext.U;").map(
      (item) => item.code,
    ),
    ["CaseMismatch"],
  );
});

test("an external declaration leaves managed data statements alone", () => {
  accepted(`DECLARE EXTERNAL TABLE ext.u (id INT); ${table}TRUNCATE t;`);
});

test("a data statement needs its target and database, unless the document declares them", () => {
  assert.deepEqual(schemaDependencies(parse("TRUNCATE db.t")).needs, [
    { key: { key: "db", kind: "database" }, label: "database db", statement: 0 },
    {
      key: { key: '[null,"db","t"]', kind: "relation" },
      label: "table db.t",
      statement: 0,
    },
  ]);
  const declared: readonly Statement[] = parse("CREATE TABLE t (a INT); DELETE FROM t");
  assert.deepEqual(schemaDependencies(declared).needs, []);
});
