// CREATE FUNCTION options on PostgreSQL 18.7 (ADR 0061 Decision 7.3, PGO-06-1): the settings a
// function can SET, the text `proconfig` stores, SUPPORT, the routine kind and `%TYPE` of a view
// column. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";
import type pg from "pg";

import { document } from "@uncutsql/codec";
import type { DatabaseFunction } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../../src/index.ts";
import { builtinSettings } from "../../src/model/builtin-catalog.ts";
import { listSettings, resolveSetting } from "../../src/model/function-settings.ts";
import { trivia } from "../../src/tokens.ts";
import { withRoles } from "../declared-roles.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const schemaDocument = document(schema, trivia);

const modelOf = (sql: string): readonly DatabaseFunction[] => {
  const result = Effect.runSync(
    Effect.result(toDatabaseSchema(Effect.runSync(schemaDocument.decode(withRoles(sql))))),
  );
  assert.ok(Result.isSuccess(result), `${sql} maps to a model`);
  return result.success.functions ?? [];
};

/** The error of a statement, or `undefined` when it runs. */
export const failure = async (
  client: pg.Client,
  sql: string,
): Promise<{ code: string; message: string } | undefined> => {
  try {
    await client.query(sql);
    return undefined;
  } catch (error) {
    const { code, message } = error as { code: string; message: string };
    return { code, message };
  }
};

const create = (name: string, options: string, returns = "int") =>
  `CREATE OR REPLACE FUNCTION ${name}() RETURNS ${returns} LANGUAGE sql ${options} AS 'select 1'`;

/** The `proconfig` of a function, as `name=value` entries. */
const proconfig = async (client: pg.Client, name: string): Promise<string[] | null> =>
  (
    await client.query<{ proconfig: string[] | null }>(
      "SELECT proconfig FROM pg_proc WHERE proname = $1",
      [name],
    )
  ).rows[0]!.proconfig;

/** The context of a setting the engine refuses to set in a function whatever the value. */
const refusedContexts = ["backend", "internal", "postmaster", "sighup", "superuser-backend"];

export const functionOptionTests = (native: Native, server: NativeServer): void => {
  native(
    "unknown setting names are refused with 42704, aliases and hidden names are known",
    async () => {
      await server.withDatabase(async (client) => {
        const unknown = await failure(client, create("f", "SET nosuch TO 1"));
        assert.deepEqual(unknown, {
          code: "42704",
          message: 'unrecognized configuration parameter "nosuch"',
        });
        assert.ok("message" in resolveSetting("nosuch"));
        for (const [name, value] of [
          ["role", "'postgres'"],
          ["session_authorization", "'postgres'"],
          ["sort_mem", "4096"],
          ["vacuum_mem", "65536"],
        ] as const) {
          assert.equal(
            await failure(client, create("f", `SET ${name} TO ${value}`)),
            undefined,
            name,
          );
          assert.ok("name" in resolveSetting(name), name);
        }
        // A name of the catalog is never unknown, whatever else the engine says of its value.
        const settings = await client.query<{ context: string; name: string; setting: string }>(
          "SELECT name, setting, context FROM pg_settings WHERE name NOT LIKE '%.%'",
        );
        assert.deepEqual(
          settings.rows.map((row) => row.name).toSorted(),
          [...builtinSettings()].toSorted(),
        );
        for (const { name, setting } of settings.rows) {
          const error = await failure(
            client,
            create("f", `SET "${name}" TO '${setting.replaceAll("'", "''")}'`),
          );
          assert.notEqual(error?.code, "42704", name);
          assert.deepEqual(resolveSetting(name.toUpperCase()), { name }, name);
        }
      });
    },
  );

  native("custom setting names follow the engine", async () => {
    await server.withDatabase(async (client) => {
      for (const [name, valid] of [
        ["x.y", true],
        ["x.y.z.w", true],
        ["x.b$c", true],
        ["x.é", true],
        ["x._y", true],
        ["x.Y", true],
        ["x.1b", false],
        ["x..y", false],
        ["x.", false],
        ["x.b-c", false],
        ["1x.y", false],
        ["$x.y", false],
        ["x y.z", false],
      ] as const) {
        const error = await failure(client, create("f", `SET "${name}" TO 1`));
        assert.equal(error === undefined, valid, name);
        if (!valid) {
          assert.deepEqual(error, {
            code: "42602",
            message: `invalid configuration parameter name "${name}"`,
          });
        }
        assert.equal("name" in resolveSetting(name), valid, name);
      }
    });
  });

  native("the settings that take a list, and quote it, are those of the engine", async () => {
    await server.withDatabase(async (client) => {
      const settings = await client.query<{ context: string; name: string }>(
        "SELECT name, context FROM pg_settings WHERE name NOT LIKE '%.%'",
      );
      const lists = new Map<string, boolean>();
      for (const { context, name } of settings.rows) {
        if (refusedContexts.includes(context)) {
          continue;
        }
        const error = await failure(client, create("l", `SET "${name}" TO 'A b', 'c'`));
        if (error?.message.includes("takes only one argument")) {
          continue;
        }
        // Quoted elements show in the stored text, or in the message of a refused value.
        const quoted =
          error === undefined
            ? (await proconfig(client, "l"))![0]!.includes('"A b"')
            : !error.message.includes('"A b, c"');
        lists.set(name, quoted);
      }
      assert.deepEqual(
        [...lists].toSorted(([left], [right]) => (left < right ? -1 : 1)),
        [...listSettings]
          .map(([name, { quote }]) => [name, quote] as const)
          .toSorted(([left], [right]) => (left < right ? -1 : 1)),
      );
    });
  });

  native("values are stored as the model stores them", async () => {
    const cases = [
      "SET x.y TO 'it''s'",
      "SET x.y TO e'a\\\\b'",
      "SET x.y TO $$q$$",
      "SET x.y TO Foo",
      'SET x.y TO "Foo"',
      "SET x.y TO true",
      "SET x.y TO on",
      "SET x.y TO off",
      "SET x.y TO ''",
      "SET x.y TO 1",
      "SET x.y TO 007",
      "SET x.y TO 1_000",
      "SET x.y TO 0x10",
      "SET x.y TO +5",
      "SET x.y TO -3",
      "SET x.y TO - 3",
      "SET x.y TO 1.0",
      "SET x.y TO .5",
      "SET x.y TO 0.50",
      "SET x.y TO 1e2",
      "SET x.y TO 1e+2",
      "SET x.y TO 99999999999",
      "SET x.y TO 2147483648",
      "SET x.y TO 2147483647",
      "SET work_mem TO 64",
      "SET work_mem = '1MB'",
      "SET work_mem TO 1.5e3",
      "SET Work_Mem TO 4096",
      "SET sort_mem TO 4096",
      "SET datestyle TO iso, dmy",
      "SET DateStyle TO 'ISO', \"DMY\"",
      "SET search_path TO a, 'b', \"C\"",
      "SET search_path TO 'A b', pg_catalog",
      'SET search_path TO "$user", public',
      "SET search_path TO ''",
      "SET search_path TO 'a''b\"c'",
      "SET search_path TO 1",
      'SET search_path TO true, "select", int',
      "SET search_path TO 'ab', e'c\\nd'",
      'SET search_path TO pg_catalog, "$user"',
      "SET xmloption TO content",
      "SET lc_messages TO 'C'",
      "SET role TO 'postgres'",
      "SET x.y TO 1 SET enable_seqscan TO off SET x.y TO 2",
      'SET "Q.R" TO 1 SET q.r TO 2',
      "SET work_mem TO 4096 SET WORK_MEM TO 8192",
    ];
    await server.withDatabase(async (client) => {
      for (const [at, options] of cases.entries()) {
        const name = `p${at}`;
        const sql = create(name, options);
        await client.query(sql);
        const stored = await proconfig(client, name);
        const [fn] = modelOf(sql.replace(`${name}()`, "f()"));
        const set = (fn!.definition["set"] ?? {}) as Record<string, string>;
        assert.deepEqual(
          Object.entries(set).map(([key, value]) => `${key}=${value}`),
          stored,
          options,
        );
      }
    });
  });

  native("SET refuses what the model refuses", async () => {
    await server.withDatabase(async (client) => {
      assert.deepEqual(await failure(client, create("f", "SET work_mem TO '1MB', '2MB'")), {
        code: "22023",
        message: "SET work_mem takes only one argument",
      });
      assert.deepEqual(await failure(client, create("f", "SET x.y TO 1, 2")), {
        code: "22023",
        message: "SET x.y takes only one argument",
      });
      for (const options of [
        "SET x.y TO select",
        "SET x.y TO table",
        "SET x.y TO user",
        "SET x.select TO 1",
      ]) {
        assert.equal((await failure(client, create("f", options)))?.code, "42601", options);
      }
    });
  });

  native("SET name FROM CURRENT records the session value", async () => {
    await server.withDatabase(async (client) => {
      await client.query(create("c1", "SET work_mem FROM CURRENT"));
      assert.deepEqual(await proconfig(client, "c1"), ["work_mem=4MB"]);
      await client.query("SET work_mem TO '8MB'");
      await client.query(create("c2", "SET work_mem FROM CURRENT"));
      assert.deepEqual(await proconfig(client, "c2"), ["work_mem=8MB"]);
      // A custom name needs a placeholder of this session.
      assert.equal((await failure(client, create("c3", "SET z.q FROM CURRENT")))?.code, "42704");
      await client.query("SET z.q TO '1'");
      await client.query(create("c4", "SET z.q FROM CURRENT"));
      assert.deepEqual(await proconfig(client, "c4"), ["z.q=1"]);
    });
  });

  native("SUPPORT, WINDOW and LEAKPROOF match the model", async () => {
    await server.withDatabase(async (client) => {
      assert.deepEqual(await failure(client, create("s", "SUPPORT nosuch")), {
        code: "42883",
        message: "function nosuch(internal) does not exist",
      });
      assert.deepEqual(await failure(client, create("s", "SUPPORT pg_catalog.int4pl")), {
        code: "42883",
        message: "function pg_catalog.int4pl(internal) does not exist",
      });
      assert.equal(
        (await failure(client, create("s", "SUPPORT public.generate_series_int4_support")))?.code,
        "42883",
      );
      assert.deepEqual(await failure(client, create("s", "SUPPORT bernoulli")), {
        code: "42P17",
        message: "support function bernoulli must return type internal",
      });
      assert.deepEqual(await failure(client, create("s", "SUPPORT pg_catalog.bernoulli")), {
        code: "42P17",
        message: "support function pg_catalog.bernoulli must return type internal",
      });
      assert.equal(
        await failure(client, create("s1", "SUPPORT generate_series_int4_support")),
        undefined,
      );
      assert.equal(
        await failure(client, create("s2", "SUPPORT pg_catalog.generate_series_int4_support")),
        undefined,
      );
      // The kind of a function cannot change.
      await client.query(create("w", "WINDOW"));
      assert.deepEqual(await failure(client, create("w", "")), {
        code: "42809",
        message: "cannot change routine kind",
      });
      await client.query(create("k", "LEAKPROOF SET work_mem TO '1MB'"));
      assert.equal(await failure(client, create("k", "")), undefined);
      assert.equal(await proconfig(client, "k"), null);
      const flags = await client.query<{ kind: string; leak: boolean; name: string }>(
        "SELECT proname AS name, proleakproof AS leak, prokind AS kind FROM pg_proc WHERE proname IN ('w', 'k')",
      );
      assert.deepEqual(
        flags.rows.toSorted((left, right) => (left.name < right.name ? -1 : 1)),
        [
          { kind: "f", leak: false, name: "k" },
          { kind: "w", leak: false, name: "w" },
        ],
      );
      // Repeating an option is the same refusal as in the codec.
      for (const options of ["WINDOW WINDOW", "LEAKPROOF NOT LEAKPROOF", "SUPPORT a SUPPORT b"]) {
        assert.deepEqual(await failure(client, create("r", options)), {
          code: "42601",
          message: "conflicting or redundant options",
        });
      }
    });
  });

  native("%TYPE of a view column is the type the view gives it", async () => {
    await server.withDatabase(async (client) => {
      const setup =
        "CREATE TABLE t (a integer, b text); CREATE VIEW v AS SELECT a, b, a + 1 AS c, b || 'x' AS d FROM t;";
      await client.query(setup);
      const sql = `CREATE FUNCTION g(x v.b%TYPE, y v.c%TYPE) RETURNS v.d%TYPE LANGUAGE sql AS 'select 1'`;
      await client.query(sql);
      const row = await client.query<{ args: string; result: string }>(
        "SELECT proargtypes::regtype[]::text AS args, prorettype::regtype::text AS result FROM pg_proc WHERE proname = 'g'",
      );
      assert.deepEqual(row.rows[0], { args: "[0:1]={text,integer}", result: "text" });
      const [fn] = modelOf(`${setup} ${sql}`);
      assert.deepEqual(fn!.signature, [{ name: "text" }, { name: "integer" }]);
      assert.deepEqual((fn!.definition["returns"] as { type: unknown }).type, { name: "text" });
    });
  });
};
