// The MariaDB model (ADR 0012 slice 6): MySQL's mapping under MariaDB's charset table,
// per-table constraint-name scope and DESC-covering key parts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, DatabaseTable, SchemaDiffError } from "@uncutsql/core";
import { toDatabaseSchema as mysqlToDatabaseSchema, supportIndexes } from "@uncutsql/mysql";

import { collationCharsets, defaultCollations } from "../src/charsets.ts";
import { dialect, fromDatabaseSchema, schema, toDatabaseSchema, trivia } from "../src/index.ts";
import { mariadbUsableKeyPart } from "../src/model.ts";

const schemaDocument = document(schema, trivia);
const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (text: string) => run(schemaDocument.decode(text));
const modelOf = (text: string): DatabaseSchema => run(toDatabaseSchema(parse(text)));

test("RENAME TABLE keeps every constraint name, and foreign keys follow the table", () => {
  const { tables } = modelOf(`CREATE TABLE a (id INT NOT NULL PRIMARY KEY, KEY up (id),
      CONSTRAINT a_chk_1 CHECK (id > 0), CONSTRAINT a_ibfk_1 FOREIGN KEY up (id) REFERENCES a (id));
    RENAME TABLE a TO b`);
  assert.deepEqual(
    tables[0]!.constraints
      .filter((item) => item.kind !== "PrimaryKey")
      .map(({ properties }) => [properties["name"], properties["table"]]),
    [
      ["a_chk_1", undefined],
      ["a_ibfk_1", "b"],
    ],
  );
});

const diagnostics = (text: string) => {
  const result = run(Effect.result(toDatabaseSchema(parse(text))));
  assert.ok(Result.isFailure(result), `${text} is accepted`);
  return (result.failure as SchemaDiffError).diagnostics;
};

/** `[charset, collation]` of each charset column of the first table. */
const pairs = (table: DatabaseTable) =>
  table.columns.flatMap((column) => {
    const type = column.dataType as { readonly charset?: string; readonly collation?: string };
    return type.charset === undefined ? [] : [[column.name, type.charset, type.collation]];
  });

/** The text of `fromDatabaseSchema` over the JSON round trip of a document's model. */
const restored = (text: string): string =>
  run(
    Effect.flatMap(
      fromDatabaseSchema(JSON.parse(JSON.stringify(modelOf(text))) as DatabaseSchema),
      (statements) => schemaDocument.encode(statements),
    ),
  );

test("the charset table has the rows of P9 and the character_set_collations defaults", () => {
  const counts: Record<string, number> = {};
  for (const charset of Object.values(collationCharsets)) {
    counts[charset] = (counts[charset] ?? 0) + 1;
  }
  // COLLATIONS has 4, 10, 35 and 78 rows; the utf8 charsets add 184 `uca1400` full names each.
  assert.deepEqual(counts, { ascii: 4, latin1: 10, utf8mb3: 35 + 184, utf8mb4: 78 + 184 });
  assert.deepEqual(defaultCollations, {
    ascii: "ascii_general_ci",
    latin1: "latin1_swedish_ci",
    utf8mb3: "utf8mb3_uca1400_ai_ci",
    utf8mb4: "utf8mb4_uca1400_ai_ci",
  });
  for (const [charset, collation] of Object.entries(defaultCollations)) {
    assert.equal(collationCharsets[collation], charset);
  }
  assert.equal(Object.keys(collationCharsets).filter((name) => name.includes("0900")).length, 44);
});

test("a charset without COLLATE takes its own default, not the table's or the database's", () => {
  // P9's declarations t1–t8, with a database `utf8mb4_bin`.
  const model = modelOf(`CREATE DATABASE d CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
    CREATE TABLE d.t1 (a VARCHAR(5));
    CREATE TABLE d.t2 (a VARCHAR(5)) CHARACTER SET utf8mb4;
    CREATE TABLE d.t3 (a VARCHAR(5) CHARACTER SET utf8mb4) COLLATE utf8mb4_bin;
    CREATE TABLE d.t4 (a VARCHAR(5) CHARACTER SET latin1);
    CREATE TABLE d.t5 (a VARCHAR(5)) CHARACTER SET latin1;
    CREATE TABLE d.t6 (a VARCHAR(5) COLLATE utf8mb4_0900_ai_ci) COLLATE utf8mb4_0900_as_cs;
    CREATE TABLE d.t7 (a VARCHAR(5) CHARACTER SET utf8mb3, b VARCHAR(5) CHARACTER SET utf8);
    CREATE TABLE d.t8 (a VARCHAR(5)) COLLATE utf8mb4_unicode_ci`);
  assert.deepEqual(
    model.tables.flatMap((table) =>
      pairs(table).map(([column, ...pair]) => [`${table.name}.${column}`, ...pair].join(" ")),
    ),
    [
      "t1.a utf8mb4 utf8mb4_bin",
      "t2.a utf8mb4 utf8mb4_uca1400_ai_ci",
      "t3.a utf8mb4 utf8mb4_uca1400_ai_ci",
      "t4.a latin1 latin1_swedish_ci",
      "t5.a latin1 latin1_swedish_ci",
      "t6.a utf8mb4 utf8mb4_0900_ai_ci",
      "t7.a utf8mb3 utf8mb3_uca1400_ai_ci",
      "t7.b utf8mb3 utf8mb3_uca1400_ai_ci",
      "t8.a utf8mb4 utf8mb4_unicode_ci",
    ],
  );
  assert.deepEqual(model.namespaces![0]!.options, {
    "mysql:charset": "utf8mb4",
    "mysql:collation": "utf8mb4_bin",
  });
  assert.deepEqual(model.tables[5]!.options, {
    "mysql:charset": "utf8mb4",
    "mysql:collation": "utf8mb4_0900_as_cs",
  });
});

test("aliases: utf8 is utf8mb3, a 0900 name is kept as written, uca1400 full names resolve", () => {
  const [table] = modelOf(`CREATE TABLE t (
    a TEXT CHARSET UTF8, b TEXT COLLATE utf8_general_ci, c TEXT COLLATE UTF8MB4_0900_AI_CI,
    d TEXT COLLATE utf8mb4_uca1400_swedish_nopad_as_cs, e TEXT CHARSET utf8mb4,
    f TEXT COLLATE utf8mb3_uca1400_ai_ci) CHARSET ascii`).tables;
  assert.deepEqual(pairs(table!), [
    ["a", "utf8mb3", "utf8mb3_uca1400_ai_ci"],
    ["b", "utf8mb3", "utf8mb3_general_ci"],
    ["c", "utf8mb4", "utf8mb4_0900_ai_ci"],
    ["d", "utf8mb4", "utf8mb4_uca1400_swedish_nopad_as_cs"],
    ["e", "utf8mb4", "utf8mb4_uca1400_ai_ci"],
    ["f", "utf8mb3", "utf8mb3_uca1400_ai_ci"],
  ]);
  // MySQL's table differs: its utf8mb4 default is utf8mb4_0900_ai_ci, and uca1400 is unknown.
  const mysql = run(mysqlToDatabaseSchema(parse("CREATE TABLE t (e TEXT CHARSET utf8mb4)")));
  assert.deepEqual(pairs(mysql.tables[0]!), [["e", "utf8mb4", "utf8mb4_0900_ai_ci"]]);
});

test("rejections: unknown charsets and collations, binary, and mismatched pairs", () => {
  const cases: Readonly<Record<string, readonly [string, RegExp]>> = {
    "CREATE DATABASE d CHARSET koi8r": [
      "InvalidCharset",
      /unsupported charset koi8r: use utf8mb4, utf8mb3, latin1 or ascii$/,
    ],
    "CREATE TABLE t (v TEXT CHARSET binary)": ["InvalidDataType", /use BINARY, VARBINARY or BLOB/],
    "CREATE TABLE t (v TEXT CHARSET latin1 COLLATE utf8mb4_0900_ai_ci)": [
      "InvalidDataType",
      /COLLATION 'utf8mb4_0900_ai_ci' is not valid for CHARACTER SET 'latin1'/,
    ],
    "CREATE TABLE t (v TEXT COLLATE utf8mb4_ja_0900_as_cs)": [
      "InvalidDataType",
      /unknown collation utf8mb4_ja_0900_as_cs/,
    ],
    "CREATE TABLE t (v TEXT COLLATE utf8mb4_uca1400_klingon_ai_ci)": [
      "InvalidDataType",
      /unknown collation utf8mb4_uca1400_klingon_ai_ci \(the supported charsets are utf8mb4, utf8mb3, latin1 and ascii\)/,
    ],
  };
  for (const [text, [code, message]] of Object.entries(cases)) {
    const [diagnostic, ...rest] = diagnostics(text);
    assert.deepEqual(rest, [], text);
    assert.equal(diagnostic!.code, code, text);
    assert.match(diagnostic!.message, message, text);
  }
  // Writing back refuses a pair outside the table.
  const model = modelOf("CREATE TABLE t (v TEXT)");
  const foreign = {
    ...model,
    tables: [
      {
        ...model.tables[0]!,
        options: { "mysql:charset": "utf8mb4", "mysql:collation": "utf8mb4_ja_0900_as_cs" },
      },
    ],
  };
  assert.ok(Result.isFailure(run(Effect.result(fromDatabaseSchema(foreign)))));
});

test("name scope: equal CHECK and foreign-key names in two tables are accepted", () => {
  const text = `CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE a (x INT, CONSTRAINT c CHECK (x > 0), CONSTRAINT f FOREIGN KEY (x) REFERENCES p (id));
    CREATE TABLE b (x INT, CONSTRAINT c CHECK (x > 0), CONSTRAINT f FOREIGN KEY (x) REFERENCES p (id))`;
  assert.equal(modelOf(text).tables.length, 3);
  assert.deepEqual(
    run(Effect.result(mysqlToDatabaseSchema(parse(text)))).pipe((result) =>
      Result.isFailure(result) ? result.failure.diagnostics.map((item) => item.code) : [],
    ),
    ["DuplicateConstraintName", "DuplicateConstraintName"],
  );
  assert.equal(modelOf(restored(text)).tables.length, 3);
});

test("name scope: duplicates within a table are refused, a foreign key's index name included", () => {
  const parent = "CREATE TABLE p (id INT PRIMARY KEY, k INT UNIQUE);";
  const cases: Readonly<Record<string, string>> = {
    "CONSTRAINT c CHECK (x > 0), CONSTRAINT c CHECK (x < 9)": "c",
    "CONSTRAINT c CHECK (x > 0), CONSTRAINT C FOREIGN KEY (x) REFERENCES p (id)": "C",
    "CONSTRAINT fx CHECK (x > 0), FOREIGN KEY fx (x) REFERENCES p (id)": "fx",
    // The index name is the constraint name when there is no CONSTRAINT symbol (P13).
    "FOREIGN KEY fx (x) REFERENCES p (id), FOREIGN KEY fx (y) REFERENCES p (k)": "fx",
  };
  for (const [elements, name] of Object.entries(cases)) {
    const text = `${parent} CREATE TABLE t (x INT, y INT, ${elements})`;
    // Two `FOREIGN KEY fx` also give two keys named `fx` (`DuplicateIndex`).
    const found = diagnostics(text).filter((item) => item.code !== "DuplicateIndex");
    assert.deepEqual(
      found.map((item) => item.code),
      ["DuplicateConstraintName"],
      text,
    );
    assert.equal(
      found[0]!.message,
      `Constraint name ${name} of t is already used in its table by a CHECK or FOREIGN KEY`,
    );
  }
  // With a CONSTRAINT symbol, the index name is not a constraint name.
  assert.equal(
    modelOf(`${parent} CREATE TABLE t (x INT, CONSTRAINT fx CHECK (x > 0),
      CONSTRAINT g FOREIGN KEY fx (x) REFERENCES p (id))`).tables.length,
    2,
  );
});

test("key parts: a DESC key part covers a foreign key, a prefix does not", () => {
  const desc = `CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE c (a INT, FOREIGN KEY (a) REFERENCES p (id), KEY x (a DESC))`;
  const table = modelOf(desc).tables[1]!;
  assert.deepEqual(
    table.indexes?.map((index) => index.name),
    ["x"],
  );
  assert.deepEqual(supportIndexes(table, mariadbUsableKeyPart), []);
  // MySQL keeps the generated key `a` beside the DESC key.
  const mysql = run(mysqlToDatabaseSchema(parse(desc))).tables[1]!;
  assert.deepEqual(
    supportIndexes(mysql).map((index) => index.name),
    ["a"],
  );
  // A key named like the foreign key's column no longer collides (P13: `KEY a (a DESC)`).
  assert.deepEqual(
    modelOf(`CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (a INT, FOREIGN KEY (a) REFERENCES p (id), KEY a (a DESC))`).tables[1]!.indexes?.map(
      (index) => index.name,
    ),
    ["a"],
  );
  const prefix = modelOf(`CREATE TABLE p (id VARCHAR(9) PRIMARY KEY);
    CREATE TABLE c (a VARCHAR(9), FOREIGN KEY (a) REFERENCES p (id), KEY x (a(3)))`).tables[1]!;
  assert.deepEqual(
    supportIndexes(prefix, mariadbUsableKeyPart).map((index) => index.name),
    ["a"],
  );
});

test("ALTER DATABASE takes MariaDB's charset table, and combined documents are located", () => {
  const text = "CREATE DATABASE d; ALTER DATABASE d COLLATE utf8mb4_uca1400_ai_ci";
  assert.deepEqual(modelOf(text).namespaces![0]!.options, {
    "mysql:charset": "utf8mb4",
    "mysql:collation": "utf8mb4_uca1400_ai_ci",
  });
  const ast = dialect.combineSchemas!([parse("CREATE DATABASE d"), parse("DROP DATABASE e")]);
  const result = run(Effect.result(dialect.toDatabaseSchema(ast)));
  assert.ok(Result.isFailure(result));
  assert.deepEqual(
    (result.failure as SchemaDiffError).diagnostics.map(({ code, document, statement }) => [
      code,
      document,
      statement,
    ]),
    [["UndeclaredNamespace", 1, 0]],
  );
});
