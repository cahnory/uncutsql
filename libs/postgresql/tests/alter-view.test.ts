// ALTER VIEW and DROP VIEW lists in replay (ADR 0061 Decision 3.5, PGO-04-2). The messages are
// PostgreSQL 18.7's, checked natively by tests/native/view-alter-forms.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { withRoles } from "./declared-roles.ts";

const base = "CREATE TABLE t (a integer, b text);\nCREATE VIEW v AS SELECT a, b FROM t;\n";

const model = (sql: string): DatabaseSchema =>
  Effect.runSync(
    Effect.flatMap(dialect.parse(withRoles(`${base}${sql}`)), (ast) =>
      dialect.toDatabaseSchema(ast),
    ),
  );

const refused = (sql: string): readonly { code: string; message: string }[] =>
  (
    Effect.runSync(
      Effect.flip(
        Effect.flatMap(dialect.parse(withRoles(`${base}${sql}`)), (ast) =>
          dialect.toDatabaseSchema(ast),
        ),
      ),
    ) as SchemaDiffError
  ).diagnostics;

const view = (schema: DatabaseSchema, name = "v") =>
  schema.views?.find((item) => item.name === name);

const defaultsOf = (sql: string, name = "v") =>
  (view(model(sql), name)?.options as Record<string, unknown> | undefined)?.[
    "postgresql:columnDefaults"
  ];

test("the ALTER VIEW forms round-trip", () => {
  const source = [
    "ALTER VIEW v ALTER COLUMN a SET DEFAULT 0",
    "ALTER VIEW IF EXISTS s.v ALTER a DROP DEFAULT",
    "ALTER VIEW v OWNER TO CURRENT_ROLE",
    "ALTER VIEW v RENAME COLUMN a TO c",
    "ALTER VIEW v RENAME a TO c",
    "ALTER VIEW v RENAME TO w",
    "ALTER VIEW v SET SCHEMA s",
    "ALTER VIEW v SET (check_option = local, security_barrier)",
    "ALTER VIEW v RESET (check_option, security_invoker)",
  ]
    .map((statement) => `${statement};`)
    .join("\n");
  const ast = Effect.runSync(dialect.parse(source));
  const written = Effect.runSync(dialect.format(ast));
  assert.equal(written, source);
  assert.deepEqual(Effect.runSync(dialect.parse(written)), ast);
});

test("a second action is not read", () => {
  const result = Effect.runSync(
    Effect.flip(dialect.parse("ALTER VIEW v OWNER TO a, SET (security_barrier);")),
  );
  assert.match(String(result), /multiple ALTER VIEW actions/);
});

test("view column defaults are in the model, as a table column's default is", () => {
  assert.deepEqual(defaultsOf("ALTER VIEW v ALTER a SET DEFAULT 5;"), {
    a: { kind: "Default", properties: { expression: { _tag: "NumericLiteral", value: "5" } } },
  });
  // A second default replaces the first; dropping the last one removes the key.
  const replaced = defaultsOf(
    "ALTER VIEW v ALTER a SET DEFAULT 5;\nALTER VIEW v ALTER b SET DEFAULT 'x';\nALTER VIEW v ALTER a SET DEFAULT 6;",
  ) as Record<string, unknown>;
  assert.deepEqual(Object.keys(replaced).sort(), ["a", "b"]);
  assert.match(JSON.stringify(replaced["a"]), /"value":"6"/);
  assert.equal(
    defaultsOf("ALTER VIEW v ALTER a SET DEFAULT 5;\nALTER VIEW v ALTER COLUMN a DROP DEFAULT;"),
    undefined,
  );
  // DROP DEFAULT of a column without one is no error, as in PostgreSQL.
  assert.equal(view(model("ALTER VIEW v ALTER b DROP DEFAULT;"))?.options, undefined);
});

test("a default of a column the view lacks is UndeclaredColumn", () => {
  assert.equal(refused("ALTER VIEW v ALTER z SET DEFAULT 1;")[0]?.code, "UndeclaredColumn");
  assert.equal(refused("ALTER VIEW v ALTER z DROP DEFAULT;")[0]?.code, "UndeclaredColumn");
});

test("RENAME COLUMN re-keys the defaults and column comments, and readers follow", () => {
  const schema = model(
    [
      "ALTER VIEW v ALTER a SET DEFAULT 5;",
      "COMMENT ON COLUMN v.a IS 'the a';",
      "CREATE VIEW w AS SELECT a FROM v WHERE a > 0;",
      "ALTER VIEW v RENAME COLUMN a TO c;",
    ].join("\n"),
  );
  const renamed = view(schema);
  assert.deepEqual(renamed?.columns, ["c", "b"]);
  assert.deepEqual(
    Object.keys(
      defaultsOf(
        "ALTER VIEW v ALTER a SET DEFAULT 5;\nALTER VIEW v RENAME COLUMN a TO c;",
      ) as object,
    ),
    ["c"],
  );
  assert.deepEqual(renamed?.columnComments, { c: "the a" });
  assert.match(JSON.stringify(view(schema, "w")?.query), /"column":"c"/);
  assert.equal(refused("ALTER VIEW v RENAME a TO b;")[0]?.code, "DuplicateColumn");
  assert.equal(refused("ALTER VIEW v RENAME z TO y;")[0]?.code, "UndeclaredColumn");
});

test("RENAME TO and SET SCHEMA move the view, which its readers keep reading", () => {
  const renamed = model(
    "CREATE VIEW w AS SELECT a FROM v;\nCOMMENT ON VIEW v IS 'c';\nALTER VIEW v RENAME TO v2;",
  );
  assert.deepEqual(
    renamed.views?.map((item) => item.name),
    ["v2", "w"],
  );
  assert.match(JSON.stringify(view(renamed, "w")?.query), /"table":"v2"/);
  assert.equal(view(renamed, "v2")?.comment, "c");
  const moved = model(
    "CREATE SCHEMA s;\nCREATE VIEW w AS SELECT a FROM v;\nALTER VIEW v SET SCHEMA s;",
  );
  assert.equal(view(moved, "v")?.identity.schema, "s");
  assert.match(JSON.stringify(view(moved, "w")?.query), /"schema":"s"/);
  assert.equal(refused("ALTER VIEW v SET SCHEMA nowhere;")[0]?.code, "UndeclaredNamespace");
});

test("a name that is taken refuses RENAME TO and SET SCHEMA", () => {
  const collision = refused("CREATE VIEW w AS SELECT a FROM t;\nALTER VIEW v RENAME TO w;")[0];
  assert.equal(collision?.code, "RelationNameCollision");
  assert.match(collision?.message ?? "", /relation "w" already exists/);
  const moved = refused(
    "CREATE SCHEMA s;\nCREATE TABLE s.v (a integer);\nALTER VIEW v SET SCHEMA s;",
  )[0];
  assert.equal(moved?.code, "RelationNameCollision");
  assert.match(moved?.message ?? "", /relation "v" already exists in schema "s"/);
});

test("SET and RESET change the three options, checked as CREATE VIEW checks them", () => {
  const options = (sql: string) => view(model(sql))?.options;
  assert.deepEqual(options("ALTER VIEW v SET (security_barrier, check_option = local);"), {
    "postgresql:checkOption": "local",
    "postgresql:securityBarrier": true,
  });
  assert.equal(
    options("ALTER VIEW v SET (security_barrier);\nALTER VIEW v SET (security_barrier = false);"),
    undefined,
  );
  assert.deepEqual(
    options(
      "ALTER VIEW v SET (security_barrier, security_invoker);\nALTER VIEW v RESET (security_barrier);",
    ),
    { "postgresql:securityInvoker": true },
  );
  assert.match(
    refused("ALTER VIEW v SET (fillfactor = 10);")[0]?.message ?? "",
    /unrecognized parameter "fillfactor"/,
  );
  assert.match(
    refused("ALTER VIEW v RESET (security_barrier = true);")[0]?.message ?? "",
    /RESET must not include values for parameters/,
  );
  assert.match(
    refused(
      "CREATE VIEW g AS SELECT DISTINCT a FROM t;\nALTER VIEW g SET (check_option = local);",
    )[0]?.message ?? "",
    /WITH CHECK OPTION is supported only on automatically updatable views/,
  );
  // Options that are not view options stay.
  assert.deepEqual(options("ALTER VIEW v OWNER TO alice;\nALTER VIEW v SET (security_barrier);"), {
    "postgresql:owner": "alice",
    "postgresql:securityBarrier": true,
  });
});

test("OWNER TO records a named role and drops it for the role words", () => {
  const options = (sql: string) => view(model(sql))?.options;
  assert.deepEqual(options("ALTER VIEW v OWNER TO alice;"), { "postgresql:owner": "alice" });
  assert.equal(
    options("ALTER VIEW v OWNER TO alice;\nALTER VIEW v OWNER TO CURRENT_USER;"),
    undefined,
  );
});

test("IF EXISTS on a missing view has no effect; other kinds refuse", () => {
  assert.equal(view(model("ALTER VIEW IF EXISTS nope RENAME TO other;"))?.name, "v");
  assert.equal(refused("ALTER VIEW nope RENAME TO other;")[0]?.code, "UndeclaredView");
  const table = refused("ALTER VIEW IF EXISTS t RENAME TO other;")[0];
  assert.equal(table?.code, "WrongObjectKind");
  assert.match(table?.message ?? "", /"t" is not a view/);
  assert.equal(
    refused("CREATE MATERIALIZED VIEW m AS SELECT a FROM t;\nALTER VIEW m RENAME TO n;")[0]?.code,
    "WrongObjectKind",
  );
  assert.equal(refused("DROP VIEW t;")[0]?.code, "WrongObjectKind");
});

test("DROP VIEW drops a list all or none, with IF EXISTS", () => {
  const two = "CREATE VIEW w AS SELECT a FROM t;\n";
  assert.deepEqual(model(`${two}DROP VIEW v, w;`).views ?? [], []);
  assert.deepEqual(
    model(`${two}DROP VIEW IF EXISTS nope, v;`).views?.map((item) => item.name),
    ["w"],
  );
  // All or none: the missing name leaves the first view in place.
  const failed = refused(`${two}DROP VIEW v, nope;`);
  assert.equal(failed[0]?.code, "UndeclaredView");
  // A reader in the list does not block the drop; one outside it does.
  assert.deepEqual(model("CREATE VIEW w AS SELECT a FROM v;\nDROP VIEW v, w;").views ?? [], []);
  assert.equal(
    refused("CREATE VIEW w AS SELECT a FROM v;\nDROP VIEW v;")[0]?.code,
    "DependentObject",
  );
  assert.equal(
    refused("CREATE VIEW w AS SELECT a FROM v;\nDROP VIEW v RESTRICT;")[0]?.code,
    "DependentObject",
  );
});

test("DROP VIEW … CASCADE drops the readers recursively, with triggers and comments", () => {
  const schema = model(
    [
      "CREATE VIEW w AS SELECT a FROM v;",
      "CREATE VIEW x AS SELECT a FROM w;",
      "CREATE VIEW keep AS SELECT a FROM t;",
      "COMMENT ON VIEW x IS 'gone';",
      "COMMENT ON COLUMN w.a IS 'gone';",
      "DROP VIEW v CASCADE;",
    ].join("\n"),
  );
  assert.deepEqual(
    schema.views?.map((item) => item.name),
    ["keep"],
  );
  assert.equal(JSON.stringify(schema).includes("gone"), false);
});

test("DROP MATERIALIZED VIEW takes the same lists", () => {
  const schema = model(
    "CREATE MATERIALIZED VIEW m AS SELECT a FROM t;\nCREATE MATERIALIZED VIEW n AS SELECT a FROM t;\nDROP MATERIALIZED VIEW IF EXISTS m, n, nope;",
  );
  assert.deepEqual(
    schema.views?.map((item) => item.name),
    ["v"],
  );
  assert.equal(
    refused("CREATE MATERIALIZED VIEW m AS SELECT a FROM t;\nDROP MATERIALIZED VIEW v, m;")[0]
      ?.code,
    "WrongObjectKind",
  );
});
