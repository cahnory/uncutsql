// ADD UNIQUE | PRIMARY KEY USING INDEX (ADR 0056 Decision 10.3, PGT-05): parse and print, the
// constraint the replay gives, its refusals, the costs and the write-back. The native tests check
// the same forms against PostgreSQL (`tests/native/using-index.ts`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { declarationCount, parseWithRoles } from "./declared-roles.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(parseWithRoles(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const modelOf = (sql: string): DatabaseSchema => {
  const result = replay(sql);
  assert.ok(Result.isSuccess(result), `${sql}: ${JSON.stringify(Result.isFailure(result))}`);
  return result.success;
};

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

const written = (sql: string) =>
  Effect.runSync(
    Effect.flatMap(
      fromDatabaseSchema(JSON.parse(JSON.stringify(modelOf(sql)))),
      documentCodec.encode,
    ),
  );

const base = "CREATE TABLE t (a integer, b integer, c text);\n";

const table = (sql: string) => modelOf(base + sql).tables.find((item) => item.name === "t")!;

const roundTrip = (sql: string) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  assert.equal(Effect.runSync(documentCodec.encode(value)).trim().replace(/;$/, ""), sql);
};

test("the forms parse and print", () => {
  roundTrip("ALTER TABLE t ADD UNIQUE USING INDEX i");
  roundTrip("ALTER TABLE t ADD CONSTRAINT k PRIMARY KEY USING INDEX i");
  roundTrip("ALTER TABLE t ADD UNIQUE USING INDEX i DEFERRABLE");
  roundTrip("ALTER TABLE t ADD PRIMARY KEY USING INDEX i NOT DEFERRABLE INITIALLY IMMEDIATE");
  roundTrip("ALTER TABLE t ADD CONSTRAINT k UNIQUE USING INDEX i DEFERRABLE INITIALLY DEFERRED");
  roundTrip("ALTER TABLE t ADD UNIQUE (a), ADD CONSTRAINT k UNIQUE USING INDEX i");
});

test("PostgreSQL's grammar refuses what the parser refuses", () => {
  for (const sql of [
    "ALTER TABLE t ADD UNIQUE USING INDEX",
    "ALTER TABLE t ADD UNIQUE USING INDEX s.i",
    "ALTER TABLE t ADD UNIQUE USING INDEX i INCLUDE (a)",
    "ALTER TABLE t ADD UNIQUE USING INDEX i NOT VALID",
    "ALTER TABLE t ADD UNIQUE USING INDEX i NO INHERIT",
    "ALTER TABLE t ADD UNIQUE USING INDEX i NOT ENFORCED",
    "ALTER TABLE t ADD UNIQUE USING INDEX i NOT DEFERRABLE INITIALLY DEFERRED",
    "ALTER TABLE t ADD UNIQUE NULLS NOT DISTINCT USING INDEX i",
    "ALTER TABLE t ADD CHECK USING INDEX i",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(sql)))), sql);
  }
});

test("the index becomes the constraint, named as the constraint or as the index", () => {
  const renamed = table(
    "CREATE UNIQUE INDEX i ON t (a, b);\nALTER TABLE t ADD CONSTRAINT k UNIQUE USING INDEX i",
  );
  assert.deepEqual(renamed.indexes ?? [], []);
  assert.deepEqual(
    renamed.constraints.map((item) => [item.kind, item.properties]),
    [["Unique", { columns: ["a", "b"], name: "k" }]],
  );
  const kept = table(
    "CREATE UNIQUE INDEX i ON t (a);\nALTER TABLE t ADD PRIMARY KEY USING INDEX i",
  );
  assert.deepEqual(kept.indexes ?? [], []);
  assert.deepEqual(
    kept.constraints.map((item) => [item.kind, item.properties]),
    [["PrimaryKey", { columns: ["a"], name: "i" }]],
  );
});

test("include, parameters, tablespace and nulls move to the constraint; deferrability is recorded", () => {
  const found = table(
    "CREATE UNIQUE INDEX i ON t (a) INCLUDE (b, c) NULLS NOT DISTINCT WITH (fillfactor = 70) TABLESPACE fast;\nALTER TABLE t ADD CONSTRAINT k UNIQUE USING INDEX i INITIALLY DEFERRED",
  );
  assert.deepEqual(found.constraints[0]!.properties, {
    columns: ["a"],
    deferrable: true,
    include: ["b", "c"],
    initially: "DEFERRED",
    name: "k",
    nulls: "NOT DISTINCT",
    parameters: ["fillfactor=70"],
    tablespace: "fast",
  });
});

test("the default sorting written out is accepted", () => {
  const found = table(
    'CREATE UNIQUE INDEX i ON t (a int4_ops ASC NULLS LAST, c COLLATE "default" text_ops);\nALTER TABLE t ADD UNIQUE USING INDEX i',
  );
  assert.deepEqual(found.constraints[0]!.properties["columns"], ["a", "c"]);
});

test("CLUSTER ON and REPLICA IDENTITY follow the renamed index", () => {
  const found = table(
    "ALTER TABLE t ALTER COLUMN a SET NOT NULL;\nCREATE UNIQUE INDEX i ON t (a);\nALTER TABLE t CLUSTER ON i;\nALTER TABLE t REPLICA IDENTITY USING INDEX i;\nALTER TABLE t ADD CONSTRAINT k UNIQUE USING INDEX i",
  );
  assert.equal(found.options["postgresql:clusterOn"], "k");
  assert.deepEqual(found.options["postgresql:replicaIdentity"], { index: "k" });
});

test("the refusals carry PostgreSQL's messages", () => {
  const cases: readonly (readonly [string, string])[] = [
    [
      "CREATE INDEX i ON t (a);\nALTER TABLE t ADD UNIQUE USING INDEX i",
      'IncompatibleChange: ALTER TABLE public.t ADD UNIQUE USING INDEX i: "i" is not a unique index',
    ],
    [
      "CREATE UNIQUE INDEX i ON t (a) WHERE a > 0;\nALTER TABLE t ADD UNIQUE USING INDEX i",
      'IncompatibleChange: ALTER TABLE public.t ADD UNIQUE USING INDEX i: "i" is a partial index',
    ],
    [
      "CREATE UNIQUE INDEX i ON t ((a + 1));\nALTER TABLE t ADD UNIQUE USING INDEX i",
      'IncompatibleChange: ALTER TABLE public.t ADD UNIQUE USING INDEX i: index "i" contains expressions',
    ],
    [
      "CREATE UNIQUE INDEX i ON t (a DESC);\nALTER TABLE t ADD UNIQUE USING INDEX i",
      'IncompatibleChange: ALTER TABLE public.t ADD UNIQUE USING INDEX i: index "i" column number 1 does not have default sorting behavior',
    ],
    [
      "CREATE UNIQUE INDEX i ON t (c text_pattern_ops);\nALTER TABLE t ADD UNIQUE USING INDEX i",
      'IncompatibleChange: ALTER TABLE public.t ADD UNIQUE USING INDEX i: index "i" column number 1 does not have default sorting behavior',
    ],
    [
      "ALTER TABLE t ADD CONSTRAINT k UNIQUE (a);\nALTER TABLE t ADD UNIQUE USING INDEX k",
      'IncompatibleChange: ALTER TABLE public.t ADD UNIQUE USING INDEX k: index "k" is already associated with a constraint',
    ],
    [
      "ALTER TABLE t ADD UNIQUE USING INDEX nope",
      'UndeclaredIndex: ALTER TABLE public.t ADD UNIQUE USING INDEX nope: index "nope" does not exist',
    ],
    [
      "CREATE UNIQUE INDEX i ON t (a);\nCREATE UNIQUE INDEX j ON t (b);\nALTER TABLE t ADD CONSTRAINT j UNIQUE USING INDEX i",
      'RelationNameCollision: ALTER TABLE public.t ADD CONSTRAINT j UNIQUE USING INDEX i: relation "j" already exists',
    ],
    [
      "CREATE UNIQUE INDEX i ON t (a);\nCOMMENT ON INDEX i IS 'x';\nALTER TABLE t ADD UNIQUE USING INDEX i",
      'IncompatibleChange: ALTER TABLE public.t ADD UNIQUE USING INDEX i: index "i" has a comment, which the model cannot keep on the index of a constraint',
    ],
  ];
  for (const [sql, expected] of cases) {
    assert.deepEqual(diagnostics(base + sql), [expected], sql);
  }
});

test("a statement that is refused changes nothing", () => {
  assert.deepEqual(
    diagnostics(
      `${base}CREATE UNIQUE INDEX i ON t (a);\nALTER TABLE t ADD PRIMARY KEY (b), ADD PRIMARY KEY USING INDEX i`,
    ).length,
    1,
  );
});

test("the model is written back as the ordinary constraint", () => {
  const sql = `${base}CREATE UNIQUE INDEX i ON t (a) INCLUDE (b);\nALTER TABLE t ADD CONSTRAINT k PRIMARY KEY USING INDEX i DEFERRABLE`;
  const text = written(sql);
  assert.match(text, /CONSTRAINT k PRIMARY KEY \(a\) INCLUDE \(b\) DEFERRABLE/);
  assert.doesNotMatch(text, /USING INDEX/);
  assert.doesNotMatch(text, /CREATE.*INDEX/);
});

const costsOf = (before: string, sql: string): readonly (readonly string[])[] => {
  const flows = Effect.runSync(
    Effect.flatMap(parseWithRoles(`${before};\n${sql}`), (ast) => dialect.toDataFlow!(ast)),
  );
  const skip =
    Effect.runSync(dialect.parse(before)).length + declarationCount(`${before};\n${sql}`);
  return flows.slice(skip).map((flow) =>
    (flow.costs ?? []).map((item) => {
      const on = "table" in item && item.table ? item.table.name : "";
      return item._tag === "Lock" ? `lock ${item.mode} ${on}` : `${item._tag.toLowerCase()} ${on}`;
    }),
  );
};

test("the index is not built or checked again; a primary key scans for NOT NULL", () => {
  const exclusive = ["lock ACCESS EXCLUSIVE t"];
  assert.deepEqual(
    costsOf(
      "CREATE TABLE t (a integer, b integer NOT NULL, c integer);\nCREATE UNIQUE INDEX i ON t (a);\nCREATE UNIQUE INDEX j ON t (b);\nCREATE UNIQUE INDEX k ON t (c)",
      `ALTER TABLE t ADD UNIQUE USING INDEX i;
       ALTER TABLE t ADD PRIMARY KEY USING INDEX j;
       ALTER TABLE t ALTER COLUMN c SET NOT NULL;
       ALTER TABLE t ADD CONSTRAINT z UNIQUE USING INDEX k`,
    ),
    [exclusive, exclusive, [...exclusive, "scan t"], exclusive],
  );
  assert.deepEqual(
    costsOf(
      "CREATE TABLE t (a integer);\nCREATE UNIQUE INDEX i ON t (a)",
      "ALTER TABLE t ADD PRIMARY KEY USING INDEX i",
    ),
    [[...exclusive, "scan t"]],
  );
});
