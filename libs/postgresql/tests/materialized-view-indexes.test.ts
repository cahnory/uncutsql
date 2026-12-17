// Indexes on materialized views (ADR 0061 Decision 5.2, PGO-05-2): replay keeps them in the view's
// `postgresql:indexes` option as it keeps a table's, `fromDatabaseSchema` writes them after the view,
// and the messages are those of the table path. tests/native/materialized-view-indexes.ts checks
// the catalog and the messages on PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, DatabaseView, SchemaDiffError } from "@uncutsql/core";

import {
  dialect,
  fromDatabaseSchema,
  lowerMigration,
  MigrationPlanError,
  schema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { upMigration } from "./workflow.ts";

const documentCodec = document(schema, trivia);

const base =
  "CREATE TABLE t (a integer, b text, c integer);\nCREATE MATERIALIZED VIEW v AS SELECT a, b, c FROM t;\n";

const model = (sql: string): DatabaseSchema =>
  Effect.runSync(
    Effect.flatMap(dialect.parse(`${base}${sql}`), (ast) => dialect.toDatabaseSchema(ast)),
  );

const diagnostics = (sql: string): readonly { code: string; message: string }[] =>
  (
    Effect.runSync(
      Effect.flip(
        Effect.flatMap(dialect.parse(`${base}${sql}`), (ast) => dialect.toDatabaseSchema(ast)),
      ),
    ) as SchemaDiffError
  ).diagnostics;

const view = (sql: string, name = "v"): DatabaseView =>
  model(sql).views!.find((item) => item.name === name)!;

const indexes = (sql: string) =>
  (view(sql).options?.["postgresql:indexes"] ?? []) as unknown as readonly {
    comment?: string;
    name: string;
    options?: Record<string, unknown>;
    unique: boolean;
  }[];

test("an index on a materialized view is a postgresql:indexes entry of the view", () => {
  const [index] = indexes("CREATE UNIQUE INDEX v_a ON v (a);");
  assert.equal(index!.name, "v_a");
  assert.equal(index!.unique, true);
  assert.equal(view("CREATE INDEX v_a ON v (a);").options?.["postgresql:materialized"], true);
  // The tables hold no index: the index belongs to the view.
  assert.equal(model("CREATE INDEX v_a ON v (a);").tables[0]!.indexes, undefined);
  // A view without an index has no key.
  assert.equal(view("").options?.["postgresql:indexes"], undefined);
});

test("every form of the table path is accepted, in creation order", () => {
  const list = indexes(`
    CREATE INDEX v_b ON v USING hash (b);
    CREATE UNIQUE INDEX v_a ON v (a DESC NULLS LAST, (c + 1)) INCLUDE (b) NULLS NOT DISTINCT WITH (fillfactor = 70) WHERE a > 0;
    CREATE INDEX IF NOT EXISTS v_b ON v USING hash (b);
    CREATE INDEX v_lower ON v (lower(b) text_pattern_ops, b COLLATE "C");
    CREATE INDEX CONCURRENTLY v_c ON v (c);
  `);
  assert.deepEqual(
    list.map((item) => item.name),
    ["v_b", "v_a", "v_lower", "v_c"],
  );
  assert.deepEqual(list[0]!.options, { "postgresql:method": "hash" });
  assert.deepEqual(list[1]!.options, {
    "postgresql:include": ["b"],
    "postgresql:nullsNotDistinct": true,
    "postgresql:parameters": ["fillfactor=70"],
  });
  assert.equal(list[3]!.options?.["postgresql:concurrently"], true);
});

test("an omitted name is the name PostgreSQL derives, from the relations of the schema", () => {
  assert.deepEqual(
    indexes("CREATE INDEX ON v (a); CREATE INDEX ON v (a); CREATE INDEX ON v (a, b);").map(
      (item) => item.name,
    ),
    ["v_a_idx", "v_a_idx1", "v_a_b_idx"],
  );
});

test("the checks and messages are those of an index on a table", () => {
  assert.deepEqual(
    diagnostics("CREATE INDEX v_x ON v (x);").map((item) => item.code),
    ["UndeclaredColumn"],
  );
  assert.equal(
    diagnostics("CREATE INDEX v_x ON v (x);")[0]!.message,
    "Index public.v_x reads column x, which table public.v does not declare",
  );
  assert.deepEqual(
    diagnostics("CREATE INDEX v_a ON v (a) INCLUDE (x);").map((item) => item.code),
    ["UndeclaredColumn"],
  );
  assert.deepEqual(
    diagnostics("CREATE INDEX v_a ON v (a) WITH (nonsense = 1);").map((item) => item.code),
    ["IncompatibleChange"],
  );
  assert.deepEqual(
    diagnostics("CREATE INDEX v_b ON v USING hash (a, b);").map((item) => item.code),
    ["UnsupportedIndexMethodOption"],
  );
  // The index of an unknown relation is still reported as before.
  assert.deepEqual(
    diagnostics("CREATE INDEX w_a ON w (a);").map((item) => item.code),
    ["UndeclaredTable"],
  );
});

test("index names are in the relation name space of the schema", () => {
  const collides = (sql: string) => diagnostics(sql).map((item) => [item.code, item.message]);
  const twice = [["RelationNameCollision", "Relation public.i is declared twice in its schema"]];
  assert.deepEqual(collides("CREATE INDEX i ON v (a); CREATE INDEX i ON v (b);"), twice);
  assert.deepEqual(collides("CREATE INDEX i ON t (a); CREATE INDEX i ON v (b);"), twice);
  assert.deepEqual(collides("CREATE INDEX i ON v (a); CREATE INDEX i ON t (b);"), twice);
  assert.deepEqual(
    collides("CREATE INDEX t ON v (a);").map(([code]) => code),
    ["RelationNameCollision"],
  );
  assert.deepEqual(
    collides("CREATE INDEX v ON v (a);").map(([code]) => code),
    ["RelationNameCollision"],
  );
  assert.deepEqual(collides("CREATE SEQUENCE i; CREATE INDEX i ON v (a);"), twice);
  assert.deepEqual(
    collides("CREATE INDEX i ON v (a); CREATE SEQUENCE i;").map(([c]) => c),
    ["RelationNameCollision"],
  );
  assert.deepEqual(
    collides("CREATE INDEX i ON v (a); CREATE VIEW i AS SELECT 1;").map(([c]) => c),
    ["RelationNameCollision"],
  );
  assert.deepEqual(
    collides("CREATE INDEX i ON v (a); CREATE MATERIALIZED VIEW i AS SELECT 1;").map(([c]) => c),
    ["RelationNameCollision"],
  );
  // IF NOT EXISTS of an equal index is skipped; a different one is reported.
  assert.equal(
    indexes("CREATE INDEX i ON v (a); CREATE INDEX IF NOT EXISTS i ON v (a);").length,
    1,
  );
  assert.deepEqual(
    collides("CREATE INDEX i ON v (a); CREATE INDEX IF NOT EXISTS i ON v (b);").map(([c]) => c),
    ["IgnoredIfNotExists"],
  );
});

test("a view whose columns are not known has no index yet", () => {
  const result = Effect.runSync(
    Effect.flip(
      Effect.flatMap(
        dialect.parse(
          "CREATE MATERIALIZED VIEW w AS SELECT a FROM later; CREATE INDEX w_a ON w (a); CREATE TABLE later (a integer);",
        ),
        (ast) => dialect.toDatabaseSchema(ast),
      ),
    ),
  ) as SchemaDiffError;
  assert.deepEqual(
    result.diagnostics.map((item) => item.code),
    ["NotModelledYet"],
  );
});

test("ALTER INDEX reaches the index of a materialized view", () => {
  const altered = indexes(`
    CREATE INDEX v_a ON v (a);
    CREATE INDEX v_expr ON v ((a + c), b);
    ALTER INDEX v_a SET (fillfactor = 60);
    ALTER INDEX v_a SET TABLESPACE pg_default;
    ALTER INDEX IF EXISTS v_expr ALTER COLUMN 1 SET STATISTICS 500;
    ALTER INDEX IF EXISTS missing SET (fillfactor = 60);
    ALTER INDEX v_expr RENAME TO v_sum;
  `);
  assert.deepEqual(
    altered.map((item) => [item.name, item.options]),
    [
      ["v_a", { "postgresql:parameters": ["fillfactor=60"] }],
      ["v_sum", { "postgresql:statistics": [{ column: 1, target: 500 }] }],
    ],
  );
  const reset = indexes(
    "CREATE INDEX v_a ON v (a) WITH (fillfactor = 60); ALTER INDEX v_a RESET (fillfactor);",
  );
  assert.equal(reset[0]!.options, undefined);
  assert.deepEqual(
    diagnostics("CREATE INDEX v_a ON v (a); ALTER INDEX v_a RENAME TO t;").map((item) => item.code),
    ["RelationNameCollision"],
  );
  assert.deepEqual(
    diagnostics("CREATE INDEX v_a ON v (a); ALTER INDEX v_a ALTER COLUMN 1 SET STATISTICS 5;").map(
      (item) => item.code,
    ),
    ["IncompatibleChange"],
  );
  assert.deepEqual(
    diagnostics("CREATE INDEX v_a ON v (a); ALTER INDEX v_a ATTACH PARTITION v_a;").map(
      (item) => item.code,
    ),
    ["WrongObjectKind"],
  );
});

test("DROP INDEX and COMMENT ON INDEX reach the index of a materialized view", () => {
  const dropped = indexes(
    "CREATE INDEX a ON v (a); CREATE INDEX b ON v (b); CREATE INDEX c ON v (c); DROP INDEX IF EXISTS a, nothing CASCADE; DROP INDEX CONCURRENTLY c;",
  );
  assert.deepEqual(
    dropped.map((item) => item.name),
    ["b"],
  );
  assert.equal(
    view("CREATE INDEX a ON v (a); DROP INDEX a;").options?.["postgresql:indexes"],
    undefined,
  );
  assert.deepEqual(
    indexes("CREATE INDEX a ON v (a); COMMENT ON INDEX a IS 'the index';").map(
      (item) => item.comment,
    ),
    ["the index"],
  );
  // A dropped index leaves no comment behind.
  assert.equal(
    indexes(
      "CREATE INDEX a ON v (a); COMMENT ON INDEX a IS 'x'; DROP INDEX a; CREATE INDEX a ON v (b);",
    )[0]!.comment,
    undefined,
  );
  assert.deepEqual(
    diagnostics("DROP INDEX nothing;").map((item) => item.code),
    ["UndeclaredIndex"],
  );
});

test("DROP MATERIALIZED VIEW drops its indexes with their comments", () => {
  for (const drop of [
    "DROP MATERIALIZED VIEW v",
    "DROP MATERIALIZED VIEW IF EXISTS v CASCADE",
    "DROP TABLE t CASCADE",
  ]) {
    const result = model(
      `CREATE INDEX a ON v (a); COMMENT ON INDEX a IS 'x'; ${drop}; CREATE TABLE a (x integer); CREATE MATERIALIZED VIEW v AS SELECT 1 AS n; CREATE INDEX b ON v (n);`,
    );
    const left = result.views!.find((item) => item.name === "v")!;
    assert.deepEqual(
      ((left.options?.["postgresql:indexes"] ?? []) as unknown as { name: string }[]).map(
        (item) => item.name,
      ),
      ["b"],
      drop,
    );
    assert.equal(left.comment, undefined);
  }
});

test("fromDatabaseSchema writes each index after its view, with its comment, and reads them back", () => {
  const sql = `CREATE INDEX v_b ON v USING hash (b);
CREATE UNIQUE INDEX v_a ON v (a DESC, (c + 1)) INCLUDE (b) WITH (fillfactor = 70) WHERE a > 0;
COMMENT ON INDEX v_a IS 'first';
ALTER INDEX v_b DEPENDS ON EXTENSION plpgsql;
COMMENT ON MATERIALIZED VIEW v IS 'the view';`;
  const original = model(sql);
  const decoded = Effect.runSync(fromDatabaseSchema(JSON.parse(JSON.stringify(original))));
  const text = Effect.runSync(documentCodec.encode(decoded));
  const written = text.split("\n").filter((line) => line !== "");
  const at = (prefix: string) => written.findIndex((line) => line.startsWith(prefix));
  assert.ok(at("CREATE MATERIALIZED VIEW") < at("CREATE INDEX v_b"), text);
  assert.ok(at("CREATE INDEX v_b") < at("CREATE UNIQUE INDEX v_a"), text);
  assert.ok(at("CREATE UNIQUE INDEX v_a") < at("COMMENT ON INDEX"), text);
  const restored = Effect.runSync(dialect.toDatabaseSchema(decoded));
  assert.deepEqual(restored.views, original.views);
  // Written back and read again, the text is stable.
  const again = Effect.runSync(
    fromDatabaseSchema(JSON.parse(JSON.stringify(restored)) as DatabaseSchema),
  );
  assert.equal(Effect.runSync(documentCodec.encode(again)), text);
});

test("a plain view takes no postgresql:indexes", () => {
  const original = model("CREATE VIEW p AS SELECT a FROM t;");
  const plain = original.views!.find((item) => item.name === "p")!;
  const broken: DatabaseSchema = {
    ...original,
    views: original.views!.map((item) =>
      item === plain
        ? {
            ...item,
            options: {
              "postgresql:indexes": [
                { key: "i", name: "i", terms: [], unique: false, where: null },
              ],
            },
          }
        : item,
    ),
  };
  const error = Effect.runSync(Effect.flip(fromDatabaseSchema(broken)));
  assert.match(
    error.message,
    /View public\.p is a plain view and has option postgresql:indexes; only a materialized view has indexes/,
  );
});

test("a malformed postgresql:indexes value is refused", () => {
  const original = model("");
  const broken = (value: unknown): DatabaseSchema => ({
    ...original,
    views: original.views!.map((item) => ({
      ...item,
      options: { ...item.options, "postgresql:indexes": value as never },
    })),
  });
  for (const value of [[], "x", [1]]) {
    const error = Effect.runSync(Effect.flip(fromDatabaseSchema(broken(value))));
    assert.match(
      error.message,
      /has option postgresql:indexes that is not a non-empty list of indexes/,
    );
  }
});

test("a migration over a materialized view with indexes is refused, naming the view", () => {
  const without = model("");
  const indexed = model("CREATE INDEX v_a ON v (a);");
  // Until `generate` writes them (PGO-05-5), the indexes of either side are never dropped silently.
  for (const [before, after] of [
    [without, indexed],
    [indexed, without],
    // Another change of the schema is refused too: a recreated view would lose its indexes.
    [indexed, model("CREATE INDEX v_a ON v (a); CREATE TABLE u (x integer);")],
  ] as const) {
    const result = Effect.runSync(
      Effect.result(lowerMigration(upMigration(before, after), before, after)),
    );
    assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
    assert.deepEqual(
      result.failure.diagnostics.map((item) => [item.code, item.table.name]),
      [["UnsupportedViewOption", "v"]],
    );
    assert.match(result.failure.diagnostics[0]!.message, /Materialized view public\.v has indexes/);
  }
});

test("ALTER INDEX ALL IN TABLESPACE moves the indexes of a materialized view", () => {
  const moved = indexes(`
    CREATE INDEX v_a ON v (a);
    CREATE INDEX v_b ON v (b);
    ALTER INDEX v_a SET TABLESPACE space;
    ALTER INDEX ALL IN TABLESPACE space SET TABLESPACE other;
  `);
  assert.deepEqual(
    moved.map((item) => [item.name, item.options]),
    [
      ["v_a", { "postgresql:tablespace": "other" }],
      ["v_b", undefined],
    ],
  );
});

test("CREATE TABLE … LIKE a materialized view copies its indexes with INCLUDING INDEXES", () => {
  const copied = model(
    "CREATE INDEX v_a ON v (a); CREATE UNIQUE INDEX v_b ON v (b); CREATE TABLE l (LIKE v INCLUDING INDEXES);",
  ).tables.find((item) => item.name === "l")!;
  assert.deepEqual(
    copied.indexes!.map((item) => [item.unique, item.name]),
    [
      [false, "l_a_idx"],
      [true, "l_b_idx"],
    ],
  );
});
