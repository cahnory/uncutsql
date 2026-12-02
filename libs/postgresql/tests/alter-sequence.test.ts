// ALTER SEQUENCE … OWNED BY of ADR 0022 Decision 2: syntax, rejected actions named as the corpus
// classifier names them, the fold into the sequence owner, its diagnostics and the way
// fromDatabaseSchema writes owned sequences.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { alterSequence, fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import type { AlterSequence } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const statements = document(alterSequence, trivia);
const documents = document(schema, trivia);

const parse = (sql: string) => run(documents.decode(sql));
const convert = (sql: string): DatabaseSchema => run(toDatabaseSchema(parse(sql)));
const codes = (sql: string) => {
  const result = run(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} maps to a model`);
  return result.failure.diagnostics.map((item) => item.code);
};
const write = (model: DatabaseSchema): string =>
  run(Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), documents.encode));

const roundTrip = (source: string, expected: string): AlterSequence => {
  const value = run(statements.decode(source));
  const rendered = run(statements.encode(value));
  assert.equal(rendered, expected, source);
  assert.deepEqual(run(statements.decode(rendered)), value, source);
  assert.equal(
    run(statements.encode(JSON.parse(JSON.stringify(value)) as AlterSequence)),
    rendered,
  );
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

test("ALTER SEQUENCE … OWNED BY keeps qualification and formats as a fixed point", () => {
  assert.deepEqual(roundTrip("alter sequence s owned by t.c", "ALTER SEQUENCE s OWNED BY t.c"), {
    _tag: "AlterSequence",
    name: "s",
    owner: { column: "c", table: "t" },
  });
  assert.deepEqual(
    roundTrip(
      'ALTER SEQUENCE public."T_id_seq" OWNED BY public."T"."Id"',
      'ALTER SEQUENCE public."T_id_seq" OWNED BY public."T"."Id"',
    ),
    {
      _tag: "AlterSequence",
      name: "T_id_seq",
      owner: { column: "Id", schema: "public", table: "T" },
      schema: "public",
    },
  );
  assert.equal(
    run(documents.encode(parse("ALTER SEQUENCE a.s OWNED BY a.t.c ;;"))),
    "ALTER SEQUENCE a.s OWNED BY a.t.c;",
  );
  assert.equal(
    run(
      documents.encode(
        parse("CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY t.c; ALTER TABLE t ADD CHECK (c > 0)"),
      ),
    ),
    "CREATE SEQUENCE s;\nALTER SEQUENCE s OWNED BY t.c;\nALTER TABLE t ADD CHECK (c > 0);",
  );
});

test("every other ALTER SEQUENCE action is rejected under the corpus key", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["ALTER SEQUENCE s RESTART", "ALTER SEQUENCE … RESTART"],
    ["ALTER SEQUENCE s RESTART WITH 5", "ALTER SEQUENCE … RESTART"],
    ["ALTER SEQUENCE s RENAME TO r", "ALTER SEQUENCE … RENAME TO"],
    ["ALTER SEQUENCE s SET SCHEMA a", "ALTER SEQUENCE … SET SCHEMA"],
    ["ALTER SEQUENCE s OWNER TO me", "ALTER SEQUENCE … OWNER TO"],
    ["ALTER SEQUENCE s INCREMENT BY 2", "ALTER SEQUENCE … INCREMENT"],
    ["ALTER SEQUENCE s MAXVALUE 9", "ALTER SEQUENCE … MAXVALUE"],
    ["ALTER SEQUENCE s NO MINVALUE", "ALTER SEQUENCE … NO MINVALUE"],
    ["ALTER SEQUENCE s CACHE 3", "ALTER SEQUENCE … CACHE"],
    ["ALTER SEQUENCE s AS integer", "ALTER SEQUENCE … AS"],
    ["ALTER SEQUENCE IF EXISTS s OWNED BY t.c", "ALTER SEQUENCE IF EXISTS"],
    ["ALTER SEQUENCE s OWNED BY NONE", "OWNED BY NONE"],
    ["ALTER SEQUENCE s OWNED BY t.c RESTART", "multiple ALTER SEQUENCE options"],
    ["ALTER SEQUENCE s OWNED BY t.c INCREMENT 2", "multiple ALTER SEQUENCE options"],
  ];
  for (const [source, what] of cases) {
    unsupported(source, what);
  }
  // pg_dump's `ALTER TABLE seq OWNER TO` keeps its ALTER TABLE rejection.
  assert.ok(
    failure(documents as unknown as typeof statements, "ALTER TABLE s OWNER TO me").includes(
      "(ALTER TABLE … OWNER TO is not supported)",
    ),
  );
  for (const source of ["ALTER SEQUENCE", "ALTER SEQUENCE s", "ALTER SEQUENCE s OWNED BY t"]) {
    failure(statements, source);
  }
  assert.ok(
    Result.isFailure(run(Effect.result(statements.decode("ALTER SEQUENCE s OWNED BY a.b.c.d")))),
  );
});

test("an AlterSequence without an owner fails to encode", () => {
  const bad = { _tag: "AlterSequence", name: "s" };
  assert.ok(
    Result.isFailure(run(Effect.result(statements.encode(bad as unknown as AlterSequence)))),
  );
});

test("ALTER SEQUENCE … OWNED BY folds into the owner of the sequence", () => {
  const alter = convert(
    "CREATE TABLE t (id integer); CREATE SEQUENCE s AS integer; ALTER SEQUENCE s OWNED BY t.id",
  );
  assert.deepEqual(
    alter,
    convert("CREATE TABLE t (id integer); CREATE SEQUENCE s AS integer OWNED BY t.id"),
  );
  assert.deepEqual(alter.sequences![0]!.owner, {
    column: "id",
    table: { name: "t", schema: "public" },
  });
  // Qualified names, and the table written under its schema.
  assert.deepEqual(
    convert(
      "CREATE SCHEMA a; CREATE TABLE a.t (id integer); CREATE SEQUENCE a.s; ALTER SEQUENCE a.s OWNED BY a.t.id",
    ).sequences![0]!.owner,
    { column: "id", table: { name: "t", schema: "a" } },
  );
});

test("the pg_dump spelling of a serial column gives the serial model", () => {
  const dump = convert(`
    CREATE TABLE public.t (id integer NOT NULL PRIMARY KEY);
    CREATE SEQUENCE public.t_id_seq AS integer START WITH 1 INCREMENT BY 1 NO MINVALUE NO MAXVALUE CACHE 1;
    ALTER SEQUENCE public.t_id_seq OWNED BY public.t.id;
    ALTER TABLE ONLY public.t ALTER COLUMN id SET DEFAULT nextval('public.t_id_seq'::regclass);`);
  assert.deepEqual(dump, convert("CREATE TABLE t (id serial PRIMARY KEY)"));
});

test("ALTER SEQUENCE reports each owner problem", () => {
  const table = "CREATE TABLE t (a integer, b integer);";
  assert.deepEqual(codes(`${table} ALTER SEQUENCE s OWNED BY t.a`), ["UndeclaredSequence"]);
  assert.deepEqual(codes("CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY t.a"), ["UndeclaredTable"]);
  assert.deepEqual(codes(`${table} CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY t.z`), [
    "UndeclaredColumn",
  ]);
  assert.deepEqual(
    codes(
      `${table} CREATE VIEW v AS SELECT a FROM t; CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY v.a`,
    ),
    ["SequenceOwnerNotTable"],
  );
  assert.deepEqual(
    codes(`${table} CREATE INDEX i ON t (a); CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY i.a`),
    ["SequenceOwnerNotTable"],
  );
  assert.deepEqual(
    codes(
      `CREATE SCHEMA o; CREATE TABLE o.t (a integer); CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY o.t.a`,
    ),
    ["SequenceOwnerSchema"],
  );
  // The owner must be declared before the statement, as for CREATE SEQUENCE … OWNED BY.
  assert.deepEqual(codes(`CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY t.a; ${table}`), [
    "UndeclaredTable",
  ]);
  // A table or a view named like the sequence is not a sequence.
  assert.deepEqual(codes(`${table} ALTER SEQUENCE t OWNED BY t.a`), ["NotASequence"]);
});

test("an owned sequence is never re-owned", () => {
  const table = "CREATE TABLE t (a integer, b integer);";
  for (const sql of [
    `${table} CREATE SEQUENCE s OWNED BY t.a; ALTER SEQUENCE s OWNED BY t.b`,
    `${table} CREATE SEQUENCE s OWNED BY t.a; ALTER SEQUENCE s OWNED BY t.a`,
    `${table} CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY t.a; ALTER SEQUENCE s OWNED BY t.b`,
    "CREATE TABLE t (id serial, b integer); ALTER SEQUENCE t_id_seq OWNED BY t.b",
    "CREATE TABLE t (id serial); ALTER SEQUENCE t_id_seq OWNED BY t.id",
  ]) {
    assert.deepEqual(codes(sql), ["DuplicateSequenceOwner"], sql);
  }
});

test("fromDatabaseSchema writes an owned sequence after the tables and round-trips it", () => {
  const sql = `CREATE SCHEMA app;
    CREATE TABLE app.t (id bigint NOT NULL, n integer);
    CREATE SEQUENCE app.s AS integer INCREMENT 2;
    ALTER SEQUENCE app.s OWNED BY app.t.n;
    ALTER TABLE app.t ALTER COLUMN n SET DEFAULT nextval('app.s');
    CREATE TABLE u (id integer);
    CREATE SEQUENCE u_seq;
    ALTER SEQUENCE u_seq OWNED BY u.id`;
  const model = convert(sql);
  const written = write(model);
  assert.equal(
    written,
    [
      "CREATE SCHEMA app;",
      "CREATE SEQUENCE app.s AS INTEGER INCREMENT BY 2;",
      "CREATE SEQUENCE public.u_seq AS BIGINT;",
      "CREATE TABLE app.t (",
      "  id BIGINT NOT NULL,",
      "  n INTEGER DEFAULT nextval('app.s'::regclass)",
      ");",
      "CREATE TABLE public.u (",
      "  id INTEGER",
      ");",
      "ALTER SEQUENCE app.s OWNED BY app.t.n;",
      "ALTER SEQUENCE public.u_seq OWNED BY public.u.id;",
    ].join("\n"),
  );
  assert.deepEqual(convert(written), model);
  assert.equal(write(convert(written)), written);
});

test("an exact serial expansion keeps the serial spelling and writes no ALTER SEQUENCE", () => {
  const model = convert("CREATE TABLE t (id serial PRIMARY KEY, n bigserial)");
  const written = write(model);
  assert.ok(!written.includes("SEQUENCE"), written);
  assert.deepEqual(convert(written), model);
  // The pg_dump spelling of a serial column is written back as the serial.
  const dump = convert(`
    CREATE TABLE public.t (id integer NOT NULL PRIMARY KEY);
    CREATE SEQUENCE public.t_id_seq AS integer;
    ALTER SEQUENCE public.t_id_seq OWNED BY public.t.id;
    ALTER TABLE ONLY public.t ALTER COLUMN id SET DEFAULT nextval('public.t_id_seq'::regclass);`);
  assert.equal(write(dump), write(convert("CREATE TABLE t (id serial PRIMARY KEY)")));
});

test("fromDatabaseSchema refuses a malformed owner", () => {
  const model = convert("CREATE TABLE t (id integer); CREATE SEQUENCE s OWNED BY t.id");
  const broken = {
    ...model,
    sequences: [{ ...model.sequences![0]!, owner: { column: 1, table: { name: "t" } } }],
  } as unknown as DatabaseSchema;
  const result = run(Effect.result(fromDatabaseSchema(broken)));
  assert.ok(Result.isFailure(result));
});
