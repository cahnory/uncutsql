import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { createView, fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import type { CreateView, Statement } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const views = document(createView, trivia);
const schemaDocument = document(schema, trivia);

const roundTrip = (source: string, expected: string): CreateView => {
  const value = run(views.decode(source));
  const rendered = run(views.encode(value));
  assert.equal(rendered, expected, source);
  assert.deepEqual(run(views.decode(rendered)), value, source);
  assert.equal(run(views.encode(JSON.parse(JSON.stringify(value)))), rendered, source);
  return value;
};

const failure = (source: string): string => {
  const result = run(Effect.result(schemaDocument.decode(source)));
  assert.ok(Result.isFailure(result), `${source} is accepted`);
  return String(result.failure);
};

const model = (text: string): DatabaseSchema =>
  run(Effect.flatMap(schemaDocument.decode(text), (ast) => toDatabaseSchema(ast)));

const diagnostics = (text: string): readonly string[] => {
  const result = run(
    Effect.result(Effect.flatMap(schemaDocument.decode(text), (ast) => toDatabaseSchema(ast))),
  );
  assert.ok(Result.isFailure(result), `${text} has a model`);
  return (result.failure as SchemaDiffError).diagnostics.map(
    (item) => `${item.code}: ${item.message}`,
  );
};

const written = (value: DatabaseSchema): string =>
  run(Effect.flatMap(fromDatabaseSchema(value), (statements) => schemaDocument.encode(statements)));

test("CREATE VIEW [db.]name [(columns)] AS query", () => {
  assert.deepEqual(
    roundTrip("create view v as select a from t", "CREATE VIEW v AS SELECT a FROM t"),
    {
      _tag: "CreateView",
      name: "v",
      query: {
        _tag: "Query",
        body: {
          _tag: "SelectCore",
          columns: [
            { _tag: "ExpressionColumn", expression: { _tag: "ColumnReference", column: "a" } },
          ],
          distinct: false,
          from: { _tag: "TableReference", table: "t" },
        },
      },
    },
  );
  const value = roundTrip(
    "CREATE VIEW `Shop`.v (x, `y z`) AS SELECT a, b FROM t LIMIT 1, 2",
    "CREATE VIEW Shop.v (x, `y z`) AS SELECT a, b FROM t LIMIT 2 OFFSET 1",
  );
  assert.deepEqual([value.database, value.columns], ["Shop", ["x", "y z"]]);
  // A star leaves the column count to the server.
  roundTrip(
    "CREATE VIEW v (x, y, z) AS SELECT * FROM t",
    "CREATE VIEW v (x, y, z) AS SELECT * FROM t",
  );
  // A statement of a schema document.
  assert.equal(
    run(
      schemaDocument.encode(
        run(schemaDocument.decode("CREATE TABLE t (a INT); create view v as select a from t")),
      ),
    ),
    "CREATE TABLE t (\n  a INT\n);\nCREATE VIEW v AS SELECT a FROM t;",
  );
});

test("SQL SECURITY and WITH [CASCADED | LOCAL] CHECK OPTION are kept as written", () => {
  // ADR 0020 Decision 4: keywords are case-insensitive and the written form is a fixed point.
  for (const [source, expected, security, checkOption] of [
    [
      "create sql security invoker view v as select a from t",
      "CREATE SQL SECURITY INVOKER VIEW v AS SELECT a FROM t",
      "INVOKER",
      undefined,
    ],
    [
      "CREATE SQL SECURITY DEFINER VIEW v AS SELECT a FROM t with check option",
      "CREATE SQL SECURITY DEFINER VIEW v AS SELECT a FROM t WITH CHECK OPTION",
      "DEFINER",
      {},
    ],
    [
      "CREATE VIEW v AS SELECT a FROM t WITH cascaded CHECK OPTION",
      "CREATE VIEW v AS SELECT a FROM t WITH CASCADED CHECK OPTION",
      undefined,
      { level: "CASCADED" },
    ],
    [
      "CREATE VIEW db.v (x) AS SELECT a FROM t WHERE a > 0 WITH LOCAL CHECK OPTION",
      "CREATE VIEW db.v (x) AS SELECT a FROM t WHERE a > 0 WITH LOCAL CHECK OPTION",
      undefined,
      { level: "LOCAL" },
    ],
  ] as const) {
    const value = roundTrip(source, expected);
    assert.equal(value.security, security, source);
    assert.deepEqual(value.checkOption, checkOption, source);
    assert.equal(Object.hasOwn(value, "security"), security !== undefined, source);
    assert.equal(Object.hasOwn(value, "checkOption"), checkOption !== undefined, source);
  }
  const base = run(views.decode("CREATE VIEW v AS SELECT a FROM t"));
  for (const bad of [
    { ...base, security: "OWNER" },
    { ...base, checkOption: { level: "NESTED" } },
    { ...base, checkOption: "LOCAL" },
    { ...base, checkOption: { extra: true, level: "LOCAL" } },
  ]) {
    assert.ok(Result.isFailure(run(Effect.result(views.encode(bad as CreateView)))));
  }
});

test("view characteristics model as mysql:sqlSecurity and mysql:checkOption", () => {
  const table = "CREATE TABLE t (a INT);";
  const optionsOf = (view: string) => model(`${table} ${view}`).views![0]!.options;
  assert.equal(optionsOf("CREATE VIEW v AS SELECT a FROM t"), undefined);
  assert.equal(optionsOf("CREATE SQL SECURITY DEFINER VIEW v AS SELECT a FROM t"), undefined);
  assert.deepEqual(optionsOf("CREATE SQL SECURITY INVOKER VIEW v AS SELECT a FROM t"), {
    "mysql:sqlSecurity": "INVOKER",
  });
  for (const [tail, level] of [
    ["WITH CHECK OPTION", "CASCADED"],
    ["WITH CASCADED CHECK OPTION", "CASCADED"],
    ["WITH LOCAL CHECK OPTION", "LOCAL"],
  ] as const) {
    assert.deepEqual(optionsOf(`CREATE VIEW v AS SELECT a FROM t ${tail}`), {
      "mysql:checkOption": level,
    });
  }
  // Extraction writes INVOKER only and always the level, as SHOW CREATE VIEW does.
  assert.equal(
    written(
      model(
        `${table} CREATE SQL SECURITY DEFINER VIEW v AS SELECT a FROM t WITH CHECK OPTION;
        CREATE SQL SECURITY INVOKER VIEW w AS SELECT a FROM v WITH LOCAL CHECK OPTION`,
      ),
    ),
    "CREATE TABLE t (\n  a INT\n);\n" +
      "CREATE VIEW v AS SELECT a FROM t WITH CASCADED CHECK OPTION;\n" +
      "CREATE SQL SECURITY INVOKER VIEW w AS SELECT a FROM v WITH LOCAL CHECK OPTION;",
  );
});

test("out-of-scope CREATE VIEW forms are committed errors naming them", () => {
  for (const [source, what] of [
    ["CREATE OR REPLACE VIEW v AS SELECT a FROM t", "OR REPLACE"],
    ["CREATE ALGORITHM = MERGE VIEW v AS SELECT a FROM t", "ALGORITHM"],
    ["CREATE OR REPLACE ALGORITHM = TEMPTABLE VIEW v AS SELECT a FROM t", "OR REPLACE"],
    ["CREATE DEFINER = CURRENT_USER VIEW v AS SELECT a FROM t", "DEFINER"],
    ["CREATE DEFINER = `root`@`localhost` VIEW v AS SELECT a FROM t", "DEFINER"],
    ["CREATE DEFINER = CURRENT_USER SQL SECURITY INVOKER VIEW v AS SELECT a FROM t", "DEFINER"],
    ["CREATE ALGORITHM = MERGE SQL SECURITY INVOKER VIEW v AS SELECT a FROM t", "ALGORITHM"],
    ["CREATE VIEW v AS WITH x AS (SELECT a FROM t) SELECT a FROM x", "WITH"],
  ] as const) {
    const message = failure(source);
    assert.ok(message.includes(`${what} is not supported`), `${source}: ${message}`);
  }
  assert.match(failure("CREATE SQL SECURITY VIEW v AS SELECT a FROM t"), /DEFINER or INVOKER/);
  assert.match(failure("CREATE SQL SECURITY INVOKER ALGORITHM = MERGE VIEW v AS SELECT 1"), /VIEW/);
  assert.match(failure("CREATE VIEW v AS SELECT a FROM t WITH OPTION"), /CHECK/);
  assert.match(failure("CREATE VIEW v AS SELECT a FROM t WITH CASCADED"), /CHECK/);
  assert.match(failure("CREATE VIEW v (x) AS SELECT a, b FROM t"), /2 view column names/);
  assert.match(failure("CREATE VIEW v (x, y) AS SELECT a FROM t"), /1 view column name \(/);
  assert.match(failure("CREATE VIEW v AS"), /SELECT/);
  assert.match(failure("CREATE VIEW a.b.c AS SELECT a FROM t"), /one- or two-part/);
  const encoded = run(
    Effect.result(
      views.encode({
        ...run(views.decode("CREATE VIEW v AS SELECT a FROM t")),
        columns: ["x", "y"],
      }),
    ),
  );
  assert.ok(Result.isFailure(encoded));
  assert.match(String(encoded.failure), /1 view column name/);
});

test("views share the table name space of their database, across declared databases", () => {
  const value = model(`CREATE DATABASE shop;
    CREATE TABLE shop.customers (id INT PRIMARY KEY, name VARCHAR(10));
    CREATE TABLE orders (id INT PRIMARY KEY, customer_id INT);
    CREATE VIEW shop.names (n) AS SELECT name FROM shop.customers;
    CREATE VIEW joined AS SELECT o.id, n FROM orders o JOIN shop.names ON n = 'x'`);
  assert.deepEqual(
    value.views?.map((view) => [view.identity, view.columns]),
    [
      [{ name: "names", schema: "shop" }, ["n"]],
      [{ name: "joined" }, undefined],
    ],
  );
  // The query is the AST as written: unqualified references stay unqualified.
  const query = value.views![1]!.query as {
    readonly body: { readonly from: { readonly left: unknown } };
  };
  assert.deepEqual(query.body.from.left, { _tag: "TableReference", alias: "o", table: "orders" });
});

test("view diagnostics: undeclared relations and databases, collisions and case", () => {
  assert.deepEqual(diagnostics("CREATE VIEW v AS SELECT a FROM t"), [
    "UnknownTable: View v reads t, which no earlier CREATE TABLE or CREATE VIEW declares",
  ]);
  // An unqualified FROM table is in the target database, even in a qualified view.
  assert.deepEqual(
    diagnostics("CREATE DATABASE d; CREATE TABLE d.t (a INT); CREATE VIEW d.v AS SELECT a FROM t"),
    ["UnknownTable: View d.v reads t, which no earlier CREATE TABLE or CREATE VIEW declares"],
  );
  assert.deepEqual(
    diagnostics("CREATE VIEW v AS SELECT a FROM v").map((item) => item.split(":")[0]),
    ["UnknownTable"],
  );
  assert.deepEqual(
    diagnostics("CREATE TABLE t (a INT); CREATE VIEW x.v AS SELECT a FROM t").map(
      (item) => item.split(":")[0],
    ),
    ["UndeclaredNamespace"],
  );
  assert.deepEqual(
    diagnostics("CREATE TABLE t (a INT); CREATE VIEW v AS SELECT a FROM x.t").map(
      (item) => item.split(":")[0],
    ),
    ["UndeclaredNamespace"],
  );
  assert.deepEqual(diagnostics("CREATE TABLE t (a INT); CREATE VIEW v AS SELECT a FROM T"), [
    "CaseMismatch: View v reads T, declared as t: the spellings differ only by case",
  ]);
  assert.deepEqual(
    diagnostics("CREATE TABLE t (a INT); CREATE VIEW t AS SELECT a FROM t").map(
      (item) => item.split(":")[0],
    ),
    ["RelationNameCollision"],
  );
  assert.deepEqual(
    diagnostics(
      "CREATE TABLE t (a INT); CREATE VIEW v AS SELECT a FROM t; CREATE TABLE v (b INT)",
    ).map((item) => item.split(":")[0]),
    ["RelationNameCollision"],
  );
  assert.deepEqual(
    diagnostics(
      "CREATE TABLE t (a INT); CREATE VIEW V AS SELECT a FROM t; CREATE VIEW v AS SELECT a FROM t",
    ).map((item) => item.split(":")[0]),
    ["CaseCollision"],
  );
  assert.deepEqual(
    diagnostics(
      "CREATE TABLE t (a INT); CREATE VIEW v AS SELECT a FROM t; CREATE INDEX i ON v (a)",
    ),
    ["UnknownTable: Index i on v: v is a view, which has no index"],
  );
});

test("fromDatabaseSchema writes views after tables, in dependency order", () => {
  const value = model(`CREATE DATABASE d;
    CREATE TABLE t (a INT);
    CREATE VIEW d.base AS SELECT a FROM t;
    CREATE VIEW middle AS SELECT a FROM d.base;
    CREATE VIEW top AS SELECT m.a FROM middle AS m JOIN d.base AS b USING (a)`);
  const reversed = { ...value, views: [...(value.views ?? [])].toReversed() };
  const text = written(JSON.parse(JSON.stringify(reversed)) as DatabaseSchema);
  assert.equal(
    text,
    [
      "CREATE DATABASE d;",
      "CREATE TABLE t (\n  a INT\n);",
      "CREATE VIEW d.base AS SELECT a FROM t;",
      "CREATE VIEW middle AS SELECT a FROM d.base;",
      "CREATE VIEW top AS SELECT m.a FROM middle AS m JOIN d.base AS b USING (a);",
    ].join("\n"),
  );
  const statements: readonly Statement[] = run(schemaDocument.decode(text));
  assert.deepEqual(run(toDatabaseSchema(statements)).views, value.views);
});

test("fromDatabaseSchema refuses views MySQL cannot represent", () => {
  const value = model("CREATE TABLE t (a INT); CREATE VIEW v AS SELECT a FROM t");
  const [view] = value.views!;
  const refused = (views: readonly unknown[], pattern: RegExp) => {
    const result = run(
      Effect.result(fromDatabaseSchema({ ...value, views } as unknown as DatabaseSchema)),
    );
    assert.ok(Result.isFailure(result), String(pattern));
    assert.match(String(result.failure), pattern);
  };
  refused([{ ...view, identity: { catalog: "c", name: "v" } }], /view identity/);
  refused([{ ...view, extra: 1 }], /view identity/);
  refused([{ ...view, identity: { name: "v", schema: "x" } }], /undeclared database x/);
  refused([{ ...view, columns: [] }], /column list/);
  refused([{ ...view, query: { _tag: "Select" } }], /query unsupported/);
  const cyclic = (name: string, from: string) => ({
    ...view,
    identity: { name },
    name,
    query: {
      ...(view!.query as object),
      body: {
        ...(view!.query as { readonly body: object }).body,
        from: { _tag: "TableReference", table: from },
      },
    },
  });
  refused([cyclic("p", "q"), cyclic("q", "p")], /view cycle/);
  // A view that reads an undeclared table does not map back.
  refused([cyclic("p", "missing")], /no earlier CREATE TABLE or CREATE VIEW/);
});
