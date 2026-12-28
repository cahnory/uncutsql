// ADR 0074 Decision 5 (PGP-05-5, PGP-05-6) against PostgreSQL 18.7: GRANT and REVOKE on the objects of the
// database. After a sequence of statements, the lists of replay are the engine's, compared as sets;
// each refusal carries PostgreSQL's SQLSTATE and message. Roles reach the whole cluster: on the
// embedded cluster only, and every check removes its own. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { privilegesKey } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import type { AccessItem } from "../../src/model/access-lists.ts";
import { shownItems as shown } from "./builtin-catalog.ts";
import { clusterChecks, replay, sameRefusals } from "./cluster-check.ts";
import type { Refusal } from "./cluster-check.ts";
import type { Client, Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const roles = ["pgv_r", "pgv_q"];
const declared = roles.map((role) => `DECLARE EXTERNAL ROLE ${role}`);

const objects: readonly string[] = [
  "CREATE SCHEMA app",
  "CREATE TABLE t (a int, b int)",
  "CREATE INDEX t_b ON t (b)",
  "CREATE VIEW v AS SELECT a FROM t",
  "CREATE SEQUENCE s",
  "CREATE TABLE i (a int GENERATED ALWAYS AS IDENTITY, b serial)",
  "CREATE TYPE e AS ENUM ('a')",
  "CREATE DOMAIN d AS int",
  "CREATE TYPE c AS (x int)",
  "CREATE TYPE rg AS RANGE (subtype = int4)",
  "CREATE FUNCTION f(int) RETURNS int LANGUAGE sql AS 'select 1'",
  "CREATE PROCEDURE pr() LANGUAGE sql AS 'select 1'",
  "CREATE FOREIGN DATA WRAPPER w",
  "CREATE SERVER sv FOREIGN DATA WRAPPER w",
  "CREATE EXTENSION citext",
  "CREATE EXTENSION pg_stat_statements",
  "CREATE EXTENSION postgres_fdw",
];

const role = (column: string) =>
  `CASE WHEN ${column} = 0 THEN 'public' WHEN pg_get_userbyid(${column}) = current_user
     THEN 'CURRENT_USER' ELSE pg_get_userbyid(${column})::text END`;

/** The list of one object and its default, an initial list of a catalog included. */
export const object = (
  catalog: string,
  acl: string,
  owner: string,
  kind: string,
  where: string,
): string =>
  `SELECT coalesce(o.${acl}, acldefault(${kind}, o.${owner})) AS acl,
     coalesce((SELECT initprivs FROM pg_init_privs p WHERE p.objoid = o.oid
       AND p.classoid = '${catalog}'::regclass AND p.objsubid = 0),
       acldefault(${kind}, o.${owner})) AS fallback
   FROM ${catalog} o WHERE ${where}`;

export const relation = (name: string) =>
  object(
    "pg_class",
    "relacl",
    "relowner",
    `(CASE o.relkind WHEN 'S' THEN 's' ELSE 'r' END)::"char"`,
    `o.oid = '${name}'::regclass`,
  );
export const column = (name: string, of: string) =>
  `SELECT coalesce(attacl, '{}') AS acl, '{}'::aclitem[] AS fallback FROM pg_attribute
   WHERE attrelid = '${name}'::regclass AND attname = '${of}'`;
export const type = (name: string) =>
  object("pg_type", "typacl", "typowner", "'T'", `o.oid = '${name}'::regtype`);
export const routine = (signature: string) =>
  object("pg_proc", "proacl", "proowner", "'f'", `o.oid = '${signature}'::regprocedure`);
const language = (name: string) =>
  object("pg_language", "lanacl", "lanowner", "'l'", `o.lanname = '${name}'`);
export const namespace = (name: string) =>
  object("pg_namespace", "nspacl", "nspowner", "'n'", `o.nspname = '${name}'`);

/** The engine's list of each object, by the `privilegesKey` of its target. */
const probes: Readonly<Record<string, string>> = {
  "column public.s.last_value": column("s", "last_value"),
  "column public.t.a": column("t", "a"),
  "column public.t.b": column("t", "b"),
  "domain public.d": type("d"),
  "enum public.e": type("e"),
  "foreign-data wrapper postgres_fdw": object(
    "pg_foreign_data_wrapper",
    "fdwacl",
    "fdwowner",
    "'F'",
    "o.fdwname = 'postgres_fdw'",
  ),
  "foreign-data wrapper w": object(
    "pg_foreign_data_wrapper",
    "fdwacl",
    "fdwowner",
    "'F'",
    "o.fdwname = 'w'",
  ),
  'function pg_catalog.abs({"name":"integer"})': routine("abs(int4)"),
  "function pg_catalog.pg_config()": routine("pg_config()"),
  'function public.citext_eq({"name":"citext","schema":"public"}, {"name":"citext","schema":"public"})':
    routine("citext_eq(citext,citext)"),
  'function public.f({"name":"integer"})': routine("f(int)"),
  'function public.pg_stat_statements_reset({"name":"oid"}, {"name":"oid"}, {"name":"bigint"}, {"name":"boolean"})':
    routine("pg_stat_statements_reset(oid,oid,bigint,boolean)"),
  "function public.pr()": routine("pr()"),
  "language plpgsql": language("plpgsql"),
  "language sql": language("sql"),
  "schema app": namespace("app"),
  // The initial list of `public` in a database made from `template0`.
  "schema public": `SELECT nspacl AS acl,
      '{pg_database_owner=UC/pg_database_owner,=U/pg_database_owner}'::aclitem[] AS fallback
    FROM pg_namespace WHERE nspname = 'public'`,
  "sequence public.i_a_seq": relation("i_a_seq"),
  "sequence public.s": relation("s"),
  "server sv": object("pg_foreign_server", "srvacl", "srvowner", "'S'", "o.srvname = 'sv'"),
  "table public.t": relation("t"),
  "type pg_catalog.int4": type("int4"),
  "type public.c": type("c"),
  "type public.citext": type("citext"),
  "type public.rg": type("rg"),
  "type public.t": type("t"),
  "type public.v": type("v"),
  "view column public.v.a": column("v", "a"),
  "view public.pg_stat_statements": relation("pg_stat_statements"),
  "view public.v": relation("v"),
};

/** Each script after `objects`. Between them they reach every probe. */
const scripts: readonly (readonly string[])[] = [
  [
    "GRANT SELECT, UPDATE (a) ON t TO pgv_r, PUBLIC",
    "GRANT ALL (a) ON v TO pgv_r",
    "GRANT SELECT ON v TO pgv_q",
    "GRANT SELECT (b) ON t TO pgv_q",
    "GRANT SELECT (last_value) ON s TO pgv_r",
    "GRANT USAGE ON s TO pgv_r",
    "GRANT SELECT ON i_a_seq TO pgv_r",
    "GRANT USAGE ON TYPE t, v, e, c, rg, int4, citext TO pgv_r",
    "REVOKE USAGE ON DOMAIN d FROM PUBLIC",
    "GRANT EXECUTE ON FUNCTION f(int), abs(int), citext_eq(citext, citext) TO pgv_r",
    "GRANT EXECUTE ON PROCEDURE pr TO pgv_r",
    "GRANT EXECUTE ON ROUTINE pg_stat_statements_reset, pg_config TO pgv_r",
    "GRANT SELECT ON pg_stat_statements TO pgv_r",
    "GRANT USAGE ON LANGUAGE sql, plpgsql TO pgv_r",
    "GRANT USAGE ON SCHEMA public, app TO pgv_r",
    "GRANT USAGE ON FOREIGN DATA WRAPPER w, postgres_fdw TO pgv_r",
    "GRANT USAGE ON FOREIGN SERVER sv TO pgv_r WITH GRANT OPTION",
  ],
  [
    "GRANT SELECT ON t TO pgv_r, pgv_q WITH GRANT OPTION",
    "GRANT SELECT ON t TO pgv_r",
    "REVOKE GRANT OPTION FOR SELECT ON t FROM pgv_r CASCADE",
    "GRANT SELECT (a), INSERT (a) ON t TO pgv_r, pgv_q",
    "GRANT SELECT (b) ON t TO pgv_r",
    "REVOKE SELECT ON t FROM pgv_r",
    "REVOKE SELECT (a) ON t FROM pgv_q",
    "GRANT ALL ON v TO pgv_q",
    "REVOKE ALL ON v FROM pgv_q",
    "GRANT DELETE, SELECT ON s TO pgv_r",
    "GRANT DELETE ON TABLE s TO pgv_q",
    "GRANT ALL (last_value) ON s TO pgv_q",
    "REVOKE USAGE ON s FROM CURRENT_USER",
    "REVOKE ALL ON FUNCTION f(int) FROM PUBLIC, CURRENT_USER",
    "REVOKE ALL ON SCHEMA public FROM PUBLIC",
    "REVOKE ALL ON LANGUAGE sql FROM PUBLIC",
    "REVOKE ALL ON TYPE e, int4 FROM PUBLIC",
  ],
  [
    "GRANT SELECT ON t, v TO pgv_r",
    "GRANT INSERT (a) ON t TO pgv_r",
    "REVOKE ALL ON t, v FROM pgv_r",
    "REVOKE ALL ON t FROM CURRENT_USER",
    "GRANT USAGE ON SCHEMA public TO CURRENT_USER",
  ],
];

const incompatible = "IncompatibleChange";
const wrongKind = "WrongObjectKind";
const refusals: readonly Refusal[] = [
  ["GRANT SELECT ON t TO pgv_r GRANTED BY pgv_q", incompatible, "0A000"],
  ["GRANT SELECT ON t, nosuch TO pgv_no", "UndeclaredTable", "42P01"],
  ["GRANT SELECT ON SEQUENCE nosuch TO pgv_r", "UndeclaredSequence", "42P01"],
  ["GRANT SELECT ON t TO pgv_no", "UndeclaredRole", "42704"],
  ["GRANT SELECT ON SEQUENCE t TO pgv_r", wrongKind, "42809"],
  ["GRANT DELETE ON SEQUENCE t TO pgv_r", incompatible, "0LP01"],
  ["GRANT USAGE ON t TO pgv_r", incompatible, "0LP01"],
  ["REVOKE USAGE ON t FROM pgv_r", incompatible, "0LP01"],
  ["GRANT EXECUTE ON s TO pgv_r", incompatible, "0LP01"],
  ["GRANT USAGE (a) ON t TO pgv_r", incompatible, "0LP01"],
  ["GRANT USAGE (nosuch) ON t TO pgv_r", incompatible, "0LP01"],
  ["GRANT SELECT (a) ON SEQUENCE s TO pgv_r", incompatible, "0LP01"],
  ["GRANT USAGE (a) ON TYPE e TO pgv_r", incompatible, "0LP01"],
  ["GRANT SELECT (nosuch) ON t TO pgv_r", "UndeclaredColumn", "42703"],
  ["GRANT SELECT (nosuch) ON s TO pgv_r", "UndeclaredColumn", "42703"],
  ["GRANT SELECT (a) ON t TO PUBLIC WITH GRANT OPTION", incompatible, "0LP01"],
  ["GRANT USAGE ON FOREIGN SERVER sv TO PUBLIC WITH GRANT OPTION", incompatible, "0LP01"],
  ["GRANT USAGE ON TYPE e TO pgv_r, pgv_no", "UndeclaredRole", "42704"],
  ["GRANT SELECT ON t_b TO pgv_r", wrongKind, "42809"],
  ["GRANT SELECT ON c TO pgv_r", wrongKind, "42809"],
  ["GRANT USAGE ON DOMAIN e TO pgv_r", wrongKind, "42809"],
  ["GRANT USAGE ON DOMAIN int4 TO pgv_r", wrongKind, "42809"],
  ["GRANT USAGE ON TYPE _e TO pgv_r", incompatible, "0LP01"],
  ["GRANT USAGE ON TYPE _int4 TO pgv_r", incompatible, "0LP01"],
  ["GRANT USAGE ON TYPE int4multirange TO pgv_r", incompatible, "0LP01"],
  ["GRANT USAGE ON TYPE rg_multirange TO pgv_r", incompatible, "0LP01"],
  ["GRANT USAGE ON TYPE nosuch TO pgv_r", "UndeclaredType", "42704"],
  ["GRANT EXECUTE ON FUNCTION f(text) TO pgv_r", "UndeclaredFunction", "42883"],
  ["GRANT EXECUTE ON FUNCTION abs TO pgv_r", "AmbiguousFunctionCall", "42725"],
  ["GRANT EXECUTE ON PROCEDURE f(int) TO pgv_r", wrongKind, "42809"],
  ["GRANT EXECUTE ON FUNCTION pr() TO pgv_r", wrongKind, "42809"],
  ["GRANT EXECUTE ON PROCEDURE abs(int) TO pgv_r", wrongKind, "42809"],
  ["GRANT USAGE ON LANGUAGE nosuch TO pgv_r", "UndeclaredLanguage", "42704"],
  ["GRANT USAGE ON LANGUAGE internal TO pgv_r", incompatible, "42809"],
  ["GRANT USAGE ON SCHEMA nosuch TO pgv_r", "UndeclaredNamespace", "3F000"],
  ["GRANT USAGE ON FOREIGN SERVER nosuch TO pgv_r", "UndeclaredServer", "42704"],
  ["GRANT USAGE ON FOREIGN DATA WRAPPER nosuch TO pgv_r", "UndeclaredForeignDataWrapper", "42704"],
];

export const withRoles = async (
  client: Client,
  body: () => Promise<void>,
  names: readonly string[] = roles,
): Promise<void> => {
  for (const name of names) {
    await client.query(`CREATE ROLE ${name}`);
  }
  try {
    await body();
  } finally {
    await client.query("ROLLBACK");
    for (const name of names) {
      await client.query(`DROP OWNED BY ${name}`);
      await client.query(`DROP ROLE ${name}`);
    }
  }
};

export const serverList = async (client: Client, probe: string, which: "acl" | "fallback") => {
  const { rows } = await client.query(
    `SELECT x.privilege_type AS privilege, x.is_grantable AS grantable,
       ${role("x.grantee")} AS grantee, ${role("x.grantor")} AS grantor
     FROM (${probe}) AS s, LATERAL aclexplode(NULLIF(s.${which}, '{}')) AS x`,
  );
  return shown(rows as AccessItem[]);
};

/**
 * After `statements`, the lists of replay are those of the objects of `probed`, and replay keeps
 * no other. Runs in the transaction of the caller.
 */
export const sameLists = async (
  client: Client,
  external: readonly string[],
  statements: readonly string[],
  probed: Readonly<Record<string, string>>,
): Promise<readonly string[]> => {
  await client.query("BEGIN");
  for (const statement of statements) {
    await client.query(statement);
  }
  const model = await Effect.runPromise(replay([...external, ...statements]));
  const lists = new Map(
    (model.privileges ?? []).map((list) => [privilegesKey(list.target), list.items]),
  );
  for (const key of lists.keys()) {
    assert.ok(key in probed, key);
  }
  for (const [key, probe] of Object.entries(probed)) {
    const items = lists.get(key);
    assert.deepEqual(
      items === undefined ? await serverList(client, probe, "fallback") : shown(items),
      await serverList(client, probe, "acl"),
      `${key}: ${statements.join("; ")}`,
    );
  }
  return [...lists.keys()];
};

const owners = ["pgv_a", "pgv_b", "pgv_c"];
const declaredOwners = owners.map((name) => `DECLARE EXTERNAL ROLE ${name}`);

/** The cases of ADR 0074 native check 2, on tables, then every other object that changes owner. */
const ownerCases: readonly (readonly [
  statements: readonly string[],
  probed: Readonly<Record<string, string>>,
])[] = [
  ...["pgv_b", "pgv_c"].map(
    (next) =>
      [
        [
          "CREATE TABLE t (a int)",
          "ALTER TABLE t OWNER TO pgv_a",
          "GRANT SELECT ON t TO pgv_c WITH GRANT OPTION",
          "GRANT UPDATE ON t TO PUBLIC",
          "GRANT DELETE ON t TO pgv_b",
          `ALTER TABLE t OWNER TO ${next}`,
        ],
        { "table public.t": relation("t") },
      ] as const,
  ),
  [["CREATE TABLE t (a int)", "ALTER TABLE t OWNER TO pgv_a"], { "table public.t": relation("t") }],
  [
    ["CREATE TABLE t (a int)", "REVOKE ALL ON t FROM CURRENT_USER", "ALTER TABLE t OWNER TO pgv_a"],
    { "table public.t": relation("t") },
  ],
  // The new owner's default: the list goes.
  [
    [
      "CREATE TABLE t (a int)",
      "GRANT SELECT ON t TO pgv_a",
      "REVOKE ALL ON t FROM CURRENT_USER",
      "ALTER TABLE t OWNER TO pgv_a",
    ],
    { "table public.t": relation("t") },
  ],
  [
    [
      "CREATE TABLE t (a int)",
      "CREATE VIEW v AS SELECT a FROM t",
      "CREATE MATERIALIZED VIEW m AS SELECT 1 AS a",
      "CREATE SEQUENCE s",
      "CREATE TYPE e AS ENUM ('a')",
      "CREATE DOMAIN d AS int",
      "CREATE SCHEMA app",
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'select 1'",
      "GRANT SELECT (a) ON t TO pgv_a",
      "GRANT SELECT (a) ON v TO pgv_c",
      "GRANT SELECT ON v, m TO pgv_c",
      "GRANT USAGE ON SEQUENCE s TO pgv_c",
      "GRANT USAGE ON TYPE t, e, d TO pgv_c",
      "GRANT USAGE ON SCHEMA app, public TO pgv_c",
      "GRANT EXECUTE ON FUNCTION f() TO pgv_c",
      "ALTER TABLE t OWNER TO pgv_a",
      "ALTER VIEW v OWNER TO pgv_a",
      "ALTER MATERIALIZED VIEW m OWNER TO pgv_a",
      "ALTER SEQUENCE s OWNER TO pgv_a",
      "ALTER TYPE e OWNER TO pgv_a",
      "ALTER DOMAIN d OWNER TO pgv_a",
      "ALTER SCHEMA app OWNER TO pgv_a",
      "ALTER SCHEMA public OWNER TO pgv_a",
      "ALTER FUNCTION f() OWNER TO pgv_a",
    ],
    {
      "column public.t.a": column("t", "a"),
      "domain public.d": type("d"),
      "enum public.e": type("e"),
      "function public.f()": routine("f()"),
      "schema app": namespace("app"),
      "schema public": `SELECT nspacl AS acl, NULL::aclitem[] AS fallback
        FROM pg_namespace WHERE nspname = 'public'`,
      "sequence public.s": relation("s"),
      "type public.t": type("t"),
      "view column public.v.a": column("v", "a"),
      "view public.m": relation("m"),
      "view public.v": relation("v"),
    },
  ],
  // Owned and identity sequences follow their table.
  [
    [
      "CREATE TABLE t (a int GENERATED ALWAYS AS IDENTITY, b serial, c int)",
      "CREATE SEQUENCE os",
      "ALTER SEQUENCE os OWNED BY t.c",
      "GRANT USAGE ON SEQUENCE t_a_seq, t_b_seq, os TO pgv_c",
      "GRANT SELECT (last_value) ON t_a_seq, os TO pgv_c",
      "ALTER TABLE t OWNER TO pgv_a",
      "GRANT SELECT ON SEQUENCE os TO pgv_b",
    ],
    {
      "column public.os.last_value": column("os", "last_value"),
      "column public.t_a_seq.last_value": column("t_a_seq", "last_value"),
      "sequence public.os": relation("os"),
      "sequence public.t_a_seq": relation("t_a_seq"),
      "sequence public.t_b_seq": relation("t_b_seq"),
    },
  ],
  // A released sequence keeps the owner of its table.
  [
    [
      "CREATE TABLE t (c int)",
      "ALTER TABLE t OWNER TO pgv_a",
      "CREATE SEQUENCE os",
      "ALTER SEQUENCE os OWNER TO pgv_a",
      "ALTER SEQUENCE os OWNED BY t.c",
      "GRANT USAGE ON SEQUENCE os TO pgv_c",
      "ALTER TABLE t OWNER TO pgv_b",
      "ALTER SEQUENCE os OWNED BY NONE",
    ],
    { "sequence public.os": relation("os") },
  ],
  [
    [
      "CREATE TABLE t (a int)",
      "GRANT SELECT ON t TO pgv_a WITH GRANT OPTION",
      "GRANT SELECT (a) ON t TO pgv_c",
      "ALTER ROLE pgv_a RENAME TO pgv_d",
      "ALTER TABLE t OWNER TO pgv_b",
    ],
    { "column public.t.a": column("t", "a"), "table public.t": relation("t") },
  ],
];

/**
 * Who holds a privilege: the noun and name of every object whose list names `grantee`. The catalog
 * does not list type input and output functions (planner decision F8, a known limit).
 */
const holders = (grantee: string) => `
  SELECT CASE relkind WHEN 'S' THEN 'sequence' ELSE 'relation' END AS noun, relname AS name
    FROM pg_class c WHERE EXISTS (SELECT FROM aclexplode(relacl) x WHERE x.grantee = '${grantee}'::regrole)
  UNION ALL SELECT 'routine', proname FROM pg_proc
    WHERE proname NOT IN ('citextin', 'citextout', 'citextrecv', 'citextsend')
      AND EXISTS (SELECT FROM aclexplode(proacl) x WHERE x.grantee = '${grantee}'::regrole)`;

const expansionSetup = [
  "CREATE SCHEMA app",
  "CREATE TABLE t (a int GENERATED ALWAYS AS IDENTITY, b serial)",
  "CREATE TABLE p (a int) PARTITION BY RANGE (a)",
  "CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (1)",
  "CREATE VIEW v AS SELECT 1 AS a",
  "CREATE MATERIALIZED VIEW m AS SELECT 1 AS a",
  "CREATE FOREIGN DATA WRAPPER w",
  "CREATE SERVER sv FOREIGN DATA WRAPPER w",
  "CREATE FOREIGN TABLE ft (a int) SERVER sv",
  "CREATE SEQUENCE s",
  "CREATE TYPE c AS (x int)",
  "CREATE INDEX t_b ON t (b)",
  "CREATE FUNCTION f(int) RETURNS int LANGUAGE sql AS 'select 1'",
  "CREATE AGGREGATE total (int) (SFUNC = int4pl, STYPE = int)",
  "CREATE PROCEDURE pr() LANGUAGE sql AS 'select 1'",
  "CREATE EXTENSION citext",
  "CREATE EXTENSION pg_stat_statements",
];

const expansions: readonly string[] = [
  "GRANT SELECT ON ALL TABLES IN SCHEMA public, app TO pgv_r",
  "GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO pgv_r",
  "GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO pgv_r",
  "GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA public TO pgv_r",
  "GRANT EXECUTE ON ALL ROUTINES IN SCHEMA public TO pgv_r",
  "GRANT EXECUTE ON ALL ROUTINES IN SCHEMA pg_catalog TO pgv_r",
];

/** The noun and name of each target of the model that names `grantee`. */
const modelHolders = (model: DatabaseSchema, grantee: string) =>
  (model.privileges ?? []).flatMap(({ items, target }) => {
    if (!items.some((item) => item.grantee === grantee)) {
      return [];
    }
    if (target.kind === "function") {
      return [`routine ${target.identity.name}`];
    }
    assert.ok("identity" in target, target.kind);
    return [`${target.kind === "sequence" ? "sequence" : "relation"} ${target.identity.name}`];
  });

/** The elements of a `CREATE SCHEMA`, with names the elements create and names `public` holds. */
const schemaElements = [
  "CREATE TABLE t (a int)",
  "CREATE TABLE u (a int)",
  "CREATE SCHEMA sc GRANT SELECT ON t, u TO pgv_r GRANT USAGE ON SEQUENCE x_a_seq TO pgv_r " +
    "GRANT INSERT ON x TO pgv_q GRANT USAGE ON SCHEMA sc TO pgv_r GRANT USAGE ON TYPE x TO pgv_r " +
    "CREATE TABLE x (a serial) CREATE TABLE t (a int)",
];

const schemaElementProbes: Readonly<Record<string, string>> = {
  "schema sc": namespace("sc"),
  "sequence sc.x_a_seq": relation("sc.x_a_seq"),
  "table public.u": relation("public.u"),
  "table sc.t": relation("sc.t"),
  "table sc.x": relation("sc.x"),
  "type sc.x": type("sc.x"),
};

/** One privilege each, so that PostgreSQL's one detail line is the one replay names. */
const drops: readonly (readonly string[])[] = [
  ["CREATE TABLE t (a int)", "GRANT SELECT ON t TO pgv_r"],
  ["CREATE TABLE t (a int)", "GRANT SELECT (a) ON t TO pgv_r"],
  ["CREATE VIEW v AS SELECT 1 AS a", "GRANT SELECT ON v TO pgv_r"],
  ["CREATE VIEW v AS SELECT 1 AS a", "GRANT SELECT (a) ON v TO pgv_r"],
  ["CREATE MATERIALIZED VIEW m AS SELECT 1 AS a", "GRANT SELECT ON m TO pgv_r"],
  ["CREATE SEQUENCE s", "GRANT USAGE ON SEQUENCE s TO pgv_r"],
  ["CREATE TABLE t (a serial)", "GRANT USAGE ON SEQUENCE t_a_seq TO pgv_r"],
  [
    "CREATE TABLE t (a int GENERATED ALWAYS AS IDENTITY)",
    "GRANT USAGE ON SEQUENCE t_a_seq TO pgv_r",
  ],
  [
    "CREATE TABLE t (a int GENERATED ALWAYS AS IDENTITY)",
    "GRANT SELECT (last_value) ON t_a_seq TO pgv_r",
  ],
  ["CREATE TABLE t (a int)", "GRANT USAGE ON TYPE t TO pgv_r"],
  ["CREATE TYPE e AS ENUM ('a')", "GRANT USAGE ON TYPE e TO pgv_r"],
  ["CREATE DOMAIN d AS int", "GRANT USAGE ON DOMAIN d TO pgv_r"],
  [
    "CREATE FUNCTION f(int, text) RETURNS int LANGUAGE sql AS 'select 1'",
    "GRANT EXECUTE ON FUNCTION f(int, text) TO pgv_r",
  ],
  ["CREATE PROCEDURE pr() LANGUAGE sql AS 'select 1'", "GRANT EXECUTE ON PROCEDURE pr() TO pgv_r"],
  ["CREATE SCHEMA app", "GRANT USAGE ON SCHEMA app TO pgv_r"],
  ["CREATE SCHEMA app", "CREATE TABLE app.t (a int)", "GRANT SELECT ON app.t TO pgv_r"],
  ["GRANT USAGE ON LANGUAGE sql TO pgv_r"],
  ["GRANT EXECUTE ON FUNCTION abs(int) TO pgv_r"],
  ["GRANT USAGE ON TYPE int4 TO pgv_r"],
  ["CREATE EXTENSION citext", "GRANT USAGE ON TYPE citext TO pgv_r"],
  ["CREATE EXTENSION citext", "GRANT EXECUTE ON FUNCTION citext_eq(citext, citext) TO pgv_r"],
  ["CREATE FOREIGN DATA WRAPPER w", "GRANT USAGE ON FOREIGN DATA WRAPPER w TO pgv_r"],
  [
    "CREATE FOREIGN DATA WRAPPER w",
    "CREATE SERVER sv FOREIGN DATA WRAPPER w",
    "GRANT USAGE ON FOREIGN SERVER sv TO pgv_r",
  ],
];

export const objectPrivilegeTests = (native: Native, server: NativeServer): void => {
  const check = clusterChecks(native, server, "creates roles");

  check("object privileges: the refusals are PostgreSQL's", (client) =>
    withRoles(client, async () => {
      for (const statement of objects) {
        await client.query(statement);
      }
      await sameRefusals(client, [...declared, ...objects], refusals);
    }),
  );

  check("object privileges: the lists match the catalogs", async (client) => {
    const reached = new Set<string>();
    for (const statements of scripts) {
      await withRoles(client, async () => {
        const found = await sameLists(client, declared, [...objects, ...statements], probes);
        for (const key of found) {
          reached.add(key);
        }
      });
    }
    assert.deepEqual([...reached].toSorted(), Object.keys(probes).toSorted());
  });

  check("object privileges: owner changes and role renames move the lists", async (client) => {
    for (const [statements, probed] of ownerCases) {
      await withRoles(
        client,
        async () => {
          await sameLists(client, declaredOwners, statements, probed);
        },
        owners,
      );
    }
  });

  check("object privileges: ALL … IN SCHEMA covers what PostgreSQL covers", async (client) => {
    for (const expansion of expansions) {
      await withRoles(client, async () => {
        const statements = [...expansionSetup, expansion];
        await client.query("BEGIN");
        for (const statement of statements) {
          await client.query(statement);
        }
        const model = await Effect.runPromise(replay([...declared, ...statements]));
        const { rows } = await client.query(holders("pgv_r"));
        assert.deepEqual(
          modelHolders(model, "pgv_r").toSorted(),
          (rows as { name: string; noun: string }[])
            .map(({ name, noun }) => `${noun} ${name}`)
            .toSorted(),
          expansion,
        );
      });
    }
  });

  check("object privileges: the GRANT elements of CREATE SCHEMA", (client) =>
    withRoles(client, async () => {
      await sameLists(client, declared, schemaElements, schemaElementProbes);
    }),
  );

  check("object privileges: DROP ROLE names a privilege as PostgreSQL does", async (client) => {
    for (const statements of drops) {
      await withRoles(client, async () => {
        await client.query("BEGIN");
        for (const statement of statements) {
          await client.query(statement);
        }
        const failure = await client.query("DROP ROLE pgv_r").then(
          () => assert.fail(statements.join("; ")),
          (error: { readonly detail?: string }) => error,
        );
        const result = await Effect.runPromise(
          Effect.flip(replay(["CREATE ROLE pgv_r", ...statements, "DROP ROLE pgv_r"])),
        );
        const { diagnostics } = result as unknown as {
          diagnostics: { code: string; message: string }[];
        };
        assert.deepEqual(
          diagnostics.map(({ code, message }) => [code, message]),
          [
            [
              "DependentObject",
              `DROP ROLE pgv_r: role "pgv_r" cannot be dropped because some objects depend on it (${failure.detail})`,
            ],
          ],
          statements.join("; "),
        );
      });
    }
  });
};
