// ADR 0074 Decision 8.4 (PGP-04-6) against PostgreSQL 18.7: GRANT and REVOKE ON DATABASE,
// TABLESPACE and PARAMETER. Each refusal carries PostgreSQL's SQLSTATE and message, and the lists
// of replay match `datacl`, `spcacl` and `pg_parameter_acl`. Roles, databases and tablespaces reach
// the whole cluster: on the embedded cluster only, and every check removes what it wrote.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { DatabaseEnvironment } from "@uncutsql/core";

import { defaultAccess } from "../../src/model/access-lists.ts";
import type { AccessItem, AccessKind } from "../../src/model/access-lists.ts";
import { ownerOfDefinition, recordedAccess } from "../../src/model/cluster-privileges.ts";
import { clusterChecks, diagnosed, replay, serverError } from "./cluster-check.ts";
import type { Client, Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const roles = ["CREATE ROLE pgv_a", "CREATE ROLE pgv_b"];
const objects = [
  ...roles,
  "CREATE DATABASE pgv_d TEMPLATE template0",
  "CREATE TABLESPACE pgv_t LOCATION ''",
];
const parameters =
  "work_mem, block_size, DateStyle, sort_mem, Nosuch.Thing, is_superuser, lc_messages";

/** Removes every object and grant the checks write. */
const cleaned = async (client: Client, body: () => Promise<void>): Promise<void> => {
  try {
    await body();
  } finally {
    for (const name of ["pgv_d", "pgv_d2"]) {
      await client.query(`DROP DATABASE IF EXISTS ${name}`);
    }
    await client.query("DROP TABLESPACE IF EXISTS pgv_t");
    const found = await client.query(
      "SELECT rolname FROM pg_roles WHERE rolname LIKE 'pgv\\_%' ORDER BY rolname",
    );
    const names = found.rows.map((row: { rolname: string }) => row.rolname);
    if (names.length > 0) {
      const list = names.join(", ");
      await client.query(`REVOKE ALL ON TABLESPACE pg_default FROM ${list}`);
      await client.query(`REVOKE ALL ON DATABASE postgres FROM ${list}`);
      const granted = await client.query("SELECT parname FROM pg_parameter_acl");
      for (const { parname } of granted.rows as readonly { parname: string }[]) {
        await client.query(`REVOKE ALL ON PARAMETER "${parname}" FROM ${list}`);
      }
      await client.query(`DROP ROLE ${list}`);
    }
  }
};

type Refusal = readonly [sql: string, code: string, sqlstate: string];

const incompatible = "IncompatibleChange";
const refusals: readonly Refusal[] = [
  ["GRANT USAGE ON DATABASE pgv_d TO pgv_a", incompatible, "0LP01"],
  ["REVOKE SELECT ON DATABASE pgv_d FROM pgv_a", incompatible, "0LP01"],
  ["GRANT CONNECT ON TABLESPACE pgv_t TO pgv_a", incompatible, "0LP01"],
  // The grammar takes a column list on every target and word; the statement refuses it.
  ["GRANT CONNECT (a) ON DATABASE pgv_d TO pgv_a", incompatible, "0LP01"],
  ["GRANT ALL (a) ON TABLESPACE pgv_t TO pgv_a", incompatible, "0LP01"],
  ["REVOKE DELETE (a), CONNECT ON PARAMETER work_mem FROM pgv_a", incompatible, "0LP01"],
  ["GRANT CREATE, USAGE ON PARAMETER work_mem TO pgv_a", incompatible, "0LP01"],
  ["GRANT CONNECT ON DATABASE pgv_d TO PUBLIC WITH GRANT OPTION", incompatible, "0LP01"],
  ["GRANT ALL ON PARAMETER work_mem TO pgv_a, PUBLIC WITH GRANT OPTION", incompatible, "0LP01"],
  ["GRANT USAGE ON DATABASE pgv_no TO pgv_no GRANTED BY pgv_a", incompatible, "0A000"],
  ["GRANT USAGE ON DATABASE pgv_no TO pgv_a GRANTED BY pgv_no", "UndeclaredRole", "42704"],
  ["REVOKE CREATE ON TABLESPACE pgv_t FROM pgv_a GRANTED BY pgv_b", incompatible, "0A000"],
  ["GRANT USAGE ON DATABASE pgv_d, pgv_no TO pgv_no", "UndeclaredDatabase", "3D000"],
  ["REVOKE CONNECT ON DATABASE pgv_no FROM pgv_a", "UndeclaredDatabase", "3D000"],
  ["GRANT USAGE ON TABLESPACE pgv_no TO pgv_no", "UndeclaredTablespace", "42704"],
  ["GRANT USAGE ON PARAMETER pgv_no TO pgv_no", "UndeclaredParameter", "42704"],
  ["GRANT SET ON PARAMETER work_mem, pgv_no TO pgv_a", "UndeclaredParameter", "42704"],
  ["GRANT USAGE ON DATABASE pgv_d TO pgv_no", "UndeclaredRole", "42704"],
  ["GRANT CONNECT ON DATABASE pgv_d TO none", incompatible, "42939"],
];

/** Forms of `tests/privilege-statements.test.ts`, and whether PostgreSQL's grammar takes them. */
const grammarForms: readonly (readonly [sql: string, parses: boolean])[] = [
  ...[
    "GRANT ALL (a) ON TABLE pgv_t TO pgv_no",
    "GRANT EXECUTE (a) ON SEQUENCE pgv_s TO pgv_no",
    "GRANT SELECT ON type TO pgv_no",
    "GRANT SELECT ON sequence, large TO pgv_no",
    "GRANT SELECT ON schema.pgv_t TO pgv_no",
    "REVOKE SELECT ON database FROM pgv_no",
    "ALTER LARGE OBJECT 16400 OWNER TO pgv_no",
    "CREATE SCHEMA pgv_s GRANT USAGE ON SCHEMA pgv_s TO pgv_no",
  ].map((sql) => [sql, true] as const),
  ...[
    "GRANT SELECT () ON pgv_t TO pgv_no",
    "GRANT ALTER SYSTEM (a) ON PARAMETER work_mem TO pgv_no",
    "GRANT SELECT ON ALL TYPES IN SCHEMA pgv_s TO pgv_no",
    "CREATE SCHEMA pgv_s GRANT pgv_no TO pgv_no",
    "CREATE SCHEMA pgv_s REVOKE SELECT ON pgv_t FROM pgv_no",
  ].map((sql) => [sql, false] as const),
];

const script: readonly string[] = [
  ...objects,
  "GRANT CREATE ON DATABASE pgv_d TO pgv_a WITH GRANT OPTION",
  "GRANT CREATE, TEMP ON DATABASE pgv_d TO pgv_a, pgv_b",
  "REVOKE GRANT OPTION FOR CREATE ON DATABASE pgv_d FROM pgv_a",
  "GRANT CONNECT ON DATABASE pgv_d TO pgv_b WITH GRANT OPTION",
  "REVOKE ALL ON DATABASE pgv_d FROM PUBLIC CASCADE",
  "GRANT CREATE ON TABLESPACE pgv_t, pg_default TO pgv_a, PUBLIC",
  `GRANT SET ON PARAMETER ${parameters} TO pgv_a`,
  "GRANT ALL ON PARAMETER work_mem TO pgv_b WITH GRANT OPTION",
  "REVOKE ALTER SYSTEM ON PARAMETER work_mem FROM pgv_b",
  "GRANT CONNECT ON DATABASE postgres TO pgv_a",
  "REVOKE CONNECT ON DATABASE postgres FROM pgv_b",
];

/** Scripts whose list of `pgv_d` or `pgv_t` must be the server's, default or empty included. */
const ownedScripts: readonly (readonly string[])[] = [
  [
    "GRANT CONNECT ON DATABASE pgv_d TO pgv_a",
    "REVOKE CONNECT ON DATABASE pgv_d FROM pgv_a",
    "REVOKE TEMP ON DATABASE pgv_d FROM PUBLIC",
    "GRANT TEMP ON DATABASE pgv_d TO PUBLIC",
  ],
  [
    "REVOKE ALL ON DATABASE pgv_d FROM PUBLIC, CURRENT_USER",
    "REVOKE ALL ON TABLESPACE pgv_t FROM CURRENT_USER",
    "ALTER DATABASE pgv_d OWNER TO pgv_a",
    "ALTER TABLESPACE pgv_t OWNER TO pgv_a",
  ],
  [
    "GRANT CONNECT ON DATABASE pgv_d TO pgv_b WITH GRANT OPTION",
    "GRANT CREATE ON TABLESPACE pgv_t TO pgv_a, pgv_b",
    "ALTER DATABASE pgv_d OWNER TO pgv_b",
    "ALTER TABLESPACE pgv_t OWNER TO pgv_b",
    "GRANT CREATE ON DATABASE pgv_d TO pgv_a",
    "ALTER DATABASE pgv_d OWNER TO pgv_a",
  ],
  [
    "GRANT CONNECT ON DATABASE pgv_d TO pgv_a",
    "ALTER ROLE pgv_a RENAME TO pgv_c",
    "ALTER DATABASE pgv_d RENAME TO pgv_d2",
  ],
];

const kinds: readonly (readonly [keyof DatabaseEnvironment, AccessKind])[] = [
  ["databases", "DATABASE"],
  ["tablespaces", "TABLESPACE"],
  ["parameters", "PARAMETER"],
];

const shown = (items: readonly AccessItem[]): readonly string[] =>
  items
    .map(
      ({ grantable, grantee, grantor, privilege }) =>
        `${grantee}=${privilege}${grantable ? "*" : ""}/${grantor}`,
    )
    .toSorted();

/** The server's lists of one kind, by name, the running role as the model names it. */
const serverLists = async (client: Client, kind: AccessKind) => {
  const source = {
    DATABASE:
      "SELECT datname AS name, coalesce(datacl, acldefault('d', datdba)) AS acl FROM pg_database",
    PARAMETER: "SELECT parname AS name, paracl AS acl FROM pg_parameter_acl",
    TABLESPACE:
      "SELECT spcname AS name, coalesce(spcacl, acldefault('t', spcowner)) AS acl FROM pg_tablespace",
  }[kind];
  const role = (column: string) =>
    `CASE WHEN ${column} = 0 THEN 'public' WHEN pg_get_userbyid(${column}) = current_user
       THEN 'CURRENT_USER' ELSE pg_get_userbyid(${column})::text END`;
  const { rows } = await client.query(
    `SELECT name, x.privilege_type AS privilege, x.is_grantable AS grantable,
       ${role("x.grantee")} AS grantee, ${role("x.grantor")} AS grantor
     FROM (${source}) AS s LEFT JOIN LATERAL aclexplode(s.acl) AS x ON true`,
  );
  const lists = new Map<string, AccessItem[]>();
  for (const row of rows as readonly (AccessItem & { name: string })[]) {
    const list = lists.get(row.name) ?? [];
    lists.set(row.name, list);
    if (row.privilege !== null) {
      list.push(row);
    }
  }
  return lists;
};

const run = async (client: Client, statements: readonly string[]) => {
  for (const statement of statements) {
    await client.query(statement);
  }
  const { environment } = await Effect.runPromise(replay(statements));
  return environment!;
};

export const clusterPrivilegeTests = (native: Native, server: NativeServer): void => {
  const check = clusterChecks(native, server, "creates roles, databases and tablespaces");

  check("cluster privileges: the refusals are PostgreSQL's", (client) =>
    cleaned(client, async () => {
      for (const statement of objects) {
        await client.query(statement);
      }
      for (const [sql, code, sqlstate] of refusals) {
        const error = await serverError(client, sql);
        const found = await diagnosed([...objects, sql]);
        assert.equal(error?.code, sqlstate, `${sql}: ${error?.message}`);
        assert.equal(found?.code, code, `${sql}: ${found?.message}`);
        assert.ok(
          found.message.endsWith(`: ${error.message}`),
          `${found.message}: ${error.message}`,
        );
      }
    }),
  );

  check(
    "cluster privileges: the grammar of the privilege forms is the server's",
    async (client) => {
      for (const [sql, parses] of grammarForms) {
        const error = await serverError(client, sql);
        assert.equal(error?.code !== "42601", parses, `${sql}: ${error?.message}`);
      }
    },
  );

  check("cluster privileges: the lists match the catalogs", (client) =>
    cleaned(client, async () => {
      const environment = await run(client, script);
      for (const [list, kind] of kinds) {
        const lists = await serverLists(client, kind);
        for (const { definition, name } of environment[list] as NonNullable<
          DatabaseEnvironment["databases"]
        >) {
          const recorded = recordedAccess(definition);
          const complete = name === "pgv_d" || name === "pgv_t";
          const expected = lists.get(kind === "PARAMETER" ? name.toLowerCase() : name)!;
          if (complete) {
            const effective = recorded ?? defaultAccess(kind, ownerOfDefinition(definition))!;
            assert.deepEqual(shown(effective), shown(expected), name);
          } else {
            // Only what was granted is known: every other item is the default of the server.
            const known = shown(recorded ?? []);
            const granted = expected.filter((item) => item.grantee.startsWith("pgv_"));
            assert.deepEqual(
              known.filter((item) => item.startsWith("pgv_")),
              shown(granted),
              name,
            );
            assert.ok(
              known.every((item) => shown(expected).includes(item)),
              `${name}: ${known.join(" ")}`,
            );
          }
        }
        if (kind === "PARAMETER") {
          assert.deepEqual(
            environment.parameters!.map((item) => item.name).toSorted(),
            [...lists.keys()].toSorted(),
          );
        }
      }
    }),
  );

  check("cluster privileges: created objects keep the server's lists", async (client) => {
    for (const statements of ownedScripts) {
      await cleaned(client, async () => {
        const environment = await run(client, [...objects, ...statements]);
        for (const [list, kind] of kinds.slice(0, 2)) {
          const lists = await serverLists(client, kind);
          for (const { definition, name } of environment[list] as NonNullable<
            DatabaseEnvironment["databases"]
          >) {
            const recorded = recordedAccess(definition);
            const fallback = defaultAccess(kind, ownerOfDefinition(definition))!;
            assert.deepEqual(
              shown(recorded ?? fallback),
              shown(lists.get(name)!),
              `${name}: ${statements.join("; ")}`,
            );
          }
        }
      });
    }
  });

  check("cluster privileges: DROP ROLE is refused while a list names the role", async (client) => {
    for (const grant of [
      "GRANT CONNECT ON DATABASE pgv_d TO pgv_a",
      "GRANT CREATE ON TABLESPACE pg_default TO pgv_a",
      "GRANT SET ON PARAMETER Work_Mem TO pgv_a",
    ]) {
      await cleaned(client, async () => {
        const statements = [...objects, grant];
        for (const statement of statements) {
          await client.query(statement);
        }
        const error = await serverError(client, "DROP ROLE pgv_a");
        const found = await diagnosed([...statements, "DROP ROLE pgv_a"]);
        assert.equal(error?.code, "2BP01", grant);
        assert.equal(found?.code, "DependentObject", grant);
        assert.ok(found.message.includes(error.message), found.message);
        assert.ok(found.message.endsWith(`(${error.detail})`), `${found.message}: ${error.detail}`);
      });
    }
  });
};
