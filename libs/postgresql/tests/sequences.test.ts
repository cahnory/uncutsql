// ADR 0022 Decisions 2 and 4: CREATE SEQUENCE, nextval defaults, regclass casts, the diagnostics
// of both, and the way fromDatabaseSchema writes unowned sequences.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const convert = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));
const diagnostics = (sql: string) => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} maps to a model`);
  return result.failure.diagnostics;
};
const codes = (sql: string) => diagnostics(sql).map((item) => item.code);
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const parseError = (sql: string) => {
  const result = Effect.runSync(Effect.result(schemaDocument.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} parses`);
  return String(result.failure);
};
const definition = (sql: string) => convert(sql).sequences![0]!.definition;
const write = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), schemaDocument.encode),
  );
const defaultOf = (model: DatabaseSchema, table = 0) =>
  model.tables[table]!.columns[0]!.constraints.find((item) => item.kind === "Default")!.properties[
    "expression"
  ];

test("CREATE SEQUENCE options are read in any order and formatted as a fixed point", () => {
  const sql =
    "create sequence if not exists s as int2 cycle cache 5 start 3 maxvalue 100 minvalue -2 increment by 4";
  const once = format(sql);
  assert.equal(
    once,
    "CREATE SEQUENCE IF NOT EXISTS s AS SMALLINT CYCLE CACHE 5 START WITH 3 MAXVALUE 100 MINVALUE -2 INCREMENT BY 4;",
  );
  assert.equal(format(once), once);
  assert.equal(
    format(
      "CREATE SEQUENCE a.s NO MINVALUE NO MAXVALUE NO CYCLE OWNED BY t.c; CREATE SEQUENCE u OWNED BY NONE",
    ),
    "CREATE SEQUENCE a.s NO MINVALUE NO MAXVALUE NO CYCLE OWNED BY t.c;\nCREATE SEQUENCE u OWNED BY NONE;",
  );
  assert.deepEqual(parse("CREATE SEQUENCE s.q OWNED BY a.t.c")[0], {
    _tag: "CreateSequence",
    ifNotExists: false,
    name: "q",
    options: [{ _tag: "OwnedBy", owner: { column: "c", schema: "a", table: "t" } }],
    schema: "s",
  });
});

test("CREATE SEQUENCE rejects the forms outside the subset by name", () => {
  for (const [sql, what] of [
    ["CREATE SEQUENCE s SEQUENCE NAME x", "SEQUENCE NAME"],
    ["CREATE SEQUENCE s RESTART", "RESTART"],
    ["CREATE SEQUENCE s RESTART WITH 3", "RESTART"],
    ["CREATE SEQUENCE s LOGGED", "LOGGED"],
    ["CREATE SEQUENCE s UNLOGGED", "UNLOGGED"],
  ] as const) {
    assert.match(parseError(sql), new RegExp(`${what} is not supported`), sql);
  }
  for (const sql of [
    "CREATE SEQUENCE s INCREMENT 1 INCREMENT BY 2",
    "CREATE SEQUENCE s MINVALUE 1 NO MINVALUE",
    "CREATE SEQUENCE s CYCLE NO CYCLE",
    "CREATE SEQUENCE s AS int AS bigint",
    "CREATE SEQUENCE s OWNED BY NONE OWNED BY t.c",
    "CREATE SEQUENCE s OWNED BY t",
    "CREATE SEQUENCE s OWNED BY a.b.c.d",
    "CREATE SEQUENCE s START",
  ]) {
    assert.ok(parseError(sql), sql);
  }
});

test("a sequence definition always has its type and omits the defaults", () => {
  assert.deepEqual(definition("CREATE SEQUENCE s"), { dataType: "bigint" });
  assert.deepEqual(
    definition(
      "CREATE SEQUENCE s AS int NO MINVALUE NO MAXVALUE NO CYCLE CACHE 1 INCREMENT 1 START 1",
    ),
    { dataType: "integer" },
  );
  assert.deepEqual(definition("CREATE SEQUENCE s AS int4 MAXVALUE 2147483647 MINVALUE 1"), {
    dataType: "integer",
  });
  assert.deepEqual(
    definition("CREATE SEQUENCE s AS smallint INCREMENT -1 MINVALUE -32768 MAXVALUE -1 START -1"),
    {
      dataType: "smallint",
      increment: "-1",
    },
  );
  assert.deepEqual(
    definition(
      "CREATE SEQUENCE s START +010 INCREMENT BY 5 MINVALUE 1 MAXVALUE 1000 CACHE 20 CYCLE",
    ),
    {
      cache: "20",
      cycle: true,
      dataType: "bigint",
      increment: "5",
      maxValue: "1000",
      start: "10",
    },
  );
  // The default start follows the minimum, and descending sequences flip every default.
  assert.deepEqual(definition("CREATE SEQUENCE s MINVALUE 10"), {
    dataType: "bigint",
    minValue: "10",
  });
  assert.deepEqual(definition("CREATE SEQUENCE s INCREMENT -2 MAXVALUE -5 START -5"), {
    dataType: "bigint",
    increment: "-2",
    maxValue: "-5",
  });
});

test("identity columns and sequences with equal parameters give equal property values", () => {
  const model = convert(`CREATE TABLE t (
    a integer GENERATED ALWAYS AS IDENTITY (START WITH 010 INCREMENT BY 5 MINVALUE 2 MAXVALUE 1000 CACHE 20 CYCLE));
    CREATE SEQUENCE s AS integer START WITH 010 INCREMENT BY 5 MINVALUE 2 MAXVALUE 1000 CACHE 20 CYCLE`);
  const identity = model.tables[0]!.columns[0]!.constraints[0]!.properties;
  const { dataType, ...values } = model.sequences![0]!.definition;
  assert.equal(dataType, "integer");
  const { generation, ...fromIdentity } = identity;
  assert.equal(generation, "ALWAYS");
  assert.deepEqual(fromIdentity, values);
  // Defaults written out give the same canonical identity as the sequence's omitted ones.
  const [canonical] = Effect.runSync(
    canonicalDatabaseSchema(
      convert(
        `CREATE TABLE u (a integer GENERATED BY DEFAULT AS IDENTITY (INCREMENT 1 CACHE 1 NO CYCLE START 1))`,
      ),
    ),
  ).tables;
  assert.deepEqual(canonical!.columns[0]!.constraints.at(-1)!.properties, {
    generation: "BY DEFAULT",
  });
});

test("InvalidSequenceOptions names the option PostgreSQL rejects", () => {
  for (const [sql, option] of [
    ["CREATE SEQUENCE s AS numeric", "AS numeric"],
    ["CREATE SEQUENCE s AS text", "AS text"],
    ["CREATE SEQUENCE s AS int[]", "AS integer"],
    ["CREATE SEQUENCE s INCREMENT 0", "INCREMENT"],
    ["CREATE SEQUENCE s MINVALUE 5 MAXVALUE 5", "MINVALUE"],
    ["CREATE SEQUENCE s MINVALUE 9 MAXVALUE 2", "MINVALUE"],
    ["CREATE SEQUENCE s AS smallint MAXVALUE 32768", "MAXVALUE (32768)"],
    ["CREATE SEQUENCE s AS smallint MINVALUE -32769", "MINVALUE (-32769)"],
    ["CREATE SEQUENCE s AS bigint MAXVALUE 9223372036854775808", "MAXVALUE"],
    ["CREATE SEQUENCE s MAXVALUE 10 START 11", "START value (11)"],
    ["CREATE SEQUENCE s MINVALUE 5 START 4", "START value (4)"],
    ["CREATE SEQUENCE s CACHE 0", "CACHE"],
    ["CREATE SEQUENCE s CACHE -3", "CACHE"],
  ] as const) {
    const found = diagnostics(sql);
    assert.deepEqual(
      found.map((item) => item.code),
      ["InvalidSequenceOptions"],
      sql,
    );
    assert.ok(found[0]!.message.includes(option), `${sql}: ${found[0]!.message}`);
    assert.deepEqual(found[0]!.table, { name: "s", schema: "public" });
  }
  // A descending sequence needs a maximum below -1 or a minimum below it.
  assert.deepEqual(codes("CREATE SEQUENCE s INCREMENT -1 MINVALUE 3"), ["InvalidSequenceOptions"]);
});

test("IF NOT EXISTS has no model value; a different second declaration is IgnoredIfNotExists", () => {
  assert.deepEqual(
    convert(
      "CREATE SEQUENCE s; CREATE SEQUENCE IF NOT EXISTS s; CREATE SEQUENCE IF NOT EXISTS public.s AS bigint",
    ).sequences,
    convert("CREATE SEQUENCE s").sequences,
  );
  assert.deepEqual(codes("CREATE SEQUENCE s; CREATE SEQUENCE IF NOT EXISTS s INCREMENT 2"), [
    "IgnoredIfNotExists",
  ]);
  assert.deepEqual(codes("CREATE SEQUENCE s; CREATE SEQUENCE s"), ["RelationNameCollision"]);
});

test("a sequence shares its name space with tables, views and indexes", () => {
  for (const sql of [
    "CREATE TABLE s (a int); CREATE SEQUENCE s",
    "CREATE SEQUENCE s; CREATE TABLE s (a int)",
    "CREATE SEQUENCE s; CREATE VIEW s AS SELECT 1",
    "CREATE TABLE t (a int); CREATE INDEX s ON t (a); CREATE SEQUENCE s",
    "CREATE SEQUENCE s; CREATE TABLE t (a int); CREATE INDEX s ON t (a)",
  ]) {
    assert.deepEqual(codes(sql), ["RelationNameCollision"], sql);
  }
  assert.doesNotThrow(() =>
    convert("CREATE SCHEMA a; CREATE SEQUENCE a.s; CREATE TABLE s (a int)"),
  );
});

test("sequence names are checked for length and namespace", () => {
  assert.deepEqual(codes(`CREATE SEQUENCE ${"n".repeat(64)}`), ["NameTooLong"]);
  assert.deepEqual(codes("CREATE SEQUENCE a.s"), ["UndeclaredNamespace"]);
  assert.deepEqual(convert("CREATE SCHEMA a; CREATE SEQUENCE a.S").sequences![0]!.identity, {
    name: "s",
    schema: "a",
  });
});

test("OWNED BY sets the owner and has diagnostics for what PostgreSQL rejects", () => {
  const owned = convert(
    "CREATE TABLE t (id int); CREATE SEQUENCE s OWNED BY T.ID; CREATE SEQUENCE u OWNED BY NONE",
  );
  assert.deepEqual(owned.sequences![0]!.owner, {
    column: "id",
    table: { name: "t", schema: "public" },
  });
  assert.equal(owned.sequences![1]!.owner, undefined);
  assert.deepEqual(codes("CREATE SEQUENCE s OWNED BY t.id; CREATE TABLE t (id int)"), [
    "UndeclaredTable",
  ]);
  assert.deepEqual(codes("CREATE TABLE t (id int); CREATE SEQUENCE s OWNED BY t.x"), [
    "UndeclaredColumn",
  ]);
  assert.deepEqual(
    codes(
      "CREATE TABLE t (id int); CREATE VIEW v AS SELECT id FROM t; CREATE SEQUENCE s OWNED BY v.id",
    ),
    ["SequenceOwnerNotTable"],
  );
  assert.deepEqual(
    codes(
      "CREATE TABLE t (id int); CREATE MATERIALIZED VIEW v AS SELECT id FROM t; CREATE SEQUENCE s OWNED BY v.id",
    ),
    ["SequenceOwnerNotTable"],
  );
  assert.deepEqual(
    codes("CREATE TABLE t (id int); CREATE INDEX i ON t (id); CREATE SEQUENCE s OWNED BY i.id"),
    ["SequenceOwnerNotTable"],
  );
  assert.deepEqual(
    codes("CREATE SCHEMA a; CREATE TABLE a.t (id int); CREATE SEQUENCE s OWNED BY a.t.id"),
    ["SequenceOwnerSchema"],
  );
});

test("every nextval spelling gives one NextValue default", () => {
  const expected = { _tag: "NextValue", sequence: { name: "s", schema: "public" } };
  for (const spelling of [
    "nextval('s')",
    "nextval('S')",
    "nextval('public.s')",
    "nextval('s'::regclass)",
    "nextval('s'::REGCLASS)",
    "nextval(CAST('s' AS regclass))",
    "pg_catalog.nextval('s')",
    'pg_catalog.nextval(\'"public"."s"\'::regclass)',
    "nextval(' public . s ')",
  ]) {
    const model = convert(`CREATE SEQUENCE s; CREATE TABLE t (a bigint DEFAULT ${spelling})`);
    assert.deepEqual(defaultOf(model), expected, spelling);
  }
  const alter = convert(
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint); ALTER TABLE t ALTER a SET DEFAULT nextval('s'::regclass)",
  );
  assert.deepEqual(defaultOf(alter), expected);
  // Quoted parts keep their case; other schemas are kept.
  const quoted = convert(
    `CREATE SCHEMA "Q"; CREATE SEQUENCE "Q"."S"; CREATE TABLE t (a bigint DEFAULT nextval('"Q"."S"'))`,
  );
  assert.deepEqual(defaultOf(quoted), { _tag: "NextValue", sequence: { name: "S", schema: "Q" } });
  assert.deepEqual(
    convert(
      `CREATE SEQUENCE s; CREATE TABLE t (a bigint DEFAULT nextval('S'), b bigint DEFAULT nextval('s'))`,
    ).tables[0]!.columns.map((column) => column.constraints[0]!.properties["expression"]),
    [expected, expected],
  );
});

test("regclass is accepted only as the cast of a string literal", () => {
  assert.equal(
    format("CREATE TABLE t (a bigint DEFAULT nextval('s' :: REGCLASS))"),
    "CREATE TABLE t (\n  a BIGINT DEFAULT nextval('s'::regclass)\n);",
  );
  assert.equal(
    format("CREATE TABLE t (a bigint DEFAULT nextval(cast('s' as regclass)))"),
    "CREATE TABLE t (\n  a BIGINT DEFAULT nextval(CAST('s' AS regclass))\n);",
  );
  for (const sql of [
    "CREATE TABLE t (a bigint DEFAULT nextval(x::regclass))",
    "CREATE TABLE t (a bigint DEFAULT nextval(CAST(x AS regclass)))",
    "CREATE TABLE t (a bigint DEFAULT nextval(('s' || 't')::regclass))",
    "CREATE TABLE t (a bigint DEFAULT 1::regclass)",
    "CREATE TABLE t (a bigint CHECK (x::regclass IS NULL))",
  ]) {
    assert.match(parseError(sql), /regclass|type name|Expected|supported/, sql);
  }
  assert.match(
    parseError("CREATE TABLE t (a bigint DEFAULT nextval(x::regclass))"),
    /regclass is not supported except as the cast of a string literal/,
  );
  // As a column type, `regclass` is an ordinary built-in name (ADR 0057 Decision 4.1).
  assert.equal(format("CREATE TABLE t (a regclass)"), "CREATE TABLE t (\n  a REGCLASS\n);");
});

test("nextval defaults have diagnostics for undeclared and wrong targets", () => {
  assert.deepEqual(codes("CREATE TABLE t (a bigint DEFAULT nextval('s'))"), ["UndeclaredSequence"]);
  assert.deepEqual(codes("CREATE TABLE t (a bigint DEFAULT nextval('s')); CREATE SEQUENCE s"), [
    "UndeclaredSequence",
  ]);
  assert.deepEqual(
    codes("CREATE TABLE t (a bigint); ALTER TABLE t ALTER a SET DEFAULT nextval('s')"),
    ["UndeclaredSequence"],
  );
  for (const sql of [
    "CREATE TABLE s (x int); CREATE TABLE t (a bigint DEFAULT nextval('s'))",
    "CREATE TABLE s (x int); CREATE VIEW v AS SELECT 1; CREATE TABLE t (a bigint DEFAULT nextval('v'))",
    "CREATE TABLE s (x int); CREATE INDEX i ON s (x); CREATE TABLE t (a bigint DEFAULT nextval('i'))",
  ]) {
    assert.deepEqual(codes(sql), ["NotASequence"], sql);
  }
  for (const argument of [
    "'s'::text",
    "lower('S')",
    "'a' || 'b'",
    "'1'",
    "''",
    "'a.b.c'",
    "'\"s'",
    "x",
  ]) {
    assert.deepEqual(
      codes(`CREATE SEQUENCE s; CREATE TABLE t (x text, a bigint DEFAULT nextval(${argument}))`),
      ["UnboundSequenceReference"],
      argument,
    );
  }
  // PostgreSQL also refuses the call: there is no nextval().
  assert.deepEqual(codes("CREATE TABLE t (a bigint DEFAULT nextval())"), [
    "UndeclaredFunction",
    "UnboundSequenceReference",
  ]);
  const found = diagnostics("CREATE TABLE t (a bigint DEFAULT nextval('s'))");
  assert.equal(found[0]!.column, "a");
  assert.match(found[0]!.message, /public\.s/);
});

test("sequence functions are rejected outside a whole nextval default", () => {
  for (const sql of [
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint DEFAULT nextval('s') + 1)",
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint DEFAULT coalesce(nextval('s'), 0))",
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint CHECK (a < nextval('s')))",
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint, CHECK (nextval('s') > 0))",
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint, b bigint GENERATED ALWAYS AS (nextval('s')) STORED)",
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint); CREATE INDEX i ON t ((nextval('s')))",
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint); CREATE INDEX i ON t (a) WHERE nextval('s') > 0",
    "CREATE SEQUENCE s; CREATE VIEW v AS SELECT nextval('s')",
    "CREATE SEQUENCE s; CREATE VIEW v AS SELECT 1 WHERE pg_catalog.nextval('s') > 0",
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint); ALTER TABLE t ADD CHECK (nextval('s') > 0)",
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint); ALTER TABLE t ALTER a SET DEFAULT nextval('s') * 2",
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint DEFAULT currval('s'))",
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint DEFAULT lastval())",
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint DEFAULT setval('s', 1))",
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint CHECK (currval('s') > 0))",
    "CREATE SEQUENCE s; CREATE VIEW v AS SELECT setval('s', 1)",
  ]) {
    assert.deepEqual(codes(sql), ["UnsupportedSequenceFunction"], sql);
  }
  // A function of that name in another schema is a different function.
  assert.doesNotThrow(() =>
    convert(`CREATE SCHEMA app;
      CREATE FUNCTION app.nextval(text) RETURNS bigint LANGUAGE sql AS 'SELECT 1';
      CREATE TABLE t (a bigint DEFAULT app.nextval('s'))`),
  );
  // Undeclared, it is an UndeclaredFunction (ADR 0023 Decision 5).
  assert.deepEqual(codes("CREATE TABLE t (a bigint DEFAULT app.nextval('s'))"), [
    "UndeclaredFunction",
  ]);
});

test("fromDatabaseSchema writes unowned sequences before the tables and round-trips", () => {
  const sql = `CREATE SCHEMA app;
    CREATE SEQUENCE app.q AS smallint INCREMENT -2 MINVALUE -100 MAXVALUE -2 START -4 CACHE 3 CYCLE;
    CREATE SEQUENCE s;
    CREATE SEQUENCE "Odd.Name";
    CREATE TABLE t (a bigint DEFAULT nextval('s'), b bigint DEFAULT nextval('app.q'),
      c bigint DEFAULT nextval('"Odd.Name"'));`;
  const model = convert(sql);
  const written = write(model);
  assert.equal(
    written,
    [
      "CREATE SCHEMA app;",
      "CREATE SEQUENCE app.q AS SMALLINT START WITH -4 INCREMENT BY -2 MINVALUE -100 MAXVALUE -2 CACHE 3 CYCLE;",
      "CREATE SEQUENCE public.s AS BIGINT;",
      'CREATE SEQUENCE public."Odd.Name" AS BIGINT;',
      "CREATE TABLE public.t (",
      "  a BIGINT DEFAULT nextval('s'::regclass),",
      "  b BIGINT DEFAULT nextval('app.q'::regclass),",
      `  c BIGINT DEFAULT nextval('"Odd.Name"'::regclass)`,
      ");",
    ].join("\n"),
  );
  assert.deepEqual(convert(written), model);
  assert.equal(write(convert(written)), written);
});

test("fromDatabaseSchema refuses sequence models the subset cannot write", () => {
  const base = convert("CREATE SEQUENCE s");
  const sequence = base.sequences![0]!;
  const refused = (changed: DatabaseSchema, pattern: RegExp) => {
    const result = Effect.runSync(Effect.result(fromDatabaseSchema(changed)));
    assert.ok(Result.isFailure(result));
    assert.match((result.failure as Error).message, pattern);
  };
  refused(
    { ...base, sequences: [{ ...sequence, definition: { dataType: "numeric" } }] },
    /data type/,
  );
  refused(
    { ...base, sequences: [{ ...sequence, definition: { dataType: "bigint", extra: "1" } }] },
    /extra/,
  );
  refused(
    { ...base, sequences: [{ ...sequence, definition: { cycle: false, dataType: "bigint" } }] },
    /cycle/,
  );
  refused(
    {
      ...base,
      sequences: [{ ...sequence, identity: { catalog: "c", name: "s", schema: "public" } }],
    },
    /sequence identity/,
  );
  refused(
    { ...base, sequences: [{ ...sequence, identity: { name: "s", schema: "gone" }, name: "s" }] },
    /undeclared namespace/,
  );
  // An invalid sequence option that parses but does not read back as itself.
  refused(
    { ...base, sequences: [{ ...sequence, definition: { dataType: "bigint", increment: "0" } }] },
    /InvalidSequenceOptions|INCREMENT/,
  );
  // A default naming a sequence the model does not declare.
  const table = convert("CREATE SEQUENCE s; CREATE TABLE t (a bigint DEFAULT nextval('s'))");
  refused({ ...table, sequences: [] }, /public\.s|sequence/);
});

test("CREATE TEMPORARY and UNLOGGED SEQUENCE read, format and replay", () => {
  for (const [sql, expected] of [
    ["create temp sequence s", "CREATE TEMPORARY SEQUENCE s;"],
    ["CREATE LOCAL TEMPORARY SEQUENCE s", "CREATE TEMPORARY SEQUENCE s;"],
    [
      "CREATE GLOBAL TEMP SEQUENCE IF NOT EXISTS pg_temp.s AS int",
      "CREATE TEMPORARY SEQUENCE IF NOT EXISTS pg_temp.s AS INTEGER;",
    ],
    ["create unlogged sequence a.s cache 2", "CREATE UNLOGGED SEQUENCE a.s CACHE 2;"],
  ] as const) {
    assert.equal(format(sql), expected, sql);
    assert.equal(format(expected), expected, sql);
  }
  assert.deepEqual(parse("CREATE TEMP SEQUENCE s")[0], {
    _tag: "CreateSequence",
    ifNotExists: false,
    name: "s",
    options: [],
    persistence: "TEMPORARY",
  });
  assert.match(parseError("CREATE LOCAL SEQUENCE s"), /TEMPORARY or TEMP/);
  assert.match(parseError("CREATE TEMP UNLOGGED SEQUENCE s"), /SEQUENCE/);
  // An unlogged sequence has the persistence `SET UNLOGGED` gives; a temporary one is no part of the model.
  assert.deepEqual(definition("CREATE UNLOGGED SEQUENCE s"), {
    dataType: "bigint",
    unlogged: true,
  });
  assert.deepEqual(
    convert("CREATE UNLOGGED SEQUENCE s"),
    convert("CREATE SEQUENCE s; ALTER SEQUENCE s SET UNLOGGED"),
  );
  assert.deepEqual(convert("CREATE TEMP SEQUENCE s"), convert(""));
  assert.equal(write(convert("CREATE UNLOGGED SEQUENCE s")).includes("SET UNLOGGED"), true);
});

test("temporary sequences live in pg_temp, outside the structure", () => {
  // The name may repeat a permanent relation's.
  assert.deepEqual(
    convert("CREATE SEQUENCE s; CREATE TEMP SEQUENCE s"),
    convert("CREATE SEQUENCE s"),
  );
  assert.deepEqual(convert("CREATE TEMP SEQUENCE s; DROP SEQUENCE s"), convert(""));
  assert.deepEqual(convert("CREATE TEMP SEQUENCE s; DROP SEQUENCE pg_temp.s CASCADE"), convert(""));
  // pg_temp is searched first: the bare name drops the temporary one.
  assert.deepEqual(
    convert("CREATE SEQUENCE s; CREATE TEMP SEQUENCE s; DROP SEQUENCE s"),
    convert("CREATE SEQUENCE s"),
  );
  assert.deepEqual(
    convert("CREATE SEQUENCE s; CREATE TEMP SEQUENCE s; DROP SEQUENCE public.s"),
    convert(""),
  );
  assert.deepEqual(
    convert("CREATE TEMP SEQUENCE IF NOT EXISTS s; CREATE TEMP SEQUENCE IF NOT EXISTS s"),
    convert(""),
  );
  assert.deepEqual(codes("CREATE TEMP SEQUENCE s; CREATE TEMP SEQUENCE s"), [
    "RelationNameCollision",
  ]);
  assert.deepEqual(codes("CREATE TEMP SEQUENCE s; CREATE TEMP SEQUENCE IF NOT EXISTS s CACHE 3"), [
    "IgnoredIfNotExists",
  ]);
  assert.deepEqual(codes("CREATE TEMP TABLE s (a integer); CREATE TEMP SEQUENCE s"), [
    "RelationNameCollision",
  ]);
  assert.deepEqual(codes("CREATE TEMP SEQUENCE s; CREATE TEMP TABLE s (a integer)"), [
    "RelationNameCollision",
  ]);
  assert.deepEqual(codes("CREATE TEMP SEQUENCE public.s"), ["InvalidTemporaryTable"]);
  assert.deepEqual(codes("CREATE TEMP SEQUENCE s INCREMENT 0"), ["InvalidSequenceOptions"]);
  assert.deepEqual(codes("CREATE TEMP SEQUENCE s; DROP SEQUENCE s; DROP SEQUENCE s"), [
    "UndeclaredSequence",
  ]);
  assert.deepEqual(codes("CREATE TEMP SEQUENCE s; ALTER SEQUENCE s CACHE 2"), [
    "UnsupportedTemporaryTable",
  ]);
  // A temporary sequence is owned by a temporary table, and goes with it.
  assert.deepEqual(
    convert(
      "CREATE TEMP TABLE t (a integer); CREATE TEMP SEQUENCE s OWNED BY t.a; DROP TABLE t; CREATE TEMP SEQUENCE s",
    ),
    convert(""),
  );
  assert.deepEqual(codes("CREATE TABLE t (a integer); CREATE TEMP SEQUENCE s OWNED BY t.a"), [
    "SequenceOwnerSchema",
  ]);
  assert.deepEqual(codes("CREATE TEMP TABLE t (a integer); CREATE TEMP SEQUENCE s OWNED BY t.z"), [
    "UndeclaredColumn",
  ]);
  // The script is a model with its permanent objects only.
  assert.deepEqual(
    convert("CREATE TEMP SEQUENCE s; CREATE TABLE t (a integer)"),
    convert("CREATE TABLE t (a integer)"),
  );
});
