// ADR 0073 Decisions 6.3 and 6.6: `CREATE | DROP ACCESS METHOD`, the access method of an index, an
// exclusion constraint or a table, and the `rtree` fallback. The engine's messages for the same
// statements are checked in `native/access-methods.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const model = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));

/** The diagnostics of `sql`, as `[code, message]`. */
const refusals = (sql: string): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  return Result.isFailure(result)
    ? (result.failure as SchemaDiffError).diagnostics.map((item) => [item.code, item.message])
    : [];
};

const accepted = (sql: string) => assert.deepEqual(refusals(sql), [], sql);
const refused = (sql: string, code: string, text: string) => {
  const [first, ...rest] = refusals(sql);
  assert.ok(first !== undefined, `${sql} is refused`);
  assert.equal(rest.length, 0, `${sql}: ${JSON.stringify(rest)}`);
  assert.equal(first[0], code, sql);
  assert.ok(first[1].includes(text), `${sql}: ${first[1]}`);
};

const handlers = `
  CREATE FUNCTION ih(internal) RETURNS index_am_handler LANGUAGE c AS '$libdir/h';
  CREATE FUNCTION th(internal) RETURNS table_am_handler LANGUAGE c AS '$libdir/h';
`;
const indexMethod = `${handlers} CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER ih;`;
const tableMethod = `${handlers} CREATE ACCESS METHOD tbl_am TYPE TABLE HANDLER th;`;
const table = "CREATE TABLE t (id integer, r int4range);";

test("access method statements parse and are written back", () => {
  for (const sql of [
    "CREATE ACCESS METHOD m TYPE INDEX HANDLER h",
    "CREATE ACCESS METHOD m TYPE TABLE HANDLER s.h",
    'CREATE ACCESS METHOD "Obj" TYPE TABLE HANDLER h',
    "DROP ACCESS METHOD m",
    "DROP ACCESS METHOD IF EXISTS m CASCADE",
    "CREATE INDEX i ON t USING rtree (r)",
    'CREATE INDEX i ON t USING "Obj_AM" (r)',
  ]) {
    assert.equal(format(sql), `${sql};`);
  }
  assert.ok(
    format('CREATE TABLE t (a int, EXCLUDE USING "Obj_AM" (a WITH =))').includes(
      'EXCLUDE USING "Obj_AM" (a WITH =)',
    ),
  );
  assert.equal(format("DROP ACCESS METHOD m RESTRICT"), "DROP ACCESS METHOD m;");
});

test("a declared method is a model entry with its handler", () => {
  const { accessMethods } = model(indexMethod);
  assert.deepEqual(accessMethods, [
    {
      definition: { "postgresql:handler": { name: "ih", schema: "public" } },
      kind: "index",
      name: "obj_am",
    },
  ]);
  assert.equal(model(`${tableMethod} DROP ACCESS METHOD tbl_am;`).accessMethods, undefined);
});

test("CREATE ACCESS METHOD refuses a duplicate, a missing handler and a wrong result type", () => {
  refused(
    "CREATE ACCESS METHOD btree TYPE INDEX HANDLER bthandler",
    "DuplicateAccessMethod",
    'access method "btree" already exists',
  );
  refused(
    `${indexMethod} CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER ih;`,
    "DuplicateAccessMethod",
    'access method "obj_am" already exists',
  );
  refused(
    "CREATE EXTENSION vector; CREATE ACCESS METHOD hnsw TYPE INDEX HANDLER hnswhandler",
    "DuplicateAccessMethod",
    'access method "hnsw" already exists',
  );
  refused(
    "CREATE ACCESS METHOD m TYPE INDEX HANDLER nope",
    "UndeclaredFunction",
    "function nope(internal) does not exist",
  );
  refused(
    `${handlers} CREATE ACCESS METHOD m TYPE INDEX HANDLER th;`,
    "IncompatibleChange",
    "function th must return type index_am_handler",
  );
  refused(
    `${handlers} CREATE ACCESS METHOD m TYPE TABLE HANDLER ih;`,
    "IncompatibleChange",
    "function ih must return type table_am_handler",
  );
  accepted("CREATE ACCESS METHOD m TYPE INDEX HANDLER pg_catalog.bthandler");
  accepted("CREATE ACCESS METHOD m TYPE TABLE HANDLER heap_tableam_handler");
});

test("a declared index method serves CREATE INDEX; a table method or an unknown one does not", () => {
  // The method resolves; its columns have no operator class before PGC-04.
  assert.deepEqual(refusals(`${indexMethod} ${table} CREATE INDEX i ON t USING obj_am (r)`), [
    [
      "UndeclaredOperatorClass",
      'Index public.i: data type int4range has no default operator class for access method "obj_am"',
    ],
  ]);
  refused(
    `${tableMethod} ${table} CREATE INDEX i ON t USING tbl_am (id)`,
    "IncompatibleChange",
    'access method "tbl_am" is not of type INDEX',
  );
  refused(
    `${table} CREATE INDEX i ON t USING heap (id)`,
    "IncompatibleChange",
    'access method "heap" is not of type INDEX',
  );
  refused(
    `${table} CREATE INDEX i ON t USING nope (id)`,
    "UndeclaredIndexMethod",
    'access method "nope" does not exist',
  );
  refused(
    `${table} CREATE INDEX i ON t USING "BTREE" (id)`,
    "UndeclaredIndexMethod",
    'access method "BTREE" does not exist',
  );
});

test("a name an unlisted extension may provide is recorded as written", () => {
  const unlisted = `CREATE EXTENSION some_unlisted_ext; ${table}`;
  const made = model(`${unlisted} CREATE INDEX i ON t USING nope (r);`);
  assert.equal(made.tables[0]!.indexes?.[0]?.options?.["postgresql:method"], "nope");
  accepted(`${unlisted} ALTER TABLE t SET ACCESS METHOD nope`);
});

test("a declared method has the capabilities of a built-in handler, else none are checked", () => {
  const withHandler = (handler: string) =>
    `CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER ${handler}; ${table}`;
  // Operator classes come with PGC-04: a column has no default class on a declared method.
  const noClass = (sql: string) =>
    refusals(sql).filter(([code]) => code !== "UndeclaredOperatorClass");
  assert.deepEqual(
    noClass(`${withHandler("bthandler")} CREATE UNIQUE INDEX i ON t USING obj_am (id)`),
    [],
  );
  assert.deepEqual(
    noClass(`${withHandler("brinhandler")} CREATE UNIQUE INDEX i ON t USING obj_am (id)`),
    [
      [
        "UnsupportedIndexMethodOption",
        "Index public.i: access method obj_am does not support unique indexes",
      ],
    ],
  );
  assert.deepEqual(
    noClass(`${withHandler("hashhandler")} CREATE INDEX i ON t USING obj_am (id, r)`),
    [
      [
        "UnsupportedIndexMethodOption",
        "Index public.i: access method obj_am does not support multicolumn indexes",
      ],
    ],
  );
  assert.deepEqual(
    noClass(`${indexMethod} ${table} CREATE UNIQUE INDEX i ON t USING obj_am (id, r) INCLUDE (id)`),
    [],
  );
  // Storage parameters follow the handler's method too.
  assert.equal(
    noClass(
      `${withHandler("brinhandler")} CREATE INDEX i ON t USING obj_am (id) WITH (pages_per_range = 8)`,
    ).length,
    0,
  );
  assert.equal(
    noClass(`${withHandler("brinhandler")} CREATE INDEX i ON t USING obj_am (id) WITH (nope = 8)`)
      .length,
    1,
  );
  assert.equal(
    noClass(`${indexMethod} ${table} CREATE INDEX i ON t USING obj_am (id) WITH (nope = 8)`).length,
    0,
  );
});

test("a declared method has no operator class", () => {
  refused(
    `${indexMethod} ${table} CREATE INDEX i ON t USING obj_am (id)`,
    "UndeclaredOperatorClass",
    'data type integer has no default operator class for access method "obj_am"',
  );
});

test("an exclusion constraint resolves its method like an index", () => {
  const exclude = (method: string) =>
    `CREATE TABLE e (a int, CONSTRAINT x EXCLUDE USING ${method} (a WITH =));`;
  refused(
    `${tableMethod} ${exclude("tbl_am")}`,
    "IncompatibleChange",
    'access method "tbl_am" is not of type INDEX',
  );
  refused(exclude("nope"), "UndeclaredIndexMethod", 'access method "nope" does not exist');
  refused(
    `${indexMethod} ${exclude("obj_am")}`,
    "UndeclaredOperatorClass",
    'data type integer has no default operator class for access method "obj_am"',
  );
  assert.ok(
    refusals(
      `CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER ginhandler; ${exclude("obj_am")}`,
    ).some(
      ([code, message]) =>
        code === "UnsupportedIndexMethodOption" &&
        message.includes('access method "obj_am" does not support exclusion constraints'),
    ),
  );
});

test("USING rtree is gist when no method named rtree resolves", () => {
  const made = model(`${table} CREATE INDEX i ON t USING rtree (r);`);
  assert.equal(made.tables[0]!.indexes?.[0]?.options?.["postgresql:method"], "gist");
  const same = model(`${table} CREATE INDEX i ON t USING gist (r);`);
  assert.deepEqual(made.tables, same.tables);
  // gist's checks apply: no unique index, no operator class of another method.
  refused(
    `${table} CREATE UNIQUE INDEX i ON t USING rtree (r)`,
    "UnsupportedIndexMethodOption",
    "access method gist does not support unique indexes",
  );
  const excluded = model(
    "CREATE TABLE e (r int4range, CONSTRAINT x EXCLUDE USING rtree (r WITH &&));",
  );
  const viaGist = model(
    "CREATE TABLE e (r int4range, CONSTRAINT x EXCLUDE USING gist (r WITH &&));",
  );
  assert.deepEqual(excluded.tables, viaGist.tables);
  assert.deepEqual(
    refusals("CREATE TABLE e (r int4range, CONSTRAINT x EXCLUDE USING rtree (r WITH &&));"),
    [],
  );
  accepted(`${table} ALTER TABLE t ADD CONSTRAINT x EXCLUDE USING rtree (r WITH &&)`);
});

test("a declared method named rtree takes precedence; rtree is no table method", () => {
  const named = `${handlers} CREATE ACCESS METHOD rtree TYPE INDEX HANDLER ih; ${table}`;
  refused(
    `${named} CREATE INDEX i ON t USING rtree (r) WITH (anything = 1)`,
    "UndeclaredOperatorClass",
    'access method "rtree"',
  );
  refused(
    `${handlers} CREATE ACCESS METHOD rtree TYPE TABLE HANDLER th; ${table} CREATE INDEX i ON t USING rtree (r)`,
    "IncompatibleChange",
    'access method "rtree" is not of type INDEX',
  );
  refused(
    `${table} ALTER TABLE t SET ACCESS METHOD rtree`,
    "UndeclaredAccessMethod",
    'access method "rtree" does not exist',
  );
  refused(
    "CREATE TABLE u (a int) USING rtree",
    "UndeclaredAccessMethod",
    'access method "rtree" does not exist',
  );
});

test("table access methods are checked in every table use", () => {
  accepted("CREATE TABLE u (a int) USING heap");
  accepted(`${tableMethod} CREATE TABLE u (a int) USING tbl_am`);
  accepted(`${tableMethod} CREATE TABLE u USING tbl_am AS SELECT 1 AS a`);
  accepted(`${tableMethod} CREATE MATERIALIZED VIEW v USING tbl_am AS SELECT 1 AS a`);
  accepted(`${tableMethod} ${table} ALTER TABLE t SET ACCESS METHOD tbl_am`);
  accepted(`${tableMethod} ${table} ALTER TABLE t SET ACCESS METHOD DEFAULT`);
  accepted(
    `${tableMethod} CREATE MATERIALIZED VIEW v AS SELECT 1 AS a; ALTER MATERIALIZED VIEW v SET ACCESS METHOD tbl_am`,
  );
  const missing = 'access method "nope" does not exist';
  refused("CREATE TABLE u (a int) USING nope", "UndeclaredAccessMethod", missing);
  refused("CREATE TABLE u USING nope AS SELECT 1 AS a", "UndeclaredAccessMethod", missing);
  refused(
    "CREATE MATERIALIZED VIEW v USING nope AS SELECT 1 AS a",
    "UndeclaredAccessMethod",
    missing,
  );
  refused(`${table} ALTER TABLE t SET ACCESS METHOD nope`, "UndeclaredAccessMethod", missing);
  refused(
    "CREATE MATERIALIZED VIEW v AS SELECT 1 AS a; ALTER MATERIALIZED VIEW v SET ACCESS METHOD nope",
    "UndeclaredAccessMethod",
    missing,
  );
  const notTable = 'access method "btree" is not of type TABLE';
  refused("CREATE TABLE u (a int) USING btree", "IncompatibleChange", notTable);
  refused(
    `${indexMethod} CREATE TABLE u (a int) USING obj_am`,
    "IncompatibleChange",
    'access method "obj_am" is not of type TABLE',
  );
  refused(`${table} ALTER TABLE t SET ACCESS METHOD btree`, "IncompatibleChange", notTable);
  // A name an unlisted extension may provide is recorded as written.
  const made = model("CREATE EXTENSION some_unlisted_ext; CREATE TABLE u (a int) USING columnar;");
  assert.equal(made.tables[0]!.options?.["postgresql:accessMethod"], "columnar");
});

test("DROP ACCESS METHOD", () => {
  refused(
    "DROP ACCESS METHOD nope",
    "UndeclaredAccessMethod",
    'access method "nope" does not exist',
  );
  accepted("DROP ACCESS METHOD IF EXISTS nope");
  refused(
    "DROP ACCESS METHOD btree",
    "DependentObject",
    "cannot drop access method btree because it is required by the database system",
  );
  refused(
    "DROP ACCESS METHOD IF EXISTS heap",
    "DependentObject",
    "required by the database system",
  );
  refused(
    "CREATE EXTENSION vector; DROP ACCESS METHOD hnsw",
    "DependentObject",
    "cannot drop access method hnsw because extension vector requires it",
  );
  accepted(`${indexMethod} DROP ACCESS METHOD obj_am`);
  accepted(`${indexMethod} DROP ACCESS METHOD obj_am RESTRICT`);
});

test("DROP ACCESS METHOD honours RESTRICT and CASCADE over its dependents", () => {
  // A declared index method has no operator class before PGC-04, so what uses it is also reported;
  // the dependents are the diagnostics left, and a name taken again shows they are gone.
  const notClass = (sql: string) =>
    refusals(sql).filter(([code]) => code !== "UndeclaredOperatorClass");
  const dependent = (sql: string, name: string, text: string, again: string) => {
    for (const drop of [`DROP ACCESS METHOD ${name}`, `DROP ACCESS METHOD ${name} RESTRICT`]) {
      const [first, ...rest] = notClass(`${sql} ${drop}`);
      assert.equal(rest.length, 0, sql);
      assert.equal(first?.[0], "DependentObject", sql);
      assert.ok(first[1].includes(text), `${sql}: ${first[1]}`);
    }
    assert.deepEqual(notClass(`${sql} DROP ACCESS METHOD ${name} CASCADE; ${again}`), [], sql);
  };
  dependent(
    `${indexMethod} ${table} CREATE INDEX i ON t USING obj_am (id);`,
    "obj_am",
    "index public.i depends on access method obj_am",
    "CREATE INDEX i ON t (id);",
  );
  dependent(
    `${indexMethod} CREATE TABLE e (a int, CONSTRAINT x EXCLUDE USING obj_am (a WITH =));`,
    "obj_am",
    "constraint x on table public.e depends on access method obj_am",
    "ALTER TABLE e ADD CONSTRAINT x CHECK (a > 0);",
  );
  dependent(
    `${tableMethod} CREATE TABLE u (a int) USING tbl_am;`,
    "tbl_am",
    "table public.u depends on access method tbl_am",
    "CREATE TABLE u (b int);",
  );
  dependent(
    `${tableMethod} CREATE MATERIALIZED VIEW v USING tbl_am AS SELECT 1 AS a;`,
    "tbl_am",
    "materialized view public.v depends on access method tbl_am",
    "CREATE MATERIALIZED VIEW v AS SELECT 2 AS b;",
  );
  // A table that uses the method takes its indexes and the views that read it with it.
  assert.deepEqual(
    refusals(
      `${tableMethod} CREATE TABLE u (a int) USING tbl_am; CREATE VIEW w AS SELECT a FROM u; CREATE INDEX j ON u (a); DROP ACCESS METHOD tbl_am CASCADE; CREATE TABLE w (b int); CREATE TABLE j (b int);`,
    ),
    [],
  );
});
