import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { viewMessages } from "../src/codecs/create-view.ts";
import { createView, fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import type { CreateView, Statement } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const codec = document(createView, trivia);
const documentCodec = document(schema, trivia);

const decode = (source: string) => run(Effect.result(codec.decode(source)));

const parse = (source: string): CreateView => {
  const result = decode(source);
  assert.ok(Result.isSuccess(result), `${source}: ${String(result)}`);
  return result.success as CreateView;
};

const format = (source: string): string => run(createView.encode(parse(source)));

/** A committed ParseError naming `message` at `offset`. */
const committed = (source: string, message: string, offset: number): void => {
  const result = decode(source);
  assert.ok(Result.isFailure(result), `${source} should fail`);
  const error: unknown = result.failure;
  assert.ok(error instanceof ParseError && error.committed, `${source} fails committed`);
  assert.ok(
    error.expected.some((text) => text.includes(message)),
    `${source}: ${JSON.stringify(error.expected)}`,
  );
  assert.equal(error.offset, offset, `${source} offset`);
};

const model = (text: string): DatabaseSchema =>
  run(toDatabaseSchema(run(documentCodec.decode(text)) as readonly Statement[]));

/** The diagnostic codes and messages of a document that does not map. */
const diagnostics = (text: string): readonly (readonly [string, string])[] => {
  const result = run(
    Effect.result(toDatabaseSchema(run(documentCodec.decode(text)) as readonly Statement[])),
  );
  assert.ok(Result.isFailure(result), text);
  const error: unknown = result.failure;
  assert.ok(error instanceof SchemaDiffError);
  return error.diagnostics.map((item) => [item.code, item.message] as const);
};

/** The document `fromDatabaseSchema` writes for the JSON-restored model of `text`. */
const restore = (text: string): string =>
  run(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model(text)))), (statements) =>
      documentCodec.encode(statements),
    ),
  );

test("CREATE VIEW reads its name, column list and query", () => {
  assert.deepEqual(parse('create view S."V" (x, "Y") as select a, b from t'), {
    _tag: "CreateView",
    columns: ["x", "Y"],
    name: "V",
    query: {
      _tag: "Query",
      body: {
        _tag: "SelectCore",
        columns: [
          { _tag: "ExpressionColumn", expression: { _tag: "ColumnReference", path: ["a"] } },
          { _tag: "ExpressionColumn", expression: { _tag: "ColumnReference", path: ["b"] } },
        ],
        distinct: false,
        from: { _tag: "TableReference", table: "t" },
      },
    },
    schema: "S",
  } satisfies CreateView);
  assert.equal(
    format("CREATE VIEW v AS SELECT a+1 FROM t"),
    "CREATE VIEW v AS SELECT a + 1 FROM t",
  );
  assert.equal(
    format('create view "select" (x) as select * from t union all select * from u'),
    'CREATE VIEW "select" (x) AS SELECT * FROM t UNION ALL SELECT * FROM u',
  );
});

test("CREATE VIEW refuses the forms outside the subset by name", () => {
  committed("CREATE OR REPLACE VIEW v AS SELECT a FROM t", "OR REPLACE is not supported", 7);
  committed("CREATE TEMP VIEW v AS SELECT a FROM t", viewMessages.temporary, 7);
  committed("CREATE TEMPORARY VIEW v AS SELECT a FROM t", viewMessages.temporary, 7);
  committed("CREATE SECURE VIEW v AS SELECT a FROM t", viewMessages.secure, 7);
  committed("CREATE VIEW IF NOT EXISTS v AS SELECT a FROM t", viewMessages.ifNotExists, 12);
  committed(
    "CREATE VIEW a.b.c AS SELECT 1",
    "catalog-qualified and nested-schema names are not supported",
    15,
  );
  // DuckDB refuses more names than columns; fewer name the first columns.
  committed("CREATE VIEW v (x, y, z) AS SELECT a, b FROM t", "at most 2 view column names", 14);
  assert.deepEqual(parse("CREATE VIEW v (x) AS SELECT a, b FROM t").columns, ["x"]);
  assert.deepEqual(parse("CREATE VIEW v (x, y, z) AS SELECT * FROM t").columns, ["x", "y", "z"]);
  for (const source of [
    "CREATE VIEW v AS",
    "CREATE VIEW v SELECT a FROM t",
    "CREATE VIEW v () AS SELECT a FROM t",
  ]) {
    assert.ok(Result.isFailure(decode(source)), source);
  }
  const query = parse("CREATE VIEW v AS SELECT a FROM t").query;
  for (const value of [
    { _tag: "CreateView", columns: ["x", "y"], name: "v", query },
    { _tag: "CreateView", columns: [], name: "v", query },
    { _tag: "CreateView", name: "v" },
    { _tag: "View", name: "v", query },
  ]) {
    assert.ok(
      Result.isFailure(run(Effect.result(createView.encode(value as CreateView)))),
      JSON.stringify(value),
    );
  }
});

test("a view maps to the model with the semantic value of its query", () => {
  const result = model(`
    CREATE SCHEMA "S";
    CREATE TABLE "S"."Items" ("Id" INTEGER, "Name" VARCHAR);
    CREATE VIEW s."Named" ("Key") AS
      SELECT "ID", Upper(I."Name") AS "Label", "Id" + 1, Lower("Name") FROM "Items" AS I
      WHERE I.Id > 0 ORDER BY "Label" NULLS FIRST LIMIT 5;
  `);
  assert.deepEqual(result.views, [
    {
      columns: ["Key"],
      identity: { name: "named", schema: "s" },
      name: "Named",
      query: {
        _tag: "Query",
        body: {
          _tag: "SelectCore",
          columns: [
            // A column reference takes the catalog name: it folds.
            { _tag: "ExpressionColumn", expression: { _tag: "ColumnReference", path: ["id"] } },
            {
              _tag: "ExpressionColumn",
              alias: "Label",
              expression: {
                _tag: "FunctionCall",
                arguments: [{ _tag: "ColumnReference", path: ["i", "name"] }],
                name: "upper",
              },
            },
            // DuckDB names these after their text: references keep their spelling.
            {
              _tag: "ExpressionColumn",
              expression: {
                _tag: "BinaryExpression",
                left: { _tag: "ColumnReference", path: ["Id"] },
                operator: "+",
                right: { _tag: "NumericLiteral", value: "1" },
              },
            },
            {
              _tag: "ExpressionColumn",
              expression: {
                _tag: "FunctionCall",
                arguments: [{ _tag: "ColumnReference", path: ["Name"] }],
                name: "lower",
              },
            },
          ],
          distinct: false,
          from: { _tag: "TableReference", alias: "i", table: "items" },
          where: {
            _tag: "BinaryExpression",
            left: { _tag: "ColumnReference", path: ["i", "id"] },
            operator: ">",
            right: { _tag: "NumericLiteral", value: "0" },
          },
        },
        limit: "5",
        orderBy: [{ expression: { _tag: "ColumnReference", path: ["label"] }, nulls: "FIRST" }],
      },
    },
  ]);
  // Equal semantic values give equal models.
  assert.deepEqual(
    model("CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT A FROM T AS X WHERE X.A > 0").views,
    model("CREATE TABLE t (a INTEGER); create view v as select a from t x where x.a > 0").views,
  );
});

test("views read declared tables and views, and share the table name space", () => {
  const text = `
    CREATE SCHEMA s;
    CREATE TABLE t (a INTEGER);
    CREATE TABLE s.only_s (z INTEGER);
    CREATE VIEW s.v1 AS SELECT z FROM only_s;
    CREATE VIEW s.v2 AS SELECT a FROM t;
    CREATE VIEW v3 AS SELECT z FROM s.v1 JOIN s.v2 ON TRUE;
  `;
  assert.equal(model(text).views?.length, 3);
  assert.deepEqual(diagnostics("CREATE VIEW v AS SELECT a FROM t"), [
    ["UnknownTable", "View main.v reads t, which no earlier CREATE TABLE or CREATE VIEW declares"],
  ]);
  assert.deepEqual(
    diagnostics("CREATE SCHEMA s; CREATE TABLE s.t (a INTEGER); CREATE VIEW v AS SELECT a FROM t"),
    [
      [
        "UnknownTable",
        "View main.v reads t, which no earlier CREATE TABLE or CREATE VIEW declares",
      ],
    ],
  );
  assert.deepEqual(diagnostics("CREATE VIEW s.v AS SELECT a FROM main.t"), [
    ["UndeclaredNamespace", "View s.v is in schema s, which no earlier CREATE SCHEMA declares"],
    [
      "UnknownTable",
      "View s.v reads main.t, which no earlier CREATE TABLE or CREATE VIEW declares",
    ],
  ]);
  const base = "CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t;";
  assert.deepEqual(diagnostics(`${base} CREATE VIEW T AS SELECT a FROM t`), [
    [
      "DuplicateRelation",
      "View main.T repeats t of its schema: DuckDB compares names case-insensitively",
    ],
  ]);
  assert.deepEqual(diagnostics(`${base} CREATE TABLE v (a INTEGER)`), [
    [
      "DuplicateRelation",
      "Table main.v has the name of view v of its schema: tables and views share a name space",
    ],
  ]);
  assert.deepEqual(diagnostics(`${base} CREATE INDEX i ON v (a)`), [
    ["UnknownTable", "Index i on main.v: main.v is a view, which takes no index"],
  ]);
  assert.deepEqual(
    diagnostics("CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT nextval('s') AS n FROM t"),
    [["SequenceNotSupported", "View main.v calls nextval(…): sequences are not in the subset"]],
  );
  // An index may take a view's name (P14).
  assert.equal(model(`${base} CREATE INDEX v ON t (a)`).views?.length, 1);
});

test("fromDatabaseSchema writes views qualified, in dependency order, and they map back", () => {
  const text = `
    CREATE SCHEMA s;
    CREATE TABLE t (a INTEGER, b VARCHAR);
    CREATE VIEW s.v1 AS SELECT a, b AS "B" FROM t WHERE a > 0;
    CREATE VIEW v2 (x) AS SELECT DISTINCT a FROM s.v1 UNION ALL SELECT a FROM t ORDER BY a DESC LIMIT 3 OFFSET 1;
  `;
  assert.equal(
    restore(text),
    [
      "CREATE SCHEMA s;",
      "CREATE TABLE main.t (\n  a INTEGER,\n  b VARCHAR\n);",
      "CREATE VIEW s.v1 AS SELECT a, b AS B FROM t WHERE a > 0;",
      "CREATE VIEW main.v2 (x) AS SELECT DISTINCT a FROM s.v1 UNION ALL SELECT a FROM t ORDER BY a DESC LIMIT 3 OFFSET 1;",
    ].join("\n"),
  );
  // Model order is not required: dependencies come first.
  const source = model(text);
  const reversed = { ...source, views: [...(source.views ?? [])].reverse() };
  const statements = run(fromDatabaseSchema(reversed));
  assert.deepEqual(
    statements.filter((item) => item._tag === "CreateView").map((item) => item.name),
    ["v1", "v2"],
  );
});

test("fromDatabaseSchema refuses views it cannot write", () => {
  const source = model("CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t");
  const view = source.views![0]!;
  const refused = (views: readonly unknown[]) =>
    Result.isFailure(
      run(Effect.result(fromDatabaseSchema({ ...source, views } as DatabaseSchema))),
    );
  assert.ok(refused([{ ...view, identity: { catalog: "c", name: "v", schema: "main" } }]));
  assert.ok(refused([{ ...view, identity: { name: "v" } }]));
  assert.ok(refused([{ ...view, identity: { name: "V", schema: "main" } }]));
  assert.ok(refused([{ ...view, identity: { name: "v", schema: "other" } }]));
  assert.ok(refused([{ ...view, columns: [] }]));
  assert.ok(refused([{ ...view, query: { _tag: "Select" } }]));
  assert.ok(refused([{ ...view, extra: true }]));
  // A query whose names are not folded does not map back to itself.
  const query = view.query as { body: { from: object } };
  assert.ok(
    refused([
      {
        ...view,
        query: { ...query, body: { ...query.body, from: { _tag: "TableReference", table: "T" } } },
      },
    ]),
  );
  // Two views reading each other form a cycle.
  const cycle = model(
    "CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t; CREATE VIEW w AS SELECT a FROM v",
  );
  const [v, w] = cycle.views!;
  const vQuery = v!.query as { body: object };
  assert.ok(
    Result.isFailure(
      run(
        Effect.result(
          fromDatabaseSchema({
            ...cycle,
            views: [
              {
                ...v!,
                query: {
                  ...vQuery,
                  body: { ...vQuery.body, from: { _tag: "TableReference", table: "w" } },
                },
              },
              w!,
            ],
          }),
        ),
      ),
    ),
  );
  assert.ok(refused("not a list" as unknown as readonly unknown[]));
});
