// ADR 0074 Decisions 4.1, 4.2 and 4.4 against PostgreSQL 18.7: CREATE ROLE, ALTER ROLE and DROP
// ROLE. Each refusal carries PostgreSQL's SQLSTATE, message and detail, and the cluster state of
// replay matches `pg_authid` and `pg_auth_members`. Roles are cluster-wide: every script runs in a
// transaction that is rolled back, so no `pgr_…` role outlives its check. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";
import pg from "pg";

import { dialect } from "../../src/index.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const replay = (sql: string) =>
  Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast, "after"));

const two = "CREATE ROLE pgr_a; CREATE ROLE pgr_b;";
const one = "CREATE ROLE pgr_a;";

type Refusal = readonly [
  sql: string,
  code: string,
  sqlstate: string,
  message: string,
  detail?: string | undefined,
];

const reservedDetail = 'Role names starting with "pg_" are reserved.';
const special = "cannot use special role specifier in DROP ROLE";
const conflicting = "conflicting or redundant options";

const refusals: readonly Refusal[] = [
  ...[
    "SUPERUSER NOSUPERUSER",
    "LOGIN LOGIN",
    "PASSWORD 'a' PASSWORD NULL",
    "IN ROLE pgr_a IN GROUP pgr_a",
    "ROLE pgr_a USER pgr_a",
    "ADMIN pgr_a ADMIN pgr_a",
    "CONNECTION LIMIT 1 CONNECTION LIMIT 2",
    "VALID UNTIL 'infinity' VALID UNTIL 'infinity'",
    "CONNECTION LIMIT -2 CREATEDB NOCREATEDB",
  ].map((options): Refusal => [
    `${one} CREATE ROLE pgr_x ${options}`,
    "IncompatibleChange",
    "42601",
    conflicting,
  ]),
  [`${one} ALTER ROLE pgr_a INHERIT NOINHERIT`, "IncompatibleChange", "42601", conflicting],
  [
    "CREATE ROLE pgr_x CONNECTION LIMIT -2",
    "IncompatibleChange",
    "22023",
    "invalid connection limit: -2",
  ],
  [
    `${one} ALTER ROLE pgr_a CONNECTION LIMIT -2`,
    "IncompatibleChange",
    "22023",
    "invalid connection limit: -2",
  ],
  ...["pgr_no", "public", "none"].map((name): Refusal => [
    `COMMENT ON ROLE ${name} IS 'x'`,
    "UndeclaredRole",
    "42704",
    `role "${name}" does not exist`,
  ]),
  ["CREATE ROLE public", "IncompatibleChange", "42939", 'role name "public" is reserved'],
  ['CREATE ROLE "none" LOGIN LOGIN', "IncompatibleChange", "42939", 'role name "none" is reserved'],
  [
    "CREATE ROLE pg_x",
    "IncompatibleChange",
    "42939",
    'role name "pg_x" is reserved',
    reservedDetail,
  ],
  [`${one} CREATE USER pgr_a`, "DuplicateRole", "42710", 'role "pgr_a" already exists'],
  ["CREATE ROLE pgr_x IN ROLE pgr_no", "UndeclaredRole", "42704", 'role "pgr_no" does not exist'],
  ["CREATE ROLE pgr_x ROLE pgr_no", "UndeclaredRole", "42704", 'role "pgr_no" does not exist'],
  ["CREATE ROLE pgr_x ADMIN public", "UndeclaredRole", "42704", 'role "public" does not exist'],
  [
    "CREATE ROLE pgr_x ROLE pgr_x",
    "IncompatibleChange",
    "0LP01",
    'role "pgr_x" is a member of role "pgr_x"',
  ],
  [
    `${one} CREATE ROLE pgr_x IN ROLE pgr_a ROLE pgr_a`,
    "IncompatibleChange",
    "0LP01",
    'role "pgr_x" is a member of role "pgr_a"',
  ],
  [
    "CREATE ROLE pgr_x IN ROLE pg_database_owner",
    "IncompatibleChange",
    "0A000",
    'role "pg_database_owner" cannot have explicit members',
  ],
  [
    "CREATE ROLE pgr_x ROLE pg_database_owner",
    "IncompatibleChange",
    "0A000",
    'role "pg_database_owner" cannot be a member of any role',
  ],
  [
    "ALTER ROLE pg_monitor LOGIN",
    "IncompatibleChange",
    "42939",
    'role name "pg_monitor" is reserved',
    "Cannot alter reserved roles.",
  ],
  [
    "ALTER ROLE pg_no LOGIN LOGIN",
    "IncompatibleChange",
    "42939",
    'role name "pg_no" is reserved',
    "Cannot alter reserved roles.",
  ],
  ["ALTER ROLE public LOGIN", "UndeclaredRole", "42704", 'role "public" does not exist'],
  ["ALTER ROLE pgr_no LOGIN", "UndeclaredRole", "42704", 'role "pgr_no" does not exist'],
  [
    "ALTER ROLE public RENAME TO pgr_x",
    "IncompatibleChange",
    "42939",
    'role name "public" is reserved',
  ],
  [
    "ALTER ROLE CURRENT_USER RENAME TO pgr_x",
    "IncompatibleChange",
    "42939",
    "CURRENT_USER cannot be used as a role name here",
  ],
  [`${one} ALTER ROLE pgr_a RENAME TO "none"`, "IncompatibleChange", "42939", '"none" is reserved'],
  [`${two} ALTER ROLE pgr_a RENAME TO pgr_b`, "DuplicateRole", "42710", "already exists"],
  [`${one} ALTER ROLE pgr_a RENAME TO pgr_a`, "DuplicateRole", "42710", "already exists"],
  ["ALTER ROLE pgr_no RENAME TO pg_x", "UndeclaredRole", "42704", "does not exist"],
  [
    "ALTER ROLE pg_monitor RENAME TO pgr_x",
    "IncompatibleChange",
    "42939",
    'role name "pg_monitor" is reserved',
    reservedDetail,
  ],
  [
    `${one} ALTER ROLE pgr_a RENAME TO pg_x`,
    "IncompatibleChange",
    "42939",
    'role name "pg_x" is reserved',
    reservedDetail,
  ],
  ["DROP ROLE pgr_no", "UndeclaredRole", "42704", 'role "pgr_no" does not exist'],
  ["DROP ROLE pg_no", "UndeclaredRole", "42704", 'role "pg_no" does not exist'],
  ...["CURRENT_USER", "CURRENT_ROLE", "SESSION_USER", "public"].map((role): Refusal => [
    `DROP ROLE IF EXISTS ${role}`,
    "IncompatibleChange",
    "22023",
    special,
  ]),
  [
    "DROP ROLE pg_monitor",
    "DependentObject",
    "2BP01",
    "cannot drop role pg_monitor because it is required by the database system",
  ],
  ["DROP ROLE pg_monitor, pgr_no", "UndeclaredRole", "42704", 'role "pgr_no" does not exist'],
  // Membership (Decision 4.3).
  [
    `${two} GRANT pgr_a TO pgr_b; GRANT pgr_b TO pgr_a`,
    "IncompatibleChange",
    "0LP01",
    'role "pgr_b" is a member of role "pgr_a"',
  ],
  [
    `${one} GRANT pgr_a TO pgr_a`,
    "IncompatibleChange",
    "0LP01",
    'role "pgr_a" is a member of role "pgr_a"',
  ],
  [
    "GRANT pg_monitor TO pg_read_all_settings",
    "IncompatibleChange",
    "0LP01",
    'role "pg_monitor" is a member of role "pg_read_all_settings"',
  ],
  [`${one} GRANT pgr_a TO PUBLIC`, "UndeclaredRole", "42704", 'role "public" does not exist'],
  [`${one} GRANT pgr_no TO pgr_a`, "UndeclaredRole", "42704", 'role "pgr_no" does not exist'],
  [`${one} GRANT pgr_a TO pgr_no`, "UndeclaredRole", "42704", 'role "pgr_no" does not exist'],
  [
    `${two} GRANT pgr_a TO pgr_b GRANTED BY pgr_no`,
    "UndeclaredRole",
    "42704",
    'role "pgr_no" does not exist',
  ],
  [`${one} GRANT none TO pgr_a`, "UndeclaredRole", "42704", 'role "none" does not exist'],
  [
    "ALTER GROUP pg_monitor ADD USER pg_no",
    "IncompatibleChange",
    "42939",
    'role name "pg_monitor" is reserved',
    "Cannot alter reserved roles.",
  ],
  ...[
    "REVOKE pgr_g FROM pgr_a",
    "REVOKE ADMIN OPTION FOR pgr_g FROM pgr_a RESTRICT",
    "ALTER GROUP pgr_g DROP USER pgr_a",
  ].map((revoke): Refusal => [
    `${two} CREATE ROLE pgr_g; GRANT pgr_g TO pgr_a WITH ADMIN OPTION;
      GRANT pgr_g TO pgr_b GRANTED BY pgr_a; ${revoke}`,
    "DependentObject",
    "2BP01",
    "dependent privileges exist",
  ]),
];

/** Refused settings (Decision 4.2): the clause after `ALTER ROLE pgr_a` and what it answers. */
const settingRefusals: readonly Refusal[] = [
  ...(
    [
      ["SET nosuch = 1", "UndeclaredParameter", "42704", 'configuration parameter "nosuch"'],
      ["SET nosuch FROM CURRENT", "UndeclaredParameter", "42704", "unrecognized"],
      ['SET "a-b.c" = 1', "IncompatibleChange", "42602", 'parameter name "a-b.c"'],
      ["SET work_mem = 1, 2", "IncompatibleChange", "22023", "takes only one argument"],
      ["SET block_size = 1", "IncompatibleChange", "55P02", '"block_size" cannot be changed'],
      ["SET is_superuser = on", "IncompatibleChange", "55P02", '"is_superuser" cannot be changed'],
      ["SET max_connections = 1", "IncompatibleChange", "55P02", "without restarting the server"],
      ["SET autovacuum FROM CURRENT", "IncompatibleChange", "55P02", "cannot be changed now"],
      ["SET log_connections = 'all'", "IncompatibleChange", "55P02", "after connection start"],
      ["SET post_auth_delay = 1", "IncompatibleChange", "55P02", "after connection start"],
      ["SET transaction_deferrable = on", "IncompatibleChange", "25001", "before any query"],
    ] as const
  ).map(([clause, code, sqlstate, message]): Refusal => [
    `${one} ALTER ROLE pgr_a ${clause}`,
    code,
    sqlstate,
    message,
    sqlstate === "42602"
      ? "Custom parameter names must be two or more simple identifiers separated by dots."
      : undefined,
  ]),
  // A RESET is checked once the role has settings in that scope.
  ...(
    [
      ["RESET nosuch", "UndeclaredParameter", "42704", 'configuration parameter "nosuch"'],
      ["RESET block_size", "IncompatibleChange", "55P02", '"block_size" cannot be changed'],
      ["RESET autovacuum", "IncompatibleChange", "55P02", "cannot be changed now"],
      ["SET seed TO DEFAULT", "IncompatibleChange", "0A000", '"seed" cannot be reset'],
      ["RESET transaction_deferrable", "IncompatibleChange", "0A000", "cannot be reset"],
      ["RESET transaction_isolation", "IncompatibleChange", "0A000", "cannot be reset"],
      ["RESET transaction_read_only", "IncompatibleChange", "0A000", "cannot be reset"],
    ] as const
  ).map(([clause, code, sqlstate, message]): Refusal => [
    `${one} ALTER ROLE pgr_a SET work_mem = '4MB'; ALTER ROLE pgr_a ${clause}`,
    code,
    sqlstate,
    message,
  ]),
  [
    `${one} ALTER ROLE pgr_a IN DATABASE pgr_no SET nosuch = 1`,
    "UndeclaredDatabase",
    "3D000",
    'database "pgr_no" does not exist',
  ],
];

/** Accepted settings, compared with `pg_db_role_setting`. */
const settingScript = `CREATE ROLE pgr_a;
  ALTER ROLE pgr_a RESET block_size;
  ALTER ROLE pgr_a SET WORK_MEM = '4MB';
  ALTER ROLE pgr_a SET search_path TO x, "Y z";
  ALTER ROLE pgr_a SET a.B = 'on';
  ALTER ROLE pgr_a SET nosuch.thing = 1;
  ALTER ROLE pgr_a SET seed = 0.5;
  ALTER ROLE pgr_a SET role = pgr_a;
  ALTER ROLE pgr_a SET session_authorization = pgr_a;
  ALTER ROLE pgr_a SET lc_messages = 'C';
  ALTER ROLE pgr_a IN DATABASE template1 SET work_mem = '8MB';
  ALTER ROLE pgr_a IN DATABASE template0 RESET seed;
  ALTER ROLE pgr_a SET A.b TO DEFAULT;
  ALTER ROLE pgr_a RESET lc_messages`;

const storedSettings = `SELECT COALESCE(d.datname, '') AS database, unnest(s.setconfig) AS setting
  FROM pg_db_role_setting s JOIN pg_authid r ON r.oid = s.setrole
  LEFT JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = 'pgr_a'`;

/** What makes `pgr_a` impossible to drop, and the detail line PostgreSQL gives for it. */
const dependents: readonly (readonly [sql: string, line: string])[] = [
  ["CREATE TABLE t (a int); ALTER TABLE t OWNER TO pgr_a", "owner of table t"],
  ["CREATE SCHEMA s AUTHORIZATION pgr_a", "owner of schema s"],
  ["CREATE VIEW v AS SELECT 1 AS a; ALTER VIEW v OWNER TO pgr_a", "owner of view v"],
  [
    "CREATE MATERIALIZED VIEW m AS SELECT 1 AS a; ALTER MATERIALIZED VIEW m OWNER TO pgr_a",
    "owner of materialized view m",
  ],
  ["CREATE SEQUENCE q; ALTER SEQUENCE q OWNER TO pgr_a", "owner of sequence q"],
  [
    "CREATE FUNCTION f(int) RETURNS int LANGUAGE sql RETURN $1; ALTER FUNCTION f(int) OWNER TO pgr_a",
    "owner of function f(integer)",
  ],
  ["CREATE TYPE e AS ENUM ('a'); ALTER TYPE e OWNER TO pgr_a", "owner of type e"],
  ["CREATE TYPE c AS (a int); ALTER TYPE c OWNER TO pgr_a", "owner of type c"],
  ["CREATE DOMAIN d AS int; ALTER DOMAIN d OWNER TO pgr_a", "owner of type d"],
  ['CREATE COLLATION co FROM "C"; ALTER COLLATION co OWNER TO pgr_a', "owner of collation co"],
  [
    "CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w; ALTER SERVER s OWNER TO pgr_a",
    "owner of server s",
  ],
  [
    "CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w; CREATE USER MAPPING FOR pgr_a SERVER s",
    "owner of user mapping for pgr_a on server s",
  ],
  [
    "CREATE TABLE t (a int); CREATE STATISTICS st ON a, (a + 1) FROM t; ALTER STATISTICS st OWNER TO pgr_a",
    "owner of statistics object st",
  ],
  ["CREATE PUBLICATION pu; ALTER PUBLICATION pu OWNER TO pgr_a", "owner of publication pu"],
  ["CREATE TABLE t (a int); CREATE POLICY p ON t TO pgr_a", "target of policy p on table t"],
  [
    "CREATE ROLE pgr_g; CREATE ROLE pgr_m; GRANT pgr_g TO pgr_a WITH ADMIN OPTION; GRANT pgr_g TO pgr_m GRANTED BY pgr_a",
    "privileges for membership of role pgr_m in role pgr_g",
  ],
];

const attributes = `SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin,
  rolreplication, rolbypassrls, rolconnlimit, rolpassword IS NOT NULL AS password
  FROM pg_authid WHERE rolname LIKE 'pgr\\_%' ORDER BY rolname`;
const memberships = `SELECT r.rolname AS role, m.rolname AS member, a.admin_option AS admin,
  a.inherit_option AS inherit, a.set_option AS set
  FROM pg_auth_members a JOIN pg_authid r ON r.oid = a.roleid JOIN pg_authid m ON m.oid = a.member
  WHERE r.rolname LIKE 'pgr\\_%' OR m.rolname LIKE 'pgr\\_%' ORDER BY 1, 2`;

const script = `CREATE ROLE pgr_g NOINHERIT;
  CREATE USER pgr_u PASSWORD 'secret' CONNECTION LIMIT 3 CREATEDB IN ROLE pgr_g;
  CREATE GROUP pgr_h ADMIN pgr_u ROLE pgr_u, pgr_g;
  CREATE ROLE pgr_e PASSWORD '' SYSID 3 SUPERUSER BYPASSRLS REPLICATION CREATEROLE;
  ALTER ROLE pgr_g LOGIN CONNECTION LIMIT -1 PASSWORD 'x';
  ALTER USER pgr_u NOCREATEDB PASSWORD NULL;
  ALTER GROUP pgr_h RENAME TO pgr_i;
  CREATE ROLE pgr_d IN ROLE pgr_i;
  DROP ROLE pgr_d, pgr_e;
  CREATE ROLE pgr_j; CREATE ROLE pgr_k NOINHERIT; CREATE ROLE pgr_l; CREATE ROLE pgr_m;
  GRANT pgr_j TO pgr_k;
  GRANT pgr_j TO pgr_l WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;
  GRANT pgr_j TO pgr_l WITH SET TRUE;
  GRANT pgr_j TO pgr_m GRANTED BY pgr_l;
  REVOKE ADMIN OPTION FOR pgr_j FROM pgr_l CASCADE;
  REVOKE INHERIT OPTION FOR pgr_j FROM pgr_k;
  REVOKE SET OPTION FOR pgr_j FROM pgr_k;
  REVOKE pgr_j FROM pgr_m;
  ALTER GROUP pgr_l ADD USER pgr_k, pgr_m;
  ALTER GROUP pgr_l DROP USER pgr_m, pgr_j;
  DROP ROLE IF EXISTS pgr_no`;

interface Stored {
  readonly admin: boolean;
  readonly inherit: boolean;
  readonly member: string;
  readonly role: string;
  readonly set: boolean;
}

export const roleTests = (native: Native, server: NativeServer): void => {
  native("roles: each refusal is PostgreSQL's", () =>
    server.withDatabase(async (client) => {
      for (const [sql, code, sqlstate, message, detail] of [...refusals, ...settingRefusals]) {
        const error = await client.query(sql).then(
          () => undefined,
          (failure: unknown) => failure,
        );
        assert.ok(error instanceof pg.DatabaseError, sql);
        assert.equal(error.code, sqlstate, sql);
        assert.ok(error.message.includes(message), `${sql}: ${error.message}`);
        assert.equal(error.detail, detail, sql);
        const { diagnostics } = (await Effect.runPromise(Effect.flip(replay(sql)))) as unknown as {
          diagnostics: readonly { code: string; message: string }[];
        };
        assert.equal(diagnostics.length, 1, `${sql}: ${JSON.stringify(diagnostics)}`);
        assert.equal(diagnostics[0]!.code, code, sql);
        const expected = detail === undefined ? message : `${message}. ${detail}`;
        assert.ok(diagnostics[0]!.message.includes(expected), diagnostics[0]!.message);
      }
    }),
  );

  native("roles: what holds back DROP ROLE, and renames follow it, as in PostgreSQL", () =>
    server.withDatabase(async (client) => {
      for (const [sql, line] of dependents) {
        for (const [written, expected, name] of [
          [`${one} ${sql}; DROP ROLE pgr_a`, line, "pgr_a"],
          [
            `${one} ${sql}; ALTER ROLE pgr_a RENAME TO pgr_b; DROP ROLE pgr_b`,
            line.replace("pgr_a", "pgr_b"),
            "pgr_b",
          ],
        ] as const) {
          const error = await client.query(written).then(
            () => undefined,
            (failure: unknown) => failure,
          );
          assert.ok(error instanceof pg.DatabaseError, written);
          assert.equal(error.code, "2BP01", written);
          assert.equal(
            error.message,
            `role "${name}" cannot be dropped because some objects depend on it`,
          );
          assert.equal(error.detail, expected, written);
          const { diagnostics } = (await Effect.runPromise(
            Effect.flip(replay(written)),
          )) as unknown as { diagnostics: readonly { code: string; message: string }[] };
          assert.deepEqual(
            diagnostics.map((item) => item.code),
            ["DependentObject"],
            `${written}: ${JSON.stringify(diagnostics)}`,
          );
          assert.ok(
            diagnostics[0]!.message.endsWith(`${error.message} (${expected})`),
            diagnostics[0]!.message,
          );
        }
      }
    }),
  );

  native("roles: the settings of a role match pg_db_role_setting", () =>
    server.withDatabase(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(settingScript);
        const model = await Effect.runPromise(replay(settingScript));
        const settings = (model.environment?.roles?.[0]?.definition["postgresql:settings"] ??
          []) as unknown as { database?: string; name: string; value: string }[];
        assert.deepEqual(
          settings
            .map(({ database = "", name, value }) => `${database} ${name}=${value}`)
            .toSorted(),
          (await client.query<{ database: string; setting: string }>(storedSettings)).rows
            .map(({ database, setting }) => `${database} ${setting}`)
            .toSorted(),
        );
      } finally {
        await client.query("ROLLBACK");
      }
    }),
  );

  native("roles: the cluster state matches pg_authid and pg_auth_members", () =>
    server.withDatabase(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(script);
        const model = await Effect.runPromise(replay(script));
        const roles = model.environment?.roles ?? [];
        assert.deepEqual(
          roles.map(({ definition, name }) => ({
            password: definition["postgresql:password"] === "set",
            rolbypassrls: definition["postgresql:bypassrls"],
            rolcanlogin: definition["postgresql:login"],
            rolconnlimit: definition["postgresql:connectionLimit"],
            rolcreatedb: definition["postgresql:createdb"],
            rolcreaterole: definition["postgresql:createrole"],
            rolinherit: definition["postgresql:inherit"],
            rolname: name,
            rolreplication: definition["postgresql:replication"],
            rolsuper: definition["postgresql:superuser"],
          })),
          (await client.query(attributes)).rows,
        );
        const stored = new Map<string, Stored>(
          roles.flatMap(({ definition }) =>
            ((definition["postgresql:memberships"] ?? []) as unknown as Stored[]).map(
              ({ admin, inherit, member, role, set }) =>
                [`${role} ${member}`, { admin, inherit, member, role, set }] as const,
            ),
          ),
        );
        assert.deepEqual(
          [...stored].toSorted(([left], [right]) => (left < right ? -1 : 1)).map(([, row]) => row),
          (await client.query(memberships)).rows,
        );
      } finally {
        await client.query("ROLLBACK");
      }
    }),
  );
};
