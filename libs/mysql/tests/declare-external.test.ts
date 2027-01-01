// ADR 0065 Decision 10.4, Option A: minimal DECLARE EXTERNAL TABLE syntax, and the S2a model that
// registers a declaration as an external table (externals.test.ts covers the model in depth).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { declareExternalTable, schema, toDatabaseSchema } from "../src/index.ts";
import type { DeclareExternalTable } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const external = document(declareExternalTable, trivia);
const schemaDocument = document(schema, trivia);

const decode = (source: string): DeclareExternalTable => run(external.decode(source));

/** decode → encode gives `expected`, which reads back to the same AST, also after JSON. */
const roundTrip = (source: string, expected: string): DeclareExternalTable => {
  const value = decode(source);
  const rendered = run(external.encode(value));
  assert.equal(rendered, expected, source);
  assert.deepEqual(decode(rendered), value, source);
  assert.equal(run(external.encode(JSON.parse(JSON.stringify(value)))), rendered, source);
  return value;
};

const failure = (source: string): string => {
  const result = run(Effect.result(schemaDocument.decode(source)));
  assert.ok(Result.isFailure(result), `${source} is accepted`);
  return String(result.failure);
};

const refused = (source: string, name: string): void => {
  const message = failure(source);
  assert.ok(message.includes(`${name} in an external declaration`), message);
  assert.ok(message.includes("is not supported yet"), message);
};

test("external tables keep their written spelling and AST", () => {
  assert.deepEqual(
    roundTrip("declare external table app.users ()", "DECLARE EXTERNAL TABLE app.users ()"),
    {
      _tag: "DeclareExternalTable",
      database: "app",
      elements: [],
      name: "users",
    },
  );
  const value = roundTrip(
    "declare external table app.users (id int not null primary key, email varchar(255) unique, pair int, primary key (id, pair), unique (email, pair))",
    "DECLARE EXTERNAL TABLE app.users (\n  id INT NOT NULL PRIMARY KEY,\n  email VARCHAR(255) UNIQUE,\n  pair INT,\n  PRIMARY KEY (id, pair),\n  UNIQUE (email, pair)\n)",
  );
  assert.deepEqual(
    value.elements.map((element) =>
      element._tag === "Column"
        ? [element._tag, element.name, element.key, element.notNull, element.type]
        : [element._tag, element.columns],
    ),
    [
      ["Column", "id", "PRIMARY KEY", true, { name: "int" }],
      ["Column", "email", "UNIQUE", undefined, { length: 255, name: "varchar" }],
      ["Column", "pair", undefined, undefined, { name: "int" }],
      ["PrimaryKey", ["id", "pair"]],
      ["Unique", ["email", "pair"]],
    ],
  );
});

test("reserved names are backticked and MySQL type parameters round-trip", () => {
  roundTrip(
    "declare external table `order`.`select` (`primary` int, primary key (`primary`))",
    "DECLARE EXTERNAL TABLE `order`.`select` (\n  `primary` INT,\n  PRIMARY KEY (`primary`)\n)",
  );
  const value = roundTrip(
    "DECLARE EXTERNAL TABLE app.t (v VARCHAR(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, n INT UNSIGNED)",
    "DECLARE EXTERNAL TABLE app.t (\n  v VARCHAR(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,\n  n INT UNSIGNED\n)",
  );
  assert.deepEqual(value.elements[0], {
    _tag: "Column",
    name: "v",
    type: {
      charset: "utf8mb4",
      collation: "utf8mb4_bin",
      length: 10,
      name: "varchar",
    },
  });
});

test("the schema dispatcher reads and writes DECLARE EXTERNAL TABLE", () => {
  const statements = run(schemaDocument.decode("DECLARE EXTERNAL TABLE app.t (id INT);"));
  assert.deepEqual(statements, [
    {
      _tag: "DeclareExternalTable",
      database: "app",
      elements: [{ _tag: "Column", name: "id", type: { name: "int" } }],
      name: "t",
    },
  ]);
  assert.equal(
    run(schemaDocument.encode(statements)),
    "DECLARE EXTERNAL TABLE app.t (\n  id INT\n);",
  );
  assert.match(failure("DECLARE EXTERNAL VIEW app.v AS SELECT 1"), /DECLARE EXTERNAL VIEW/);
  assert.match(failure("DECLARE c CURSOR FOR SELECT 1"), /DECLARE C/);
});

test("the model registers a declaration as an external table outside the managed scope", () => {
  const statements = run(schemaDocument.decode("DECLARE EXTERNAL TABLE app.t (id INT);"));
  const model = run(toDatabaseSchema(statements));
  assert.deepEqual(model.tables, []);
  assert.deepEqual(model.namespaces, []);
  assert.deepEqual(model.externals?.tables, [
    {
      columns: [{ constraints: [], dataType: { name: "int" }, key: "id", name: "id" }],
      constraints: [],
      identity: { name: "t", schema: "app" },
      name: "t",
      options: {},
    },
  ]);
});

test("the model refuses an unqualified declaration: the connection database is always managed", () => {
  const statements = run(schemaDocument.decode("DECLARE EXTERNAL TABLE t (id INT);"));
  const result = run(Effect.result(toDatabaseSchema(statements)));
  assert.ok(Result.isFailure(result));
  assert.deepEqual(
    result.failure.diagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      statement: diagnostic.statement,
      table: diagnostic.table,
    })),
    [
      {
        code: "ExternalInManagedNamespace",
        statement: 0,
        table: { name: "t" },
      },
    ],
  );
});

test("excluded column clauses are rejected by name", () => {
  const column: readonly (readonly [string, string])[] = [
    ["DEFAULT 1", "DEFAULT"],
    ["NOT NULL DEFAULT 1", "DEFAULT"],
    ["CHECK (id > 0)", "CHECK"],
    ["REFERENCES p", "REFERENCES"],
    ["GENERATED ALWAYS AS (1) STORED", "GENERATED"],
    ["AUTO_INCREMENT", "AUTO_INCREMENT"],
    ["ON UPDATE CURRENT_TIMESTAMP", "ON UPDATE"],
    ["NULL", "NULL"],
    ["CONSTRAINT c UNIQUE", "CONSTRAINT"],
    ["COMMENT 'x'", "COMMENT"],
    ["INVISIBLE", "INVISIBLE"],
    ["UNIQUE NOT NULL", "NOT NULL after a column key"],
    ["UNIQUE PRIMARY KEY", "a second column key"],
    ["PRIMARY KEY UNIQUE", "a second column key"],
    ["UNIQUE KEY", "KEY"],
    ["UNIQUE uq", "a key name"],
    ["PRIMARY KEY USING BTREE", "USING"],
    ["PRIMARY KEY DESC", "DESC"],
    ["UNIQUE ASC", "ASC"],
  ];
  for (const [clause, name] of column) {
    refused(`DECLARE EXTERNAL TABLE app.t (id INT ${clause})`, name);
  }
});

test("excluded table keys and options are rejected by name", () => {
  const statements: readonly (readonly [string, string])[] = [
    ["(CONSTRAINT c UNIQUE (id))", "CONSTRAINT"],
    ["(FOREIGN KEY (id) REFERENCES p)", "FOREIGN KEY"],
    ["(CHECK (id > 0))", "CHECK"],
    ["(LIKE p)", "LIKE"],
    ["(UNIQUE KEY (id))", "KEY"],
    ["(UNIQUE uq (id))", "a key name"],
    ["(PRIMARY KEY (id) USING BTREE)", "USING"],
    ["(UNIQUE (id) INVISIBLE)", "INVISIBLE"],
    ["(PRIMARY KEY (id DESC))", "DESC"],
    ["(PRIMARY KEY (id ASC))", "ASC"],
    ["(PRIMARY KEY (id(5)))", "a prefix length"],
    ["(PRIMARY KEY ((id + 1)))", "a functional key part"],
    ["(UNIQUE (id, (id + 1)))", "a functional key part"],
    ["(PRIMARY KEY ())", "an empty key column list"],
    ["() ENGINE = InnoDB", "ENGINE"],
    ["() PARTITION BY HASH (id) PARTITIONS 2", "PARTITION BY"],
    ["() USING BTREE", "USING"],
    ["() COMMENT 'x'", "COMMENT"],
  ];
  for (const [rest, name] of statements) {
    refused(`DECLARE EXTERNAL TABLE app.t ${rest}`, name);
  }
  refused("DECLARE EXTERNAL TABLE IF NOT EXISTS app.t ()", "IF NOT EXISTS");
  refused("DECLARE EXTERNAL TABLE app.t AS SELECT 1", "AS query");
});
