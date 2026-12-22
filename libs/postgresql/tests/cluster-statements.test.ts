// ADR 0074 Decisions 8 and 9 (PGP-04-3): DATABASE, TABLESPACE and ALTER SYSTEM statements, and
// GRANT and REVOKE ON DATABASE, TABLESPACE and PARAMETER, parse and are written back canonically.
// Replay does not model them yet.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { dialect, schema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const documents = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(documents.decode(sql));
const encode = (sql: string) => Effect.runSync(documents.encode(parse(sql)));
const failure = (sql: string) => {
  const result = Effect.runSync(Effect.result(documents.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} is rejected`);
  return String(result.failure);
};
const nodes = (sql: string) =>
  parse(sql).map((statement) => {
    const { source: _source, ...node } = statement as typeof statement & { source?: unknown };
    return node;
  });

// The probes of the syntax coverage catalog (apps/syntax-coverage/catalogs/postgresql/objects.ts),
// copied: a package does not import another one's private files.
const database = "CREATE DATABASE cov_obj_db";
const alter = "ALTER DATABASE cov_obj_db";
const databaseProbes = [
  database,
  ...[
    "OWNER cov_obj_owner",
    "WITH OWNER = cov_obj_owner",
    "TEMPLATE template0",
    "WITH TEMPLATE = template1",
    "ENCODING 'UTF8'",
    "TEMPLATE template0 ENCODING = 'SQL_ASCII'",
    "STRATEGY wal_log",
    "STRATEGY = file_copy",
    "LOCALE 'C'",
    "LOCALE = 'C'",
    "LC_COLLATE 'C'",
    "LC_COLLATE = 'C'",
    "LC_CTYPE 'C'",
    "LC_CTYPE = 'C'",
    "TEMPLATE template0 LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8'",
    "TEMPLATE template0 LOCALE_PROVIDER builtin BUILTIN_LOCALE = 'C'",
    "TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'und'",
    "TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE = 'und'",
    "TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'und' ICU_RULES '&a < g'",
    "TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'und' ICU_RULES = '&a < g'",
    "LOCALE_PROVIDER libc",
    "TEMPLATE template0 LOCALE_PROVIDER = icu ICU_LOCALE 'und'",
    "TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'und' COLLATION_VERSION = '1'",
    "TABLESPACE cov_obj_ts",
    "TABLESPACE = cov_obj_ts",
    "ALLOW_CONNECTIONS false",
    "ALLOW_CONNECTIONS = true",
    "CONNECTION LIMIT 5",
    "CONNECTION LIMIT = -1",
    "IS_TEMPLATE false",
    "IS_TEMPLATE = false",
    "OID 424242",
    "OID = 424243",
    "WITH TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C' CONNECTION LIMIT 2 IS_TEMPLATE false",
  ].map((options) => `${database} ${options}`),
  ...[
    "ALLOW_CONNECTIONS false",
    "CONNECTION LIMIT 5",
    "IS_TEMPLATE false",
    "WITH ALLOW_CONNECTIONS true CONNECTION LIMIT -1",
    "RENAME TO cov_obj_db2",
    "OWNER TO cov_obj_owner",
    "OWNER TO CURRENT_ROLE",
    "OWNER TO CURRENT_USER",
    "OWNER TO SESSION_USER",
    "SET TABLESPACE cov_obj_ts",
    "REFRESH COLLATION VERSION",
    "SET work_mem TO '4MB'",
    "SET work_mem = '4MB'",
    "SET work_mem TO DEFAULT",
    "SET work_mem = DEFAULT",
    "SET work_mem FROM CURRENT",
    "RESET work_mem",
    "RESET ALL",
  ].map((action) => `${alter} ${action}`),
  "DROP DATABASE cov_obj_db",
  "DROP DATABASE IF EXISTS cov_obj_db",
  "DROP DATABASE cov_obj_db WITH (FORCE)",
  "DROP DATABASE cov_obj_db (FORCE)",
];
const tablespace = "CREATE TABLESPACE cov_obj_ts";
const tablespaceProbes = [
  `${tablespace} LOCATION ''`,
  `${tablespace} OWNER cov_obj_owner LOCATION ''`,
  `${tablespace} OWNER CURRENT_ROLE LOCATION ''`,
  `${tablespace} OWNER CURRENT_USER LOCATION ''`,
  `${tablespace} OWNER SESSION_USER LOCATION ''`,
  `${tablespace} LOCATION '' WITH (seq_page_cost = 1.5)`,
  `${tablespace} LOCATION '' WITH (seq_page_cost = 1.5, random_page_cost = 2)`,
  ...[
    "RENAME TO cov_obj_ts2",
    "OWNER TO cov_obj_owner",
    "OWNER TO CURRENT_USER",
    "OWNER TO SESSION_USER",
    "SET (seq_page_cost = 2)",
    "SET (random_page_cost = 2, effective_io_concurrency = 4)",
    "RESET (seq_page_cost)",
    "RESET (seq_page_cost, random_page_cost)",
  ].map((action) => `ALTER TABLESPACE cov_obj_ts ${action}`),
  "DROP TABLESPACE cov_obj_ts",
  "DROP TABLESPACE IF EXISTS cov_obj_ts",
];
const alterSystemProbes = [
  "SET work_mem TO '4MB'",
  "SET work_mem = '4MB'",
  "SET work_mem TO DEFAULT",
  "SET work_mem = DEFAULT",
  "SET search_path = obj_a, obj_b",
  "SET search_path TO 'obj_a', public",
  "RESET work_mem",
  "RESET ALL",
].map((action) => `ALTER SYSTEM ${action}`);
const grantProbes = [
  ...["CREATE", "CONNECT", "TEMPORARY", "TEMP", "CREATE, CONNECT", "ALL"].map(
    (privileges) => `GRANT ${privileges} ON DATABASE cov_obj_db TO cov_obj_g`,
  ),
  "GRANT SET ON PARAMETER work_mem TO cov_obj_g",
  "GRANT ALTER SYSTEM ON PARAMETER work_mem TO cov_obj_g",
  "GRANT SET, ALTER SYSTEM ON PARAMETER work_mem, search_path TO cov_obj_g",
  "GRANT ALL PRIVILEGES ON PARAMETER work_mem TO cov_obj_g",
  "GRANT CREATE ON TABLESPACE pg_default TO cov_obj_g",
  "GRANT ALL ON TABLESPACE pg_default TO cov_obj_g",
  ...["CREATE, CONNECT", "TEMPORARY", "TEMP", "ALL"].map(
    (privileges) => `REVOKE ${privileges} ON DATABASE cov_obj_db FROM cov_obj_g`,
  ),
  "REVOKE SET ON PARAMETER work_mem FROM cov_obj_g",
  "REVOKE SET, ALTER SYSTEM ON PARAMETER work_mem, search_path FROM cov_obj_g",
  "REVOKE ALL ON PARAMETER work_mem FROM cov_obj_g",
  "REVOKE CREATE ON TABLESPACE pg_default FROM cov_obj_g",
  "REVOKE ALL ON TABLESPACE pg_default FROM cov_obj_g",
];

const probes = [
  ...databaseProbes,
  ...tablespaceProbes,
  ...alterSystemProbes,
  ...grantProbes,
  // Forms beyond the probes.
  "ALTER DATABASE d",
  "CREATE DATABASE d ENCODING 6 OWNER DEFAULT TEMPLATE off",
  "DROP DATABASE d (FORCE, FORCE)",
  "ALTER TABLESPACE t SET (a.b, c = on)",
  "ALTER SYSTEM SET a.b = -1",
  "GRANT SELECT, DELETE, MAINTAIN, EXECUTE, USAGE ON DATABASE a, b TO PUBLIC, GROUP g, GROUP CURRENT_USER WITH GRANT OPTION GRANTED BY CURRENT_ROLE",
  "GRANT SET ON PARAMETER a.b TO r",
  "REVOKE GRANT OPTION FOR CONNECT ON DATABASE d FROM r GRANTED BY SESSION_USER CASCADE",
];

test("every form round-trips through canonical SQL", () => {
  for (const sql of probes) {
    const written = encode(sql);
    assert.deepEqual(nodes(written), nodes(sql), sql);
    assert.equal(encode(written), written, sql);
  }
});

test("canonical text", () => {
  for (const [sql, written] of [
    [
      "create database d with owner = o connection limit = +5 encoding default",
      "CREATE DATABASE d OWNER o CONNECTION LIMIT 5 ENCODING DEFAULT",
    ],
    ["ALTER DATABASE d WITH", "ALTER DATABASE d"],
    ["ALTER DATABASE d WITH TABLESPACE = 'ts'", "ALTER DATABASE d SET TABLESPACE ts"],
    ["ALTER DATABASE d TABLESPACE ts", "ALTER DATABASE d SET TABLESPACE ts"],
    ["DROP DATABASE d (FORCE, FORCE)", "DROP DATABASE d WITH (FORCE)"],
    [
      "create tablespace t owner current_user location '/x' with (seq_page_cost=1.5)",
      "CREATE TABLESPACE t OWNER CURRENT_USER LOCATION '/x' WITH (seq_page_cost = 1.5)",
    ],
    ["grant temp on database d to group public", "GRANT TEMPORARY ON DATABASE d TO PUBLIC"],
    ["REVOKE ALL PRIVILEGES ON TABLESPACE t FROM r RESTRICT", "REVOKE ALL ON TABLESPACE t FROM r"],
  ] as const) {
    assert.equal(encode(sql), `${written};`);
  }
});

test("options keep their order and repeats, and SET TABLESPACE is not a setting", () => {
  assert.deepEqual(nodes("CREATE DATABASE d OID 1 OID 2"), [
    {
      _tag: "CreateDatabase",
      name: "d",
      options: [
        { name: "OID", value: { kind: "number", value: "1" } },
        { name: "OID", value: { kind: "number", value: "2" } },
      ],
    },
  ]);
  assert.deepEqual(nodes("ALTER DATABASE d SET TABLESPACE t"), [
    { _tag: "AlterDatabaseTablespace", name: "d", tablespace: "t" },
  ]);
});

test("forms PostgreSQL refuses, or that are another roadmap's, do not parse", () => {
  for (const [sql, message] of [
    ["CREATE DATABASE d LOCATION 'x'", /the database option location/],
    ["CREATE DATABASE d WITH colour 'red'", /the database option colour/],
    ["ALTER DATABASE d OWNER o", /the database option owner/],
    ["ALTER DATABASE d TABLESPACE t CONNECTION LIMIT 1", /./],
    ["ALTER DATABASE d SET tablespace = x", /./],
    ["DROP DATABASE d WITH ()", /./],
    ["DROP DATABASE d FORCE", /./],
    ["CREATE TABLESPACE t", /LOCATION/],
    ["ALTER TABLESPACE t SET ()", /./],
    ["ALTER SYSTEM SET x FROM CURRENT", /FROM CURRENT/],
    ["ALTER SYSTEM SET TIME ZONE 'UTC'", /./],
    ["GRANT SELECT ON TABLE t TO r", /GRANT ON TABLE/],
    ["GRANT SELECT ON t TO r", /GRANT ON a table/],
    ["REVOKE USAGE ON SEQUENCE s FROM r", /REVOKE ON SEQUENCE/],
    ["GRANT USAGE ON SCHEMA s TO r", /GRANT ON SCHEMA/],
    ["GRANT SELECT ON ALL TABLES IN SCHEMA s TO r", /ALL TABLES IN SCHEMA/],
    ["GRANT SELECT (a) ON DATABASE d TO r", /column privileges ON DATABASE/],
    ["GRANT fly ON DATABASE d TO r", /./],
  ] as const) {
    assert.match(failure(sql), message, sql);
  }
});

test("replay does not model the new statements yet, and changes nothing", () => {
  for (const sql of [
    "CREATE DATABASE d",
    "ALTER DATABASE d RENAME TO e",
    "DROP DATABASE d",
    "CREATE TABLESPACE t LOCATION ''",
    "ALTER TABLESPACE t OWNER TO CURRENT_USER",
    "DROP TABLESPACE t",
    "ALTER SYSTEM RESET ALL",
    "GRANT CONNECT ON DATABASE d TO PUBLIC",
    "REVOKE CREATE ON TABLESPACE t FROM PUBLIC",
  ]) {
    const result = Effect.runSync(
      Effect.result(
        Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast, "after")),
      ),
    );
    assert.ok(Result.isFailure(result), sql);
    assert.match(JSON.stringify(result.failure), /NotModelledYet.*is not modelled yet/, sql);
  }
});
