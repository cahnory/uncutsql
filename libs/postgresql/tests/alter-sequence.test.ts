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
import { withRoles } from "./declared-roles.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const statements = document(alterSequence, trivia);
const documents = document(schema, trivia);

const parse = (sql: string) => run(documents.decode(sql));
const convert = (sql: string): DatabaseSchema => run(toDatabaseSchema(parse(withRoles(sql))));
const codes = (sql: string) => {
  const result = run(Effect.result(toDatabaseSchema(parse(withRoles(sql)))));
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
    _tag: "AlterSequenceOptions",
    ifExists: false,
    name: "s",
    options: [{ _tag: "OwnedBy", owner: { column: "c", table: "t" } }],
  });
  assert.deepEqual(
    roundTrip(
      'ALTER SEQUENCE public."T_id_seq" OWNED BY public."T"."Id"',
      'ALTER SEQUENCE public."T_id_seq" OWNED BY public."T"."Id"',
    ),
    {
      _tag: "AlterSequenceOptions",
      ifExists: false,
      name: "T_id_seq",
      options: [{ _tag: "OwnedBy", owner: { column: "Id", schema: "public", table: "T" } }],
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
    ["ALTER SEQUENCE s SET ACCESS METHOD x", "ALTER SEQUENCE … SET ACCESS"],
    ["ALTER SEQUENCE s RENAME TO r CYCLE", "multiple ALTER SEQUENCE options"],
    ["ALTER SEQUENCE s OWNER TO me CYCLE", "multiple ALTER SEQUENCE options"],
    ["ALTER SEQUENCE s SEQUENCE NAME x", "SEQUENCE NAME"],
    ["ALTER SEQUENCE s UNLOGGED", "UNLOGGED"],
  ];
  for (const [source, what] of cases) {
    unsupported(source, what);
  }
  // pg_dump's `ALTER TABLE seq OWNER TO` is a table action: it parses, and replay refuses a sequence.
  assert.ok(Result.isSuccess(run(Effect.result(documents.decode("ALTER TABLE s OWNER TO me")))));
  for (const source of ["ALTER SEQUENCE", "ALTER SEQUENCE s", "ALTER SEQUENCE s OWNED BY t"]) {
    failure(statements, source);
  }
  assert.ok(
    Result.isFailure(run(Effect.result(statements.decode("ALTER SEQUENCE s OWNED BY a.b.c.d")))),
  );
});

test("an AlterSequenceOptions without an option fails to encode", () => {
  const bad = { _tag: "AlterSequenceOptions", ifExists: false, name: "s", options: [] };
  assert.ok(
    Result.isFailure(run(Effect.result(statements.encode(bad as unknown as AlterSequence)))),
  );
});

test("ALTER SEQUENCE reads every option in any order, with IF EXISTS on each action", () => {
  assert.deepEqual(
    roundTrip(
      "alter sequence if exists s owned by none restart cache 3 as bigint no cycle increment 2 start 1",
      "ALTER SEQUENCE IF EXISTS s OWNED BY NONE RESTART CACHE 3 AS BIGINT NO CYCLE INCREMENT BY 2 START WITH 1",
    ),
    {
      _tag: "AlterSequenceOptions",
      ifExists: true,
      name: "s",
      options: [
        { _tag: "OwnedBy", owner: "NONE" },
        { _tag: "Restart" },
        { _tag: "Cache", value: "3" },
        { _tag: "As", type: { name: "bigint" } },
        { _tag: "Cycle", cycle: false },
        { _tag: "Increment", value: "2" },
        { _tag: "Start", value: "1" },
      ],
    },
  );
  roundTrip("ALTER SEQUENCE s RESTART 5", "ALTER SEQUENCE s RESTART WITH 5");
  roundTrip("ALTER SEQUENCE s RESTART WITH -5 CYCLE", "ALTER SEQUENCE s RESTART WITH -5 CYCLE");
  assert.deepEqual(
    roundTrip(
      "ALTER SEQUENCE IF EXISTS s OWNER TO CURRENT_USER",
      "ALTER SEQUENCE IF EXISTS s OWNER TO CURRENT_USER",
    ),
    {
      _tag: "AlterSequenceOwner",
      ifExists: true,
      name: "s",
      role: "CURRENT_USER",
    },
  );
  roundTrip("alter sequence s owner to Me", "ALTER SEQUENCE s OWNER TO me");
  roundTrip("ALTER SEQUENCE IF EXISTS a.s RENAME TO r", "ALTER SEQUENCE IF EXISTS a.s RENAME TO r");
  for (const source of [
    "ALTER SEQUENCE s RESTART RESTART",
    "ALTER SEQUENCE s RESTART WITH",
    "ALTER SEQUENCE s CYCLE NO CYCLE",
    "ALTER SEQUENCE s OWNED BY NONE OWNED BY t.c",
  ]) {
    failure(statements, source);
  }
});

const sequenceOf = (sql: string, name = "s") =>
  convert(sql).sequences!.find((item) => item.name === name)!;

test("several options apply together, in any order", () => {
  const altered = convert(
    "CREATE SEQUENCE s AS integer; ALTER SEQUENCE s CACHE 5 MAXVALUE 100 INCREMENT 2 AS bigint RESTART WITH 3",
  );
  assert.deepEqual(
    altered,
    convert("CREATE SEQUENCE s AS bigint INCREMENT 2 MAXVALUE 100 CACHE 5"),
  );
  // OWNED BY and the values change together; nothing applies when one fails.
  const table = "CREATE TABLE t (a integer);";
  assert.deepEqual(
    sequenceOf(`${table} CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY t.a CACHE 4`).owner,
    { column: "a", table: { name: "t", schema: "public" } },
  );
  assert.deepEqual(codes(`${table} CREATE SEQUENCE s; ALTER SEQUENCE s CACHE 4 OWNED BY t.z`), [
    "UndeclaredSequenceOwner",
  ]);
});

test("RESTART has no effect on the model and its value is checked against the bounds", () => {
  const base = convert("CREATE SEQUENCE s MINVALUE 1 MAXVALUE 10");
  assert.deepEqual(
    convert("CREATE SEQUENCE s MINVALUE 1 MAXVALUE 10; ALTER SEQUENCE s RESTART"),
    base,
  );
  assert.deepEqual(
    convert("CREATE SEQUENCE s MINVALUE 1 MAXVALUE 10; ALTER SEQUENCE s RESTART WITH 10"),
    base,
  );
  assert.deepEqual(
    messages("CREATE SEQUENCE s MINVALUE 1 MAXVALUE 10; ALTER SEQUENCE s RESTART 0"),
    [
      "InvalidSequenceOptions: ALTER SEQUENCE public.s: RESTART value (0) cannot be less than MINVALUE (1)",
    ],
  );
  assert.deepEqual(
    messages("CREATE SEQUENCE s MINVALUE 1 MAXVALUE 10; ALTER SEQUENCE s RESTART 11"),
    [
      "InvalidSequenceOptions: ALTER SEQUENCE public.s: RESTART value (11) cannot be greater than MAXVALUE (10)",
    ],
  );
  // The bounds are the new ones.
  assert.deepEqual(
    convert("CREATE SEQUENCE s MAXVALUE 10; ALTER SEQUENCE s MAXVALUE 100 RESTART 50"),
    convert("CREATE SEQUENCE s MAXVALUE 100"),
  );
  assert.deepEqual(codes("CREATE SEQUENCE s AS smallint; ALTER SEQUENCE s RESTART 40000"), [
    "InvalidSequenceOptions",
  ]);
});

test("OWNER TO sets postgresql:owner, and a role word removes it", () => {
  const owner = (sql: string) => sequenceOf(sql).definition["postgresql:owner"];
  assert.equal(owner("CREATE SEQUENCE s; ALTER SEQUENCE s OWNER TO app"), "app");
  assert.equal(
    owner(
      "CREATE SEQUENCE s; ALTER SEQUENCE s OWNER TO app; ALTER SEQUENCE s OWNER TO CURRENT_USER",
    ),
    undefined,
  );
  assert.deepEqual(
    sequenceOf("CREATE SEQUENCE s; ALTER SEQUENCE s OWNER TO CURRENT_ROLE"),
    sequenceOf("CREATE SEQUENCE s"),
  );
  // The owner stays through other options.
  assert.equal(
    owner("CREATE SEQUENCE s; ALTER SEQUENCE s OWNER TO app; ALTER SEQUENCE s CACHE 3"),
    "app",
  );
  // An owned sequence cannot change owner by itself.
  assert.deepEqual(
    codes(
      "CREATE TABLE t (a integer); CREATE SEQUENCE s OWNED BY t.a; ALTER SEQUENCE s OWNER TO app",
    ),
    ["IncompatibleChange"],
  );
  assert.deepEqual(codes("CREATE TABLE t (id serial); ALTER SEQUENCE t_id_seq OWNER TO app"), [
    "IncompatibleChange",
  ]);
  assert.deepEqual(codes("ALTER SEQUENCE s OWNER TO app"), ["UndeclaredSequence"]);
});

test("IF EXISTS on a missing sequence has no effect for every action", () => {
  for (const action of ["RESTART", "AS smallint", "OWNER TO app", "RENAME TO r", "OWNED BY t.id"]) {
    // The role of OWNER TO must exist even where the sequence does not.
    const role = action.startsWith("OWNER") ? " DECLARE EXTERNAL ROLE app;" : "";
    assert.deepEqual(
      convert(`CREATE TABLE t (id integer);${role} ALTER SEQUENCE IF EXISTS missing ${action}`),
      convert(`CREATE TABLE t (id integer);${role}`),
      action,
    );
  }
  assert.deepEqual(
    convert("CREATE SEQUENCE s; ALTER SEQUENCE IF EXISTS s RENAME TO r"),
    convert("CREATE SEQUENCE r"),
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
  assert.deepEqual(codes("CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY t.a"), [
    "UndeclaredSequenceOwner",
  ]);
  assert.deepEqual(codes(`${table} CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY t.z`), [
    "UndeclaredSequenceOwner",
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
    "UndeclaredSequenceOwner",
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

const messages = (sql: string) => {
  const result = run(Effect.result(toDatabaseSchema(parse(withRoles(sql)))));
  assert.ok(Result.isFailure(result), `${sql} maps to a model`);
  return result.failure.diagnostics.map((item) => `${item.code}: ${item.message}`);
};

test("SET LOGGED, SET UNLOGGED and SET SCHEMA parse and encode canonically", () => {
  assert.deepEqual(roundTrip("alter sequence s set unlogged", "ALTER SEQUENCE s SET UNLOGGED"), {
    _tag: "AlterSequenceSetPersistence",
    ifExists: false,
    name: "s",
    unlogged: true,
  });
  assert.deepEqual(
    roundTrip("ALTER SEQUENCE IF EXISTS a.s SET LOGGED", "ALTER SEQUENCE IF EXISTS a.s SET LOGGED"),
    {
      _tag: "AlterSequenceSetPersistence",
      ifExists: true,
      name: "s",
      schema: "a",
      unlogged: false,
    },
  );
  assert.deepEqual(roundTrip("ALTER SEQUENCE s SET SCHEMA a", "ALTER SEQUENCE s SET SCHEMA a"), {
    _tag: "AlterSequenceSetSchema",
    ifExists: false,
    name: "s",
    target: "a",
  });
  assert.deepEqual(
    roundTrip(
      "ALTER SEQUENCE IF EXISTS public.s SET SCHEMA a",
      "ALTER SEQUENCE IF EXISTS public.s SET SCHEMA a",
    ),
    { _tag: "AlterSequenceSetSchema", ifExists: true, name: "s", schema: "public", target: "a" },
  );
  for (const source of [
    "ALTER SEQUENCE s SET",
    "ALTER SEQUENCE s SET SCHEMA",
    "ALTER SEQUENCE s SET LOGGED x",
  ]) {
    failure(statements, source);
  }
});

test("SET LOGGED | UNLOGGED sets unlogged on a standalone sequence", () => {
  const unlogged = convert("CREATE SEQUENCE s; ALTER SEQUENCE s SET UNLOGGED");
  assert.deepEqual(unlogged.sequences![0]!.definition, { dataType: "bigint", unlogged: true });
  assert.deepEqual(
    convert("CREATE SEQUENCE s; ALTER SEQUENCE s SET UNLOGGED; ALTER SEQUENCE s SET LOGGED"),
    convert("CREATE SEQUENCE s"),
  );
  // Sequence options keep the persistence.
  const kept = convert(
    "CREATE SEQUENCE s; ALTER SEQUENCE s SET UNLOGGED; ALTER SEQUENCE s INCREMENT 2",
  );
  assert.deepEqual(kept.sequences![0]!.definition, {
    dataType: "bigint",
    increment: "2",
    unlogged: true,
  });
});

test("SET LOGGED | UNLOGGED of an identity's sequence sets sequencePersistence", () => {
  const property = (sql: string) =>
    convert(sql).tables[0]!.columns[0]!.constraints.find((item) => item.kind === "Identity")!
      .properties["sequencePersistence"];
  const table = "CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY);";
  assert.equal(property(`${table} ALTER SEQUENCE t_id_seq SET UNLOGGED`), "unlogged");
  assert.equal(property(`${table} ALTER SEQUENCE t_id_seq SET LOGGED`), undefined);
  assert.equal(
    property(
      "CREATE UNLOGGED TABLE t (id integer GENERATED ALWAYS AS IDENTITY); ALTER SEQUENCE t_id_seq SET LOGGED",
    ),
    "logged",
  );
  assert.equal(
    property(
      "CREATE UNLOGGED TABLE t (id integer GENERATED ALWAYS AS IDENTITY); ALTER SEQUENCE t_id_seq SET UNLOGGED",
    ),
    undefined,
  );
});

test("SET SCHEMA moves an unowned sequence and its nextval defaults", () => {
  const moved = convert(`CREATE SCHEMA a; CREATE SEQUENCE s;
    CREATE TABLE t (n bigint DEFAULT nextval('s'));
    ALTER SEQUENCE s SET SCHEMA a`);
  assert.deepEqual(moved.sequences![0]!.identity, { name: "s", schema: "a" });
  assert.deepEqual(
    moved,
    convert(`CREATE SCHEMA a; CREATE SEQUENCE a.s;
      CREATE TABLE t (n bigint DEFAULT nextval('a.s'))`),
  );
});

test("SET SCHEMA refuses an owned or identity sequence and checks the target", () => {
  const owned = "cannot move an owned sequence into another schema";
  for (const sql of [
    "CREATE SCHEMA a; CREATE TABLE t (id serial); ALTER SEQUENCE t_id_seq SET SCHEMA a",
    "CREATE SCHEMA a; CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY); ALTER SEQUENCE t_id_seq SET SCHEMA a",
    "CREATE SCHEMA a; CREATE TABLE t (id integer); CREATE SEQUENCE s OWNED BY t.id; ALTER SEQUENCE s SET SCHEMA a",
    "CREATE SCHEMA a; CREATE TABLE t (id integer); CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY t.id; ALTER SEQUENCE IF EXISTS s SET SCHEMA a",
  ]) {
    assert.deepEqual(
      messages(sql).map((item) => item.split(": ").slice(0, 1)[0]),
      ["SequenceOwnerSchema"],
    );
    assert.ok(messages(sql)[0]!.includes(owned), sql);
  }
  assert.deepEqual(codes("CREATE SEQUENCE s; ALTER SEQUENCE s SET SCHEMA a"), [
    "UndeclaredNamespace",
  ]);
  assert.deepEqual(
    codes("CREATE SCHEMA a; CREATE SEQUENCE s; CREATE SEQUENCE a.s; ALTER SEQUENCE s SET SCHEMA a"),
    ["RelationNameCollision"],
  );
  assert.ok(
    messages(
      "CREATE SCHEMA a; CREATE SEQUENCE s; CREATE TABLE a.s (x integer); ALTER SEQUENCE s SET SCHEMA a",
    )[0]!.includes('relation "s" already exists in schema "a"'),
  );
});

test("IF EXISTS on a missing sequence has no effect; a table is not a sequence", () => {
  const base = convert("CREATE TABLE t (id integer)");
  assert.deepEqual(
    convert("CREATE TABLE t (id integer); ALTER SEQUENCE IF EXISTS s SET UNLOGGED"),
    base,
  );
  assert.deepEqual(
    convert("CREATE TABLE t (id integer); ALTER SEQUENCE IF EXISTS s SET SCHEMA nowhere"),
    base,
  );
  assert.deepEqual(codes("ALTER SEQUENCE s SET LOGGED"), ["UndeclaredSequence"]);
  assert.deepEqual(codes("CREATE TABLE t (id integer); ALTER SEQUENCE IF EXISTS t SET LOGGED"), [
    "NotASequence",
  ]);
});

test("serial sequences take the persistence of their table", () => {
  const unlogged = (sql: string) =>
    convert(sql).sequences!.map((item) => item.definition["unlogged"]);
  assert.deepEqual(unlogged("CREATE UNLOGGED TABLE t (id serial)"), [true]);
  assert.deepEqual(unlogged("CREATE TABLE t (id serial)"), [undefined]);
  assert.deepEqual(
    unlogged("CREATE UNLOGGED TABLE t (a integer); ALTER TABLE t ADD COLUMN id serial"),
    [true],
  );
  assert.deepEqual(unlogged("CREATE TABLE t (id serial); ALTER TABLE t SET UNLOGGED"), [true]);
  assert.deepEqual(unlogged("CREATE UNLOGGED TABLE t (id serial); ALTER TABLE t SET LOGGED"), [
    undefined,
  ]);
  assert.deepEqual(
    unlogged(
      "CREATE TABLE t (a integer); CREATE SEQUENCE s OWNED BY t.a; ALTER TABLE t SET UNLOGGED",
    ),
    [true],
  );
  // A table already unlogged leaves the sequences alone.
  assert.deepEqual(
    unlogged(
      "CREATE UNLOGGED TABLE t (id serial); ALTER SEQUENCE t_id_seq SET LOGGED; ALTER TABLE t SET UNLOGGED",
    ),
    [undefined],
  );
});

test("fromDatabaseSchema writes SET UNLOGGED after the CREATE SEQUENCE", () => {
  const model = convert("CREATE SEQUENCE s; ALTER SEQUENCE s SET UNLOGGED");
  const written = write(model);
  assert.equal(
    written,
    "CREATE SEQUENCE public.s AS BIGINT;\nALTER SEQUENCE public.s SET UNLOGGED;",
  );
  assert.deepEqual(convert(written), model);
  // A serial of an unlogged table is the serial; one that differs is a sequence of its own.
  const serial = convert("CREATE UNLOGGED TABLE t (id serial)");
  assert.ok(!write(serial).includes("SEQUENCE"), write(serial));
  assert.deepEqual(convert(write(serial)), serial);
  const apart = convert("CREATE UNLOGGED TABLE t (id serial); ALTER SEQUENCE t_id_seq SET LOGGED");
  assert.ok(write(apart).includes("CREATE SEQUENCE public.t_id_seq"), write(apart));
  assert.deepEqual(convert(write(apart)), apart);
});
