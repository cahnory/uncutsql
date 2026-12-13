// Native checks against the dialect's test server (ADR 0003 Decision 6, ADR 0004 Decision 8).
// The native checks of the driver live in this file so that they share one cluster; the PGA-02
// acceptance is in `external-scope.native.test.ts`. `UNCUTSQL_POSTGRES=off` skips them with
// their reason; `UNCUTSQL_POSTGRES_URL` selects an external server.
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Fiber } from "effect";
import type pg from "pg";

import { migrationConformance, migrationSource } from "@uncutsql/conformance";
import type { NativeTargets } from "@uncutsql/conformance";
import {
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type {
  DatabaseMigration,
  DatabaseSchema,
  MigrationCheckpoint,
  MigrationSource,
} from "@uncutsql/core";
import {
  canonicalDatabaseSchema,
  dialect,
  encodeMigration,
  extensionCatalog,
  fromDatabaseSchema,
  lowerMigration,
} from "@uncutsql/postgresql";
import { schemas as conformanceSchemas } from "@uncutsql/postgresql/conformance";
import { nativeServer, pinnedVersionNum } from "@uncutsql/postgresql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import {
  openClient,
  parseTarget,
  setUpTransaction,
  verifyServerVersion,
} from "../src/connection.ts";
import { describeDifferences } from "../src/differences.ts";
import { PostgresExecutionError } from "../src/error.ts";
import { emptyFingerprint } from "../src/history.ts";
import { applyMigrations, executor, rollbackMigration } from "../src/index.ts";
import { inspectDatabase, listUserNamespaces } from "../src/inspect.ts";
import { parseScript } from "../src/script.ts";

const server = nativeServer();

/** A check against the native server, skipped with its reason under `UNCUTSQL_POSTGRES=off`. */
const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

// ---------------------------------------------------------------------------
// Version: always the first test.

native(
  `the server is the pinned PostgreSQL 18.7 (server_version_num ${pinnedVersionNum})`,
  async () => {
    const version = await server.withDatabase(
      async (client) =>
        (await client.query("SELECT current_setting('server_version_num') AS version")).rows[0]
          ?.version,
    );
    assert.equal(version, pinnedVersionNum);
  },
);

// ---------------------------------------------------------------------------
// Native migration conformance (ADR 0008 Decision 3, check 4): each fresh target is a database
// of this file's server, so the skip reason and server selection are the version test's.

const targets: NativeTargets = {
  skip: server.skip,
  withTarget: (body) =>
    server.withDatabase(async (client) => body((await server.cluster()).url(client.database!))),
};

migrationConformance("PostgreSQL", {
  dialect,
  executor,
  fromDatabaseSchema,
  schemas: conformanceSchemas,
  targets,
});

native("a url() target connects, passes the version check and sets up a transaction", async () => {
  const cluster = await server.cluster();
  const target = Effect.runSync(parseTarget(cluster.url(cluster.adminDatabase)));
  const client = await Effect.runPromise(openClient(target));
  try {
    await Effect.runPromise(verifyServerVersion(client, target));
    await client.query("BEGIN");
    await Effect.runPromise(setUpTransaction(client, target));
    const shown = async (name: string) =>
      (await client.query(`SHOW ${name}`)).rows[0]?.[name] as string;
    assert.equal(await shown("search_path"), "public");
    assert.equal(await shown("standard_conforming_strings"), "on");
    assert.equal(await shown("client_encoding"), "UTF8");
    assert.equal(await shown("check_function_bodies"), "off");
    assert.equal(await shown("lock_timeout"), "5s");
    await client.query("ROLLBACK");
    // SET LOCAL lasts until the end of the transaction only.
    assert.equal(await shown("lock_timeout"), "0");
    assert.equal(await shown("check_function_bodies"), "on");
  } finally {
    await client.end();
  }
});

// ---------------------------------------------------------------------------
// Live canonical model (ADR 0004 Decision 8, item 1).

const fixtures = new URL("../../postgresql/tests/fixtures/schema/valid/", import.meta.url);
const source = (file: string): string => readFileSync(new URL(file, fixtures), "utf8");
const valid = globSync("*.sql", { cwd: fixtures }).toSorted();

const declared = (text: string) =>
  Effect.runSync(
    Effect.gen(function* () {
      const statements = yield* dialect.parse(text);
      return yield* canonicalDatabaseSchema(yield* dialect.toDatabaseSchema(statements));
    }),
  );

/** Every user namespace, so that a check manages the whole database unless it names a scope. */
const userNamespaces = (client: pg.Client) => Effect.runPromise(listUserNamespaces(client));

const inspected = async (client: pg.Client) =>
  inspectDatabase(client, await userNamespaces(client));

/** The live canonical model and fingerprint, read in one transaction as the driver does. */
const read = async (client: pg.Client, managed?: readonly string[]) => {
  await client.query("BEGIN");
  try {
    await Effect.runPromise(setUpTransaction(client));
    const scope = managed ?? (await userNamespaces(client));
    const model = await Effect.runPromise(inspectDatabase(client, scope));
    const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
    // The previous search_path is restored.
    assert.equal((await client.query("SHOW search_path")).rows[0]?.search_path, "public");
    return { fingerprint, model };
  } finally {
    await client.query("COMMIT");
  }
};

const live = (text: string) =>
  server.withDatabase(async (client) => {
    await client.query(text);
    return read(client);
  });

const failure = async (text: string): Promise<string> =>
  server.withDatabase(async (client) => {
    await client.query(text);
    const result = await Effect.runPromise(Effect.flip(await inspected(client)));
    return result.message;
  });

native("range, multirange and tsvector columns introspect to the declared model", async () => {
  const types = [
    "int4range",
    "int8range",
    "numrange",
    "tsrange",
    "tstzrange",
    "daterange",
    "int4multirange",
    "int8multirange",
    "nummultirange",
    "tsmultirange",
    "tstzmultirange",
    "datemultirange",
    "tsvector",
  ];
  const text = `CREATE TABLE rel_t (a integer, ${types
    .flatMap((type, index) => [`c${index} ${type}`, `d${index} ${type}[]`])
    .join(", ")});`;
  const { model } = await live(text);
  assert.deepEqual(model, declared(text));
  assert.equal(JSON.stringify(model).includes('"tsvector"'), true);
});

test("the valid fixture corpus is not empty", () => {
  assert.ok(valid.length >= 5, String(valid.length));
});

for (const file of valid) {
  native(`${file}: the live canonical model equals the declared canonical model`, async () => {
    const text = source(file);
    const { model } = await live(text);
    assert.deepEqual(model, declared(text));
  });
}

native("an empty database has the canonical model of an empty schema", async () => {
  const { model } = await live("SELECT 1");
  assert.deepEqual(model, declared(""));
});

// ---------------------------------------------------------------------------
// Unsupported live objects.

const table = "CREATE TABLE t (a integer);";
const triggerFunction =
  "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';";
const triggered = `${table} ${triggerFunction}
  CREATE TRIGGER x BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();`;
const unsupportedCases: readonly (readonly [string, string])[] = [
  [
    "CREATE MATERIALIZED VIEW mv AS SELECT 1 AS a; CREATE INDEX i ON mv (a)",
    "index on materialized view public.mv.i",
  ],
  ["CREATE UNLOGGED SEQUENCE s", "unlogged sequence public.s"],
  [
    "CREATE TABLE t (a integer DEFAULT 1); CREATE SEQUENCE s; ALTER TABLE t ALTER a SET DEFAULT currval('s')",
    "default reading a sequence public.t.a",
  ],
  [
    "CREATE TABLE t (a bigint); CREATE SEQUENCE s; ALTER TABLE t ALTER a SET DEFAULT nextval('s') + 1",
    "default reading a sequence public.t.a",
  ],
  [
    "CREATE TABLE t (a bigint); CREATE SEQUENCE s; ALTER TABLE t ALTER a SET DEFAULT nextval('s'::text)",
    "default reading a sequence public.t.a",
  ],
  [
    "CREATE TABLE t (a bigint); CREATE SEQUENCE s; ALTER TABLE t ALTER a SET DEFAULT setval('s', 1)",
    "default reading a sequence public.t.a",
  ],
  [
    "CREATE TABLE t (a bigint); CREATE SEQUENCE s; ALTER TABLE t ALTER a SET DEFAULT nextval('s') + nextval('s')",
    "default reading a sequence public.t.a",
  ],
  ["CREATE TYPE pair AS (a integer, b integer)", "composite type public.pair"],
  ["CREATE TABLE p (a integer) PARTITION BY RANGE (a)", "partitioned table public.p"],
  ["CREATE UNLOGGED TABLE u (a integer)", "unlogged table public.u"],
  ["CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p)", "inheritance public.c"],
  [`${triggered} ALTER TABLE t DISABLE TRIGGER x`, "disabled trigger public.t.x"],
  [`${triggered} ALTER TABLE t ENABLE REPLICA TRIGGER x`, "replica trigger public.t.x"],
  [`${triggered} ALTER TABLE t ENABLE ALWAYS TRIGGER x`, "always-enabled trigger public.t.x"],
  [
    `${table} CREATE TABLE r (a integer); ${triggerFunction}
      CREATE CONSTRAINT TRIGGER x AFTER INSERT ON t FROM r FOR EACH ROW EXECUTE FUNCTION f()`,
    "constraint trigger with FROM public.t.x",
  ],
  [
    // A function of any extension; `plpgsql` is on every server.
    `${triggered} ALTER EXTENSION plpgsql ADD FUNCTION f()`,
    "trigger public.t.x calls function public.f owned by extension plpgsql",
  ],
  [`${table} CREATE RULE r AS ON INSERT TO t DO INSTEAD NOTHING`, "rule public.t.r"],
  [`${table} CREATE POLICY pol ON t USING (true)`, "policy public.t.pol"],
  [`${table} ALTER TABLE t ENABLE ROW LEVEL SECURITY`, "row-level security public.t"],
  ["CREATE PROCEDURE pr() LANGUAGE sql AS 'SELECT 1'", "procedure public.pr"],
  ["CREATE AGGREGATE total(integer) (SFUNC = int4pl, STYPE = integer)", "aggregate public.total"],
  [
    `CREATE FUNCTION w() RETURNS bigint LANGUAGE internal WINDOW AS 'window_row_number'`,
    "window function public.w",
  ],
  [
    `CREATE FUNCTION c(integer, integer) RETURNS integer LANGUAGE internal AS 'int4pl'`,
    "function public.c in language internal",
  ],
  [
    "CREATE FUNCTION f() RETURNS integer LANGUAGE sql RETURN 1",
    "function public.f with SQL-standard body",
  ],
  [
    "CREATE FUNCTION f() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; END",
    "function public.f with SQL-standard body",
  ],
  [
    "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql LEAKPROOF AS 'SELECT 1'",
    "leakproof function public.f",
  ],
  [
    "CREATE FUNCTION f(a text) RETURNS boolean LANGUAGE sql SUPPORT textlike_support AS 'SELECT true'",
    "function public.f with a SUPPORT function",
  ],
  [
    "CREATE FUNCTION f(VARIADIC a integer[]) RETURNS integer LANGUAGE sql AS 'SELECT 1'",
    "function public.f with a VARIADIC argument",
  ],
  [
    "CREATE FUNCTION f(a anyelement) RETURNS integer LANGUAGE sql AS 'SELECT 1'",
    "function public.f with polymorphic type anyelement",
  ],
  [
    "CREATE FUNCTION f(a anyarray) RETURNS anyelement LANGUAGE sql AS 'SELECT $1[1]'",
    "function public.f with polymorphic type anyarray",
  ],
  [
    `${table} CREATE FUNCTION f(a t) RETURNS integer LANGUAGE sql AS 'SELECT 1'`,
    "function public.f with argument type t",
  ],
  [
    `${table} CREATE FUNCTION f() RETURNS SETOF t LANGUAGE sql AS 'SELECT * FROM t'`,
    "function public.f with result type t",
  ],
  [
    "CREATE FUNCTION f() RETURNS TABLE (a inet) LANGUAGE sql AS 'SELECT NULL::inet'",
    "function public.f with result type inet",
  ],
  [
    "CREATE FUNCTION f() RETURNS record LANGUAGE sql AS 'SELECT 1'",
    "function public.f with result type record",
  ],
  [
    "CREATE FUNCTION f() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END'",
    "event_trigger function public.f",
  ],
  [
    "CREATE FUNCTION f() RETURNS integer LANGUAGE sql SET search_path = public SET work_mem = '1MB' AS 'SELECT 1'",
    "function public.f with configuration work_mem",
  ],
  [
    "CREATE SEQUENCE s; CREATE FUNCTION f(a bigint DEFAULT nextval('s')) RETURNS bigint LANGUAGE sql AS 'SELECT a'",
    "function public.f with an argument default reading a sequence",
  ],
  [
    // Any extension; no catalog extension provides an enum, and `plpgsql` is on every server.
    "CREATE TYPE mood AS ENUM ('ok'); ALTER EXTENSION plpgsql ADD TYPE mood",
    "type public.mood is owned by extension plpgsql",
  ],
  // A range type is named through its constructor functions, which are read first.
  ["CREATE TYPE span AS RANGE (subtype = integer)", "function public.span in language internal"],
  ["CREATE TYPE shell", "type public.shell"],
  ["CREATE TYPE mood AS ENUM ('ok'); CREATE DOMAIN good AS mood", "domain public.good"],
  [
    "CREATE SCHEMA app; CREATE TYPE app.mood AS ENUM ('ok'); CREATE DOMAIN app.good AS app.mood",
    "domain app.good",
  ],
  ["CREATE DOMAIN positive AS integer CHECK (VALUE > 0)", "domain public.positive"],
  [`CREATE COLLATION c2 FROM "C"`, "collation public.c2"],
  ["CREATE TABLE t (a inet)", "column type inet public.t.a"],
  ["CREATE TABLE t (a interval year)", "column type interval year public.t.a"],
  [
    // An access method outside the six built-in ones, as an extension would add.
    `${table} CREATE ACCESS METHOD hash2 TYPE INDEX HANDLER hashhandler;
      CREATE OPERATOR CLASS int4_hash2 DEFAULT FOR TYPE integer USING hash2 AS
        OPERATOR 1 =, FUNCTION 1 hashint4(integer);
      CREATE INDEX h ON t USING hash2 (a)`,
    "index public.h",
  ],
  [
    // An operator class outside the built-in ones, as an extension or a user would add.
    `${table} CREATE OPERATOR CLASS int4_hash2 FOR TYPE integer USING hash AS
        OPERATOR 1 =, FUNCTION 1 hashint4(integer);
      CREATE INDEX o ON t USING hash (a int4_hash2)`,
    "index public.o",
  ],
  [
    `${table} CREATE INDEX o ON t USING brin (a int4_bloom_ops(false_positive_rate = 0.05))`,
    "index public.o",
  ],
  // INCLUDE is modelled (ADR 0020 Decision 4); what follows it still is not.
  [`${table} CREATE INDEX i ON t (a) INCLUDE (a) WITH (fillfactor = 50)`, "index public.i"],
  [`${table} CREATE INDEX i ON t (a) WITH (fillfactor = 50)`, "index public.i"],
  [`${table} CREATE UNIQUE INDEX i ON t (a) NULLS NOT DISTINCT`, "index public.i"],
  [
    "CREATE OPERATOR public.=== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = int4eq)",
    "operator public.===",
  ],
  [
    `CREATE OPERATOR CLASS int4_hash2 FOR TYPE integer USING hash AS
      OPERATOR 1 =, FUNCTION 1 hashint4(integer)`,
    "operator class public.int4_hash2",
  ],
  ["CREATE OPERATOR FAMILY fam USING btree", "operator family public.fam"],
  [
    "CREATE TEXT SEARCH CONFIGURATION my_cfg (COPY = simple)",
    "text search configuration public.my_cfg",
  ],
  [
    "CREATE TEXT SEARCH DICTIONARY my_dict (TEMPLATE = simple)",
    "text search dictionary public.my_dict",
  ],
  [
    `CREATE TEXT SEARCH PARSER my_parser (START = prsd_start, GETTOKEN = prsd_nexttoken,
      END = prsd_end, LEXTYPES = prsd_lextype)`,
    "text search parser public.my_parser",
  ],
  [
    "CREATE TEXT SEARCH TEMPLATE my_template (LEXIZE = dsimple_lexize)",
    "text search template public.my_template",
  ],
  [
    "CREATE CONVERSION my_conversion FOR 'UTF8' TO 'LATIN1' FROM utf8_to_iso8859_1",
    "conversion public.my_conversion",
  ],
  [
    "CREATE TABLE t (a integer, b integer); CREATE STATISTICS st ON a, b FROM t",
    "extended statistics public.st",
  ],
  [`CREATE TABLE t (a integer, EXCLUDE USING btree (a WITH =))`, "constraint public.t.t_a_excl"],
];

for (const [text, object] of unsupportedCases) {
  native(`introspection refuses an unsupported ${object}`, async () => {
    assert.equal(await failure(text), `Unsupported live schema object ${object}`);
  });
}

native(
  "introspection reads not valid and not enforced check and foreign key constraints",
  async () => {
    const text = `CREATE TABLE p (id integer PRIMARY KEY);
    CREATE TABLE t (a integer, b integer,
      CONSTRAINT c_valid CHECK (a > 0),
      CONSTRAINT c_not_valid CHECK (a > 1) NOT VALID,
      CONSTRAINT c_not_enforced CHECK (a > 2) NOT ENFORCED,
      CONSTRAINT f_not_valid FOREIGN KEY (b) REFERENCES p (id) NOT VALID,
      CONSTRAINT f_not_enforced FOREIGN KEY (a) REFERENCES p (id) NOT ENFORCED)`;
    const { model } = await live(text);
    assert.deepEqual(model, declared(text));
    const constraints = JSON.stringify(model);
    assert.match(constraints, /"notValid":true/);
    assert.match(constraints, /"notEnforced":true/);
  },
);

native("introspection reads NOT VALID and NO INHERIT NOT NULL and extract round-trips them", () =>
  server.withDatabase(async (client) => {
    const text = `CREATE TABLE t (a integer, b integer CONSTRAINT t_b_not_null NOT NULL NO INHERIT, c integer NOT NULL);
      ALTER TABLE t ADD CONSTRAINT t_a_not_null NOT NULL a NOT VALID`;
    await client.query(text);
    const { model } = await read(client);
    const expected = declared(text);
    assert.deepEqual(model, expected);
    const columns = Object.fromEntries(
      model.tables[0]!.columns.map((c) => [c.name, c.constraints]),
    );
    assert.deepEqual(columns["a"], [{ kind: "NotNull", properties: { notValid: true } }]);
    assert.deepEqual(columns["b"], [{ kind: "NotNull", properties: { noInherit: true } }]);
    assert.deepEqual(columns["c"], [{ kind: "NotNull", properties: {} }]);
    // The verifier's comparison finds no difference.
    assert.equal((await Effect.runPromise(diffDatabases(expected, model))).changes.length, 0);
    const target = await urlOf(client);
    const { parts } = await Effect.runPromise(
      executor.extract!(target, { managedSchemas: ["public"] }),
    );
    assert.deepEqual(declared(parts.map(({ sql }) => sql).join("\n")), expected);
  }),
);

native("introspection reads an UNLOGGED identity sequence of a logged table", () =>
  server.withDatabase(async (client) => {
    const text = `CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY (UNLOGGED), b integer GENERATED BY DEFAULT AS IDENTITY)`;
    await client.query(text);
    const { model } = await read(client);
    const expected = declared(text);
    assert.deepEqual(model, expected);
    const columns = Object.fromEntries(
      model.tables[0]!.columns.map((c) => [c.name, JSON.stringify(c.constraints)]),
    );
    assert.match(columns["a"]!, /"sequencePersistence":"unlogged"/);
    assert.doesNotMatch(columns["b"]!, /sequencePersistence/);
    assert.equal((await Effect.runPromise(diffDatabases(expected, model))).changes.length, 0);
    const target = await urlOf(client);
    const { parts } = await Effect.runPromise(
      executor.extract!(target, { managedSchemas: ["public"] }),
    );
    assert.deepEqual(declared(parts.map(({ sql }) => sql).join("\n")), expected);
  }),
);

native("introspection ignores grants", async () => {
  const text = "CREATE SCHEMA app; CREATE TABLE app.t (a integer PRIMARY KEY)";
  const { model } = await live(`${text};
    GRANT USAGE ON SCHEMA app TO PUBLIC; GRANT SELECT ON app.t TO PUBLIC`);
  assert.deepEqual(model, declared(text));
});

// ---------------------------------------------------------------------------
// Comments (ADR 0029 Decision 4).

/** `model` without extension versions, which declared models do not pin. */
const unversioned = (model: DatabaseSchema): DatabaseSchema =>
  model.extensions === undefined
    ? model
    : { ...model, extensions: model.extensions.map(({ version: _, ...rest }) => rest) };

/** A comment on every target kind (ADR 0029 Decision 1). */
const commented = `
CREATE SCHEMA app;
CREATE EXTENSION citext;
CREATE TYPE app.mood AS ENUM ('ok');
CREATE SEQUENCE app.counter;
CREATE FUNCTION app.f(x integer, y public.citext) RETURNS integer LANGUAGE sql AS 'select 1';
CREATE FUNCTION app.f(x integer) RETURNS integer LANGUAGE sql AS 'select 1';
CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end';
CREATE TABLE app.t (
  id serial,
  a integer CHECK (a > 0),
  b integer,
  PRIMARY KEY (id),
  UNIQUE (a),
  FOREIGN KEY (b) REFERENCES app.t (id)
);
CREATE INDEX t_b ON app.t (b);
CREATE VIEW app.v AS SELECT t.a, t.b AS other FROM app.t;
CREATE MATERIALIZED VIEW app.m AS SELECT t.a FROM app.t;
CREATE TRIGGER touched BEFORE UPDATE ON app.t FOR EACH ROW EXECUTE FUNCTION app.touch();
COMMENT ON SCHEMA public IS 'the public schema';
COMMENT ON SCHEMA app IS 'schema';
COMMENT ON EXTENSION citext IS 'extension';
COMMENT ON TYPE app.mood IS 'type';
COMMENT ON SEQUENCE app.counter IS 'sequence';
COMMENT ON SEQUENCE app.t_id_seq IS 'serial';
COMMENT ON FUNCTION app.f(integer, public.citext) IS 'function';
COMMENT ON TABLE app.t IS 'table';
COMMENT ON COLUMN app.t.a IS 'column';
COMMENT ON CONSTRAINT t_pkey ON app.t IS 'primary key';
COMMENT ON CONSTRAINT t_a_check ON app.t IS 'check';
COMMENT ON CONSTRAINT t_a_key ON app.t IS 'unique';
COMMENT ON CONSTRAINT t_b_fkey ON app.t IS 'foreign key';
COMMENT ON INDEX app.t_b IS 'index';
COMMENT ON VIEW app.v IS 'view';
COMMENT ON COLUMN app.v.other IS 'view column';
COMMENT ON MATERIALIZED VIEW app.m IS 'materialized view';
COMMENT ON COLUMN app.m.a IS 'materialized column';
COMMENT ON TRIGGER touched ON app.t IS 'trigger';
`;

/** Quoted names, and texts with quotes, backslashes, dollars and line breaks. */
const quotedComments = `
CREATE SCHEMA "My App";
CREATE TABLE "My App"."order" ("Group" integer CONSTRAINT "A Check" CHECK ("Group" > 0), b text);
CREATE INDEX "An Index" ON "My App"."order" ("Group");
COMMENT ON SCHEMA "My App" IS 'it''s a "schema"';
COMMENT ON TABLE "My App"."order" IS 'first
  second */ -- end
';
COMMENT ON COLUMN "My App"."order"."Group" IS E'windows\\r\\nline\\ttab \\\\n';
COMMENT ON COLUMN "My App"."order".b IS ' ';
COMMENT ON CONSTRAINT "A Check" ON "My App"."order" IS $note$$$ nested $$$note$;
COMMENT ON INDEX "My App"."An Index" IS 'é 漢 🎉';
`;

/** The comments PostgreSQL already gives: the model holds none. */
const defaultComments = `
CREATE EXTENSION citext;
COMMENT ON SCHEMA public IS 'standard public schema';
COMMENT ON EXTENSION citext IS 'data type for case-insensitive character strings';
`;

for (const [name, text] of Object.entries({ commented, defaultComments, quotedComments })) {
  native(`comments: the live model of ${name} equals the declared model`, async () => {
    const { fingerprint, model } = await live(text);
    assert.deepEqual(unversioned(model), declared(text));
    assert.deepEqual(JSON.parse(JSON.stringify(fingerprint)), fingerprint);
    if (name === "defaultComments") {
      assert.deepEqual(fingerprint.comments, []);
    }
  });
}

native("comments: the fingerprint has one row per comment, by names", async () => {
  const { fingerprint } = await live(`CREATE SCHEMA app;
    CREATE FUNCTION app.f(x integer) RETURNS integer LANGUAGE sql AS 'SELECT 1';
    CREATE TABLE app.t (a integer CONSTRAINT k CHECK (a > 0));
    COMMENT ON FUNCTION app.f(integer) IS 'function';
    COMMENT ON COLUMN app.t.a IS 'column';
    COMMENT ON CONSTRAINT k ON app.t IS 'constraint'`);
  assert.deepEqual(fingerprint.comments, [
    { comment: "column", kind: "column", name: "t", schema: "app", sub: "a" },
    { comment: "constraint", kind: "constraint", name: "t", schema: "app", sub: "k" },
    { comment: "function", kind: "function", name: "f", schema: "app", sub: "x integer" },
  ]);
});

native("comments: missing default comments read as none", async () => {
  const text = "CREATE EXTENSION citext";
  const { fingerprint, model } = await live(`${text};
    COMMENT ON EXTENSION citext IS NULL; COMMENT ON SCHEMA public IS NULL`);
  assert.deepEqual(unversioned(model), declared(text));
  assert.deepEqual(fingerprint.comments, []);
});

native("comments: those of extension-owned and unmanaged objects are not read", async () => {
  await server.withDatabase(async (client) => {
    await client.query(`CREATE EXTENSION citext;
      COMMENT ON TYPE public.citext IS 'member type';
      COMMENT ON FUNCTION public.citext_cmp(public.citext, public.citext) IS 'member function';
      CREATE TABLE owned (a integer);
      ALTER EXTENSION citext ADD TABLE owned;
      COMMENT ON TABLE owned IS 'member table';
      COMMENT ON COLUMN owned.a IS 'member column';
      CREATE SCHEMA auth;
      CREATE TABLE auth.users (id integer PRIMARY KEY);
      COMMENT ON SCHEMA auth IS 'external schema';
      COMMENT ON TABLE auth.users IS 'external table';
      COMMENT ON COLUMN auth.users.id IS 'external column';
      COMMENT ON INDEX auth.users_pkey IS 'external index'`);
    const { fingerprint, model } = await read(client, ["public"]);
    assert.deepEqual(unversioned(model), declared("CREATE EXTENSION citext"));
    assert.deepEqual(fingerprint.comments, []);
  });
});

const unrepresentableComments: readonly (readonly [string, string])[] = [
  [
    "CREATE TABLE t (a integer NOT NULL); COMMENT ON CONSTRAINT t_a_not_null ON t IS 'x'",
    "comment on constraint public.t.t_a_not_null cannot be represented: it is a NOT NULL constraint; remove the comment",
  ],
  [
    "CREATE TABLE t (a integer PRIMARY KEY); COMMENT ON INDEX t_pkey IS 'x'",
    "comment on index public.t_pkey cannot be represented: it is the index of constraint t_pkey; remove the comment, or comment on the constraint",
  ],
  [
    "CREATE TABLE t (a integer UNIQUE); COMMENT ON INDEX t_a_key IS 'x'",
    "comment on index public.t_a_key cannot be represented: it is the index of constraint t_a_key; remove the comment, or comment on the constraint",
  ],
  [
    "CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY); COMMENT ON SEQUENCE t_a_seq IS 'x'",
    "comment on sequence public.t_a_seq cannot be represented: it is the sequence of an identity column; remove it",
  ],
  [
    `${triggerFunction} ${table} CREATE CONSTRAINT TRIGGER x AFTER INSERT ON t
      FOR EACH ROW EXECUTE FUNCTION f(); COMMENT ON CONSTRAINT x ON t IS 'x'`,
    "comment on constraint public.t.x cannot be represented: it belongs to a constraint trigger; remove the comment, or comment on the trigger",
  ],
];

for (const [text, message] of unrepresentableComments) {
  native(`introspection refuses a ${message.split(":")[0]}`, async () => {
    assert.equal(await failure(text), message);
  });
}

// ---------------------------------------------------------------------------
// Exclusions: the history table, its constraints and index, and the session's temporary schema.

const historyTable = `CREATE TABLE public."__uncutsql_migrations" (
  id integer CONSTRAINT "__uncutsql_migrations_pkey" PRIMARY KEY CHECK (id > 0),
  sha256 text NOT NULL,
  dialect text NOT NULL,
  format_version integer NOT NULL,
  database_json text NOT NULL,
  catalog_json text NOT NULL,
  server_version_num integer NOT NULL,
  applied_at timestamptz NOT NULL
)`;

native("the history table and the session's temporary objects are excluded", async () => {
  const text = source("table-constraints.sql");
  const plain = await live(text);
  const extended = await server.withDatabase(async (client) => {
    await client.query(text);
    await client.query(historyTable);
    await client.query(
      "CREATE TEMPORARY TABLE scratch (a integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, b inet)",
    );
    await client.query("CREATE INDEX ON scratch (b)");
    await client.query("CREATE TEMPORARY VIEW scratch_view AS SELECT a FROM scratch");
    return read(client);
  });
  assert.deepEqual(extended.model, plain.model);
  assert.deepEqual(extended.model, declared(text));
  assert.deepEqual(extended.fingerprint, plain.fingerprint);
});

// ---------------------------------------------------------------------------
// Catalog fingerprint (ADR 0004 Decision 8, item 2).

for (const file of valid) {
  native(`${file}: the fingerprint is stable across databases and no-op transactions`, async () => {
    const text = source(file);
    const first = await live(text);
    const second = await server.withDatabase(async (client) => {
      await client.query(text);
      const before = await read(client);
      await client.query("BEGIN");
      await client.query("CREATE TABLE no_op (a integer GENERATED ALWAYS AS IDENTITY)");
      await client.query("DROP TABLE no_op");
      await client.query("COMMIT");
      await client.query("BEGIN; SELECT 1; COMMIT");
      const after = await read(client);
      assert.deepEqual(after, before);
      return after;
    });
    assert.deepEqual(second.fingerprint, first.fingerprint);
    // JSON-safe, for `catalog_json`.
    assert.deepEqual(JSON.parse(JSON.stringify(first.fingerprint)), first.fingerprint);
  });
}

native(
  "the fingerprint tells apart what the canonical model drops, the canonical model does not",
  async () => {
    const base = `CREATE TABLE t (a integer NOT NULL DEFAULT 1 CHECK (a > 0),
      b integer GENERATED ALWAYS AS (a * 2) STORED);
      CREATE INDEX i ON t ((a + 1)) WHERE a > 5;
      CREATE VIEW v AS SELECT a FROM t WHERE a > 1`;
    const reference = await live(base);
    assert.ok(
      reference.fingerprint.constraints.some(
        (row) => row["type"] === "n" && row["name"] === "t_a_not_null",
      ),
    );
    for (const changed of [
      base.replace("DEFAULT 1", "DEFAULT 2"),
      base.replace("a > 0", "a >= 0"),
      base.replace("a * 2", "a * 3"),
      base.replace("(a + 1)", "(a + 2)"),
      base.replace("a > 5", "a > 6"),
      base.replace("a > 1", "a > 2"),
      `${base}; ALTER TABLE t RENAME CONSTRAINT t_a_not_null TO a_present`,
    ]) {
      const other = await live(changed);
      assert.deepEqual(other.model, reference.model, changed);
      assert.notDeepEqual(other.fingerprint, reference.fingerprint, changed);
    }
  },
);

native("the fingerprint uses ordinal positions and shows identity sequence names", async () => {
  const reference = await live("CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY, b text)");
  // Attnum 3 for `b`, and the same sequence name once the other one is dropped.
  const other =
    await live(`CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY, x integer, b text);
    ALTER TABLE t DROP COLUMN x`);
  assert.deepEqual(other.fingerprint, reference.fingerprint);
  // The sequence name is state: another name shows in the fingerprint.
  const renamed = await live(`CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY, b text);
    ALTER SEQUENCE t_a_seq RENAME TO n`);
  assert.notDeepEqual(renamed.fingerprint, reference.fingerprint);
  assert.equal(renamed.fingerprint.identitySequences[0]?.["name"], "n");
  assert.ok(!reference.fingerprint.relations.some((row) => row["kind"] === "S"));
  assert.equal(reference.fingerprint.identitySequences.length, 1);
});

native("the fingerprint is read inside a transaction only", async () => {
  await server.withDatabase(async (client) => {
    const error = await Effect.runPromise(Effect.flip(catalogFingerprint(client, ["public"])));
    assert.match(error.message, /inside a transaction/);
  });
});

// ---------------------------------------------------------------------------
// Sequences (ADR 0022 Decision 6).

// The three spellings of P10 for the same model.
const serialSpelling = "CREATE TABLE t (id serial PRIMARY KEY, v text);";
const explicitSpelling = `CREATE SEQUENCE t_id_seq AS integer OWNED BY NONE;
  CREATE TABLE t (id integer DEFAULT nextval('t_id_seq'::regclass) NOT NULL PRIMARY KEY, v text);
  ALTER SEQUENCE t_id_seq OWNED BY t.id;`;
const dumpSpelling = `CREATE TABLE public.t (id integer NOT NULL, v text);
  CREATE SEQUENCE public.t_id_seq AS integer START WITH 1 INCREMENT BY 1 NO MINVALUE NO MAXVALUE CACHE 1;
  ALTER SEQUENCE public.t_id_seq OWNED BY public.t.id;
  ALTER TABLE ONLY public.t ALTER COLUMN id SET DEFAULT nextval('public.t_id_seq'::regclass);
  ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey PRIMARY KEY (id);`;

for (const [name, text] of [
  ["serial", serialSpelling],
  ["explicit", explicitSpelling],
  ["pg_dump", dumpSpelling],
] as const) {
  native(
    `sequences: the ${name} spelling introspects to the model of toDatabaseSchema`,
    async () => {
      const { model } = await live(text);
      assert.deepEqual(model, declared(serialSpelling));
      assert.deepEqual(model.sequences, [
        {
          definition: { dataType: "integer" },
          identity: { name: "t_id_seq", schema: "public" },
          name: "t_id_seq",
          owner: { column: "id", table: { name: "t", schema: "public" } },
        },
      ]);
    },
  );
}

native("sequences: schema-qualified and mixed-case names, parameters and no owner", async () => {
  const text = `CREATE SCHEMA "Ap"; CREATE SCHEMA other;
    CREATE SEQUENCE "Ap"."My Seq" AS smallint INCREMENT BY -2 MINVALUE -100 MAXVALUE 50 START 10 CACHE 5 CYCLE;
    CREATE SEQUENCE other.free AS bigint;
    CREATE TABLE "Ap"."T" ("Id" bigserial PRIMARY KEY, n bigint DEFAULT nextval('"Ap"."My Seq"'::regclass));`;
  const { model } = await live(text);
  assert.deepEqual(model, declared(text));
  const mine = model.sequences?.find((sequence) => sequence.name === "My Seq");
  assert.deepEqual(mine?.definition, {
    cache: "5",
    cycle: true,
    dataType: "smallint",
    increment: "-2",
    maxValue: "50",
    minValue: "-100",
    start: "10",
  });
  assert.equal(mine?.owner, undefined);
  assert.equal(model.sequences?.length, 3);
});

native("sequences: identity sequences stay inside their columns", async () => {
  const text = "CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY, b serial);";
  const { model } = await live(text);
  assert.deepEqual(model, declared(text));
  assert.deepEqual(
    model.sequences?.map((sequence) => sequence.name),
    ["t_b_seq"],
  );
});

native("sequences: a sequence owned by a view column is refused by name", async () => {
  const message = await server.withDatabase(async (client) => {
    await client.query("CREATE TABLE t (a integer); CREATE VIEW v AS SELECT a FROM t");
    await client.query("CREATE SEQUENCE p");
    // PostgreSQL's own commands refuse a view owner: the dependency is written as a superuser.
    await client.query(`INSERT INTO pg_depend VALUES ('pg_class'::regclass, 'p'::regclass, 0,
      'pg_class'::regclass, 'v'::regclass, 1, 'a')`);
    return (await Effect.runPromise(Effect.flip(await inspected(client)))).message;
  });
  assert.equal(message, "Unsupported live schema object sequence public.p owned by a view column");
});

native(
  "sequences: drift on a changed parameter, a changed owner, added and removed sequences",
  async () => {
    const base = "CREATE TABLE t (a integer, b integer); CREATE SEQUENCE s OWNED BY t.a;";
    const reference = await live(base);
    // The verifier's direction: expected (the applied model) against the live one.
    const changes = (other: DatabaseSchema) =>
      Effect.runSync(diffDatabases(reference.model, other)).changes.map((change) => change._tag);
    assert.deepEqual(changes((await live(base)).model), []);
    for (const [changed, tags] of [
      [base.replace("s OWNED", "s INCREMENT BY 2 OWNED"), ["SequenceChanged"]],
      [base.replace("t.a", "t.b"), ["SequenceChanged"]],
      [base.replace(" OWNED BY t.a", ""), ["SequenceChanged"]],
      [`${base} CREATE SEQUENCE extra;`, ["SequenceAdded"]],
      [base.replace("CREATE SEQUENCE s OWNED BY t.a;", ""), ["SequenceRemoved"]],
    ] as const) {
      const other = await live(changed);
      assert.deepEqual(changes(other.model), tags, changed);
      assert.notDeepEqual(other.fingerprint, reference.fingerprint, changed);
    }
  },
);

native("sequences: the current value is data and does not change the fingerprint", async () => {
  const before = await live("CREATE SEQUENCE s;");
  const after = await server.withDatabase(async (client) => {
    await client.query("CREATE SEQUENCE s; SELECT nextval('s'), nextval('s')");
    return read(client);
  });
  assert.deepEqual(after, before);
});

// ---------------------------------------------------------------------------
// Functions (ADR 0023 Decision 7).

const sqlFunction = (name: string, clauses: string, body = "'SELECT 1'") =>
  `CREATE FUNCTION ${name}() RETURNS integer LANGUAGE sql ${clauses} AS ${body};`;

const roundTrips: readonly (readonly [string, string])[] = [
  [
    "volatility, strictness, security and parallel safety",
    [
      sqlFunction("a", "IMMUTABLE STRICT SECURITY DEFINER PARALLEL SAFE"),
      sqlFunction("b", "STABLE RETURNS NULL ON NULL INPUT EXTERNAL SECURITY DEFINER"),
      sqlFunction("c", "VOLATILE CALLED ON NULL INPUT SECURITY INVOKER PARALLEL UNSAFE"),
      sqlFunction("d", "PARALLEL RESTRICTED EXTERNAL SECURITY INVOKER"),
    ].join("\n"),
  ],
  [
    "cost and rows",
    [
      sqlFunction("a", "COST 100"),
      sqlFunction("b", "COST 0.5"),
      sqlFunction("c", "COST 1e6"),
      sqlFunction("d", "COST 1234567"),
      sqlFunction("e", "COST 0.00001"),
      "CREATE FUNCTION f() RETURNS SETOF integer LANGUAGE sql ROWS 1000 AS 'SELECT 1';",
      "CREATE FUNCTION g() RETURNS SETOF integer LANGUAGE sql ROWS 1 AS 'SELECT 1';",
      "CREATE FUNCTION h() RETURNS TABLE (a integer) LANGUAGE sql ROWS 2500000 AS 'SELECT 1';",
    ].join("\n"),
  ],
  [
    "search_path",
    `CREATE SCHEMA app;
    ${sqlFunction("a", "SET search_path = app, public")}
    ${sqlFunction("b", "SET search_path TO 'App', \"Mixed\", 'x y', 'a,b', 'q\"q'")}
    ${sqlFunction("c", "SET search_path TO ''")}
    ${sqlFunction("d", 'SET search_path = "$user", PUBLIC, pg_temp, "select"')}`,
  ],
  [
    "body quoting",
    [
      sqlFunction("a", "", "$$\n\n  SELECT 1 -- note  \n\n$$"),
      sqlFunction("b", "", "$$SELECT\r\n1\r\n$$"),
      sqlFunction("c", "", "$_$SELECT length($$a$$)$_$"),
      sqlFunction("d", "", "$Tag$SELECT length($tag$x$tag$)$Tag$"),
      sqlFunction("e", "", "'SELECT length(''it''''s'')'"),
      sqlFunction("f", "", "E'SELECT\\n\\t1'"),
      sqlFunction("g", "", "$$SELECT length('é \\ ✓')$$"),
    ].join("\n"),
  ],
  [
    "arguments, results, overloads and names",
    `CREATE SCHEMA "Ap";
    CREATE FUNCTION f(integer) RETURNS integer LANGUAGE 'sql' AS 'SELECT $1';
    CREATE FUNCTION f(text, b integer = 2) RETURNS integer LANGUAGE sql AS 'SELECT b';
    CREATE FUNCTION f(a integer, b integer) RETURNS integer LANGUAGE sql AS 'SELECT a';
    CREATE FUNCTION f() RETURNS void LANGUAGE sql AS '';
    CREATE FUNCTION "Ap"."Mixed Name"("A b" integer DEFAULT 1, IN c text DEFAULT 'x, y')
      RETURNS text LANGUAGE sql AS 'SELECT c';
    CREATE FUNCTION g(INOUT a bigint, OUT b text, c integer DEFAULT 3, OUT d boolean)
      LANGUAGE sql AS 'SELECT a, ''b'', true';
    CREATE FUNCTION h(OUT a integer, OUT b integer) RETURNS SETOF record LANGUAGE sql
      AS 'SELECT 1, 2';
    CREATE FUNCTION i(INOUT integer) RETURNS integer LANGUAGE sql AS 'SELECT $1';
    CREATE FUNCTION j() RETURNS TABLE ("Id" integer) LANGUAGE sql AS 'SELECT 1';
    CREATE FUNCTION k(n integer) RETURNS TABLE (id integer, tags text[]) LANGUAGE sql
      AS 'SELECT n, ARRAY[''a'']';
    CREATE FUNCTION l() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';`,
  ],
  [
    "every column type and arrays",
    `CREATE FUNCTION every(a bigint, b boolean, c bytea, d character(3), e character varying(9),
      f date, g double precision, h integer, i interval, j json, k jsonb, l numeric(10, 2),
      m real, n smallint, o text, p timestamp, q timestamptz, r time, s timetz, t uuid,
      u varchar(2)[], v timestamp(3) with time zone[][]) RETURNS character(4)[]
      LANGUAGE sql AS 'SELECT NULL::character(4)[]';`,
  ],
];

for (const [name, text] of roundTrips) {
  native(`functions: ${name} introspect to the model of toDatabaseSchema`, async () => {
    const { model } = await live(text);
    assert.ok(model.functions!.length > 0);
    assert.deepEqual(model, declared(text));
  });
}

native("functions: drift on a body or attribute change, added and removed functions", async () => {
  const base = `CREATE FUNCTION f(a integer DEFAULT 1) RETURNS integer LANGUAGE sql AS 'SELECT a';`;
  const reference = await live(base);
  const changes = (other: DatabaseSchema) =>
    Effect.runSync(diffDatabases(reference.model, other)).changes.map((change) => change._tag);
  assert.deepEqual(changes((await live(base)).model), []);
  for (const [changed, tags] of [
    [base.replace("SELECT a", "SELECT a "), ["FunctionChanged"]],
    [base.replace("sql", "sql STABLE"), ["FunctionChanged"]],
    [base.replace("sql", "sql SET search_path = public"), ["FunctionChanged"]],
    [`${base} ${sqlFunction("extra", "")}`, ["FunctionAdded"]],
    ["", ["FunctionRemoved"]],
  ] as const) {
    const other = await live(changed || "SELECT 1");
    assert.deepEqual(changes(other.model), tags, changed);
    assert.notDeepEqual(other.fingerprint.functions, reference.fingerprint.functions, changed);
  }
  // The model keeps only the presence of an argument default; the fingerprint its expression.
  const other = await live(base.replace("DEFAULT 1", "DEFAULT 2"));
  assert.deepEqual(other.model, reference.model);
  assert.notDeepEqual(other.fingerprint.functions, reference.fingerprint.functions);
});

native("functions: the fingerprint holds qualified names and no OIDs", async () => {
  const text = `CREATE FUNCTION seed() RETURNS integer LANGUAGE sql AS 'SELECT 7';
    CREATE FUNCTION f(a integer DEFAULT seed()) RETURNS integer LANGUAGE sql AS 'SELECT a';`;
  const first = await live(text);
  const second = await server.withDatabase(async (client) => {
    // Shifts the OIDs of the functions that follow.
    await client.query("CREATE TABLE gap (a integer); DROP TABLE gap");
    await client.query(text);
    return read(client);
  });
  assert.deepEqual(second.fingerprint, first.fingerprint);
  assert.equal(first.fingerprint.functions[0]!["arguments"], "a integer DEFAULT public.seed()");
});

// ---------------------------------------------------------------------------
// Managed scope and extension-owned objects (ADR 0024 Decision 4).

const extensions = [
  "pgcrypto",
  "citext",
  "uuid-ossp",
  "pg_trgm",
  "btree_gist",
  "hstore",
  "pg_stat_statements",
] as const;

/** A native check that is skipped when the server lacks one of the `required` extensions. */
const withAvailableExtensions = (
  name: string,
  required: readonly string[],
  body: (client: pg.Client) => Promise<void>,
): void => {
  test(name, { skip: server.skip }, async (context) => {
    await server.withDatabase(async (client) => {
      const { rows } = await client.query("SELECT name FROM pg_available_extensions");
      const available = new Set(rows.map((row) => row.name as string));
      const missing = required.filter((extension) => !available.has(extension));
      if (missing.length > 0) {
        context.skip(`not available on this server: ${missing.join(", ")}`);
        return;
      }
      await body(client);
    });
  });
};

/** The same check, on a database with the `required` extensions installed in `public`. */
const withExtensions = (
  name: string,
  required: readonly string[],
  body: (client: pg.Client) => Promise<void>,
): void => {
  withAvailableExtensions(name, required, async (client) => {
    for (const extension of required) {
      await client.query(`CREATE EXTENSION "${extension}"`);
    }
    await body(client);
  });
};

/** The installed version of each extension, by name. */
const installedVersions = async (client: pg.Client): Promise<ReadonlyMap<string, string>> => {
  const { rows } = await client.query("SELECT extname, extversion FROM pg_extension");
  return new Map(rows.map((row) => [row.extname as string, row.extversion as string]));
};

withExtensions(
  "extensions in public are introspected, their objects are not",
  extensions,
  async (client) => {
    const versions = await installedVersions(client);
    const { fingerprint, model } = await read(client, ["public"]);
    assert.deepEqual(model, {
      ...declared(""),
      extensions: [...extensions]
        .toSorted()
        .map((name) => ({ name, schema: "public", version: versions.get(name)! })),
    });
    assert.deepEqual(fingerprint, {
      ...emptyFingerprint,
      extensions: [...extensions]
        .toSorted()
        .map((name) => ({ name, schema: "public", version: versions.get(name)! })),
    });
  },
);

withExtensions(
  "relations and composite types added to an extension go with their attached rows",
  ["citext"],
  async (client) => {
    await client.query(`CREATE TABLE owned (a serial PRIMARY KEY, b integer CHECK (b > 0));
      CREATE INDEX owned_b ON owned (b);
      CREATE TRIGGER tr BEFORE UPDATE ON owned FOR EACH ROW
        EXECUTE FUNCTION suppress_redundant_updates_trigger();
      CREATE POLICY pol ON owned USING (true);
      CREATE RULE r AS ON DELETE TO owned DO INSTEAD NOTHING;
      CREATE TYPE pair AS (a integer);
      ALTER EXTENSION citext ADD SEQUENCE owned_a_seq;
      ALTER EXTENSION citext ADD TABLE owned;
      ALTER EXTENSION citext ADD TYPE pair`);
    const { fingerprint, model } = await read(client, ["public"]);
    assert.deepEqual(model.tables, []);
    assert.deepEqual(model.sequences, undefined);
    assert.deepEqual(
      model.extensions?.map((extension) => extension.name),
      ["citext"],
    );
    assert.deepEqual(fingerprint, {
      ...emptyFingerprint,
      extensions: [
        {
          name: "citext",
          schema: "public",
          version: (await installedVersions(client)).get("citext")!,
        },
      ],
    });
  },
);

// ---------------------------------------------------------------------------
// Extension types, access methods and operator classes (ADR 0026 Decision 6).

/** A model without the live versions of its extensions, which the test schemas do not pin. */
const unpinned = (model: DatabaseSchema): DatabaseSchema => ({
  ...model,
  ...(model.extensions === undefined
    ? {}
    : { extensions: model.extensions.map(({ name, schema }) => ({ name, schema: schema! })) }),
});

/** The model of the statements `fromDatabaseSchema` writes for `model`, as formatted text. */
const rewritten = (model: DatabaseSchema) =>
  Effect.runSync(
    Effect.gen(function* () {
      const text = yield* dialect.format(yield* fromDatabaseSchema(model));
      return yield* canonicalDatabaseSchema(
        yield* dialect.toDatabaseSchema(yield* dialect.parse(text)),
      );
    }),
  );

/**
 * Invariant 7 for a schema with defaults or indexes, whose expressions a live model does not
 * hold: the declared model with the live extensions, versions included, written and read back.
 */
const rewrittenWithLiveExtensions = (text: string, model: DatabaseSchema) => {
  const source = modelOf(text);
  return rewritten({
    ...source,
    ...(model.extensions === undefined ? {} : { extensions: model.extensions }),
  });
};

const publicExtensions = ["btree_gist", "citext", "hstore", "pg_trgm", "uuid-ossp"] as const;

const typedSchema = `CREATE TABLE users (
    id integer PRIMARY KEY,
    login citext NOT NULL,
    aliases citext[],
    attributes hstore,
    history hstore[]
  );
  CREATE FUNCTION login_of(value citext, others citext[]) RETURNS citext
    LANGUAGE sql IMMUTABLE AS 'SELECT value';
  CREATE FUNCTION pairs(OUT key citext, OUT value hstore) RETURNS record
    LANGUAGE sql AS 'SELECT NULL::citext, NULL::hstore';
  CREATE FUNCTION listing() RETURNS TABLE (login citext) LANGUAGE sql AS 'SELECT NULL::citext'`;

const indexedSchema = `CREATE TABLE posts (
    id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
    title text NOT NULL,
    login citext,
    rank integer
  );
  CREATE INDEX posts_login ON posts (login);
  CREATE INDEX posts_rank ON posts USING gist (rank gist_int4_ops);
  CREATE INDEX posts_title ON posts USING gin (title gin_trgm_ops);
  CREATE INDEX posts_title_gist ON posts USING gist (title public.gist_trgm_ops)`;

const publicDeclarations = publicExtensions.map((name) => `CREATE EXTENSION "${name}";`).join("");

withExtensions(
  "citext and hstore columns and signatures are introspected and written back",
  publicExtensions,
  async (client) => {
    await client.query(typedSchema);
    const versions = await installedVersions(client);
    const { model } = await read(client, ["public"]);
    assert.deepEqual(
      model.extensions,
      publicExtensions.map((name) => ({ name, schema: "public", version: versions.get(name)! })),
    );
    assert.deepEqual(unpinned(model), declared(`${publicDeclarations}${typedSchema}`));
    assert.deepEqual(rewritten(model), model);
  },
);

withExtensions(
  "uuid_generate_v4 defaults, pg_trgm indexes and the btree_gist default class are introspected",
  publicExtensions,
  async (client) => {
    await client.query(indexedSchema);
    const { model } = await read(client, ["public"]);
    const text = `${publicDeclarations}${indexedSchema}`;
    assert.deepEqual(unpinned(model), declared(text));
    const classes = Object.fromEntries(
      (model.tables[0]!.indexes ?? []).map((index) => [
        index.name,
        (index.terms as readonly Record<string, unknown>[]).map((term) => term["opclass"]),
      ]),
    );
    assert.deepEqual(classes, {
      posts_login: [undefined],
      posts_rank: [undefined],
      posts_title: ["gin_trgm_ops"],
      posts_title_gist: ["gist_trgm_ops"],
    });
    assert.deepEqual(rewrittenWithLiveExtensions(text, model), model);
  },
);

native("an external extension in an unmanaged schema types managed objects", async () => {
  const setup = `CREATE SCHEMA extensions;
    CREATE EXTENSION citext SCHEMA extensions;
    CREATE EXTENSION pg_trgm SCHEMA extensions`;
  const managed = `CREATE TABLE users (
      id integer PRIMARY KEY,
      login extensions.citext NOT NULL,
      aliases extensions.citext[]
    );
    CREATE FUNCTION login_of(value extensions.citext) RETURNS extensions.citext
      LANGUAGE sql IMMUTABLE AS 'SELECT value'`;
  const index = "CREATE INDEX users_login ON users USING gin (login extensions.gin_trgm_ops)";
  const externals = {
    extensions: [
      { name: "citext", schema: "extensions" },
      { name: "pg_trgm", schema: "extensions" },
    ],
  };
  const declarations = `DECLARE EXTERNAL EXTENSION citext SCHEMA extensions;
    DECLARE EXTERNAL EXTENSION pg_trgm SCHEMA extensions;`;
  await server.withDatabase(async (client) => {
    await client.query(`${setup}; ${managed}`);
    const typed = (await read(client, ["public"])).model;
    assert.equal(typed.extensions, undefined);
    assert.deepEqual(typed, declared(`${declarations}${managed}`));
    assert.deepEqual(rewritten({ ...typed, externals }), typed);
    // Live spelling under the migrations' search_path.
    await client.query("SET search_path = public");
    const { rows } = await client.query(`SELECT format_type(atttypid, atttypmod) AS type
      FROM pg_attribute WHERE attrelid = 'users'::regclass AND attnum > 1 ORDER BY attnum`);
    assert.deepEqual(
      rows.map((row) => row.type),
      ["extensions.citext", "extensions.citext[]"],
    );
    await client.query(index);
    const text = `${declarations}${managed}; ${index}`;
    const { model } = await read(client, ["public"]);
    assert.deepEqual(model, declared(text));
    assert.deepEqual(rewritten(modelOf(text)), model);
    // Neither names nor classes depend on the search_path of the session.
    await client.query("SET search_path = public, extensions");
    assert.deepEqual(await Effect.runPromise(inspectDatabase(client, ["public"])), model);
  });
  // The generated migration of the same schema applies and verifies.
  await server.withDatabase(async (client) => {
    await client.query(setup);
    const { files, models } = migrationFiles([`${declarations}${managed}; ${index}`]);
    const target = await urlOf(client);
    assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [1], lastAppliedId: 1 });
    assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [], lastAppliedId: 1 });
  });
});

test("vector(n) columns and hnsw indexes are introspected", { skip: server.skip }, async (t) => {
  await server.withDatabase(async (client) => {
    const { rowCount } = await client.query(
      "SELECT FROM pg_available_extensions WHERE name = 'vector'",
    );
    if (!rowCount) {
      t.skip("extension vector is not available on this server");
      return;
    }
    const text = `CREATE TABLE items (id integer PRIMARY KEY, embedding vector(3), history vector(3)[]);
      CREATE INDEX items_embedding ON items USING hnsw (embedding vector_cosine_ops)`;
    await client.query(`CREATE EXTENSION vector; ${text}`);
    const { rows } = await client.query(`SELECT format_type(atttypid, atttypmod) AS type
      FROM pg_attribute WHERE attrelid = 'items'::regclass AND attnum > 1 ORDER BY attnum`);
    assert.deepEqual(
      rows.map((row) => row.type),
      ["vector(3)", "vector(3)[]"],
    );
    const { model } = await read(client, ["public"]);
    const source = `CREATE EXTENSION vector; ${text}`;
    assert.deepEqual(unpinned(model), declared(source));
    assert.deepEqual(rewrittenWithLiveExtensions(source, model), model);
  });
});

for (const [name, text, object] of [
  ["a type", "CREATE TABLE t (a ltree)", "column type ltree public.t.a"],
  [
    "an operator class",
    "CREATE TABLE t (a integer[]); CREATE INDEX i ON t USING gist (a gist__int_ops)",
    "index public.i",
  ],
] as const) {
  const extension = name === "a type" ? "ltree" : "intarray";
  withExtensions(
    `${name} of an extension outside the catalog is refused`,
    [extension],
    async (client) => {
      await client.query(text);
      const error = await Effect.runPromise(Effect.flip(inspectDatabase(client, ["public"])));
      assert.equal(error.message, `Unsupported live schema object ${object}`);
    },
  );
}

/** Objects of every kind in the schema `auth`, some of which a managed schema would refuse. */
const unmanaged = `CREATE SCHEMA auth;
  CREATE TABLE auth.users (id integer PRIMARY KEY, address inet);
  CREATE TYPE auth.mood AS ENUM ('ok');
  CREATE FUNCTION auth.uid() RETURNS integer LANGUAGE sql RETURN 1;
  CREATE OPERATOR auth.=== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = int4eq);
  CREATE TEXT SEARCH CONFIGURATION auth.my_cfg (COPY = simple)`;

native("objects of unmanaged schemas are never read", async () => {
  await server.withDatabase(async (client) => {
    await client.query(unmanaged);
    const { fingerprint, model } = await read(client, ["public"]);
    assert.deepEqual(model, declared(""));
    assert.deepEqual(fingerprint, emptyFingerprint);
    // A first migration applies, and later changes outside the scope are not drift.
    const { files, models } = migrationFiles(steps.slice(0, 1));
    const target = await urlOf(client);
    assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [1], lastAppliedId: 1 });
    await client.query("ALTER TABLE auth.users ADD COLUMN x integer; CREATE SCHEMA other");
    assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [], lastAppliedId: 1 });
    const [row] = await historyRows(client);
    assert.deepEqual(JSON.parse(row.catalog_json).schemas, [{ name: "public" }]);
    assert.deepEqual(
      await Effect.runPromise(
        rollbackMigration(target, files, models[0]!, verify, await checkpointOf(target)),
      ),
      { appliedIds: [], lastAppliedId: 0, rolledBackId: 1 },
    );
    assert.equal(await tableExists(client, "auth.users"), true);
  });
});

native("a schema created by one migration and dropped by a later one stays in scope", async () => {
  const base = "CREATE TABLE t (a integer)";
  const { files, models } = migrationFiles([
    base,
    `${base}; CREATE SCHEMA tmp; CREATE TABLE tmp.u (b text)`,
    { action: "drop", schema: base },
  ]);
  assert.match(files[2]!.sql, /DROP SCHEMA tmp/);
  // A removal has no generated down script: this one restores the previous schema.
  files[2] = migrationSource({
    down: "BEGIN;\nCREATE SCHEMA tmp;\nCREATE TABLE tmp.u (b text);\nCOMMIT;\n",
    id: 3,
    up: files[2]!.sql,
  });
  await server.withDatabase(async (client) => {
    await client.query(unmanaged);
    const target = await urlOf(client);
    assert.deepEqual(await apply(target, files, models[3]!), {
      appliedIds: [1, 2, 3],
      lastAppliedId: 3,
    });
    const recorded = (await historyRows(client)).map((row) =>
      JSON.parse(row.catalog_json).schemas.map((schema: { name: string }) => schema.name),
    );
    assert.deepEqual(recorded, [["public"], ["public", "tmp"], ["public"]]);
    // Rollback reads the scope of the previous snapshot: `tmp` returns, then leaves.
    for (const id of [3, 2]) {
      await Effect.runPromise(
        rollbackMigration(
          target,
          [files[id - 1]!],
          models[id - 1]!,
          verify,
          await checkpointOf(target),
        ),
      );
      assert.deepEqual(
        (await read(client, id === 3 ? ["public", "tmp"] : ["public"])).model,
        declared(id === 3 ? `${base}; CREATE SCHEMA tmp; CREATE TABLE tmp.u (b text)` : base),
      );
      assert.equal(await tableExists(client, "tmp.u"), id === 3);
    }
    // A managed schema dropped outside a migration is drift.
    await apply(target, files.slice(0, 2), models[2]!);
    await client.query("DROP SCHEMA tmp CASCADE");
    assert.match(
      (await applyFailure(target, files, models[3]!)).message,
      /^Database schema differs \(applied\)/,
    );
  });
});

// ---------------------------------------------------------------------------
// Execution (ADR 0004 Decision 7, driver list): migrations generated by the dialect.

/** The declared model of a schema document. */
const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (items) => dialect.toDatabaseSchema(items)));

const encode = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(Effect.flatMap(lowerMigration(migration, before, after), encodeMigration));

/** The up migration between two models, every removal resolved with `action` when given. */
const upMigration = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  action?: "drop" | "drop_if_empty",
): DatabaseMigration =>
  Effect.runSync(
    Effect.gen(function* () {
      const pending = yield* prepareMigrationDecisions(before, after);
      if (action === undefined) {
        return planDatabaseMigration(yield* diffDatabases(before, after));
      }
      const supplied = {
        ...pending,
        decisions: pending.decisions.map((decision) => ({ ...decision, resolution: { action } })),
      };
      const { diff } = yield* resolveMigrationDecisions(before, after, supplied);
      return planDatabaseMigration(diff);
    }),
  );

interface Step {
  readonly action?: "drop" | "drop_if_empty";
  readonly schema: string;
}

/** Migration files 1…n from the empty database through each schema, with down SQL. */
const migrationFiles = (steps: readonly (string | Step)[]) => {
  const models = [
    modelOf(""),
    ...steps.map((step) => modelOf(typeof step === "string" ? step : step.schema)),
  ];
  const files = steps.map((step, index): MigrationSource => {
    const before = models[index]!;
    const after = models[index + 1]!;
    const up = upMigration(before, after, typeof step === "string" ? undefined : step.action);
    const sql = encode(up, before, after);
    const downPlan = planDownMigration(up);
    return migrationSource({
      down: typeof downPlan === "string" ? { reason: downPlan } : encode(downPlan, after, before),
      id: index + 1,
      up: sql,
    });
  });
  return { files, models };
};

class VerifyError extends Error {}

/** A verifier with the CLI's shape: any structural difference fails with the stage. */
const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(new VerifyError(`Database schema differs (${stage}): ${diff.changes.length}`))
      : Effect.void,
  );

const urlOf = async (client: pg.Client) => (await server.cluster()).url(client.database!);

const apply = (
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
  start?: MigrationCheckpoint,
) => Effect.runPromise(applyMigrations(target, files, desired, verify, start));

const applyFailure = (
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
  start?: MigrationCheckpoint,
) =>
  Effect.runPromise(Effect.flip(applyMigrations(target, files, desired, verify, start))).then(
    (error) => {
      // The driver reports every failure, the verifier's included, as its own error.
      assert.ok(error instanceof PostgresExecutionError, String(error));
      return error;
    },
  );

const checkpointOf = (target: string) => Effect.runPromise(executor.checkpoint(target));

/** The fingerprint drift of apply against the history tip, with its object lines. */
const catalogDrift = (...lines: readonly string[]) =>
  `Database catalog differs from the last applied migration:${lines.map((line) => `\n  ${line}`).join("")}`;

const historyRows = async (client: pg.Client) =>
  (
    await client.query(
      `SELECT id, sha256, dialect, format_version, database_json, catalog_json, server_version_num,
        applied_at FROM public."__uncutsql_migrations" ORDER BY id`,
    )
  ).rows;

const tableExists = async (client: pg.Client, name: string) =>
  (await client.query("SELECT to_regclass($1) IS NOT NULL AS found", [name])).rows[0]?.found;

const steps = [
  "CREATE TABLE t (a integer PRIMARY KEY DEFAULT 1)",
  "CREATE TABLE t (a integer PRIMARY KEY DEFAULT 1); CREATE SCHEMA app; CREATE TABLE app.u (b text)",
  `CREATE TABLE t (a integer PRIMARY KEY DEFAULT 1, c text); CREATE SCHEMA app;
   CREATE TABLE app.u (b text); CREATE INDEX u_b ON app.u (b); CREATE VIEW app.v AS SELECT b FROM app.u`,
];

test("apply refuses reserved desired names and invalid files before connecting", async () => {
  const reserved = modelOf("CREATE TABLE __uncutsql_other (a integer)");
  const target = "postgresql://nobody@localhost:1/none";
  const error = await applyFailure(target, [], reserved);
  assert.match(error.message, /reserves names starting with __uncutsql_/);
  const { files, models } = migrationFiles(steps.slice(0, 1));
  const tampered = [{ ...files[0]!, sql: `${files[0]!.sql}\n` }];
  const invalid = await applyFailure(target, tampered, models[1]!);
  assert.equal(invalid.message, "Invalid migration IDs, SQL or checksums");
});

test("the executor has adopt, apply, checkpoint, compact, extract, rollback and the dialect only", () => {
  assert.deepEqual(Object.keys(executor).toSorted(), [
    "adopt",
    "apply",
    "checkpoint",
    "compact",
    "dialect",
    "extract",
    "rollback",
  ]);
  assert.equal(executor.dialect, "postgresql");
});

native("apply creates and fills the history, resumes from a checkpoint and no-ops", async () => {
  const { files, models } = migrationFiles(steps);
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    // A read-only checkpoint never creates the history table.
    assert.deepEqual(await checkpointOf(target), { id: 0, sha256: null });
    assert.equal(await tableExists(client, '"__uncutsql_migrations"'), false);

    assert.deepEqual(await apply(target, files.slice(0, 1), models[1]!), {
      appliedIds: [1],
      lastAppliedId: 1,
    });
    const first = await checkpointOf(target);
    assert.deepEqual(first, { id: 1, sha256: files[0]!.sha256 });
    // Resume after the checkpoint.
    assert.deepEqual(await apply(target, files.slice(1), models[3]!, first), {
      appliedIds: [2, 3],
      lastAppliedId: 3,
    });
    // No-op with every file.
    assert.deepEqual(await apply(target, files, models[3]!), { appliedIds: [], lastAppliedId: 3 });

    const rows = await historyRows(client);
    assert.deepEqual(
      rows.map((row) => [row.id, row.sha256, row.dialect, row.format_version]),
      files.map((file) => [file.id, file.sha256, "postgresql", 1]),
    );
    const live = await read(client);
    const tip = rows.at(-1)!;
    assert.deepEqual(JSON.parse(tip.database_json), live.model);
    assert.deepEqual(JSON.parse(tip.catalog_json), live.fingerprint);
    assert.equal(String(tip.server_version_num), pinnedVersionNum);
    assert.ok(tip.applied_at instanceof Date);
    assert.deepEqual(live.model, declared(steps[2]!));
  });
});

native("history is validated: a non-table, a wrong format and mismatched rows fail", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  const cases: readonly (readonly [string, RegExp])[] = [
    [
      `CREATE VIEW public."__uncutsql_migrations" AS SELECT 1 AS id`,
      /^The reserved applied-history name is not a table$/,
    ],
    [
      historyTable.replace(",\n  applied_at timestamptz NOT NULL", ""),
      /^Unrecognized applied-history table format$/,
    ],
    [
      historyTable.replace("applied_at timestamptz", "applied_at timestamp"),
      /^Unrecognized applied-history table format$/,
    ],
  ];
  for (const [setup, message] of cases) {
    await server.withDatabase(async (client) => {
      await client.query(setup);
      const target = await urlOf(client);
      assert.match((await applyFailure(target, files, models[1]!)).message, message);
      assert.match(
        (await Effect.runPromise(Effect.flip(executor.checkpoint(target)))).message,
        message,
      );
    });
  }
  for (const update of ["dialect = 'sqlite'", "format_version = 2", "sha256 = 'x'"]) {
    await server.withDatabase(async (client) => {
      const target = await urlOf(client);
      await apply(target, files, models[1]!);
      await client.query(`UPDATE public."__uncutsql_migrations" SET ${update}`);
      assert.match(
        (await applyFailure(target, files, models[1]!)).message,
        /^Applied migration history is not a matching prefix/,
        update,
      );
    });
  }
});

native("a failing statement rolls back its migration; earlier ones stay committed", async () => {
  const { files, models } = migrationFiles([
    "CREATE TABLE t (a integer)",
    "CREATE TABLE t (a integer); CREATE TABLE u (b integer)",
    "CREATE TABLE t (a integer CONSTRAINT positive CHECK (a > 0)); CREATE TABLE u (b integer); CREATE TABLE w (c integer)",
  ]);
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, files.slice(0, 1), models[1]!);
    await client.query("INSERT INTO t VALUES (-1)");
    const error = await applyFailure(target, files, models[3]!);
    assert.match(error.message, /^Execute migration 3, statement \d+ \(ALTER TABLE public\.t ADD/);
    assert.match(error.message, /violated by some row/);
    assert.match(error.message, /; migrations 2 were committed before this failure$/);
    assert.equal(error.migrationId, 3);
    assert.deepEqual(error.appliedIds, [2]);
    assert.equal(await tableExists(client, "u"), true);
    assert.equal(await tableExists(client, "w"), false);
    // ADR 0030 Decision 8, test 1: migrations without steps never create the progress table.
    assert.equal(await tableExists(client, '"__uncutsql_progress"'), false);
    assert.deepEqual(await checkpointOf(target), {
      id: 2,
      sha256: files[1]!.sha256,
    });
  });
});

native("rollback undoes the latest migration, down to the empty database", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 2));
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    const empty = await read(client);
    await apply(target, files, models[2]!);
    const rollback = async (start: MigrationCheckpoint, file: MigrationSource) =>
      Effect.runPromise(rollbackMigration(target, [file], models[0]!, verify, start));
    assert.deepEqual(await rollback(await checkpointOf(target), files[1]!), {
      appliedIds: [],
      lastAppliedId: 1,
      rolledBackId: 2,
    });
    assert.deepEqual((await read(client)).model, declared(steps[0]!));
    assert.deepEqual(await rollback(await checkpointOf(target), files[0]!), {
      appliedIds: [],
      lastAppliedId: 0,
      rolledBackId: 1,
    });
    assert.deepEqual(await read(client), empty);
    assert.deepEqual(await checkpointOf(target), { id: 0, sha256: null });
    assert.deepEqual(await historyRows(client), []);
  });
});

native(
  "drift: structural through verifySchema, expression-only through the fingerprint",
  async () => {
    const { files, models } = migrationFiles(steps.slice(0, 2));
    await server.withDatabase(async (client) => {
      const target = await urlOf(client);
      await apply(target, files.slice(0, 1), models[1]!);
      await client.query("ALTER TABLE t ADD COLUMN extra integer");
      const structural = await applyFailure(target, files, models[2]!);
      assert.match(structural.message, /^Database schema differs \(applied\): 1$/);
      await client.query("ALTER TABLE t DROP COLUMN extra");
      await client.query("ALTER TABLE t ALTER COLUMN a SET DEFAULT 2");
      const expression = await applyFailure(target, files, models[2]!);
      const drift = catalogDrift("changed column public.t.a: default 2 instead of 1");
      assert.equal(expression.message, drift);
      await client.query(`UPDATE public."__uncutsql_migrations" SET server_version_num = 170004`);
      assert.equal(
        (await applyFailure(target, files, models[2]!)).message,
        `${drift}\nThe server changed from server_version_num 170004 to 180007: a server upgrade can change deparsed catalog text without a schema change`,
      );
      assert.deepEqual(await checkpointOf(target), { id: 1, sha256: files[0]!.sha256 });
    });
  },
);

native("functions: applied, drifted on a body-only change, then rolled back", async () => {
  const schema = "CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1';";
  const { files, models } = migrationFiles([schema, `${schema} CREATE TABLE t (a integer);`]);
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, files.slice(0, 1), models[1]!);
    await client.query("CREATE OR REPLACE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 2'");
    // The body is part of the canonical model, so the structural check reports it first.
    assert.equal(
      (await applyFailure(target, files, models[2]!)).message,
      "Database schema differs (applied): 1",
    );
    await client.query("CREATE OR REPLACE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1'");
    // A history row written before the fingerprint had functions.
    await client.query(`UPDATE public."__uncutsql_migrations"
      SET catalog_json = (catalog_json::jsonb - 'functions')::text`);
    assert.equal(
      (await applyFailure(target, files, models[2]!)).message,
      catalogDrift("unexpected function public.f()"),
    );
  });
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, files, models[2]!);
    const start = await checkpointOf(target);
    await Effect.runPromise(rollbackMigration(target, [files[1]!], models[1]!, verify, start));
    assert.deepEqual((await read(client)).model, declared(schema));
  });
});

// ---------------------------------------------------------------------------
// Triggers (ADR 0027 Decision 5).

const triggerFixtures = new URL("../../postgresql/tests/fixtures/schema/", import.meta.url);
const triggerFiles = globSync("valid-triggers/*.sql", { cwd: triggerFixtures })
  .filter((file) => !file.endsWith(".setup.sql"))
  .toSorted();

test("the trigger fixtures are found", () => {
  assert.ok(triggerFiles.length >= 2, String(triggerFiles.length));
});

for (const file of triggerFiles) {
  native(`${file}: generated, applied and introspected triggers equal the model`, async () => {
    const text = readFileSync(new URL(file, triggerFixtures), "utf8");
    // The objects another tool owns, such as an external trigger function.
    const setup = new URL(file.replace(/\.sql$/, ".setup.sql"), triggerFixtures);
    const { files, models } = migrationFiles([text]);
    const expected = declared(text);
    const scope = expected.namespaces!.map((namespace) => namespace.name);
    await server.withDatabase(async (client) => {
      if (existsSync(setup)) {
        await client.query(readFileSync(setup, "utf8"));
      }
      const unmanagedScope = (await userNamespaces(client)).filter((name) => !scope.includes(name));
      const before = await read(client, unmanagedScope);
      const target = await urlOf(client);
      assert.deepEqual(await apply(target, files, models[1]!), {
        appliedIds: [1],
        lastAppliedId: 1,
      });
      assert.deepEqual((await read(client, scope)).model, expected);
      assert.deepEqual(await apply(target, files, models[1]!), {
        appliedIds: [],
        lastAppliedId: 1,
      });
      assert.deepEqual(await read(client, unmanagedScope), before);
      await Effect.runPromise(
        rollbackMigration(target, files, models[0]!, verify, await checkpointOf(target)),
      );
      assert.deepEqual(await read(client, unmanagedScope), before);
    });
  });
}

const triggeredSchema = `CREATE TABLE t (a integer); ${triggerFunction}
  CREATE TRIGGER x BEFORE UPDATE ON t FOR EACH ROW WHEN (old.a > 0) EXECUTE FUNCTION f('one');`;
const replaced = (name: string, when: string, argument: string) =>
  `CREATE OR REPLACE TRIGGER ${name} BEFORE UPDATE ON t FOR EACH ROW WHEN (${when})
    EXECUTE FUNCTION f('${argument}')`;

native("triggers: added, changed, disabled and dropped triggers are drift", async () => {
  const { files, models } = migrationFiles([triggeredSchema]);
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, files, models[1]!);
    const structural = "Database schema differs (applied): 1";
    const changed = catalogDrift("changed trigger public.t.x: definition");
    const failures = async () => [
      (await applyFailure(target, files, models[1]!)).message,
      await fingerprintFailure(target, files, models[1]!),
    ];
    const restore = replaced("x", "old.a > 0", "one");

    await client.query(replaced("y", "old.a > 0", "one"));
    assert.deepEqual(await failures(), [structural, catalogDrift("unexpected trigger public.t.y")]);
    await client.query("DROP TRIGGER y ON t");

    // The canonical model holds the condition as presence only.
    await client.query(replaced("x", "old.a > 1", "one"));
    assert.deepEqual(await failures(), [changed, changed]);

    await client.query(replaced("x", "old.a > 0", "two"));
    assert.deepEqual(await failures(), [structural, changed]);
    await client.query(restore);

    await client.query("ALTER TABLE t DISABLE TRIGGER x");
    const disabled = "Unsupported live schema object disabled trigger public.t.x";
    assert.deepEqual(await failures(), [disabled, disabled]);
    await client.query("BEGIN");
    const fingerprint = await Effect.runPromise(catalogFingerprint(client, ["public"]));
    await client.query("COMMIT");
    assert.equal(fingerprint.triggers[0]?.["enabled"], "D");
    await client.query("ALTER TABLE t ENABLE TRIGGER x");

    await client.query("DROP TRIGGER x ON t");
    assert.deepEqual(await failures(), [structural, catalogDrift("missing trigger public.t.x")]);
    await client.query(restore);
    assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [], lastAppliedId: 1 });
  });
});

native("triggers: a history row without the entry reports no drift", async () => {
  const { files, models } = migrationFiles(["CREATE TABLE t (a integer)"]);
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, files, models[1]!);
    await removeFingerprintEntries(client, ["triggers"]);
    assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [], lastAppliedId: 1 });
  });
});

withAvailableExtensions(
  "introspection refuses a trigger calling a moddatetime function",
  ["moddatetime"],
  async (client) => {
    await client.query(`CREATE EXTENSION moddatetime; CREATE TABLE t (a timestamp);
      CREATE TRIGGER x BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION moddatetime(a)`);
    const error = await Effect.runPromise(Effect.flip(await inspected(client)));
    assert.equal(
      error.message,
      "Unsupported live schema object trigger public.t.x calls function public.moddatetime owned by extension moddatetime",
    );
  },
);

// ---------------------------------------------------------------------------
// Extension execution and drift (ADR 0026 Decision 6).

/** Rewrites every history row as one written before the fingerprint had `entries`. */
const removeFingerprintEntries = async (client: pg.Client, entries: readonly string[]) => {
  // Rewritten in JavaScript: a jsonb round trip would reorder the keys of every row.
  const { rows } = await client.query<{ catalog_json: string; id: number }>(
    `SELECT id, catalog_json FROM public."__uncutsql_migrations"`,
  );
  for (const row of rows) {
    const older = Object.entries(JSON.parse(row.catalog_json) as object).filter(
      ([key]) => !entries.includes(key),
    );
    await client.query(
      `UPDATE public."__uncutsql_migrations" SET catalog_json = $1 WHERE id = $2`,
      [JSON.stringify(Object.fromEntries(older)), row.id],
    );
  }
};

/** A verifier that accepts every model, so that only the fingerprint can report drift. */
const anyModel = () => Effect.void;

const fingerprintFailure = async (
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
) =>
  (await Effect.runPromise(Effect.flip(applyMigrations(target, files, desired, anyModel)))).message;

// ---------------------------------------------------------------------------
// Comment drift (ADR 0029 Decision 4).

const commentedSteps = [
  `CREATE EXTENSION citext; CREATE TABLE t (a integer, b integer);
    COMMENT ON TABLE t IS 'table'; COMMENT ON COLUMN t.a IS 'column'`,
];

native("comments: one added, changed or removed by hand is drift", async () => {
  await server.withDatabase(async (client) => {
    const { files, models } = migrationFiles(commentedSteps);
    const desired = models[1]!;
    const target = await urlOf(client);
    assert.deepEqual(await apply(target, files, desired), { appliedIds: [1], lastAppliedId: 1 });
    for (const [change, undo, line] of [
      ["COLUMN t.b IS 'by hand'", "COLUMN t.b IS NULL", "unexpected comment on column public.t.b"],
      [
        "TABLE t IS 'changed'",
        "TABLE t IS 'table'",
        "changed comment on table public.t: text changed instead of table",
      ],
      ["COLUMN t.a IS NULL", "COLUMN t.a IS 'column'", "missing comment on column public.t.a"],
      [
        "SCHEMA public IS 'mine'",
        "SCHEMA public IS 'standard public schema'",
        "unexpected comment on schema public",
      ],
      [
        "EXTENSION citext IS 'mine'",
        "EXTENSION citext IS NULL",
        "unexpected comment on extension citext",
      ],
    ]) {
      await client.query(`COMMENT ON ${change}`);
      assert.equal(await fingerprintFailure(target, files, desired), catalogDrift(line!), change);
      assert.match(
        (await applyFailure(target, files, desired)).message,
        /^Database schema differs \(applied\)/,
        change,
      );
      await client.query(`COMMENT ON ${undo}`);
      assert.deepEqual(await apply(target, files, desired), { appliedIds: [], lastAppliedId: 1 });
    }
  });
});

native("comments: a history row without the entry reports a comment set by hand", async () => {
  await server.withDatabase(async (client) => {
    const { files, models } = migrationFiles(["CREATE TABLE t (a integer)"]);
    const desired = models[1]!;
    const target = await urlOf(client);
    await apply(target, files, desired);
    await removeFingerprintEntries(client, ["comments"]);
    assert.deepEqual(await apply(target, files, desired), { appliedIds: [], lastAppliedId: 1 });
    await client.query("COMMENT ON TABLE t IS 'by hand'");
    assert.equal(
      await fingerprintFailure(target, files, desired),
      catalogDrift("unexpected comment on table public.t"),
    );
  });
});

/**
 * The PGA-05 roadmap acceptance (ADR 0026 Decision 9): generates the migration of `schema`,
 * applies it, applies again with nothing pending, runs `use` and rolls back to the empty schema.
 */
const extensionsAcceptance = async (
  client: pg.Client,
  schema: string,
  extensions: readonly string[],
  use: (sql: string) => Promise<void>,
) => {
  const { files, models } = migrationFiles([schema]);
  const target = await urlOf(client);
  assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [1], lastAppliedId: 1 });
  const created = await installedVersions(client);
  assert.deepEqual(
    extensions.filter((name) => !created.has(name)),
    [],
  );
  // Nothing pending: drift verification and the extension availability check both pass.
  assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [], lastAppliedId: 1 });
  await use(files[0]!.sql);
  // The down migration refuses to drop a table that holds data.
  await client.query("DELETE FROM public.items");
  assert.deepEqual(
    await Effect.runPromise(
      rollbackMigration(target, files, models[0]!, verify, await checkpointOf(target)),
    ),
    { appliedIds: [], lastAppliedId: 0, rolledBackId: 1 },
  );
  const left = await installedVersions(client);
  assert.deepEqual(
    extensions.filter((name) => left.has(name)),
    [],
  );
  assert.equal(await tableExists(client, "public.items"), false);
};

withAvailableExtensions(
  "extensions acceptance: citext column and pg_trgm GIN index are generated, applied and torn down",
  ["citext", "pg_trgm"],
  async (client) => {
    const schema = `CREATE EXTENSION citext;
      CREATE EXTENSION pg_trgm;
      CREATE TABLE items (id integer PRIMARY KEY, login citext, title text);
      CREATE INDEX items_title ON items USING gin (title gin_trgm_ops)`;
    await extensionsAcceptance(client, schema, ["citext", "pg_trgm"], async (sql) => {
      assert.match(sql, /gin_trgm_ops/);
      await client.query("INSERT INTO items VALUES (1, 'Alice', 'extensions')");
      const { rows } = await client.query(
        "SELECT id FROM items WHERE login = 'ALICE' AND title LIKE '%tens%'",
      );
      assert.deepEqual(rows, [{ id: 1 }]);
    });
  },
);

test(
  "extensions acceptance: vector column and hnsw index are generated, applied and torn down",
  { skip: server.skip },
  async (t) => {
    await server.withDatabase(async (client) => {
      const { rowCount } = await client.query(
        "SELECT FROM pg_available_extensions WHERE name = 'vector'",
      );
      if (!rowCount) {
        t.skip("extension vector is not available on this server");
        return;
      }
      const schema = `CREATE EXTENSION vector;
        CREATE TABLE items (id integer PRIMARY KEY, embedding vector(3));
        CREATE INDEX items_embedding ON items USING hnsw (embedding vector_cosine_ops)`;
      await extensionsAcceptance(client, schema, ["vector"], async (sql) => {
        assert.match(sql, /vector_cosine_ops/);
        await client.query("INSERT INTO items VALUES (1, '[1,0,0]'), (2, '[0,1,0]')");
        const { rows } = await client.query(
          "SELECT id FROM items ORDER BY embedding <=> '[0.9,0.1,0]' LIMIT 1",
        );
        assert.deepEqual(rows, [{ id: 1 }]);
      });
    });
  },
);

withAvailableExtensions(
  "extensions: migrations create, update from a pinned version and drop",
  ["citext", "pg_trgm"],
  async (client) => {
    const base = (version: string) => `CREATE EXTENSION citext VERSION '${version}';
      CREATE TABLE posts (id integer PRIMARY KEY, login citext, title text)`;
    const trigrams = `CREATE EXTENSION pg_trgm;
      CREATE INDEX posts_title ON posts USING gin (title gin_trgm_ops)`;
    const { files, models } = migrationFiles([
      `${base("1.6")}; ${trigrams}`,
      `${base("1.8")}; ${trigrams}`,
      base("1.8"),
    ]);
    assert.match(files[1]!.sql, /ALTER EXTENSION citext UPDATE TO '1\.8'/);
    assert.match(files[2]!.sql, /DROP EXTENSION pg_trgm;/);
    const target = await urlOf(client);
    await apply(target, files.slice(0, 1), models[1]!);
    assert.equal((await installedVersions(client)).get("citext"), "1.6");
    const trigramVersion = (await installedVersions(client)).get("pg_trgm")!;
    assert.deepEqual(await apply(target, files, models[3]!), {
      appliedIds: [2, 3],
      lastAppliedId: 3,
    });
    const versions = await installedVersions(client);
    assert.equal(versions.get("citext"), "1.8");
    assert.equal(versions.has("pg_trgm"), false);
    const tip = (await historyRows(client)).at(-1)!;
    assert.deepEqual(JSON.parse(tip.catalog_json).extensions, [
      { name: "citext", schema: "public", version: "1.8" },
    ]);
    // The down script recreates the unpinned extension at the server's default version.
    await Effect.runPromise(
      rollbackMigration(target, [files[2]!], models[2]!, verify, await checkpointOf(target)),
    );
    assert.equal((await installedVersions(client)).get("pg_trgm"), trigramVersion);
    const downgrade = await Effect.runPromise(
      Effect.flip(
        rollbackMigration(target, [files[1]!], models[1]!, verify, await checkpointOf(target)),
      ),
    );
    assert.match(downgrade.message, /citext cannot be downgraded from 1\.8 to 1\.6/);
  },
);

withAvailableExtensions(
  "extensions: an unpinned one verifies at the server version, then accepts a pin",
  ["citext"],
  async (client) => {
    const { files, models } = migrationFiles(["CREATE EXTENSION citext"]);
    const target = await urlOf(client);
    assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [1], lastAppliedId: 1 });
    assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [], lastAppliedId: 1 });
    const version = (await installedVersions(client)).get("citext")!;
    const [row] = await historyRows(client);
    assert.equal(JSON.parse(row.database_json).extensions[0].version, version);
    // Pinning the installed version runs an update that changes nothing.
    const pinned = migrationFiles([
      "CREATE EXTENSION citext",
      `CREATE EXTENSION citext VERSION '${version}'`,
    ]);
    assert.deepEqual(await apply(target, pinned.files, pinned.models[2]!), {
      appliedIds: [2],
      lastAppliedId: 2,
    });
  },
);

withAvailableExtensions(
  "extensions: a later failing statement leaves no extension",
  ["citext"],
  async (client) => {
    const { files, models } = migrationFiles([
      "CREATE TABLE t (a integer)",
      "CREATE EXTENSION citext; CREATE TABLE t (a integer CONSTRAINT positive CHECK (a > 0))",
    ]);
    const target = await urlOf(client);
    await apply(target, files.slice(0, 1), models[1]!);
    await client.query("INSERT INTO t VALUES (-1)");
    assert.match((await applyFailure(target, files, models[2]!)).message, /violated by some row/);
    assert.equal((await installedVersions(client)).has("citext"), false);
  },
);

withAvailableExtensions(
  "extensions: a drop fails on dependents instead of cascading",
  ["citext"],
  async (client) => {
    const { files, models } = migrationFiles(["CREATE EXTENSION citext", ""]);
    const target = await urlOf(client);
    await apply(target, files.slice(0, 1), models[1]!);
    // In an unmanaged schema, so that the dependent is not drift.
    await client.query("CREATE SCHEMA other; CREATE TABLE other.t (a public.citext)");
    assert.match(
      (await applyFailure(target, files, models[2]!)).message,
      /^Execute migration 2, .*DROP EXTENSION citext.*other objects depend on it/,
    );
    assert.equal((await installedVersions(client)).has("citext"), true);
    assert.equal(await tableExists(client, "other.t"), true);
  },
);

withAvailableExtensions(
  "extensions: an update outside UncutSQL is drift",
  ["citext"],
  async (client) => {
    const { files, models } = migrationFiles(["CREATE EXTENSION citext VERSION '1.6'"]);
    const target = await urlOf(client);
    await apply(target, files, models[1]!);
    await client.query("ALTER EXTENSION citext UPDATE TO '1.8'");
    assert.equal(
      (await applyFailure(target, files, models[1]!)).message,
      "Database schema differs (applied): 1",
    );
    assert.equal(
      await fingerprintFailure(target, files, models[1]!),
      catalogDrift("changed extension citext: version 1.8 instead of 1.6"),
    );
  },
);

withAvailableExtensions(
  "extensions: a row without the entry reports a hand-installed extension once",
  ["citext"],
  async (client) => {
    const { files, models } = migrationFiles(["CREATE TABLE t (a integer)"]);
    const target = await urlOf(client);
    await apply(target, files, models[1]!);
    await removeFingerprintEntries(client, ["extensions"]);
    // Without an extension, the missing entry is empty, not drift.
    assert.deepEqual(
      await Effect.runPromise(applyMigrations(target, files, models[1]!, anyModel)),
      { appliedIds: [], lastAppliedId: 1 },
    );
    await client.query("CREATE EXTENSION citext");
    assert.equal(
      (await applyFailure(target, files, models[1]!)).message,
      "Database schema differs (applied): 1",
    );
    assert.equal(
      await fingerprintFailure(target, files, models[1]!),
      catalogDrift("unexpected extension citext"),
    );
    await client.query("DROP EXTENSION citext");
    await Effect.runPromise(applyMigrations(target, files, models[1]!, anyModel));
  },
);

withExtensions(
  "extensions: a database without history whose public holds one is nonempty",
  ["citext"],
  async (client) => {
    const { files, models } = migrationFiles(["CREATE TABLE t (a integer)"]);
    assert.match(
      (await applyFailure(await urlOf(client), files, models[1]!)).message,
      /^Refusing to apply to a nonempty database without migration history/,
    );
  },
);

// ---------------------------------------------------------------------------
// Apply-time availability check of managed extensions (ADR 0026 Decision 7).

const unavailable = "Extensions are not available on the server: ";

/** A first apply of `schema` fails with `problems` and commits nothing. */
const assertUnavailable = async (
  client: pg.Client,
  target: string,
  schema: string,
  problems: string,
) => {
  const { files, models } = migrationFiles([`${schema}; CREATE TABLE t (a integer)`]);
  const error = await applyFailure(target, files, models[1]!);
  assert.equal(error.message, `${unavailable}${problems}`);
  assert.deepEqual(error.appliedIds, []);
  assert.equal(await tableExists(client, "t"), false);
  assert.equal(await tableExists(client, '"__uncutsql_migrations"'), false);
};

test("extensions: apply refuses one the server does not have", { skip: server.skip }, async (t) => {
  await server.withDatabase(async (client) => {
    const found = await client.query("SELECT FROM pg_available_extensions WHERE name = 'vector'");
    if (found.rows.length) {
      t.skip("extension vector is available on this server");
      return;
    }
    await assertUnavailable(
      client,
      await urlOf(client),
      "CREATE EXTENSION vector",
      "vector is not available (pg_available_extensions has no vector)",
    );
  });
});

withAvailableExtensions(
  "extensions: apply reports every unavailable version and foreign schema in name order",
  ["citext", "pg_trgm"],
  async (client) => {
    const { rows } = await client.query<{ version: string }>(
      "SELECT version FROM pg_available_extension_versions WHERE name = 'citext'",
    );
    const versions = rows
      .map((row) => row.version)
      .toSorted((left, right) => left.localeCompare(right, "en", { numeric: true }));
    await client.query("CREATE SCHEMA other; CREATE EXTENSION pg_trgm SCHEMA other");
    await assertUnavailable(
      client,
      await urlOf(client),
      "CREATE EXTENSION pg_trgm; CREATE EXTENSION citext VERSION '9.9'",
      `citext version 9.9 is not available (available: ${versions.join(", ")}); pg_trgm is installed in schema other, declared public`,
    );
  },
);

withAvailableExtensions(
  "extensions: a missing update path is refused with nothing pending, and not by down",
  ["citext"],
  async (client) => {
    const { files, models } = migrationFiles([
      "CREATE EXTENSION citext",
      "CREATE EXTENSION citext; CREATE TABLE t (a integer)",
    ]);
    const target = await urlOf(client);
    await apply(target, files, models[2]!);
    assert.equal((await installedVersions(client)).get("citext"), "1.8");
    const older = modelOf("CREATE EXTENSION citext VERSION '1.4'; CREATE TABLE t (a integer)");
    assert.equal(
      (await applyFailure(target, files, older)).message,
      `${unavailable}citext cannot be updated from 1.8 to 1.4 (no update path)`,
    );
    assert.deepEqual(
      await Effect.runPromise(
        rollbackMigration(target, [files[1]!], older, verify, await checkpointOf(target)),
      ),
      { appliedIds: [], lastAppliedId: 1, rolledBackId: 2 },
    );
  },
);

withAvailableExtensions(
  "extensions: with an update path the check passes and the pinned version is compared",
  ["citext"],
  async (client) => {
    const { files, models } = migrationFiles(["CREATE EXTENSION citext VERSION '1.6'"]);
    const target = await urlOf(client);
    await apply(target, files, models[1]!);
    assert.equal(
      (await applyFailure(target, files, modelOf("CREATE EXTENSION citext VERSION '1.8'"))).message,
      "Database schema differs (desired): 1",
    );
  },
);

withAvailableExtensions(
  "extensions: a role without CREATE or superuser is refused before any script",
  ["citext", "pg_stat_statements"],
  async (client) => {
    // Roles belong to the cluster, not to the test database.
    const role = `uncutsql_app_${process.pid}`;
    await client.query(`CREATE ROLE ${role} LOGIN PASSWORD 'unused'`);
    try {
      // For the history table, which is created before the check.
      await client.query(`GRANT CREATE ON SCHEMA public TO ${role}`);
      const url = new URL(await urlOf(client));
      if (url.searchParams.has("user")) {
        url.searchParams.set("user", role);
      } else {
        url.username = role;
        url.password = "unused";
      }
      await assertUnavailable(
        client,
        url.href,
        "CREATE EXTENSION citext",
        `citext needs CREATE on database ${client.database}: role ${role} does not have it`,
      );
      await client.query(
        `GRANT CREATE ON DATABASE ${client.escapeIdentifier(client.database!)} TO ${role}`,
      );
      await assertUnavailable(
        client,
        url.href,
        "CREATE EXTENSION citext; CREATE EXTENSION pg_stat_statements",
        `pg_stat_statements needs a superuser: it is not trusted and role ${role} is not a superuser`,
      );
    } finally {
      await client.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
  },
);

native(
  "a history row written by 0.1.x, without sequences and functions, reports drift",
  async () => {
    const schema = "CREATE TABLE t (a integer);";
    const { files, models } = migrationFiles([schema, `${schema} CREATE TABLE u (b integer);`]);
    await server.withDatabase(async (client) => {
      const target = await urlOf(client);
      await apply(target, files.slice(0, 1), models[1]!);
      await removeFingerprintEntries(client, ["extensions", "functions", "sequences"]);
      // The row is read, not refused as malformed: the missing entries are drift, as documented.
      assert.equal(
        (await applyFailure(target, files, models[2]!)).message,
        catalogDrift("unrecorded catalog entry functions", "unrecorded catalog entry sequences"),
      );
    });
  },
);

native(
  "drift: an applied materialized view has none, a changed query or kind differs",
  async () => {
    const schema = `CREATE TABLE t (a integer, b integer);
      CREATE MATERIALIZED VIEW m AS SELECT a FROM t WITH NO DATA;
      CREATE VIEW v AS SELECT a FROM m`;
    const { files, models } = migrationFiles([schema]);
    assert.match(
      files[0]!.sql,
      /^CREATE MATERIALIZED VIEW public\.m AS SELECT a FROM public\.t;$/m,
    );
    await server.withDatabase(async (client) => {
      const target = await urlOf(client);
      await apply(target, files, models[1]!);
      const { model } = await read(client);
      assert.deepEqual(model, declared(schema));
      assert.deepEqual(
        model.views?.map((view) => view.options),
        [{ "postgresql:materialized": true }, undefined],
      );
      // Created WITH DATA: the view can be read right after apply.
      await client.query("SELECT a FROM m");
      // Applying again with no new file finds no drift.
      await apply(target, files, models[1]!);
      // A changed query is expression-only: the catalog fingerprint reports it.
      await client.query(`DROP VIEW v; DROP MATERIALIZED VIEW m;
        CREATE MATERIALIZED VIEW m AS SELECT b AS a FROM t; CREATE VIEW v AS SELECT a FROM m`);
      assert.equal(
        (await applyFailure(target, files, models[1]!)).message,
        catalogDrift("changed materialized view public.m: definition"),
      );
      // A plain view in place of the materialized one is structural drift.
      await client.query(`DROP VIEW v; DROP MATERIALIZED VIEW m;
        CREATE VIEW m AS SELECT a FROM t; CREATE VIEW v AS SELECT a FROM m`);
      assert.match(
        (await applyFailure(target, files, models[1]!)).message,
        /^Database schema differs \(applied\)/,
      );
    });
  },
);

native("drift: a non-btree index matches its declaration, a changed method differs", async () => {
  const schema = "CREATE TABLE d (a integer, b jsonb)";
  const text = `${schema}; CREATE INDEX d_b ON d USING gin (b); CREATE INDEX d_a ON d USING hash (a)`;
  const { model } = await live(text);
  assert.deepEqual(model.tables[0]!.indexes, declared(text).tables[0]!.indexes);
  assert.deepEqual(model.tables[0]!.indexes![0]!.options, { "postgresql:method": "hash" });
  // USING btree is introspected without options, like an index declared without USING.
  assert.deepEqual(
    (await live(`${schema}; CREATE INDEX d_a ON d USING btree (a)`)).model,
    declared(`${schema}; CREATE INDEX d_a ON d (a)`),
  );
  const changed = declared(
    `${schema}; CREATE INDEX d_b ON d USING gin (b); CREATE INDEX d_a ON d USING brin (a)`,
  );
  const diff = Effect.runSync(diffDatabases(changed, model));
  assert.deepEqual(
    diff.changes.flatMap((change) =>
      change._tag === "TableChanged" ? change.changes.map((inner) => inner._tag) : [change._tag],
    ),
    ["IndexChanged"],
  );
});

native("drift: INCLUDE matches its declaration in order, a changed list differs", async () => {
  const schema = `CREATE TABLE d (a integer, b text, "C" integer, lo integer, hi integer)`;
  const text = `${schema}; CREATE UNIQUE INDEX d_a ON d (a DESC) INCLUDE ("C", b) WHERE a > 0;
    CREATE INDEX d_span ON d USING gist (int4range(lo, hi)) INCLUDE (a)`;
  const { model } = await live(text);
  assert.deepEqual(model, declared(text));
  assert.deepEqual(
    model.tables[0]!.indexes!.map((index) => index.options),
    [
      { "postgresql:include": ["C", "b"] },
      { "postgresql:include": ["a"], "postgresql:method": "gist" },
    ],
  );
  const tags = (changed: string) =>
    Effect.runSync(diffDatabases(declared(changed), model)).changes.flatMap((change) =>
      change._tag === "TableChanged" ? change.changes.map((inner) => inner._tag) : [change._tag],
    );
  assert.deepEqual(tags(text), []);
  for (const changed of [
    text.replace(`INCLUDE ("C", b)`, `INCLUDE (b, "C")`),
    text.replace(`INCLUDE ("C", b)`, `INCLUDE ("C")`),
    text.replace(` INCLUDE ("C", b)`, ""),
  ]) {
    assert.deepEqual(tags(changed), ["IndexChanged"], changed);
  }
});

native("drift: ANY and ALL in an index predicate and in views apply with none", async () => {
  const text = `CREATE TABLE d (status integer, k integer);
    CREATE TABLE ks (k integer);
    CREATE INDEX d_status ON d (k) WHERE status = ANY (ARRAY[20, 30]);
    CREATE VIEW d_any AS SELECT k FROM d WHERE status = ANY (ARRAY[20, 30]);
    CREATE VIEW d_some AS SELECT k FROM d WHERE status = SOME (SELECT k FROM ks);
    CREATE VIEW d_all AS SELECT k FROM d WHERE status <> ALL (SELECT k FROM ks)`;
  const { model } = await live(text);
  assert.deepEqual(model, declared(text));
  assert.deepEqual(Effect.runSync(diffDatabases(declared(text), model)).changes, []);
});

native(
  "drift: an explicit default operator class matches none, a changed class differs",
  async () => {
    const schema = "CREATE TABLE d (u uuid, v varchar(5), j jsonb)";
    const text = `${schema}; CREATE INDEX d_u ON d (u uuid_ops, (lower(v)) text_ops);
    CREATE INDEX d_v ON d (v COLLATE "C" varchar_pattern_ops DESC);
    CREATE INDEX d_j ON d USING gin (j jsonb_path_ops)`;
    const { model } = await live(text);
    assert.deepEqual(model, declared(text));
    assert.deepEqual(
      model.tables[0]!.indexes!.map((index) => index.terms),
      [
        [{ column: "j", opclass: "jsonb_path_ops" }],
        [{ column: "u" }, { expression: null }],
        [{ collation: "C", column: "v", opclass: "varchar_pattern_ops", order: "DESC" }],
      ],
    );
    // The spelling without the default classes gives the same live and declared models.
    const bare = `${schema}; CREATE INDEX d_u ON d (u, (lower(v)));
    CREATE INDEX d_v ON d (v COLLATE "C" varchar_pattern_ops DESC);
    CREATE INDEX d_j ON d USING gin (j jsonb_path_ops)`;
    assert.deepEqual((await live(bare)).model, model);
    assert.deepEqual(declared(bare), model);
    const changed = declared(text.replace("jsonb_path_ops", "jsonb_ops"));
    const diff = Effect.runSync(diffDatabases(changed, model));
    assert.deepEqual(
      diff.changes.flatMap((change) =>
        change._tag === "TableChanged" ? change.changes.map((inner) => inner._tag) : [change._tag],
      ),
      ["IndexChanged"],
    );
  },
);

native("views with WITH queries apply with no drift and migrate on a changed CTE", async () => {
  const tables = `CREATE TABLE t (a integer, b integer); CREATE TABLE c (a integer);`;
  // `c` is a CTE in the views, not the table; the tables are read inside the CTE bodies only.
  const views = (column: string) => `
    CREATE VIEW v AS WITH c AS (SELECT ${column} AS a FROM t), d (x) AS (SELECT a FROM c)
      SELECT x FROM d WHERE x IN (WITH e AS (SELECT a FROM c) SELECT a FROM e);
    CREATE MATERIALIZED VIEW m AS WITH s AS (SELECT a, b FROM t) SELECT a FROM s WITH NO DATA`;
  const first = `${tables} ${views("a")}`;
  const second = `${tables} ${views("b")}`;
  const { model } = await live(first);
  assert.deepEqual(model, declared(first));
  assert.deepEqual(Effect.runSync(diffDatabases(declared(first), model)).changes, []);
  const { files, models } = migrationFiles([first, second]);
  assert.match(
    files[0]!.sql,
    /CREATE VIEW public\.v AS WITH c AS \(SELECT a AS a FROM public\.t\)/,
  );
  assert.match(
    files[1]!.sql,
    /DROP VIEW public\.v;[\s\S]*CREATE VIEW public\.v AS WITH c AS \(SELECT b AS a FROM public\.t\)/,
  );
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, files.slice(0, 1), models[1]!);
    assert.deepEqual((await read(client)).model, declared(first));
    await apply(target, files, models[2]!);
    assert.deepEqual((await read(client)).model, declared(second));
    await client.query("SELECT x FROM v");
  });
});

native("an untracked nonempty database is refused", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  for (const setup of ["CREATE TABLE x (a integer)", "CREATE VIEW x AS SELECT 1 AS a"]) {
    await server.withDatabase(async (client) => {
      await client.query(setup);
      const target = await urlOf(client);
      assert.equal(
        (await applyFailure(target, files, models[1]!)).message,
        "Refusing to apply to a nonempty database without migration history. Use adopt <database> <migration-number> to verify it and initialize its history, or apply to an empty database.",
      );
      assert.equal(await tableExists(client, '"__uncutsql_migrations"'), false);
    });
  }
});

native("two concurrent applies record each migration once", async () => {
  const { files, models } = migrationFiles(steps);
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    const results = await Promise.all([
      apply(target, files, models[3]!),
      apply(target, files, models[3]!),
    ]);
    assert.deepEqual(
      results.flatMap((result) => result.appliedIds).toSorted(),
      files.map((file) => file.id),
    );
    assert.deepEqual(
      results.map((result) => result.lastAppliedId),
      [3, 3],
    );
    assert.deepEqual(
      (await historyRows(client)).map((row) => row.id),
      [1, 2, 3],
    );
  });
});

native("table-lock waits expire after 5 s, or after the target's lock_timeout", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1).concat(steps[2]!));
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, files.slice(0, 1), models[1]!);
    const timed = `${target}${target.includes("?") ? "&" : "?"}options=${encodeURIComponent("-c lock_timeout=300ms")}`;
    // SHARE lets introspection read t, and blocks the migration's ALTER TABLE.
    await client.query("BEGIN");
    await client.query("LOCK TABLE t IN SHARE MODE");
    try {
      const started = Date.now();
      const unset = await applyFailure(target, files, models[2]!);
      assert.match(unset.message, /^Execute migration 2, statement \d+ .*lock timeout/);
      assert.ok(Date.now() - started >= 5000);
      const error = await applyFailure(timed, files, models[2]!);
      assert.match(error.message, /^Execute migration 2, statement \d+ .*lock timeout/);
      assert.equal(error.migrationId, 2);
    } finally {
      await client.query("ROLLBACK");
    }
    // ACCESS EXCLUSIVE already blocks introspection.
    await client.query("BEGIN");
    await client.query("LOCK TABLE t IN ACCESS EXCLUSIVE MODE");
    try {
      const error = await applyFailure(timed, files, models[2]!);
      assert.match(error.message, /^Cannot read the database catalog .*lock timeout/);
    } finally {
      await client.query("ROLLBACK");
    }
    assert.deepEqual(await checkpointOf(target), { id: 1, sha256: files[0]!.sha256 });
  });
});

native("drop guards abort on data with the DETAIL reason, and drop empty tables", async () => {
  const { files, models } = migrationFiles([
    "CREATE TABLE audit (a integer); CREATE TABLE keep (a integer)",
    { action: "drop_if_empty", schema: "CREATE TABLE keep (a integer)" },
  ]);
  assert.match(files[1]!.sql, /__uncutsql_drop_guard/);
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, files.slice(0, 1), models[1]!);
    await client.query("INSERT INTO audit VALUES (1)");
    const error = await applyFailure(target, files, models[2]!);
    assert.match(
      error.message,
      /^Execute migration 2, statement \d+ .*violates check constraint.*\. DETAIL: Failing row contains \(drop_if_empty: public\.audit contains data, 1\)\.$/,
    );
    assert.equal(await tableExists(client, "audit"), true);
    await client.query("DELETE FROM audit");
    assert.deepEqual(await apply(target, files, models[2]!), { appliedIds: [2], lastAppliedId: 2 });
    assert.equal(await tableExists(client, "audit"), false);
  });
});

// ---------------------------------------------------------------------------
// Migration lock, invalid indexes and steps (ADR 0030 Decisions 4 and 6).

const withLockTimeout = (target: string, timeout: string) =>
  `${target}${target.includes("?") ? "&" : "?"}options=${encodeURIComponent(`-c lock_timeout=${timeout}`)}`;

/** Another connection to the database of `target` for the duration of `use`. */
const withSession = async (target: string, use: (client: pg.Client) => Promise<void>) => {
  const client = await Effect.runPromise(openClient(Effect.runSync(parseTarget(target))));
  try {
    await use(client);
  } finally {
    await client.end();
  }
};

const migrationLock = "8461810105991786860";

const lockWait = (database: string) =>
  `Waiting for the migration lock of database ${database}: another uncutsql run, or a statement of an interrupted run, holds it.`;

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const pause = (millis: number) => new Promise((resolve) => setTimeout(resolve, millis));

/** Collects the reports of a run; `reported` resolves at the first one. */
const lockWaits = () => {
  const messages: string[] = [];
  const first = deferred();
  const onLockWait = (message: string) =>
    Effect.sync(() => {
      messages.push(message);
      first.resolve();
    });
  return { messages, options: { onLockWait }, reported: first.promise };
};

/**
 * Holds the migration lock, taken by `acquire`, for longer than 5 s while `start` runs, and
 * releases it with `release`. Returns the run, which must still be waiting and have reported once.
 */
const behindMigrationLock = async <A>(
  client: pg.Client,
  [acquire, release]: readonly [readonly string[], string],
  start: (options: ReturnType<typeof lockWaits>["options"]) => Promise<A>,
): Promise<A> => {
  const waits = lockWaits();
  let settled = false;
  for (const statement of acquire) {
    await client.query(statement);
  }
  const running = start(waits.options).finally(() => {
    settled = true;
  });
  try {
    await Promise.race([waits.reported, running]);
    await pause(5500);
    assert.equal(settled, false);
  } finally {
    await client.query(release);
  }
  const result = await running;
  assert.deepEqual(waits.messages, [lockWait(client.database!)]);
  return result;
};

const sessionLock = [
  [`SELECT pg_advisory_lock(${migrationLock})`],
  `SELECT pg_advisory_unlock(${migrationLock})`,
] as const;

// An older driver takes the transaction lock on the same key.
const transactionLock = [
  ["BEGIN", `SELECT pg_advisory_xact_lock(${migrationLock})`],
  "ROLLBACK",
] as const;

native("apply and down wait beyond lock_timeout for the migration lock", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  await server.withDatabase(async (client) => {
    const target = withLockTimeout(await urlOf(client), "300ms");
    const applied = await behindMigrationLock(client, sessionLock, (options) =>
      Effect.runPromise(applyMigrations(target, files, models[1]!, verify, undefined, options)),
    );
    assert.deepEqual(applied, { appliedIds: [1], lastAppliedId: 1 });
    const tip = { id: 1, sha256: files[0]!.sha256 };
    const rolledBack = await behindMigrationLock(client, sessionLock, (options) =>
      Effect.runPromise(rollbackMigration(target, files, models[0]!, verify, tip, options)),
    );
    assert.equal(rolledBack.rolledBackId, 1);
  });
});

native("a run waits behind pg_advisory_xact_lock on the migration lock key", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    const applied = await behindMigrationLock(client, transactionLock, (options) =>
      Effect.runPromise(applyMigrations(target, files, models[1]!, verify, undefined, options)),
    );
    assert.deepEqual(applied, { appliedIds: [1], lastAppliedId: 1 });
  });
});

native("a second apply waits out a first one that holds the lock longer than 5 s", async () => {
  const { files, models } = migrationFiles([steps[0]!, steps[2]!]);
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, files.slice(0, 1), models[1]!);
    const waits = lockWaits();
    const runs = await whileHeld(target, "LOCK TABLE t IN SHARE MODE", async () => {
      const first = apply(withLockTimeout(target, "30s"), files, models[2]!);
      await waitingBackend(client, "ALTER TABLE");
      const second = Effect.runPromise(
        applyMigrations(target, files, models[2]!, verify, undefined, waits.options),
      );
      await Promise.race([waits.reported, second]);
      await pause(6000);
      return { both: Promise.all([first, second]) };
    });
    assert.deepEqual(await runs.both, [
      { appliedIds: [2], lastAppliedId: 2 },
      { appliedIds: [], lastAppliedId: 2 },
    ]);
    assert.deepEqual(waits.messages, [lockWait(client.database!)]);
  });
});

native("an interrupted run waiting for the migration lock applies nothing", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    const waits = lockWaits();
    await client.query(sessionLock[0][0]!);
    try {
      const fiber = Effect.runFork(
        applyMigrations(target, files, models[1]!, verify, undefined, waits.options),
      );
      await waits.reported;
      await Effect.runPromise(Fiber.interrupt(fiber));
    } finally {
      await client.query(sessionLock[1]);
    }
    await pause(500);
    assert.equal(await tableExists(client, '"__uncutsql_migrations"'), false);
    assert.equal(await tableExists(client, "t"), false);
    const { rows } = await client.query(
      `SELECT count(*)::integer AS held FROM pg_locks WHERE locktype = 'advisory'
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    );
    assert.equal(rows[0]?.held, 0);
  });
});

native("an invalid index in the managed scope is refused by name", async () => {
  const schema = "CREATE TABLE orders (created_at integer)";
  const { files, models } = migrationFiles([schema]);
  const refusal =
    "index public.orders_created_idx is invalid (a failed or interrupted concurrent build or drop): drop it with DROP INDEX CONCURRENTLY, or rebuild it with REINDEX INDEX CONCURRENTLY";
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, files, models[1]!);
    await withSession(target, async (writer) => {
      await writer.query("BEGIN");
      await writer.query("INSERT INTO orders VALUES (1)");
      await client.query("SET lock_timeout = '300ms'");
      await assert.rejects(
        client.query("CREATE INDEX CONCURRENTLY orders_created_idx ON orders (created_at)"),
        /lock timeout/,
      );
      await writer.query("ROLLBACK");
    });
    assert.equal((await applyFailure(target, files, models[1]!)).message, refusal);
    const error = await Effect.runPromise(Effect.flip(inspectDatabase(client, ["public"])));
    assert.equal(error.message, refusal);
    // The exemption that resumption needs.
    const model = await Effect.runPromise(
      inspectDatabase(client, ["public"], {
        exemptInvalidIndexes: [{ name: "orders_created_idx", schema: "public" }],
      }),
    );
    assert.equal(model.tables[0]?.indexes?.[0]?.name, "orders_created_idx");
    await client.query("DROP INDEX CONCURRENTLY orders_created_idx");
    assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [], lastAppliedId: 1 });
  });
});

// ADR 0030 Decision 8, tests 2 to 12: each starts from a table with rows.

const ordersTable = "CREATE TABLE orders (id integer PRIMARY KEY, ref integer, created_at integer)";
const ordersIndexed = `${ordersTable}; CREATE INDEX CONCURRENTLY orders_created_idx ON orders (created_at)`;
const ordersRows = "INSERT INTO orders SELECT g, g, g FROM generate_series(1, 100) g";
const createdStep = "CREATE INDEX CONCURRENTLY orders_created_idx ON public.orders (created_at)";
const progressTableName = '"__uncutsql_progress"';

const stepsOf = (sql: string) => Effect.runSync(parseScript(sql)).steps.map(({ sql }) => sql);

const progressRows = async (client: pg.Client) =>
  (
    await client.query(
      `SELECT id, direction, steps_total, steps_done, last_error FROM public."__uncutsql_progress"`,
    )
  ).rows;

/** `indisvalid` of an index, or undefined without one. */
const indexValid = async (client: pg.Client, name: string) =>
  (
    await client.query(
      `SELECT x.indisvalid AS valid FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
      WHERE i.relname = $1`,
      [name],
    )
  ).rows[0]?.valid as boolean | undefined;

const indexOid = async (client: pg.Client, name: string) =>
  (await client.query("SELECT to_regclass($1)::oid AS oid", [name])).rows[0]?.oid as unknown;

/** The pid of the backend running a statement that starts with `prefix` while it waits on a lock. */
const waitingBackend = async (client: pg.Client, prefix: string): Promise<number> => {
  for (let attempt = 0; attempt < 400; attempt++) {
    const { rows } = await client.query(
      `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'active'
        AND wait_event_type = 'Lock' AND query LIKE $1`,
      [`${prefix}%`],
    );
    if (rows[0] !== undefined) {
      return rows[0].pid as number;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`No backend waits on ${prefix}`);
};

/** Runs `use` while another session holds an open transaction that ran `statement`. */
const whileHeld = async <A>(
  target: string,
  statement: string,
  use: () => Promise<A>,
): Promise<A> => {
  let result: A | undefined;
  await withSession(target, async (holder) => {
    await holder.query("BEGIN");
    await holder.query(statement);
    try {
      result = await use();
    } finally {
      await holder.query("COMMIT");
    }
  });
  return result!;
};

const heldWrite = "INSERT INTO orders SELECT max(id) + 1, max(id) + 1, 0 FROM orders";
const heldRead = "SELECT count(*) FROM orders";

/** Migration 1 (`orders`) applied and filled, for the files of `schemas`. */
const withOrders = (
  schemas: readonly string[],
  use: (
    client: pg.Client,
    target: string,
    migrations: ReturnType<typeof migrationFiles>,
  ) => Promise<void>,
) => {
  const migrations = migrationFiles(schemas);
  return server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, migrations.files.slice(0, 1), migrations.models[1]!);
    await client.query(ordersRows);
    await use(client, target, migrations);
  });
};

const timedOut = (statement: number, cleanup: string) =>
  `Migration 2 stopped at statement ${statement} of ${statement} (${createdStep}): canceling statement due to lock timeout. Its transaction (statements 1–${statement - 1}) is committed.${cleanup} Run apply again to resume at statement ${statement}.`;

const remains = " The invalid index public.orders_created_idx remains; the next apply drops it.";

native("concurrent build: applies while another session writes the table", async () => {
  await withOrders([ordersTable, ordersIndexed], async (client, target, { files, models }) => {
    assert.deepEqual(stepsOf(files[1]!.sql), [createdStep]);
    // Wrapped, so that the holder commits before the build is awaited.
    const { applying } = await whileHeld(target, heldWrite, async () => {
      const pending = apply(target, files, models[2]!);
      await waitingBackend(client, "CREATE INDEX CONCURRENTLY");
      // The build does not block writers.
      await withSession(target, async (writer) => {
        await writer.query("INSERT INTO orders VALUES (1002, 1002, 1002)");
      });
      return { applying: pending };
    });
    assert.deepEqual(await applying, { appliedIds: [2], lastAppliedId: 2 });
    assert.equal(await indexValid(client, "orders_created_idx"), true);
    assert.equal((await historyRows(client)).length, 2);
    assert.equal(await tableExists(client, progressTableName), true);
    assert.deepEqual(await progressRows(client), []);
    assert.deepEqual(await apply(target, files, models[2]!), {
      appliedIds: [],
      lastAppliedId: 2,
    });
  });
});

native(
  "concurrent build: a lock timeout leaves an invalid index that the next apply drops",
  async () => {
    await withOrders([ordersTable, ordersIndexed], async (client, target, { files, models }) => {
      const error = await whileHeld(target, heldWrite, () =>
        applyFailure(withLockTimeout(target, "1s"), files, models[2]!),
      );
      // The cleanup waits for the same transaction and times out too.
      assert.equal(error.message, timedOut(3, remains));
      assert.equal(error.migrationId, 2);
      assert.equal(error.statementNumber, 3);
      assert.equal(error.statementCount, 3);
      assert.deepEqual(await checkpointOf(target), {
        id: 1,
        sha256: files[0]!.sha256,
      });
      assert.deepEqual(await progressRows(client), [
        {
          direction: "up",
          id: 2,
          last_error: timedOut(3, remains),
          steps_done: 0,
          steps_total: 1,
        },
      ]);
      assert.equal(await indexValid(client, "orders_created_idx"), false);
      // Another invalid index is refused by name, with a progress row too.
      await whileHeld(target, heldWrite, async () => {
        await client.query("SET lock_timeout = '300ms'");
        await assert.rejects(
          client.query("CREATE INDEX CONCURRENTLY orders_ref_idx ON orders (ref)"),
          /lock timeout/,
        );
        await client.query("RESET lock_timeout");
      });
      assert.equal(
        (await applyFailure(target, files, models[2]!)).message,
        "index public.orders_ref_idx is invalid (a failed or interrupted concurrent build or drop): drop it with DROP INDEX CONCURRENTLY, or rebuild it with REINDEX INDEX CONCURRENTLY",
      );
      await client.query("DROP INDEX CONCURRENTLY orders_ref_idx");
      assert.deepEqual(await apply(target, files, models[2]!), {
        appliedIds: [2],
        lastAppliedId: 2,
      });
      assert.equal(await indexValid(client, "orders_created_idx"), true);
      assert.deepEqual(await progressRows(client), []);
      assert.equal((await historyRows(client)).length, 2);
    });
  },
);

native("concurrent build: a cancelled build resumes on the next apply", async () => {
  await withOrders([ordersTable, ordersIndexed], async (client, target, { files, models }) => {
    const error = await whileHeld(target, heldWrite, async () => {
      const failing = applyFailure(withLockTimeout(target, "2s"), files, models[2]!);
      const pid = await waitingBackend(client, "CREATE INDEX CONCURRENTLY");
      await client.query("SELECT pg_cancel_backend($1)", [pid]);
      return failing;
    });
    assert.equal(
      error.message,
      `Migration 2 stopped at statement 3 of 3 (${createdStep}): canceling statement due to user request. Its transaction (statements 1–2) is committed.${remains} Run apply again to resume at statement 3.`,
    );
    assert.deepEqual(await checkpointOf(target), {
      id: 1,
      sha256: files[0]!.sha256,
    });
    assert.equal(await indexValid(client, "orders_created_idx"), false);
    assert.deepEqual(await apply(target, files, models[2]!), {
      appliedIds: [2],
      lastAppliedId: 2,
    });
    assert.equal(await indexValid(client, "orders_created_idx"), true);
  });
});

native(
  "concurrent build: a lost progress update is recorded without running the step",
  async () => {
    const tables = "CREATE TABLE a (x integer); CREATE TABLE b (x integer)";
    const indexed = `${tables}; CREATE INDEX CONCURRENTLY a_x ON a (x); CREATE INDEX CONCURRENTLY b_x ON b (x)`;
    const { files, models } = migrationFiles([tables, indexed]);
    assert.deepEqual(stepsOf(files[1]!.sql), [
      "CREATE INDEX CONCURRENTLY a_x ON public.a (x)",
      "CREATE INDEX CONCURRENTLY b_x ON public.b (x)",
    ]);
    await server.withDatabase(async (client) => {
      const target = await urlOf(client);
      await apply(target, files.slice(0, 1), models[1]!);
      await client.query("INSERT INTO a SELECT generate_series(1, 100); INSERT INTO b VALUES (1)");
      const error = await whileHeld(target, "INSERT INTO b VALUES (2)", () =>
        applyFailure(withLockTimeout(target, "1s"), files, models[2]!),
      );
      assert.match(
        error.message,
        /^Migration 2 stopped at statement 4 of 4 \(CREATE INDEX CONCURRENTLY b_x/,
      );
      assert.match(
        error.message,
        /Its transaction \(statements 1–2\) and statement 3 are committed/,
      );
      assert.deepEqual(
        (await progressRows(client)).map((row) => row.steps_done),
        [1],
      );
      // The step is run by hand; only its progress update is missing.
      await client.query("DROP INDEX CONCURRENTLY b_x");
      await client.query("CREATE INDEX CONCURRENTLY b_x ON public.b (x)");
      const built = await indexOid(client, "b_x");
      assert.deepEqual(await apply(target, files, models[2]!), {
        appliedIds: [2],
        lastAppliedId: 2,
      });
      assert.equal(await indexOid(client, "b_x"), built);
      assert.deepEqual(await progressRows(client), []);
    });
  },
);

native("concurrent build: a failed unique build drops its invalid index at once", async () => {
  const unique = `${ordersTable}; CREATE UNIQUE INDEX CONCURRENTLY orders_ref_key ON orders (ref)`;
  await withOrders([ordersTable, unique], async (client, target, { files, models }) => {
    await client.query("UPDATE orders SET ref = 0 WHERE id <= 2");
    const error = await applyFailure(target, files, models[2]!);
    assert.equal(
      error.message,
      'Migration 2 stopped at statement 3 of 3 (CREATE UNIQUE INDEX CONCURRENTLY orders_ref_key ON public.orders (ref)): could not create unique index "orders_ref_key". DETAIL: Key (ref)=(0) is duplicated. Its transaction (statements 1–2) is committed. The invalid index public.orders_ref_key was dropped. Run apply again to resume at statement 3.',
    );
    assert.equal(await indexValid(client, "orders_ref_key"), undefined);
    await client.query("DELETE FROM orders WHERE id = 1");
    assert.deepEqual(await apply(target, files, models[2]!), {
      appliedIds: [2],
      lastAppliedId: 2,
    });
    assert.equal(await indexValid(client, "orders_ref_key"), true);
  });
});

native("concurrent drop: an interrupted drop completes from the invalid state", async () => {
  await withOrders(
    [ordersTable, ordersIndexed, ordersTable],
    async (client, target, { files, models }) => {
      await apply(target, files.slice(0, 2), models[2]!);
      assert.deepEqual(stepsOf(files[2]!.sql), [
        "DROP INDEX CONCURRENTLY public.orders_created_idx",
      ]);
      const error = await whileHeld(target, heldRead, () =>
        applyFailure(withLockTimeout(target, "1s"), files, models[3]!),
      );
      assert.equal(
        error.message,
        "Migration 3 stopped at statement 3 of 3 (DROP INDEX CONCURRENTLY public.orders_created_idx): canceling statement due to lock timeout. Its transaction (statements 1–2) is committed. Run apply again to resume at statement 3.",
      );
      assert.equal(await indexValid(client, "orders_created_idx"), false);
      assert.deepEqual(await apply(target, files, models[3]!), {
        appliedIds: [3],
        lastAppliedId: 3,
      });
      assert.equal(await indexValid(client, "orders_created_idx"), undefined);
    },
  );
});

native("concurrent steps: rollback, and partial runs refused in the other direction", async () => {
  await withOrders([ordersTable, ordersIndexed], async (client, target, { files, models }) => {
    const down = files[1]!.down;
    assert.ok("sql" in down);
    assert.deepEqual(stepsOf(down.sql), ["DROP INDEX CONCURRENTLY public.orders_created_idx"]);
    const tip = { id: 2, sha256: files[1]!.sha256 };
    const previous = { id: 1, sha256: files[0]!.sha256 };
    const rollback = (url: string, start: MigrationCheckpoint, file: MigrationSource) =>
      rollbackMigration(url, [file], models[1]!, verify, start);
    await apply(target, files, models[2]!);
    // A partly applied down: its drop times out behind a reader.
    const stopped = await whileHeld(target, heldRead, () =>
      Effect.runPromise(Effect.flip(rollback(withLockTimeout(target, "1s"), tip, files[1]!))),
    );
    assert.equal(
      stopped.message,
      "The rollback of migration 2 stopped at statement 3 of 3 (DROP INDEX CONCURRENTLY public.orders_created_idx): canceling statement due to lock timeout. Its transaction (statements 1–2) is committed. Run down again to resume at statement 3.",
    );
    assert.deepEqual(await checkpointOf(target), tip);
    assert.equal(
      (await applyFailure(target, files, models[2]!)).message,
      "The rollback of migration 2 stopped at statement 3 of 3; run down again to complete it",
    );
    assert.deepEqual(await Effect.runPromise(rollback(target, tip, files[1]!)), {
      appliedIds: [],
      lastAppliedId: 1,
      rolledBackId: 2,
    });
    assert.equal(await indexValid(client, "orders_created_idx"), undefined);
    assert.deepEqual(await progressRows(client), []);
    // A partly applied up. Down gets only the last applied file, so it counts steps.
    await whileHeld(target, heldWrite, () =>
      applyFailure(withLockTimeout(target, "1s"), files, models[2]!),
    );
    assert.equal(
      (await Effect.runPromise(Effect.flip(rollback(target, previous, files[0]!)))).message,
      "Migration 2 is partly applied (its transaction and 0 of 1 statements after COMMIT); run apply to complete it before rolling back",
    );
    assert.deepEqual(await apply(target, files, models[2]!), {
      appliedIds: [2],
      lastAppliedId: 2,
    });
    // Down drops the index concurrently.
    assert.deepEqual(await Effect.runPromise(rollback(target, tip, files[1]!)), {
      appliedIds: [],
      lastAppliedId: 1,
      rolledBackId: 2,
    });
    assert.equal(await indexValid(client, "orders_created_idx"), undefined);
    assert.deepEqual(await checkpointOf(target), previous);
  });
});

native("concurrent build: a second apply waits for the first and succeeds", async () => {
  await withOrders([ordersTable, ordersIndexed], async (client, target, { files, models }) => {
    const waits = lockWaits();
    const runs = await whileHeld(target, heldWrite, async () => {
      const first = apply(target, files, models[2]!);
      await waitingBackend(client, "CREATE INDEX CONCURRENTLY");
      const second = Effect.runPromise(
        applyMigrations(target, files, models[2]!, verify, undefined, waits.options),
      );
      await Promise.race([waits.reported, second]);
      return { both: Promise.all([first, second]) };
    });
    assert.deepEqual(await runs.both, [
      { appliedIds: [2], lastAppliedId: 2 },
      { appliedIds: [], lastAppliedId: 2 },
    ]);
    assert.deepEqual(waits.messages, [lockWait(client.database!)]);
    assert.equal(await indexValid(client, "orders_created_idx"), true);
  });
});

native("concurrent opt-in: fallbacks in the transaction and a toggle-only migration", async () => {
  const plain = `${ordersTable}; CREATE INDEX orders_created_idx ON orders (created_at)`;
  const withRefs = `${ordersIndexed};
    CREATE UNIQUE INDEX CONCURRENTLY orders_ref_key ON orders (ref);
    CREATE TABLE refs (ref integer REFERENCES orders (ref))`;
  const withAudit = `${withRefs};
    CREATE TABLE audit (a integer); CREATE INDEX CONCURRENTLY audit_a_idx ON audit (a)`;
  await withOrders(
    [plain, ordersIndexed, withRefs, withAudit],
    async (client, target, { files, models }) => {
      // Only the opt-in changes: an empty envelope.
      assert.match(files[1]!.sql, /\nBEGIN;\nCOMMIT;\n?$/);
      assert.deepEqual(stepsOf(files[1]!.sql), []);
      // A foreign key that needs the unique index: built in the transaction, with a warning.
      assert.match(
        files[2]!.sql,
        /-- WARNING: index public\.orders\.orders_ref_key is built in the migration transaction: a foreign key added by the migration to public\.refs resolves its referenced columns only through this unique index; add the foreign key in a later migration/,
      );
      assert.deepEqual(stepsOf(files[2]!.sql), []);
      // A table created by the migration: built in the transaction, without a warning.
      assert.deepEqual(stepsOf(files[3]!.sql), []);
      assert.doesNotMatch(files[3]!.sql, /WARNING/);
      assert.deepEqual(await apply(target, files, models[4]!), {
        appliedIds: [2, 3, 4],
        lastAppliedId: 4,
      });
      assert.equal((await historyRows(client)).length, 4);
      assert.equal(await tableExists(client, progressTableName), false);
    },
  );
});

native("concurrent build: a partial index on a label added by the same migration", async () => {
  const typed =
    "CREATE TYPE status AS ENUM ('new', 'paid'); CREATE TABLE orders (id integer PRIMARY KEY, status status)";
  const labelled = `CREATE TYPE status AS ENUM ('new', 'paid', 'shipped');
    CREATE TABLE orders (id integer PRIMARY KEY, status status);
    CREATE INDEX CONCURRENTLY orders_shipped_idx ON orders (id) WHERE status = 'shipped'`;
  const models = ["", typed, labelled].map(modelOf);
  const files = [1, 2].map((id): MigrationSource => {
    const sql = encode(upMigration(models[id - 1]!, models[id]!), models[id - 1]!, models[id]!);
    return migrationSource({ down: { reason: "Fixture has no rollback SQL." }, id, up: sql });
  });
  assert.match(
    files[1]!.sql,
    /ADD VALUE 'shipped'[^]*COMMIT;\nCREATE INDEX CONCURRENTLY orders_shipped_idx/,
  );
  assert.equal(stepsOf(files[1]!.sql).length, 1);
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, files.slice(0, 1), models[1]!);
    await client.query("INSERT INTO orders SELECT g, 'new' FROM generate_series(1, 100) g");
    assert.deepEqual(await apply(target, files, models[2]!), {
      appliedIds: [2],
      lastAppliedId: 2,
    });
    assert.equal(await indexValid(client, "orders_shipped_idx"), true);
  });
});

// ---------------------------------------------------------------------------
// Apply-time check of external objects (ADR 0024 Decision 5).

const externalDeclarations = `DECLARE EXTERNAL TABLE auth.users
    (id uuid PRIMARY KEY, email character varying(255) NOT NULL UNIQUE);
  DECLARE EXTERNAL FUNCTION auth.uid() RETURNS uuid STABLE;`;
const referencing = `${externalDeclarations}
  CREATE TABLE profiles (id uuid DEFAULT auth.uid() REFERENCES auth.users)`;
const authUsers =
  "CREATE TABLE auth.users (id uuid PRIMARY KEY, email character varying(255) NOT NULL UNIQUE)";
const authUid =
  "CREATE FUNCTION auth.uid() RETURNS uuid STABLE LANGUAGE sql AS 'SELECT NULL::uuid'";
const authSetup = `CREATE SCHEMA auth; ${authUsers}; ${authUid}`;
const mismatch = "External objects do not match their declarations: ";
const preflightHeader =
  "External objects are not compatible with the migrations to apply; nothing was applied:";

/** The preflight report of a first migration without `externals`, which relies on all `relied`. */
const preflightReport = (message: string, relied: readonly string[]): string =>
  [
    preflightHeader,
    ...message.split("; ").map((line) => `  ${line}: needed by migration 1`),
    "Migrations relying on each external (change one before the first or after the last):",
    ...relied.map((label) => `  ${label}: 1`),
  ].join("\n");

/** Applies a migration that uses the externals after the other tool's `setup`. */
const refusedExternals = (setup: string, message: string) => async () => {
  const { files, models } = migrationFiles([referencing]);
  await server.withDatabase(async (client) => {
    await client.query(setup);
    const target = await urlOf(client);
    const error = await applyFailure(target, files, models[1]!);
    assert.equal(
      error.message,
      preflightReport(message, ["table auth.users", "function auth.uid()"]),
    );
    assert.deepEqual(error.appliedIds, []);
    // The preflight creates nothing, the history table included.
    assert.equal(await tableExists(client, "profiles"), false);
    assert.equal(await tableExists(client, '"__uncutsql_migrations"'), false);
  });
};

const refusals: readonly (readonly [string, string, string])[] = [
  ["a missing table", `CREATE SCHEMA auth; ${authUid}`, "table auth.users is missing"],
  [
    "a relation of another kind",
    `CREATE SCHEMA auth; CREATE VIEW auth.users AS SELECT 1 AS id; ${authUid}`,
    "table auth.users is not an ordinary or partitioned table",
  ],
  [
    "a renamed column",
    `${authSetup}; ALTER TABLE auth.users RENAME email TO mail`,
    "table auth.users column email is missing; table auth.users has no unique key on (email)",
  ],
  [
    "a changed type and nullability",
    `${authSetup}; ALTER TABLE auth.users ALTER email TYPE text, ALTER email DROP NOT NULL`,
    "table auth.users column email is text, declared character varying(255); table auth.users column email is nullable, declared NOT NULL",
  ],
  [
    "missing keys",
    `${authSetup}; ALTER TABLE auth.users DROP CONSTRAINT users_pkey, DROP CONSTRAINT users_email_key;
      CREATE UNIQUE INDEX ON auth.users (email) WHERE email <> '';
      CREATE UNIQUE INDEX ON auth.users (email, id)`,
    "table auth.users has no primary key on (id); table auth.users has no unique key on (email)",
  ],
  [
    "a deferrable key",
    `${authSetup}; ALTER TABLE auth.users DROP CONSTRAINT users_email_key, ADD UNIQUE (email) DEFERRABLE`,
    "table auth.users has no unique key on (email)",
  ],
  ["a missing function", `CREATE SCHEMA auth; ${authUsers}`, "function auth.uid() is missing"],
  [
    "a procedure",
    `CREATE SCHEMA auth; ${authUsers}; CREATE PROCEDURE auth.uid() LANGUAGE sql AS 'SELECT 1'`,
    "function auth.uid() is not an ordinary function",
  ],
  [
    "another function result and volatility",
    `CREATE SCHEMA auth; ${authUsers};
      CREATE FUNCTION auth.uid() RETURNS SETOF text LANGUAGE sql AS 'SELECT NULL::text'`,
    "function auth.uid() returns SETOF text, declared uuid; function auth.uid() is volatile, declared stable",
  ],
  [
    "every mismatch in key order",
    "CREATE SCHEMA auth",
    "table auth.users is missing; function auth.uid() is missing",
  ],
];

for (const [name, setup, message] of refusals) {
  native(`apply refuses ${name} among the externals`, refusedExternals(setup, message));
}

withAvailableExtensions(
  "apply refuses missing, misplaced and other versions of external extensions",
  ["citext", "pgcrypto", "uuid-ossp"],
  async (client) => {
    const { files, models } = migrationFiles([
      `DECLARE EXTERNAL EXTENSION "uuid-ossp" SCHEMA extensions;
       DECLARE EXTERNAL EXTENSION pgcrypto SCHEMA extensions;
       DECLARE EXTERNAL EXTENSION citext SCHEMA extensions VERSION '1.8';
       CREATE TABLE t (a integer)`,
    ]);
    await client.query(`CREATE SCHEMA extensions;
      CREATE EXTENSION citext SCHEMA extensions VERSION '1.6';
      CREATE SCHEMA other; CREATE EXTENSION "uuid-ossp" SCHEMA other`);
    const target = await urlOf(client);
    const error = await applyFailure(target, files, models[1]!);
    assert.equal(
      error.message,
      preflightReport(
        "extension citext is version 1.6, declared 1.8; extension pgcrypto is missing; extension uuid-ossp is in schema other, declared extensions",
        ["extension citext", "extension pgcrypto", "extension uuid-ossp"],
      ),
    );
    assert.equal(await tableExists(client, "t"), false);
    assert.equal(await tableExists(client, '"__uncutsql_migrations"'), false);
    await client.query(`ALTER EXTENSION citext UPDATE TO '1.8';
      ALTER EXTENSION "uuid-ossp" SET SCHEMA extensions;
      CREATE EXTENSION pgcrypto SCHEMA extensions`);
    assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [1], lastAppliedId: 1 });
    // Checked with nothing pending too.
    await client.query("DROP EXTENSION pgcrypto");
    assert.equal(
      (await applyFailure(target, files, models[1]!)).message,
      `${preflightHeader}\n  extension pgcrypto is missing: declared in the lock; no migration to apply relies on it`,
    );
  },
);

native("externals accept extra live objects and a unique index as a key", async () => {
  const { files, models } = migrationFiles([referencing]);
  await server.withDatabase(async (client) => {
    await client.query(`${authSetup};
      ALTER TABLE auth.users DROP CONSTRAINT users_email_key, ADD COLUMN extra integer NOT NULL;
      CREATE UNIQUE INDEX ON auth.users (email) INCLUDE (extra)`);
    const target = await urlOf(client);
    assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [1], lastAppliedId: 1 });
  });
});

native("externals accept a partitioned table, arrays, modifiers and arguments", async () => {
  const { files, models } = migrationFiles([
    `DECLARE EXTERNAL TABLE auth.events
       (at timestamp(3) with time zone, kind integer, tags text[], amount numeric(10, 2),
        UNIQUE (kind, at));
     DECLARE EXTERNAL FUNCTION auth.pick(text[], character varying) RETURNS SETOF uuid;
     CREATE TABLE seen (at timestamp(3) with time zone, kind integer,
       FOREIGN KEY (kind, at) REFERENCES auth.events (kind, at))`,
  ]);
  await server.withDatabase(async (client) => {
    await client.query(`CREATE SCHEMA auth;
      CREATE TABLE auth.events (at timestamptz(3), kind integer, tags text[], amount numeric(10, 2),
        UNIQUE (at, kind)) PARTITION BY RANGE (at);
      CREATE FUNCTION auth.pick(text[], varchar) RETURNS SETOF uuid IMMUTABLE LANGUAGE sql
        AS 'SELECT NULL::uuid'`);
    const target = await urlOf(client);
    assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [1], lastAppliedId: 1 });
  });
});

// ---------------------------------------------------------------------------
// Enum types (ADR 0028 Decision 5).

const enumFixtures = new URL(
  "../../postgresql/tests/fixtures/schema/valid-enums/",
  import.meta.url,
);
const enumFixture = (file: string): string => readFileSync(new URL(file, enumFixtures), "utf8");

/** Applies one generated migration, again with nothing pending, reads and rolls back. */
const enumRoundTrip = async (client: pg.Client, text: string, managed?: readonly string[]) => {
  const { files, models } = migrationFiles([text]);
  const target = await urlOf(client);
  assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [1], lastAppliedId: 1 });
  assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [], lastAppliedId: 1 });
  const state = await read(client, managed);
  assert.deepEqual(state.model, declared(text));
  assert.deepEqual(
    await Effect.runPromise(
      rollbackMigration(target, files, models[0]!, verify, await checkpointOf(target)),
    ),
    { appliedIds: [], lastAppliedId: 0, rolledBackId: 1 },
  );
  return state;
};

native("enums: the fixture is introspected as declared", async () => {
  const text = enumFixture("enums.sql");
  assert.deepEqual((await live(text)).model, declared(text));
});

native("enums: quoted, empty, ordered, array and signature enums migrate through", async () => {
  await server.withDatabase(async (client) => {
    const { fingerprint } = await enumRoundTrip(client, enumFixture("enums.sql"));
    assert.deepEqual(
      fingerprint.enums.filter((row) => row["schema"] === "app"),
      [
        { labels: "[]", name: "empty", schema: "app" },
        { labels: '["xs", "s", "m", "l", "xl", "xxl"]', name: "size", schema: "app" },
      ],
    );
  });
});

native("enums: managed references to external enums migrate through", async () => {
  await server.withDatabase(async (client) => {
    await client.query(enumFixture("external-enums.setup.sql"));
    const { fingerprint } = await enumRoundTrip(client, enumFixture("external-enums.sql"), [
      "public",
    ]);
    assert.deepEqual(fingerprint.enums, [{ labels: '["ok"]', name: "mood", schema: "public" }]);
  });
});

native("enums: equal label orders give equal states", async () => {
  const added = await live(`CREATE TYPE s AS ENUM ('b', 'd');
    ALTER TYPE s ADD VALUE 'a' BEFORE 'b'; ALTER TYPE s ADD VALUE 'c' AFTER 'b'`);
  assert.deepEqual(added, await live("CREATE TYPE s AS ENUM ('a', 'b', 'c', 'd')"));
});

native("enums: a later migration adds a value before another one", async () => {
  const first = "CREATE TYPE status AS ENUM ('closed'); CREATE TABLE t (s status DEFAULT 'closed')";
  const { files, models } = migrationFiles([first]);
  const next = modelOf(first.replace("('closed')", "('open', 'closed')"));
  const sql = encode(upMigration(models[1]!, next), models[1]!, next);
  // PostgreSQL cannot remove a value, so the file has no down SQL.
  const added = migrationSource({
    down: { reason: "enum values cannot be removed" },
    id: 2,
    up: sql,
  });
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    assert.deepEqual(await apply(target, [...files, added], next), {
      appliedIds: [1, 2],
      lastAppliedId: 2,
    });
    assert.deepEqual(await apply(target, [...files, added], next), {
      appliedIds: [],
      lastAppliedId: 2,
    });
    assert.deepEqual((await read(client)).model.enums?.[0]?.values, ["open", "closed"]);
  });
});

native("enums: hand-made label and type changes are drift", async () => {
  const lonely = "CREATE TYPE lonely AS ENUM ('a', 'b')";
  const { files, models } = migrationFiles([
    `${lonely}; CREATE TYPE status AS ENUM ('open'); CREATE TABLE t (s status)`,
  ]);
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, files, models[1]!);
    const drifted = async (change: string, restore: string, ...lines: string[]) => {
      await client.query(change);
      assert.match(
        (await applyFailure(target, files, models[1]!)).message,
        /^Database schema differs \(applied\): \d+$/,
        change,
      );
      assert.equal(
        await fingerprintFailure(target, files, models[1]!),
        catalogDrift(...lines),
        change,
      );
      await client.query(restore);
      assert.deepEqual(await apply(target, files, models[1]!), {
        appliedIds: [],
        lastAppliedId: 1,
      });
    };
    const recreate = `DROP TYPE lonely; ${lonely}`;
    const labels = (live: string) =>
      `changed type public.lonely: labels ${live} instead of ["a", "b"]`;
    await drifted("ALTER TYPE lonely ADD VALUE 'c'", recreate, labels('["a", "b", "c"]'));
    await drifted(
      "ALTER TYPE lonely RENAME VALUE 'a' TO 'z'",
      "ALTER TYPE lonely RENAME VALUE 'z' TO 'a'",
      labels('["z", "b"]'),
    );
    await drifted(
      "DROP TYPE lonely; CREATE TYPE lonely AS ENUM ('b', 'a')",
      recreate,
      labels('["b", "a"]'),
    );
    await drifted(
      "CREATE TYPE extra AS ENUM ()",
      "DROP TYPE extra",
      "unexpected type public.extra",
    );
    await drifted("DROP TYPE lonely", lonely, "missing type public.lonely");
    await drifted(
      "ALTER TYPE status RENAME TO state",
      "ALTER TYPE state RENAME TO status",
      "unexpected type public.state",
      "missing type public.status",
      "changed column public.t.s: type public.state instead of public.status",
    );
  });
});

native("enums: a history row without the entry reports no drift", async () => {
  const { files, models } = migrationFiles(["CREATE TABLE t (a integer)"]);
  await server.withDatabase(async (client) => {
    const target = await urlOf(client);
    await apply(target, files, models[1]!);
    await removeFingerprintEntries(client, ["enums"]);
    assert.deepEqual(await apply(target, files, models[1]!), { appliedIds: [], lastAppliedId: 1 });
  });
});

native("enums: a database holding only an enum is nonempty", async () => {
  const { files, models } = migrationFiles(["CREATE TABLE t (a integer)"]);
  await server.withDatabase(async (client) => {
    await client.query("CREATE TYPE s AS ENUM ()");
    const error = await applyFailure(await urlOf(client), files, models[1]!);
    assert.match(error.message, /^Refusing to apply to a nonempty database/);
  });
});

const externalEnum = `DECLARE EXTERNAL TYPE auth."Level" AS ENUM ('aal1', 'aal2');
  DECLARE EXTERNAL TABLE auth.sessions (level auth."Level", past auth."Level"[]);
  DECLARE EXTERNAL FUNCTION auth.next(auth."Level"[]) RETURNS SETOF auth."Level";
  CREATE TABLE t (level auth."Level")`;
const externalEnumSetup = (type: string) => `CREATE SCHEMA auth; ${type};
  CREATE TABLE auth.sessions (level auth."Level", past auth."Level"[]);
  CREATE FUNCTION auth.next(auth."Level"[]) RETURNS SETOF auth."Level" LANGUAGE sql
    AS 'SELECT unnest($1)'`;
const levels = `CREATE TYPE auth."Level" AS ENUM ('aal1', 'aal2')`;

native("enums: apply accepts matching external enums", async () => {
  const { files, models } = migrationFiles([externalEnum]);
  await server.withDatabase(async (client) => {
    await client.query(externalEnumSetup(levels));
    assert.deepEqual(await apply(await urlOf(client), files, models[1]!), {
      appliedIds: [1],
      lastAppliedId: 1,
    });
  });
});

const enumRefusals: readonly (readonly [string, string, string])[] = [
  [
    "a missing enum",
    "CREATE SCHEMA auth",
    "type auth.Level is missing; table auth.sessions is missing; function auth.next(enum auth.Level[]) is missing",
  ],
  [
    "a type that is not an enum",
    externalEnumSetup(`CREATE DOMAIN auth."Level" AS text`),
    'type auth.Level is not an enum; table auth.sessions column level is auth."Level", declared enum auth.Level; table auth.sessions column past is auth."Level"[], declared enum auth.Level[]; function auth.next(enum auth.Level[]) returns SETOF auth."Level", declared SETOF enum auth.Level',
  ],
  [
    "an extra label",
    externalEnumSetup(`CREATE TYPE auth."Level" AS ENUM ('aal1', 'aal2', 'aal3')`),
    "type auth.Level has labels ('aal1', 'aal2', 'aal3'), declared ('aal1', 'aal2')",
  ],
  [
    "reordered labels",
    externalEnumSetup(`CREATE TYPE auth."Level" AS ENUM ('aal2', 'aal1')`),
    "type auth.Level has labels ('aal2', 'aal1'), declared ('aal1', 'aal2')",
  ],
];

for (const [name, setup, message] of enumRefusals) {
  native(`enums: apply refuses ${name} among the externals`, async () => {
    const { files, models } = migrationFiles([externalEnum]);
    await server.withDatabase(async (client) => {
      await client.query(setup);
      const error = await applyFailure(await urlOf(client), files, models[1]!);
      assert.equal(
        error.message,
        preflightReport(message, [
          "type auth.Level",
          "table auth.sessions",
          "function auth.next(enum auth.Level[])",
        ]),
      );
      assert.equal(await tableExists(client, "t"), false);
    });
  });
}

test(
  "enums: no catalog extension available on the server provides one",
  { skip: server.skip },
  async (context) => {
    await server.withDatabase(async (client) => {
      const { rows } = await client.query("SELECT name FROM pg_available_extensions");
      const available = new Set(rows.map((row) => row.name as string));
      const installed = extensionCatalog.filter(({ name }) => available.has(name));
      assert.ok(installed.length > 0);
      for (const { name } of installed) {
        await client.query(`CREATE EXTENSION IF NOT EXISTS "${name}" CASCADE`);
      }
      const enums = await client.query(`SELECT t.typname FROM pg_type t
        JOIN pg_depend d ON d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e'
        WHERE t.typtype = 'e'`);
      assert.deepEqual(enums.rows, []);
      const missing = extensionCatalog.filter(({ name }) => !available.has(name));
      context.diagnostic(
        `catalog extensions checked: ${installed.length} of ${extensionCatalog.length}; unavailable: ${missing.map(({ name }) => name).join(", ")}`,
      );
    });
  },
);

native(
  "externals are checked with nothing pending and between migrations, not by a bare down",
  async () => {
    const { files, models } = migrationFiles([
      referencing,
      `${referencing}; CREATE TABLE other (a integer)`,
    ]);
    await server.withDatabase(async (client) => {
      await client.query(authSetup);
      const target = await urlOf(client);
      await apply(target, files.slice(0, 1), models[1]!);
      // The second migration's transaction commits; the final verification then fails.
      await client.query(`CREATE FUNCTION public.drift() RETURNS event_trigger LANGUAGE plpgsql
        AS 'BEGIN ALTER TABLE auth.users ALTER email DROP NOT NULL; END';
      ALTER EXTENSION plpgsql ADD FUNCTION public.drift();
      CREATE EVENT TRIGGER drift ON ddl_command_end WHEN TAG IN ('CREATE TABLE')
        EXECUTE FUNCTION public.drift()`);
      const between = await applyFailure(target, files, models[2]!);
      assert.equal(
        between.message,
        `${mismatch}table auth.users column email is nullable, declared NOT NULL; migrations 2 were committed before this failure`,
      );
      assert.deepEqual(between.appliedIds, [2]);
      assert.equal(
        (await applyFailure(target, files, models[2]!)).message,
        `${preflightHeader}\n  table auth.users column email is nullable, declared NOT NULL: declared in the lock; no migration to apply relies on it`,
      );
      assert.deepEqual(
        await Effect.runPromise(
          rollbackMigration(target, [files[1]!], models[1]!, verify, await checkpointOf(target)),
        ),
        { appliedIds: [], lastAppliedId: 1, rolledBackId: 2 },
      );
    });
  },
);

// ---------------------------------------------------------------------------
// H2 (ADR 0032 Decision 4): every difference of the canonical model shows in the fingerprint.

const migrationCases = new URL("../../postgresql/tests/fixtures/migrations/", import.meta.url);
const caseScript = (file: string): string => readFileSync(new URL(file, migrationCases), "utf8");

const enumPair = "CREATE TYPE e AS ENUM (); CREATE TABLE t (a e)";
const triggerPair = `CREATE TABLE t (a integer); ${triggerFunction}`;

/** Fixture pairs by name: the dialect's migration cases, and pairs for the kinds they lack. */
const differingPairs: readonly (readonly [string, string, string])[] = [
  ...globSync("*/after.sql", { cwd: migrationCases })
    .map((file) => file.slice(0, -"/after.sql".length))
    .toSorted()
    .map(
      (name) => [name, caseScript(`${name}/before.sql`), caseScript(`${name}/after.sql`)] as const,
    ),
  ["comments", commented.replaceAll(/^COMMENT ON .*$/gm, ""), commented],
  ["enum labels", enumPair, enumPair.replace("()", "('x')")],
  [
    "trigger",
    triggerPair,
    `${triggerPair}; CREATE TRIGGER x BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION f()`,
  ],
  ["extension", "", "CREATE EXTENSION citext"],
];

interface ModelObject {
  readonly identity?: unknown;
  readonly indexes?: readonly { readonly name: string }[];
  readonly name: string;
  readonly signature?: unknown;
}

const modelKinds = [
  "enums",
  "extensions",
  "functions",
  "namespaces",
  "sequences",
  "tables",
  "triggers",
  "views",
] as const;

/** The objects that differ between two models, each with the names its lines may use. */
const differingObjects = (left: DatabaseSchema, right: DatabaseSchema) =>
  modelKinds.flatMap((kind) => {
    const keyed = (model: DatabaseSchema) =>
      new Map(
        ((model[kind] ?? []) as readonly ModelObject[]).map((item) => [
          JSON.stringify([item.identity, item.name, item.signature]),
          item,
        ]),
      );
    const [before, after] = [keyed(left), keyed(right)];
    return [...new Set([...before.keys(), ...after.keys()])].flatMap((key) => {
      const found = [before.get(key), after.get(key)];
      if (JSON.stringify(found[0]) === JSON.stringify(found[1])) {
        return [];
      }
      const names = found.flatMap((item) =>
        item ? [item.name, ...(item.indexes ?? []).map((index) => index.name)] : [],
      );
      return [{ kind, names }];
    });
  });

for (const [name, before, after] of differingPairs) {
  native(`H2: ${name}: every differing model object shows in the fingerprint`, async () => {
    const [recorded, actual] = [await live(before), await live(after)];
    const lines = describeDifferences(recorded.fingerprint, actual.fingerprint);
    const objects = differingObjects(recorded.model, actual.model);
    // Every pair changes the catalog, even where the model does not (`operator-changes`).
    assert.ok(lines.length > 0);
    for (const { kind, names } of objects) {
      assert.ok(
        names.some((object) =>
          lines.some((line) => new RegExp(`[. ]${object}(?![A-Za-z0-9_])`).test(line)),
        ),
        `${kind} ${names.join(", ")} in ${lines.join("; ")}`,
      );
    }
  });
}
