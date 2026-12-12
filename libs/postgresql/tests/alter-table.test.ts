// ALTER TABLE … ADD [CONSTRAINT] of ADR 0019 Decision 3: forms, canonical formatting, statement
// dispatch and the rejection of every other action, each named as the corpus classifier names it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { alterTable, dialect, schema } from "../src/index.ts";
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
      actions: [
        {
          _tag: "AddConstraint",
          constraint: { _tag: "PrimaryKey", columns: ["id"], name: "t_pkey" },
        },
      ],
      only: true,
      schema: "public",
      table: "t",
    },
  );
  assert.deepEqual(roundTrip("ALTER TABLE T ADD UNIQUE (a)", "ALTER TABLE t ADD UNIQUE (a)"), {
    _tag: "AlterTable",
    actions: [{ _tag: "AddConstraint", constraint: { _tag: "Unique", columns: ["a"] } }],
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
  const [withAction] = withKeyword.actions;
  assert.equal(withAction?._tag, "SetDefault");
  assert.equal(withKeyword.only, true);
  assert.equal(withAction?._tag === "SetDefault" && withAction.columnKeyword, true);
  const without = roundTrip(
    "ALTER TABLE t ALTER c SET DEFAULT now()",
    "ALTER TABLE t ALTER c SET DEFAULT now()",
  );
  const [withoutAction] = without.actions;
  assert.equal(withoutAction?._tag === "SetDefault" && withoutAction.columnKeyword, undefined);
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
  failure(statements, "ALTER TABLE t ALTER c SET DEFAULT");
});

test("several actions keep their written order, each in its own source node", () => {
  const value = roundTrip(
    "alter table t add column c int,  drop b ,alter c set default 1, add unique (c)",
    "ALTER TABLE t ADD COLUMN c INTEGER, DROP b, ALTER c SET DEFAULT 1, ADD UNIQUE (c)",
  );
  assert.deepEqual(
    value.actions.map((action) => action._tag),
    ["AddColumn", "DropColumn", "SetDefault", "AddConstraint"],
  );
});

test("a rename is a statement of its own: no comma before or after it, none trailing", () => {
  for (const source of [
    "ALTER TABLE t RENAME a TO b, DROP c",
    "ALTER TABLE t RENAME TO u, DROP c",
    "ALTER TABLE t RENAME CONSTRAINT k TO j, ADD UNIQUE (a)",
    "ALTER TABLE t DROP c, RENAME a TO b",
    "ALTER TABLE t DROP c, RENAME TO u",
    "ALTER TABLE t DROP c, RENAME CONSTRAINT k TO j",
    "ALTER TABLE t DROP c,",
    "ALTER TABLE t DROP c, , DROP d",
    "ALTER TABLE t RENAME a TO b,",
  ]) {
    failure(statements, source);
    failure(documents as unknown as typeof statements, source);
  }
});

test("an unsupported action inside a list is named as when alone", () => {
  unsupported("ALTER TABLE t DROP c, OWNER TO someone", "ALTER TABLE … OWNER TO");
  unsupported(
    "ALTER TABLE t ADD UNIQUE (a), ADD EXCLUDE USING gist (a WITH =)",
    "ALTER TABLE … ADD EXCLUDE",
  );
  unsupported(
    "ALTER TABLE t DROP c, ALTER COLUMN a SET STATISTICS 100",
    "ALTER TABLE … ALTER COLUMN … SET STATISTICS",
  );
});

test("the head reads IF EXISTS, ONLY, ONLY (name) and name *, also for the renames", () => {
  const value = roundTrip(
    "ALTER TABLE IF EXISTS ONLY s.t DROP c",
    "ALTER TABLE IF EXISTS ONLY s.t DROP c",
  );
  assert.equal(value.ifExists, true);
  assert.equal(value.only, true);
  const star = roundTrip("ALTER TABLE t * DROP c", "ALTER TABLE t DROP c");
  assert.equal(star.only, undefined);
  assert.equal(star.ifExists, undefined);
  const parenthesized = roundTrip("ALTER TABLE ONLY (s.t) DROP c", "ALTER TABLE ONLY s.t DROP c");
  assert.equal(parenthesized.only, true);
  roundTrip("ALTER TABLE IF EXISTS t * RENAME b TO c", "ALTER TABLE IF EXISTS t RENAME b TO c");
  roundTrip(
    "ALTER TABLE IF EXISTS ONLY t RENAME COLUMN b TO c",
    "ALTER TABLE IF EXISTS ONLY t RENAME COLUMN b TO c",
  );
  roundTrip("ALTER TABLE t * RENAME CONSTRAINT k TO j", "ALTER TABLE t RENAME CONSTRAINT k TO j");
  roundTrip(
    "ALTER TABLE IF EXISTS ONLY (t) RENAME TO u",
    "ALTER TABLE IF EXISTS ONLY t RENAME TO u",
  );
  failure(statements, "ALTER TABLE ONLY t * DROP c");
  failure(statements, "ALTER TABLE ONLY (t DROP c");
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
    ["ALTER TABLE t ADD EXCLUDE USING gist (a WITH =)", "ALTER TABLE … ADD EXCLUDE"],
    ["ALTER TABLE ONLY s.t ALTER COLUMN a RESTART", "ALTER TABLE … ALTER COLUMN … RESTART"],
    [
      "ALTER TABLE t ALTER COLUMN a SET STATISTICS 100",
      "ALTER TABLE … ALTER COLUMN … SET STATISTICS",
    ],
    ["ALTER TABLE t SET SCHEMA s", "ALTER TABLE … SET SCHEMA"],
    ["ALTER TABLE t SET WITHOUT CLUSTER", "ALTER TABLE … SET WITHOUT"],
    ["ALTER TABLE t CLUSTER ON i", "ALTER TABLE … CLUSTER ON"],
    ["ALTER TABLE t REPLICA IDENTITY FULL", "ALTER TABLE … REPLICA IDENTITY"],
    ["ALTER TABLE t ATTACH PARTITION p FOR VALUES IN (1)", "ALTER TABLE … ATTACH PARTITION"],
    ["ALTER TABLE t ENABLE ROW LEVEL SECURITY", "ALTER TABLE … ENABLE ROW"],
    ["ALTER TABLE t OWNER TO someone", "ALTER TABLE … OWNER TO"],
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
    failure(documents as unknown as typeof statements, "ROLLBACK"),
    /The ROLLBACK statement at 1:1 is not supported yet/,
  );
  assert.match(
    failure(documents as unknown as typeof statements, "CREATE TABLE t (a int);\nDROP ROLE s"),
    /The DROP ROLE statement at 2:1 is not supported yet/,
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
  const bad = { _tag: "AlterTable", actions: [{ _tag: "SetStatistics" }], table: "t" };
  assert.ok(Result.isFailure(run(Effect.result(statements.encode(bad as unknown as AlterTable)))));
  for (const actions of [[], undefined, { _tag: "DropColumn", column: "a" }]) {
    const empty = { _tag: "AlterTable", actions, table: "t" };
    assert.ok(
      Result.isFailure(run(Effect.result(statements.encode(empty as unknown as AlterTable)))),
    );
  }
});

test("the actions of an AlterTable are one wrapped source node each, in written order", () => {
  const { sourceMap, value } = run(
    statements.decodeWithSourceMap("ALTER TABLE ONLY t ADD CONSTRAINT c UNIQUE (a)"),
  );
  assert.equal(value.actions.length, 1);
  const [statement] = sourceMap;
  assert.equal(statement?.kind, "AlterTable");
  const wrapped = statement!.children.filter((child) => child.kind === "AlterTableAction");
  assert.equal(wrapped.length, 1);
  assert.ok(wrapped[0]!.children.some((child) => child.kind === "TableConstraint"));
  assert.ok(wrapped[0]!.start > statement!.children[0]!.start);
  // Several actions are written joined by commas, in the order of the list.
  const joined = run(
    statements.encode({
      _tag: "AlterTable",
      actions: [
        { _tag: "AddConstraint", constraint: { _tag: "Unique", columns: ["a"] } },
        { _tag: "DropColumn", column: "b" },
      ],
      table: "t",
    } as AlterTable),
  );
  assert.equal(joined, "ALTER TABLE t ADD UNIQUE (a), DROP b");
});

const replayModel = (sql: string) =>
  Effect.runSync(Effect.result(dialect.toDatabaseSchema(Effect.runSync(dialect.parse(sql)))));

const columnsOf = (sql: string, table = "t") => {
  const result = replayModel(sql);
  assert.ok(Result.isSuccess(result), sql);
  return result.success.tables
    .find((item) => item.identity.name === table)
    ?.columns.map((column) => column.name);
};

const codes = (sql: string) => {
  const result = replayModel(sql);
  assert.ok(Result.isFailure(result), sql);
  return (
    result.failure as { readonly diagnostics: readonly { readonly code: string }[] }
  ).diagnostics.map((item) => item.code);
};

test("several actions apply in PostgreSQL's pass order, all or none", () => {
  const base = "CREATE TABLE t (a integer, b integer);";
  assert.deepEqual(columnsOf(`${base} ALTER TABLE t DROP COLUMN b, ADD COLUMN b text`), ["a", "b"]);
  assert.deepEqual(columnsOf(`${base} ALTER TABLE t ADD COLUMN c text, DROP COLUMN a`), ["b", "c"]);
});

test("a refused action leaves the structure as the statement found it", () => {
  const base = "CREATE TABLE t (a integer, b integer);";
  // The drop runs first and refuses the added column; nothing of the statement applies.
  assert.deepEqual(codes(`${base} ALTER TABLE t ADD COLUMN c integer, DROP COLUMN c`), [
    "UndeclaredColumn",
  ]);
  assert.deepEqual(codes(`${base} ALTER TABLE t DROP COLUMN b, ADD COLUMN a integer`), [
    "DuplicateColumn",
  ]);
  assert.deepEqual(
    codes(
      `${base} ALTER TABLE t DROP COLUMN b, ADD COLUMN c integer, DROP COLUMN zz; SELECT 1 FROM t WHERE b = 1`,
    ).slice(0, 1),
    ["UndeclaredColumn"],
  );
  const kept = codes(
    `${base} ALTER TABLE t ADD COLUMN c integer, DROP COLUMN zz; ALTER TABLE t ADD COLUMN c integer`,
  );
  assert.ok(!kept.includes("DuplicateColumn"), String(kept));
});

test("IF EXISTS on a missing table has no effect; another kind of relation is still refused", () => {
  assert.deepEqual(
    columnsOf("CREATE TABLE t (a integer); ALTER TABLE IF EXISTS u ADD COLUMN b integer"),
    ["a"],
  );
  assert.deepEqual(codes("CREATE TABLE t (a integer); ALTER TABLE u ADD COLUMN b integer"), [
    "UndeclaredTable",
  ]);
  assert.deepEqual(
    codes(
      "CREATE TABLE t (a integer); CREATE VIEW v AS SELECT a FROM t; ALTER TABLE IF EXISTS v ADD COLUMN b integer",
    ),
    ["AlterTableTargetNotTable"],
  );
  assert.deepEqual(
    columnsOf("CREATE TABLE t (a integer); ALTER TABLE IF EXISTS t * RENAME a TO b"),
    ["b"],
  );
});

test("ALTER TABLE IF EXISTS refuses an external table as it does without IF EXISTS", () => {
  const external = "DECLARE EXTERNAL TABLE ext.t (a integer); ";
  const withoutIfExists = codes(`${external}ALTER TABLE ext.t DROP COLUMN a`);
  assert.deepEqual(codes(`${external}ALTER TABLE IF EXISTS ext.t DROP COLUMN a`), withoutIfExists);
  assert.equal(withoutIfExists.length, 1);
});

test("ADD COLUMN IF NOT EXISTS after a DROP COLUMN of the same name adds the column", () => {
  assert.deepEqual(
    columnsOf(
      "CREATE TABLE t (a integer, b integer); ALTER TABLE t DROP COLUMN b, ADD COLUMN IF NOT EXISTS b text",
    ),
    ["a", "b"],
  );
});

test("ONLY, ONLY (name) and name * name the table", () => {
  for (const head of ["ONLY t", "ONLY (t)", "t *", "IF EXISTS t *"]) {
    assert.deepEqual(
      columnsOf(`CREATE TABLE t (a integer); ALTER TABLE ${head} ADD COLUMN b integer`),
      ["a", "b"],
      head,
    );
  }
  assert.deepEqual(columnsOf("CREATE TABLE t (a integer); ALTER TABLE t * RENAME a TO c"), ["c"]);
});

test("IF [NOT] EXISTS on actions, SET DATA TYPE and RESTRICT round-trip", () => {
  roundTrip(
    "ALTER TABLE t ADD IF NOT EXISTS b integer",
    "ALTER TABLE t ADD IF NOT EXISTS b INTEGER",
  );
  const added = roundTrip(
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS b integer",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS b INTEGER",
  ).actions[0];
  assert.equal(added?._tag, "AddColumn");
  assert.equal((added as { ifNotExists?: true }).ifNotExists, true);
  roundTrip("ALTER TABLE t DROP COLUMN IF EXISTS b", "ALTER TABLE t DROP COLUMN IF EXISTS b");
  roundTrip("ALTER TABLE t DROP IF EXISTS b", "ALTER TABLE t DROP IF EXISTS b");
  roundTrip(
    "ALTER TABLE t DROP CONSTRAINT IF EXISTS c",
    "ALTER TABLE t DROP CONSTRAINT IF EXISTS c",
  );
  roundTrip(
    "ALTER TABLE t ALTER COLUMN a DROP EXPRESSION IF EXISTS, ALTER a DROP IDENTITY IF EXISTS",
    "ALTER TABLE t ALTER COLUMN a DROP EXPRESSION IF EXISTS, ALTER a DROP IDENTITY IF EXISTS",
  );
  // RESTRICT is the default: accepted and not kept.
  roundTrip("ALTER TABLE t DROP COLUMN b RESTRICT", "ALTER TABLE t DROP COLUMN b");
  roundTrip(
    "ALTER TABLE t DROP CONSTRAINT IF EXISTS c RESTRICT, DROP b",
    "ALTER TABLE t DROP CONSTRAINT IF EXISTS c, DROP b",
  );
  // SET DATA TYPE is another spelling of TYPE.
  roundTrip(
    'ALTER TABLE t ALTER COLUMN a SET DATA TYPE text COLLATE "C" USING a::text',
    'ALTER TABLE t ALTER COLUMN a TYPE TEXT COLLATE "C" USING a::TEXT',
  );
  roundTrip("ALTER TABLE t DROP COLUMN b CASCADE", "ALTER TABLE t DROP COLUMN b CASCADE");
  roundTrip("ALTER TABLE t DROP CONSTRAINT c CASCADE", "ALTER TABLE t DROP CONSTRAINT c CASCADE");
});

test("IF EXISTS skips of columns and constraints have no effect and no diagnostic", () => {
  const base = "CREATE TABLE t (a integer, b integer);";
  assert.deepEqual(columnsOf(`${base} ALTER TABLE t DROP COLUMN IF EXISTS zz`), ["a", "b"]);
  assert.deepEqual(columnsOf(`${base} ALTER TABLE t DROP COLUMN IF EXISTS b`), ["a"]);
  assert.deepEqual(columnsOf(`${base} ALTER TABLE t DROP CONSTRAINT IF EXISTS zz`), ["a", "b"]);
  assert.deepEqual(
    columnsOf(
      `${base} ALTER TABLE t DROP CONSTRAINT IF EXISTS zz RESTRICT, DROP COLUMN IF EXISTS zz, DROP COLUMN b`,
    ),
    ["a"],
  );
  assert.deepEqual(
    columnsOf(
      `${base} ALTER TABLE t ALTER b DROP EXPRESSION IF EXISTS, ALTER b DROP IDENTITY IF EXISTS`,
    ),
    ["a", "b"],
  );
  // A missing column or a virtual generated column is still refused.
  assert.deepEqual(codes(`${base} ALTER TABLE t ALTER zz DROP IDENTITY IF EXISTS`), [
    "UndeclaredColumn",
  ]);
  assert.deepEqual(codes(`${base} ALTER TABLE t DROP CONSTRAINT zz`), ["UndeclaredConstraint"]);
  // All or none: the skipped action is a no-op, the others still apply or refuse together.
  assert.deepEqual(codes(`${base} ALTER TABLE t DROP COLUMN IF EXISTS zz, DROP COLUMN yy`), [
    "UndeclaredColumn",
  ]);
});

test("ADD COLUMN IF NOT EXISTS: an equal column has no effect, a different one is IgnoredIfNotExists", () => {
  const base = "CREATE TABLE t (a integer, b text NOT NULL DEFAULT 'x');";
  assert.deepEqual(
    columnsOf(`${base} ALTER TABLE t ADD COLUMN IF NOT EXISTS b text NOT NULL DEFAULT 'x'`),
    ["a", "b"],
  );
  assert.deepEqual(columnsOf(`${base} ALTER TABLE t ADD COLUMN IF NOT EXISTS c integer`), [
    "a",
    "b",
    "c",
  ]);
  assert.deepEqual(codes(`${base} ALTER TABLE t ADD COLUMN IF NOT EXISTS b integer`), [
    "IgnoredIfNotExists",
  ]);
  const result = replayModel(`${base} ALTER TABLE t ADD COLUMN IF NOT EXISTS a text`);
  assert.ok(Result.isFailure(result));
  assert.match(
    JSON.stringify(result.failure),
    /ALTER TABLE public\.t ADD COLUMN IF NOT EXISTS a differs from the existing column and would be skipped/,
  );
  // All or none: the other action does not apply either.
  assert.deepEqual(
    codes(
      `${base} ALTER TABLE t ADD COLUMN d integer, ADD COLUMN IF NOT EXISTS a text; ALTER TABLE t ADD COLUMN d integer`,
    ).includes("DuplicateColumn"),
    false,
  );
});
