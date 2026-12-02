// Native tests of the collecting introspection (ADR 0031 Decision 11, tests 3 without the view
// definition, 4, 5 and 8). The environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { formatExtractOmissions } from "@uncutsql/core";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { applyMigrations } from "../src/index.ts";
import { inspectDatabase, inspectForExtract } from "../src/inspect.ts";
import { omitDependents } from "../src/omissions.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const scope = ["public"];

const extract = async (client: pg.Client) => {
  const inspection = await Effect.runPromise(inspectForExtract(client, scope));
  const result = await Effect.runPromise(omitDependents(client, inspection));
  return { ...result, inspection, lines: formatExtractOmissions(result.omitted) };
};

const names = (items: readonly { readonly name: string }[] | undefined) =>
  (items ?? []).map(({ name }) => name);

/** Test 3: every kind of omission that a table, an index or a comment can have. */
const omissions = `
  CREATE TABLE public.events (id integer PRIMARY KEY) PARTITION BY RANGE (id);
  CREATE TABLE public.event_tags (event integer REFERENCES public.events);
  CREATE VIEW public.event_ids AS SELECT id FROM public.events;
  CREATE DOMAIN public.pos AS integer CHECK (VALUE > 0);
  CREATE TABLE public.counts (id integer PRIMARY KEY, n public.pos);
  CREATE INDEX counts_id ON public.counts (id);
  CREATE FUNCTION public.same(a integer, b integer) RETURNS boolean LANGUAGE sql
    AS 'SELECT a = b';
  CREATE OPERATOR public.=== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = public.same);
  CREATE VIEW public.compared AS SELECT 1 OPERATOR(public.===) 1 AS same;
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
      "unsupported operator public.===",
      "unsupported column type pos public.counts.n",
      "unsupported partitioned table public.events",
      "unsupported storage parameter fillfactor public.orders",
      "unsupported index public.orders_code (is invalid (a failed or interrupted concurrent build or drop): drop it with DROP INDEX CONCURRENTLY, or rebuild it with REINDEX INDEX CONCURRENTLY)",
      "unsupported comment on index public.orders_pkey (cannot be represented: it is the index of constraint orders_pkey; remove the comment, or comment on the constraint)",
      "unsupported domain public.pos",
      "dependent view public.compared (depends on operator public.===)",
      "dependent index public.counts_id (depends on column type pos public.counts.n)",
      "dependent view public.event_ids (depends on partitioned table public.events)",
      "dependent table public.event_tags (depends on partitioned table public.events)",
    ]);
    // Refused units are gone before the dependents are omitted.
    assert.deepEqual(names(inspection.model.tables), ["event_tags", "orders"]);
    assert.deepEqual(names(inspection.model.views), ["compared", "event_ids"]);
    assert.deepEqual(names(model.tables), ["orders"]);
    assert.deepEqual(names(model.tables[0]?.indexes), ["orders_note"]);
    assert.deepEqual(names(model.functions), ["same"]);
    assert.equal(model.views, undefined);
  }),
);

native("a dropped sequence, enum or function makes its users dependents", () =>
  server.withDatabase(async (client) => {
    await client.query(`
      CREATE UNLOGGED SEQUENCE public.ids;
      CREATE TABLE public.numbered (id bigint DEFAULT nextval('public.ids'));
      CREATE FUNCTION public.leak() RETURNS integer LANGUAGE sql LEAKPROOF AS 'SELECT 1';
      CREATE TABLE public.checked (n integer CHECK (n > public.leak()));
      CREATE TABLE public.plain (n integer);
      CREATE FUNCTION public.body() RETURNS integer LANGUAGE sql AS 'SELECT public.leak()';
      CREATE FUNCTION public.noop() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
      ALTER FUNCTION public.noop() SET work_mem = '1MB';
      CREATE TRIGGER touch BEFORE INSERT ON public.plain
        FOR EACH ROW EXECUTE FUNCTION public.noop()`);
    const { lines, model } = await extract(client);
    assert.deepEqual(lines, [
      "unsupported unlogged sequence public.ids",
      "unsupported leakproof function public.leak",
      "unsupported function public.noop (with configuration work_mem)",
      "dependent table public.checked (depends on leakproof function public.leak)",
      "dependent table public.numbered (depends on unlogged sequence public.ids)",
      "dependent trigger public.plain.touch (depends on function public.noop)",
    ]);
    assert.deepEqual(names(model.tables), ["plain"]);
    // A function body records no dependency.
    assert.deepEqual(names(model.functions), ["body"]);
    assert.equal(model.sequences, undefined);
    assert.equal(model.triggers, undefined);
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
        CREATE TABLE public.u (id integer) TABLESPACE extract_space;
        CREATE MATERIALIZED VIEW public.m AS SELECT 1 AS one`);
      const { lines, model } = await extract(client);
      assert.deepEqual(lines, [
        "unsupported replica identity public.t",
        "unsupported storage parameter toast.autovacuum_enabled public.t",
        "unsupported column statistics target public.t.n",
        "unsupported column storage public.t.note",
        "unsupported clustered index public.t_n",
        "unsupported storage parameter fillfactor public.t_pkey",
        "unsupported tablespace extract_space public.u",
      ]);
      assert.deepEqual(model, await Effect.runPromise(inspectDatabase(client, scope)));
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

native("test 5: owners, grants and default privileges are ignored", () =>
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
      assert.deepEqual(after.model, before.model);
    } finally {
      await client.query("DROP OWNED BY extract_owner CASCADE");
      await client.query("DROP ROLE extract_owner");
    }
  }),
);

native("test 8: apply refuses the database of test 3 with the first refusal", () =>
  server.withDatabase(async (client) => {
    await client.query(omissions);
    const target = (await server.cluster()).url(client.database!);
    const message =
      "index public.orders_code is invalid (a failed or interrupted concurrent build or drop): drop it with DROP INDEX CONCURRENTLY, or rebuild it with REINDEX INDEX CONCURRENTLY";
    const failure = await Effect.runPromise(Effect.flip(inspectDatabase(client, scope)));
    assert.equal(failure.message, message);
    const refused = await Effect.runPromise(
      Effect.flip(applyMigrations(target, [], { namespaces: [], tables: [] }, () => Effect.void)),
    );
    assert.equal(refused.message, message);
  }),
);
