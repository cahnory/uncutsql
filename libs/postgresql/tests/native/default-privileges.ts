// ADR 0074 Decision 6 (PGP-06-3) against PostgreSQL 18.7: `ALTER DEFAULT PRIVILEGES`. After a
// sequence of statements, the entries of replay are the rows of `pg_default_acl`; each refusal and
// each `DROP ROLE` detail line is PostgreSQL's. Roles reach the whole cluster: on the embedded
// cluster only, and every check removes its own. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { defaultPrivilegesKey } from "@uncutsql/core";

import { shownItems } from "./builtin-catalog.ts";
import { clusterChecks, diagnosed, replay, sameRefusals, serverError } from "./cluster-check.ts";
import type { Refusal } from "./cluster-check.ts";
import type { Client, Native } from "./expand-contract.ts";
import { withRoles } from "./object-privileges.ts";
import type { NativeServer } from "./server.ts";

const roles = ["pgv_r", "pgv_q"];
const declared = roles.map((role) => `DECLARE EXTERNAL ROLE ${role}`);
const adp = "ALTER DEFAULT PRIVILEGES";

const kinds = {
  f: "functions",
  L: "largeObjects",
  n: "schemas",
  r: "tables",
  S: "sequences",
  T: "types",
} as const;

const roleName = (column: string) =>
  `CASE WHEN ${column} = 0 THEN 'public' WHEN pg_get_userbyid(${column}) = current_user
     THEN 'CURRENT_USER' ELSE pg_get_userbyid(${column})::text END`;

/** The rows of `pg_default_acl`, as entries by `defaultPrivilegesKey`. */
const serverEntries = async (client: Client) => {
  const { rows } = await client.query(
    `SELECT ${roleName("d.defaclrole")} AS role, n.nspname AS schema, d.defaclobjtype AS kind,
       x.privilege_type AS privilege, x.is_grantable AS grantable,
       ${roleName("x.grantee")} AS grantee, ${roleName("x.grantor")} AS grantor
     FROM pg_default_acl d
     LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
     LEFT JOIN LATERAL aclexplode(NULLIF(d.defaclacl, '{}')) AS x ON true`,
  );
  const entries = new Map<string, Parameters<typeof shownItems>[0][number][]>();
  for (const { kind, role, schema, ...item } of rows) {
    const key = defaultPrivilegesKey({
      objects: kinds[kind as keyof typeof kinds],
      role,
      ...(schema === null ? {} : { schema }),
    });
    const items = entries.get(key) ?? [];
    if (item.privilege !== null) {
      items.push(item);
    }
    entries.set(key, items);
  }
  return Object.fromEntries([...entries].map(([key, items]) => [key, shownItems(items)]));
};

const setup = ["CREATE SCHEMA app", "CREATE SCHEMA other"];

const forms = [
  ["TABLES", "SELECT, INSERT", "ALL"],
  ["SEQUENCES", "USAGE", "ALL"],
  ["FUNCTIONS", "EXECUTE", "ALL"],
  ["TYPES", "USAGE", "ALL"],
  ["SCHEMAS", "CREATE", "ALL"],
  ["LARGE OBJECTS", "SELECT", "ALL"],
] as const;

/** Every kind, with and without a schema, for the migration role and a named role. */
const kindScripts = forms.flatMap(([target, privileges, all]) =>
  ["", "FOR ROLE pgv_q "].flatMap((forRole) => [
    [
      `${adp} ${forRole}GRANT ${privileges} ON ${target} TO pgv_r WITH GRANT OPTION`,
      `${adp} ${forRole}GRANT ${all} ON ${target} TO PUBLIC`,
      `${adp} ${forRole}REVOKE GRANT OPTION FOR ${privileges} ON ${target} FROM pgv_r`,
    ],
    [`${adp} ${forRole}REVOKE ALL ON ${target} FROM PUBLIC, CURRENT_USER`],
    ...(target === "SCHEMAS" || target === "LARGE OBJECTS"
      ? []
      : [
          [
            `${adp} ${forRole}IN SCHEMA app, other GRANT ${privileges} ON ${target} TO pgv_r, PUBLIC`,
            `${adp} IN SCHEMA app ${forRole}REVOKE ALL ON ${target} FROM PUBLIC CASCADE`,
          ],
        ]),
  ]),
);

const scripts: readonly (readonly string[])[] = [
  ...kindScripts,
  // Back to the default: no row.
  [`${adp} GRANT SELECT ON TABLES TO pgv_r`, `${adp} REVOKE SELECT ON TABLES FROM pgv_r`],
  [
    `${adp} IN SCHEMA app GRANT SELECT ON TABLES TO pgv_r`,
    `${adp} IN SCHEMA app REVOKE ALL ON TABLES FROM pgv_r`,
  ],
  [`${adp} IN SCHEMA app REVOKE SELECT ON TABLES FROM pgv_r`],
  [
    `${adp} FOR USER pgv_q, CURRENT_USER, pgv_q GRANT SELECT ON TABLES TO pgv_r`,
    `${adp} FOR ROLE pgv_q GRANT UPDATE ON TABLES TO pgv_q`,
  ],
  // Schemas and roles move and remove the entries.
  [`${adp} FOR ROLE pgv_q IN SCHEMA app GRANT SELECT ON TABLES TO pgv_r`, "DROP SCHEMA app"],
  [
    `${adp} FOR ROLE pgv_q IN SCHEMA app GRANT SELECT ON TABLES TO pgv_r`,
    "ALTER SCHEMA app RENAME TO renamed",
  ],
];

const refusals: readonly Refusal[] = (
  [
    ["FOR ROLE pgv_q FOR ROLE pgv_r GRANT SELECT ON TABLES TO pgv_r", "42601"],
    ["IN SCHEMA app IN SCHEMA app GRANT SELECT ON TABLES TO pgv_r", "42601"],
    ["GRANT SELECT (a) ON TABLES TO pgv_r", "0LP01"],
    ["GRANT USAGE, SELECT (a) ON TABLES TO pgv_r", "0LP01"],
    ["GRANT USAGE ON TABLES TO pgv_r", "0LP01"],
    ["GRANT SELECT ON FUNCTIONS TO pgv_r", "0LP01"],
    ["GRANT SELECT ON TYPES TO pgv_r", "0LP01"],
    ["GRANT SELECT ON SCHEMAS TO pgv_r", "0LP01"],
    ["GRANT DELETE ON SEQUENCES TO pgv_r", "0LP01"],
    ["GRANT DELETE ON LARGE OBJECTS TO pgv_r", "0LP01"],
    ["GRANT SELECT ON TABLES TO PUBLIC WITH GRANT OPTION", "0LP01"],
    ["IN SCHEMA app GRANT USAGE ON SCHEMAS TO pgv_r", "0LP01"],
    ["IN SCHEMA app GRANT SELECT ON LARGE OBJECTS TO pgv_r", "0LP01"],
    ["IN SCHEMA nosuch GRANT USAGE ON SCHEMAS TO pgv_r", "3F000"],
    ["IN SCHEMA app GRANT USAGE ON SCHEMAS TO PUBLIC WITH GRANT OPTION", "0LP01"],
    ["FOR ROLE nosuch GRANT SELECT ON TABLES TO pgv_r", "42704"],
    ["FOR ROLE public GRANT SELECT ON TABLES TO pgv_r", "42704"],
    ["GRANT SELECT ON TABLES TO nosuch", "42704"],
    ["FOR ROLE nosuch GRANT SELECT ON TABLES TO nosuch2", "42704"],
    ["FOR ROLE nosuch GRANT USAGE ON TABLES TO pgv_r", "0LP01"],
    ["IN SCHEMA nosuch GRANT SELECT ON TABLES TO pgv_r", "3F000"],
    ["IN SCHEMA nosuch GRANT SELECT ON TABLES TO PUBLIC WITH GRANT OPTION", "3F000"],
  ] as const
).map(([rest, sqlstate]) => [
  `${adp} ${rest}`,
  sqlstate === "42704"
    ? "UndeclaredRole"
    : sqlstate === "3F000"
      ? "UndeclaredNamespace"
      : "IncompatibleChange",
  sqlstate,
]);

/** One entry each, so that PostgreSQL's detail is the one line replay names. */
const drops: readonly (readonly string[])[] = [
  ...(["TABLES", "SEQUENCES", "FUNCTIONS", "TYPES", "SCHEMAS", "LARGE OBJECTS"] as const).map(
    (target) => [`${adp} GRANT ALL ON ${target} TO pgv_r`],
  ),
  [`${adp} IN SCHEMA app GRANT SELECT ON TABLES TO pgv_r`],
  [`${adp} FOR ROLE pgv_r GRANT SELECT ON TABLES TO pgv_q`],
  [`${adp} FOR ROLE pgv_r IN SCHEMA app GRANT SELECT ON TABLES TO pgv_q`],
  [`${adp} FOR ROLE pgv_q GRANT SELECT ON TABLES TO pgv_r`],
];

/** Runs `setup` and `script` in a transaction of the server, and returns them. */
const begun = async (client: Client, script: readonly string[]) => {
  const statements = [...setup, ...script];
  await client.query("BEGIN");
  for (const statement of statements) {
    await client.query(statement);
  }
  return statements;
};

export const defaultPrivilegeTests = (native: Native, server: NativeServer): void => {
  const check = clusterChecks(native, server, "creates roles");
  const inRoles = (client: Client, body: () => Promise<void>) => withRoles(client, body, roles);

  check("default privileges: the entries are pg_default_acl", async (client) => {
    for (const script of scripts) {
      await inRoles(client, async () => {
        const statements = await begun(client, script);
        const model = await Effect.runPromise(replay([...declared, ...statements]));
        const entries = Object.fromEntries(
          (model.defaultPrivileges ?? []).map((entry) => [
            defaultPrivilegesKey(entry),
            shownItems(entry.items),
          ]),
        );
        assert.deepEqual(entries, await serverEntries(client), script.join("; "));
      });
    }
  });

  check("default privileges: the refusals are PostgreSQL's", (client) =>
    inRoles(client, async () => {
      for (const statement of setup) {
        await client.query(statement);
      }
      await sameRefusals(client, [...declared, ...setup], refusals);
    }),
  );

  check("default privileges: DROP ROLE names what PostgreSQL names", async (client) => {
    for (const script of drops) {
      await inRoles(client, async () => {
        const statements = await begun(client, script);
        const { rows } = await client.query("SELECT current_user AS name");
        const migration = (rows as { name: string }[])[0]!.name;
        const error = await serverError(client, "DROP ROLE pgv_r");
        const found = await diagnosed([...declared, ...statements, "DROP ROLE pgv_r"]);
        assert.equal(error?.code, "2BP01", script.join("; "));
        assert.equal(found?.code, "DependentObject", script.join("; "));
        // The migration role has no name in a model.
        const message = found.message.replace("role CURRENT_USER", `role ${migration}`);
        assert.ok(message.endsWith(`(${error.detail})`), `${message}: ${error.detail}`);
      });
    }
  });
};
