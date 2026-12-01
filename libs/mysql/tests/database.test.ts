import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, DatabaseTable, SchemaDiffError } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const model = (text: string): DatabaseSchema =>
  run(Effect.flatMap(schemaDocument.decode(text), (ast) => toDatabaseSchema(ast)));

/** The diagnostic codes of a document the model rejects. */
const codes = (text: string): readonly string[] => {
  const result = run(
    Effect.result(Effect.flatMap(schemaDocument.decode(text), (ast) => toDatabaseSchema(ast))),
  );
  assert.ok(Result.isFailure(result), `${text} is accepted`);
  return (result.failure as SchemaDiffError).diagnostics.map((item) => item.code);
};

const table = (text: string, index = 0): DatabaseTable => model(text).tables[index]!;

/** `fromDatabaseSchema` fails with a message matching `pattern`. */
const refused = (value: DatabaseSchema, pattern: RegExp): void => {
  const result = run(Effect.result(fromDatabaseSchema(value)));
  assert.ok(Result.isFailure(result), "the model is accepted");
  assert.match(result.failure.message, pattern);
};

test("identities: unqualified tables have no schema; databases are namespaces without catalog", () => {
  const value = model(`CREATE DATABASE Shop CHARSET latin1;
    CREATE TABLE t (id INT);
    CREATE TABLE Shop.Items (id INT)`);
  assert.deepEqual(value.namespaces, [
    {
      identity: { name: "Shop" },
      name: "Shop",
      options: { "mysql:charset": "latin1", "mysql:collation": "latin1_swedish_ci" },
    },
  ]);
  assert.deepEqual(
    value.tables.map((item) => item.identity),
    [{ name: "t" }, { name: "Items", schema: "Shop" }],
  );
  assert.deepEqual(model("CREATE TABLE t (id INT)").namespaces, []);
});

test("qualifiers must name an earlier CREATE DATABASE", () => {
  assert.deepEqual(codes("CREATE TABLE app.t (id INT)"), ["UndeclaredNamespace"]);
  assert.deepEqual(codes("CREATE TABLE app.t (id INT); CREATE DATABASE app"), [
    "UndeclaredNamespace",
  ]);
  assert.deepEqual(
    codes(`CREATE DATABASE a; CREATE TABLE a.p (id INT PRIMARY KEY);
      CREATE TABLE a.c (p INT, FOREIGN KEY (p) REFERENCES b.p (id))`),
    ["UndeclaredNamespace"],
  );
});

test("system databases cannot be declared", () => {
  for (const name of ["mysql", "sys", "information_schema", "PERFORMANCE_SCHEMA"]) {
    assert.deepEqual(codes(`CREATE DATABASE ${name}`), ["SystemDatabase"], name);
  }
});

test("duplicate databases and tables, and IF NOT EXISTS", () => {
  assert.deepEqual(codes("CREATE DATABASE d; CREATE DATABASE d"), ["DuplicateNamespace"]);
  assert.deepEqual(
    model("CREATE DATABASE d; CREATE DATABASE IF NOT EXISTS d").namespaces!.length,
    1,
  );
  assert.deepEqual(codes("CREATE DATABASE d; CREATE DATABASE IF NOT EXISTS d CHARSET ascii"), [
    "IgnoredIfNotExists",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (a INT); CREATE TABLE t (a INT)"), [
    "RelationNameCollision",
  ]);
  assert.equal(
    model("CREATE TABLE t (a INT); CREATE TABLE IF NOT EXISTS t (a INT)").tables.length,
    1,
  );
  assert.deepEqual(codes("CREATE TABLE t (a INT); CREATE TABLE IF NOT EXISTS t (b INT)"), [
    "IgnoredIfNotExists",
  ]);
});

test("names that differ only by case are reported; column keys fold", () => {
  assert.deepEqual(codes("CREATE DATABASE d; CREATE DATABASE D"), ["CaseCollision"]);
  assert.deepEqual(codes("CREATE TABLE t (a INT); CREATE TABLE T (a INT)"), ["CaseCollision"]);
  // Different databases may hold tables whose names differ only by case.
  assert.equal(
    model("CREATE DATABASE d; CREATE TABLE t (a INT); CREATE TABLE d.T (a INT)").tables.length,
    2,
  );
  assert.deepEqual(codes("CREATE TABLE t (a INT, A INT)"), ["DuplicateColumn"]);
  assert.deepEqual(codes("CREATE TABLE t (a INT, INDEX i (a), KEY I (a))"), ["DuplicateIndex"]);
  const columns = table("CREATE TABLE t (`Mixed Case` INT, ÉTÉ INT)").columns;
  // Only ASCII letters fold (Decision 3).
  assert.deepEqual(
    columns.map((column) => [column.key, column.name]),
    [
      ["mixed case", "Mixed Case"],
      ["ÉtÉ", "ÉTÉ"],
    ],
  );
});

test("references whose spelling differs from the declaration only by case are reported", () => {
  assert.deepEqual(
    codes(
      "CREATE TABLE Parents (id INT PRIMARY KEY); CREATE TABLE c (p INT, FOREIGN KEY (p) REFERENCES parents (id))",
    ),
    ["CaseMismatch"],
  );
  assert.deepEqual(codes("CREATE DATABASE app; CREATE TABLE APP.t (id INT)"), ["CaseMismatch"]);
  assert.deepEqual(
    codes("CREATE TABLE t (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES T (id))"),
    ["CaseMismatch"],
  );
  // Same spelling, self-references and tables outside the document are not reported.
  assert.equal(
    model(`CREATE TABLE t (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES t (id),
      q INT, FOREIGN KEY (q) REFERENCES elsewhere (id))`).tables.length,
    1,
  );
});

test("foreign keys resolve their target database: the qualifier, else the child's database", () => {
  const value = model(`CREATE DATABASE app; CREATE DATABASE other;
    CREATE TABLE app.p (id INT PRIMARY KEY);
    CREATE TABLE app.c (a INT, b INT, CONSTRAINT fk FOREIGN KEY ix (A) REFERENCES p (ID) ON DELETE CASCADE);
    CREATE TABLE other.c (a INT, FOREIGN KEY (a) REFERENCES app.p (id));
    CREATE TABLE c (a INT, FOREIGN KEY (a) REFERENCES q (id))`);
  assert.deepEqual(
    value.tables.slice(1).map((item) => item.constraints[0]),
    [
      {
        kind: "ForeignKey",
        properties: {
          columns: ["a"],
          database: "app",
          index: "ix",
          name: "fk",
          onDelete: "CASCADE",
          referencedColumns: ["id"],
          table: "p",
        },
      },
      {
        kind: "ForeignKey",
        properties: { columns: ["a"], database: "app", referencedColumns: ["id"], table: "p" },
      },
      { kind: "ForeignKey", properties: { columns: ["a"], referencedColumns: ["id"], table: "q" } },
    ],
  );
});

test("primary-key columns are NOT NULL; an explicit NULL on one is reported", () => {
  const inline = table("CREATE TABLE t (id INT PRIMARY KEY, b INT NULL)");
  const element = table("CREATE TABLE t (id INT, b INT, CONSTRAINT pk PRIMARY KEY (ID))");
  assert.deepEqual(inline.columns[0]!.constraints, [{ kind: "NotNull", properties: {} }]);
  assert.deepEqual(inline.columns[1]!.constraints, []);
  assert.deepEqual(inline.constraints, [
    { kind: "PrimaryKey", properties: { parts: [{ column: "id" }] } },
  ]);
  // The PRIMARY KEY's CONSTRAINT name is not modeled: MySQL always names it PRIMARY.
  assert.deepEqual(element, inline);
  assert.deepEqual(codes("CREATE TABLE t (id INT NULL PRIMARY KEY)"), ["NullablePrimaryKey"]);
  assert.deepEqual(codes("CREATE TABLE t (id INT NULL, PRIMARY KEY (id))"), ["NullablePrimaryKey"]);
  assert.deepEqual(codes("CREATE TABLE t (id INT PRIMARY KEY, b INT, PRIMARY KEY (b))"), [
    "MultiplePrimaryKeys",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (id INT, PRIMARY KEY (nope))"), ["UnknownColumn"]);
});

test("column attributes have one model whatever their order", () => {
  const a = table(
    "CREATE TABLE t (u DATETIME NOT NULL DEFAULT NOW() ON UPDATE NOW(), n INT DEFAULT 1, e INT DEFAULT (1), g INT AS (n + 1) STORED NOT NULL)",
  );
  const b = table(
    "CREATE TABLE t (u DATETIME ON UPDATE CURRENT_TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL, n INT NULL DEFAULT 1, e INT DEFAULT (1), g INT GENERATED ALWAYS AS (n + 1) STORED NOT NULL)",
  );
  assert.deepEqual(a, b);
  assert.deepEqual(
    a.columns.map((column) => column.constraints.map((item) => item.kind)),
    [["NotNull", "Default", "OnUpdate"], ["Default"], ["Default"], ["Generated", "NotNull"]],
  );
  // The three default forms stay distinct.
  assert.deepEqual(
    a.columns
      .slice(0, 3)
      .map((column) =>
        Object.keys(column.constraints.find((item) => item.kind === "Default")!.properties),
      ),
    [["now"], ["literal"], ["expression"]],
  );
  assert.deepEqual(codes("CREATE TABLE t (a INT NULL NOT NULL)"), ["ConflictingAttribute"]);
  assert.deepEqual(codes("CREATE TABLE t (a INT DEFAULT 1 DEFAULT 2)"), ["DuplicateAttribute"]);
});

test("AUTO_INCREMENT: one per table, on a column that starts a key", () => {
  assert.ok(table("CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY)"));
  assert.ok(table("CREATE TABLE t (a INT, id INT AUTO_INCREMENT, PRIMARY KEY (id, a))"));
  assert.ok(table("CREATE TABLE t (id INT AUTO_INCREMENT UNIQUE)"));
  assert.ok(table("CREATE TABLE t (id INT AUTO_INCREMENT, b INT, INDEX i (id, b))"));
  assert.deepEqual(codes("CREATE TABLE t (a INT, id INT AUTO_INCREMENT, PRIMARY KEY (a, id))"), [
    "AutoIncrementNotKey",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (id INT AUTO_INCREMENT)"), ["AutoIncrementNotKey"]);
  assert.deepEqual(
    codes("CREATE TABLE t (a INT AUTO_INCREMENT PRIMARY KEY, b INT AUTO_INCREMENT UNIQUE)"),
    ["MultipleAutoIncrement"],
  );
});

test("named CHECK and FOREIGN KEY constraints share one name space per database", () => {
  assert.deepEqual(
    codes("CREATE TABLE t (a INT CONSTRAINT c CHECK (a > 0), CONSTRAINT C CHECK (a < 9))"),
    ["DuplicateConstraintName"],
  );
  assert.deepEqual(
    codes(`CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE t (a INT, CONSTRAINT x CHECK (a > 0));
      CREATE TABLE u (a INT, CONSTRAINT x FOREIGN KEY (a) REFERENCES p (id))`),
    ["DuplicateConstraintName"],
  );
  // Another database is another name space; unnamed constraints have no name in the model.
  const value = model(`CREATE DATABASE d;
    CREATE TABLE t (a INT, CONSTRAINT x CHECK (a > 0), CHECK (a < 9));
    CREATE TABLE d.t (a INT, CONSTRAINT x CHECK (a > 0))`);
  assert.deepEqual(
    value.tables[0]!.constraints.map((item) => item.properties["name"]),
    ["x", undefined],
  );
});

test("UNIQUE and INDEX are indexes keyed by their folded name; unnamed UNIQUE gets MySQL's name", () => {
  const value = table(
    "CREATE TABLE t (a INT UNIQUE, b INT, UNIQUE (a), CONSTRAINT Uq UNIQUE (b), INDEX Ix (b DESC, a ASC), UNIQUE KEY ((a + 1)))",
  );
  assert.deepEqual(value.indexes, [
    { key: "a", name: "a", terms: [{ column: "a" }], unique: true, where: null },
    { key: "a_2", name: "a_2", terms: [{ column: "a" }], unique: true, where: null },
    { key: "uq", name: "Uq", terms: [{ column: "b" }], unique: true, where: null },
    {
      key: "ix",
      name: "Ix",
      terms: [{ column: "b", order: "DESC" }, { column: "a" }],
      unique: false,
      where: null,
    },
    {
      key: "functional_index",
      name: "functional_index",
      terms: [value.indexes![4]!.terms[0]!],
      unique: true,
      where: null,
    },
  ]);
  assert.deepEqual(
    table("CREATE TABLE t (a INT UNIQUE)"),
    table("CREATE TABLE t (a INT, UNIQUE KEY a (a))"),
  );
});

test("column-attribute, table-level and CREATE INDEX forms give equal models", () => {
  const forms = [
    "CREATE TABLE t (a INT UNIQUE, b INT, INDEX Ix (b DESC, (a + 1)))",
    "CREATE TABLE t (a INT, b INT, UNIQUE (a), KEY Ix (b DESC, (a + 1)))",
    "CREATE TABLE t (a INT, b INT, CONSTRAINT a UNIQUE INDEX (a), INDEX Ix (b DESC, (a + 1)))",
    "CREATE TABLE t (a INT, b INT); CREATE UNIQUE INDEX a ON t (a); CREATE INDEX Ix ON t (b DESC, (a + 1))",
  ];
  const reference = model(forms[0]!);
  for (const text of forms) {
    assert.deepEqual(model(text), reference, text);
  }
  assert.deepEqual(
    reference.tables[0]!.indexes!.map((index) => [index.key, index.name, index.unique]),
    [
      ["a", "a", true],
      ["ix", "Ix", false],
    ],
  );
});

test("unnamed UNIQUE keys take the first column, then _2, _3, … until the name is free", () => {
  const names = (text: string) => table(text).indexes!.map((index) => index.name);
  assert.deepEqual(names("CREATE TABLE t (a INT UNIQUE, UNIQUE (a), UNIQUE (a, b), b INT)"), [
    "a",
    "a_2",
    "a_3",
  ]);
  // Names are given in declaration order; the base is the declared column.
  assert.deepEqual(names("CREATE TABLE t (a INT, UNIQUE (a), INDEX A_2 (a), UNIQUE (A))"), [
    "a",
    "A_2",
    "a_3",
  ]);
  // A later declaration cannot take a derived name.
  assert.deepEqual(codes("CREATE TABLE t (b INT, UNIQUE (b), UNIQUE (b), INDEX b_2 (b))"), [
    "DuplicateIndex",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (a INT UNIQUE); CREATE INDEX A ON t (a)"), [
    "DuplicateIndex",
  ]);
});

test("derived UNIQUE names account for the generated keys of foreign keys (ADR 0010 fact 5)", () => {
  const names = (text: string) => table(text, 1).indexes!.map((index) => index.name);
  const parent = "CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));";
  const fk = "FOREIGN KEY (a, b) REFERENCES p (id, k)";
  assert.deepEqual(names(`${parent} CREATE TABLE c (a INT, b INT, ${fk}, UNIQUE (a))`), ["a_2"]);
  assert.deepEqual(names(`${parent} CREATE TABLE c (a INT, b INT, UNIQUE (a), ${fk})`), ["a"]);
  assert.deepEqual(names(`${parent} CREATE TABLE c (a INT UNIQUE, b INT, ${fk})`), ["a"]);
  // A covered generated key takes no name; a survivor is named at its own position.
  assert.deepEqual(
    names(
      `${parent} CREATE TABLE c (d INT, e INT, FOREIGN KEY (d) REFERENCES p (id), UNIQUE (d DESC),
        FOREIGN KEY (d, e) REFERENCES p (id, k), UNIQUE (e))`,
    ),
    ["d", "e"],
  );
  assert.deepEqual(
    names(`${parent} CREATE TABLE c (a INT, FOREIGN KEY (a) REFERENCES p (id), UNIQUE (a))`),
    ["a"],
  );
});

test("foreign-key index names that collide, or are PRIMARY, are reported", () => {
  const parent = "CREATE TABLE p (id INT PRIMARY KEY);";
  const child = (body: string) => codes(`${parent} CREATE TABLE c (a INT, b INT, ${body})`);
  assert.deepEqual(child("KEY a (b), CONSTRAINT a FOREIGN KEY (a) REFERENCES p (id)"), [
    "DuplicateIndex",
  ]);
  assert.deepEqual(child("FOREIGN KEY a (a) REFERENCES p (id), KEY a (b)"), ["DuplicateIndex"]);
  assert.deepEqual(child("UNIQUE (b), CONSTRAINT b FOREIGN KEY (a) REFERENCES p (id)"), [
    "DuplicateIndex",
  ]);
  assert.deepEqual(child("FOREIGN KEY (a) REFERENCES p (id), KEY a (b)"), ["DuplicateIndex"]);
  assert.deepEqual(
    child("FOREIGN KEY ix (a) REFERENCES p (id), FOREIGN KEY ix (b) REFERENCES p (id)"),
    ["DuplicateIndex"],
  );
  assert.deepEqual(child("FOREIGN KEY `primary` (a) REFERENCES p (id)"), ["ReservedIndexName"]);
  // A covered foreign key's names never collide.
  const accepted = (body: string) =>
    model(`${parent} CREATE TABLE c (a INT, b INT, ${body})`).tables[1]!.indexes ?? [];
  accepted("KEY x (b), KEY y (a), CONSTRAINT x FOREIGN KEY (a) REFERENCES p (id)");
  accepted("FOREIGN KEY fx (a) REFERENCES p (id), FOREIGN KEY fx (a) REFERENCES p (id)");
  accepted("KEY y (a), FOREIGN KEY `PRIMARY` (a) REFERENCES p (id)");
  // A declared name after a derived one.
  assert.deepEqual(
    codes(`CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (a INT, b INT, c INT, FOREIGN KEY (a, b) REFERENCES p (id, k), UNIQUE (a),
        KEY a_2 (c))`),
    ["DuplicateIndex"],
  );
  assert.deepEqual(
    accepted("CONSTRAINT b FOREIGN KEY (a) REFERENCES p (id), UNIQUE (b)").map(
      (index) => index.name,
    ),
    ["b_2"],
  );
});

test("CREATE INDEX drops the generated keys it covers, then checks its name", () => {
  const parent = "CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));";
  assert.deepEqual(
    model(
      `${parent} CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id));
      CREATE INDEX a ON c (a, b)`,
    ).tables[1]!.indexes!.map((index) => index.name),
    ["a"],
  );
  assert.deepEqual(
    codes(
      `${parent} CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id));
      CREATE INDEX a ON c (b)`,
    ),
    ["DuplicateIndex"],
  );
  assert.deepEqual(
    codes(
      `${parent} CREATE TABLE c (a INT, b INT, FOREIGN KEY (a, b) REFERENCES p (id, k));
      CREATE INDEX a ON c (a)`,
    ),
    ["DuplicateIndex"],
  );
  // The server keeps a_2 (a, c), while the model, equal to KEY x declared inside, gives a.
  const formDependent = `${parent} CREATE TABLE c (a INT, b INT, c INT, d INT,
    FOREIGN KEY (a, b) REFERENCES p (id, k), FOREIGN KEY (a, c) REFERENCES p (id, k))`;
  assert.deepEqual(codes(`${formDependent}; CREATE INDEX x ON c (a, b, d)`), [
    "FormDependentIndexName",
  ]);
  model(formDependent.replace("d INT,", "d INT, KEY x (a, b, d),"));
});

test("CREATE INDEX: its table's database, case mismatches, unknown tables and columns", () => {
  const value = model(`CREATE DATABASE app;
    CREATE TABLE app.Items (id INT);
    CREATE INDEX i ON app.Items (id)`);
  assert.deepEqual(value.tables[0]!.identity, { name: "Items", schema: "app" });
  assert.deepEqual(
    value.tables[0]!.indexes!.map((index) => index.key),
    ["i"],
  );
  assert.deepEqual(codes("CREATE TABLE Items (id INT); CREATE INDEX i ON items (id)"), [
    "CaseMismatch",
  ]);
  assert.deepEqual(codes("CREATE INDEX i ON t (id); CREATE TABLE t (id INT)"), ["UnknownTable"]);
  assert.deepEqual(codes("CREATE TABLE t (id INT); CREATE INDEX i ON app.t (id)"), [
    "UndeclaredNamespace",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (id INT); CREATE INDEX i ON t (x)"), ["UnknownColumn"]);
});

test("duplicate and reserved index names are reported", () => {
  assert.deepEqual(codes("CREATE TABLE t (a INT, INDEX i (a), UNIQUE KEY I (a))"), [
    "DuplicateIndex",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (a INT, INDEX i (a)); CREATE UNIQUE INDEX I ON t (a)"), [
    "DuplicateIndex",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (a INT, INDEX `Primary` (a))"), ["ReservedIndexName"]);
  assert.deepEqual(codes("CREATE TABLE t (a INT); CREATE INDEX `PRIMARY` ON t (a)"), [
    "ReservedIndexName",
  ]);
  // Indexes of different tables do not collide.
  assert.equal(
    model("CREATE TABLE t (a INT, INDEX i (a)); CREATE TABLE u (a INT); CREATE INDEX i ON u (a)")
      .tables.length,
    2,
  );
});

test("fromDatabaseSchema writes the indexes of CREATE INDEX into their table", () => {
  const value = model(
    "CREATE TABLE t (a INT, b VARCHAR(8)); CREATE UNIQUE INDEX u ON t (b(4) DESC, a)",
  );
  const statements = run(fromDatabaseSchema(JSON.parse(JSON.stringify(value)) as DatabaseSchema));
  assert.equal(
    run(schemaDocument.encode(statements)),
    "CREATE TABLE t (\n  a INT,\n  b VARCHAR(8),\n  UNIQUE KEY u (b(4) DESC, a)\n);",
  );
});

test("charsets: equal spellings give equal models", () => {
  const forms = [
    "CREATE TABLE t (a VARCHAR(5)) CHARSET utf8mb4",
    "CREATE TABLE t (a VARCHAR(5)) CHARACTER SET = utf8mb4",
    "CREATE TABLE t (a VARCHAR(5)) DEFAULT CHARSET=utf8mb4 COLLATE utf8mb4_0900_ai_ci",
    "CREATE TABLE t (a VARCHAR(5)) COLLATE UTF8MB4_0900_AI_CI",
    "CREATE TABLE t (a VARCHAR(5) CHARACTER SET utf8mb4) CHARSET utf8mb4",
  ].map((text) => table(text));
  for (const item of forms.slice(1)) {
    assert.deepEqual(item, forms[0]);
  }
  assert.deepEqual(forms[0]!.options, {
    "mysql:charset": "utf8mb4",
    "mysql:collation": "utf8mb4_0900_ai_ci",
  });
  assert.deepEqual(forms[0]!.columns[0]!.dataType, {
    charset: "utf8mb4",
    collation: "utf8mb4_0900_ai_ci",
    length: 5,
    name: "varchar",
  });
  assert.deepEqual(table("CREATE TABLE t (a TEXT CHARACTER SET utf8) CHARSET utf8").options, {
    "mysql:charset": "utf8mb3",
    "mysql:collation": "utf8mb3_general_ci",
  });
  assert.deepEqual(table("CREATE TABLE t (a TEXT COLLATE utf8_bin)").columns[0]!.dataType, {
    charset: "utf8mb3",
    collation: "utf8mb3_bin",
    name: "text",
  });
});

test("charsets: column ← table ← declared database, resolved once; nothing declared means no keys", () => {
  const value = model(`CREATE DATABASE d CHARSET latin1;
    CREATE TABLE d.a (x VARCHAR(5), y CHAR(2) CHARACTER SET ascii, z INT);
    CREATE TABLE d.b (x ENUM('a')) COLLATE latin1_bin;
    CREATE TABLE d.c (x SET('a')) CHARSET utf8mb4;
    CREATE TABLE e (x TEXT, y TEXT COLLATE utf8mb4_bin)`);
  const types = value.tables.map((item) => item.columns.map((column) => column.dataType));
  assert.deepEqual(value.tables[0]!.options, {
    "mysql:charset": "latin1",
    "mysql:collation": "latin1_swedish_ci",
  });
  assert.deepEqual(types[0], [
    { charset: "latin1", collation: "latin1_swedish_ci", length: 5, name: "varchar" },
    // A column's own charset takes its default collation, not the table's.
    { charset: "ascii", collation: "ascii_general_ci", length: 2, name: "char" },
    { name: "int" },
  ]);
  assert.deepEqual(types[1], [
    { charset: "latin1", collation: "latin1_bin", name: "enum", values: ["a"] },
  ]);
  assert.deepEqual(types[2], [
    { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci", name: "set", values: ["a"] },
  ]);
  assert.deepEqual(value.tables[3]!.options, {});
  assert.deepEqual(types[3], [
    { name: "text" },
    { charset: "utf8mb4", collation: "utf8mb4_bin", name: "text" },
  ]);
  assert.deepEqual(model("CREATE DATABASE d").namespaces![0]!.options, {});
});

test("charsets: invalid declarations are reported", () => {
  assert.deepEqual(codes("CREATE TABLE t (a INT) CHARSET koi8r"), ["InvalidCharset"]);
  assert.deepEqual(codes("CREATE TABLE t (a INT) CHARSET latin1 COLLATE utf8mb4_bin"), [
    "InvalidCharset",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (a INT) CHARSET latin1 CHARSET ascii"), [
    "InvalidCharset",
  ]);
  assert.deepEqual(codes("CREATE DATABASE d COLLATE nope"), ["InvalidCharset"]);
  assert.deepEqual(codes("CREATE TABLE t (a VARCHAR(2) CHARACTER SET binary)"), [
    "InvalidDataType",
  ]);
});

test("fromDatabaseSchema writes both CHARACTER SET and COLLATE wherever the model has them", () => {
  const value = model(`CREATE DATABASE d CHARSET latin1;
    CREATE TABLE d.a (x VARCHAR(5), PRIMARY KEY (x));
    CREATE TABLE e (x TEXT COLLATE utf8mb4_bin, n INT UNIQUE)`);
  const text = run(Effect.flatMap(fromDatabaseSchema(value), (ast) => schemaDocument.encode(ast)));
  assert.equal(
    text,
    [
      "CREATE DATABASE d CHARACTER SET = latin1 COLLATE = latin1_swedish_ci;",
      "CREATE TABLE d.a (",
      "  x VARCHAR(5) CHARACTER SET latin1 COLLATE latin1_swedish_ci NOT NULL,",
      "  PRIMARY KEY (x)",
      ") CHARACTER SET = latin1 COLLATE = latin1_swedish_ci;",
      "CREATE TABLE e (",
      "  x TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,",
      "  n INT,",
      "  UNIQUE KEY n (n)",
      ");",
    ].join("\n"),
  );
});

test("fromDatabaseSchema refuses values MySQL cannot represent", () => {
  const base = model(`CREATE DATABASE d CHARSET latin1;
    CREATE TABLE d.t (id INT PRIMARY KEY, v VARCHAR(5))`);
  const [namespace] = base.namespaces!;
  const [item] = base.tables;
  const withTable = (patch: Partial<DatabaseTable>): DatabaseSchema => ({
    ...base,
    tables: [{ ...item!, ...patch }],
  });
  refused({ tables: [] }, /declares its namespaces/);
  refused(
    { ...base, views: [{ identity: { name: "v" }, name: "v", query: null }] },
    /query unsupported by the subset/,
  );
  refused(
    { ...base, namespaces: [{ ...namespace!, identity: { catalog: "c", name: "d" } }] },
    /namespace identity/,
  );
  refused(
    { ...base, namespaces: [{ ...namespace!, options: { "mysql:charset": "UTF8" } }] },
    /canonical and consistent/,
  );
  refused(
    {
      ...base,
      namespaces: [{ ...namespace!, identity: { name: "mysql" }, name: "mysql" }],
      tables: [],
    },
    /system database/,
  );
  refused(
    withTable({ options: { "mysql:engine": "MyISAM" } }),
    /options unsupported by the subset/,
  );
  refused(
    withTable({ options: { "mysql:charset": "latin1", "mysql:collation": "utf8mb4_bin" } }),
    /canonical and consistent/,
  );
  refused(
    withTable({ options: { "mysql:charset": "koi8r", "mysql:collation": "koi8r_general_ci" } }),
    /canonical and consistent/,
  );
  refused(withTable({ identity: { name: "t", schema: "x" } }), /does not declare/);
  refused(withTable({ identity: { catalog: "def", name: "t", schema: "d" } }), /table identity/);
  refused(
    withTable({
      columns: [
        item!.columns[0]!,
        {
          ...item!.columns[1]!,
          dataType: { charset: "utf8", collation: "utf8_bin", length: 5, name: "varchar" },
        },
      ],
    }),
    /unsupported charset or collation/,
  );
  refused(
    withTable({ columns: [{ ...item!.columns[0]!, key: "ID", name: "ID" }, item!.columns[1]!] }),
    /folded name/,
  );
  refused(
    withTable({
      columns: [{ ...item!.columns[0]!, constraints: [{ kind: "Identity", properties: {} }] }],
    }),
    /Identity constraint unsupported/,
  );
  refused(
    withTable({ constraints: [{ kind: "Unique", properties: {} }] }),
    /Unique constraint unsupported/,
  );
  refused(
    withTable({
      indexes: [{ key: "i", name: "i", terms: [{ column: "id" }], unique: false, where: { a: 1 } }],
    }),
    /null where/,
  );
  // The model of a column without its table's inherited pair does not read back as itself.
  refused(
    withTable({
      columns: [
        item!.columns[0]!,
        { ...item!.columns[1]!, dataType: { length: 5, name: "varchar" } },
      ],
    }),
    /does not represent as given/,
  );
});
