// The PostgreSQL model of ADR 0003 Decision 5: identities, the predefined `public` namespace,
// diagnostics, constraint and identity mapping, and refusal of model values the subset cannot write.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));

const convert = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));

/** The diagnostic codes of a document that fails to map. */
const codes = (sql: string): readonly string[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} maps to a model`);
  return result.failure.diagnostics.map((item) => item.code);
};

const write = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), schemaDocument.encode),
  );

const publicNamespace = {
  identity: { name: "public" },
  name: "public",
  options: { "postgresql:predefined": true },
};

test("identities omit the catalog, use the namespace as schema and keep semantic names", () => {
  const model = convert(`CREATE SCHEMA App; CREATE TABLE App.Foo ("Bar" INT4, baz text);
    CREATE TABLE "Mixed" (x integer); CREATE SCHEMA "Quoted"; CREATE TABLE "Quoted".t ()`);
  assert.deepEqual(model.namespaces, [
    publicNamespace,
    { identity: { name: "app" }, name: "app", options: {} },
    { identity: { name: "Quoted" }, name: "Quoted", options: {} },
  ]);
  assert.deepEqual(
    model.tables.map((table) => [table.identity, table.name]),
    [
      [{ name: "foo", schema: "app" }, "foo"],
      [{ name: "Mixed", schema: "public" }, "Mixed"],
      [{ name: "t", schema: "Quoted" }, "t"],
    ],
  );
  assert.ok(model.tables.every((table) => !("catalog" in table.identity)));
  assert.deepEqual(model.tables[0]!.columns, [
    { constraints: [], dataType: { name: "integer" }, key: "Bar", name: "Bar" },
    { constraints: [], dataType: { name: "text" }, key: "baz", name: "baz" },
  ]);
  assert.deepEqual(model.tables[0]!.options, {});
  assert.deepEqual(JSON.parse(JSON.stringify(model)), model);
});

test("public is always a predefined namespace; IF NOT EXISTS on an existing object adds nothing", () => {
  assert.deepEqual(convert(""), { namespaces: [publicNamespace], tables: [] });
  assert.deepEqual(convert("CREATE SCHEMA IF NOT EXISTS public"), convert(""));
  assert.deepEqual(
    convert("CREATE SCHEMA app; CREATE SCHEMA IF NOT EXISTS app"),
    convert("CREATE SCHEMA app"),
  );
  assert.deepEqual(
    convert("CREATE TABLE t (a integer); CREATE TABLE IF NOT EXISTS public.t (a int4)"),
    convert("CREATE TABLE IF NOT EXISTS t (a integer)"),
  );
  // Unqualified names resolve to public, so both spellings name one table.
  assert.deepEqual(convert("CREATE TABLE t ()"), convert("CREATE TABLE public.t ()"));
});

test("each diagnostic names its problem", () => {
  assert.deepEqual(codes("CREATE SCHEMA public"), ["PredefinedNamespace"]);
  assert.deepEqual(codes("CREATE SCHEMA PUBLIC"), ["PredefinedNamespace"]);
  assert.deepEqual(codes("CREATE SCHEMA pg_extra"), ["ReservedNamespaceName"]);
  assert.deepEqual(codes("CREATE SCHEMA IF NOT EXISTS pg_catalog"), ["ReservedNamespaceName"]);
  assert.deepEqual(codes("CREATE SCHEMA information_schema"), ["ReservedNamespaceName"]);
  assert.deepEqual(codes("CREATE SCHEMA app; CREATE SCHEMA app"), ["DuplicateNamespace"]);
  assert.deepEqual(codes("CREATE TABLE app.t ()"), ["UndeclaredNamespace"]);
  // PostgreSQL runs statements in order: the schema must exist before its objects.
  assert.deepEqual(codes("CREATE TABLE app.t (); CREATE SCHEMA app"), ["UndeclaredNamespace"]);
  assert.deepEqual(codes("CREATE TABLE t (); CREATE TABLE T ()"), ["RelationNameCollision"]);
  assert.deepEqual(codes("CREATE TABLE t (); CREATE TABLE public.t (a text)"), [
    "RelationNameCollision",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (a text); CREATE TABLE IF NOT EXISTS t (b text)"), [
    "IgnoredIfNotExists",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (a text, A integer)"), ["DuplicateColumn"]);
  assert.deepEqual(codes("CREATE TABLE t (a numeric(2000))"), ["InvalidDataType"]);
  // Equal names in different schemas do not collide.
  assert.equal(
    convert("CREATE SCHEMA app; CREATE TABLE t (); CREATE TABLE app.t ()").tables.length,
    2,
  );
});

test("names longer than 63 bytes in UTF-8 get a diagnostic", () => {
  const ascii63 = "a".repeat(63);
  const ascii64 = "a".repeat(64);
  // 32 characters, 64 bytes.
  const wide = "é".repeat(32);
  assert.equal(
    convert(`CREATE SCHEMA ${ascii63}; CREATE TABLE ${ascii63}.${ascii63} (${ascii63} text)`).tables
      .length,
    1,
  );
  for (const sql of [
    `CREATE SCHEMA ${ascii64}`,
    `CREATE TABLE ${ascii64} ()`,
    `CREATE TABLE "${wide}" ()`,
    `CREATE TABLE t (${ascii64} text)`,
    `CREATE TABLE t (a text CONSTRAINT ${ascii64} NOT NULL)`,
    `CREATE TABLE t (a text, CONSTRAINT ${ascii64} CHECK (a <> ''))`,
    `CREATE TABLE t (a integer REFERENCES ${ascii64})`,
    `CREATE TABLE t (a text COLLATE "${wide}")`,
    `CREATE TABLE t (a text); CREATE INDEX ${ascii64} ON t (a)`,
    `CREATE TABLE t (a text); CREATE INDEX "${wide}" ON t (a)`,
  ]) {
    assert.ok(codes(sql).includes("NameTooLong"), sql);
  }
});

const table = (sql: string): DatabaseTable => convert(sql).tables.at(-1)!;

test("indexes join their table in its schema with semantic terms and where", () => {
  const model = convert(`CREATE SCHEMA app; CREATE TABLE app.t (a text, b integer);
    CREATE TABLE t (a text);
    CREATE UNIQUE INDEX T_A ON app.t (lower(a) COLLATE "C" DESC, (b + 1) NULLS FIRST, b ASC NULLS LAST)
      WHERE b > 0;
    CREATE INDEX t_a ON t (a DESC NULLS FIRST);
    CREATE INDEX "Second" ON public.t (a DESC NULLS LAST)`);
  const [qualified, unqualified] = model.tables;
  assert.deepEqual(qualified!.indexes, [
    {
      key: "t_a",
      name: "t_a",
      terms: [
        {
          collation: "C",
          expression: {
            _tag: "FunctionCall",
            arguments: [{ _tag: "ColumnReference", column: "a" }],
            name: "lower",
          },
          order: "DESC",
        },
        {
          expression: {
            _tag: "BinaryExpression",
            left: { _tag: "ColumnReference", column: "b" },
            operator: "+",
            right: { _tag: "NumericLiteral", value: "1" },
          },
          nulls: "FIRST",
        },
        { expression: { _tag: "ColumnReference", column: "b" } },
      ],
      unique: true,
      where: {
        _tag: "BinaryExpression",
        left: { _tag: "ColumnReference", column: "b" },
        operator: ">",
        right: { _tag: "NumericLiteral", value: "0" },
      },
    },
  ]);
  // Equal index names in different schemas do not collide; defaults are omitted.
  assert.deepEqual(unqualified!.indexes, [
    {
      key: "t_a",
      name: "t_a",
      terms: [{ expression: { _tag: "ColumnReference", column: "a" }, order: "DESC" }],
      unique: false,
      where: null,
    },
    {
      key: "Second",
      name: "Second",
      terms: [
        { expression: { _tag: "ColumnReference", column: "a" }, nulls: "LAST", order: "DESC" },
      ],
      unique: false,
      where: null,
    },
  ]);
  // Equivalent spellings give equal models.
  assert.deepEqual(
    convert("CREATE TABLE t (a text); CREATE INDEX i ON t ((a) ASC NULLS LAST)"),
    convert("CREATE TABLE t (a text); CREATE INDEX i ON public.t (a)"),
  );
  // IF NOT EXISTS on an equal index adds nothing.
  assert.deepEqual(
    convert(
      "CREATE TABLE t (a text); CREATE INDEX i ON t (a); CREATE INDEX IF NOT EXISTS i ON t (a ASC)",
    ),
    convert("CREATE TABLE t (a text); CREATE INDEX i ON t (a)"),
  );
  const text = write(model);
  assert.match(text, /CREATE TABLE app\.t \([^;]*\);\nCREATE UNIQUE INDEX t_a ON app\.t /);
  assert.match(text, /CREATE INDEX "Second" ON public\.t \(a DESC NULLS LAST\);$/);
  assert.deepEqual(convert(text), model);
});

test("index diagnostics: undeclared tables, relation-name collisions and IF NOT EXISTS", () => {
  assert.deepEqual(codes("CREATE INDEX i ON t (a)"), ["UndeclaredTable"]);
  // Statements are read in order: the table must exist before its index.
  assert.deepEqual(codes("CREATE INDEX i ON t (a); CREATE TABLE t (a text)"), ["UndeclaredTable"]);
  assert.deepEqual(
    codes("CREATE SCHEMA app; CREATE TABLE t (a text); CREATE INDEX i ON app.t (a)"),
    ["UndeclaredTable"],
  );
  assert.deepEqual(codes("CREATE TABLE t (a text); CREATE INDEX t ON t (a)"), [
    "RelationNameCollision",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (a text); CREATE INDEX i ON t (a); CREATE TABLE i ()"), [
    "RelationNameCollision",
  ]);
  assert.deepEqual(
    codes("CREATE TABLE t (a text, b text); CREATE INDEX i ON t (a); CREATE INDEX I ON t (b)"),
    ["RelationNameCollision"],
  );
  assert.deepEqual(
    codes(
      "CREATE TABLE t (a text, b text); CREATE INDEX i ON t (a); CREATE INDEX IF NOT EXISTS i ON t (b)",
    ),
    ["IgnoredIfNotExists"],
  );
  assert.deepEqual(codes("CREATE TABLE t (a text); CREATE INDEX IF NOT EXISTS t ON t (a)"), [
    "IgnoredIfNotExists",
  ]);
  assert.deepEqual(
    codes("CREATE TABLE t (a text); CREATE INDEX i ON t (a); CREATE TABLE IF NOT EXISTS i ()"),
    ["IgnoredIfNotExists"],
  );
  // An index name is free in another schema.
  assert.equal(
    convert(
      "CREATE SCHEMA app; CREATE TABLE t (a text); CREATE TABLE app.u (a text); CREATE INDEX t ON app.u (a)",
    ).tables[1]!.indexes!.length,
    1,
  );
});

test("column constraints map to their AST kind with semantic properties", () => {
  const model = table(`CREATE TABLE t (
    a integer CONSTRAINT a_pk PRIMARY KEY DEFERRABLE,
    b text COLLATE "C" NOT NULL NULL UNIQUE NULLS NOT DISTINCT INITIALLY DEFERRED,
    c text UNIQUE NULLS DISTINCT NOT DEFERRABLE INITIALLY IMMEDIATE,
    d integer DEFAULT 1 CHECK (d > 0),
    e integer GENERATED ALWAYS AS (d * 2),
    f integer REFERENCES t (a) MATCH SIMPLE ON DELETE NO ACTION,
    g integer CONSTRAINT g_fk REFERENCES public.t MATCH FULL ON DELETE CASCADE ON UPDATE SET NULL
  )`);
  assert.deepEqual(
    model.columns.map((column) => column.constraints),
    [
      [{ kind: "PrimaryKey", properties: { deferrable: true, name: "a_pk" } }],
      [
        { kind: "Collate", properties: { collation: "C" } },
        { kind: "NotNull", properties: {} },
        { kind: "Null", properties: {} },
        {
          kind: "Unique",
          properties: { deferrable: true, initially: "DEFERRED", nulls: "NOT DISTINCT" },
        },
      ],
      [{ kind: "Unique", properties: {} }],
      [
        { kind: "Default", properties: { expression: { _tag: "NumericLiteral", value: "1" } } },
        {
          kind: "Check",
          properties: {
            expression: {
              _tag: "BinaryExpression",
              left: { _tag: "ColumnReference", column: "d" },
              operator: ">",
              right: { _tag: "NumericLiteral", value: "0" },
            },
          },
        },
      ],
      [
        {
          kind: "Generated",
          properties: {
            expression: {
              _tag: "BinaryExpression",
              left: { _tag: "ColumnReference", column: "d" },
              operator: "*",
              right: { _tag: "NumericLiteral", value: "2" },
            },
            storage: "VIRTUAL",
          },
        },
      ],
      [{ kind: "References", properties: { column: "a", schema: "public", table: "t" } }],
      [
        {
          kind: "References",
          properties: {
            match: "FULL",
            name: "g_fk",
            onDelete: "CASCADE",
            onUpdate: "SET NULL",
            schema: "public",
            table: "t",
          },
        },
      ],
    ],
  );
});

test("table constraints map to their AST kind with semantic properties", () => {
  const model = table(`CREATE SCHEMA s; CREATE TABLE s.t (a integer, b integer,
    CONSTRAINT t_pk PRIMARY KEY (a, b), UNIQUE NULLS NOT DISTINCT (b), CHECK (a <> b),
    FOREIGN KEY (a) REFERENCES u (x) ON UPDATE RESTRICT INITIALLY DEFERRED)`);
  assert.deepEqual(model.constraints, [
    { kind: "PrimaryKey", properties: { columns: ["a", "b"], name: "t_pk" } },
    { kind: "Unique", properties: { columns: ["b"], nulls: "NOT DISTINCT" } },
    {
      kind: "Check",
      properties: {
        expression: {
          _tag: "BinaryExpression",
          left: { _tag: "ColumnReference", column: "a" },
          operator: "<>",
          right: { _tag: "ColumnReference", column: "b" },
        },
      },
    },
    {
      kind: "ForeignKey",
      properties: {
        columns: ["a"],
        deferrable: true,
        initially: "DEFERRED",
        onUpdate: "RESTRICT",
        referencedColumns: ["x"],
        schema: "public",
        table: "u",
      },
    },
  ]);
});

test("identity columns are an Identity constraint with generation and sequence options", () => {
  const model = table(`CREATE TABLE t (
    a bigint GENERATED ALWAYS AS IDENTITY,
    b integer CONSTRAINT b_id GENERATED BY DEFAULT AS IDENTITY (START WITH 010 INCREMENT BY -5
      NO MINVALUE MAXVALUE 100 CACHE 1 NO CYCLE),
    c smallint GENERATED ALWAYS AS IDENTITY (MINVALUE -3 NO MAXVALUE CYCLE)
  )`);
  assert.deepEqual(
    model.columns.map((column) => column.constraints),
    [
      [{ kind: "Identity", properties: { generation: "ALWAYS" } }],
      [
        {
          kind: "Identity",
          properties: {
            cache: "1",
            generation: "BY DEFAULT",
            increment: "-5",
            maxValue: "100",
            name: "b_id",
            start: "10",
          },
        },
      ],
      [{ kind: "Identity", properties: { cycle: true, generation: "ALWAYS", minValue: "-3" } }],
    ],
  );
  assert.match(
    write(
      convert(
        "CREATE TABLE t (b integer GENERATED BY DEFAULT AS IDENTITY (CACHE 2 START 3 CYCLE))",
      ),
    ),
    /GENERATED BY DEFAULT AS IDENTITY \(START WITH 3 CACHE 2 CYCLE\)/i,
  );
});

test("fromDatabaseSchema creates declared namespaces only and qualifies every name", () => {
  const model = convert(`CREATE SCHEMA app; CREATE TABLE app.t (id integer PRIMARY KEY);
    CREATE TABLE u (t_id integer REFERENCES app.t, v text)`);
  const text = write(model);
  assert.doesNotMatch(text, /CREATE SCHEMA public/i);
  assert.match(text, /^CREATE SCHEMA app;/);
  assert.match(text, /CREATE TABLE app\.t /);
  assert.match(text, /CREATE TABLE public\.u /);
  assert.match(text, /REFERENCES app\.t/);
  assert.deepEqual(convert(text), model);
});

test("fromDatabaseSchema refuses model values PostgreSQL cannot write", () => {
  const model = convert(
    `CREATE SCHEMA app; CREATE TABLE app.t (id integer NOT NULL, n numeric(5, 2))`,
  );
  const base = model.tables[0]!;
  const column = base.columns[0]!;
  const namespaces = model.namespaces!;
  const withTable = (changes: Partial<DatabaseTable>): DatabaseSchema => ({
    ...model,
    tables: [{ ...base, ...changes }],
  });
  const withColumn = (changes: object): DatabaseSchema =>
    withTable({ columns: [{ ...column, ...changes }, base.columns[1]!] });
  const term = { expression: { _tag: "ColumnReference", column: "id" } };
  const index = { key: "i", name: "i", terms: [term], unique: false, where: null };
  // The index model itself is writable.
  assert.match(write(withTable({ indexes: [index] })), /CREATE INDEX i ON app\.t \(id\);$/);
  const refused: readonly (readonly [string, DatabaseSchema])[] = [
    ["no namespaces", { tables: model.tables }],
    ["no public", { ...model, namespaces: namespaces.slice(1) }],
    [
      "namespace catalog",
      {
        ...model,
        namespaces: [
          namespaces[0]!,
          { ...namespaces[1]!, identity: { catalog: "db", name: "app" } },
        ],
      },
    ],
    [
      "namespace option",
      {
        ...model,
        namespaces: [namespaces[0]!, { ...namespaces[1]!, options: { "other:owner": "x" } }],
      },
    ],
    [
      "predefined app",
      {
        ...model,
        namespaces: [
          namespaces[0]!,
          { ...namespaces[1]!, options: { "postgresql:predefined": true } },
        ],
      },
    ],
    [
      "public not predefined",
      { ...model, namespaces: [{ ...namespaces[0]!, options: {} }, namespaces[1]!] },
    ],
    ["table catalog", withTable({ identity: { catalog: "db", name: "t", schema: "app" } })],
    ["table without schema", withTable({ identity: { name: "t" } })],
    ["undeclared namespace", withTable({ identity: { name: "t", schema: "other" } })],
    ["identity name", withTable({ identity: { name: "T", schema: "app" } })],
    ["table option", withTable({ options: { "postgresql:unlogged": true } })],
    ["string index term", withTable({ indexes: [{ ...index, terms: ["id"] }] })],
    ["index key", withTable({ indexes: [{ ...index, key: "I" }] })],
    ["index unique flag", withTable({ indexes: [{ ...index, unique: null as never }] })],
    ["index where", withTable({ indexes: [{ ...index, where: "id > 0" }] })],
    [
      "unknown index term field",
      withTable({ indexes: [{ ...index, terms: [{ ...term, opclass: "int4_ops" }] }] }),
    ],
    ["ascending order", withTable({ indexes: [{ ...index, terms: [{ ...term, order: "ASC" }] }] })],
    [
      "default nulls ordering",
      withTable({ indexes: [{ ...index, terms: [{ ...term, nulls: "LAST" }] }] }),
    ],
    ["unknown where node", withTable({ indexes: [{ ...index, where: { _tag: "Subquery" } }] })],
    ["unknown table constraint", withTable({ constraints: [{ kind: "Exclude", properties: {} }] })],
    [
      "unknown column constraint",
      withColumn({ constraints: [{ kind: "Autoincrement", properties: {} }] }),
    ],
    [
      "unknown property",
      withColumn({ constraints: [{ kind: "NotNull", properties: { valid: false } }] }),
    ],
    [
      "invalid expression",
      withColumn({ constraints: [{ kind: "Default", properties: { expression: 42 } }] }),
    ],
    ["column key", withColumn({ key: "ID" })],
    ["string data type", withColumn({ dataType: "integer" })],
    ["unknown data type", withColumn({ dataType: { name: "domain" } })],
    ["float data type", withColumn({ dataType: { name: "float" } })],
    ["non-canonical modifiers", withColumn({ dataType: { modifiers: [5], name: "numeric" } })],
    ["extra data type field", withColumn({ dataType: { name: "integer", schema: "pg_catalog" } })],
    [
      "views",
      { ...model, views: [{ identity: { name: "v", schema: "app" }, name: "v", query: null }] },
    ],
  ];
  for (const [label, value] of refused) {
    const result = Effect.runSync(Effect.result(fromDatabaseSchema(value)));
    assert.ok(Result.isFailure(result), label);
    assert.equal(result.failure._tag, "EncodeError", `${label}: ${result.failure.message}`);
  }
  // A model that core rejects keeps core's diagnostics.
  const duplicate = Effect.runSync(
    Effect.result(fromDatabaseSchema({ ...model, tables: [base, base] })),
  );
  assert.ok(Result.isFailure(duplicate));
  assert.equal(duplicate.failure._tag, "SchemaDiffError");
});
