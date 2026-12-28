// Native tests of the external declarations of `extract` (ADR 0031 Decision 8; Decision 11, test
// 6) and of hypothesis H4. The environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { formatExtractOmissions } from "@uncutsql/core";
import type { DatabaseExternals } from "@uncutsql/core";
import { dialect, fromDatabaseSchema } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { extract as extractOperation } from "../src/index.ts";
import { inspectForExtract } from "../src/inspect.ts";
import { omitDependents } from "../src/omissions.ts";
import { inspectExternalReferences } from "../src/references.ts";
import { applyExtracted } from "./first-migration.ts";
import { wholeObjects } from "./whole-scope.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const scope = ["public"];

const extract = async (client: pg.Client) => {
  const inspection = await Effect.runPromise(inspectForExtract(client, wholeObjects(scope)));
  const { units } = await Effect.runPromise(omitDependents(client, inspection));
  const result = await Effect.runPromise(inspectExternalReferences(client, scope, units));
  return { ...result, lines: formatExtractOmissions(result.omitted) };
};

const publicNamespace = {
  identity: { name: "public" },
  name: "public",
  options: { "postgresql:predefined": true },
};

/** The declarations as `fromDatabaseSchema` writes them, formatted. */
const written = (externals: DatabaseExternals): Promise<string> =>
  Effect.runPromise(
    Effect.flatMap(
      fromDatabaseSchema({
        extensions: [{ name: "plpgsql" }],
        externals,
        namespaces: [publicNamespace],
        tables: [],
      }),
      (statements) => dialect.format(statements),
    ),
  );

const column = (name: string, type: object, notNull = false) => ({
  constraints: notNull ? [{ kind: "NotNull", properties: {} }] : [],
  dataType: type,
  key: name,
  name,
});

const externalTable = (
  name: string,
  columns: readonly object[],
  constraints: readonly object[] = [],
) => ({ columns, constraints, identity: { name, schema: "auth" }, name, options: {} });

const key = (kind: "PrimaryKey" | "Unique", ...columns: readonly string[]) => ({
  kind,
  properties: { columns },
});

const externalFunction = (name: string, type: object, volatility?: string) => ({
  definition: { returns: { type }, ...(volatility === undefined ? {} : { volatility }) },
  identity: { name, schema: "auth" },
  name,
  signature: [],
});

/** The other tool's side. */
const otherTool = `
  CREATE SCHEMA auth;
  CREATE SCHEMA extensions;
  CREATE EXTENSION citext SCHEMA extensions;
  CREATE EXTENSION pg_trgm SCHEMA extensions;
  CREATE TYPE auth.role AS ENUM ('member', 'admin');
  ALTER TYPE auth.role ADD VALUE 'guest' BEFORE 'member';
  CREATE TABLE auth.users (id uuid PRIMARY KEY, email extensions.citext NOT NULL, code text,
    a integer NOT NULL, b integer NOT NULL, role auth.role, unread inet, UNIQUE (a, b));
  CREATE UNIQUE INDEX users_code ON auth.users (code);
  CREATE TABLE auth.sessions (id integer);
  CREATE VIEW auth.active AS SELECT id FROM auth.users;
  CREATE FUNCTION auth.uid() RETURNS uuid STABLE LANGUAGE sql AS 'SELECT NULL::uuid';
  CREATE FUNCTION auth.hidden() RETURNS integer LANGUAGE sql AS 'SELECT 1';
  CREATE FUNCTION auth.trg() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`;

/** The other tool's side, then the managed objects that reference it. */
const external = `${otherTool};
  CREATE TABLE public.profiles (
    id uuid PRIMARY KEY DEFAULT auth.uid() REFERENCES auth.users (id),
    owner uuid REFERENCES auth.users,
    code text REFERENCES auth.users (code),
    x integer,
    y integer,
    roles auth.role[],
    label text,
    FOREIGN KEY (y, x) REFERENCES auth.users (b, a));
  CREATE INDEX profiles_label ON public.profiles USING gin (label extensions.gin_trgm_ops);
  CREATE TRIGGER touch BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION auth.trg();
  CREATE VIEW public.emails AS SELECT email FROM auth.users WHERE role IS NOT NULL;
  CREATE VIEW public.session_count AS SELECT count(*) AS n FROM auth.sessions;
  CREATE VIEW public.active_ids AS SELECT id FROM auth.active;
  CREATE VIEW public.active_again AS SELECT id FROM public.active_ids;
  CREATE FUNCTION public.body() RETURNS integer LANGUAGE sql AS 'SELECT auth.hidden()'`;

native("test 6: external objects are declared, and unsupported ones omit their users", () =>
  server.withDatabase(async (client) => {
    await client.query(external);
    const { externals, lines } = await extract(client);
    assert.deepEqual(lines, [
      "unsupported external view auth.active",
      "dependent view public.active_again (depends on view public.active_ids)",
      "dependent view public.active_ids (depends on external view auth.active)",
    ]);
    const integer = { name: "integer" };
    const role = { kind: "enum", name: "role", schema: "auth" };
    assert.deepEqual(externals, {
      enums: [
        {
          identity: { name: "role", schema: "auth" },
          name: "role",
          values: ["guest", "member", "admin"],
        },
      ],
      extensions: [
        { name: "citext", schema: "extensions" },
        { name: "pg_trgm", schema: "extensions" },
      ],
      functions: [
        externalFunction("trg", { name: "trigger" }),
        externalFunction("uid", { name: "uuid" }, "stable"),
      ],
      tables: [
        externalTable("sessions", []),
        externalTable(
          "users",
          [
            column("id", { name: "uuid" }, true),
            column("email", { name: "citext", schema: "extensions" }, true),
            column("code", { name: "text" }),
            column("a", integer, true),
            column("b", integer, true),
            column("role", role),
          ],
          [key("PrimaryKey", "id"), key("Unique", "a", "b"), key("Unique", "code")],
        ),
      ],
    });
    assert.equal(
      await written(externals),
      [
        "DECLARE EXTERNAL EXTENSION citext SCHEMA extensions;",
        "DECLARE EXTERNAL EXTENSION pg_trgm SCHEMA extensions;",
        "DECLARE EXTERNAL TYPE auth.role AS ENUM ('guest', 'member', 'admin');",
        "DECLARE EXTERNAL TABLE auth.sessions ();",
        "DECLARE EXTERNAL TABLE auth.users (",
        "  id UUID NOT NULL,",
        "  email extensions.citext NOT NULL,",
        "  code TEXT,",
        "  a INTEGER NOT NULL,",
        "  b INTEGER NOT NULL,",
        "  role auth.role,",
        "  PRIMARY KEY (id),",
        "  UNIQUE (a, b),",
        "  UNIQUE (code)",
        ");",
        "DECLARE EXTERNAL FUNCTION auth.trg() RETURNS TRIGGER;",
        "DECLARE EXTERNAL FUNCTION auth.uid() RETURNS UUID STABLE;",
      ].join("\n"),
    );
  }),
);

native("test 6: a first apply of the extracted files passes the external check", () =>
  server.withDatabase(async (client) => {
    await client.query(external);
    const cluster = await server.cluster();
    const result = await Effect.runPromise(extractOperation(cluster.url(client.database!)));
    assert.deepEqual(formatExtractOmissions(result.omitted), [
      "unsupported external view auth.active",
      "dependent view public.active_again (depends on view public.active_ids)",
      "dependent view public.active_ids (depends on external view auth.active)",
    ]);
    assert.deepEqual(result.notes, ["Not extracted (not in managedSchemas): auth, extensions"]);
    assert.deepEqual(
      result.parts.map(({ path }) => path!.join("/")),
      ["3-externals", "5-functions", "6-tables/public/profiles", "8-views"],
    );
    await server.withDatabase(async (target) => {
      await target.query(otherTool);
      await applyExtracted(cluster.url(target.database!), result.parts);
    });
  }),
);

native("unsupported external objects are reported with their dependents", () =>
  server.withDatabase(async (client) => {
    await client.query(`
      CREATE SCHEMA auth;
      CREATE EXTENSION pageinspect SCHEMA auth;
      CREATE SEQUENCE auth.ids;
      CREATE DOMAIN auth.positive AS integer CHECK (VALUE > 0);
      CREATE TYPE auth.pair AS (a integer, b integer);
      CREATE DOMAIN auth.addr AS integer;
      CREATE TABLE auth.hosts (id integer, address auth.addr);
      CREATE MATERIALIZED VIEW auth.totals AS SELECT 1 AS n;
      CREATE FUNCTION auth.defaulted(a integer DEFAULT 1) RETURNS integer LANGUAGE sql AS 'SELECT a';
      CREATE FUNCTION auth.out(OUT a integer) LANGUAGE sql AS 'SELECT 1';
      CREATE FUNCTION auth.address(a auth.addr) RETURNS integer LANGUAGE sql AS 'SELECT 1';
      CREATE AGGREGATE auth.total(integer) (SFUNC = int4pl, STYPE = integer);
      CREATE VIEW public.next AS SELECT nextval('auth.ids') AS id;
      CREATE TABLE public.checked (n integer CHECK (n::auth.positive > 0));
      CREATE VIEW public.paired AS SELECT ROW(1, 2)::auth.pair AS p;
      CREATE VIEW public.addresses AS SELECT address FROM auth.hosts;
      CREATE VIEW public.host_ids AS SELECT id FROM auth.hosts;
      CREATE VIEW public.totals AS SELECT n FROM auth.totals;
      CREATE VIEW public.catalog AS SELECT relnatts FROM pg_catalog.pg_class;
      CREATE VIEW public.page AS SELECT auth.page_checksum(''::bytea, 0) AS sum;
      CREATE TABLE public.defaults (n integer DEFAULT auth.defaulted(2));
      CREATE INDEX defaults_n ON public.defaults (n);
      CREATE VIEW public.outs AS SELECT auth.out() AS a;
      CREATE VIEW public.reached AS SELECT auth.address(1) AS a;
      CREATE VIEW public.summed AS SELECT auth.total(1) AS a;
      CREATE FUNCTION public.call(a integer DEFAULT auth.defaulted()) RETURNS integer
        LANGUAGE sql AS 'SELECT a'`);
    const { externals, lines } = await extract(client);
    assert.deepEqual(lines, [
      "unsupported external type auth.addr",
      "unsupported external function auth.address (with argument type auth.addr)",
      "unsupported external function auth.defaulted (with argument defaults)",
      "unsupported external sequence auth.ids",
      "unsupported external function auth.out (with an OUT argument)",
      "unsupported external type auth.pair",
      "unsupported external type auth.positive",
      "unsupported external function auth.total (of kind aggregate)",
      "unsupported external view auth.totals",
      "unsupported external extension pageinspect",
      "dependent view public.addresses (depends on external type auth.addr)",
      "dependent function public.call (depends on external function auth.defaulted)",
      "dependent table public.checked (depends on external type auth.positive)",
      "dependent table public.defaults (depends on external function auth.defaulted)",
      "dependent index public.defaults_n (depends on table public.defaults)",
      "dependent view public.next (depends on external sequence auth.ids)",
      "dependent view public.outs (depends on external function auth.out)",
      "dependent view public.page (depends on external extension pageinspect)",
      "dependent view public.paired (depends on external type auth.pair)",
      "dependent view public.reached (depends on external type auth.addr)",
      "dependent view public.summed (depends on external function auth.total)",
      "dependent view public.totals (depends on external view auth.totals)",
    ]);
    // Only what the kept views read; a pinned catalog records no dependency.
    assert.equal(
      await written(externals),
      [
        "DECLARE EXTERNAL TABLE auth.hosts (",
        "  id INTEGER",
        ");",
        "DECLARE EXTERNAL TABLE pg_catalog.pg_class (",
        "  relnatts SMALLINT NOT NULL",
        ");",
      ].join("\n"),
    );
  }),
);

native("units that are already omitted reference nothing", () =>
  server.withDatabase(async (client) => {
    await client.query(`
      CREATE SCHEMA auth;
      CREATE TABLE auth.users (id integer PRIMARY KEY);
      CREATE UNLOGGED TABLE public.parted (id integer REFERENCES auth.users);
      CREATE TABLE public.plain (id integer)`);
    const { externals, lines } = await extract(client);
    assert.deepEqual(lines, []);
    assert.deepEqual(externals, {});
  }),
);

native("H4: a function argument default records a dependency on the function it calls", () =>
  server.withDatabase(async (client) => {
    await client.query(`
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.one() RETURNS integer LANGUAGE sql AS 'SELECT 1';
      CREATE FUNCTION public.f(a integer DEFAULT auth.one()) RETURNS integer
        LANGUAGE sql AS 'SELECT a'`);
    const { rows } = await client.query(
      `SELECT deptype::text AS type FROM pg_depend
        WHERE classid = 'pg_proc'::regclass AND objid = 'public.f'::regproc
          AND refclassid = 'pg_proc'::regclass AND refobjid = 'auth.one'::regproc`,
    );
    assert.deepEqual(rows, [{ type: "n" }]);
    const { externals, lines } = await extract(client);
    assert.deepEqual(lines, []);
    assert.equal(await written(externals), "DECLARE EXTERNAL FUNCTION auth.one() RETURNS INTEGER;");
  }),
);
