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
import {
  namespace,
  object,
  relation,
  routine,
  sameLists,
  type,
  withRoles,
} from "./object-privileges.ts";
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

/**
 * One object of each kind of planner decision G6 in `schema`, and those that take no entry (row
 * and shell types), with the engine's list of each by `privilegesKey`.
 */
const creations = (schema: string) => {
  const at = `${schema}.`;
  const statements = [
    `CREATE TABLE ${at}t (a int)`,
    `CREATE TABLE ${at}i (a int GENERATED ALWAYS AS IDENTITY, b serial)`,
    `CREATE TABLE ${at}p (a int GENERATED BY DEFAULT AS IDENTITY, b serial) PARTITION BY RANGE (a)`,
    `CREATE TABLE ${at}p1 PARTITION OF ${at}p FOR VALUES FROM (0) TO (10)`,
    `CREATE VIEW ${at}v AS SELECT 1 AS a`,
    `CREATE MATERIALIZED VIEW ${at}m AS SELECT 1 AS a`,
    `CREATE TABLE ${at}cta AS SELECT 1 AS a`,
    `CREATE FOREIGN TABLE ${at}ft (a int) SERVER sv`,
    `CREATE SEQUENCE ${at}s`,
    `ALTER TABLE ${at}t ADD COLUMN b serial, ADD COLUMN c int GENERATED ALWAYS AS IDENTITY`,
    `ALTER TABLE ${at}t ADD COLUMN d int NOT NULL`,
    `ALTER TABLE ${at}t ALTER COLUMN d ADD GENERATED ALWAYS AS IDENTITY`,
    `CREATE FUNCTION ${at}f(int) RETURNS int LANGUAGE sql AS 'select 1'`,
    `CREATE PROCEDURE ${at}pr() LANGUAGE sql AS 'select 1'`,
    `CREATE AGGREGATE ${at}ag(int) (sfunc = int4pl, stype = int)`,
    `CREATE TYPE ${at}e AS ENUM ('a')`,
    `CREATE DOMAIN ${at}d AS int`,
    `CREATE TYPE ${at}c AS (x int)`,
    `CREATE TYPE ${at}rg AS RANGE (subtype = int4)`,
    `CREATE TYPE ${at}sh`,
    `CREATE TYPE ${at}bt`,
    `GRANT USAGE ON TYPE ${at}bt TO pgv_q`,
    `CREATE FUNCTION ${at}bt_in(cstring) RETURNS ${at}bt LANGUAGE internal IMMUTABLE STRICT AS 'int4in'`,
    `CREATE FUNCTION ${at}bt_out(${at}bt) RETURNS cstring LANGUAGE internal IMMUTABLE STRICT AS 'int4out'`,
    `CREATE TYPE ${at}bt (INPUT = ${at}bt_in, OUTPUT = ${at}bt_out, LIKE = int4)`,
  ];
  const relations = (kind: string, ...names: readonly string[]) =>
    names.map((name) => [`${kind} ${at}${name}`, relation(`${at}${name}`)]);
  const probes: Readonly<Record<string, string>> = Object.fromEntries([
    ...relations("table", "t", "i", "p", "p1", "cta", "ft"),
    ...relations("view", "v", "m"),
    ...relations(
      "sequence",
      "s",
      "i_a_seq",
      "i_b_seq",
      "p_a_seq",
      "p_b_seq",
      "t_b_seq",
      "t_c_seq",
      "t_d_seq",
    ),
    ...["t", "p1", "v", "c", "rg", "bt"].map((name) => [`type ${at}${name}`, type(`${at}${name}`)]),
    // `regtype` refuses a shell type.
    [
      `type ${at}sh`,
      object(
        "pg_type",
        "typacl",
        "typowner",
        "'T'",
        `o.typname = 'sh' AND o.typnamespace = '${schema}'::regnamespace`,
      ),
    ],
    [`enum ${at}e`, type(`${at}e`)],
    [`domain ${at}d`, type(`${at}d`)],
    [`function ${at}f({"name":"integer"})`, routine(`${at}f(int)`)],
    [`function ${at}pr()`, routine(`${at}pr()`)],
    [`function ${at}bt_in({"name":"cstring"})`, routine(`${at}bt_in(cstring)`)],
    [
      `function ${at}bt_out({"kind":"composite","name":"bt","schema":"${schema}"})`,
      routine(`${at}bt_out(${at}bt)`),
    ],
    [`function ${at}ag({"name":"integer"})`, routine(`${at}ag(int)`)],
  ]);
  return { probes, statements };
};

const creationSetup = [
  "CREATE SCHEMA app",
  "CREATE FOREIGN DATA WRAPPER w",
  "CREATE SERVER sv FOREIGN DATA WRAPPER w",
];

const globalEntries = [
  ...["TABLES", "SEQUENCES", "FUNCTIONS", "TYPES", "SCHEMAS"].map(
    (target) => `${adp} GRANT ALL ON ${target} TO pgv_r WITH GRANT OPTION`,
  ),
  `${adp} REVOKE ALL ON FUNCTIONS FROM PUBLIC`,
  `${adp} REVOKE ALL ON TYPES FROM PUBLIC`,
  `${adp} REVOKE DELETE ON TABLES FROM CURRENT_USER`,
];
const schemaEntries = [
  `${adp} IN SCHEMA app GRANT SELECT ON TABLES TO pgv_q`,
  `${adp} IN SCHEMA app GRANT DELETE ON TABLES TO CURRENT_USER WITH GRANT OPTION`,
  `${adp} IN SCHEMA app GRANT USAGE ON SEQUENCES TO pgv_q, PUBLIC`,
  `${adp} IN SCHEMA app GRANT EXECUTE ON FUNCTIONS TO pgv_q WITH GRANT OPTION`,
  `${adp} IN SCHEMA app GRANT USAGE ON TYPES TO pgv_q`,
];

/** What happens to an object after its creation, and between two creations. */
const later: readonly string[] = [
  ...globalEntries,
  "CREATE SCHEMA other",
  "CREATE TABLE renamed (a serial)",
  "ALTER TABLE renamed RENAME TO kept",
  "CREATE TABLE moved (a int)",
  "CREATE VIEW replaced AS SELECT 1 AS a",
  "CREATE FUNCTION rf() RETURNS int LANGUAGE sql AS 'select 1'",
  "CREATE TABLE granted (a int)",
  "CREATE TABLE owned (a int)",
  "CREATE TABLE again (a int)",
  "CREATE TABLE columns (a serial, b int GENERATED ALWAYS AS IDENTITY)",
  `${adp} REVOKE ALL ON TABLES FROM pgv_r`,
  `${adp} REVOKE ALL ON SEQUENCES FROM pgv_r`,
  `${adp} REVOKE ALL ON FUNCTIONS FROM pgv_r`,
  `${adp} GRANT SELECT ON TABLES TO pgv_q`,
  "ALTER TABLE moved SET SCHEMA other",
  "CREATE OR REPLACE VIEW replaced AS SELECT 2 AS a",
  "CREATE OR REPLACE FUNCTION rf() RETURNS int LANGUAGE sql AS 'select 2'",
  "GRANT UPDATE ON granted TO pgv_q",
  "REVOKE SELECT ON granted FROM pgv_r",
  "ALTER TABLE owned OWNER TO pgv_q",
  "DROP TABLE again",
  "CREATE TABLE again (a int)",
  "ALTER TABLE columns DROP COLUMN a, ADD COLUMN a serial",
  "ALTER TABLE columns ALTER COLUMN b DROP IDENTITY, ALTER COLUMN b ADD GENERATED ALWAYS AS IDENTITY",
  "CREATE TABLE after_change (a serial)",
];

const laterProbes: Readonly<Record<string, string>> = {
  "function public.rf()": routine("rf()"),
  "schema other": namespace("other"),
  "sequence public.after_change_a_seq": relation("after_change_a_seq"),
  "sequence public.columns_a_seq": relation("columns_a_seq"),
  "sequence public.columns_b_seq": relation("columns_b_seq"),
  "sequence public.renamed_a_seq": relation("renamed_a_seq"),
  "table other.moved": relation("other.moved"),
  "table public.after_change": relation("after_change"),
  "table public.again": relation("again"),
  "table public.columns": relation("columns"),
  "table public.granted": relation("granted"),
  "table public.kept": relation("kept"),
  "table public.owned": relation("owned"),
  "view public.replaced": relation("replaced"),
};

/** The schema of `AUTHORIZATION` takes the entries of its role; elements and grants follow. */
const authorization: readonly string[] = [
  `${adp} FOR ROLE pgv_q GRANT USAGE ON SCHEMAS TO pgv_r`,
  `${adp} GRANT CREATE ON SCHEMAS TO pgv_r`,
  `${adp} GRANT SELECT ON TABLES TO pgv_r`,
  `${adp} GRANT USAGE ON SEQUENCES TO pgv_r`,
  "CREATE SCHEMA of_q AUTHORIZATION pgv_q",
  "CREATE SCHEMA mine",
  "CREATE SCHEMA sc GRANT INSERT ON t TO pgv_q GRANT UPDATE ON SEQUENCE t_a_seq TO pgv_q " +
    "CREATE TABLE t (a serial)",
];

const authorizationProbes: Readonly<Record<string, string>> = {
  "schema mine": namespace("mine"),
  "schema of_q": namespace("of_q"),
  "schema sc": namespace("sc"),
  "sequence sc.t_a_seq": relation("sc.t_a_seq"),
  "table sc.t": relation("sc.t"),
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

  check(
    "default privileges: a created object takes the list PostgreSQL gives it",
    async (client) => {
      for (const entries of [globalEntries, schemaEntries, [...globalEntries, ...schemaEntries]]) {
        for (const schema of ["app", "public"]) {
          await inRoles(client, async () => {
            const { probes, statements } = creations(schema);
            await sameLists(
              client,
              declared,
              [...creationSetup, ...entries, ...statements],
              probes,
            );
          });
        }
      }
    },
  );

  check("default privileges: a list stays with its object, entries change between", (client) =>
    inRoles(client, async () => {
      await sameLists(client, declared, later, laterProbes);
    }),
  );

  check("default privileges: AUTHORIZATION takes the entries of its role", (client) =>
    inRoles(client, async () => {
      await sameLists(client, declared, authorization, authorizationProbes);
    }),
  );
};
