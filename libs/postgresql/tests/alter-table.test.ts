// ALTER TABLE … ADD [CONSTRAINT] of ADR 0019 Decision 3: forms, canonical formatting, statement
// dispatch and the rejection of every other action, each named as the corpus classifier names it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { alterTable, schema } from "../src/index.ts";
import type { AlterTable } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const statements = document(alterTable, trivia);
const documents = document(schema, trivia);

const roundTrip = (source: string, expected: string): AlterTable => {
  const value = run(statements.decode(source));
  const rendered = run(statements.encode(value));
  assert.equal(rendered, expected, source);
  assert.deepEqual(run(statements.decode(rendered)), value, source);
  assert.equal(run(statements.encode(JSON.parse(JSON.stringify(value)) as AlterTable)), rendered);
  return value;
};

const failure = (codec: typeof statements, source: string): string => {
  const result = run(Effect.result(codec.decode(source)));
  assert.ok(Result.isFailure(result), `${source} should be rejected`);
  return String(result.failure);
};

/** `source` is rejected, through the schema document too, naming `what` as not supported. */
const unsupported = (source: string, what: string) => {
  for (const codec of [statements, documents]) {
    const message = failure(codec as unknown as typeof statements, source);
    assert.ok(message.includes(`(${what} is not supported)`), `${source}: ${message}`);
  }
};

test("ALTER TABLE … ADD CONSTRAINT keeps ONLY, qualification and the constraint name as written", () => {
  assert.deepEqual(
    roundTrip(
      "alter table only public.t add constraint t_pkey primary key (id)",
      "ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey PRIMARY KEY (id)",
    ),
    {
      _tag: "AlterTable",
      action: {
        _tag: "AddConstraint",
        constraint: { _tag: "PrimaryKey", columns: ["id"], name: "t_pkey" },
      },
      only: true,
      schema: "public",
      table: "t",
    },
  );
  assert.deepEqual(roundTrip("ALTER TABLE T ADD UNIQUE (a)", "ALTER TABLE t ADD UNIQUE (a)"), {
    _tag: "AlterTable",
    action: { _tag: "AddConstraint", constraint: { _tag: "Unique", columns: ["a"] } },
    table: "t",
  });
  roundTrip(
    `ALTER TABLE  "App"."T"  ADD  PRIMARY KEY ( a , b )  DEFERRABLE`,
    `ALTER TABLE "App"."T" ADD PRIMARY KEY (a, b) DEFERRABLE`,
  );
  roundTrip("ALTER TABLE t ADD CHECK (a > 0)", "ALTER TABLE t ADD CHECK (a > 0)");
  roundTrip(
    "ALTER TABLE ONLY t ADD CONSTRAINT c CHECK (a > 0 AND b IS NOT NULL)",
    "ALTER TABLE ONLY t ADD CONSTRAINT c CHECK (a > 0 AND b IS NOT NULL)",
  );
  roundTrip(
    "ALTER TABLE ONLY a.t ADD CONSTRAINT f FOREIGN KEY (x, y) REFERENCES b.u (p, q) MATCH FULL ON DELETE CASCADE ON UPDATE SET NULL DEFERRABLE INITIALLY DEFERRED",
    "ALTER TABLE ONLY a.t ADD CONSTRAINT f FOREIGN KEY (x, y) REFERENCES b.u (p, q) MATCH FULL ON DELETE CASCADE ON UPDATE SET NULL DEFERRABLE INITIALLY DEFERRED",
  );
  roundTrip(
    "ALTER TABLE t ADD FOREIGN KEY (x) REFERENCES u",
    "ALTER TABLE t ADD FOREIGN KEY (x) REFERENCES u",
  );
  roundTrip(
    "ALTER TABLE t ADD UNIQUE NULLS NOT DISTINCT (x)",
    "ALTER TABLE t ADD UNIQUE NULLS NOT DISTINCT (x)",
  );
});

test("ALTER COLUMN … SET DEFAULT keeps ONLY and the COLUMN word, and reads a full expression", () => {
  const withKeyword = roundTrip(
    "alter table only public.t alter column c set default 0",
    "ALTER TABLE ONLY public.t ALTER COLUMN c SET DEFAULT 0",
  );
  assert.equal(withKeyword.action._tag, "SetDefault");
  assert.equal(withKeyword.only, true);
  assert.equal(withKeyword.action._tag === "SetDefault" && withKeyword.action.columnKeyword, true);
  const without = roundTrip(
    "ALTER TABLE t ALTER c SET DEFAULT now()",
    "ALTER TABLE t ALTER c SET DEFAULT now()",
  );
  assert.equal(without.action._tag === "SetDefault" && without.action.columnKeyword, undefined);
  roundTrip("ALTER TABLE t ALTER c SET DEFAULT a = b", "ALTER TABLE t ALTER c SET DEFAULT a = b");
  roundTrip(
    "ALTER TABLE t ALTER c SET DEFAULT a AND b IS NULL",
    "ALTER TABLE t ALTER c SET DEFAULT a AND b IS NULL",
  );
  roundTrip(
    'ALTER TABLE t ALTER "C" SET DEFAULT 1 NOT IN (2)',
    'ALTER TABLE t ALTER "C" SET DEFAULT 1 NOT IN (2)',
  );
});

test("SET DEFAULT rejects subqueries, a second action and a missing expression", () => {
  const message = failure(statements, "ALTER TABLE t ALTER c SET DEFAULT (SELECT 1)");
  assert.ok(message.includes("DEFAULT expressions"), message);
  unsupported(
    "ALTER TABLE t ALTER c SET DEFAULT 1, ADD UNIQUE (a)",
    "multiple ALTER TABLE actions",
  );
  unsupported("ALTER TABLE IF EXISTS t ALTER c SET DEFAULT 1", "ALTER TABLE IF EXISTS");
  failure(statements, "ALTER TABLE t ALTER c SET DEFAULT");
});

test("a schema document dispatches ALTER TABLE and keeps statement order", () => {
  const source = "CREATE TABLE t (a int);\nALTER TABLE ONLY t ADD PRIMARY KEY (a);";
  const value = run(documents.decode(source));
  assert.deepEqual(
    value.map((statement) => statement._tag),
    ["CreateTable", "AlterTable"],
  );
  const formatted = run(documents.encode(value));
  assert.equal(
    formatted,
    "CREATE TABLE t (\n  a INTEGER\n);\nALTER TABLE ONLY t ADD PRIMARY KEY (a);",
  );
  assert.equal(run(documents.encode(run(documents.decode(formatted)))), formatted);
});

test("every other action, form and statement is a committed error that names it", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["ALTER TABLE t ADD COLUMN c int", "ALTER TABLE … ADD COLUMN"],
    ["ALTER TABLE t ADD c int", "ALTER TABLE … ADD COLUMN"],
    ["ALTER TABLE t ADD IF NOT EXISTS c int", "ALTER TABLE … ADD COLUMN"],
    ["ALTER TABLE t ADD EXCLUDE USING gist (a WITH =)", "ALTER TABLE … ADD EXCLUDE"],
    ["ALTER TABLE t DROP COLUMN c", "ALTER TABLE … DROP COLUMN"],
    ["ALTER TABLE t DROP CONSTRAINT c", "ALTER TABLE … DROP CONSTRAINT"],
    ["ALTER TABLE t RENAME COLUMN a TO b", "ALTER TABLE … RENAME COLUMN"],
    ["ALTER TABLE t RENAME TO u", "ALTER TABLE … RENAME TO"],
    [
      "ALTER TABLE ONLY s.t ALTER COLUMN a DROP DEFAULT",
      "ALTER TABLE … ALTER COLUMN … DROP DEFAULT",
    ],
    ["ALTER TABLE t ALTER COLUMN a SET NOT NULL", "ALTER TABLE … ALTER COLUMN … SET NOT NULL"],
    ["ALTER TABLE t ALTER COLUMN a DROP NOT NULL", "ALTER TABLE … ALTER COLUMN … DROP NOT NULL"],
    ["ALTER TABLE t ALTER COLUMN a TYPE varchar(10)", "ALTER TABLE … ALTER COLUMN … TYPE"],
    [
      "ALTER TABLE t ALTER COLUMN a SET DATA TYPE text",
      "ALTER TABLE … ALTER COLUMN … SET DATA TYPE",
    ],
    [
      "ALTER TABLE t ALTER COLUMN a SET STATISTICS 100",
      "ALTER TABLE … ALTER COLUMN … SET STATISTICS",
    ],
    ["ALTER TABLE t SET SCHEMA s", "ALTER TABLE … SET SCHEMA"],
    ["ALTER TABLE t SET (fillfactor = 70)", "ALTER TABLE … SET"],
    ["ALTER TABLE t ATTACH PARTITION p FOR VALUES IN (1)", "ALTER TABLE … ATTACH PARTITION"],
    ["ALTER TABLE t ENABLE ROW LEVEL SECURITY", "ALTER TABLE … ENABLE ROW"],
    ["ALTER TABLE t OWNER TO someone", "ALTER TABLE … OWNER TO"],
    ["ALTER TABLE IF EXISTS t ADD PRIMARY KEY (a)", "ALTER TABLE IF EXISTS"],
    ["ALTER TABLE t * ADD PRIMARY KEY (a)", "ALTER TABLE … *"],
    ["ALTER TABLE ONLY t * ADD PRIMARY KEY (a)", "ALTER TABLE … *"],
    ["ALTER TABLE t ADD PRIMARY KEY (a), ADD UNIQUE (b)", "multiple ALTER TABLE actions"],
    ["ALTER TABLE t ADD UNIQUE (a), DROP COLUMN b", "multiple ALTER TABLE actions"],
    ["ALTER TABLE t ADD CONSTRAINT c UNIQUE USING INDEX i", "USING INDEX"],
    ["ALTER TABLE t ADD PRIMARY KEY USING INDEX i", "USING INDEX"],
    ["ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID", "NOT VALID"],
    ["ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES u NOT VALID", "NOT VALID"],
    ["ALTER TABLE t ADD CONSTRAINT c FOREIGN KEY (a) REFERENCES u (b) NOT VALID", "NOT VALID"],
    ["ALTER TABLE t ADD UNIQUE (a) NOT VALID", "NOT VALID"],
  ];
  for (const [source, what] of cases) {
    unsupported(source, what);
  }
});

test("other ALTER and leading verbs keep their generic messages", () => {
  for (const source of [
    "ALTER INDEX i OWNED BY t.c",
    "ALTER INDEX i RENAME TO j",
    "ALTER VIEW v RENAME TO w",
    "ALTER FOREIGN TABLE t ADD CONSTRAINT c CHECK (a > 0)",
    "ALTER DOMAIN x DROP NOT NULL",
  ]) {
    assert.match(
      failure(documents as unknown as typeof statements, source),
      /\(other statements are not supported\)/,
      source,
    );
  }
  assert.match(
    failure(documents as unknown as typeof statements, "DROP TABLE t"),
    /CREATE or ALTER/,
  );
  assert.match(
    failure(documents as unknown as typeof statements, "CREATE DOMAIN x AS text"),
    /INDEX, SCHEMA, SEQUENCE, TABLE, TRIGGER, TYPE or VIEW \(other statements are not supported\)/,
  );
  // A table named like a keyword still dispatches on the leading words only.
  assert.ok(
    Result.isFailure(Effect.runSync(Effect.result(statements.decode("CREATE TABLE t (a int)")))),
  );
});

test("an AlterTable without a supported action fails to encode", () => {
  const bad = { _tag: "AlterTable", action: { _tag: "DropColumn" }, table: "t" };
  assert.ok(Result.isFailure(run(Effect.result(statements.encode(bad as unknown as AlterTable)))));
});
