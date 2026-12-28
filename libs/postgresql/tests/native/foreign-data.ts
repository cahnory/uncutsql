// Foreign data wrappers, servers and user mappings on PostgreSQL 18.7 (ADR 0073 Decisions 8.1 to 8.4
// and 14.4, PGC-06-2 and PGC-06-3): `CREATE | ALTER | DROP FOREIGN DATA WRAPPER | SERVER | USER MAPPING`, the handler and validator
// checks, the option actions, the drops that cascade, and the stated limits, each with the engine's
// SQLSTATE and message; and the rows of `pg_foreign_data_wrapper` and `pg_foreign_server` against
// the model. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import { withRoles } from "../declared-roles.ts";
import type { Native } from "./expand-contract.ts";
import { diagnosticsOf, outcome } from "./function-languages.ts";
import type { NativeServer } from "./server.ts";

interface Case {
  /** Statements run before `sql`, on the engine and in the model. */
  readonly before?: string;
  /** Our diagnostic code, when we refuse. */
  readonly code?: string;
  /** The engine refuses, and we accept: a stated limit. */
  readonly limitAccepts?: true;
  /** The engine accepts, and we refuse: a stated limit (Decision 14.4). */
  readonly limitRefuses?: true;
  /** What our message holds, when it is not the engine's. */
  readonly ours?: string;
  /** The engine's SQLSTATE and message (with its detail), when it refuses. */
  readonly refused?: readonly [string, string];
  readonly sql: string;
}

const schemaDocument = document(schema, trivia);

const fileFdw = "CREATE EXTENSION file_fdw";
const handler =
  "CREATE FUNCTION h() RETURNS fdw_handler LANGUAGE c AS '$libdir/file_fdw', 'file_fdw_handler'";
const validator =
  "CREATE FUNCTION v(text[], oid) RETURNS void LANGUAGE c AS '$libdir/file_fdw', 'file_fdw_validator'";
const wrapper = "CREATE FOREIGN DATA WRAPPER w OPTIONS (a '1', b '2')";
const server = `${wrapper}; CREATE SERVER s FOREIGN DATA WRAPPER w OPTIONS (a '1', b '2')`;

const mapping = `${server}; CREATE USER MAPPING FOR PUBLIC SERVER s OPTIONS (a '1', b '2')`;

const cases: readonly Case[] = [
  // Wrappers.
  { sql: "CREATE FOREIGN DATA WRAPPER w" },
  { sql: "CREATE FOREIGN DATA WRAPPER w NO HANDLER NO VALIDATOR OPTIONS (a '1')" },
  {
    before: fileFdw,
    sql: "CREATE FOREIGN DATA WRAPPER w HANDLER file_fdw_handler VALIDATOR file_fdw_validator",
  },
  { sql: "CREATE FOREIGN DATA WRAPPER w VALIDATOR postgresql_fdw_validator" },
  {
    // The validator is C code that replay does not run (Decision 8.4).
    limitAccepts: true,
    refused: ["42601", 'invalid option "host"'],
    sql: "CREATE FOREIGN DATA WRAPPER w VALIDATOR postgresql_fdw_validator OPTIONS (host 'h')",
  },
  {
    before: `${handler}; ${validator}`,
    sql: "CREATE FOREIGN DATA WRAPPER w HANDLER h VALIDATOR v",
  },
  {
    before: wrapper,
    code: "DuplicateForeignDataWrapper",
    refused: ["42710", 'foreign-data wrapper "w" already exists'],
    sql: "CREATE FOREIGN DATA WRAPPER w",
  },
  {
    // The name is checked before the functions.
    before: wrapper,
    code: "DuplicateForeignDataWrapper",
    refused: ["42710", 'foreign-data wrapper "w" already exists'],
    sql: "CREATE FOREIGN DATA WRAPPER w HANDLER nosuch",
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch() does not exist"],
    sql: "CREATE FOREIGN DATA WRAPPER w HANDLER nosuch",
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch(text[], oid) does not exist"],
    sql: "CREATE FOREIGN DATA WRAPPER w VALIDATOR nosuch",
  },
  {
    before: "CREATE FUNCTION h() RETURNS int LANGUAGE sql AS 'select 1'",
    code: "IncompatibleChange",
    refused: ["42809", "function h must return type fdw_handler"],
    sql: "CREATE FOREIGN DATA WRAPPER w HANDLER h",
  },
  {
    before:
      "CREATE FUNCTION h(int) RETURNS fdw_handler LANGUAGE c AS '$libdir/file_fdw', 'file_fdw_handler'",
    code: "UndeclaredFunction",
    refused: ["42883", "function h() does not exist"],
    sql: "CREATE FOREIGN DATA WRAPPER w HANDLER h",
  },
  {
    code: "IncompatibleChange",
    refused: ["42710", 'option "a" provided more than once'],
    sql: "CREATE FOREIGN DATA WRAPPER w OPTIONS (a '1', a '2')",
  },
  // User mappings (Decision 8.3); `{user}` is the migration role, which the model writes CURRENT_USER.
  { before: server, sql: "CREATE USER MAPPING FOR PUBLIC SERVER s" },
  { before: server, sql: "CREATE USER MAPPING FOR CURRENT_USER SERVER s OPTIONS (a '1', b '2')" },
  { before: server, sql: "CREATE USER MAPPING FOR SESSION_USER SERVER s" },
  { before: server, sql: "CREATE USER MAPPING IF NOT EXISTS FOR USER SERVER s" },
  {
    code: "UndeclaredServer",
    refused: ["42704", 'server "s" does not exist'],
    sql: "CREATE USER MAPPING FOR PUBLIC SERVER s",
  },
  {
    before: mapping,
    code: "DuplicateUserMapping",
    refused: ["42710", 'user mapping for "public" already exists for server "s"'],
    sql: "CREATE USER MAPPING FOR PUBLIC SERVER s",
  },
  ...["USER", "CURRENT_ROLE", "CURRENT_USER", "SESSION_USER"].map((word): Case => ({
    before: `${server}; CREATE USER MAPPING FOR CURRENT_USER SERVER s`,
    code: "DuplicateUserMapping",
    ours: 'user mapping for "CURRENT_USER" already exists for server "s"',
    refused: ["42710", 'user mapping for "{user}" already exists for server "s"'],
    sql: `CREATE USER MAPPING FOR ${word} SERVER s`,
  })),
  {
    before: mapping,
    sql: "CREATE USER MAPPING IF NOT EXISTS FOR PUBLIC SERVER s OPTIONS (a '1', b '2')",
  },
  {
    before: mapping,
    code: "IgnoredIfNotExists",
    ours: "differs from the existing user mapping",
    sql: "CREATE USER MAPPING IF NOT EXISTS FOR PUBLIC SERVER s OPTIONS (a '9')",
  },
  {
    before: mapping,
    sql: "ALTER USER MAPPING FOR PUBLIC SERVER s OPTIONS (ADD c '3', SET a '9', DROP b)",
  },
  {
    before: mapping,
    code: "IncompatibleChange",
    refused: ["42710", 'option "a" provided more than once'],
    sql: "ALTER USER MAPPING FOR PUBLIC SERVER s OPTIONS (ADD a '9')",
  },
  {
    before: mapping,
    code: "IncompatibleChange",
    refused: ["42704", 'option "z" not found'],
    sql: "ALTER USER MAPPING FOR PUBLIC SERVER s OPTIONS (SET z '9')",
  },
  {
    before: mapping,
    code: "IncompatibleChange",
    refused: ["42704", 'option "z" not found'],
    sql: "ALTER USER MAPPING FOR PUBLIC SERVER s OPTIONS (DROP z)",
  },
  {
    before: server,
    code: "UndeclaredUserMapping",
    refused: ["42704", 'user mapping for "public" does not exist for server "s"'],
    sql: "ALTER USER MAPPING FOR PUBLIC SERVER s OPTIONS (ADD c '3')",
  },
  {
    before: server,
    code: "UndeclaredServer",
    refused: ["42704", 'server "nosuch" does not exist'],
    sql: "ALTER USER MAPPING FOR PUBLIC SERVER nosuch OPTIONS (ADD c '3')",
  },
  {
    before: `${server}; CREATE USER MAPPING FOR CURRENT_USER SERVER s`,
    sql: "ALTER USER MAPPING FOR USER SERVER s OPTIONS (ADD c '3')",
  },
  { before: mapping, sql: "DROP USER MAPPING FOR PUBLIC SERVER s" },
  {
    before: `${server}; CREATE USER MAPPING FOR CURRENT_USER SERVER s`,
    sql: "DROP USER MAPPING FOR SESSION_USER SERVER s",
  },
  {
    before: server,
    code: "UndeclaredUserMapping",
    refused: ["42704", 'user mapping for "public" does not exist for server "s"'],
    sql: "DROP USER MAPPING FOR PUBLIC SERVER s",
  },
  { before: server, sql: "DROP USER MAPPING IF EXISTS FOR PUBLIC SERVER s" },
  {
    code: "UndeclaredServer",
    refused: ["42704", 'server "s" does not exist'],
    sql: "DROP USER MAPPING FOR PUBLIC SERVER s",
  },
  { sql: "DROP USER MAPPING IF EXISTS FOR PUBLIC SERVER s" },
  {
    before: mapping,
    code: "DependentObject",
    ours: "user mapping for public on server s depends on server s",
    refused: [
      "2BP01",
      "cannot drop server s because other objects depend on it. user mapping for public on server s depends on server s",
    ],
    sql: "DROP SERVER s",
  },
  { before: mapping, sql: "DROP SERVER s CASCADE" },
  { before: mapping, sql: "DROP FOREIGN DATA WRAPPER w CASCADE" },
  { before: mapping, sql: "ALTER SERVER s RENAME TO t; DROP USER MAPPING FOR PUBLIC SERVER t" },
  // Wrapper changes.
  { before: wrapper, sql: "ALTER FOREIGN DATA WRAPPER w OPTIONS (c '3')" },
  { before: wrapper, sql: "ALTER FOREIGN DATA WRAPPER w OPTIONS (ADD c '3', SET a '9', DROP b)" },
  {
    before: `${wrapper}; ${fileFdw}`,
    sql: "ALTER FOREIGN DATA WRAPPER w HANDLER file_fdw_handler NO VALIDATOR",
  },
  {
    before: `${wrapper}; ${fileFdw}`,
    sql: "ALTER FOREIGN DATA WRAPPER w NO HANDLER VALIDATOR file_fdw_validator",
  },
  { before: wrapper, sql: "ALTER FOREIGN DATA WRAPPER w OWNER TO CURRENT_USER" },
  { before: wrapper, sql: "ALTER FOREIGN DATA WRAPPER w RENAME TO w2" },
  {
    before: wrapper,
    code: "IncompatibleChange",
    refused: ["42710", 'option "a" provided more than once'],
    sql: "ALTER FOREIGN DATA WRAPPER w OPTIONS (ADD a '2')",
  },
  {
    before: wrapper,
    code: "IncompatibleChange",
    refused: ["42710", 'option "a" provided more than once'],
    sql: "ALTER FOREIGN DATA WRAPPER w OPTIONS (a '2')",
  },
  {
    before: wrapper,
    code: "IncompatibleChange",
    refused: ["42704", 'option "c" not found'],
    sql: "ALTER FOREIGN DATA WRAPPER w OPTIONS (SET c '2')",
  },
  {
    before: wrapper,
    code: "IncompatibleChange",
    refused: ["42704", 'option "c" not found'],
    sql: "ALTER FOREIGN DATA WRAPPER w OPTIONS (DROP c)",
  },
  {
    before: wrapper,
    code: "IncompatibleChange",
    refused: ["42704", 'option "a" not found'],
    sql: "ALTER FOREIGN DATA WRAPPER w OPTIONS (DROP a, DROP a)",
  },
  { before: wrapper, sql: "ALTER FOREIGN DATA WRAPPER w OPTIONS (DROP a, ADD a '5')" },
  {
    code: "UndeclaredForeignDataWrapper",
    refused: ["42704", 'foreign-data wrapper "w" does not exist'],
    sql: "ALTER FOREIGN DATA WRAPPER w OPTIONS (a '1')",
  },
  {
    before: `${wrapper}; CREATE FOREIGN DATA WRAPPER w2`,
    code: "DuplicateForeignDataWrapper",
    refused: ["42710", 'foreign-data wrapper "w2" already exists'],
    sql: "ALTER FOREIGN DATA WRAPPER w RENAME TO w2",
  },
  {
    before: wrapper,
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch() does not exist"],
    sql: "ALTER FOREIGN DATA WRAPPER w HANDLER nosuch OPTIONS (SET a '2')",
  },
  // Drops.
  { before: wrapper, sql: "DROP FOREIGN DATA WRAPPER w" },
  { sql: "DROP FOREIGN DATA WRAPPER IF EXISTS w" },
  {
    before: `${wrapper}; CREATE FOREIGN DATA WRAPPER w2`,
    sql: "DROP FOREIGN DATA WRAPPER w, w2 CASCADE",
  },
  {
    code: "UndeclaredForeignDataWrapper",
    refused: ["42704", 'foreign-data wrapper "w" does not exist'],
    sql: "DROP FOREIGN DATA WRAPPER w",
  },
  {
    before: server,
    code: "DependentObject",
    ours: "server s depends on foreign-data wrapper w",
    refused: [
      "2BP01",
      "cannot drop foreign-data wrapper w because other objects depend on it. server s depends on foreign-data wrapper w",
    ],
    sql: "DROP FOREIGN DATA WRAPPER w",
  },
  { before: server, sql: "DROP FOREIGN DATA WRAPPER w CASCADE" },
  // Servers.
  { before: wrapper, sql: "CREATE SERVER s FOREIGN DATA WRAPPER w" },
  {
    before: wrapper,
    sql: "CREATE SERVER s TYPE 't' VERSION '1' FOREIGN DATA WRAPPER w OPTIONS (a '1')",
  },
  { before: wrapper, sql: "CREATE SERVER s VERSION NULL FOREIGN DATA WRAPPER w" },
  { before: fileFdw, sql: "CREATE SERVER s FOREIGN DATA WRAPPER file_fdw" },
  {
    before: server,
    sql: "CREATE SERVER IF NOT EXISTS s FOREIGN DATA WRAPPER w OPTIONS (a '1', b '2')",
  },
  {
    before: server,
    code: "IgnoredIfNotExists",
    ours: "differs from the existing server",
    sql: "CREATE SERVER IF NOT EXISTS s TYPE 'x' FOREIGN DATA WRAPPER w",
  },
  {
    before: server,
    code: "DuplicateServer",
    refused: ["42710", 'server "s" already exists'],
    sql: "CREATE SERVER s FOREIGN DATA WRAPPER w",
  },
  {
    // The name is checked before the wrapper.
    before: server,
    code: "DuplicateServer",
    refused: ["42710", 'server "s" already exists'],
    sql: "CREATE SERVER s FOREIGN DATA WRAPPER nosuch",
  },
  {
    code: "UndeclaredForeignDataWrapper",
    refused: ["42704", 'foreign-data wrapper "w" does not exist'],
    sql: "CREATE SERVER s FOREIGN DATA WRAPPER w",
  },
  {
    before: wrapper,
    code: "IncompatibleChange",
    refused: ["42710", 'option "a" provided more than once'],
    sql: "CREATE SERVER s FOREIGN DATA WRAPPER w OPTIONS (a '1', a '2')",
  },
  { before: server, sql: "ALTER SERVER s VERSION '2'" },
  { before: server, sql: "ALTER SERVER s VERSION NULL OPTIONS (SET a '3', DROP b, ADD c '4')" },
  { before: server, sql: "ALTER SERVER s OWNER TO CURRENT_USER" },
  { before: server, sql: "ALTER SERVER s RENAME TO s2" },
  {
    before: server,
    code: "IncompatibleChange",
    refused: ["42704", 'option "c" not found'],
    sql: "ALTER SERVER s OPTIONS (SET c '2')",
  },
  {
    before: server,
    code: "IncompatibleChange",
    refused: ["42710", 'option "a" provided more than once'],
    sql: "ALTER SERVER s OPTIONS (ADD a '2')",
  },
  {
    before: `${server}; CREATE SERVER s2 FOREIGN DATA WRAPPER w`,
    code: "DuplicateServer",
    refused: ["42710", 'server "s2" already exists'],
    sql: "ALTER SERVER s RENAME TO s2",
  },
  {
    code: "UndeclaredServer",
    refused: ["42704", 'server "s" does not exist'],
    sql: "ALTER SERVER s VERSION '2'",
  },
  { before: server, sql: "DROP SERVER s" },
  {
    before: `${server}; CREATE SERVER s2 FOREIGN DATA WRAPPER w`,
    sql: "DROP SERVER s, s2 CASCADE",
  },
  { sql: "DROP SERVER IF EXISTS s" },
  {
    code: "UndeclaredServer",
    refused: ["42704", 'server "s" does not exist'],
    sql: "DROP SERVER s",
  },
  {
    before: server,
    code: "UndeclaredServer",
    refused: ["42704", 'server "nosuch" does not exist'],
    sql: "DROP SERVER s, nosuch",
  },
  // The functions of a wrapper are dependencies.
  {
    before: `${handler}; ${validator}; CREATE FOREIGN DATA WRAPPER w HANDLER h VALIDATOR v`,
    code: "DependentObject",
    ours: "foreign-data wrapper w depends on function",
    refused: [
      "2BP01",
      "cannot drop function h() because other objects depend on it. foreign-data wrapper w depends on function h()",
    ],
    sql: "DROP FUNCTION h()",
  },
  {
    before: `${handler}; ${validator}; CREATE FOREIGN DATA WRAPPER w HANDLER h VALIDATOR v`,
    code: "DependentObject",
    ours: "foreign-data wrapper w depends on function",
    refused: [
      "2BP01",
      "cannot drop function v(text[],oid) because other objects depend on it. foreign-data wrapper w depends on function v(text[],oid)",
    ],
    sql: "DROP FUNCTION v(text[], oid)",
  },
  {
    before: `${handler}; CREATE FOREIGN DATA WRAPPER w HANDLER h; CREATE SERVER s FOREIGN DATA WRAPPER w`,
    sql: "DROP FUNCTION h() CASCADE",
  },
  {
    before: `${handler}; CREATE FOREIGN DATA WRAPPER w HANDLER h`,
    sql: "ALTER FUNCTION h() RENAME TO h2",
  },
  // Wrappers of extensions (Decision 14.4).
  {
    before: fileFdw,
    code: "DuplicateForeignDataWrapper",
    refused: ["42710", 'foreign-data wrapper "file_fdw" already exists'],
    sql: "CREATE FOREIGN DATA WRAPPER file_fdw",
  },
  {
    before: fileFdw,
    code: "UndeclaredForeignDataWrapper",
    limitRefuses: true,
    ours: "is provided by extension file_fdw, which no schema file declares",
    sql: "ALTER FOREIGN DATA WRAPPER file_fdw OWNER TO CURRENT_USER",
  },
  {
    before: fileFdw,
    code: "UndeclaredForeignDataWrapper",
    limitRefuses: true,
    ours: "is provided by extension file_fdw, which no schema file declares",
    sql: "ALTER FOREIGN DATA WRAPPER file_fdw RENAME TO other",
  },
  {
    before: fileFdw,
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop foreign-data wrapper file_fdw because extension file_fdw requires it",
    ],
    sql: "DROP FOREIGN DATA WRAPPER file_fdw",
  },
  {
    before: fileFdw,
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop foreign-data wrapper file_fdw because extension file_fdw requires it",
    ],
    sql: "DROP FOREIGN DATA WRAPPER IF EXISTS file_fdw CASCADE",
  },
  {
    before: `${fileFdw}; CREATE SERVER s FOREIGN DATA WRAPPER file_fdw`,
    code: "DependentObject",
    ours: "server s depends on foreign-data wrapper file_fdw",
    refused: [
      "2BP01",
      "cannot drop extension file_fdw because other objects depend on it. server s depends on foreign-data wrapper file_fdw",
    ],
    sql: "DROP EXTENSION file_fdw",
  },
  {
    before: `${fileFdw}; CREATE SERVER s FOREIGN DATA WRAPPER file_fdw`,
    sql: "DROP EXTENSION file_fdw CASCADE",
  },
  {
    // Without the extension the wrapper does not exist.
    code: "UndeclaredForeignDataWrapper",
    refused: ["42704", 'foreign-data wrapper "postgres_fdw" does not exist'],
    sql: "CREATE SERVER s FOREIGN DATA WRAPPER postgres_fdw",
  },
  {
    before: "CREATE EXTENSION postgres_fdw",
    sql: "CREATE SERVER s FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'h')",
  },
];

/** The rows of the engine's catalog for the wrappers and servers, in the form the model gives. */
const catalogRows = async (
  client: import("pg").Client,
): Promise<{
  readonly mappings: readonly string[];
  readonly servers: readonly string[];
  readonly wrappers: readonly string[];
}> => {
  const wrappers = await client.query(
    `SELECT w.fdwname AS name, h.proname AS handler, v.proname AS validator, w.fdwoptions AS options
       FROM pg_foreign_data_wrapper w
       LEFT JOIN pg_proc h ON h.oid = w.fdwhandler
       LEFT JOIN pg_proc v ON v.oid = w.fdwvalidator
       WHERE w.fdwname NOT IN ('file_fdw', 'postgres_fdw') ORDER BY w.fdwname`,
  );
  const servers = await client.query(
    `SELECT s.srvname AS name, w.fdwname AS wrapper, s.srvtype AS type, s.srvversion AS version, s.srvoptions AS options
       FROM pg_foreign_server s JOIN pg_foreign_data_wrapper w ON w.oid = s.srvfdw ORDER BY s.srvname`,
  );
  const mappings = await client.query(
    `SELECT srvname AS server, CASE WHEN usename = current_user THEN 'CURRENT_USER' ELSE usename END AS role, umoptions AS options
       FROM pg_user_mappings ORDER BY srvname, usename`,
  );
  const row = (value: Record<string, unknown>) =>
    JSON.stringify({ ...value, options: value["options"] ?? [] });
  return {
    mappings: mappings.rows.map(row),
    servers: servers.rows.map(row),
    wrappers: wrappers.rows.map(row),
  };
};

/** The same rows from the model of `sql`. */
const modelRows = (sql: string) => {
  const result = Effect.runSync(
    Effect.result(toDatabaseSchema(Effect.runSync(schemaDocument.decode(withRoles(sql))))),
  );
  assert.ok(Result.isSuccess(result), `model accepts ${sql}`);
  const model: DatabaseSchema = result.success;
  const options = (item: { readonly options?: readonly { name: string; value: string }[] }) =>
    (item.options ?? []).map((option) => `${option.name}=${option.value}`);
  const rows = (kind: string) => (model.foreignData ?? []).filter((item) => item.kind === kind);
  const definition = (item: { definition: Record<string, unknown> }, key: string) =>
    (item.definition[key] as { name?: string } | undefined)?.name ?? null;
  return {
    mappings: rows("userMapping").map((item) =>
      JSON.stringify({
        options: options(item),
        role:
          (item as { role: string }).role === "PUBLIC" ? "public" : (item as { role: string }).role,
        server: (item as { server: string }).server,
      }),
    ),
    servers: rows("server").map((item) =>
      JSON.stringify({
        name: (item as { name: string }).name,
        options: options(item),
        type: (item.definition["postgresql:type"] as string | undefined) ?? null,
        version: (item.definition["postgresql:version"] as string | undefined) ?? null,
        wrapper: definition(item, "postgresql:wrapper"),
      }),
    ),
    wrappers: rows("foreignDataWrapper").map((item) =>
      JSON.stringify({
        handler: definition(item, "postgresql:handler"),
        name: (item as { name: string }).name,
        options: options(item),
        validator: definition(item, "postgresql:validator"),
      }),
    ),
  };
};

const sorted = (rows: readonly string[]) =>
  rows.map((row) => JSON.stringify(Object.entries(JSON.parse(row) as object).toSorted()));

export const foreignDataTests = (native: Native, server: NativeServer): void => {
  native("foreign data: acceptance and messages match the engine", async () => {
    const failures: string[] = [];
    for (const item of cases) {
      try {
        const before = item.before === undefined ? "" : `${item.before};`;
        await server.withDatabase(async (client) => {
          if (before !== "") {
            await client.query(before);
          }
          const engine = await outcome(client, item.sql);
          const user = String((await client.query("SELECT current_user AS u")).rows[0].u);
          const refused = item.refused?.map((text) => text.replace("{user}", user));
          const ours = diagnosticsOf(`${before}${item.sql}`);
          if (item.limitRefuses === true) {
            assert.equal(engine, undefined, `engine accepts ${item.sql}`);
            const [first] = ours.refusals;
            assert.ok(first !== undefined, `model refuses ${item.sql}`);
            assert.equal(first[0], item.code, item.sql);
            assert.ok(first[1]!.includes(item.ours!), `${item.sql}: ${first[1]}`);
            return;
          }
          if (item.limitAccepts === true) {
            assert.deepEqual(
              engine && [engine.code, engine.text],
              refused,
              `engine refuses ${item.sql}`,
            );
            assert.deepEqual(ours.refusals, [], `model accepts ${item.sql}`);
            return;
          }
          if (refused === undefined) {
            assert.equal(engine, undefined, `engine accepts ${item.sql}`);
            const [first] = ours.refusals;
            if (item.code === "IgnoredIfNotExists") {
              assert.equal(first?.[0], item.code, item.sql);
              assert.ok(first![1]!.includes(item.ours!), `${item.sql}: ${first![1]}`);
            } else {
              assert.deepEqual(ours.refusals, [], `model accepts ${item.sql}`);
            }
            return;
          }
          assert.deepEqual(
            engine && [engine.code, engine.text],
            refused,
            `engine refuses ${item.sql}`,
          );
          const [first] = ours.refusals;
          assert.ok(first !== undefined, `model refuses ${item.sql}`);
          assert.equal(first[0], item.code, item.sql);
          assert.ok(first[1]!.includes(item.ours ?? refused[1]!), `${item.sql}: ${first[1]}`);
        });
      } catch (error) {
        failures.push(
          String((error as Error).message)
            .split("\n")
            .slice(0, 6)
            .join(" | "),
        );
      }
    }
    assert.deepEqual(failures, []);
  });

  native(
    "foreign data: the model holds pg_foreign_data_wrapper, pg_foreign_server and pg_user_mappings rows",
    async () => {
      const wrapperOptions = "CREATE FOREIGN DATA WRAPPER w OPTIONS (z '1', a '2', m '3')";
      for (const sql of [
        "CREATE FOREIGN DATA WRAPPER w",
        wrapperOptions,
        `${wrapperOptions}; ALTER FOREIGN DATA WRAPPER w OPTIONS (SET a '9', ADD b '4', DROP z)`,
        `${wrapperOptions}; ALTER FOREIGN DATA WRAPPER w OPTIONS (DROP a, ADD a '5')`,
        `${wrapperOptions}; ALTER FOREIGN DATA WRAPPER w RENAME TO w2; CREATE SERVER s FOREIGN DATA WRAPPER w2`,
        `${wrapperOptions}; CREATE SERVER s TYPE 't' VERSION '1' FOREIGN DATA WRAPPER w OPTIONS (h 'x', p 'y'); ALTER SERVER s VERSION NULL OPTIONS (SET h 'z', ADD q '1', DROP p)`,
        `${wrapperOptions}; CREATE SERVER s FOREIGN DATA WRAPPER w; ALTER SERVER s RENAME TO s2; ALTER SERVER s2 VERSION '3'`,
        `${wrapperOptions}; CREATE SERVER s FOREIGN DATA WRAPPER w; ALTER FOREIGN DATA WRAPPER w RENAME TO w2; DROP SERVER s`,
        `${fileFdw}; CREATE FOREIGN DATA WRAPPER w HANDLER file_fdw_handler VALIDATOR file_fdw_validator; CREATE SERVER s FOREIGN DATA WRAPPER file_fdw`,
        "CREATE EXTENSION postgres_fdw; CREATE SERVER s FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'h', port '1')",
        `${handler}; CREATE FOREIGN DATA WRAPPER w HANDLER h; ALTER FUNCTION h() RENAME TO h2`,
        `${handler}; CREATE FOREIGN DATA WRAPPER w HANDLER h; CREATE SCHEMA t; ALTER FUNCTION h() SET SCHEMA t`,
        `${wrapperOptions}; CREATE SERVER s FOREIGN DATA WRAPPER w; DROP FOREIGN DATA WRAPPER w CASCADE`,
        `${mapping}; CREATE USER MAPPING FOR CURRENT_USER SERVER s OPTIONS (u 'x', p 'it''s')`,
        `${mapping}; ALTER USER MAPPING FOR PUBLIC SERVER s OPTIONS (SET a '9', ADD c '3', DROP b); CREATE USER MAPPING FOR USER SERVER s; ALTER USER MAPPING FOR SESSION_USER SERVER s OPTIONS (ADD d '4')`,
        `${mapping}; CREATE USER MAPPING FOR CURRENT_ROLE SERVER s; ALTER SERVER s RENAME TO t`,
        `${mapping}; DROP USER MAPPING FOR PUBLIC SERVER s; CREATE USER MAPPING FOR PUBLIC SERVER s OPTIONS (z '1')`,
        `${mapping}; DROP SERVER s CASCADE`,
      ]) {
        await server.withDatabase(async (client) => {
          await client.query(`${sql};`);
          const engine = await catalogRows(client);
          const ours = modelRows(sql);
          assert.deepEqual(sorted(ours.wrappers), sorted(engine.wrappers), `wrappers of ${sql}`);
          assert.deepEqual(sorted(ours.servers), sorted(engine.servers), `servers of ${sql}`);
          assert.deepEqual(sorted(ours.mappings), sorted(engine.mappings), `mappings of ${sql}`);
        });
      }
    },
  );
};
