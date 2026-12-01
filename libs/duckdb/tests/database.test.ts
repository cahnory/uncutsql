// The DuckDB model of ADR 0013 Decisions 5 and 6: toDatabaseSchema and fromDatabaseSchema.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";
import type { DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const text = document(schema, trivia);

const parse = (sql: string): readonly Statement[] =>
  Effect.runSync(text.decode(sql)) as readonly Statement[];

const model = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));

/** The diagnostics of a document that fails, as `code: message`. */
const diagnostics = (sql: string): readonly string[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `accepted: ${sql}`);
  return result.failure.diagnostics.map((item) => `${item.code}: ${item.message}`);
};

const codes = (sql: string): readonly string[] =>
  diagnostics(sql).map((item) => item.slice(0, item.indexOf(":")));

const table = (schemaModel: DatabaseSchema, name: string): DatabaseTable => {
  const found = schemaModel.tables.find((item) => item.identity.name === name);
  assert.ok(found, name);
  return found;
};

/** The text `fromDatabaseSchema` writes for a model, through JSON. */
const written = (value: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(value))), (statements) =>
      text.encode(statements),
    ),
  );

/** The `EncodeError` message of a model that `fromDatabaseSchema` refuses. */
const refusal = (value: unknown, name: string): string => {
  const result = Effect.runSync(Effect.result(fromDatabaseSchema(value as DatabaseSchema)));
  assert.ok(Result.isFailure(result), `accepted: ${name}`);
  assert.ok(result.failure instanceof EncodeError, String(result.failure));
  return result.failure.message;
};

const main = { identity: { name: "main" }, name: "main", options: { "duckdb:predefined": true } };

// ---------------------------------------------------------------------------
// Namespaces.

test("main is always present and predefined; CREATE SCHEMA adds a namespace", () => {
  assert.deepEqual(model("CREATE TABLE t (x INTEGER)").namespaces, [main]);
  assert.deepEqual(
    model('CREATE SCHEMA "Staging"; CREATE TABLE staging.t (x INTEGER)').namespaces,
    [main, { identity: { name: "staging" }, name: "Staging", options: {} }],
  );
  const tables = model("CREATE TABLE t (x INTEGER); CREATE TABLE MAIN.u (x INTEGER)").tables;
  assert.deepEqual(
    tables.map((item) => item.identity),
    [
      { name: "t", schema: "main" },
      { name: "u", schema: "main" },
    ],
  );
});

test("main, temp, system, pg_catalog and information_schema cannot be declared", () => {
  for (const name of ["main", "MAIN", "temp", "system", "pg_catalog", "Information_Schema"]) {
    assert.deepEqual(codes(`CREATE SCHEMA IF NOT EXISTS ${name}`), ["PredefinedNamespace"], name);
  }
  assert.match(diagnostics("CREATE SCHEMA main")[0]!, /main is predefined/);
  assert.match(diagnostics("CREATE SCHEMA temp")[0]!, /internal schema/);
});

test("schemas are declared before use, once under case folding", () => {
  assert.deepEqual(codes("CREATE TABLE s.t (x INTEGER)"), ["UndeclaredNamespace"]);
  assert.deepEqual(codes("CREATE TABLE s.t (x INTEGER); CREATE SCHEMA s"), ["UndeclaredNamespace"]);
  assert.deepEqual(codes('CREATE SCHEMA s; CREATE SCHEMA "S"'), ["DuplicateNamespace"]);
  assert.match(diagnostics('CREATE SCHEMA s; CREATE SCHEMA "S"')[0]!, /case-insensitively/);
  assert.deepEqual(
    model('CREATE SCHEMA s; CREATE SCHEMA IF NOT EXISTS "S"').namespaces?.map((item) => item.name),
    ["main", "s"],
  );
});

// ---------------------------------------------------------------------------
// Keys and names.

test("keys fold and names keep their spelling; case-only references resolve", () => {
  const value = model(`
    CREATE SCHEMA "Mixed Case";
    CREATE TABLE "mixed case"."Order" ("Id" INTEGER PRIMARY KEY, "Name" VARCHAR);
    CREATE TABLE "MIXED CASE".lines ("Order_Id" INTEGER REFERENCES "ORDER" ("ID"));
  `);
  const order = table(value, "order");
  assert.deepEqual(order.identity, { name: "order", schema: "mixed case" });
  assert.equal(order.name, "Order");
  assert.deepEqual(
    order.columns.map((column) => [column.key, column.name]),
    [
      ["id", "Id"],
      ["name", "Name"],
    ],
  );
  assert.deepEqual(table(value, "lines").constraints, [
    {
      kind: "ForeignKey",
      properties: {
        columns: ["order_id"],
        referencedColumns: ["id"],
        schema: "mixed case",
        table: "order",
      },
    },
  ]);
  // Written back with the declared spellings.
  assert.match(written(value), /FOREIGN KEY \(Order_Id\) REFERENCES "Mixed Case"\."Order" \(Id\)/);
});

test("expression name parts fold; literals and struct keys keep their spelling", () => {
  const value = model(
    "CREATE TABLE t (A INTEGER, B INTEGER DEFAULT ABS(-1) CHECK (A > 0 AND \"A\" < 'Ab'), C STRUCT(X INTEGER) DEFAULT {'X': 1})",
  );
  const [, b, c] = table(value, "t").columns;
  assert.deepEqual(b!.constraints[0], {
    kind: "Default",
    properties: {
      expression: {
        _tag: "FunctionCall",
        arguments: [
          {
            _tag: "UnaryExpression",
            operand: { _tag: "NumericLiteral", value: "1" },
            operator: "-",
          },
        ],
        name: "abs",
      },
    },
  });
  assert.deepEqual(
    JSON.stringify(table(value, "t").constraints[0]).match(/"path":\[[^\]]*\]|'Ab'|"Ab"/g),
    ['"path":["a"]', '"path":["a"]', '"Ab"'],
  );
  assert.deepEqual(c!.constraints[0]!.properties["expression"], {
    _tag: "StructConstructor",
    entries: [{ key: "X", value: { _tag: "NumericLiteral", value: "1" } }],
  });
  assert.deepEqual(c!.dataType, {
    fields: [{ key: "x", name: "X", type: { name: "integer" } }],
    name: "struct",
  });
});

// ---------------------------------------------------------------------------
// Duplicates.

test("duplicate tables per schema and duplicate columns per table are reported", () => {
  assert.deepEqual(codes('CREATE TABLE t (x INTEGER); CREATE TABLE "T" (y INTEGER)'), [
    "DuplicateRelation",
  ]);
  assert.deepEqual(codes('CREATE TABLE t (x INTEGER, "X" INTEGER)'), ["DuplicateColumn"]);
  assert.match(diagnostics('CREATE TABLE t (x INTEGER, "X" INTEGER)')[0]!, /case-insensitively/);
  assert.deepEqual(codes("CREATE TABLE t (x INTEGER); CREATE TABLE IF NOT EXISTS t (x BIGINT)"), [
    "IgnoredIfNotExists",
  ]);
  assert.equal(
    model("CREATE TABLE t (x INTEGER); CREATE TABLE IF NOT EXISTS t (x INTEGER)").tables.length,
    1,
  );
  assert.equal(
    model("CREATE SCHEMA s; CREATE TABLE t (x INTEGER); CREATE TABLE s.t (x INTEGER)").tables
      .length,
    2,
  );
});

// ---------------------------------------------------------------------------
// Constraints.

test("primary-key columns are NOT NULL, and an explicit NULL on one is reported", () => {
  const value = model(
    "CREATE TABLE a (x INTEGER PRIMARY KEY, y INTEGER); CREATE TABLE b (x INTEGER, y INTEGER NOT NULL, PRIMARY KEY (x, y))",
  );
  for (const name of ["a", "b"]) {
    assert.deepEqual(table(value, name).columns[0]!.constraints, [
      { kind: "NotNull", properties: {} },
    ]);
  }
  assert.deepEqual(table(value, "a").columns[1]!.constraints, []);
  assert.deepEqual(table(value, "b").columns[1]!.constraints, [
    { kind: "NotNull", properties: {} },
  ]);
  assert.deepEqual(codes("CREATE TABLE t (x INTEGER NULL PRIMARY KEY)"), ["NullablePrimaryKey"]);
  assert.deepEqual(codes("CREATE TABLE t (x INTEGER NULL, PRIMARY KEY (x))"), [
    "NullablePrimaryKey",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (x INTEGER PRIMARY KEY, y INTEGER PRIMARY KEY)"), [
    "MultiplePrimaryKeys",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (x INTEGER, UNIQUE (y))"), ["UnknownColumn"]);
});

test("column-level constraints map to their table form", () => {
  const parent = "CREATE TABLE p (id INTEGER PRIMARY KEY);";
  const column = model(
    `${parent} CREATE TABLE t (a INTEGER PRIMARY KEY CHECK (a > 0) UNIQUE REFERENCES p (id) NOT NULL DEFAULT 1)`,
  );
  const tableForm = model(
    `${parent} CREATE TABLE t (a INTEGER DEFAULT 1 NOT NULL, PRIMARY KEY (a), CHECK (a > 0), UNIQUE (a), FOREIGN KEY (a) REFERENCES p (id))`,
  );
  assert.deepEqual(column, tableForm);
  assert.deepEqual(
    table(column, "t").constraints.map((item) => item.kind),
    ["PrimaryKey", "Check", "Unique", "ForeignKey"],
  );
  assert.deepEqual(table(column, "t").columns[0]!.constraints, [
    { kind: "NotNull", properties: {} },
    {
      kind: "Default",
      properties: { expression: { _tag: "NumericLiteral", value: "1" } },
    },
  ]);
});

test("foreign keys resolve in the table's schema to a primary or unique key", () => {
  const parents =
    "CREATE TABLE p (id INTEGER PRIMARY KEY, u INTEGER UNIQUE, n INTEGER, a INTEGER, b INTEGER, UNIQUE (a, b));";
  const value = model(
    `${parents} CREATE TABLE c (x INTEGER REFERENCES p, y INTEGER REFERENCES p (u), a INTEGER, b INTEGER, FOREIGN KEY (a, b) REFERENCES p (b, a), z INTEGER REFERENCES c (x), PRIMARY KEY (x))`,
  );
  assert.deepEqual(
    table(value, "c").constraints.map((item) => item.properties),
    [
      { columns: ["x"], referencedColumns: ["id"], schema: "main", table: "p" },
      { columns: ["y"], referencedColumns: ["u"], schema: "main", table: "p" },
      { columns: ["a", "b"], referencedColumns: ["b", "a"], schema: "main", table: "p" },
      { columns: ["z"], referencedColumns: ["x"], schema: "main", table: "c" },
      { columns: ["x"] },
    ],
  );
  assert.deepEqual(
    model(`${parents} CREATE TABLE c (x INTEGER REFERENCES p)`),
    model(`${parents} CREATE TABLE c (x INTEGER REFERENCES p (id))`),
  );
  assert.deepEqual(codes(`${parents} CREATE TABLE c (x INTEGER REFERENCES p (n))`), [
    "ReferencedColumnsNotKey",
  ]);
  assert.deepEqual(
    codes(`${parents} CREATE TABLE c (x INTEGER, FOREIGN KEY (x) REFERENCES p (a))`),
    ["ReferencedColumnsNotKey"],
  );
  assert.deepEqual(codes("CREATE TABLE n (x INTEGER); CREATE TABLE c (x INTEGER REFERENCES n)"), [
    "MissingReferencedKey",
  ]);
  assert.deepEqual(
    codes(`${parents} CREATE TABLE c (x INTEGER, FOREIGN KEY (x) REFERENCES p (a, b))`),
    ["ForeignKeyArity"],
  );
  assert.deepEqual(codes("CREATE TABLE c (x INTEGER REFERENCES later (id))"), ["UnknownTable"]);
  // P9: an unqualified target is looked up in the referencing table's schema, never across.
  const schemas = "CREATE SCHEMA s; CREATE TABLE s.q (id INTEGER PRIMARY KEY);";
  assert.deepEqual(
    table(model(`${schemas} CREATE TABLE s.c (x INTEGER REFERENCES q)`), "c").constraints[0]!
      .properties,
    { columns: ["x"], referencedColumns: ["id"], schema: "s", table: "q" },
  );
  assert.deepEqual(codes(`${parents} CREATE SCHEMA s; CREATE TABLE s.c (x INTEGER REFERENCES p)`), [
    "UnknownTable",
  ]);
  assert.deepEqual(codes(`${schemas} CREATE TABLE c (x INTEGER REFERENCES s.q (id))`), [
    "CrossSchemaForeignKey",
  ]);
  assert.deepEqual(codes(`${schemas} CREATE TABLE s.c (x INTEGER REFERENCES main.p (id))`), [
    "CrossSchemaForeignKey",
  ]);
});

test("nextval and currval are refused: sequences are not in the subset", () => {
  for (const [sql, column] of [
    ["CREATE TABLE t (x INTEGER DEFAULT nextval('s'))", "x"],
    ["CREATE TABLE t (x INTEGER DEFAULT 1 + CURRVAL('s'))", "x"],
    ["CREATE TABLE t (x INTEGER CHECK (x < nextval('s')))", "x"],
    ["CREATE TABLE t (x INTEGER, y INTEGER AS (x + nextval('s')))", "y"],
    ["CREATE TABLE t (x INTEGER, CHECK (x <> currval('s')))", undefined],
  ] as const) {
    const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
    assert.ok(Result.isFailure(result), sql);
    assert.deepEqual(
      result.failure.diagnostics.map((item) => [item.code, item.column]),
      [["SequenceNotSupported", column]],
      sql,
    );
    assert.match(result.failure.diagnostics[0]!.message, /sequences are not in the subset/);
  }
});

// ---------------------------------------------------------------------------
// Data types.

test("decimal and alias spellings give equal models; field order lives in arrays", () => {
  assert.deepEqual(
    model("CREATE TABLE t (a DECIMAL, b INT, c TEXT[], d DATETIME, e BOOL, f FLOAT8)"),
    model(
      "CREATE TABLE t (a NUMERIC(18, 3), b INTEGER, c VARCHAR[], d TIMESTAMP, e BOOLEAN, f DOUBLE)",
    ),
  );
  assert.deepEqual(table(model("CREATE TABLE t (a DECIMAL(9))"), "t").columns[0]!.dataType, {
    name: "decimal",
    precision: 9,
    scale: 0,
  });
  const ab = model("CREATE TABLE t (s STRUCT(a INTEGER, b VARCHAR))");
  const ba = model("CREATE TABLE t (s STRUCT(b VARCHAR, a INTEGER))");
  assert.notDeepEqual(ab, ba);
  assert.deepEqual(table(ab, "t").columns[0]!.dataType, {
    fields: [
      { key: "a", name: "a", type: { name: "integer" } },
      { key: "b", name: "b", type: { name: "varchar" } },
    ],
    name: "struct",
  });
  assert.deepEqual(
    table(
      model("CREATE TABLE t (u UNION(n INTEGER, s VARCHAR), m MAP(VARCHAR, INTEGER[3]))"),
      "t",
    ).columns.map((column) => column.dataType),
    [
      {
        members: [
          { key: "n", name: "n", type: { name: "integer" } },
          { key: "s", name: "s", type: { name: "varchar" } },
        ],
        name: "union",
      },
      {
        key: { name: "varchar" },
        name: "map",
        value: { element: { name: "integer" }, length: 3, name: "array" },
      },
    ],
  );
});

// ---------------------------------------------------------------------------
// fromDatabaseSchema.

test("fromDatabaseSchema writes no CREATE SCHEMA for main, qualifies every object and writes canonical types", () => {
  const value = model(`
    CREATE TABLE p (id int PRIMARY KEY, tags text[]);
    CREATE SCHEMA s;
    CREATE TABLE s.c (x int8 NOT NULL REFERENCES c (x) UNIQUE, d numeric DEFAULT 1, g STRUCT("Key" bool) AS (NULL));
  `);
  const output = written(value);
  assert.equal(
    output,
    [
      "CREATE SCHEMA s;",
      "CREATE TABLE main.p (",
      "  id INTEGER,",
      "  tags VARCHAR[],",
      "  PRIMARY KEY (id)",
      ");",
      "CREATE TABLE s.c (",
      "  x BIGINT NOT NULL,",
      "  d DECIMAL(18,3) DEFAULT 1,",
      '  g STRUCT("Key" BOOLEAN) GENERATED ALWAYS AS (NULL) VIRTUAL,',
      "  FOREIGN KEY (x) REFERENCES s.c (x),",
      "  UNIQUE (x)",
      ");",
    ].join("\n"),
  );
  assert.doesNotMatch(output, /CREATE SCHEMA main/);
});

test("fromDatabaseSchema refuses values outside the subset with an EncodeError", () => {
  const base = model(
    "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (x INTEGER REFERENCES p, s STRUCT(a INTEGER))",
  );
  const [p, c] = base.tables as [DatabaseTable, DatabaseTable];
  const withTable = (next: unknown) => ({ ...base, tables: [p, next] });
  const withColumn = (patch: object) =>
    withTable({ ...c, columns: [c.columns[0], { ...c.columns[1], ...patch }] });
  const cases: readonly (readonly [string, unknown, RegExp])[] = [
    ["no namespaces", { tables: [] }, /declares its namespaces/],
    ["no main", { namespaces: [], tables: [] }, /predefined main/],
    [
      "main unmarked",
      { namespaces: [{ ...main, options: {} }], tables: [] },
      /must be marked duckdb:predefined/,
    ],
    [
      "another predefined",
      {
        namespaces: [
          main,
          { identity: { name: "s" }, name: "s", options: { "duckdb:predefined": true } },
        ],
        tables: [],
      },
      /only main is predefined/,
    ],
    [
      "unfolded namespace identity",
      { namespaces: [main, { identity: { name: "S" }, name: "S", options: {} }], tables: [] },
      /folded name/,
    ],
    [
      "catalog",
      { ...base, tables: [{ ...p, identity: { ...p.identity, catalog: "db" } }] },
      /no catalog/,
    ],
    [
      "unfolded table identity",
      withTable({ ...c, identity: { name: "C", schema: "main" }, name: "C" }),
      /folded table name/,
    ],
    [
      "undeclared namespace",
      withTable({ ...c, identity: { name: "c", schema: "x" } }),
      /undeclared namespace x/,
    ],
    ["table options", withTable({ ...c, options: { a: 1 } }), /options/],
    ["unfolded column key", withColumn({ key: "S" }), /folded name/],
    [
      "struct fields as an object",
      withColumn({ dataType: { fields: { a: { name: "integer" } }, name: "struct" } }),
      /fields and members are arrays/,
    ],
    ["unknown type", withColumn({ dataType: { name: "json" } }), /unknown name json/],
    [
      "decimal without scale",
      withColumn({ dataType: { name: "decimal", precision: 9 } }),
      /decimal has exactly/,
    ],
    [
      "unknown column constraint",
      withColumn({ constraints: [{ kind: "Collate", properties: {} }] }),
      /column constraint unsupported/,
    ],
    [
      "stored generated column",
      withColumn({
        constraints: [
          {
            kind: "Generated",
            properties: { expression: { _tag: "NullLiteral" }, storage: "STORED" },
          },
        ],
      }),
      /VIRTUAL/,
    ],
    [
      "named constraint",
      withTable({
        ...c,
        constraints: [
          { kind: "Check", properties: { expression: { _tag: "NullLiteral" }, name: "n" } },
        ],
      }),
      /exactly the properties expression/,
    ],
    [
      "cross-schema foreign key",
      withTable({
        ...c,
        constraints: [
          { kind: "ForeignKey", properties: { ...c.constraints[0]!.properties, schema: "other" } },
        ],
      }),
      /stays in its table's schema/,
    ],
    [
      "unknown referenced table",
      withTable({
        ...c,
        constraints: [
          { kind: "ForeignKey", properties: { ...c.constraints[0]!.properties, table: "q" } },
        ],
      }),
      /does not declare/,
    ],
    [
      "unknown constraint column",
      withTable({ ...c, constraints: [{ kind: "Unique", properties: { columns: ["zz"] } }] }),
      /unknown in its table/,
    ],
    [
      "an index term that is not a column or an expression",
      withTable({
        ...c,
        indexes: [{ key: "i", name: "i", terms: ["x"], unique: false, where: null }],
      }),
      /term unsupported/,
    ],
    [
      "a column term with an order",
      withTable({
        ...c,
        indexes: [
          {
            key: "i",
            name: "i",
            terms: [{ column: "x", order: "DESC" }],
            unique: false,
            where: null,
          },
        ],
      }),
      /term unsupported/,
    ],
    [
      "a partial index",
      withTable({
        ...c,
        indexes: [{ key: "i", name: "i", terms: [{ column: "x" }], unique: false, where: true }],
      }),
      /no partial indexes/,
    ],
    [
      "an unfolded index key",
      withTable({
        ...c,
        indexes: [{ key: "I", name: "I", terms: [{ column: "x" }], unique: false, where: null }],
      }),
      /folded name/,
    ],
    [
      "an index on an unknown column",
      withTable({
        ...c,
        indexes: [{ key: "i", name: "i", terms: [{ column: "zz" }], unique: false, where: null }],
      }),
      /unknown in its table/,
    ],
    [
      "an index without terms",
      withTable({
        ...c,
        indexes: [{ key: "i", name: "i", terms: [], unique: false, where: null }],
      }),
      /at least one term/,
    ],
    [
      "a malformed index expression",
      withTable({
        ...c,
        indexes: [
          {
            key: "i",
            name: "i",
            terms: [{ expression: { _tag: "Nope" } }],
            unique: false,
            where: null,
          },
        ],
      }),
      /Unknown expression tag: Nope/,
    ],
    [
      "a parenthesized column written as an expression term",
      withTable({
        ...c,
        indexes: [
          {
            key: "i",
            name: "i",
            terms: [{ expression: { _tag: "ColumnReference", path: ["x"] } }],
            unique: false,
            where: null,
          },
        ],
      }),
      /does not represent as given/,
    ],
    [
      "a view without a query",
      { ...base, views: [{ identity: { name: "v", schema: "main" }, name: "v", query: null }] },
      /View main\.v has a query unsupported by DuckDB/,
    ],
    [
      "triggers",
      {
        ...base,
        triggers: [{ definition: null, identity: { name: "g" }, name: "g", target: p.identity }],
      },
      /triggers/,
    ],
    [
      "a NOT NULL the primary key implies, missing",
      { ...base, tables: [{ ...p, columns: [{ ...p.columns[0], constraints: [] }] }, c] },
      /does not represent as given/,
    ],
  ];
  for (const [name, value, message] of cases) {
    assert.match(refusal(value, name), message, name);
  }
  const duplicate = Effect.runSync(
    Effect.result(fromDatabaseSchema({ ...base, tables: [p, p, c] })),
  );
  assert.ok(Result.isFailure(duplicate) && duplicate.failure instanceof SchemaDiffError);
});

// ---------------------------------------------------------------------------
// Indexes.

test("CREATE INDEX is an index of its table with folded terms; UNIQUE constraints are not", () => {
  const value = model(`
    CREATE SCHEMA s;
    CREATE TABLE s.t ("Id" INTEGER UNIQUE, v VARCHAR, p STRUCT(x INTEGER));
    CREATE UNIQUE INDEX "ById" ON S.T ("ID", (lower(V)));
    CREATE INDEX px ON s.t ((p.x), (v));
  `);
  assert.deepEqual(table(value, "t").indexes, [
    {
      key: "byid",
      name: "ById",
      terms: [
        { column: "id" },
        {
          expression: {
            _tag: "FunctionCall",
            arguments: [{ _tag: "ColumnReference", path: ["v"] }],
            name: "lower",
          },
        },
      ],
      unique: true,
      where: null,
    },
    {
      key: "px",
      name: "px",
      // A parenthesized column is the column, as DuckDB stores it.
      terms: [{ expression: { _tag: "ColumnReference", path: ["p", "x"] } }, { column: "v" }],
      unique: false,
      where: null,
    },
  ]);
  assert.equal(table(model("CREATE TABLE t (x INTEGER UNIQUE)"), "t").indexes, undefined);
});

test("index names are unique per schema, and an index follows its table and columns", () => {
  const two = "CREATE TABLE t (x INTEGER); CREATE TABLE u (x INTEGER)";
  assert.deepEqual(codes(`${two}; CREATE INDEX i ON t (x); CREATE INDEX I ON u (x)`), [
    "DuplicateIndex",
  ]);
  assert.match(
    diagnostics(`${two}; CREATE INDEX i ON t (x); CREATE INDEX I ON u (x)`)[0]!,
    /repeats index i of its schema/,
  );
  assert.deepEqual(codes(`${two}; CREATE INDEX i ON t (x); CREATE INDEX i ON t (x)`), [
    "DuplicateIndex",
  ]);
  // Indexes have their own name space (P14), per schema.
  const value = model(
    `CREATE SCHEMA s; CREATE TABLE s.t (x INTEGER); ${two}; CREATE INDEX t ON t (x); CREATE INDEX t ON s.t (x)`,
  );
  assert.equal(table(value, "t").indexes?.length, 1);
  assert.deepEqual(codes("CREATE INDEX i ON t (x); CREATE TABLE t (x INTEGER)"), ["UnknownTable"]);
  assert.deepEqual(
    codes("CREATE SCHEMA s; CREATE TABLE t (x INTEGER); CREATE INDEX i ON s.t (x)"),
    ["UnknownTable"],
  );
  assert.deepEqual(codes("CREATE TABLE t (x INTEGER); CREATE INDEX i ON t (y)"), ["UnknownColumn"]);
  assert.deepEqual(codes("CREATE TABLE t (x INTEGER); CREATE INDEX i ON t ((nextval('q')))"), [
    "SequenceNotSupported",
  ]);
  // Terms the server refuses are not pre-empted (P10).
  assert.ok(model("CREATE TABLE t (p STRUCT(x INTEGER)); CREATE INDEX i ON t (p)"));
  // An index does not change the table that a later IF NOT EXISTS compares.
  assert.ok(
    model(
      "CREATE TABLE t (x INTEGER); CREATE INDEX i ON t (x); CREATE TABLE IF NOT EXISTS t (x INTEGER)",
    ),
  );
});

test("fromDatabaseSchema writes indexes after the tables with declared spellings", () => {
  const output = written(
    model(`
      CREATE SCHEMA "S";
      CREATE TABLE s."T" ("Id" INTEGER, v VARCHAR);
      CREATE INDEX "I" ON s.t (id, (V || 'x'));
      CREATE UNIQUE INDEX u ON s.t (v);
      CREATE TABLE w (a INTEGER);
    `),
  );
  assert.equal(
    output,
    [
      "CREATE SCHEMA S;",
      "CREATE TABLE S.T (",
      "  Id INTEGER,",
      "  v VARCHAR",
      ");",
      "CREATE TABLE main.w (",
      "  a INTEGER",
      ");",
      "CREATE INDEX I ON S.T (Id, (v || 'x'));",
      "CREATE UNIQUE INDEX u ON S.T (v);",
    ].join("\n"),
  );
});
