import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect, encodeMigration } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (text: string) => run(dialect.parse(text));
const modelOf = (text: string) => run(dialect.toDatabaseSchema(parse(text)));

const diagnosticsOf = (...documents: readonly string[]) => {
  const parts = documents.map(parse);
  const ast = parts.length === 1 ? parts[0]! : dialect.combineSchemas!(parts);
  const result = run(Effect.result(dialect.toDatabaseSchema(ast)));
  assert.ok(Result.isFailure(result), `${documents.join(" | ")} is accepted`);
  return (result.failure as SchemaDiffError).diagnostics.map(
    ({ code, document, message, statement }) => ({ code, document, message, statement }),
  );
};

const codes = (text: string) => diagnosticsOf(text).map((item) => item.code);

const parseFailure = (text: string): string => {
  const result = run(Effect.result(dialect.parse(text)));
  assert.ok(Result.isFailure(result), `${text} is accepted`);
  return result.failure.message;
};

const options = (charset: string, collation: string) => ({
  "mysql:charset": charset,
  "mysql:collation": collation,
});

test("ALTER DATABASE and DROP DATABASE parse, format and survive JSON", () => {
  for (const [source, expected] of [
    [
      "alter database d default charset latin1 collate = latin1_bin",
      "ALTER DATABASE d CHARACTER SET = latin1 COLLATE = latin1_bin;",
    ],
    [
      "ALTER SCHEMA `Mixed Case` COLLATE ascii_bin",
      "ALTER SCHEMA `Mixed Case` COLLATE = ascii_bin;",
    ],
    ["drop database d", "DROP DATABASE d;"],
    ["DROP SCHEMA `select`", "DROP SCHEMA `select`;"],
  ] as const) {
    const value = parse(source);
    const text = run(dialect.format!(value));
    assert.equal(text, expected, source);
    assert.deepEqual(parse(text), value, source);
    assert.equal(run(dialect.format!(JSON.parse(JSON.stringify(value)))), text, source);
  }
});

test("the migration writer's database statements read back", () => {
  const script = run(
    encodeMigration({
      statements: [
        { _tag: "AlterDatabase", charset: "latin1", collation: "latin1_bin", name: "d" },
        { _tag: "DropDatabase", name: "d" },
      ],
      warnings: [],
    }),
  );
  assert.ok(
    script.endsWith(
      "ALTER DATABASE d CHARACTER SET = latin1 COLLATE = latin1_bin;\nDROP DATABASE d;",
    ),
    script,
  );
  assert.deepEqual(
    parse(script).map((statement) => statement._tag),
    ["AlterDatabase", "DropDatabase"],
  );
});

test("unread statements and forms are not supported yet", () => {
  for (const [source, subject] of [
    ["DROP TABLE t", /^The DROP TABLE statement at 1:1/],
    ["ALTER TABLE t DROP COLUMN a", /^The ALTER TABLE statement at 1:1/],
    ["RENAME TABLE a TO b", /^The RENAME TABLE statement/],
    ["INSERT INTO t VALUES (1)", /^The INSERT INTO statement/],
    ["DROP DATABASE IF EXISTS d", /^DROP DATABASE IF EXISTS at 1:15/],
    ["ALTER DATABASE CHARACTER SET latin1", /^ALTER DATABASE without a database name/],
    ["ALTER DATABASE d READ ONLY = 1", /^READ ONLY/],
    ["ALTER DATABASE d CHARSET latin1 ENCRYPTION 'Y'", /^ENCRYPTION/],
  ] as const) {
    const message = parseFailure(source);
    assert.match(message, subject, source);
    assert.match(message, /is not supported yet$/, source);
  }
  assert.match(parseFailure("CREATE TRIGGER x"), /other statements are not supported yet/);
  parseFailure("ALTER DATABASE d");
});

test("ALTER DATABASE changes the defaults that later tables inherit", () => {
  const model = modelOf(`CREATE DATABASE d CHARSET latin1;
    CREATE TABLE d.a (x VARCHAR(1));
    ALTER DATABASE d COLLATE ascii_bin;
    CREATE TABLE d.b (x VARCHAR(1))`);
  assert.deepEqual(model.namespaces![0]!.options, options("ascii", "ascii_bin"));
  assert.deepEqual(
    model.tables.map((table) => table.options),
    [options("latin1", "latin1_swedish_ci"), options("ascii", "ascii_bin")],
  );
});

test("DROP DATABASE removes its objects and frees their names", () => {
  const model = modelOf(`CREATE DATABASE d; CREATE DATABASE e;
    CREATE TABLE d.p (id INT PRIMARY KEY);
    CREATE TABLE d.c (id INT, CONSTRAINT k CHECK (id > 0),
      CONSTRAINT f FOREIGN KEY (id) REFERENCES d.p (id));
    CREATE VIEW d.v AS SELECT id FROM d.p;
    DROP DATABASE d;
    CREATE DATABASE D;
    CREATE TABLE D.C (id INT, CONSTRAINT k CHECK (id > 0))`);
  assert.deepEqual(
    model.namespaces!.map((item) => item.name),
    ["e", "D"],
  );
  assert.deepEqual(
    model.tables.map((item) => item.identity),
    [{ name: "C", schema: "D" }],
  );
  assert.equal(model.views, undefined);
});

test("database preconditions fail at their statement", () => {
  assert.deepEqual(diagnosticsOf("CREATE DATABASE a; DROP DATABASE d"), [
    {
      code: "UndeclaredNamespace",
      document: undefined,
      message: "DROP DATABASE d: database d is not declared by an earlier statement",
      statement: 1,
    },
  ]);
  assert.deepEqual(diagnosticsOf("ALTER DATABASE d CHARSET latin1; CREATE TABLE d.t (a INT)"), [
    {
      code: "UndeclaredNamespace",
      document: undefined,
      message: "ALTER DATABASE d: database d is not declared by an earlier statement",
      statement: 0,
    },
  ]);
  assert.deepEqual(codes("CREATE DATABASE d; DROP DATABASE D"), ["CaseMismatch"]);
  assert.deepEqual(codes("CREATE DATABASE d; DROP DATABASE d; CREATE TABLE d.t (a INT)"), [
    "UndeclaredNamespace",
  ]);
  for (const bad of ["CHARSET klingon", "CHARSET latin1 COLLATE ascii_bin"]) {
    assert.deepEqual(codes(`CREATE DATABASE d; ALTER DATABASE d ${bad}`), ["InvalidCharset"], bad);
  }
});

test("DROP DATABASE is refused while another database references its tables", () => {
  assert.deepEqual(
    diagnosticsOf(`CREATE DATABASE d; CREATE DATABASE e;
      CREATE TABLE d.p (id INT PRIMARY KEY);
      CREATE TABLE e.c (id INT, FOREIGN KEY (id) REFERENCES d.p (id));
      DROP DATABASE d;
      CREATE DATABASE d;
      CREATE TABLE d.p (id INT PRIMARY KEY)`),
    [
      {
        code: "DependentObject",
        document: undefined,
        message: "DROP DATABASE d: a foreign key of table e.c references table d.p",
        statement: 4,
      },
    ],
  );
});

test("diagnostics of a combined document name their document", () => {
  assert.deepEqual(
    diagnosticsOf("CREATE DATABASE d", "CREATE TABLE t (a INT); DROP DATABASE x").map(
      ({ document, statement }) => [document, statement],
    ),
    [[1, 1]],
  );
  // A check made on the whole document is located at the statement that declares the table.
  assert.deepEqual(
    diagnosticsOf("CREATE DATABASE d", "CREATE TABLE d.t (a INT, a INT)").map(
      ({ document, statement }) => [document, statement],
    )[0],
    [1, 0],
  );
});
