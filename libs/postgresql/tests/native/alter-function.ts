// ALTER FUNCTION, ALTER PROCEDURE and ALTER ROUTINE on PostgreSQL 18.7 (ADR 0061 Decisions 7.1 and
// 7.3, PGO-06-5): `proconfig` after SET and RESET, the stored options, the lookup of the name and
// its refusals, collisions, and the callers that follow a rename. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";
import type pg from "pg";

import { document } from "@uncutsql/codec";
import type { DatabaseFunction } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import { withRoles } from "../declared-roles.ts";
import type { Native } from "./expand-contract.ts";
import { failure } from "./function-options.ts";
import type { NativeServer } from "./server.ts";

const schemaDocument = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(toDatabaseSchema(Effect.runSync(schemaDocument.decode(withRoles(sql))))),
  );

const modelOf = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isSuccess(result), `${sql} maps to a model`);
  return result.success;
};

/** The diagnostic codes of a script the model refuses. */
const codesOf = (sql: string): readonly string[] => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} is refused`);
  return (result.failure as { diagnostics: readonly { code: string }[] }).diagnostics.map(
    ({ code }) => code,
  );
};

const setup = `
CREATE FUNCTION f(a int) RETURNS int LANGUAGE sql AS 'select a';
CREATE FUNCTION f(a text) RETURNS int LANGUAGE sql AS 'select 1';
CREATE FUNCTION s() RETURNS SETOF int LANGUAGE sql AS 'select 1';
CREATE PROCEDURE p(a int) LANGUAGE sql AS 'select 1';
CREATE FUNCTION h(a int) RETURNS int LANGUAGE sql AS 'select a';
CREATE FUNCTION h(a text) RETURNS int LANGUAGE sql AS 'select 1';
CREATE FUNCTION h(a int, b int) RETURNS int LANGUAGE sql AS 'select a';
CREATE FUNCTION g() RETURNS int LANGUAGE sql AS 'select 1';
CREATE SCHEMA o;
CREATE FUNCTION o.g() RETURNS int LANGUAGE sql AS 'select 1';
`;

const entry = (functions: readonly DatabaseFunction[] | undefined, name: string, at = 0) =>
  functions!.filter((item) => item.name === name)[at]!;

/** The routine's row of `pg_proc`: what `ALTER` stores. */
const catalog = async (client: pg.Client, name: string, args: string) =>
  (
    await client.query<{
      proconfig: string[] | null;
      procost: number;
      proisstrict: boolean;
      proleakproof: boolean;
      proparallel: string;
      prorows: number;
      prosecdef: boolean;
      provolatile: string;
    }>(
      `SELECT proconfig, procost, prorows, proleakproof, proparallel, proisstrict, prosecdef, provolatile
       FROM pg_proc WHERE oid = to_regprocedure($1)`,
      [`${name}(${args})`],
    )
  ).rows[0]!;

/** `proconfig` as the model lists it: `name=value`, in order. */
const modelConfig = (fn: DatabaseFunction): string[] | null => {
  const set = fn.definition["set"];
  return typeof set === "object" && set !== null && !Array.isArray(set)
    ? Object.entries(set).map(([name, value]) => `${name}=${String(value)}`)
    : null;
};

export const alterFunctionTests = (native: Native, server: NativeServer): void => {
  native("ALTER FUNCTION SET and RESET leave the proconfig the model lists", async () => {
    const scripts = [
      "ALTER FUNCTION f(int) SET work_mem = '4MB' SET enable_seqscan TO off",
      "ALTER FUNCTION f(int) SET work_mem = '4MB' SET enable_seqscan TO off; ALTER FUNCTION f(int) SET WORK_MEM = '8MB'",
      "ALTER FUNCTION f(int) SET work_mem = '4MB'; ALTER FUNCTION f(int) SET work_mem TO DEFAULT",
      "ALTER FUNCTION f(int) SET work_mem = '4MB'; ALTER FUNCTION f(int) SET work_mem = DEFAULT",
      "ALTER FUNCTION f(int) SET work_mem = '4MB' SET enable_seqscan = on; ALTER FUNCTION f(int) RESET work_mem",
      "ALTER FUNCTION f(int) SET work_mem = '4MB' SET enable_seqscan = on; ALTER FUNCTION f(int) RESET ALL",
      "ALTER FUNCTION f(int) SET work_mem = '4MB' RESET ALL SET enable_seqscan = on",
      "ALTER FUNCTION f(int) SET enable_seqscan TO off SET work_mem = '4MB' SET enable_seqscan TO on",
      "ALTER FUNCTION f(int) RESET work_mem",
      "ALTER FUNCTION f(int) SET myapp.x = 'a'; ALTER FUNCTION f(int) SET myapp.y TO 1",
      "ALTER FUNCTION f(int) SET search_path TO a, 'B c'",
      "ALTER FUNCTION f(int) SET work_mem = '4MB' RESET work_mem SET work_mem = '2MB'",
    ];
    for (const script of scripts) {
      await server.withDatabase(async (client) => {
        await client.query(setup);
        await client.query(script);
        const functions = modelOf(`${setup}${script};`).functions;
        assert.deepEqual(
          (await catalog(client, "f", "int")).proconfig,
          modelConfig(entry(functions, "f", 0)),
          script,
        );
      });
    }
  });

  native("ALTER FUNCTION stores each option as the model does, defaults included", async () => {
    const scripts: readonly (readonly [string, string])[] = [
      [
        "ALTER FUNCTION f(int) IMMUTABLE STRICT SECURITY DEFINER PARALLEL SAFE LEAKPROOF COST 5",
        "f",
      ],
      [
        "ALTER FUNCTION f(int) IMMUTABLE STRICT SECURITY DEFINER PARALLEL SAFE LEAKPROOF COST 5; ALTER FUNCTION f(int) VOLATILE CALLED ON NULL INPUT SECURITY INVOKER PARALLEL UNSAFE NOT LEAKPROOF COST 100",
        "f",
      ],
      [
        "ALTER FUNCTION f(int) STABLE RETURNS NULL ON NULL INPUT EXTERNAL SECURITY DEFINER PARALLEL RESTRICTED COST 1e2",
        "f",
      ],
      ["ALTER ROUTINE f(int) STABLE", "f"],
    ];
    for (const [script, name] of scripts) {
      await server.withDatabase(async (client) => {
        await client.query(setup);
        await client.query(script);
        const fn = entry(modelOf(`${setup}${script};`).functions, name, 0);
        const row = await catalog(client, name, "int");
        const volatile = { i: "immutable", s: "stable", v: undefined } as const;
        const parallel = { r: "restricted", s: "safe", u: undefined } as const;
        assert.equal(volatile[row.provolatile as "i"], fn.definition["volatility"], script);
        assert.equal(row.proisstrict, fn.definition["strict"] === true, script);
        assert.equal(row.prosecdef, fn.definition["security"] === "definer", script);
        assert.equal(row.proleakproof, fn.definition["leakproof"] === true, script);
        assert.equal(parallel[row.proparallel as "r"], fn.definition["parallel"], script);
        // `procost` is 100 for SQL: absent in the model exactly then.
        assert.equal(row.procost === 100, fn.definition["cost"] === undefined, script);
        if (row.procost !== 100) {
          assert.equal(String(row.procost), fn.definition["cost"], script);
        }
      });
    }
    // ROWS: 1000 is the default, stored as it is.
    await server.withDatabase(async (client) => {
      await client.query(setup);
      await client.query("ALTER FUNCTION s() ROWS 5");
      assert.equal((await catalog(client, "s", "")).prorows, 5);
      assert.equal(
        entry(modelOf(`${setup}ALTER FUNCTION s() ROWS 5;`).functions, "s").definition["rows"],
        "5",
      );
      await client.query("ALTER FUNCTION s() ROWS 1000.0");
      assert.equal((await catalog(client, "s", "")).prorows, 1000);
      assert.equal(
        entry(
          modelOf(`${setup}ALTER FUNCTION s() ROWS 5; ALTER FUNCTION s() ROWS 1000.0;`).functions,
          "s",
        ).definition["rows"],
        undefined,
      );
    });
  });

  native("ALTER routine options are refused with the engine's messages", async () => {
    const cases: readonly (readonly [string, string, string, string])[] = [
      ["ALTER FUNCTION f(int) COST 0", "22023", "COST must be positive", "InvalidFunctionOptions"],
      [
        "ALTER FUNCTION f(int) ROWS 5",
        "22023",
        "ROWS is not applicable when function does not return a set",
        "InvalidFunctionOptions",
      ],
      ["ALTER FUNCTION f(int) ROWS 0", "22023", "ROWS must be positive", "InvalidFunctionOptions"],
      ["ALTER FUNCTION s() ROWS 0", "22023", "ROWS must be positive", "InvalidFunctionOptions"],
      [
        "ALTER FUNCTION f(int) SET nosuch TO 1",
        "42704",
        'unrecognized configuration parameter "nosuch"',
        "IncompatibleChange",
      ],
      [
        "ALTER FUNCTION f(int) RESET nosuch",
        "42704",
        'unrecognized configuration parameter "nosuch"',
        "IncompatibleChange",
      ],
      [
        "ALTER FUNCTION f(int) SET work_mem TO 1, 2",
        "22023",
        "SET work_mem takes only one argument",
        "InvalidFunctionOptions",
      ],
      [
        "ALTER PROCEDURE p(int) IMMUTABLE",
        "42P13",
        "invalid attribute in procedure definition",
        "InvalidFunctionOptions",
      ],
      [
        "ALTER PROCEDURE p(int) COST 5",
        "42P13",
        "invalid attribute in procedure definition",
        "InvalidFunctionOptions",
      ],
      [
        "ALTER ROUTINE p(int) STRICT",
        "42P13",
        "invalid attribute in procedure definition",
        "InvalidFunctionOptions",
      ],
      [
        "ALTER ROUTINE p(int) PARALLEL SAFE",
        "42P13",
        "invalid attribute in procedure definition",
        "InvalidFunctionOptions",
      ],
      [
        "ALTER FUNCTION f(int) SUPPORT nosuch",
        "42883",
        "function nosuch(internal) does not exist",
        "UndeclaredFunction",
      ],
    ];
    await server.withDatabase(async (client) => {
      await client.query(setup);
      for (const [sql, code, message, ours] of cases) {
        assert.deepEqual(await failure(client, sql), { code, message }, sql);
        assert.deepEqual(codesOf(`${setup}${sql};`), [ours], sql);
      }
      // PostgreSQL's parser refuses a repeated option and RESTRICT with nothing before it.
      for (const sql of [
        "ALTER FUNCTION f(int) IMMUTABLE STABLE",
        "ALTER FUNCTION f(int) STRICT CALLED ON NULL INPUT",
        "ALTER FUNCTION f(int) SECURITY DEFINER EXTERNAL SECURITY INVOKER",
        "ALTER FUNCTION f(int) PARALLEL SAFE PARALLEL SAFE",
      ]) {
        assert.equal((await failure(client, sql))?.code, "42601", sql);
      }
      for (const sql of [
        "ALTER FUNCTION f(int) RESTRICT",
        "ALTER FUNCTION f(int) RENAME TO x RESTRICT",
        "ALTER FUNCTION IF EXISTS f(int) IMMUTABLE",
        "ALTER FUNCTION f(int) IMMUTABLE RENAME TO x",
      ]) {
        assert.equal((await failure(client, sql))?.code, "42601", sql);
      }
    });
  });

  native("a routine name resolves as the engine resolves it", async () => {
    const cases: readonly (readonly [string, string | undefined, string, string | undefined])[] = [
      // [statement, code, message, our code]
      ["ALTER FUNCTION f(a int) SECURITY DEFINER", undefined, "", undefined],
      ["ALTER FUNCTION f(OUT x text, int) SECURITY DEFINER", undefined, "", undefined],
      ["ALTER FUNCTION f(INOUT int) SECURITY DEFINER", undefined, "", undefined],
      ["ALTER FUNCTION f(VARIADIC int) SECURITY DEFINER", undefined, "", undefined],
      ["ALTER ROUTINE p SECURITY DEFINER", undefined, "", undefined],
      ["ALTER FUNCTION s SECURITY DEFINER", undefined, "", undefined],
      [
        "ALTER FUNCTION f SECURITY DEFINER",
        "42725",
        'function name "f" is not unique',
        "AmbiguousFunctionCall",
      ],
      [
        "ALTER ROUTINE f SECURITY DEFINER",
        "42725",
        'routine name "f" is not unique',
        "AmbiguousFunctionCall",
      ],
      [
        "ALTER FUNCTION f(float8) SECURITY DEFINER",
        "42883",
        "function f(double precision) does not exist",
        "UndeclaredFunction",
      ],
      [
        "ALTER FUNCTION f() SECURITY DEFINER",
        "42883",
        "function f() does not exist",
        "UndeclaredFunction",
      ],
      [
        "ALTER ROUTINE f(float8) SECURITY DEFINER",
        "42883",
        "function f(double precision) does not exist",
        "UndeclaredFunction",
      ],
      [
        "ALTER FUNCTION nosuch SECURITY DEFINER",
        "42883",
        'could not find a function named "nosuch"',
        "UndeclaredFunction",
      ],
      [
        "ALTER PROCEDURE nosuch SECURITY DEFINER",
        "42883",
        'could not find a procedure named "nosuch"',
        "UndeclaredFunction",
      ],
      [
        "ALTER ROUTINE nosuch SECURITY DEFINER",
        "42883",
        'could not find a function named "nosuch"',
        "UndeclaredFunction",
      ],
      [
        "ALTER FUNCTION nosuch.f(int) SECURITY DEFINER",
        "3F000",
        'schema "nosuch" does not exist',
        "UndeclaredNamespace",
      ],
      [
        "ALTER FUNCTION p SECURITY DEFINER",
        "42883",
        'could not find a function named "p"',
        "UndeclaredFunction",
      ],
      [
        "ALTER PROCEDURE s SECURITY DEFINER",
        "42883",
        'could not find a procedure named "s"',
        "UndeclaredFunction",
      ],
      [
        "ALTER FUNCTION p(int) SECURITY DEFINER",
        "42809",
        "p(integer) is not a function",
        "WrongObjectKind",
      ],
      [
        "ALTER PROCEDURE f(int) SECURITY DEFINER",
        "42809",
        "f(integer) is not a procedure",
        "WrongObjectKind",
      ],
      [
        "ALTER FUNCTION p(int) RENAME TO q",
        "42809",
        "p(integer) is not a function",
        "WrongObjectKind",
      ],
      [
        "ALTER FUNCTION p(int) OWNER TO CURRENT_USER",
        "42809",
        "p(integer) is not a function",
        "WrongObjectKind",
      ],
    ];
    await server.withDatabase(async (client) => {
      await client.query(setup);
      for (const [sql, code, message, ours] of cases) {
        const error = await failure(client, sql);
        assert.deepEqual(
          error === undefined ? undefined : { code: error.code, message: error.message },
          code === undefined ? undefined : { code, message },
          sql,
        );
        if (ours === undefined) {
          assert.ok(Result.isSuccess(replay(`${setup}${sql};`)), sql);
        } else {
          assert.deepEqual(codesOf(`${setup}${sql};`), [ours], sql);
        }
      }
      // A name that is unique among the functions is no longer ambiguous next to a procedure.
      await client.query("CREATE PROCEDURE g(a text) LANGUAGE sql AS 'select 1'");
      assert.equal(await failure(client, "ALTER FUNCTION g SECURITY DEFINER"), undefined);
      assert.equal((await failure(client, "ALTER ROUTINE g SECURITY DEFINER"))?.code, "42725");
      assert.equal(await failure(client, "ALTER PROCEDURE g SECURITY DEFINER"), undefined);
    });
  });

  native("RENAME TO and SET SCHEMA collide as the engine says, and callers follow", async () => {
    await server.withDatabase(async (client) => {
      await client.query(setup);
      for (const [sql, code, message, ours] of [
        [
          "ALTER FUNCTION h(int, int) RENAME TO h",
          "42723",
          'function h(integer, integer) already exists in schema "public"',
          "DuplicateFunction",
        ],
        [
          "ALTER FUNCTION g() SET SCHEMA o",
          "42723",
          'function g() already exists in schema "o"',
          "DuplicateFunction",
        ],
        [
          "ALTER FUNCTION f(int) SET SCHEMA nosuch",
          "3F000",
          'schema "nosuch" does not exist',
          "UndeclaredNamespace",
        ],
        [
          "ALTER FUNCTION f(int) DEPENDS ON EXTENSION nosuch",
          "42704",
          'extension "nosuch" does not exist',
          "UndeclaredExtension",
        ],
        [
          "ALTER FUNCTION f(int) NO DEPENDS ON EXTENSION nosuch",
          "42704",
          'extension "nosuch" does not exist',
          "UndeclaredExtension",
        ],
      ] as const) {
        assert.deepEqual(await failure(client, sql), { code, message }, sql);
        assert.deepEqual(codesOf(`${setup}${sql};`), [ours], sql);
      }
      // The same schema is no move, and `plpgsql` is always there.
      for (const sql of [
        "ALTER FUNCTION g() SET SCHEMA public",
        "ALTER FUNCTION f(int) DEPENDS ON EXTENSION plpgsql",
        "ALTER FUNCTION f(int) NO DEPENDS ON EXTENSION plpgsql",
      ]) {
        assert.equal(await failure(client, sql), undefined, sql);
        assert.ok(Result.isSuccess(replay(`${setup}${sql};`)), sql);
      }
      // A rename to the routine's own name collides too (42723).
      assert.equal((await failure(client, "ALTER FUNCTION g() RENAME TO g"))?.code, "42723");
      assert.deepEqual(codesOf(`${setup}ALTER FUNCTION g() RENAME TO g;`), ["DuplicateFunction"]);

      // Callers hold the routine, not its name.
      const callers = `
        CREATE FUNCTION c(a int, b int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select a + b';
        CREATE TABLE t (a int DEFAULT c(1, 2), b int CHECK (c(b, 1) > 0));
        CREATE VIEW v AS SELECT c(a, 1) AS x FROM t;
        CREATE FUNCTION w() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT c(1, 2); END;
      `;
      await client.query(callers);
      await client.query("ALTER FUNCTION c(int, int) RENAME TO d");
      await client.query("ALTER FUNCTION d(int, int) SET SCHEMA o");
      await client.query("INSERT INTO t (b) VALUES (1)");
      assert.equal((await client.query("SELECT x FROM v")).rows[0]!.x, 4);
      assert.equal((await client.query("SELECT w() AS w")).rows[0]!.w, 3);
      assert.match(
        (await client.query<{ d: string }>("SELECT pg_get_viewdef('v'::regclass) AS d")).rows[0]!.d,
        /o\.d\(/,
      );
      const model = modelOf(
        `${setup}${callers}ALTER FUNCTION c(int, int) RENAME TO d; ALTER FUNCTION d(int, int) SET SCHEMA o;`,
      );
      const called = new Set<string>();
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
          value.forEach(visit);
        } else if (typeof value === "object" && value !== null) {
          const record = value as Record<string, unknown>;
          if (record["_tag"] === "FunctionCall" && typeof record["schema"] === "string") {
            called.add(`${record["schema"]}.${String(record["name"])}`);
          }
          Object.values(record).forEach(visit);
        }
      };
      visit(model);
      assert.deepEqual([...called].toSorted(), ["o.d"]);
    });
  });
};
