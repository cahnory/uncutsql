// The canonical external writer of MYF-03 S3 (ADR 0065 Decision 10.4, Option A): a model's
// external tables are strictly validated and written back as `DECLARE EXTERNAL TABLE`
// statements, in canonical order — `CREATE DATABASE` statements, then the declarations sorted by
// table key with the primary key first and the UNIQUE constraints in model order, then the
// managed tables, then the views — so a reparse resolves the managed references to them in
// source order (S2b). The round-trip comparator canonicalizes exactly that ordering and nothing
// else; the canonical model validates the declarations before omitting them, and
// normalizeSchema leaves them untouched. Seeds, onExternalUse, lowering and the driver check
// are later slices.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";
import type { DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  dialect,
  fromDatabaseSchema,
  mysqlModel,
  schema,
  toDatabaseSchema,
  trivia,
} from "../src/index.ts";
import {
  externalStatements,
  externalTableSyntax,
  orderExternalTables,
} from "../src/model/externals.ts";
import { modelRules, mysqlModelProfile } from "../src/model/profile.ts";

const schemaDocument = document(schema, trivia);
const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const modelOf = (text: string): DatabaseSchema =>
  run(Effect.flatMap(schemaDocument.decode(text), (ast) => toDatabaseSchema(ast)));

/** The text `fromDatabaseSchema` writes for a model. */
const written = (value: DatabaseSchema): string =>
  run(Effect.flatMap(fromDatabaseSchema(value), (ast) => schemaDocument.encode(ast)));

/** The message of the `EncodeError` `fromDatabaseSchema` fails with. */
const refusalOf = (value: DatabaseSchema): string => {
  const result = run(Effect.result(fromDatabaseSchema(value)));
  assert.ok(Result.isFailure(result), "the model is accepted");
  return result.failure.message;
};

/** A valid external table model, declared spellings included, to mutate. */
const base = (): DatabaseTable => ({
  columns: [
    {
      constraints: [{ kind: "NotNull", properties: {} }],
      dataType: { name: "int" },
      key: "id",
      name: "ID",
    },
    { constraints: [], dataType: { length: 10, name: "varchar" }, key: "v", name: "V" },
  ],
  constraints: [
    { kind: "PrimaryKey", properties: { columns: ["id"] } },
    { kind: "Unique", properties: { columns: ["v"] } },
  ],
  identity: { name: "t", schema: "app" },
  name: "t",
  options: {},
});

const modelWith = (tables: readonly DatabaseTable[]): DatabaseSchema => ({
  externals: { tables },
  namespaces: [],
  tables: [],
});

const named = (name: string): DatabaseTable => ({
  columns: [],
  constraints: [],
  identity: { name, schema: "app" },
  name,
  options: {},
});

const defaults = {
  connection: { charset: "latin1", collation: "latin1_swedish_ci" },
  server: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
};

test("fromDatabaseSchema writes databases, then sorted declarations, then tables, then views", () => {
  const value = modelOf(`CREATE DATABASE app;
    DECLARE EXTERNAL TABLE ext.b (id INT PRIMARY KEY);
    DECLARE EXTERNAL TABLE ext.a (ID INT NOT NULL, v VARCHAR(10), UNIQUE (v), PRIMARY KEY (ID));
    CREATE TABLE app.c (x INT, FOREIGN KEY (x) REFERENCES ext.a (ID));
    CREATE VIEW app.v AS SELECT x FROM app.c;`);
  assert.equal(
    written(value),
    "CREATE DATABASE app;\n" +
      "DECLARE EXTERNAL TABLE ext.a (\n" +
      "  ID INT NOT NULL,\n" +
      "  v VARCHAR(10),\n" +
      "  PRIMARY KEY (ID),\n" +
      "  UNIQUE (v)\n" +
      ");\n" +
      "DECLARE EXTERNAL TABLE ext.b (\n" +
      "  id INT,\n" +
      "  PRIMARY KEY (id)\n" +
      ");\n" +
      "CREATE TABLE app.c (\n" +
      "  x INT,\n" +
      "  FOREIGN KEY (x) REFERENCES ext.a (id)\n" +
      ");\n" +
      "CREATE VIEW app.v AS SELECT x FROM app.c;",
  );
});

test("keys are written with the declared column spelling, the primary key first, UNIQUEs in model order", () => {
  // A hand-built model whose constraints are not yet in canonical order: the writer moves the
  // primary key first and keeps the UNIQUE constraints in model order, and writes each key
  // column as its column is declared, not as its folded key.
  const value = modelWith([
    {
      columns: base().columns,
      constraints: [
        { kind: "Unique", properties: { columns: ["v"] } },
        { kind: "Unique", properties: { columns: ["id", "v"] } },
        { kind: "PrimaryKey", properties: { columns: ["id"] } },
      ],
      identity: { name: "t", schema: "app" },
      name: "t",
      options: {},
    },
  ]);
  assert.equal(
    written(value),
    "DECLARE EXTERNAL TABLE app.t (\n" +
      "  ID INT NOT NULL,\n" +
      "  V VARCHAR(10),\n" +
      "  PRIMARY KEY (ID),\n" +
      "  UNIQUE (V),\n" +
      "  UNIQUE (ID, V)\n" +
      ");",
  );
});

test("externalTableSyntax writes the declaration AST of a valid model", () => {
  const rules = modelRules(mysqlModelProfile);
  assert.deepEqual(run(externalTableSyntax(base(), rules)), {
    _tag: "DeclareExternalTable",
    database: "app",
    elements: [
      { _tag: "Column", name: "ID", notNull: true, type: { name: "int" } },
      { _tag: "Column", name: "V", type: { length: 10, name: "varchar" } },
      { _tag: "PrimaryKey", columns: ["ID"] },
      { _tag: "Unique", columns: ["V"] },
    ],
    name: "t",
  });
  // externalStatements returns the declarations in key order.
  const statements = run(externalStatements(modelWith([named("b"), named("a")]), rules));
  assert.deepEqual(
    statements.map((statement) => statement.name),
    ["a", "b"],
  );
  assert.deepEqual(
    orderExternalTables([named("b"), named("a")]).map((table) => table.name),
    ["a", "b"],
  );
});

test("the writer refuses every identity, option and index shape a declaration cannot carry", () => {
  const identity =
    "Database model contains an external table identity unsupported by the subset: no catalog, a database and a name equal to the table name";
  const cases: readonly [string, DatabaseTable, string][] = [
    ["an unqualified identity", { ...base(), identity: { name: "t" } }, identity],
    ["a catalog", { ...base(), identity: { catalog: "c", name: "t", schema: "app" } }, identity],
    ["a name differing from the table name", { ...base(), name: "u" }, identity],
    [
      "options",
      { ...base(), options: { "mysql:charset": "utf8mb4" } },
      "External table app.t has options, which a declaration cannot carry",
    ],
    [
      "malformed options",
      { ...base(), options: "x" as never },
      "External table app.t has options, which a declaration cannot carry",
    ],
    [
      "indexes",
      {
        ...base(),
        indexes: [{ key: "i", name: "i", terms: [], unique: false, where: null }],
      },
      "External table app.t has indexes, which a declaration cannot carry",
    ],
    [
      "malformed indexes",
      { ...base(), indexes: "x" as never },
      'Database model contains malformed externals: an external table\'s "indexes" is not an array',
    ],
    [
      "malformed columns",
      { ...base(), columns: "x" as never },
      'Database model contains malformed externals: an external table\'s "columns" is not an array',
    ],
    [
      "malformed constraints",
      { ...base(), constraints: "x" as never },
      'Database model contains malformed externals: an external table\'s "constraints" is not an array',
    ],
  ];
  for (const [what, table, message] of cases) {
    assert.equal(refusalOf(modelWith([table])), message, what);
  }
});

test("the writer refuses every column shape a declaration cannot carry", () => {
  const column = (over: object): DatabaseTable => ({
    ...base(),
    columns: [{ ...base().columns[0]!, ...over }, base().columns[1]!],
  });
  const cases: readonly [string, DatabaseTable, string][] = [
    [
      "a column key that is not its folded name",
      column({ key: "nope" }),
      "External table app.t has a column key that is not its folded name",
    ],
    [
      "two columns sharing a key",
      {
        ...base(),
        columns: [base().columns[0]!, { ...base().columns[1]!, key: "id", name: "ID" }],
      },
      "External table app.t has two columns with the key id",
    ],
    [
      "malformed column constraints",
      column({ constraints: "x" }),
      "Database model contains malformed externals: an external column's constraints are not an array",
    ],
    [
      "two NOT NULL constraints",
      column({
        constraints: [
          { kind: "NotNull", properties: {} },
          { kind: "NotNull", properties: {} },
        ],
      }),
      "External table app.t: column ID can only have one unnamed NOT NULL constraint",
    ],
    [
      "a Default constraint",
      column({ constraints: [{ kind: "Default", properties: { literal: null } }] }),
      "External table app.t: column ID can only have one unnamed NOT NULL constraint",
    ],
    [
      "a NOT NULL with properties",
      column({ constraints: [{ kind: "NotNull", properties: { x: 1 } }] }),
      "External table app.t: column ID can only have one unnamed NOT NULL constraint",
    ],
    [
      "an unsupported data type",
      column({ dataType: { bogus: 1, name: "int" } }),
      'External table app.t: column ID: unsupported column data type {"bogus":1,"name":"int"}',
    ],
    [
      "a non-canonical charset pair",
      column({
        dataType: { charset: "utf8mb4", collation: "latin1_bin", length: 10, name: "varchar" },
      }),
      "External table app.t: column ID has an unsupported charset or collation: both are needed, canonical and consistent",
    ],
  ];
  for (const [what, table, message] of cases) {
    assert.equal(refusalOf(modelWith([table])), message, what);
  }
});

test("the writer refuses every key shape a declaration cannot carry", () => {
  const keyed = (constraints: object): DatabaseTable => ({
    ...base(),
    constraints: constraints as never,
  });
  const shape = "External table app.t can only have unnamed PRIMARY KEY and UNIQUE constraints";
  const cases: readonly [string, DatabaseTable, string][] = [
    [
      "a named constraint",
      keyed([{ kind: "PrimaryKey", properties: { columns: ["id"], name: "pk" } }]),
      shape,
    ],
    [
      "a parts-based constraint (Option B key parts)",
      keyed([{ kind: "PrimaryKey", properties: { parts: [{ column: "id" }] } }]),
      shape,
    ],
    [
      "columns beside parts",
      keyed([{ kind: "PrimaryKey", properties: { columns: ["id"], parts: [] } }]),
      shape,
    ],
    [
      "an empty key column list",
      keyed([{ kind: "PrimaryKey", properties: { columns: [] } }]),
      shape,
    ],
    [
      "a non-string key column (a functional or prefix form)",
      keyed([{ kind: "PrimaryKey", properties: { columns: [{ column: "id", length: 4 }] } }]),
      shape,
    ],
    [
      "a DESC key part",
      keyed([{ kind: "Unique", properties: { columns: ["v"], order: "DESC" } }]),
      shape,
    ],
    [
      "a CHECK constraint",
      keyed([...base().constraints, { kind: "Check", properties: { expression: null } }]),
      shape,
    ],
    [
      "a foreign key constraint",
      keyed([
        ...base().constraints,
        {
          kind: "ForeignKey",
          properties: { columns: ["id"], referencedColumns: ["id"], table: "u" },
        },
      ]),
      shape,
    ],
    [
      "a key on an undeclared column",
      keyed([{ kind: "PrimaryKey", properties: { columns: ["nope"] } }]),
      "External table app.t has a key on undeclared column nope",
    ],
    [
      "a key on a spelling that is not the folded key",
      keyed([{ kind: "PrimaryKey", properties: { columns: ["ID"] } }]),
      "External table app.t has a key on undeclared column ID",
    ],
    [
      "two primary keys",
      keyed([...base().constraints, { kind: "PrimaryKey", properties: { columns: ["v"] } }]),
      "External table app.t declares more than one PRIMARY KEY",
    ],
  ];
  for (const [what, table, message] of cases) {
    assert.equal(refusalOf(modelWith([table])), message, what);
  }
});

test("the writer refuses malformed externals containers, comments, duplicates and managed databases", () => {
  assert.equal(
    refusalOf({ externals: "x" as never, namespaces: [], tables: [] }),
    "Database model contains malformed externals",
  );
  assert.equal(
    refusalOf({ externals: { tables: "x" as never }, namespaces: [], tables: [] }),
    'Database model contains malformed externals: "tables" is not an array',
  );
  assert.equal(
    refusalOf({ externals: { tables: [{} as never] }, namespaces: [], tables: [] }),
    "Database model contains an external table identity unsupported by the subset: no catalog, a database and a name equal to the table name",
  );
  // A comment is refused by the standing ADR 0029 check, externals included.
  assert.equal(
    refusalOf(modelWith([{ ...base(), comment: "hi" }])),
    "UnsupportedComment: Comment on table app.t: comments are not supported in MySQL yet",
  );
  // An external table in a managed database and a duplicate fail model validation.
  const managed = run(
    Effect.result(
      fromDatabaseSchema({
        externals: { tables: [base()] },
        namespaces: [{ identity: { name: "app" }, name: "app", options: {} }],
        tables: [],
      }),
    ),
  );
  assert.ok(Result.isFailure(managed));
  assert.ok(managed.failure instanceof SchemaDiffError);
  assert.deepEqual(
    (managed.failure as SchemaDiffError).diagnostics.map((item) => item.code),
    ["ExternalInManagedNamespace"],
  );
  const duplicate = run(Effect.result(fromDatabaseSchema(modelWith([base(), base()]))));
  assert.ok(Result.isFailure(duplicate));
  assert.ok(duplicate.failure instanceof SchemaDiffError);
  assert.deepEqual(
    (duplicate.failure as SchemaDiffError).diagnostics.map((item) => item.code),
    ["DuplicateExternal"],
  );
});

test("external functions are refused by name", () => {
  assert.equal(
    refusalOf({
      externals: {
        functions: [
          { definition: {}, identity: { name: "f", schema: "auth" }, name: "f", signature: [] },
        ],
      },
      namespaces: [],
      tables: [],
    }),
    "External function auth.f() cannot be written: the MySQL subset has no external functions yet",
  );
});

test("a closed profile refuses external tables by name and writes none", () => {
  const closed = mysqlModel({ supportsExternalTables: false });
  const result = run(Effect.result(closed.fromDatabaseSchema(modelWith([base()]))));
  assert.ok(Result.isFailure(result));
  assert.equal(
    result.failure.message,
    "External table app.t cannot be written: the MySQL subset has no external objects yet",
  );
  // No externals, nothing refused: the profile writes the managed model as usual.
  assert.equal(
    run(
      Effect.flatMap(
        closed.fromDatabaseSchema({ externals: { tables: [] }, namespaces: [], tables: [] }),
        (ast) => schemaDocument.encode(ast),
      ),
    ),
    "",
  );
});

test("writing is a fixed point, over the text, the AST and a JSON-restored model", () => {
  const value = modelOf(`CREATE DATABASE app;
    DECLARE EXTERNAL TABLE ext.p (ID INT PRIMARY KEY, v VARCHAR(10) UNIQUE);
    CREATE TABLE app.c (x INT, FOREIGN KEY (x) REFERENCES ext.p (ID));
    CREATE VIEW app.v AS SELECT x FROM app.c;`);
  const text = written(value);
  // format → parse → model → write gives the same text.
  assert.equal(written(modelOf(text)), text);
  // A JSON-restored model writes the same text.
  assert.equal(written(JSON.parse(JSON.stringify(value)) as DatabaseSchema), text);
  // The written statements read back as themselves.
  const statements = run(fromDatabaseSchema(value));
  assert.deepEqual(run(schemaDocument.decode(run(schemaDocument.encode(statements)))), statements);
});

test("external tables are written in key order whatever the model order, also after JSON", () => {
  const value = modelWith([named("b"), named("a")]);
  const text = "DECLARE EXTERNAL TABLE app.a ();\nDECLARE EXTERNAL TABLE app.b ();";
  assert.equal(written(value), text);
  assert.equal(written(JSON.parse(JSON.stringify(value)) as DatabaseSchema), text);
  // The comparator's canonicalization is exactly this ordering.
  assert.deepEqual(
    orderExternalTables([named("b"), named("a")]).map((table) => table.name),
    ["a", "b"],
  );
});

test("the round trip hides no change: key order and arity, columns, constraints and spellings stay visible", () => {
  // The order of a key's columns is written as given, not sorted.
  assert.equal(
    written(
      modelWith([
        { ...base(), constraints: [{ kind: "Unique", properties: { columns: ["v", "id"] } }] },
      ]),
    ),
    "DECLARE EXTERNAL TABLE app.t (\n  ID INT NOT NULL,\n  V VARCHAR(10),\n  UNIQUE (V, ID)\n);",
  );
  // A key's arity is written as given.
  assert.equal(
    written(
      modelWith([
        { ...base(), constraints: [{ kind: "PrimaryKey", properties: { columns: ["id", "v"] } }] },
      ]),
    ),
    "DECLARE EXTERNAL TABLE app.t (\n  ID INT NOT NULL,\n  V VARCHAR(10),\n  PRIMARY KEY (ID, V)\n);",
  );
  // A column's type and declared spelling are written as given.
  assert.equal(
    written(
      modelWith([
        {
          ...base(),
          columns: [
            { ...base().columns[0]!, dataType: { name: "bigint" }, name: "Id" },
            base().columns[1]!,
          ],
        },
      ]),
    ),
    "DECLARE EXTERNAL TABLE app.t (\n  Id BIGINT NOT NULL,\n  V VARCHAR(10),\n  PRIMARY KEY (Id),\n  UNIQUE (V)\n);",
  );
  // An identity or options change is refused, not normalized away.
  assert.match(refusalOf(modelWith([{ ...base(), name: "u" }])), /identity unsupported/);
  assert.match(
    refusalOf(modelWith([{ ...base(), options: { "mysql:charset": "utf8mb4" } }])),
    /has options/,
  );
  // The specified canonicalizations are the only ones: table order and primary-key-first.
  assert.equal(
    written(modelWith([named("b"), named("a")])),
    "DECLARE EXTERNAL TABLE app.a ();\nDECLARE EXTERNAL TABLE app.b ();",
  );
  assert.equal(
    written(
      modelWith([
        {
          ...base(),
          constraints: [
            { kind: "Unique", properties: { columns: ["v"] } },
            { kind: "PrimaryKey", properties: { columns: ["id"] } },
          ],
        },
      ]),
    ),
    "DECLARE EXTERNAL TABLE app.t (\n  ID INT NOT NULL,\n  V VARCHAR(10),\n  PRIMARY KEY (ID),\n  UNIQUE (V)\n);",
  );
  // ADR 0020: an empty index list is none.
  assert.equal(
    written(modelWith([{ ...base(), indexes: [] }])),
    "DECLARE EXTERNAL TABLE app.t (\n  ID INT NOT NULL,\n  V VARCHAR(10),\n  PRIMARY KEY (ID),\n  UNIQUE (V)\n);",
  );
});

test("a key change that breaks a managed reference is refused at the reparse", () => {
  const value = modelOf(`DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY, v INT);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (id));`);
  const table = value.externals!.tables![0]!;
  const changed: DatabaseSchema = {
    ...value,
    externals: {
      tables: [
        {
          ...table,
          constraints: [{ kind: "PrimaryKey", properties: { columns: ["id", "v"] } }],
        },
      ],
    },
  };
  assert.match(
    refusalOf(changed),
    /A foreign key of c: table ext\.p has no primary key or unique index on \(id\)/,
  );
});

test("a column charset pair is written canonically and round-trips", () => {
  const value = modelOf(
    "DECLARE EXTERNAL TABLE app.t (v VARCHAR(5) CHARACTER SET utf8mb4, w VARCHAR(5) COLLATE utf8mb4_bin)",
  );
  assert.equal(
    written(value),
    "DECLARE EXTERNAL TABLE app.t (\n" +
      "  v VARCHAR(5) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci,\n" +
      "  w VARCHAR(5) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin\n" +
      ");",
  );
});

test("the canonical model omits external tables only after validating them", () => {
  const value = modelOf(
    "DECLARE EXTERNAL TABLE ext.p (id INT PRIMARY KEY); CREATE TABLE c (x INT)",
  );
  const canon = run(canonicalDatabaseSchema(value, defaults));
  // Omitted: the canonical form is the one of the managed model alone.
  assert.equal(canon.externals, undefined);
  assert.deepEqual(
    canon,
    run(canonicalDatabaseSchema(modelOf("CREATE TABLE c (x INT)"), defaults)),
  );
  // No managed processing applies to them: a charset-less string column and empty options
  // validate as a declaration, and nothing of the external reaches the result.
  const stringColumn = modelWith([
    {
      columns: [
        { constraints: [], dataType: { length: 10, name: "varchar" }, key: "v", name: "V" },
      ],
      constraints: [],
      identity: { name: "t", schema: "app" },
      name: "t",
      options: {},
    },
  ]);
  assert.equal(run(canonicalDatabaseSchema(stringColumn, defaults)).externals, undefined);
  // A malformed external fails canonicalization with the writer's own EncodeError.
  const badOptions = run(
    Effect.result(
      canonicalDatabaseSchema(
        modelWith([{ ...base(), options: { "mysql:charset": "utf8mb4" } }]),
        defaults,
      ),
    ),
  );
  assert.ok(Result.isFailure(badOptions));
  assert.equal(
    badOptions.failure.message,
    "External table app.t has options, which a declaration cannot carry",
  );
  const badKey = run(
    Effect.result(
      canonicalDatabaseSchema(
        modelWith([
          { ...base(), constraints: [{ kind: "Unique", properties: { columns: ["nope"] } }] },
        ]),
        defaults,
      ),
    ),
  );
  assert.ok(Result.isFailure(badKey));
  assert.equal(badKey.failure.message, "External table app.t has a key on undeclared column nope");
  const malformed = run(
    Effect.result(
      canonicalDatabaseSchema(
        { externals: { tables: "x" as never }, namespaces: [], tables: [] },
        defaults,
      ),
    ),
  );
  assert.ok(Result.isFailure(malformed));
  assert.equal(
    malformed.failure.message,
    'Database model contains malformed externals: "tables" is not an array',
  );
  // The canonical form is stable under JSON restoration, externals included.
  assert.deepEqual(
    run(canonicalDatabaseSchema(JSON.parse(JSON.stringify(value)) as DatabaseSchema, defaults)),
    canon,
  );
});

test("normalizeSchema leaves external tables untouched", () => {
  const value = modelOf(`DECLARE EXTERNAL TABLE ext.p (ID INT PRIMARY KEY, v VARCHAR(10) UNIQUE);
    CREATE TABLE c (a INT CHECK (a > 0), b INT, FOREIGN KEY (b) REFERENCES ext.p (ID));`);
  const normalized = run(dialect.normalizeSchema!(value));
  assert.deepEqual(normalized.externals, value.externals);
  // The managed table is normalized, so the comparison above is meaningful.
  assert.notDeepEqual(normalized.tables, value.tables);
});

test("a reparse of the written text resolves managed foreign keys and views against the externals", () => {
  const value = modelOf(`DECLARE EXTERNAL TABLE ext.p (ID INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.p (ID));
    CREATE VIEW v AS SELECT x FROM c;
    CREATE VIEW w AS SELECT ID FROM ext.p;`);
  const text = written(value);
  // The declarations precede the tables and views that reference them (S2b source order).
  assert.ok(text.indexOf("DECLARE EXTERNAL TABLE") < text.indexOf("CREATE TABLE"), text);
  assert.ok(text.indexOf("CREATE TABLE") < text.indexOf("CREATE VIEW"), text);
  // The written text models without diagnostics: every reference resolves in source order.
  const reparsed = modelOf(text);
  assert.deepEqual(reparsed.externals, value.externals);
  assert.deepEqual(reparsed.tables, value.tables);
  assert.deepEqual(reparsed.views, value.views);
});
