// Native tests of the collecting introspection and of the `extract` operation (ADR 0031
// Decision 11, tests 1 to 5 and 7 to 9; test 6 is in `references.native.test.ts`). The
// environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import pg from "pg";

import { formatExtractOmissions } from "@uncutsql/core";
import type { ExtractedPart } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import { checkReadBack } from "../src/extract.ts";
import { applyMigrations, extract as extractOperation } from "../src/index.ts";
import { inspectDatabase, inspectForExtract } from "../src/inspect.ts";
import { omitDependents } from "../src/omissions.ts";
import { baseTypeSql } from "./base-type.ts";
import { applyExtracted } from "./first-migration.ts";
import { wholeObjects } from "./whole-scope.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const scope = ["public"];

const extract = async (client: pg.Client) => {
  const inspection = await Effect.runPromise(inspectForExtract(client, wholeObjects(scope)));
  const result = await Effect.runPromise(omitDependents(client, inspection));
  return { ...result, inspection, lines: formatExtractOmissions(result.omitted) };
};

const names = (items: readonly { readonly name: string }[] | undefined) =>
  (items ?? []).map(({ name }) => name);

/** Test 3: every kind of omission that a table, an index or a comment can have. */
const omissions = `
  ${baseTypeSql("pos")};
  CREATE TABLE public.events (id integer PRIMARY KEY, mood public.pos);
  CREATE TABLE public.event_tags (event integer REFERENCES public.events);
  CREATE VIEW public.event_ids AS SELECT id FROM public.events;
  CREATE TABLE public.counts (id integer PRIMARY KEY, n public.pos);
  CREATE INDEX counts_id ON public.counts (id);
  CREATE TABLE public.orders (id integer PRIMARY KEY, code integer, note text NOT NULL)
    WITH (fillfactor = 70);
  CREATE INDEX orders_code ON public.orders (code);
  CREATE INDEX orders_note ON public.orders (note);
  UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'public.orders_code'::regclass;
  COMMENT ON INDEX public.orders_pkey IS 'hidden'`;

native("test 3: refused units and their dependents are omitted", () =>
  server.withDatabase(async (client) => {
    await client.query(omissions);
    const { inspection, lines, model } = await extract(client);
    assert.deepEqual(lines, [
      "unsupported column type pos public.counts.n",
      "unsupported column type pos public.events.mood",
      "unsupported storage parameter fillfactor public.orders",
      "unsupported index public.orders_code (is invalid (a failed or interrupted concurrent build or drop): drop it with DROP INDEX CONCURRENTLY, or rebuild it with REINDEX INDEX CONCURRENTLY)",
      "unsupported comment on index public.orders_pkey (cannot be represented: it is the index of constraint orders_pkey; remove the comment, or comment on the constraint)",
      "unsupported type public.pos",
      "dependent index public.counts_id (depends on column type pos public.counts.n)",
      "dependent view public.event_ids (depends on column type pos public.events.mood)",
      "dependent table public.event_tags (depends on column type pos public.events.mood)",
    ]);
    // Refused units are gone before the dependents are omitted.
    assert.deepEqual(names(inspection.model.tables), ["event_tags", "orders"]);
    assert.deepEqual(names(inspection.model.views), ["event_ids"]);
    assert.deepEqual(names(model.tables), ["orders"]);
    assert.deepEqual(names(model.tables[0]?.indexes), ["orders_note"]);
    assert.equal(model.functions, undefined);
    assert.equal(model.views, undefined);
  }),
);

native("a dropped sequence, enum or function makes its users dependents", () =>
  server.withDatabase(async (client) => {
    await client.query(`
      CREATE FUNCTION public.leak(anyelement) RETURNS integer LANGUAGE sql AS 'SELECT 1';
      CREATE TABLE public.checked (n integer CHECK (n > public.leak(1)));
      CREATE TABLE public.plain (n integer);
      CREATE FUNCTION public.body() RETURNS integer LANGUAGE sql AS 'SELECT public.leak(1)';
      CREATE AGGREGATE public.total(integer) (sfunc = int4pl, stype = integer)`);
    const { lines, model } = await extract(client);
    assert.deepEqual(lines, [
      "unsupported function public.leak (with polymorphic type anyelement)",
      "unsupported aggregate public.total",
      "dependent table public.checked (depends on function public.leak)",
    ]);
    assert.deepEqual(names(model.tables), ["plain"]);
    // A function body records no dependency.
    assert.deepEqual(names(model.functions), ["body"]);
    assert.equal(model.sequences, undefined);
  }),
);

native("a NOT NULL constraint name that is not the default is reported", () =>
  server.withDatabase(async (client) => {
    // The long names check the default against the server's own truncation.
    await client.query(`
      CREATE TABLE public.t (id integer CONSTRAINT t_id_required NOT NULL, n integer NOT NULL);
      CREATE TABLE public.${"a".repeat(40)} (${"b".repeat(40)} integer NOT NULL,
        ${"é".repeat(31)} integer NOT NULL, c integer NOT NULL)`);
    const { lines, model } = await extract(client);
    assert.deepEqual(lines, ["unsupported not-null constraint name public.t.id (t_id_required)"]);
    assert.deepEqual(names(model.tables), ["a".repeat(40), "t"]);
    const target = (await server.cluster()).url(client.database!);
    const { parts } = await Effect.runPromise(extractOperation(target, { managedSchemas: scope }));
    assert.ok(parts.some(({ sql }) => sql.includes("CREATE TABLE public.t ")));
  }),
);

native("physical attributes are reported and the objects are kept", () =>
  server.withDatabase(async (client) => {
    await client.query("SET allow_in_place_tablespaces = on");
    await client.query("CREATE TABLESPACE extract_space LOCATION ''");
    try {
      await client.query(`
        CREATE TABLE public.t (id integer PRIMARY KEY WITH (fillfactor = 50), note text,
          n integer NOT NULL) WITH (toast.autovacuum_enabled = false);
        ALTER TABLE public.t ALTER COLUMN note SET STORAGE EXTERNAL;
        ALTER TABLE public.t ALTER COLUMN n SET STATISTICS 10;
        ALTER TABLE public.t REPLICA IDENTITY FULL;
        CREATE INDEX t_n ON public.t (n);
        ALTER TABLE public.t CLUSTER ON t_n;
        CREATE INDEX t_expr ON public.t ((n + 1));
        ALTER INDEX public.t_expr ALTER COLUMN 1 SET STATISTICS 10;
        CREATE TABLE public.u (id integer) TABLESPACE extract_space;
        CREATE MATERIALIZED VIEW public.m AS SELECT 1 AS one`);
      const { lines, model } = await extract(client);
      assert.deepEqual(lines, [
        "unsupported replica identity public.t",
        "unsupported storage parameter toast.autovacuum_enabled public.t",
        "unsupported column statistics target public.t_expr.expr",
        "unsupported clustered index public.t_n",
        "unsupported storage parameter fillfactor public.t_pkey",
        "unsupported tablespace extract_space public.u",
      ]);
      assert.deepEqual(
        model,
        await Effect.runPromise(inspectDatabase(client, wholeObjects(scope))),
      );
      // Table-column storage and statistics targets are read into the model, not listed.
      const table = model.tables.find(({ name }) => name === "t");
      const constraintsOf = (column: string) =>
        table?.columns.find(({ name }) => name === column)?.constraints;
      assert.ok(
        constraintsOf("note")?.some(
          ({ kind, properties }) => kind === "Storage" && properties["storage"] === "EXTERNAL",
        ),
      );
      assert.ok(
        constraintsOf("n")?.some(
          ({ kind, properties }) => kind === "Statistics" && properties["target"] === 10,
        ),
      );
    } finally {
      await client.query("DROP TABLE IF EXISTS public.u");
      await client.query("DROP TABLESPACE extract_space");
    }
  }),
);

native("test 4: row-level security, policies and rules are unmanaged", () =>
  server.withDatabase(async (client) => {
    await client.query(`
      CREATE TABLE public.a (id integer);
      ALTER TABLE public.a ENABLE ROW LEVEL SECURITY;
      CREATE TABLE public.b (id integer);
      ALTER TABLE public.b FORCE ROW LEVEL SECURITY;
      CREATE TABLE public.c (id integer);
      ALTER TABLE public.c ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
      CREATE TABLE public.d (id integer);
      CREATE POLICY own ON public.d USING (id > 0);
      CREATE TABLE public.e (id integer);
      CREATE RULE keep AS ON DELETE TO public.e DO INSTEAD NOTHING`);
    const { lines, model } = await extract(client);
    assert.deepEqual(lines, [
      "unmanaged row-level security public.a (enabled)",
      "unmanaged row-level security public.b (forced)",
      "unmanaged row-level security public.c (enabled, forced)",
      "unmanaged policy public.d.own",
      "unmanaged rule public.e.keep",
    ]);
    assert.deepEqual(names(model.tables), ["a", "b", "c", "d", "e"]);
  }),
);

native("test 5: owners, grants and default privileges are read", () =>
  server.withDatabase(async (client) => {
    await client.query(`
      CREATE TABLE public.t (id integer PRIMARY KEY, note text);
      CREATE SEQUENCE public.s;
      CREATE TYPE public.mood AS ENUM ('ok');
      CREATE FUNCTION public.one() RETURNS integer LANGUAGE sql AS 'SELECT 1';
      CREATE VIEW public.v AS SELECT id FROM public.t`);
    const before = await extract(client);
    assert.deepEqual(before.lines, []);
    await client.query("CREATE ROLE extract_owner");
    try {
      await client.query(`
        GRANT USAGE, CREATE ON SCHEMA public TO extract_owner;
        ALTER TABLE public.t OWNER TO extract_owner;
        ALTER SEQUENCE public.s OWNER TO extract_owner;
        ALTER TYPE public.mood OWNER TO extract_owner;
        ALTER FUNCTION public.one() OWNER TO extract_owner;
        GRANT SELECT ON public.v TO extract_owner;
        GRANT SELECT (note) ON public.t TO PUBLIC;
        GRANT USAGE ON TYPE public.mood TO extract_owner;
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO extract_owner`);
      const after = await extract(client);
      assert.deepEqual(after.lines, []);
      const owner = { "postgresql:owner": "extract_owner" };
      const owned = <A extends { readonly definition: object }>(item: A) => ({
        ...item,
        definition: { ...item.definition, ...owner },
      });
      // `public`, the view and the column; the owner's own USAGE on its type is the default.
      const { defaultPrivileges, privileges, ...rest } = after.model;
      assert.deepEqual(
        defaultPrivileges?.map(({ objects, role, schema }) => [role, schema, objects]),
        [["CURRENT_USER", "public", "tables"]],
      );
      assert.deepEqual(
        privileges?.map(({ target }) => target.kind),
        ["column", "namespace", "view"],
      );
      assert.deepEqual(rest, {
        ...before.model,
        enums: before.model.enums!.map((item) => ({ ...item, options: owner })),
        functions: before.model.functions!.map(owned),
        sequences: before.model.sequences!.map(owned),
        tables: before.model.tables.map((item) => ({
          ...item,
          options: { ...item.options, ...owner },
        })),
      });
    } finally {
      await client.query("DROP OWNED BY extract_owner CASCADE");
      await client.query("DROP ROLE extract_owner");
    }
  }),
);

// ---------------------------------------------------------------------------
// The `extract` operation (Decision 11, tests 1, 2, 3 with the view definition, 7 and 9).

const targetOf = async (client: pg.Client) => (await server.cluster()).url(client.database!);

const run = async (client: pg.Client, managedSchemas?: readonly string[]) =>
  Effect.runPromise(
    extractOperation(
      await targetOf(client),
      managedSchemas === undefined ? {} : { managedSchemas },
    ),
  );

const paths = (parts: readonly ExtractedPart[]) => parts.map(({ path }) => path!.join("/"));

const formatted = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), (statements) => dialect.format(statements)));

native("test 1: an empty public gives no parts, and its comment gives the schemas part", () =>
  server.withDatabase(async (client) => {
    assert.deepEqual(await run(client), { notes: [], omitted: [], parts: [] });
    await client.query("COMMENT ON SCHEMA public IS 'The application'");
    const { omitted, parts } = await run(client);
    assert.deepEqual(omitted, []);
    assert.deepEqual(parts, [
      {
        name: "schemas",
        path: ["0-schemas"],
        sql: "COMMENT ON SCHEMA public IS 'The application';",
      },
    ]);
  }),
);

/** Test 2: every supported kind. */
const everything = `
  CREATE SCHEMA app;
  COMMENT ON SCHEMA app IS 'app';
  CREATE EXTENSION citext SCHEMA app;
  COMMENT ON EXTENSION citext IS 'case-insensitive text';
  CREATE TYPE public.mood AS ENUM ('sad', 'ok');
  ALTER TYPE public.mood ADD VALUE 'happy';
  COMMENT ON TYPE public.mood IS 'mood';
  CREATE SEQUENCE public.tickets START 100 INCREMENT 5;
  COMMENT ON SEQUENCE public.tickets IS 'tickets';
  CREATE FUNCTION public.base(a integer DEFAULT 1) RETURNS integer LANGUAGE sql
    AS 'SELECT a';
  CREATE FUNCTION public.doubled(a integer DEFAULT public.base(), b text DEFAULT 'x')
    RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT a * 2';
  CREATE FUNCTION public.touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
  COMMENT ON FUNCTION public.base(integer) IS 'base';
  CREATE TABLE public.authors (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    ticket bigint DEFAULT nextval('public.tickets'),
    best integer,
    mentor integer REFERENCES public.authors,
    handle app.citext NOT NULL UNIQUE,
    mood public.mood DEFAULT 'ok',
    score integer DEFAULT public.doubled() CHECK (score >= 0),
    twice integer GENERATED ALWAYS AS (score * 2) STORED,
    created timestamptz NOT NULL DEFAULT now(),
    tags text[],
    CONSTRAINT authors_ordered CHECK (best > 0 OR score IS NULL));
  ALTER SEQUENCE public.tickets OWNED BY public.authors.ticket;
  CREATE TABLE app.books (
    id serial PRIMARY KEY,
    author integer NOT NULL REFERENCES public.authors ON DELETE CASCADE,
    title text NOT NULL,
    price numeric(10, 2) DEFAULT 0);
  ALTER TABLE public.authors ADD FOREIGN KEY (best) REFERENCES app.books;
  COMMENT ON TABLE public.authors IS 'authors';
  COMMENT ON COLUMN public.authors.handle IS 'handle';
  COMMENT ON CONSTRAINT authors_ordered ON public.authors IS 'ordered';
  COMMENT ON SEQUENCE app.books_id_seq IS 'book ids';
  CREATE INDEX authors_lower ON public.authors (lower(handle::text));
  CREATE INDEX authors_scored ON public.authors (created DESC) INCLUDE (score) WHERE score > 10;
  CREATE INDEX authors_tags ON public.authors USING gin (tags);
  CREATE INDEX books_title ON app.books (title text_pattern_ops);
  COMMENT ON INDEX public.authors_lower IS 'lower';
  CREATE TRIGGER touch BEFORE UPDATE ON public.authors FOR EACH ROW
    WHEN (OLD.score IS DISTINCT FROM NEW.score) EXECUTE FUNCTION public.touch();
  COMMENT ON TRIGGER touch ON public.authors IS 'touch';
  CREATE VIEW public.titles AS
    SELECT a.handle, b.title FROM public.authors a JOIN app.books b ON b.author = a.id;
  CREATE VIEW public.recent AS SELECT title FROM public.titles;
  CREATE VIEW public.cheap WITH (security_invoker = true) AS
    SELECT id, price FROM app.books WHERE price < 5 WITH LOCAL CHECK OPTION;
  ALTER VIEW public.cheap ALTER COLUMN price SET DEFAULT 1;
  CREATE MATERIALIZED VIEW public.totals AS SELECT count(*) AS n FROM app.books;
  COMMENT ON VIEW public.titles IS 'titles';
  COMMENT ON COLUMN public.titles.title IS 'title';
  COMMENT ON MATERIALIZED VIEW public.totals IS 'totals';
  COMMENT ON COLUMN public.totals.n IS 'n';
  CREATE TRIGGER write INSTEAD OF INSERT ON public.titles FOR EACH ROW
    EXECUTE FUNCTION public.touch();
  COMMENT ON TRIGGER write ON public.titles IS 'write'`;

const fingerprintOf = async (client: pg.Client, managed: readonly string[]) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, wholeObjects(managed)));
  await client.query("COMMIT");
  return fingerprint;
};

native("test 2: every supported kind is extracted, reads back and replays", () =>
  server.withDatabase(async (client) => {
    await client.query(everything);
    const managed = ["public", "app"];
    const result = await run(client, managed);
    assert.deepEqual(result.omitted, []);
    assert.deepEqual(result.notes, []);
    assert.deepEqual(paths(result.parts), [
      "0-schemas",
      "1-extensions",
      "2-types",
      "4-sequences",
      "5-functions",
      "6-tables/app/books",
      "6-tables/public/authors",
      "8-views",
    ]);
    for (const { sql } of result.parts) {
      assert.equal(await formatted(sql), sql);
    }
    const joined = result.parts.map(({ sql }) => sql).join("\n");
    assert.equal(await formatted(joined), joined);
    await server.withDatabase(async (replayed) => {
      await applyExtracted(await targetOf(replayed), result.parts);
      assert.deepEqual(
        await fingerprintOf(replayed, managed),
        await fingerprintOf(client, managed),
      );
      assert.deepEqual(await run(replayed, managed), result);
    });
  }),
);

native("test 3: refused definitions and their dependents are omitted", () =>
  server.withDatabase(async (client) => {
    await client.query(`
      CREATE TABLE public.t (id integer PRIMARY KEY);
      CREATE VIEW public.filtered AS SELECT id::regclass AS n FROM public.t;
      CREATE VIEW public.reader AS SELECT n FROM public.filtered`);
    const { omitted, parts } = await run(client);
    const lines = formatExtractOmissions(omitted);
    assert.equal(lines.length, 2, lines.join("\n"));
    assert.match(lines[0]!, /^unsupported view definition public\.filtered \(.+\)$/);
    assert.deepEqual(lines.slice(1), [
      "dependent view public.reader (depends on view definition public.filtered)",
    ]);
    assert.deepEqual(paths(parts), ["6-tables/public/t"]);
  }),
);

native("test 7: a missing managed schema fails, and unmanaged schemas are named", () =>
  server.withDatabase(async (client) => {
    await client.query(`
      CREATE SCHEMA storage;
      CREATE TABLE storage.objects (id integer);
      CREATE SCHEMA auth;
      CREATE EXTENSION citext;
      CREATE SCHEMA owned;
      ALTER EXTENSION citext ADD SCHEMA owned;
      CREATE TABLE public.t (id integer)`);
    const failure = await Effect.runPromise(
      Effect.flip(extractOperation(await targetOf(client), { managedSchemas: ["public", "app"] })),
    );
    assert.equal(
      failure.message,
      "Schema app is in managedSchemas but the database has no such schema; create it or remove it from managedSchemas",
    );
    const { notes, omitted, parts } = await run(client);
    assert.deepEqual(notes, ["Not extracted (not in managedSchemas): auth, storage"]);
    assert.deepEqual(omitted, []);
    assert.deepEqual(paths(parts), ["1-extensions", "6-tables/public/t"]);
  }),
);

native("test 9: names that differ by case give the same parts in every run", () =>
  server.withDatabase(async (client) => {
    await client.query(`
      CREATE SCHEMA "App";
      CREATE SCHEMA app;
      CREATE TABLE "App".t (id integer);
      CREATE TABLE app.t (id integer);
      CREATE TABLE public."Users" (id integer);
      CREATE TABLE public.users (id integer)`);
    const managed = ["public", "app", "App"];
    const first = await run(client, managed);
    assert.deepEqual(paths(first.parts), [
      "0-schemas",
      "6-tables/App/t",
      "6-tables/app/t",
      "6-tables/public/Users",
      "6-tables/public/users",
    ]);
    assert.deepEqual(await run(client, managed.toReversed()), first);
  }),
);

native("H3: pg_get_indexdef reads the latest catalog, not the transaction snapshot", () =>
  server.withDatabase(async (client) => {
    await client.query("CREATE TABLE public.t (a integer); CREATE INDEX t_a ON public.t (a)");
    const other = new pg.Client((await server.cluster()).connection(client.database!));
    await other.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      const read = async () =>
        (
          await client.query(
            `SELECT a.attname AS snapshot, pg_get_indexdef('public.t_a'::regclass) AS latest
            FROM pg_attribute a WHERE a.attrelid = 'public.t'::regclass AND a.attnum = 1`,
          )
        ).rows[0];
      await read();
      await other.query("ALTER TABLE public.t RENAME COLUMN a TO b");
      const after = await read();
      assert.equal(after.snapshot, "a");
      assert.match(after.latest, /\(b\)$/);
      await client.query("COMMIT");
    } finally {
      await other.end();
    }
  }),
);

test("the self-check names the entries that do not read back", async () => {
  const namespaces = [
    { identity: { name: "public" }, name: "public", options: { "postgresql:predefined": true } },
  ];
  const part = { name: "public.a", path: ["6-tables", "public", "a"], sql: "CREATE TABLE a ();" };
  const missing = { columns: [], constraints: [], identity: { name: "b", schema: "public" } };
  const failure = await Effect.runPromise(
    Effect.flip(
      checkReadBack(
        [part],
        {
          extensions: [{ name: "plpgsql" }],
          namespaces,
          tables: [{ ...missing, name: "b", options: {} }],
        },
        {},
      ),
    ),
  );
  assert.equal(
    failure.message,
    "Extracted schema does not read back as the database: table public.a, table public.b",
  );
});

native("test 8: apply refuses the database of test 3 with the first refusal", () =>
  server.withDatabase(async (client) => {
    await client.query(omissions);
    const target = (await server.cluster()).url(client.database!);
    const message =
      "index public.orders_code is invalid (a failed or interrupted concurrent build or drop): drop it with DROP INDEX CONCURRENTLY, or rebuild it with REINDEX INDEX CONCURRENTLY";
    const failure = await Effect.runPromise(
      Effect.flip(inspectDatabase(client, wholeObjects(scope))),
    );
    assert.equal(failure.message, message);
    const refused = await Effect.runPromise(
      Effect.flip(applyMigrations(target, [], { namespaces: [], tables: [] }, () => Effect.void)),
    );
    assert.equal(refused.message, message);
  }),
);

// ADR 0073 Decisions 15.3 and 15.4: a procedural language is read from pg_catalog, without schema.
// It runs only where the server lists the language and its library loads.
test(
  "an installed procedural language is extracted from pg_catalog without schema",
  { skip: server.skip },
  async (t) => {
    await server.withDatabase(async (client) => {
      const name = "plperl";
      const listed = await client.query("SELECT FROM pg_available_extensions WHERE name = $1", [
        name,
      ]);
      if (listed.rowCount === 0) {
        t.skip(`extension ${name} is not available on this server`);
        return;
      }
      try {
        await client.query(`CREATE EXTENSION ${name}`);
      } catch (error) {
        if (error instanceof pg.DatabaseError && error.code === "58P01") {
          t.skip(`the library of extension ${name} cannot be loaded on this server`);
          return;
        }
        throw error;
      }
      const model = await Effect.runPromise(inspectDatabase(client, wholeObjects(scope)));
      assert.deepEqual(model.extensions, [{ name: "plperl", version: "1.0" }, { name: "plpgsql" }]);
    });
  },
);
