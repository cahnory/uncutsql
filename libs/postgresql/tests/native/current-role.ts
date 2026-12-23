// ADR 0074 Decision 3.2 and planner decisions H2, H3 and H6 (PGP-07-3) against PostgreSQL 18.7:
// the owners and access lists of the objects created after role switches and by schema elements,
// and the refusals. Roles reach the whole cluster: on the embedded cluster only, and every check
// removes its own. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { clusterChecks, diagnosed, replay, serverError } from "./cluster-check.ts";
import type { Client, Native } from "./expand-contract.ts";
import { namespace, relation, sameLists, type, withRoles } from "./object-privileges.ts";
import type { NativeServer } from "./server.ts";

const roles = ["pgv_r", "pgv_q"];
const declared = roles.map((role) => `DECLARE EXTERNAL ROLE ${role}`);
const ownerKey = "postgresql:owner";

/** Each object's owner column, by the name of the object. */
const owner = (catalog: string, column: string, name: string, object: string): string =>
  `SELECT pg_get_userbyid(${column}) AS owner FROM ${catalog} WHERE ${name} = '${object}'`;

const relationOwner = (name: string) => owner("pg_class", "relowner", "relname", name);

/** The recorded owner of every object of the model, by name. */
const recorded = (model: DatabaseSchema) => {
  const found = new Map<string, unknown>();
  const lists = [
    ...Object.values(model),
    model.environment?.databases,
    model.environment?.tablespaces,
  ];
  for (const list of lists) {
    for (const item of Array.isArray(list) ? list : []) {
      const { definition, identity, name, options } = item as {
        readonly definition?: Readonly<Record<string, unknown>>;
        readonly identity?: { readonly name: string };
        readonly name?: string;
        readonly options?: Readonly<Record<string, unknown>>;
      };
      const value = options?.[ownerKey] ?? definition?.[ownerKey] ?? definition?.["owner"];
      const known = name ?? identity?.name;
      if (known !== undefined && value !== undefined) {
        found.set(known, value);
      }
    }
  }
  return found;
};

/**
 * Runs `statements` on the server and compares the owner of each probed object with replay's; an
 * owned or identity sequence is read from its own row, which replay reads from the table.
 */
const sameOwners = async (
  client: Client,
  statements: readonly string[],
  probes: Readonly<Record<string, string>>,
) => {
  for (const statement of statements) {
    await client.query(statement);
  }
  await client.query("RESET SESSION AUTHORIZATION");
  const { rows } = await client.query("SELECT current_user AS name");
  const migration = (rows as { name: string }[])[0]!.name;
  const model = await Effect.runPromise(replay([...declared, ...statements]));
  const owners = recorded(model);
  for (const [name, probe] of Object.entries(probes)) {
    const found = ((await client.query(probe)).rows as { owner: string }[])[0]?.owner;
    assert.equal(owners.get(name) ?? migration, found, `${name}: ${statements.join("; ")}`);
  }
};

/** One object of each kind that has an owner and is created inside a transaction. */
const kinds: readonly string[] = [
  "CREATE SCHEMA app",
  "CREATE TABLE t1 (a serial, b int GENERATED ALWAYS AS IDENTITY)",
  "CREATE VIEW v1 AS SELECT 1 AS a",
  "CREATE MATERIALIZED VIEW m1 AS SELECT 1 AS a",
  "CREATE TABLE cta AS SELECT 1 AS a",
  "CREATE SEQUENCE s1",
  "CREATE TYPE e1 AS ENUM ('a')",
  "CREATE DOMAIN d1 AS int",
  "CREATE TYPE c1 AS (x int)",
  "CREATE TYPE rg1 AS RANGE (subtype = int4)",
  "CREATE FUNCTION f1() RETURNS int LANGUAGE sql AS 'select 1'",
  "CREATE AGGREGATE ag1(int) (sfunc = int4pl, stype = int)",
  'CREATE COLLATION col1 FROM "C"',
  "CREATE CONVERSION conv1 FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8",
  "CREATE OPERATOR === (leftarg = int4, rightarg = int4, function = int4eq)",
  "CREATE OPERATOR FAMILY fam1 USING btree",
  "CREATE TEXT SEARCH CONFIGURATION cfg1 (COPY = english)",
  "CREATE TEXT SEARCH DICTIONARY dict1 (TEMPLATE = simple)",
  "CREATE FOREIGN DATA WRAPPER w1",
  "CREATE SERVER sv1 FOREIGN DATA WRAPPER w1",
  "CREATE FOREIGN TABLE ft1 (a int) SERVER sv1",
  "CREATE STATISTICS st1 ON a, b FROM t1",
  "CREATE PUBLICATION pub1 FOR TABLE t1",
  "CREATE FUNCTION et() RETURNS event_trigger LANGUAGE plpgsql AS 'begin end'",
  "CREATE EVENT TRIGGER ev1 ON ddl_command_start EXECUTE FUNCTION et()",
];

const kindProbes: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    ["t1", "v1", "m1", "cta", "s1", "ft1"].map((name) => [name, relationOwner(name)]),
  ),
  ...Object.fromEntries(
    ["e1", "d1", "c1", "rg1"].map((name) => [name, owner("pg_type", "typowner", "typname", name)]),
  ),
  "===": owner("pg_operator", "oprowner", "oprname", "==="),
  ag1: owner("pg_proc", "proowner", "proname", "ag1"),
  app: owner("pg_namespace", "nspowner", "nspname", "app"),
  cfg1: owner("pg_ts_config", "cfgowner", "cfgname", "cfg1"),
  col1: owner("pg_collation", "collowner", "collname", "col1"),
  conv1: owner("pg_conversion", "conowner", "conname", "conv1"),
  dict1: owner("pg_ts_dict", "dictowner", "dictname", "dict1"),
  ev1: owner("pg_event_trigger", "evtowner", "evtname", "ev1"),
  f1: owner("pg_proc", "proowner", "proname", "f1"),
  fam1: owner("pg_opfamily", "opfowner", "opfname", "fam1"),
  pub1: owner("pg_publication", "pubowner", "pubname", "pub1"),
  st1: owner("pg_statistic_ext", "stxowner", "stxname", "st1"),
  sv1: owner("pg_foreign_server", "srvowner", "srvname", "sv1"),
  w1: owner("pg_foreign_data_wrapper", "fdwowner", "fdwname", "w1"),
};

const switches = ["SET ROLE pgv_r", "SET SESSION AUTHORIZATION pgv_r"];

const grant = (name: string) =>
  [
    `CREATE TABLE ${name} (a int)`,
    `GRANT SELECT ON ${name} TO CURRENT_USER, SESSION_USER`,
  ] as const;

/** Tables whose owner and grants tell what each word denotes. */
const words: readonly string[] = [
  "SET SESSION AUTHORIZATION pgv_q",
  ...grant("a"),
  "SET ROLE pgv_r",
  ...grant("b"),
  "RESET ROLE",
  ...grant("c"),
  "SET ROLE pgv_r",
  "SET ROLE NONE",
  ...grant("d"),
  "SET ROLE pgv_r",
  "SET SESSION AUTHORIZATION pgv_q",
  ...grant("e"),
  "SET SESSION AUTHORIZATION DEFAULT",
  "SET ROLE pgv_r",
  ...grant("f"),
  "RESET SESSION AUTHORIZATION",
  ...grant("g"),
];

const tables = (...names: readonly string[]) =>
  Object.fromEntries(names.map((name) => [name, relationOwner(name)]));

const lists = (...names: readonly string[]) =>
  Object.fromEntries(names.map((name) => [`table public.${name}`, relation(name)]));

const transactions: readonly string[] = [
  "SET LOCAL ROLE pgv_r",
  "CREATE TABLE a (x int)",
  "BEGIN",
  "SET LOCAL ROLE pgv_r",
  "CREATE TABLE b (x int)",
  "SET LOCAL SESSION AUTHORIZATION pgv_q",
  "CREATE TABLE b2 (x int)",
  "COMMIT",
  "CREATE TABLE c (x int)",
  "BEGIN",
  "SET ROLE pgv_q",
  "SET LOCAL ROLE pgv_r",
  "CREATE TABLE d (x int)",
  "COMMIT",
  "CREATE TABLE e (x int)",
  "BEGIN",
  "SET LOCAL ROLE pgv_r",
  "SET ROLE pgv_q",
  "CREATE TABLE f (x int)",
  "COMMIT",
  "CREATE TABLE g (x int)",
];

/** Sequences of another owner's table, and the default privileges of the current role. */
const sequences: readonly string[] = [
  "CREATE TABLE theirs (x int)",
  "ALTER TABLE theirs OWNER TO pgv_q",
  "SET ROLE pgv_r",
  "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO pgv_q",
  "ALTER DEFAULT PRIVILEGES GRANT USAGE ON SEQUENCES TO pgv_q",
  "ALTER TABLE theirs ADD COLUMN a serial, ADD COLUMN b int GENERATED ALWAYS AS IDENTITY",
  "CREATE TABLE mine (a serial, b int GENERATED ALWAYS AS IDENTITY)",
  "RESET ROLE",
];

const sequenceNames = ["theirs_a_seq", "theirs_b_seq", "mine_a_seq", "mine_b_seq"];

/** Elements run as the role of `AUTHORIZATION`, with its default privileges. */
const elements: readonly string[] = [
  "ALTER DEFAULT PRIVILEGES FOR ROLE pgv_q GRANT SELECT ON TABLES TO pgv_r",
  "ALTER DEFAULT PRIVILEGES FOR ROLE pgv_q GRANT USAGE ON SCHEMAS TO pgv_r",
  "SET ROLE pgv_r",
  "CREATE SCHEMA sc AUTHORIZATION pgv_q CREATE TABLE t (a serial) CREATE SEQUENCE s " +
    "CREATE VIEW v AS SELECT 1 AS a GRANT INSERT ON t TO CURRENT_USER, SESSION_USER",
  "CREATE SCHEMA AUTHORIZATION CURRENT_USER CREATE TABLE u (a int)",
  "RESET ROLE",
];

export const currentRoleTests = (native: Native, server: NativeServer): void => {
  const check = clusterChecks(native, server, "creates roles");
  /** `body` with the two roles, superusers so that they may create every kind. */
  const superusers = (client: Client, body: () => Promise<void>) =>
    withRoles(
      client,
      async () => {
        for (const role of roles) {
          await client.query(`ALTER ROLE ${role} SUPERUSER`);
        }
        await body();
      },
      roles,
    );

  check("current role: the objects of every kind are the switched role's", async (client) => {
    for (const first of switches) {
      await superusers(client, async () => {
        await client.query("BEGIN");
        await sameOwners(client, [first, ...kinds], kindProbes);
      });
    }
  });

  check("current role: the words after each switch", (client) =>
    superusers(client, async () => {
      await sameLists(
        client,
        declared,
        [...words, "RESET SESSION AUTHORIZATION"],
        lists("a", "b", "c", "d", "e", "f", "g"),
      );
      await client.query("ROLLBACK");
      await client.query("BEGIN");
      await sameOwners(client, words, tables("a", "b", "c", "d", "e", "f", "g"));
    }),
  );

  check("current role: LOCAL lasts until COMMIT, and only in a transaction", (client) =>
    superusers(client, () =>
      sameOwners(client, transactions, tables("a", "b", "b2", "c", "d", "e", "f", "g")),
    ),
  );

  check("current role: sequences follow their table, default privileges the role", (client) =>
    superusers(client, async () => {
      await sameLists(client, declared, sequences, {
        ...Object.fromEntries(
          sequenceNames.map((name) => [`sequence public.${name}`, relation(name)]),
        ),
        "table public.mine": relation("mine"),
        "table public.theirs": relation("theirs"),
      });
      await client.query("ROLLBACK");
      await client.query("BEGIN");
      await sameOwners(client, sequences, tables("mine", "theirs"));
      for (const name of sequenceNames) {
        const { rows } = await client.query(relationOwner(name));
        assert.equal(
          (rows as { owner: string }[])[0]!.owner,
          name.startsWith("mine") ? "pgv_r" : "pgv_q",
          name,
        );
      }
    }),
  );

  check("current role: schema elements run as AUTHORIZATION", (client) =>
    superusers(client, async () => {
      await sameLists(client, declared, elements, {
        "schema pgv_r": namespace("pgv_r"),
        "schema sc": namespace("sc"),
        "sequence sc.s": relation("sc.s"),
        "sequence sc.t_a_seq": relation("sc.t_a_seq"),
        "table pgv_r.u": relation("pgv_r.u"),
        "table sc.t": relation("sc.t"),
        "type sc.t": type("sc.t"),
        "view sc.v": relation("sc.v"),
      });
      await client.query("ROLLBACK");
      await client.query("BEGIN");
      await sameOwners(client, elements, {
        pgv_r: owner("pg_namespace", "nspowner", "nspname", "pgv_r"),
        s: relationOwner("s"),
        sc: owner("pg_namespace", "nspowner", "nspname", "sc"),
        t: relationOwner("t"),
        u: relationOwner("u"),
        v: relationOwner("v"),
      });
    }),
  );

  check("current role: databases, tablespaces and extensions", (client) =>
    superusers(client, async () => {
      const statements = [
        "SET ROLE pgv_r",
        "CREATE DATABASE pgv_db",
        "CREATE TABLESPACE pgv_ts LOCATION ''",
        "CREATE EXTENSION hstore",
      ];
      try {
        await sameOwners(client, statements, {
          pgv_db: owner("pg_database", "datdba", "datname", "pgv_db"),
          pgv_ts: owner("pg_tablespace", "spcowner", "spcname", "pgv_ts"),
        });
        const error = await serverError(client, "DROP ROLE pgv_r");
        assert.match(error?.detail ?? "", /owner of extension hstore/);
        const found = await diagnosed([
          ...declared,
          ...statements,
          "RESET ROLE",
          "DROP ROLE pgv_r",
        ]);
        assert.equal(found?.code, "DependentObject");
      } finally {
        await client.query("RESET SESSION AUTHORIZATION");
        await client.query("DROP EXTENSION IF EXISTS hstore CASCADE");
        await client.query("DROP DATABASE IF EXISTS pgv_db");
        await client.query("DROP TABLESPACE IF EXISTS pgv_ts");
      }
    }),
  );

  check("current role: the refusals are PostgreSQL's", (client) =>
    superusers(client, async () => {
      const cases: readonly (readonly [readonly string[], string, string])[] = [
        [["SET ROLE pgv_r"], "DROP ROLE pgv_r", "55006"],
        [["SET SESSION AUTHORIZATION pgv_r"], "DROP ROLE pgv_r", "55006"],
        [["SET SESSION AUTHORIZATION pgv_r", "SET ROLE pgv_q"], "DROP ROLE pgv_r", "55006"],
        [["SET ROLE pgv_r"], "ALTER ROLE pgv_r RENAME TO pgv_x", "0A000"],
        [["SET SESSION AUTHORIZATION pgv_r"], "ALTER ROLE pgv_r RENAME TO pgv_x", "0A000"],
        [[], "SET ROLE pgv_nosuch", "22023"],
        [[], "SET SESSION AUTHORIZATION pgv_nosuch", "22023"],
      ];
      for (const [setup, sql, sqlstate] of cases) {
        for (const statement of setup) {
          await client.query(statement);
        }
        const error = await serverError(client, sql);
        await client.query("RESET SESSION AUTHORIZATION");
        const found = await diagnosed([...declared, ...setup, sql]);
        assert.equal(error?.code, sqlstate, `${sql}: ${error?.message}`);
        assert.ok(found?.message.endsWith(`: ${error!.message}`), `${found?.message}: ${sql}`);
      }
    }),
  );
};
