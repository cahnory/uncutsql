// ADR 0057 Decision 4 (PGE-02-2): pseudo-types refused as column types, modifier refusals and
// `%TYPE` in function signatures, each checked against PostgreSQL 18's message and catalog. The
// column of every type family is a fixture (`valid/column-types.sql`) that `native.test.ts`
// compares with the catalog. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { pseudoBuiltinTypes, typesWithoutArray } from "../../src/codecs/builtin-type-names.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay } from "./table-properties.ts";

/** The engine's refusal of `sql` as `{ code, message }`. */
const refused = async (
  server: NativeServer,
  sql: string,
): Promise<{ readonly code: string; readonly message: string }> =>
  server.withDatabase(async (client) => {
    const error = await client.query(sql).then(
      () => assert.fail(`${sql} was accepted`),
      (cause: unknown) => cause,
    );
    return error as { code: string; message: string };
  });

/** What replay reports for `sql`: the diagnostics' codes and messages. */
const diagnosed = async (sql: string) =>
  ((await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError).diagnostics.map(
    ({ code, message }) => ({ code, message }),
  );

export const columnTypesTests = (native: Native, server: NativeServer): void => {
  for (const name of pseudoBuiltinTypes) {
    for (const suffix of typesWithoutArray.includes(name) ? [""] : ["", "[]"]) {
      const sql = `CREATE TABLE t (c "${name}"${suffix})`;
      native(`column types: ${sql} is refused as PostgreSQL refuses it (42P16)`, async () => {
        const engine = await refused(server, sql);
        assert.equal(engine.code, "42P16");
        assert.deepEqual(await diagnosed(sql), [
          { code: "InvalidDataType", message: engine.message },
        ]);
      });
    }
  }

  for (const [sql, code] of [
    ["CREATE TABLE t (c numeric(5, -1001))", "22023"],
    ["CREATE TABLE t (c numeric(0))", "22023"],
    ["CREATE TABLE t (c bit(0))", "22023"],
    ["CREATE TABLE t (c bit(83886081))", "22023"],
    ["CREATE TABLE t (c bit varying(0))", "22023"],
    ["CREATE TABLE t (c varbit(83886081))", "22023"],
  ] as const) {
    native(`column types: ${sql} is refused with PostgreSQL's message (${code})`, async () => {
      const engine = await refused(server, sql);
      assert.equal(engine.code, code);
      const [found] = await diagnosed(sql);
      assert.equal(found?.code, "InvalidDataType");
      assert.ok(
        found?.message.includes(engine.message),
        `${found?.message} lacks ${engine.message}`,
      );
    });
  }

  for (const sql of [
    "CREATE TABLE t (c pg_catalog.interval(3))",
    "CREATE TABLE t (c interval year(3))",
    "CREATE TABLE t (c interval year to day)",
    "CREATE TABLE t (c inet(3))",
    "CREATE TABLE t (c pg_catalog.integer)",
    "CREATE TABLE t (c _int4[])",
    "CREATE TABLE t (c pg_node_tree[])",
  ]) {
    native(`column types: ${sql} is a parse error and PostgreSQL refuses it`, async () => {
      await refused(server, sql);
      await assert.rejects(Effect.runPromise(replay(sql)));
    });
  }

  const table =
    "CREATE TABLE t (a integer, b text[], c varchar(10), d interval day to second(3), e numeric(2, -3));";

  native("column types: %TYPE resolves as PostgreSQL resolves it", () =>
    server.withDatabase(async (client) => {
      const sql = `${table} CREATE FUNCTION f(x t.a%TYPE, y public.t.b%TYPE, z t.c%TYPE, w t.d%TYPE, v t.e%TYPE) RETURNS t.c%TYPE LANGUAGE sql AS 'SELECT NULL::varchar'`;
      await client.query(sql);
      const row = (
        await client.query<{ args: string[]; result: string }>(
          "SELECT proargtypes::oid[]::regtype[]::text[] AS args, prorettype::regtype::text AS result FROM pg_proc WHERE proname = 'f'",
        )
      ).rows[0]!;
      const model = await Effect.runPromise(replay(sql));
      const fn = model.functions![0]!;
      const name = (type: unknown) => {
        const { dimensions, name: base } = type as { dimensions?: number; name: string };
        return `${base}${"[]".repeat(dimensions ?? 0)}`;
      };
      assert.deepEqual(fn.signature.map(name), row.args);
      assert.equal(name((fn.definition["returns"] as { type: unknown }).type), row.result);
    }),
  );

  for (const [sql, code] of [
    ["CREATE FUNCTION f(x nope.a%TYPE) RETURNS integer LANGUAGE sql AS 'SELECT 1'", "42P01"],
    [
      `${table} CREATE FUNCTION f(x t.nope%TYPE) RETURNS integer LANGUAGE sql AS 'SELECT 1'`,
      "42703",
    ],
    [
      `${table} CREATE FUNCTION f(x t.a%TYPE[]) RETURNS integer LANGUAGE sql AS 'SELECT 1'`,
      "42601",
    ],
    [
      `${table} CREATE FUNCTION f(x t.a%TYPE ARRAY) RETURNS integer LANGUAGE sql AS 'SELECT 1'`,
      "42601",
    ],
    [`${table} CREATE FUNCTION f(x a%TYPE) RETURNS integer LANGUAGE sql AS 'SELECT 1'`, "42601"],
    [
      `${table} CREATE FUNCTION f(x t.a%ROWTYPE) RETURNS integer LANGUAGE sql AS 'SELECT 1'`,
      "42601",
    ],
  ] as const) {
    native(`column types: ${sql.replace(table, "…")} is refused (${code})`, async () => {
      const engine = await refused(server, sql);
      assert.equal(engine.code, code);
      if (code === "42601") {
        await assert.rejects(Effect.runPromise(replay(sql)));
        return;
      }
      const [found] = await diagnosed(sql);
      assert.ok(
        found?.message.includes(engine.message),
        `${found?.message} lacks ${engine.message}`,
      );
    });
  }
};
