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

test("views have schema-qualified identities, optional columns and a resolved semantic query", () => {
  const model = convert(`CREATE SCHEMA App; CREATE TABLE App.T (a integer); CREATE TABLE u (b text);
    CREATE VIEW V AS SELECT t.a FROM app.t JOIN u AS x ON x.b = 'k';
    CREATE VIEW App."W" (Col) AS SELECT b FROM u UNION SELECT b FROM public.u`);
  const reference = (table: string, schema: string, alias?: string) => ({
    _tag: "TableReference",
    ...(alias === undefined ? {} : { alias }),
    schema,
    table,
  });
  assert.deepEqual(
    model.views?.map((view) => [view.identity, view.name, view.columns]),
    [
      [{ name: "v", schema: "public" }, "v", undefined],
      [{ name: "W", schema: "app" }, "W", ["col"]],
    ],
  );
  assert.ok(!("columns" in model.views![0]!));
  const first = model.views![0]!.query as { body: { columns: unknown; from: unknown } };
  // FROM references carry their schema; column qualifiers and aliases stay as written.
  assert.deepEqual(first.body.from, {
    _tag: "Join",
    kind: "INNER",
    left: reference("t", "app"),
    on: {
      _tag: "BinaryExpression",
      left: { _tag: "ColumnReference", column: "b", table: "x" },
      operator: "=",
      right: { _tag: "StringLiteral", value: "k" },
    },
    right: reference("u", "public", "x"),
  });
  assert.deepEqual(first.body.columns, [
    { _tag: "ExpressionColumn", expression: { _tag: "ColumnReference", column: "a", table: "t" } },
  ]);
  const second = model.views![1]!.query as {
    body: { left: { from: unknown }; right: { from: unknown } };
  };
  assert.deepEqual(second.body.left.from, reference("u", "public"));
  assert.deepEqual(second.body.right.from, reference("u", "public"));
  assert.deepEqual(JSON.parse(JSON.stringify(model)), model);
  // No view, no views field.
  assert.ok(!("views" in convert("CREATE TABLE t ()")));
});

test("FROM tables inside subqueries carry their schema, and the model round-trips", () => {
  const model =
    convert(`CREATE SCHEMA app; CREATE TABLE app.t (a integer); CREATE TABLE u (b integer);
    CREATE VIEW v AS SELECT (SELECT max(a) FROM app.t) AS m, ARRAY(SELECT b FROM u) AS bs FROM u
    WHERE EXISTS (SELECT 1 FROM app.t WHERE t.a IN (SELECT b FROM public.u))`);
  const text = JSON.stringify(model.views![0]!.query);
  const references = [...text.matchAll(/\{"_tag":"TableReference",[^}]*\}/g)].map(([found]) =>
    JSON.parse(found),
  );
  assert.deepEqual(references, [
    { _tag: "TableReference", schema: "app", table: "t" },
    { _tag: "TableReference", schema: "public", table: "u" },
    { _tag: "TableReference", schema: "public", table: "u" },
    { _tag: "TableReference", schema: "app", table: "t" },
    { _tag: "TableReference", schema: "public", table: "u" },
  ]);
  const written = write(model);
  assert.match(
    written,
    /CREATE VIEW public\.v AS SELECT \(SELECT max\(a\) FROM app\.t\) AS m, ARRAY\(SELECT b FROM public\.u\) AS bs FROM public\.u WHERE EXISTS \(SELECT 1 FROM app\.t WHERE t\.a IN \(SELECT b FROM public\.u\)\);/,
  );
  assert.deepEqual(convert(written), model);
});

test("CTE references stay unqualified, shadow tables, and the model round-trips", () => {
  const model = convert(`CREATE TABLE t (a integer); CREATE TABLE c (a integer);
    CREATE VIEW v AS WITH c AS (SELECT a FROM t), d (x) AS (SELECT a FROM c) SELECT x FROM d JOIN public.c ON TRUE`);
  const text = JSON.stringify(model.views![0]!.query);
  const references = [...text.matchAll(/\{"_tag":"TableReference",[^}]*\}/g)].map(([found]) =>
    JSON.parse(found),
  );
  const sorted = references.toSorted((a, b) =>
    `${a.table}.${a.schema}`.localeCompare(`${b.table}.${b.schema}`),
  );
  assert.deepEqual(sorted, [
    { _tag: "TableReference", schema: "public", table: "c" },
    { _tag: "TableReference", table: "c" },
    { _tag: "TableReference", table: "d" },
    { _tag: "TableReference", schema: "public", table: "t" },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(model)), model);
  const written = write(model);
  assert.match(
    written,
    /CREATE VIEW public\.v AS WITH c AS \(SELECT a FROM public\.t\), d \(x\) AS \(SELECT a FROM c\) SELECT x FROM d JOIN public\.c ON TRUE;/,
  );
  assert.deepEqual(convert(written), model);
});

test("view diagnostics: undeclared schemas, long names and relation-name collisions", () => {
  assert.deepEqual(codes("CREATE VIEW app.v AS SELECT 1"), ["UndeclaredNamespace"]);
  // Statements are read in order: the schema must exist before its view.
  assert.deepEqual(codes("CREATE VIEW app.v AS SELECT 1; CREATE SCHEMA app"), [
    "UndeclaredNamespace",
  ]);
  const long = "v".repeat(64);
  assert.deepEqual(codes(`CREATE VIEW ${long} AS SELECT 1`), ["NameTooLong"]);
  assert.deepEqual(codes(`CREATE VIEW v (${long}) AS SELECT 1`), ["NameTooLong"]);
  for (const sql of [
    "CREATE VIEW v AS SELECT 1; CREATE VIEW V AS SELECT 2",
    "CREATE TABLE v (); CREATE VIEW v AS SELECT 1",
    "CREATE VIEW v AS SELECT 1; CREATE TABLE v ()",
    "CREATE TABLE t (a text); CREATE INDEX v ON t (a); CREATE VIEW v AS SELECT 1",
    "CREATE TABLE t (a text); CREATE VIEW v AS SELECT 1; CREATE INDEX v ON t (a)",
  ]) {
    assert.deepEqual(codes(sql), ["RelationNameCollision"], sql);
  }
  assert.deepEqual(codes("CREATE VIEW v AS SELECT 1; CREATE TABLE IF NOT EXISTS v ()"), [
    "IgnoredIfNotExists",
  ]);
  // An index needs a table, not a view.
  assert.deepEqual(codes("CREATE VIEW v AS SELECT 1 AS a; CREATE INDEX i ON v (a)"), [
    "UndeclaredTable",
  ]);
  // A view name is free in another schema.
  assert.equal(
    convert("CREATE SCHEMA app; CREATE TABLE v (); CREATE VIEW app.v AS SELECT 1").views?.length,
    1,
  );
});

test("fromDatabaseSchema writes views after the tables with qualified names", () => {
  const model = convert(`CREATE VIEW n AS SELECT 1 AS one; CREATE SCHEMA app;
    CREATE TABLE app.t (a integer); CREATE VIEW app.v (x) AS SELECT a FROM app.t AS t ORDER BY a;
    CREATE VIEW w AS SELECT t.a FROM app.t JOIN n ON TRUE`);
  const text = write(model);
  assert.equal(
    text.split("\n").slice(-3).join("\n"),
    [
      "CREATE VIEW public.n AS SELECT 1 AS one;",
      "CREATE VIEW app.v (x) AS SELECT a FROM app.t AS t ORDER BY a;",
      "CREATE VIEW public.w AS SELECT t.a FROM app.t JOIN public.n ON TRUE;",
    ].join("\n"),
  );
  assert.deepEqual(convert(text), model);
  const view = model.views![1]!;
  const refused: readonly (readonly [string, object])[] = [
    ["view catalog", { ...view, identity: { catalog: "db", name: "v", schema: "app" } }],
    ["view without schema", { ...view, identity: { name: "v" } }],
    ["undeclared namespace", { ...view, identity: { name: "v", schema: "other" } }],
    ["identity name", { ...view, name: "V" }],
    ["unknown field", { ...view, owner: "x" }],
    ["column comment type", { ...view, columnComments: { x: 1 } }],
    ["malformed options", { ...view, options: ["postgresql:materialized"] }],
    ["other dialect option", { ...view, options: { "mysql:algorithm": "MERGE" } }],
    ["materialized false", { ...view, options: { "postgresql:materialized": false } }],
    ["empty columns", { ...view, columns: [] }],
    ["column type", { ...view, columns: [1] }],
    ["too many columns", { ...view, columns: ["x", "y"] }],
    ["string query", { ...view, query: "SELECT 1" }],
    ["unknown query node", { ...view, query: { _tag: "Values" } }],
    [
      "unqualified FROM",
      {
        ...view,
        query: JSON.parse(JSON.stringify(view.query).replace(`"schema":"app",`, "")),
      },
    ],
  ];
  for (const [label, value] of refused) {
    const result = Effect.runSync(
      Effect.result(
        fromDatabaseSchema({
          ...model,
          views: [model.views![0]!, value as never, model.views![2]!],
        }),
      ),
    );
    assert.ok(Result.isFailure(result), label);
    assert.equal(result.failure._tag, "EncodeError", `${label}: ${result.failure.message}`);
  }
});

// ADR 0020 Decision 6.
test("a materialized view is a view with postgresql:materialized; DATA clauses have no model value", () => {
  const base = "CREATE TABLE t (a integer)";
  const model = convert(`${base}; CREATE MATERIALIZED VIEW m (x) AS SELECT a FROM t WITH NO DATA`);
  assert.deepEqual(model.views, [
    {
      columns: ["x"],
      identity: { name: "m", schema: "public" },
      name: "m",
      options: { "postgresql:materialized": true },
      query: convert(`${base}; CREATE VIEW m (x) AS SELECT a FROM t`).views![0]!.query,
    },
  ]);
  for (const sql of [
    "CREATE MATERIALIZED VIEW m (x) AS SELECT a FROM t",
    "CREATE MATERIALIZED VIEW IF NOT EXISTS m (x) AS SELECT a FROM t WITH DATA",
  ]) {
    assert.deepEqual(convert(`${base}; ${sql}`), model, sql);
  }
  // fromDatabaseSchema writes it without a DATA clause, and an empty options map is no option.
  assert.match(
    write(model),
    /\nCREATE MATERIALIZED VIEW public\.m \(x\) AS SELECT a FROM public\.t;$/,
  );
  const plain = convert(`${base}; CREATE VIEW m (x) AS SELECT a FROM t`);
  const emptied = { ...plain, views: [{ ...plain.views![0]!, options: {} }] };
  assert.equal(write(emptied), write(plain));
});

test("materialized view diagnostics: IF NOT EXISTS, collisions and indexes", () => {
  const base = "CREATE TABLE t (a integer); CREATE MATERIALIZED VIEW m AS SELECT a FROM t";
  // IF NOT EXISTS over an equal definition is no-op; over a different one it would be skipped.
  assert.equal(
    convert(`${base}; CREATE MATERIALIZED VIEW IF NOT EXISTS m AS SELECT a FROM t WITH NO DATA`)
      .views?.length,
    1,
  );
  for (const sql of [
    "CREATE MATERIALIZED VIEW IF NOT EXISTS m AS SELECT a + 1 FROM t",
    "CREATE MATERIALIZED VIEW IF NOT EXISTS t AS SELECT 1",
    "CREATE VIEW n AS SELECT 1; CREATE MATERIALIZED VIEW IF NOT EXISTS n AS SELECT 1",
  ]) {
    assert.deepEqual(codes(`${base}; ${sql}`), ["IgnoredIfNotExists"], sql);
  }
  for (const sql of [
    "CREATE VIEW m AS SELECT 1",
    "CREATE MATERIALIZED VIEW m AS SELECT 1",
    "CREATE TABLE m ()",
    "CREATE INDEX m ON t (a)",
    "CREATE INDEX i ON t (a); CREATE MATERIALIZED VIEW i AS SELECT 1",
  ]) {
    assert.deepEqual(codes(`${base}; ${sql}`), ["RelationNameCollision"], sql);
  }
  // ADR 0020: indexes on materialized views are a named diagnostic, not UndeclaredTable.
  const result = Effect.runSync(
    Effect.result(toDatabaseSchema(parse(`${base}; CREATE UNIQUE INDEX i ON m (a)`))),
  );
  assert.ok(Result.isFailure(result));
  assert.deepEqual(
    result.failure.diagnostics.map((item) => [item.code, item.message]),
    [
      [
        "UnsupportedMaterializedViewIndex",
        "Index public.i is on materialized view public.m: indexes on materialized views are not supported yet",
      ],
    ],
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
  const model =
    table(`CREATE TABLE u (x integer); CREATE SCHEMA s; CREATE TABLE s.t (a integer, b integer,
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
      withTable({ indexes: [{ ...index, terms: [{ ...term, x: 1 }] }] }),
    ],
    [
      // The default class of an integer column, which the model never stores.
      "default operator class",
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
      "view without query",
      { ...model, views: [{ identity: { name: "v", schema: "app" }, name: "v", query: null }] },
    ],
    [
      "triggers",
      {
        ...model,
        triggers: [
          {
            definition: null,
            identity: { name: "g", schema: "app" },
            name: "g",
            target: { name: "t", schema: "app" },
          },
        ],
      },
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

test("an out-of-line constraint gives the model of the inline form written last", () => {
  const out = (action: string, columns = "a integer, b integer, c text") =>
    `CREATE TABLE p (id integer PRIMARY KEY); CREATE TABLE t (${columns}); ALTER TABLE ONLY public.t ADD ${action}`;
  const inline = (element: string, columns = "a integer, b integer, c text") =>
    `CREATE TABLE p (id integer PRIMARY KEY); CREATE TABLE t (${columns}, ${element})`;
  for (const element of [
    "CONSTRAINT t_pkey PRIMARY KEY (a, b)",
    "PRIMARY KEY (a)",
    "CONSTRAINT t_uq UNIQUE NULLS NOT DISTINCT (a) DEFERRABLE",
    "UNIQUE (b, c)",
    "CONSTRAINT t_chk CHECK (a > 0 AND c IS NOT NULL)",
    "CHECK (b < 10)",
    "CONSTRAINT t_fk FOREIGN KEY (a) REFERENCES p (id) MATCH FULL ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED",
    "FOREIGN KEY (a) REFERENCES p",
  ]) {
    assert.deepEqual(convert(out(element)), convert(inline(element)), element);
  }
  // Statement order is the constraint order, and a column's own constraints stay first.
  assert.deepEqual(
    convert(
      "CREATE TABLE t (a integer PRIMARY KEY, b integer); ALTER TABLE t ADD UNIQUE (b); ALTER TABLE t ADD CHECK (a > 0)",
    ),
    convert("CREATE TABLE t (a integer PRIMARY KEY, b integer, UNIQUE (b), CHECK (a > 0))"),
  );
  // fromDatabaseSchema writes the same inline statements for both spellings.
  const model = convert(out("CONSTRAINT t_pkey PRIMARY KEY (a)"));
  assert.equal(write(model), write(convert(inline("CONSTRAINT t_pkey PRIMARY KEY (a)"))));
  assert.deepEqual(convert(write(model)), model);
});

test("foreign keys can form a cycle between two tables only out of line", () => {
  const cycle =
    "CREATE TABLE a (id integer PRIMARY KEY, b_id integer); CREATE TABLE b (id integer PRIMARY KEY, a_id integer); " +
    "ALTER TABLE ONLY a ADD CONSTRAINT a_b FOREIGN KEY (b_id) REFERENCES b (id); " +
    "ALTER TABLE ONLY b ADD CONSTRAINT b_a FOREIGN KEY (a_id) REFERENCES a (id)";
  const model = convert(cycle);
  assert.deepEqual(
    model.tables.map((item) => (item.constraints ?? []).map((c) => c.kind)),
    [["ForeignKey"], ["ForeignKey"]],
  );
});

test("ALTER TABLE diagnostics: undeclared and later-declared targets, views, indexes and names", () => {
  assert.deepEqual(codes("ALTER TABLE t ADD PRIMARY KEY (a)"), ["UndeclaredTable"]);
  // Statements are read in order: the table must exist before the ALTER TABLE.
  assert.deepEqual(codes("ALTER TABLE t ADD PRIMARY KEY (a); CREATE TABLE t (a integer)"), [
    "UndeclaredTable",
  ]);
  assert.deepEqual(
    codes("CREATE SCHEMA app; CREATE TABLE t (a integer); ALTER TABLE app.t ADD PRIMARY KEY (a)"),
    ["UndeclaredTable"],
  );
  assert.deepEqual(
    codes(
      "CREATE TABLE t (a integer); CREATE VIEW v AS SELECT a FROM t; ALTER TABLE v ADD CHECK (a > 0)",
    ),
    ["AlterTableTargetNotTable"],
  );
  assert.deepEqual(
    codes("CREATE TABLE t (a integer); CREATE INDEX i ON t (a); ALTER TABLE i ADD CHECK (a > 0)"),
    ["AlterTableTargetNotTable"],
  );
  // A constraint name is never overridden: table constraints, column constraints and earlier ALTERs.
  for (const sql of [
    "CREATE TABLE t (a integer, CONSTRAINT k CHECK (a > 0)); ALTER TABLE t ADD CONSTRAINT k UNIQUE (a)",
    "CREATE TABLE t (a integer CONSTRAINT k CHECK (a > 0)); ALTER TABLE t ADD CONSTRAINT K UNIQUE (a)",
    "CREATE TABLE t (a integer); ALTER TABLE t ADD CONSTRAINT k UNIQUE (a); ALTER TABLE t ADD CONSTRAINT k CHECK (a > 0)",
  ]) {
    assert.deepEqual(codes(sql), ["DuplicateConstraintName"], sql);
  }
  // The same name is free on another table.
  assert.equal(
    convert(
      "CREATE TABLE t (a integer); CREATE TABLE u (a integer); ALTER TABLE t ADD CONSTRAINT k CHECK (a > 0); ALTER TABLE u ADD CONSTRAINT k CHECK (a > 0)",
    ).tables.length,
    2,
  );
  // Name-length checks apply as for inline constraints.
  assert.ok(
    codes(
      `CREATE TABLE t (a integer); ALTER TABLE t ADD CONSTRAINT ${"a".repeat(64)} CHECK (a > 0)`,
    ).includes("NameTooLong"),
  );
});

test("an out-of-line default gives the model of the inline default and round-trips", () => {
  const out = convert(
    'CREATE TABLE t (a integer, b text); ALTER TABLE ONLY public.t ALTER COLUMN b SET DEFAULT lower("x"); ALTER TABLE t ALTER a SET DEFAULT 1 + 2',
  );
  assert.deepEqual(
    out,
    convert('CREATE TABLE t (a integer DEFAULT 1 + 2, b text DEFAULT lower("x"))'),
  );
  // The default goes after the constraints the column already has.
  assert.deepEqual(
    convert("CREATE TABLE t (a integer NOT NULL); ALTER TABLE t ALTER a SET DEFAULT 1"),
    convert("CREATE TABLE t (a integer NOT NULL DEFAULT 1)"),
  );
  // An a_expr-only default is parenthesized by the inline writer.
  const wide = convert(
    "CREATE TABLE t (a boolean); ALTER TABLE t ALTER a SET DEFAULT true AND false",
  );
  assert.deepEqual(convert(write(wide)), wide);
  assert.deepEqual(convert(write(out)), out);
});

test("ALTER COLUMN SET DEFAULT diagnostics", () => {
  assert.deepEqual(codes("ALTER TABLE t ALTER a SET DEFAULT 1"), ["UndeclaredTable"]);
  assert.deepEqual(codes("CREATE TABLE t (a integer); ALTER TABLE t ALTER b SET DEFAULT 1"), [
    "UndeclaredColumn",
  ]);
  assert.deepEqual(
    codes("CREATE TABLE t (a integer DEFAULT 0); ALTER TABLE t ALTER a SET DEFAULT 1"),
    ["DuplicateDefault"],
  );
  assert.deepEqual(
    codes(
      "CREATE TABLE t (a integer); ALTER TABLE t ALTER a SET DEFAULT 1; ALTER TABLE t ALTER a SET DEFAULT 2",
    ),
    ["DuplicateDefault"],
  );
  assert.deepEqual(
    codes(
      "CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY); ALTER TABLE t ALTER a SET DEFAULT 1",
    ),
    ["InvalidColumnDefault"],
  );
  assert.deepEqual(
    codes(
      "CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS (a) STORED); ALTER TABLE t ALTER b SET DEFAULT 1",
    ),
    ["InvalidColumnDefault"],
  );
  assert.deepEqual(
    codes(
      "CREATE TABLE t (a integer); CREATE VIEW v AS SELECT a FROM t; ALTER TABLE v ALTER a SET DEFAULT 1",
    ),
    ["AlterTableTargetNotTable"],
  );
});
