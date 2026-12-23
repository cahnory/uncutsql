// ADR 0074 Decision 7.3 and planner decisions H7 and H9 (PGP-07-5) against PostgreSQL 18.7: after
// REASSIGN OWNED, the owners and access lists of the objects of every kind that has an owner are
// replay's, and the refusals are PostgreSQL's. Roles reach the whole cluster: on the embedded
// cluster only, and every check removes its own. PGP-07-6: after DROP OWNED (Decision 7.4, H8), the
// remaining catalog is that of replay's model written back. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { privilegesKey } from "@uncutsql/core";

import type { AccessItem } from "../../src/model/access-lists.ts";
import { shownItems } from "./builtin-catalog.ts";
import { catalogSnapshot } from "./catalog.ts";
import { clusterChecks, diagnosed, replay, sameRefusals, serverError } from "./cluster-check.ts";
import { kindProbes, kinds, owner, recorded, relationOwner } from "./current-role.ts";
import type { Client, Native } from "./expand-contract.ts";
import {
  column,
  namespace,
  object,
  relation,
  routine,
  serverList,
  type,
  withRoles,
} from "./object-privileges.ts";
import type { NativeServer } from "./server.ts";
import { throughModel } from "./table-properties.ts";

/** `pgv_a` owns, `pgv_b` receives, `pgv_q` holds grants and `pgv_c` owns a second set. */
const roles = ["pgv_a", "pgv_b", "pgv_c", "pgv_q"];
const declared = roles.map((role) => `DECLARE EXTERNAL ROLE ${role}`);

/** One object of each kind that has an owner, all of `pgv_a`, with grants to `pgv_q`. */
const owned: readonly string[] = [
  "SET SESSION AUTHORIZATION pgv_a",
  ...kinds,
  "CREATE TABLE t2 (x int, c int)",
  "CREATE SEQUENCE os",
  "ALTER SEQUENCE os OWNED BY t2.c",
  "CREATE TRUSTED LANGUAGE lg1 HANDLER plpgsql_call_handler",
  "CREATE OPERATOR CLASS oc1 FOR TYPE int4 USING hash AS OPERATOR 1 =, FUNCTION 1 hashint4(int4)",
  "CREATE SUBSCRIPTION sub1 CONNECTION 'dbname=nowhere' PUBLICATION p WITH (connect = false)",
  "CREATE EXTENSION hstore",
  "CREATE DATABASE pgv_db",
  "CREATE TABLESPACE pgv_ts LOCATION ''",
  "RESET SESSION AUTHORIZATION",
  "ALTER SCHEMA public OWNER TO pgv_a",
  "GRANT SELECT ON t1, v1, m1, ft1 TO pgv_q",
  "GRANT SELECT (a), UPDATE (b) ON t1 TO pgv_q",
  "GRANT USAGE ON SEQUENCE s1, os, t1_a_seq, t1_b_seq TO pgv_q",
  "GRANT SELECT (last_value) ON os, t1_b_seq TO pgv_q",
  "GRANT USAGE ON TYPE e1, d1, c1, rg1 TO pgv_q",
  "GRANT EXECUTE ON FUNCTION f1() TO pgv_q",
  "GRANT USAGE ON SCHEMA app, public TO pgv_q",
  "GRANT USAGE ON LANGUAGE lg1 TO pgv_q",
  "GRANT USAGE ON FOREIGN DATA WRAPPER w1 TO pgv_q",
  "GRANT USAGE ON FOREIGN SERVER sv1 TO pgv_q",
  "GRANT CONNECT ON DATABASE pgv_db TO pgv_q",
  "GRANT CREATE ON TABLESPACE pgv_ts TO pgv_q",
];

const sequences = ["os", "t1_a_seq", "t1_b_seq"];

/** The engine's list of each object, by the `privilegesKey` of its target. */
const listProbes: Readonly<Record<string, string>> = {
  "column public.os.last_value": column("os", "last_value"),
  "column public.t1_b_seq.last_value": column("t1_b_seq", "last_value"),
  "column public.t1.a": column("t1", "a"),
  "column public.t1.b": column("t1", "b"),
  "domain public.d1": type("d1"),
  "enum public.e1": type("e1"),
  "foreign-data wrapper w1": object(
    "pg_foreign_data_wrapper",
    "fdwacl",
    "fdwowner",
    "'F'",
    "o.fdwname = 'w1'",
  ),
  "function public.f1()": routine("f1()"),
  "language lg1": object("pg_language", "lanacl", "lanowner", "'l'", "o.lanname = 'lg1'"),
  "schema app": namespace("app"),
  "schema public": `SELECT nspacl AS acl, NULL::aclitem[] AS fallback
    FROM pg_namespace WHERE nspname = 'public'`,
  "sequence public.os": relation("os"),
  "sequence public.s1": relation("s1"),
  "sequence public.t1_a_seq": relation("t1_a_seq"),
  "sequence public.t1_b_seq": relation("t1_b_seq"),
  "server sv1": object("pg_foreign_server", "srvacl", "srvowner", "'S'", "o.srvname = 'sv1'"),
  "table public.ft1": relation("ft1"),
  "table public.t1": relation("t1"),
  "type public.c1": type("c1"),
  "type public.rg1": type("rg1"),
  "view public.m1": relation("m1"),
  "view public.v1": relation("v1"),
};

const probes: Readonly<Record<string, string>> = {
  ...kindProbes,
  lg1: owner("pg_language", "lanowner", "lanname", "lg1"),
  oc1: owner("pg_opclass", "opcowner", "opcname", "oc1"),
  pgv_db: owner("pg_database", "datdba", "datname", "pgv_db"),
  pgv_ts: owner("pg_tablespace", "spcowner", "spcname", "pgv_ts"),
  public: owner("pg_namespace", "nspowner", "nspname", "public"),
  sub1: owner("pg_subscription", "subowner", "subname", "sub1"),
  t2: relationOwner("t2"),
};

const clusterList = (catalog: string, acl: string, of: string, kind: string, name: string) =>
  object(catalog, acl, of, kind, `o.${name}`);

const clusterProbes = {
  databases: clusterList("pg_database", "datacl", "datdba", "'d'", "datname = 'pgv_db'"),
  tablespaces: clusterList("pg_tablespace", "spcacl", "spcowner", "'t'", "spcname = 'pgv_ts'"),
};

const one = async (client: Client, sql: string) =>
  ((await client.query(sql)).rows as { owner: string }[])[0]?.owner;

/** Owners and lists of the server, after the statements, are replay's. */
const same = async (
  client: Client,
  statements: readonly string[],
  sequenceOwner: string,
  lists: Readonly<Record<string, string>>,
) => {
  const migration = await one(client, "SELECT current_user AS owner");
  const model = await Effect.runPromise(replay([...declared, ...statements]));
  const owners = recorded(model);
  for (const [name, probe] of Object.entries(probes)) {
    assert.equal(owners.get(name) ?? migration, await one(client, probe), name);
  }
  for (const name of sequences) {
    assert.equal(await one(client, relationOwner(name)), sequenceOwner, name);
  }
  assert.equal(
    await one(
      client,
      "SELECT pg_get_userbyid(extowner) AS owner FROM pg_extension WHERE extname = 'hstore'",
    ),
    sequenceOwner,
  );
  const recordedLists = new Map(
    (model.privileges ?? []).map((list) => [privilegesKey(list.target), list.items]),
  );
  for (const [key, probe] of Object.entries(lists)) {
    const items = recordedLists.get(key);
    assert.deepEqual(
      items === undefined ? await serverList(client, probe, "fallback") : shownItems(items),
      await serverList(client, probe, "acl"),
      key,
    );
  }
  for (const key of recordedLists.keys()) {
    assert.ok(key in listProbes, key);
  }
  for (const [kind, probe] of Object.entries(clusterProbes)) {
    const definition = model.environment![kind as keyof typeof clusterProbes]![0]!
      .definition as Record<string, unknown>;
    assert.deepEqual(
      shownItems(definition["postgresql:privileges"] as readonly AccessItem[]),
      await serverList(client, probe, "acl"),
      kind,
    );
  }
};

/** Runs `body` with the four roles as superusers, then removes what they own. */
const superusers = (client: Client, body: () => Promise<void>) =>
  withRoles(
    client,
    async () => {
      for (const role of roles) {
        await client.query(`ALTER ROLE ${role} SUPERUSER`);
      }
      try {
        await body();
      } finally {
        await client.query("ROLLBACK");
        await client.query("RESET SESSION AUTHORIZATION");
        await client.query(`REASSIGN OWNED BY ${roles.join(", ")} TO CURRENT_USER`);
        const { rows } = await client.query("SELECT FROM pg_subscription WHERE subname = 'sub1'");
        if (rows.length > 0) {
          // It was never connected, so it has no slot to drop.
          await client.query("ALTER SUBSCRIPTION sub1 SET (slot_name = NONE)");
          await client.query("DROP SUBSCRIPTION sub1");
        }
        await client.query("DROP DATABASE IF EXISTS pgv_db");
        await client.query("DROP TABLESPACE IF EXISTS pgv_ts");
      }
    },
    roles,
  );

/** What `pgv_a` owns, with what depends on it within the set, and what names it elsewhere. */
const dropSetup: readonly string[] = [
  "CREATE TABLE kept (a int, b int)",
  "ALTER TABLE kept ENABLE ROW LEVEL SECURITY",
  "CREATE POLICY one ON kept TO pgv_a",
  "CREATE POLICY two ON kept TO pgv_a, pgv_b",
  "GRANT SELECT ON kept TO pgv_a, pgv_b",
  "GRANT UPDATE (b) ON kept TO pgv_a",
  "GRANT USAGE ON SCHEMA public TO pgv_a",
  "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO pgv_a, pgv_b",
  "ALTER DEFAULT PRIVILEGES FOR ROLE pgv_a GRANT SELECT ON TABLES TO pgv_b",
  "CREATE SCHEMA own AUTHORIZATION pgv_a",
  "SET SESSION AUTHORIZATION pgv_a",
  "CREATE TYPE e AS ENUM ('x')",
  "CREATE TABLE own.t (a serial PRIMARY KEY, b e)",
  "CREATE TABLE u (a int REFERENCES own.t)",
  "CREATE VIEW v AS SELECT a FROM u",
  "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'select 1'",
  "CREATE SEQUENCE s",
  "CREATE DOMAIN d AS int",
  "CREATE EXTENSION hstore",
  "RESET SESSION AUTHORIZATION",
];

/** What another role keeps that depends on the set. */
const dependents: readonly string[] = [
  "CREATE VIEW kv AS SELECT a FROM own.t",
  "CREATE TABLE k2 (a int REFERENCES own.t, b e, c int DEFAULT f(), d hstore)",
  "CREATE TABLE own.theirs (x int)",
  "ALTER TABLE own.theirs OWNER TO pgv_b",
];

const drops: readonly (readonly [name: string, setup: readonly string[], drop: string])[] = [
  ["objects of several kinds, depending on one another", dropSetup, "DROP OWNED BY pgv_a"],
  [
    "dependents of another role",
    [...dropSetup, ...dependents],
    "DROP OWNED BY pgv_a, pgv_c CASCADE",
  ],
];

/** Runs `sql` on a database and replay's model of it on another: the catalogs are the same. */
const sameCatalog = async (client: Client, server: NativeServer, statements: readonly string[]) => {
  const sql = [...declared, ...statements].join(";\n");
  for (const statement of statements) {
    await client.query(statement);
  }
  const remaining = await catalogSnapshot(client);
  const written = await throughModel(sql);
  await server.withDatabase(async (other) => {
    await other.query(written);
    assert.deepEqual(await catalogSnapshot(other), remaining, written);
  });
};

const rows = async (client: Client, sql: string) =>
  ((await client.query(sql)).rows as object[]).map((row) => ({ ...row }));

const dropTests = (check: ReturnType<typeof clusterChecks>, server: NativeServer): void => {
  for (const [name, setup, drop] of drops) {
    check(`owned: DROP OWNED leaves replay's catalog: ${name}`, (client) =>
      superusers(client, () => sameCatalog(client, server, [...setup, drop])),
    );
  }

  check("owned: DROP OWNED takes user mappings and keeps the others", (client) =>
    superusers(client, async () => {
      const statements = [
        "CREATE FOREIGN DATA WRAPPER w",
        "CREATE SERVER sv FOREIGN DATA WRAPPER w",
        "CREATE USER MAPPING FOR pgv_a SERVER sv",
        "CREATE USER MAPPING FOR pgv_b SERVER sv",
        "DROP OWNED BY pgv_a",
      ];
      await sameCatalog(client, server, statements);
      const model = await Effect.runPromise(replay([...declared, ...statements]));
      assert.deepEqual(
        model.foreignData?.flatMap((item) => (item.kind === "userMapping" ? [item.role] : [])),
        (await rows(client, "SELECT usename FROM pg_user_mappings ORDER BY 1")).map(
          (row) => (row as { usename: string }).usename,
        ),
      );
    }),
  );

  check("owned: the refusals of DROP OWNED are PostgreSQL's", (client) =>
    superusers(client, async () => {
      const cases: readonly (readonly [setup: readonly string[], sql: string])[] = [
        [[...dropSetup, ...dependents], "DROP OWNED BY pgv_a"],
        [
          [
            "CREATE EXTENSION hstore",
            "CREATE FUNCTION mf() RETURNS int LANGUAGE sql AS 'select 1'",
            "ALTER EXTENSION hstore ADD FUNCTION mf()",
            "ALTER FUNCTION mf() OWNER TO pgv_a",
          ],
          "DROP OWNED BY pgv_a CASCADE",
        ],
        [[], "DROP OWNED BY pgv_a, pg_monitor"],
      ];
      for (const [setup, sql] of cases) {
        await client.query("BEGIN");
        for (const statement of setup) {
          await client.query(statement);
        }
        const error = await serverError(client, sql);
        await client.query("ROLLBACK");
        await client.query("RESET SESSION AUTHORIZATION");
        const found = await diagnosed([...declared, ...setup, sql]);
        assert.equal(error?.code, "2BP01", sql);
        assert.equal(found?.code, "DependentObject", sql);
        const reason = found!.message.replace(/^.*?: /, "");
        assert.ok(reason.startsWith(error!.message), `${reason} / ${error!.message}`);
      }
    }),
  );

  check("owned: DROP OWNED drops the memberships the role granted, and no other", (client) =>
    withRoles(client, async () => {
      const statements = [
        "GRANT pgv_g TO pgv_x WITH ADMIN OPTION",
        "GRANT pgv_x TO pgv_m",
        "GRANT pgv_g TO pgv_m GRANTED BY pgv_x",
        "DROP OWNED BY pgv_x",
      ];
      for (const statement of statements) {
        await client.query(statement);
      }
      const model = await Effect.runPromise(
        replay(["CREATE ROLE pgv_g", "CREATE ROLE pgv_x", "CREATE ROLE pgv_m", ...statements]),
      );
      const replayed = new Set(
        model.environment!.roles!.flatMap((role) =>
          (
            ((role.definition as Record<string, unknown>)["postgresql:memberships"] as
              | readonly { member: string; role: string }[]
              | undefined) ?? []
          ).map((item) => `${item.role}/${item.member}`),
        ),
      );
      const found = await rows(
        client,
        `SELECT r.rolname || '/' || m.rolname AS pair FROM pg_auth_members a
            JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member
            WHERE m.rolname LIKE 'pgv\\_%' ORDER BY 1`,
      );
      assert.deepEqual(
        [...replayed].toSorted(),
        found.map((row) => (row as { pair: string }).pair),
      );
    }, ["pgv_g", "pgv_x", "pgv_m"]),
  );

  check("owned: DROP OWNED keeps databases and subscriptions, and revokes on them", (client) =>
    superusers(client, async () => {
      const statements = [
        "SET SESSION AUTHORIZATION pgv_a",
        "CREATE SUBSCRIPTION sub1 CONNECTION 'dbname=nowhere' PUBLICATION p WITH (connect = false)",
        "RESET SESSION AUTHORIZATION",
        "CREATE DATABASE pgv_db OWNER pgv_b",
        "GRANT CONNECT ON DATABASE pgv_db TO pgv_a, pgv_q",
        "DROP OWNED BY pgv_a",
      ];
      for (const statement of statements) {
        await client.query(statement);
      }
      const model = await Effect.runPromise(replay([...declared, ...statements]));
      assert.deepEqual(
        model.subscriptions?.map((item) => item.name),
        ["sub1"],
      );
      assert.equal((await rows(client, "SELECT FROM pg_subscription")).length, 1);
      const definition = model.environment!.databases![0]!.definition as Record<string, unknown>;
      assert.deepEqual(
        shownItems(definition["postgresql:privileges"] as readonly AccessItem[]),
        await serverList(client, clusterProbes.databases, "acl"),
      );
    }),
  );
};

export const ownedTests = (native: Native, server: NativeServer): void => {
  const check = clusterChecks(native, server, "creates roles");
  dropTests(check, server);

  check("owned: REASSIGN OWNED gives the owners and lists PostgreSQL gives", (client) =>
    superusers(client, async () => {
      for (const statement of owned) {
        await client.query(statement);
      }
      const statements = [...owned, "REASSIGN OWNED BY pgv_a TO pgv_b"];
      await client.query(statements.at(-1)!);
      await same(client, statements, "pgv_b", listProbes);
      // Nothing depends on the old owner any more.
      await client.query("BEGIN");
      await client.query("DROP ROLE pgv_a");
      await client.query("ROLLBACK");
      assert.equal(await diagnosed([...declared, ...statements, "DROP ROLE pgv_a"]), undefined);

      // A list of roles, back to the migration role. `public` then records no owner, which the
      // model reads as `pg_database_owner`'s (PGP-05-6).
      const back = [
        ...statements,
        "ALTER VIEW v1 OWNER TO pgv_c",
        "REASSIGN OWNED BY pgv_b, pgv_c TO CURRENT_USER",
      ];
      await client.query(back.at(-2)!);
      await client.query(back.at(-1)!);
      const migration = (await one(client, "SELECT current_user AS owner"))!;
      const { "schema public": _public, ...rest } = listProbes;
      await same(client, back, migration, rest);
    }),
  );

  check("owned: the refusals of REASSIGN OWNED are PostgreSQL's", (client) =>
    superusers(client, () =>
      sameRefusals(client, declared, [
        ["REASSIGN OWNED BY pgv_a, pgv_no TO pgv_b", "UndeclaredRole", "42704"],
        ["REASSIGN OWNED BY pgv_a TO pgv_no", "UndeclaredRole", "42704"],
        ["REASSIGN OWNED BY PUBLIC TO pgv_b", "UndeclaredRole", "42704"],
        ["REASSIGN OWNED BY pgv_a TO PUBLIC", "UndeclaredRole", "42704"],
        ["REASSIGN OWNED BY pg_monitor TO pgv_no", "UndeclaredRole", "42704"],
        ["REASSIGN OWNED BY pgv_a, pg_monitor TO pgv_b", "DependentObject", "2BP01"],
      ]),
    ),
  );
};
