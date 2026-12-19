// CREATE VIEW forms in replay (ADR 0061 Decisions 3.1 to 3.4 and 4.2, PGO-04-1): options, check
// options, OR REPLACE, temporary views and RECURSIVE. The messages are PostgreSQL 18.7's, checked
// natively by tests/native/view-forms.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const base = "CREATE TABLE t (a integer, b text);\n";

const model = (sql: string): DatabaseSchema =>
  Effect.runSync(
    Effect.flatMap(dialect.parse(`${base}${sql}`), (ast) => dialect.toDatabaseSchema(ast)),
  );

const refused = (sql: string): readonly { code: string; message: string }[] =>
  (
    Effect.runSync(
      Effect.flip(
        Effect.flatMap(dialect.parse(`${base}${sql}`), (ast) => dialect.toDatabaseSchema(ast)),
      ),
    ) as SchemaDiffError
  ).diagnostics;

const optionsOf = (sql: string, name = "v") =>
  model(sql).views?.find((view) => view.name === name)?.options;

test("view options are keys of the view, defaults are absent", () => {
  assert.deepEqual(
    optionsOf(
      "CREATE VIEW v WITH (security_barrier, security_invoker = on, check_option = LOCAL) AS SELECT a FROM t;",
    ),
    {
      "postgresql:checkOption": "local",
      "postgresql:securityBarrier": true,
      "postgresql:securityInvoker": true,
    },
  );
  assert.equal(
    optionsOf(
      "CREATE VIEW v WITH (security_barrier = false, security_invoker = off) AS SELECT a FROM t;",
    ),
    undefined,
  );
  assert.deepEqual(optionsOf("CREATE VIEW v AS SELECT a FROM t WITH CHECK OPTION;"), {
    "postgresql:checkOption": "cascaded",
  });
  assert.deepEqual(optionsOf("CREATE VIEW v AS SELECT a FROM t WITH LOCAL CHECK OPTION;"), {
    "postgresql:checkOption": "local",
  });
  // A `toast.` option reaches no table: PostgreSQL accepts it and keeps nothing.
  assert.equal(optionsOf("CREATE VIEW v WITH (toast.x = 1) AS SELECT a FROM t;"), undefined);
});

test("an unknown option or invalid value is refused as PostgreSQL refuses it", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["WITH (foo = 1)", 'unrecognized parameter "foo"'],
    ["WITH (foo.x = 1)", 'unrecognized parameter namespace "foo"'],
    ["WITH (check_option = bad)", 'invalid value for enum option "check_option": bad'],
    ["WITH (check_option)", 'invalid value for enum option "check_option": true'],
    [
      "WITH (security_barrier = maybe)",
      'invalid value for boolean option "security_barrier": maybe',
    ],
    [
      "WITH (security_barrier, security_barrier)",
      'parameter "security_barrier" specified more than once',
    ],
  ];
  for (const [clause, message] of cases) {
    const [found] = refused(`CREATE VIEW v ${clause} AS SELECT a FROM t;`);
    assert.equal(found?.code, "IncompatibleChange", clause);
    assert.ok(found?.message.includes(message), `${clause}: ${found?.message}`);
  }
  const [twice] = refused(
    "CREATE VIEW v WITH (check_option = local) AS SELECT a FROM t WITH CASCADED CHECK OPTION;",
  );
  assert.ok(twice?.message.includes('parameter "check_option" specified more than once'));
});

test("a check option on a view that is not automatically updatable is refused", () => {
  const hints: readonly (readonly [string, string])[] = [
    [
      "SELECT 1 AS a",
      "Views that do not select from a single table or view are not automatically updatable.",
    ],
    [
      "SELECT a, count(*) FROM t GROUP BY a",
      "Views containing GROUP BY are not automatically updatable.",
    ],
    [
      "SELECT 1 AS x FROM t",
      "Views that have no updatable columns are not automatically updatable.",
    ],
    [
      "SELECT a::bigint FROM t",
      "Views that have no updatable columns are not automatically updatable.",
    ],
    [
      "SELECT a FROM m",
      "Views that do not select from a single table or view are not automatically updatable.",
    ],
  ];
  for (const [query, hint] of hints) {
    for (const check of ["WITH CHECK OPTION", "WITH LOCAL CHECK OPTION"]) {
      const [found] = refused(
        `CREATE MATERIALIZED VIEW m AS SELECT a FROM t;\nCREATE VIEW v AS ${query} ${check};`,
      );
      assert.equal(found?.code, "IncompatibleChange", query);
      assert.ok(
        found?.message.includes(
          `WITH CHECK OPTION is supported only on automatically updatable views (${hint})`,
        ),
        `${query}: ${found?.message}`,
      );
    }
  }
  // A view over a view that is not updatable is accepted: PostgreSQL checks the query it holds.
  assert.deepEqual(
    optionsOf(
      "CREATE VIEW u AS SELECT a FROM t;\nCREATE VIEW v AS SELECT a FROM u WITH CHECK OPTION;",
    ),
    { "postgresql:checkOption": "cascaded" },
  );
});

test("OR REPLACE replaces a view in place, and refuses what PostgreSQL refuses", () => {
  const replaced = model(
    "CREATE VIEW v WITH (security_barrier) AS SELECT a FROM t;\nCREATE OR REPLACE VIEW v AS SELECT a, b FROM t;",
  );
  assert.equal(replaced.views?.length, 1);
  assert.equal(replaced.views?.[0]?.options, undefined);
  // A creation of a view that does not exist yet.
  assert.equal(model("CREATE OR REPLACE VIEW v AS SELECT a FROM t;").views?.length, 1);
  const cases: readonly (readonly [string, string])[] = [
    ["SELECT a FROM t", "cannot drop columns from view"],
    ["SELECT b, a FROM t", 'cannot change name of view column "a" to "b"'],
    [
      "SELECT a::bigint AS a, b FROM t",
      'cannot change data type of view column "a" from integer to bigint',
    ],
    [
      "SELECT a, b::varchar(3) FROM t",
      'cannot change data type of view column "b" from text to character varying(3)',
    ],
  ];
  for (const [query, message] of cases) {
    const [found] = refused(
      `CREATE VIEW v AS SELECT a, b FROM t;\nCREATE OR REPLACE VIEW v AS ${query};`,
    );
    assert.equal(found?.code, "IncompatibleChange", query);
    assert.ok(found?.message.includes(message), `${query}: ${found?.message}`);
  }
  const [renamed] = refused(
    "CREATE VIEW v AS SELECT a, b FROM t;\nCREATE OR REPLACE VIEW v (x, y) AS SELECT a, b FROM t;",
  );
  assert.ok(renamed?.message.includes('cannot change name of view column "a" to "x"'));
  for (const kind of ["CREATE MATERIALIZED VIEW v AS SELECT a FROM t", "CREATE SEQUENCE v"]) {
    const [found] = refused(`${kind};\nCREATE OR REPLACE VIEW v AS SELECT 1 AS a;`);
    assert.equal(found?.code, "WrongObjectKind", kind);
    assert.ok(found?.message.includes('"v" is not a view'), found?.message);
  }
  const [table] = refused("CREATE OR REPLACE VIEW t AS SELECT 1 AS a;");
  assert.equal(table?.code, "WrongObjectKind");
  // Without OR REPLACE a second view of the name is a collision.
  assert.equal(
    refused("CREATE VIEW v AS SELECT a FROM t;\nCREATE VIEW v AS SELECT a FROM t;")[0]?.code,
    "RelationNameCollision",
  );
});

test("a temporary view stays outside the structure; a view of a temporary relation is temporary", () => {
  assert.equal(model("CREATE TEMP VIEW v AS SELECT a FROM t;").views, undefined);
  assert.equal(
    model("CREATE TEMP TABLE tt (a integer);\nCREATE VIEW v AS SELECT a FROM tt;").views,
    undefined,
  );
  // A temporary view is read, and replaced, by later statements; a view of it is temporary too.
  const both = model(
    "CREATE VIEW v AS SELECT a FROM t;\nCREATE TEMP VIEW tv AS SELECT a FROM t;\nCREATE OR REPLACE TEMP VIEW tv AS SELECT a, b FROM t;\nCREATE VIEW w AS SELECT a, b FROM tv;",
  );
  assert.deepEqual(
    both.views?.map((view) => view.name),
    ["v"],
  );
  const [explicit] = refused(
    "CREATE TEMP TABLE tt (a integer);\nCREATE VIEW public.v AS SELECT a FROM tt;",
  );
  assert.ok(explicit?.message.includes("cannot create temporary relation in non-temporary schema"));
  const [namedTemp] = refused("CREATE TEMP VIEW public.v AS SELECT a FROM t;");
  assert.ok(
    namedTemp?.message.includes("cannot create temporary relation in non-temporary schema"),
  );
  const [materialized] = refused(
    "CREATE TEMP TABLE tt (a integer);\nCREATE MATERIALIZED VIEW v AS SELECT a FROM tt;",
  );
  assert.equal(materialized?.code, "IncompatibleChange");
  assert.ok(
    materialized?.message.includes("materialized views must not use temporary tables or views"),
  );
  assert.equal(
    refused("CREATE TEMP VIEW v AS SELECT a FROM t;\nCREATE TEMP VIEW v AS SELECT a FROM t;")[0]
      ?.code,
    "RelationNameCollision",
  );
  assert.equal(
    refused(
      "CREATE TEMP VIEW v AS SELECT a, b FROM t;\nCREATE OR REPLACE TEMP VIEW v AS SELECT b FROM t;",
    )[0]?.code,
    "IncompatibleChange",
  );
});

test("DROP VIEW drops a temporary view; other drops refuse the wrong kind (42809)", () => {
  const tv = "CREATE TEMP VIEW tv AS SELECT 1 AS a;\n";
  model(`${tv}DROP VIEW tv;\n${tv}`);
  model(`${tv}DROP VIEW IF EXISTS tv;\n${tv}`);
  const table = refused(`${tv}DROP TABLE tv;`)[0];
  assert.equal(table?.code, "WrongObjectKind");
  assert.ok(table?.message.includes('"tv" is not a table'));
  // The refused DROP TABLE leaves the view: the DROP VIEW after it is accepted.
  assert.equal(refused(`${tv}DROP TABLE tv;\nDROP VIEW tv;`).length, 1);
  const onTable = refused("CREATE TEMP TABLE tt (a int);\nDROP VIEW tt;")[0];
  assert.equal(onTable?.code, "WrongObjectKind");
  assert.ok(onTable?.message.includes('"tt" is not a view'));
  const materialized = refused(`${tv}DROP MATERIALIZED VIEW tv;`)[0];
  assert.equal(materialized?.code, "WrongObjectKind");
  assert.ok(materialized?.message.includes('"tv" is not a materialized view'));
  assert.ok(refused(`${tv}DROP VIEW tv, missing_view;`).length > 0);
  // The refused statement drops nothing: the view is still there to drop.
  assert.equal(refused(`${tv}DROP VIEW tv, missing_view;\nDROP VIEW tv;`).length, 1);
});

test("a recursive view is stored as PostgreSQL stores it, one model for both spellings", () => {
  const recursive = model(
    "CREATE RECURSIVE VIEW v (n) AS SELECT 1 UNION ALL SELECT n + 1 FROM v WHERE n < 3;",
  );
  const written = model(
    "CREATE VIEW v AS WITH RECURSIVE v (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM v WHERE n < 3) SELECT n FROM v;",
  );
  assert.deepEqual(recursive.views, written.views);
  assert.equal(recursive.views?.length, 1);
  const [found] = refused("CREATE RECURSIVE VIEW v (a, b) AS SELECT 1;");
  assert.equal(found?.code, "IncompatibleChange");
  assert.ok(
    found?.message.includes('WITH query "v" has 1 columns available but 2 columns specified'),
  );
});

test("the model writes its view options back, and reads them again", () => {
  const first = model(
    "CREATE VIEW v WITH (security_barrier, check_option = cascaded) AS SELECT a FROM t;",
  );
  const sql = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(first), (ast) => schemaDocument.encode(ast)),
  );
  assert.ok(
    sql.includes(
      "WITH (security_barrier = true) AS SELECT a FROM public.t WITH CASCADED CHECK OPTION",
    ),
    sql,
  );
  const again = Effect.runSync(
    Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast)),
  );
  assert.deepEqual(again.views, first.views);
});
