// The physical constraint set and the canonical model of ADR 0010 (Decision 1, "Physical
// constraint set", and Decision 7, "Live introspection", item 1): charset completion, column
// reduction, resolved names, ordering and stability under JSON restoration.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  physicalTable,
  schema,
  toDatabaseSchema,
  trivia,
} from "../src/index.ts";

const schemaDocument = document(schema, trivia);

const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

const defaults = {
  connection: { charset: "latin1", collation: "latin1_swedish_ci" },
  server: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
};

const canonicalOf = (sql: string): DatabaseSchema =>
  Effect.runSync(canonicalDatabaseSchema(modelOf(sql), defaults));

const pair = (charset: string, collation: string) => ({
  "mysql:charset": charset,
  "mysql:collation": collation,
});

test("charsets are completed from the server and connection defaults", () => {
  const model = canonicalOf(`CREATE DATABASE d; CREATE DATABASE e CHARACTER SET ascii;
    CREATE TABLE d.t (a VARCHAR(3), b INT);
    CREATE TABLE e.t (a TEXT);
    CREATE TABLE u (a CHAR(2), b VARCHAR(3) COLLATE utf8mb4_bin);
    CREATE TABLE v (a ENUM('x')) COLLATE latin1_bin`);
  assert.deepEqual(
    model.namespaces!.map((namespace) => [namespace.name, namespace.options]),
    [
      ["d", pair("utf8mb4", "utf8mb4_0900_ai_ci")],
      ["e", pair("ascii", "ascii_general_ci")],
    ],
  );
  const tables = Object.fromEntries(
    model.tables.map((table) => [`${table.identity.schema ?? ""}.${table.name}`, table]),
  );
  assert.deepEqual(tables[".u"]!.options, pair("latin1", "latin1_swedish_ci"));
  assert.deepEqual(
    tables[".u"]!.columns.map((column) => column.dataType),
    [
      {
        charset: "latin1",
        collation: "latin1_swedish_ci",
        length: 2,
        name: "char",
      },
      {
        charset: "utf8mb4",
        collation: "utf8mb4_bin",
        length: 3,
        name: "varchar",
      },
    ],
  );
  assert.deepEqual(tables[".v"]!.options, pair("latin1", "latin1_bin"));
  assert.deepEqual(tables["d.t"]!.options, pair("utf8mb4", "utf8mb4_0900_ai_ci"));
  assert.deepEqual(
    tables["d.t"]!.columns.map((column) => column.dataType),
    [
      {
        charset: "utf8mb4",
        collation: "utf8mb4_0900_ai_ci",
        length: 3,
        name: "varchar",
      },
      { name: "int" },
    ],
  );
  assert.deepEqual(tables["e.t"]!.columns[0]!.dataType, {
    charset: "ascii",
    collation: "ascii_general_ci",
    name: "text",
  });
  // A declared default and an omitted one are the same server state.
  assert.deepEqual(
    canonicalOf("CREATE TABLE u (a CHAR(2))"),
    canonicalOf("CREATE TABLE u (a CHAR(2) CHARACTER SET latin1) CHARSET latin1"),
  );
  assert.deepEqual(
    canonicalOf("CREATE DATABASE d; CREATE TABLE d.t (a TEXT)"),
    canonicalOf("CREATE DATABASE d CHARACTER SET utf8mb4; CREATE TABLE d.t (a TEXT)"),
  );
});

test("namespaces, tables and views are sorted; columns keep their order", () => {
  const model = canonicalOf(`CREATE DATABASE z; CREATE DATABASE a;
    CREATE TABLE z.b (y INT, x INT); CREATE TABLE a.b (x INT); CREATE TABLE c (x INT);
    CREATE VIEW z.v AS SELECT x FROM z.b; CREATE VIEW c2 AS SELECT x FROM c`);
  assert.deepEqual(
    model.namespaces!.map((item) => item.name),
    ["a", "z"],
  );
  assert.deepEqual(
    model.tables.map((table) => [table.identity.schema ?? null, table.name]),
    [
      [null, "c"],
      ["a", "b"],
      ["z", "b"],
    ],
  );
  assert.deepEqual(
    model.tables[2]!.columns.map((column) => column.name),
    ["y", "x"],
  );
  assert.deepEqual(model.views, [
    { identity: { name: "c2" }, name: "c2", query: null },
    { identity: { name: "v", schema: "z" }, name: "v", query: null },
  ]);
});

test("columns keep their type, NotNull, default form, OnUpdate, AutoIncrement and storage", () => {
  const [table] = canonicalOf(`CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY,
    a INT DEFAULT 1 CHECK (a > 0), b DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ON UPDATE CURRENT_TIMESTAMP(3), c INT DEFAULT (a + 1), d INT AS (a * 2) STORED NOT NULL,
    e INT NULL)`).tables;
  assert.deepEqual(
    table!.columns.map((column) => [column.name, column.constraints]),
    [
      [
        "id",
        [
          { kind: "NotNull", properties: {} },
          { kind: "AutoIncrement", properties: {} },
        ],
      ],
      ["a", [{ kind: "Default", properties: { literal: null } }]],
      [
        "b",
        [
          { kind: "NotNull", properties: {} },
          { kind: "Default", properties: { now: 3 } },
          { kind: "OnUpdate", properties: { now: 3 } },
        ],
      ],
      ["c", [{ kind: "Default", properties: { expression: null } }]],
      [
        "d",
        [
          { kind: "Generated", properties: { storage: "STORED" } },
          { kind: "NotNull", properties: {} },
        ],
      ],
      ["e", []],
    ],
  );
  // NOT NULL implied by the primary key is added even when the model omits it.
  const model = modelOf("CREATE TABLE t (id INT PRIMARY KEY)");
  const bare = {
    ...model,
    tables: model.tables.map((item) => ({
      ...item,
      columns: item.columns.map((column) => ({ ...column, constraints: [] })),
    })),
  };
  assert.deepEqual(
    Effect.runSync(canonicalDatabaseSchema(bare, defaults)),
    Effect.runSync(canonicalDatabaseSchema(model, defaults)),
  );
});

test("an explicit DEFAULT NULL has no Default; other default forms are kept", () => {
  const [nullable] = canonicalOf("CREATE TABLE t (c DATETIME DEFAULT NULL)").tables;
  const [omitted] = canonicalOf("CREATE TABLE t (c DATETIME)").tables;
  assert.deepEqual(nullable!.columns, omitted!.columns);
  assert.deepEqual(nullable!.columns[0]!.constraints, []);
  const [table] = canonicalOf(`CREATE TABLE t (a INT DEFAULT 0, b VARCHAR(3) DEFAULT 'x',
    c DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3), d INT DEFAULT (a + 1), e INT DEFAULT NULL)`).tables;
  assert.deepEqual(
    table!.columns.map((column) => column.constraints),
    [
      [{ kind: "Default", properties: { literal: null } }],
      [{ kind: "Default", properties: { literal: null } }],
      [{ kind: "Default", properties: { now: 3 } }],
      [{ kind: "Default", properties: { expression: null } }],
      [],
    ],
  );
});

test("constraints are the physical set with resolved names, NO ACTION and reduced checks", () => {
  const sql = `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
    CREATE TABLE t (a INT CHECK (a > 0), b INT, CONSTRAINT z CHECK (b > 0),
      FOREIGN KEY ix (b) REFERENCES p (id) ON DELETE CASCADE,
      CONSTRAINT fk FOREIGN KEY (a, b) REFERENCES p (id, k), INDEX ib ((b + 1) DESC, a))`;
  const t = canonicalOf(sql).tables.find((table) => table.name === "t")!;
  assert.deepEqual(t.constraints, [
    {
      kind: "ForeignKey",
      properties: {
        columns: ["a", "b"],
        name: "fk",
        onDelete: "NO ACTION",
        onUpdate: "NO ACTION",
        referencedColumns: ["id", "k"],
        table: "p",
      },
    },
    { kind: "Check", properties: { name: "t_chk_1" } },
    {
      kind: "ForeignKey",
      properties: {
        columns: ["b"],
        name: "t_ibfk_1",
        onDelete: "CASCADE",
        onUpdate: "NO ACTION",
        referencedColumns: ["id"],
        table: "p",
      },
    },
    { kind: "Check", properties: { name: "z" } },
  ]);
  assert.deepEqual(
    t.indexes!.map((index) => [index.name, index.terms]),
    [
      ["fk", [{ column: "a" }, { column: "b" }]],
      ["ib", [{ expression: null, order: "DESC" }, { column: "a" }]],
      // The supporting index of `FOREIGN KEY ix (b)`: the expression term does not cover it.
      ["ix", [{ column: "b" }]],
    ],
  );
  const p = canonicalOf(sql).tables.find((table) => table.name === "p")!;
  assert.deepEqual(p.constraints, [
    {
      kind: "PrimaryKey",
      properties: { name: "PRIMARY", parts: [{ column: "id" }] },
    },
  ]);
  // The physical set keeps check expressions and the declared order of nothing else.
  const physical = physicalTable(modelOf(sql).tables[1]!);
  assert.deepEqual(
    physical.constraints.map((item) => item.properties["name"]),
    ["fk", "t_chk_1", "t_ibfk_1", "z"],
  );
  assert.ok(
    physical.constraints.every((item) => item.kind !== "Check" || item.properties["expression"]),
  );
});

test("equal schemas written differently have equal canonical forms", () => {
  assert.deepEqual(
    canonicalOf(`CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE t (a INT NOT NULL, b INT CHECK (b > 0), UNIQUE (a),
        FOREIGN KEY (b) REFERENCES p (id) ON DELETE NO ACTION)`),
    canonicalOf(`CREATE TABLE p (id INT, PRIMARY KEY (id));
      CREATE TABLE t (a INT NOT NULL, b INT, CHECK (b < 0), FOREIGN KEY (b) REFERENCES p (id),
        INDEX b (b));
      CREATE UNIQUE INDEX a ON t (a)`),
  );
});

const fixtures = new URL("./fixtures/schema/valid/", import.meta.url);

test("the canonical form of every valid fixture is stable under JSON restoration", () => {
  const files = globSync("*.sql", { cwd: fixtures }).toSorted();
  assert.ok(files.length >= 5);
  for (const file of files) {
    const model = modelOf(readFileSync(new URL(file, fixtures), "utf8"));
    const canonical = Effect.runSync(canonicalDatabaseSchema(model, defaults));
    const restored = JSON.parse(JSON.stringify(model)) as DatabaseSchema;
    assert.deepEqual(Effect.runSync(canonicalDatabaseSchema(restored, defaults)), canonical, file);
    assert.deepEqual(JSON.parse(JSON.stringify(canonical)), canonical, file);
    assert.deepEqual(Effect.runSync(canonicalDatabaseSchema(canonical, defaults)), canonical, file);
  }
});

test("lossy canonical models are refused by fromDatabaseSchema", () => {
  for (const sql of [
    "CREATE TABLE t (a INT CHECK (a > 0))",
    "CREATE TABLE t (a INT DEFAULT 1)",
    "CREATE TABLE t (a INT PRIMARY KEY)",
    "CREATE TABLE t (a INT); CREATE INDEX i ON t ((a + 1))",
    "CREATE TABLE t (a INT); CREATE VIEW v AS SELECT a FROM t",
  ]) {
    const result = Effect.runSync(Effect.result(fromDatabaseSchema(canonicalOf(sql))));
    assert.ok(Result.isFailure(result), sql);
  }
});

test("the canonical form omits external tables but retains a managed foreign key to one (MYF-03 G1)", () => {
  const model = modelOf(`DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
    CREATE DATABASE app;
    CREATE TABLE app.c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`);
  const canonical = Effect.runSync(canonicalDatabaseSchema(model, defaults));
  // The externals are omitted only after the shared gateway validates them; the managed table
  // and its qualified foreign key are retained, referencing the external table by name.
  assert.equal(canonical.externals, undefined);
  const table = canonical.tables.find((item) => item.name === "c");
  assert.ok(table !== undefined, "the managed table is retained");
  const foreignKey = table.constraints.find((item) => item.kind === "ForeignKey");
  assert.ok(foreignKey !== undefined, "the managed foreign key is retained");
  assert.equal(foreignKey.properties["database"], "auth");
  assert.equal(foreignKey.properties["table"], "users");
  assert.deepEqual(foreignKey.properties["referencedColumns"], ["id"]);
});
