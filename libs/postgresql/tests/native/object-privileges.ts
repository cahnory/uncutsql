// ADR 0074 Decision 5 (PGP-05-5) against PostgreSQL 18.7: GRANT and REVOKE on the objects of the
// database. After a sequence of statements, the lists of replay are the engine's, compared as sets;
// each refusal carries PostgreSQL's SQLSTATE and message. Roles reach the whole cluster: on the
// embedded cluster only, and every check removes its own. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { privilegesKey } from "@uncutsql/core";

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
const object = (catalog: string, acl: string, owner: string, kind: string, where: string): string =>
  `SELECT coalesce(o.${acl}, acldefault(${kind}, o.${owner})) AS acl,
     coalesce((SELECT initprivs FROM pg_init_privs p WHERE p.objoid = o.oid
       AND p.classoid = '${catalog}'::regclass AND p.objsubid = 0),
       acldefault(${kind}, o.${owner})) AS fallback
   FROM ${catalog} o WHERE ${where}`;

const relation = (name: string) =>
  object(
    "pg_class",
    "relacl",
    "relowner",
    `(CASE o.relkind WHEN 'S' THEN 's' ELSE 'r' END)::"char"`,
    `o.oid = '${name}'::regclass`,
  );
const column = (name: string, of: string) =>
  `SELECT coalesce(attacl, '{}') AS acl, '{}'::aclitem[] AS fallback FROM pg_attribute
   WHERE attrelid = '${name}'::regclass AND attname = '${of}'`;
const type = (name: string) =>
  object("pg_type", "typacl", "typowner", "'T'", `o.oid = '${name}'::regtype`);
const routine = (signature: string) =>
  object("pg_proc", "proacl", "proowner", "'f'", `o.oid = '${signature}'::regprocedure`);
const language = (name: string) =>
  object("pg_language", "lanacl", "lanowner", "'l'", `o.lanname = '${name}'`);
const namespace = (name: string) =>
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

const withRoles = async (client: Client, body: () => Promise<void>): Promise<void> => {
  for (const name of roles) {
    await client.query(`CREATE ROLE ${name}`);
  }
  try {
    await body();
  } finally {
    await client.query("ROLLBACK");
    for (const name of roles) {
      await client.query(`DROP OWNED BY ${name}`);
      await client.query(`DROP ROLE ${name}`);
    }
  }
};

const serverList = async (client: Client, probe: string, which: "acl" | "fallback") => {
  const { rows } = await client.query(
    `SELECT x.privilege_type AS privilege, x.is_grantable AS grantable,
       ${role("x.grantee")} AS grantee, ${role("x.grantor")} AS grantor
     FROM (${probe}) AS s, LATERAL aclexplode(NULLIF(s.${which}, '{}')) AS x`,
  );
  return shown(rows as AccessItem[]);
};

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
        await client.query("BEGIN");
        for (const statement of [...objects, ...statements]) {
          await client.query(statement);
        }
        const model = await Effect.runPromise(replay([...declared, ...objects, ...statements]));
        const lists = new Map(
          (model.privileges ?? []).map((list) => [privilegesKey(list.target), list.items]),
        );
        for (const key of lists.keys()) {
          assert.ok(key in probes, key);
          reached.add(key);
        }
        for (const [key, probe] of Object.entries(probes)) {
          const items = lists.get(key);
          assert.deepEqual(
            items === undefined ? await serverList(client, probe, "fallback") : shown(items),
            await serverList(client, probe, "acl"),
            `${key}: ${statements.join("; ")}`,
          );
        }
      });
    }
    assert.deepEqual([...reached].toSorted(), Object.keys(probes).toSorted());
  });
};
