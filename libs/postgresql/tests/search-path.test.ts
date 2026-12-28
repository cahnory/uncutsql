// `search_path` in name resolution and creation (ADR 0075 Decision 5.4, planner decisions S7, S8 and
// S12 of PGS-03): a statement under another path gives the model and the flows of the same statement
// written with schemas.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { completionCandidates, definitions, referenceAt } from "@uncutsql/core";

import { replayAfter, toDatabaseSchema, toDataFlow } from "../src/database.ts";
import { combineDocuments } from "../src/documents.ts";
import { dialect, languageService } from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { inSearchPath, searchPathsOf } from "../src/model/search-path.ts";
import { transactionsOf } from "../src/model/transactions.ts";
import { schemaDependencies } from "../src/schema-dependencies.ts";
import { setup, statements } from "./search-path-statements.ts";

const parse = (sql: string): readonly Statement[] => Effect.runSync(dialect.parse(sql));

type Outcome =
  | { readonly diagnostics: readonly string[] }
  | { readonly flows: unknown; readonly model: unknown };

const outcome = (sql: string): Outcome => {
  const ast = parse(sql);
  const model = Effect.runSync(Effect.result(toDatabaseSchema(ast)));
  if (Result.isFailure(model)) {
    return {
      diagnostics: model.failure.diagnostics.map(
        ({ code, message, statement }) => `${code}@${statement}: ${message}`,
      ),
    };
  }
  return { flows: Effect.runSync(toDataFlow(ast)), model: model.success };
};

const diagnostics = (sql: string): readonly string[] => {
  const found = outcome(sql);
  assert.ok("diagnostics" in found, `${sql} should fail`);
  return found.diagnostics;
};

/** `written` after \`SET search_path TO path\` gives what `qualified` gives without it. */
const same = (setup: string, path: string, written: string, qualified: string): void => {
  const expected = outcome(`${setup} SET search_path TO DEFAULT; ${qualified}`);
  assert.ok(
    "model" in expected,
    `${qualified}: ${"diagnostics" in expected ? expected.diagnostics.join("; ") : ""}`,
  );
  assert.deepEqual(outcome(`${setup} SET search_path TO ${path}; ${written}`), expected, written);
};

test("a statement under SET search_path is the one written with schemas", async (t) => {
  for (const [written, qualified] of statements) {
    await t.test(written, () => same(setup, "app, public", written, qualified));
  }
});

test("a name found in public is the unqualified name of today, whatever its place in the path", () => {
  for (const sql of [
    "ALTER TABLE shared ADD COLUMN x integer",
    "INSERT INTO shared (id) SELECT id FROM shared",
    "CREATE VIEW public.v AS SELECT * FROM shared",
    "CREATE TABLE public.t (LIKE shared)",
  ]) {
    same(setup, "app, public", sql, sql);
    same(setup, '"$user", public', sql, sql);
    same(setup, "nowhere, public", sql, sql);
  }
  same(setup, '"$user", public', "CREATE TABLE t (id serial)", "CREATE TABLE t (id serial)");
});

test("the first schema of the path that has the name wins", () => {
  const two = `CREATE SCHEMA a; CREATE SCHEMA b;
    CREATE TABLE a.t (x integer); CREATE TABLE b.t (x integer); CREATE TABLE public.t (x integer);
    CREATE TYPE b.e AS ENUM ('b'); CREATE TYPE public.e AS ENUM ('p'); `;
  same(two, "a, b, public", "INSERT INTO t VALUES (1)", "INSERT INTO a.t VALUES (1)");
  same(two, "b, a", "INSERT INTO t VALUES (1)", "INSERT INTO b.t VALUES (1)");
  same(two, "public, a", "INSERT INTO t VALUES (1)", "INSERT INTO public.t VALUES (1)");
  same(two, "a, b, public", "CREATE TABLE u (y e, LIKE t)", "CREATE TABLE a.u (y b.e, LIKE a.t)");
  // Replay types no column by the row type of a table: the refusal names the one PostgreSQL finds.
  assert.deepEqual(
    diagnostics(`${two} SET search_path TO a, b; CREATE TABLE u (y t)`),
    diagnostics(`${two} SET search_path TO DEFAULT; CREATE TABLE a.u (y a.t)`),
  );
  // `pg_class` holds the composite types too: PostgreSQL finds app.t and refuses it.
  assert.match(
    diagnostics(
      "CREATE SCHEMA app; CREATE TABLE t (a integer); CREATE TYPE app.t AS (b integer); SET search_path TO app, public; SELECT * FROM t",
    )[0]!,
    /^UndeclaredTable@4: .*app\.t/,
  );
});

test("a name no schema of the path has is undeclared, also when public has it", () => {
  const outside = `CREATE SCHEMA app; CREATE TABLE t (a integer); CREATE TYPE e AS ENUM ('a');
    CREATE SEQUENCE s; CREATE EXTENSION citext; SET search_path TO app;`;
  for (const [sql, expected] of [
    ["SELECT * FROM t", /^UndeclaredTable@6: .*app\.t/],
    ["INSERT INTO t VALUES (1)", /^UndeclaredTable@6: .*app\.t/],
    ["ALTER TABLE t ADD b integer", /^UndeclaredTable@6: .*app\.t/],
    ["DROP TABLE t", /^Undeclared\w+@6: .*app\.t/],
    ["TRUNCATE t", /^UndeclaredTable@6: .*app\.t/],
    ["COMMENT ON TABLE t IS 'x'", /^Undeclared\w+@6: .*app\.t/],
    ["CREATE TABLE u (a e)", /^UndeclaredType@6: .*app\.e/],
    ["CREATE TABLE u (a t)", /^UndeclaredType@6: .*app\.t/],
    ["CREATE TABLE u (a citext)", /^UndeclaredType@6: .*app\.citext/],
    ["CREATE TABLE u (a integer REFERENCES t)", /^Undeclared\w+@6: .*app\.t/],
    ["CREATE TABLE u (a integer DEFAULT nextval('s'))", /^\w+@6: .*app\.s/],
  ] as const) {
    assert.match(diagnostics(`${outside} ${sql}`)[0]!, expected, sql);
  }
  for (const path of ["''", "missing", '"$user"']) {
    assert.match(
      diagnostics(`CREATE TABLE t (a integer); SET search_path TO ${path}; SELECT * FROM t`)[0]!,
      /^UndeclaredTable@2: /,
      path,
    );
  }
  assert.match(
    diagnostics(
      "CREATE TABLE t (a integer); SELECT set_config('search_path', '', false); SELECT * FROM t",
    )[0]!,
    /^UndeclaredTable@2: /,
  );
});

test("a creation takes the first schema that exists; without one it is refused", () => {
  same(
    "CREATE SCHEMA app;",
    "missing, app, public",
    "CREATE TABLE t (a integer)",
    "CREATE TABLE app.t (a integer)",
  );
  // An extension with a fixed schema does not read the path.
  same("CREATE SCHEMA app;", "app", "CREATE EXTENSION plperl", "CREATE EXTENSION plperl");
  for (const path of ["''", "missing", '"$user", missing']) {
    for (const sql of [
      "CREATE TABLE t (a integer)",
      "CREATE TABLE t AS SELECT 1 AS a",
      "CREATE VIEW t AS SELECT 1 AS a",
      "CREATE SEQUENCE t",
      "CREATE TYPE t AS ENUM ('a')",
      "CREATE DOMAIN t AS integer",
      "CREATE FUNCTION t() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
      "CREATE EXTENSION citext",
    ]) {
      assert.deepEqual(
        diagnostics(`SET search_path TO ${path}; ${sql}`),
        ["UndeclaredNamespace@1: no schema has been selected to create in"],
        `${path}: ${sql}`,
      );
    }
    assert.deepEqual(
      diagnostics(
        `SET search_path TO ${path}; CREATE PUBLICATION p FOR TABLES IN SCHEMA CURRENT_SCHEMA`,
      ),
      ["UndeclaredNamespace@1: no schema has been selected for CURRENT_SCHEMA"],
    );
  }
});

test("the path is read against the schemas at each statement", () => {
  const equal = (written: string, qualified: string) => {
    const expected = outcome(qualified);
    assert.ok("model" in expected, qualified);
    assert.deepEqual(
      (outcome(written) as { readonly model?: unknown }).model,
      expected.model,
      written,
    );
  };
  // Created after the SET.
  equal(
    "SET search_path TO app, public; CREATE TABLE a (x integer); CREATE SCHEMA app; CREATE TABLE b (x integer)",
    "CREATE TABLE a (x integer); CREATE SCHEMA app; CREATE TABLE app.b (x integer)",
  );
  // Dropped.
  equal(
    "CREATE SCHEMA app; SET search_path TO app, public; CREATE TABLE a (x integer); DROP SCHEMA app CASCADE; CREATE TABLE b (x integer)",
    "CREATE TABLE b (x integer)",
  );
  // Renamed away, and to the listed name.
  equal(
    "CREATE SCHEMA app; SET search_path TO app, public; ALTER SCHEMA app RENAME TO old; CREATE TABLE a (x integer); ALTER SCHEMA old RENAME TO app; CREATE TABLE b (x integer)",
    "CREATE SCHEMA app; CREATE TABLE a (x integer); CREATE TABLE app.b (x integer)",
  );
});

test("SET LOCAL and rollbacks give the path back", () => {
  const tables = (sql: string) => {
    const found = outcome(`CREATE SCHEMA app; ${sql}`);
    assert.ok("model" in found, `${sql}: ${JSON.stringify(found)}`);
    return (
      found.model as { tables: readonly { identity: { name: string; schema: string } }[] }
    ).tables
      .map(({ identity }) => `${identity.schema}.${identity.name}`)
      .toSorted();
  };
  const create = (name: string) => `CREATE TABLE ${name} (x integer);`;
  assert.deepEqual(tables(`SET LOCAL search_path TO app; ${create("t")}`), ["public.t"]);
  assert.deepEqual(
    tables(
      `BEGIN; SET LOCAL search_path TO app; ${create("a")} COMMIT AND CHAIN; ${create("b")} COMMIT`,
    ),
    ["app.a", "public.b"],
  );
  assert.deepEqual(
    tables(`BEGIN; SET LOCAL search_path TO app; ${create("a")} ROLLBACK; ${create("a")}`),
    ["public.a"],
  );
  assert.deepEqual(
    tables(
      `BEGIN; SET search_path TO app; SAVEPOINT s; SET search_path TO public; ${create("a")} ROLLBACK TO s; ${create("a")} COMMIT AND CHAIN; ${create("b")} COMMIT`,
    ),
    ["app.a", "app.b"],
  );
  assert.deepEqual(tables(`SET search_path TO app; ${create("a")} RESET ALL; ${create("b")}`), [
    "app.a",
    "public.b",
  ]);
  // A schema that a rollback takes away is not one to create in.
  assert.deepEqual(
    tables(
      `SET search_path TO other, app; BEGIN; CREATE SCHEMA other; ${create("a")} ROLLBACK; ${create("a")}`,
    ),
    ["app.a"],
  );
});

test("each document starts with the start value", () => {
  const model = Effect.runSync(
    toDatabaseSchema(
      combineDocuments([
        parse("CREATE SCHEMA app; SET search_path TO app; CREATE TABLE a (x integer)"),
        parse("CREATE TABLE b (x integer)"),
      ]),
    ),
  );
  assert.deepEqual(
    model.tables.map(({ identity }) => identity),
    [
      { name: "a", schema: "app" },
      { name: "b", schema: "public" },
    ],
  );
});

test("pg_temp comes first unless it is listed", () => {
  const both =
    "CREATE SCHEMA app; CREATE TABLE app.t (a integer); CREATE TEMP TABLE t (a integer);";
  same(both, "app", "INSERT INTO t VALUES (1)", "INSERT INTO pg_temp.t VALUES (1)");
  same(both, "app, pg_temp", "INSERT INTO t VALUES (1)", "INSERT INTO app.t VALUES (1)");
  const publicToo = "CREATE TABLE public.t (a integer); CREATE TEMP TABLE t (a integer);";
  same(publicToo, "public, pg_temp", "INSERT INTO t VALUES (1)", "INSERT INTO public.t VALUES (1)");
  same(both, "app", "CREATE VIEW v AS SELECT a FROM t", "CREATE TEMP VIEW v AS SELECT a FROM t");
});

test("a relation created with pg_temp first is temporary", () => {
  const path = "pg_temp, public";
  same("", path, "CREATE TABLE t (a serial)", "CREATE TEMP TABLE t (a serial)");
  same("", path, "CREATE TABLE t AS SELECT 1 AS a", "CREATE TEMP TABLE t AS SELECT 1 AS a");
  same("", path, "SELECT 1 AS a INTO t", "SELECT 1 AS a INTO TEMP t");
  same("", path, "CREATE SEQUENCE s", "CREATE TEMP SEQUENCE s");
  same("", path, "CREATE VIEW v AS SELECT 1 AS a", "CREATE TEMP VIEW v AS SELECT 1 AS a");
  assert.deepEqual(diagnostics(`SET search_path TO ${path}; CREATE UNLOGGED TABLE t (a integer)`), [
    "IncompatibleChange@1: only temporary relations may be created in temporary schemas",
  ]);
  assert.match(
    diagnostics(`SET search_path TO ${path}; CREATE EXTENSION citext`)[0]!,
    /^IncompatibleChange@1: unacceptable extension schema name/,
  );
  // PostgreSQL creates them; the model has no temporary types, functions or materialized views.
  for (const sql of [
    "CREATE TYPE t AS ENUM ('a')",
    "CREATE FUNCTION t() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
    "CREATE MATERIALIZED VIEW t AS SELECT 1 AS a",
  ]) {
    assert.match(diagnostics(`SET search_path TO ${path}; ${sql}`)[0]!, /^NotModelledYet@1/, sql);
  }
});

test("pg_catalog: no relation is created in it, and listed last its names are hidden", () => {
  for (const sql of [
    "CREATE TABLE t (a integer)",
    "CREATE VIEW t AS SELECT 1 AS a",
    "CREATE SEQUENCE t",
    "CREATE TYPE t AS (a integer)",
  ]) {
    assert.deepEqual(diagnostics(`SET search_path TO pg_catalog, public; ${sql}`), [
      'IncompatibleChange@1: permission denied to create "pg_catalog.t"',
    ]);
  }
  assert.match(
    diagnostics("SET search_path TO pg_catalog; CREATE TYPE t AS ENUM ('a')")[0]!,
    /^NotModelledYet@1/,
  );
  const own = "CREATE SCHEMA app; CREATE TABLE app.pg_class (a integer);";
  same(own, "app, pg_catalog", "SELECT a FROM pg_class", "SELECT a FROM app.pg_class");
  assert.match(
    diagnostics(`${own} SET search_path TO app; SELECT a FROM pg_class`)[0]!,
    /pg_catalog\.pg_class/,
  );
  // A built-in type or function hidden by one of an earlier schema.
  const hidden = `CREATE SCHEMA app; CREATE DOMAIN app.text AS integer;
    CREATE FUNCTION app.lower(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1';`;
  const late = `${hidden} SET search_path TO app, pg_catalog;`;
  assert.match(diagnostics(`${late} CREATE TABLE t (a text)`)[0]!, /^NotModelledYet@4: .*text/);
  assert.match(diagnostics(`${late} SELECT lower('A')`)[0]!, /^AmbiguousFunctionCall@4: /);
  same(
    "CREATE SCHEMA app;",
    "app, pg_catalog",
    "CREATE TABLE t (a text)",
    "CREATE TABLE app.t (a text)",
  );
});

test("the elements of CREATE SCHEMA see the new schema, then the path", () => {
  const before = `CREATE SCHEMA app; CREATE TABLE app.base (id integer PRIMARY KEY);
    CREATE TYPE app.mood AS ENUM ('ok'); CREATE TABLE app.own (id integer PRIMARY KEY);`;
  same(
    before,
    "app",
    "CREATE SCHEMA s CREATE TABLE own (id integer PRIMARY KEY, m mood) CREATE TABLE u (a integer REFERENCES base, b integer REFERENCES own, LIKE own) CREATE VIEW v AS SELECT own.id FROM own, base",
    "CREATE SCHEMA s CREATE TABLE own (id integer PRIMARY KEY, m app.mood) CREATE TABLE u (a integer REFERENCES app.base, b integer REFERENCES s.own, LIKE s.own) CREATE VIEW v AS SELECT own.id FROM s.own, app.base",
  );
});

/** The objects of every other kind that lives in a schema. */
const others = `CREATE SCHEMA app; CREATE SCHEMA other;
  CREATE TABLE app.users (id integer PRIMARY KEY, name text, author integer, score integer,
    CONSTRAINT users_author_fkey FOREIGN KEY (author) REFERENCES app.users DEFERRABLE);
  CREATE FUNCTION app.twice(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT  * 2';
  CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
  CREATE FUNCTION app.same(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true';
  CREATE OPERATOR app.=== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = app.same);
  CREATE AGGREGATE app.total(integer) (SFUNC = pg_catalog.int4pl, STYPE = integer);
  CREATE COLLATION app.col FROM "C";
  CREATE CONVERSION app.conv FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8;
  CREATE TEXT SEARCH DICTIONARY app.dict (TEMPLATE = simple);
  CREATE TEXT SEARCH CONFIGURATION app.ts (COPY = simple);
  CREATE OPERATOR FAMILY app.fam USING btree;
  CREATE STATISTICS app.stats ON id, author FROM app.users;`;

test("routines, operators and the other named objects are the ones written with schemas", async (t) => {
  for (const [written, qualified] of [
    ["SELECT twice(1)", "SELECT app.twice(1)"],
    [
      "CREATE TABLE u (a integer DEFAULT twice(1))",
      "CREATE TABLE other.u (a integer DEFAULT app.twice(1))",
    ],
    ["SELECT total(id) FROM users", "SELECT app.total(id) FROM app.users"],
    ["ALTER FUNCTION twice(integer) STABLE", "ALTER FUNCTION app.twice(integer) STABLE"],
    ["DROP FUNCTION twice(integer)", "DROP FUNCTION app.twice(integer)"],
    ["DROP FUNCTION twice", "DROP FUNCTION app.twice"],
    ["DROP AGGREGATE total(integer)", "DROP AGGREGATE app.total(integer)"],
    ["COMMENT ON FUNCTION twice(integer) IS 'x'", "COMMENT ON FUNCTION app.twice(integer) IS 'x'"],
    [
      "GRANT EXECUTE ON FUNCTION twice(integer) TO PUBLIC",
      "GRANT EXECUTE ON FUNCTION app.twice(integer) TO PUBLIC",
    ],
    [
      "CREATE TRIGGER x BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION touch()",
      "CREATE TRIGGER x BEFORE INSERT ON app.users FOR EACH ROW EXECUTE FUNCTION app.touch()",
    ],
    ["SELECT 1 === 1", "SELECT 1 OPERATOR(app.===) 1"],
    ["DROP OPERATOR === (integer, integer)", "DROP OPERATOR app.=== (integer, integer)"],
    ["SELECT 'a' COLLATE col", "SELECT 'a' COLLATE app.col"],
    ["ALTER COLLATION col RENAME TO c2", "ALTER COLLATION app.col RENAME TO c2"],
    ["ALTER CONVERSION conv RENAME TO other", "ALTER CONVERSION app.conv RENAME TO other"],
    ["SELECT to_tsvector('ts', 'a')", "SELECT to_tsvector('app.ts', 'a')"],
    [
      "SELECT ts_lexize('dict'::regdictionary, 'a')",
      "SELECT ts_lexize('app.dict'::regdictionary, 'a')",
    ],
    [
      "ALTER TEXT SEARCH CONFIGURATION ts ALTER MAPPING FOR asciiword WITH dict",
      "ALTER TEXT SEARCH CONFIGURATION app.ts ALTER MAPPING FOR asciiword WITH app.dict",
    ],
    ["DROP OPERATOR FAMILY fam USING btree", "DROP OPERATOR FAMILY app.fam USING btree"],
    ["DROP STATISTICS stats", "DROP STATISTICS app.stats"],
    [
      "SET CONSTRAINTS users_author_fkey DEFERRED",
      "SET CONSTRAINTS app.users_author_fkey DEFERRED",
    ],
  ] as const) {
    await t.test(written, () => same(others, "other, app, public", written, qualified));
  }
});

test("overloads split over two schemas", () => {
  const two = `CREATE SCHEMA a; CREATE SCHEMA b;
    CREATE FUNCTION a.f(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1';
    CREATE FUNCTION a.g(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1';
    CREATE FUNCTION b.f(integer, integer) RETURNS integer LANGUAGE sql AS 'SELECT 2';
    CREATE FUNCTION b.g(integer) RETURNS integer LANGUAGE sql AS 'SELECT 2';
    CREATE FUNCTION b.g(text) RETURNS integer LANGUAGE sql AS 'SELECT 3';`;
  // The arity chooses.
  same(two, "a, b", "SELECT f(1, 2)", "SELECT b.f(1, 2)");
  same(two, "a, b", "SELECT f(1)", "SELECT a.f(1)");
  // The written types choose, the earliest schema among equal ones.
  same(two, "a, b", "DROP FUNCTION g(text)", "DROP FUNCTION b.g(text)");
  same(two, "a, b", "DROP FUNCTION g(integer)", "DROP FUNCTION a.g(integer)");
  same(two, "b, a", "DROP FUNCTION g(integer)", "DROP FUNCTION b.g(integer)");
  // Only the types of the arguments would choose.
  assert.match(
    diagnostics(`${two} SET search_path TO a, b; SELECT g(1)`)[0]!,
    /^AmbiguousFunctionCall@.*function g is ambiguous: .* a and b/,
  );
});

test("pg_catalog listed last: an own function and operator of a built-in signature win", () => {
  const shadow = `CREATE SCHEMA app;
    CREATE FUNCTION app.repeat(text, integer) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT ';
    CREATE OPERATOR app.^@ (LEFTARG = text, RIGHTARG = text, FUNCTION = pg_catalog.starts_with);`;
  same(shadow, "app, pg_catalog", "SELECT repeat('a', 2)", "SELECT app.repeat('a', 2)");
  same(shadow, "app, pg_catalog", "SELECT 'ab' ^@ 'a'", "SELECT 'ab' OPERATOR(app.^@) 'a'");
  // Implicitly first, pg_catalog keeps its names.
  same(shadow, "app", "SELECT repeat('a', 2)", "SELECT repeat('a', 2)");
  same(shadow, "app", "SELECT 'ab' ^@ 'a'", "SELECT 'ab' ^@ 'a'");
});

test("a built-in name is the one of pg_catalog, whatever the path hides", () => {
  // As in a dump: an empty path, and extensions in public that add to the built-in names.
  const dump =
    "CREATE EXTENSION citext; CREATE EXTENSION pgcrypto; CREATE TABLE t (id uuid, c citext);";
  for (const [written, qualified] of [
    [
      "CREATE TABLE public.u (id uuid DEFAULT gen_random_uuid(), a text CHECK (a = 'x' OR a LIKE ANY (ARRAY['y'])))",
    ],
    ["CREATE INDEX i ON public.t (lower(c::text))"],
    ["ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC"],
    [
      "CREATE FUNCTION public.lower(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1'; CREATE VIEW public.v AS SELECT lower('A') AS a",
      "CREATE FUNCTION public.lower(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1'; CREATE VIEW public.v AS SELECT pg_catalog.lower('A') AS a",
    ],
  ] as const) {
    same(dump, "''", written, qualified ?? written);
  }
  // With an overload in the path, the signature decides.
  assert.match(
    diagnostics(
      "CREATE SCHEMA app; CREATE FUNCTION app.lower(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1'; SET search_path TO app; SELECT lower(1)",
    )[0]!,
    /^AmbiguousFunctionCall@3: function lower is ambiguous: .* pg_catalog and app/,
  );
});

test("the relations of information_schema are found before later schemas", () => {
  const own = "CREATE TABLE t (a integer); CREATE TABLE tables (a integer);";
  same(own, "information_schema, public", "SELECT * FROM t", "SELECT * FROM public.t");
  assert.match(
    diagnostics(`${own} SET search_path TO information_schema, public; SELECT * FROM tables`)[0]!,
    /^UndeclaredTable@3: .*information_schema\.tables/,
  );
});

test("a derived sequence name collides in the schema the relations are created in", () => {
  same(
    "CREATE SCHEMA app;",
    "app",
    "CREATE TABLE t (id serial); CREATE TABLE public.t_id_seq (a integer)",
    "CREATE TABLE app.t (id serial); CREATE TABLE public.t_id_seq (a integer)",
  );
  const collision = "CREATE TABLE t (id serial); CREATE SEQUENCE t_id_seq";
  assert.deepEqual(
    diagnostics(`CREATE SCHEMA app; SET search_path TO app; ${collision}`),
    diagnostics(
      `CREATE SCHEMA app; SET search_path TO DEFAULT; ${collision.replace("TABLE t", "TABLE app.t").replace("SEQUENCE ", "SEQUENCE app.")}`,
    ),
  );
});

test("DECLARE EXTERNAL keeps its names, and gives the schemas and objects of the path", () => {
  same(
    "DECLARE EXTERNAL TABLE auth.users (id integer PRIMARY KEY); CREATE SCHEMA app;",
    "app, auth",
    "CREATE TABLE t (u integer REFERENCES users)",
    "CREATE TABLE app.t (u integer REFERENCES auth.users)",
  );
});

test("a document that does not change the path keeps its statement objects", () => {
  const ast = parse(`${setup} SET search_path TO public; SELECT * FROM shared; RESET ALL`);
  assert.equal(searchPathsOf(ast, transactionsOf(ast)), undefined);
  const [statement] = parse("CREATE SCHEMA s CREATE TABLE t (a integer)");
  const found = inSearchPath(statement!, ["app"], {} as Parameters<typeof inSearchPath>[2]);
  assert.ok("statement" in found && found.statement === statement);
});

test("replayAfter gives the flows of the combined document", () => {
  const run = (before: string, probe: string) => {
    const walks: string[] = [];
    const found = Effect.runSync(
      Effect.result(replayAfter(parse(before), (walk) => walks.push(walk))(parse(probe))),
    );
    const combined = combineDocuments([parse(before), parse(probe)]);
    const expected = Effect.runSync(
      Effect.result(Effect.andThen(toDatabaseSchema(combined), toDataFlow(combined))),
    );
    assert.deepEqual(
      Result.isSuccess(found) ? found.success : found.failure.diagnostics,
      Result.isSuccess(expected) ? expected.success : expected.failure.diagnostics,
      probe,
    );
    return walks;
  };
  assert.deepEqual(
    run(setup, "SET search_path TO app; INSERT INTO posts (id) SELECT id FROM users"),
    ["setup", "combined"],
  );
  assert.deepEqual(run(`${setup} SET search_path TO app; TRUNCATE posts;`, "TABLE shared"), [
    "setup",
  ]);
  run(setup, "SET search_path TO app; SELECT * FROM shared");
});

test("the language service resolves and completes an unqualified name under the path", () => {
  const source = `CREATE SCHEMA app;
CREATE TABLE public.t (a integer);
SET search_path TO app, public;
CREATE TABLE t (b integer PRIMARY KEY);
CREATE TYPE mood AS ENUM ('a');
CREATE TABLE u (m mood, x integer REFERENCES t);`;
  const analysis = languageService.analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  for (const [use, declaration] of [
    [source.lastIndexOf("t)"), source.indexOf("t (b")],
    [source.lastIndexOf("mood"), source.indexOf("mood")],
  ] as const) {
    assert.ok(referenceAt(analysis, use), `${use}: ${JSON.stringify(analysis.references)}`);
    assert.deepEqual(
      definitions(referenceAt(analysis, use)!, analysis).map(({ start }) => start),
      [declaration],
    );
  }
  const marked = `${source}\nSELECT * FROM `;
  const completion = languageService.complete!(marked, marked.length)!;
  assert.deepEqual(
    completionCandidates(completion, [{ declarations: completion.declarations ?? [] }, analysis])
      .map(({ text }) => text)
      .toSorted(),
    ["public.t", "t", "u"],
  );
});

test("files that set the path are ordered by the schemas their names are in", () => {
  const dependencies = (sql: string) => schemaDependencies(parse(sql));
  const first = dependencies(
    "CREATE SCHEMA app; SET search_path TO app; CREATE TABLE users (id integer PRIMARY KEY)",
  );
  assert.ok(
    first.declares.some(({ key, kind }) => kind === "relation" && key === '[null,"app","users"]'),
    JSON.stringify(first.declares),
  );
  const second = dependencies(
    "SET search_path TO app, public; CREATE TABLE posts (id integer); ALTER TABLE users ADD x integer",
  );
  assert.deepEqual(second.needs.map(({ label }) => label).toSorted(), [
    "schema app",
    "table app.users",
    "table public.users",
  ]);
  assert.ok(
    second.declares.some(({ key }) => key === '[null,"app","posts"]'),
    JSON.stringify(second.declares),
  );
});

test("the language service takes the names of a document in the schema of their path", () => {
  const shown = (source: string) => languageService.analyze(source).diagnostics;
  const app = "CREATE SCHEMA app; SET search_path TO app;";
  const table = `${app} CREATE TABLE t (a int);`;
  // One diagnostic, on the last statement.
  for (const source of [
    `${table} ALTER TABLE t DROP COLUMN nope;`,
    `${table} ALTER TABLE app.t DROP COLUMN nope;`,
    `${table} ALTER TABLE t RENAME TO u; ALTER TABLE u DROP COLUMN nope;`,
    `${app} CREATE TYPE e AS ENUM ('a'); ALTER TYPE e RENAME TO f; ALTER TYPE f ADD VALUE 'a';`,
  ]) {
    const found = shown(source);
    assert.equal(found.length, 1, `${source}: ${JSON.stringify(found)}`);
    assert.equal(found[0]!.start, source.slice(0, -1).lastIndexOf("; ") + 2, source);
  }
  for (const source of [
    `${table} ALTER TABLE public.t DROP COLUMN nope;`,
    // The schema of the path may be in another document, and so may the source of a rename.
    "SET search_path TO app; CREATE TABLE t (a int); INSERT INTO t VALUES (1);",
    `${app} ALTER TABLE t RENAME TO u; ALTER TABLE u DROP COLUMN nope;`,
  ]) {
    assert.deepEqual(shown(source), [], source);
  }
});
