// Partitioned tables (ADR 0056 Decisions 5.1, 5.7, 5.9 and 6.4, PGT-08-2): `PARTITION BY` parses and
// prints canonically, replays with PostgreSQL's checks of the key, its constraints and the properties
// a partitioned table cannot have, is written back and generated, and `generate` refuses a change of
// strategy or key. `tests/native/partitioned-tables.ts` compares the same forms with PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import {
  dialect,
  encodeMigration,
  fromDatabaseSchema,
  languageService,
  lowerMigration,
  schema,
} from "../src/index.ts";
import type { CreateTable, CreateTemporaryTable } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { refusals } from "./fixtures/partitioned-cases.ts";
import { modelOf, upMigration } from "./workflow.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const modelFor = (sql: string): DatabaseSchema => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${Result.isFailure(result) ? JSON.stringify(result.failure) : ""}`,
  );
  return result.success;
};

const tableOf = (sql: string, name: string): DatabaseTable => {
  const found = modelFor(sql).tables.find((item) => item.name === name);
  assert.ok(found, `${name} in ${sql}`);
  return found;
};

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  const { diagnostics: found } = result.failure as {
    diagnostics?: readonly { code: string; message: string }[];
  };
  assert.ok(found, `${sql} does not parse: ${JSON.stringify(result.failure)}`);
  return found.map(({ code, message }) => `${code}: ${message}`);
};

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(
    printed
      .trim()
      .replace(/;$/, "")
      .replaceAll(/\n\s*/g, " ")
      .replaceAll("( ", "(")
      .replaceAll(" )", ")"),
    expected,
  );
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
  return value[0];
};

const parseFails = (sql: string) =>
  Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(sql))));

const cols = "(a INTEGER, b TEXT, c INTEGER, d INTEGER)";

test("the six forms of PARTITION BY parse and print", () => {
  roundTrip(`CREATE TABLE t ${cols} PARTITION BY RANGE (a)`);
  roundTrip(`CREATE TABLE t ${cols} PARTITION BY LIST (a)`);
  roundTrip(`CREATE TABLE t ${cols} PARTITION BY HASH (a, c)`);
  roundTrip(`CREATE TABLE t ${cols} PARTITION BY RANGE ((a + 1), lower(b))`);
  roundTrip(`CREATE TABLE t ${cols} PARTITION BY RANGE (b COLLATE "C")`);
  roundTrip(`CREATE TABLE t ${cols} PARTITION BY HASH (b text_ops)`);
  roundTrip(`CREATE TABLE t ${cols} PARTITION BY LIST (b COLLATE "C" text_pattern_ops)`);
  roundTrip(`CREATE TABLE t () PARTITION BY range (a)`, "CREATE TABLE t () PARTITION BY RANGE (a)");
  const created = roundTrip(
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a, (c + 1), b COLLATE "C" text_pattern_ops)`,
  ) as CreateTable;
  assert.equal(created.partitionBy?.strategy, "range");
  assert.deepEqual(
    created.partitionBy?.key.map((element) => [
      element.expression._tag,
      element.collation,
      element.opclass?.name,
    ]),
    [
      ["ColumnReference", undefined, undefined],
      ["BinaryExpression", undefined, undefined],
      ["ColumnReference", "C", "text_pattern_ops"],
    ],
  );
});

test("PARTITION BY follows INHERITS and comes before USING, WITH, ON COMMIT and TABLESPACE", () => {
  const written = roundTrip(
    `CREATE UNLOGGED TABLE t ${cols} INHERITS (p) PARTITION BY RANGE (a) USING heap WITH (fillfactor = 70) TABLESPACE x`,
  ) as CreateTable;
  assert.equal(written.partitionBy?.strategy, "range");
  const temporary = roundTrip(
    `CREATE TEMPORARY TABLE t ${cols} PARTITION BY LIST (a) ON COMMIT DROP`,
  ) as CreateTemporaryTable;
  assert.equal(temporary.table.partitionBy?.strategy, "list");
  assert.equal(temporary.onCommit, "DROP");
  assert.equal(
    "partitionBy" in (Effect.runSync(documentCodec.decode("CREATE TABLE t ()"))[0] as object),
    false,
  );
});

test("a partition key takes no order, nulls option, parameters, strategy or position other than PostgreSQL's", () => {
  for (const sql of [
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a ASC)`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a NULLS FIRST)`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a int4_ops (x = 1))`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE ()`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a,)`,
    `CREATE TABLE t ${cols} PARTITION BY (a)`,
    `CREATE TABLE t ${cols} PARTITION BY SPLIT (a)`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE a`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a + 1)`,
    `CREATE TABLE t ${cols} USING heap PARTITION BY RANGE (a)`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a) INHERITS (p)`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a) PARTITION BY LIST (a)`,
  ]) {
    assert.ok(parseFails(sql), sql);
  }
});

test("the model holds the strategy and the key in postgresql:partitionBy", () => {
  const key = (sql: string) => tableOf(sql, "t").options?.["postgresql:partitionBy"];
  const text = (name: string) => ({
    expression: { _tag: "ColumnReference", column: name },
  });
  assert.deepEqual(key(`CREATE TABLE t ${cols} PARTITION BY RANGE (a)`), {
    key: [text("a")],
    strategy: "range",
  });
  assert.deepEqual(key(`CREATE TABLE t ${cols} PARTITION BY HASH (a, c)`), {
    key: [text("a"), text("c")],
    strategy: "hash",
  });
  // The class and collation that are the element's own are not kept.
  assert.deepEqual(key(`CREATE TABLE t ${cols} PARTITION BY LIST (b text_ops)`), {
    key: [text("b")],
    strategy: "list",
  });
  assert.deepEqual(key(`CREATE TABLE t ${cols} PARTITION BY LIST (b COLLATE "default")`), {
    key: [text("b")],
    strategy: "list",
  });
  assert.deepEqual(
    key(`CREATE TABLE t (a integer, b text COLLATE "C") PARTITION BY LIST (b COLLATE "C")`),
    { key: [text("b")], strategy: "list" },
  );
  assert.deepEqual(key(`CREATE TABLE t ${cols} PARTITION BY LIST (b COLLATE "C")`), {
    key: [{ ...text("b"), collation: "C" }],
    strategy: "list",
  });
  assert.deepEqual(key(`CREATE TABLE t ${cols} PARTITION BY HASH (b text_pattern_ops)`), {
    key: [{ ...text("b"), opclass: "text_pattern_ops" }],
    strategy: "hash",
  });
  assert.equal(
    tableOf(`CREATE TABLE t ${cols}`, "t").options?.["postgresql:partitionBy"],
    undefined,
  );
  // A partitioned table is a temporary entry too, and keeps its key.
  assert.deepEqual(
    modelFor(`CREATE TEMPORARY TABLE t ${cols} PARTITION BY LIST (a)`).tables.length,
    0,
  );
});

test("the key reads the columns of the table, also when a column is renamed", () => {
  const renamed = tableOf(
    `CREATE TABLE t (a integer, b integer) PARTITION BY RANGE (a, (b + 1)); ALTER TABLE t RENAME COLUMN a TO x; ALTER TABLE t RENAME COLUMN b TO y`,
    "t",
  );
  const written = JSON.stringify(renamed.options?.["postgresql:partitionBy"]);
  assert.ok(written.includes('"column":"x"') && written.includes('"column":"y"'), written);
  assert.ok(!written.includes('"column":"a"') && !written.includes('"column":"b"'), written);
});

test("replay refuses what PostgreSQL 18 refuses, with its message", () => {
  for (const [name, sql, expected] of refusals) {
    const [, code, message] = /^(\w+): .*?\bpublic\.t[^:]*: (.*)$/.exec(expected)!;
    const found = diagnostics(sql);
    assert.ok(
      found.some((item) => item.startsWith(`${code}: `) && item.endsWith(`: ${message}`)),
      `${name}: ${found.join(" | ")} is not ${expected}`,
    );
  }
});

test("replay refuses a declared function that is not IMMUTABLE, as it does in an index (stricter than PostgreSQL, which inlines a simple one)", () => {
  assert.deepEqual(
    diagnostics(
      `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql STABLE AS 'SELECT $1'; CREATE TABLE t ${cols} PARTITION BY RANGE ((public.f(a)))`,
    ),
    [
      "IncompatibleChange: Call to public.f with 1 argument in the partition key of table public.t: functions in partition key expression must be marked IMMUTABLE",
    ],
  );
  modelFor(
    `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT $1'; CREATE TABLE t ${cols} PARTITION BY RANGE ((public.f(a)))`,
  );
});

test("replay accepts what PostgreSQL 18 accepts on a partitioned table", () => {
  for (const sql of [
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a) USING heap`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a) WITH (toast.autovacuum_enabled = false)`,
    `CREATE TABLE t (a integer, b integer, PRIMARY KEY (a, b)) PARTITION BY RANGE (a)`,
    `CREATE TABLE t (a integer, b integer, UNIQUE (b, a) DEFERRABLE) PARTITION BY HASH (a)`,
    `CREATE TABLE t (a integer, b integer, EXCLUDE (a WITH =, b WITH =)) PARTITION BY RANGE (a)`,
    `CREATE TABLE t (a integer, b integer, PRIMARY KEY (a, b)) PARTITION BY RANGE ((a), b)`,
    `CREATE TABLE t (a text COLLATE "C", UNIQUE (a)) PARTITION BY RANGE (a COLLATE "C")`,
    `CREATE TABLE t (a text, UNIQUE (a)) PARTITION BY RANGE (a text_pattern_ops)`,
    `CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY) PARTITION BY RANGE (a)`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t SET ACCESS METHOD heap`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t REPLICA IDENTITY FULL`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t ENABLE ROW LEVEL SECURITY`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t SET TABLESPACE pg_default`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t SET (toast.autovacuum_enabled = false)`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t RESET (fillfactor)`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t ALTER COLUMN b TYPE varchar; ALTER TABLE t DROP COLUMN d`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a); ALTER TABLE t ADD PRIMARY KEY (a, b)`,
    `CREATE TEMPORARY TABLE t ${cols} PARTITION BY RANGE (a) ON COMMIT DROP`,
  ]) {
    modelFor(sql);
  }
  // Toast parameters have no effect on a table that has no toast table.
  const toast = tableOf(
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a) WITH (toast.autovacuum_enabled = false); ALTER TABLE t SET (toast.vacuum_truncate = false)`,
    "t",
  );
  assert.equal(toast.options?.["postgresql:parameters"], undefined);
});

test("a table that LIKE copies from a partitioned table is a plain table with no key", () => {
  const copy = tableOf(
    `CREATE TABLE s (a integer, b integer, PRIMARY KEY (a, b)) PARTITION BY RANGE (a); CREATE TABLE t (LIKE s INCLUDING ALL)`,
    "t",
  );
  assert.equal(copy.options?.["postgresql:partitionBy"], undefined);
  assert.deepEqual(
    copy.columns.map((column) => column.name),
    ["a", "b"],
  );
  assert.deepEqual(
    diagnostics(
      `CREATE TABLE s (a integer, b integer, PRIMARY KEY (a, b)); CREATE TABLE t (LIKE s INCLUDING INDEXES) PARTITION BY RANGE (c)`,
    )[0]?.split(":")[0],
    "UndeclaredColumn",
  );
  assert.ok(
    diagnostics(
      `CREATE TABLE s (a integer, b integer, PRIMARY KEY (a, b)); CREATE TABLE t (LIKE s INCLUDING INDEXES, c integer) PARTITION BY RANGE (c)`,
    )[0]?.endsWith("unique constraint on partitioned table must include all partitioning columns"),
  );
});

test("fromDatabaseSchema writes the partition key back, and replaying it gives the same model", async () => {
  for (const sql of [
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a, (c + 1))`,
    `CREATE TABLE t (a integer, b text COLLATE "C") PARTITION BY LIST (b)`,
    `CREATE TABLE t ${cols} PARTITION BY LIST (b COLLATE "C" text_pattern_ops)`,
    `CREATE TABLE t (a integer, b integer, PRIMARY KEY (a, b)) PARTITION BY HASH (a, b) USING heap`,
    `CREATE TABLE t ${cols} PARTITION BY RANGE ((lower(b)))`,
  ]) {
    const model = modelFor(sql);
    const written = await Effect.runPromise(
      Effect.flatMap(
        fromDatabaseSchema(JSON.parse(JSON.stringify(model)) as DatabaseSchema),
        documentCodec.encode,
      ),
    );
    assert.ok(written.includes("PARTITION BY"), written);
    assert.deepEqual(modelFor(written), model, `${sql}\n${written}`);
  }
});

const generated = (beforeSql: string, afterSql: string) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  return Effect.runSync(Effect.result(lowerMigration(upMigration(before, after), before, after)));
};

test("generate writes a new partitioned table with its key in CREATE TABLE", () => {
  const result = generated(
    "CREATE TABLE o (a integer)",
    `CREATE TABLE o (a integer);\nCREATE TABLE t (a integer NOT NULL, b text, PRIMARY KEY (a)) PARTITION BY RANGE (a)`,
  );
  assert.ok(Result.isSuccess(result));
  const text = Effect.runSync(encodeMigration(result.success));
  assert.ok(text.includes("PARTITION BY RANGE (a);"), text);
  assert.ok(text.indexOf("PARTITION BY RANGE (a)") > text.indexOf("PRIMARY KEY"), text);
});

test("generate refuses a change of strategy or key, or a table that becomes partitioned or stops being", () => {
  const base = "CREATE TABLE t (a integer, b integer)";
  for (const [before, after, expected] of [
    [
      `${base} PARTITION BY RANGE (a)`,
      `${base} PARTITION BY LIST (a)`,
      "changes its partition strategy from range to list",
    ],
    [
      `${base} PARTITION BY RANGE (a)`,
      `${base} PARTITION BY RANGE (b)`,
      "changes its partition key",
    ],
    [
      `${base} PARTITION BY RANGE (a)`,
      `${base} PARTITION BY RANGE (a, b)`,
      "changes its partition key",
    ],
    [base, `${base} PARTITION BY RANGE (a)`, "becomes partitioned"],
    [`${base} PARTITION BY RANGE (a)`, base, "stops being partitioned"],
  ] as const) {
    const result = generated(before, after);
    assert.ok(Result.isFailure(result), `${before} → ${after}`);
    const found = JSON.stringify(result.failure);
    assert.ok(found.includes("UnsupportedTableOption"), found);
    assert.ok(
      found.includes(`Table public.t ${expected} (property postgresql:partitionBy)`),
      found,
    );
  }
  assert.ok(
    Result.isSuccess(generated(`${base} PARTITION BY RANGE (a)`, `${base} PARTITION BY RANGE (a)`)),
  );
});

test("the language service resolves and completes the columns of the key", () => {
  const source = "CREATE TABLE t (alpha int, beta int) PARTITION BY RANGE (alpha, (beta + 1));";
  const analysis = languageService.analyze(source);
  const uses = analysis.references
    .concat(analysis.occurrences ?? [])
    .filter((item) => ["alpha", "beta"].includes(source.slice(item.start, item.end)))
    .map((item) => source.slice(item.start, item.end));
  assert.ok(uses.includes("alpha"), JSON.stringify(analysis.occurrences));
  const partial = "CREATE TABLE t (alpha int, beta int) PARTITION BY RANGE (al";
  const completion = languageService.complete!(partial, partial.length)!;
  assert.equal(completion.expected, "column");
  assert.equal(completion.scope, JSON.stringify(["public", "t"]));
});
