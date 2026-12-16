// CREATE PROCEDURE on PostgreSQL 18.7 (ADR 0061 Decision 7.7, PGO-06-3): one name space for
// routines, the routine kind of OR REPLACE, the refusals of `DROP FUNCTION` and of a call in a
// query, and the argument rules of a procedure. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import type { Native } from "./expand-contract.ts";
import { failure } from "./function-options.ts";
import type { NativeServer } from "./server.ts";

const body = "LANGUAGE sql AS 'SELECT 1'";
const invalidAttribute = "invalid attribute in procedure definition";
const repeated = 'parameter name "a" used more than once';
const afterDefault = "procedure OUT parameters cannot appear after one with a default value";

export const procedureTests = (native: Native, server: NativeServer): void => {
  native("procedures share the name space of functions", async () => {
    await server.withDatabase(async (client) => {
      await client.query(`CREATE PROCEDURE p(a int) ${body}`);
      await client.query(`CREATE FUNCTION f(a int) RETURNS int ${body}`);
      // The same signature, whatever the kind: 42723.
      for (const [name, statement] of [
        ["p", `CREATE FUNCTION p(a int) RETURNS int ${body}`],
        ["f", `CREATE PROCEDURE f(a int) ${body}`],
        ["p", `CREATE PROCEDURE p(a int) ${body}`],
      ] as const) {
        assert.deepEqual(await failure(client, statement), {
          code: "42723",
          message: `function "${name}" already exists with same argument types`,
        });
      }
      // The kind cannot change: 42809, before anything else is compared.
      for (const statement of [
        `CREATE OR REPLACE FUNCTION p(a int) RETURNS int ${body}`,
        `CREATE OR REPLACE PROCEDURE f(a int) ${body}`,
      ]) {
        assert.deepEqual(await failure(client, statement), {
          code: "42809",
          message: "cannot change routine kind",
        });
      }
      assert.equal(
        await failure(client, `CREATE OR REPLACE PROCEDURE p(a int) ${body}`),
        undefined,
      );
      // A procedure is no function in a query, wherever the call stands, and the reverse in DROP.
      for (const sql of ["SELECT p(1)", "SELECT f(1) FROM (SELECT p(1)) s", "SELECT * FROM p(1)"]) {
        assert.deepEqual(await failure(client, sql), {
          code: "42809",
          message: "p(integer) is a procedure",
        });
      }
      for (const [sql, message] of [
        ["DROP FUNCTION p(int)", "p(integer) is not a function"],
        ["DROP FUNCTION IF EXISTS p(int)", "p(integer) is not a function"],
        ["DROP PROCEDURE f(int)", "f(integer) is not a procedure"],
      ] as const) {
        assert.deepEqual(await failure(client, sql), { code: "42809", message });
      }
    });
  });

  native("procedure arguments, options and bodies", async () => {
    await server.withDatabase(async (client) => {
      const run = (sql: string) => failure(client, `${sql} ${body}`);
      assert.equal(await run("CREATE PROCEDURE a1(OUT x int)"), undefined);
      // OUT arguments are not part of the signature: a1(OUT y text) is a1().
      assert.equal((await run("CREATE PROCEDURE a1(OUT y text)"))?.code, "42723");
      const refused: readonly (readonly [string, string])[] = [
        ["CREATE PROCEDURE b1() WINDOW", invalidAttribute],
        ["CREATE PROCEDURE b2() STRICT", invalidAttribute],
        ["CREATE PROCEDURE b3() IMMUTABLE", invalidAttribute],
        ["CREATE PROCEDURE b4() PARALLEL SAFE", invalidAttribute],
        ["CREATE PROCEDURE b5() COST 5", invalidAttribute],
        ["CREATE PROCEDURE b6() ROWS 5", invalidAttribute],
        ["CREATE PROCEDURE b7() LEAKPROOF", invalidAttribute],
        ["CREATE PROCEDURE b8() SUPPORT x", invalidAttribute],
        ["CREATE PROCEDURE c1(a int, a int)", repeated],
        ["CREATE PROCEDURE c2(OUT a int, OUT a int)", repeated],
        ["CREATE PROCEDURE c3(INOUT a int, a text)", repeated],
        [
          "CREATE PROCEDURE c4(a int, VARIADIC b int[], OUT c int)",
          "VARIADIC parameter must be the last parameter",
        ],
        [
          "CREATE PROCEDURE c5(VARIADIC a int[], INOUT b int)",
          "VARIADIC parameter must be the last input parameter",
        ],
        ["CREATE PROCEDURE c6(a int DEFAULT 1, OUT b int, c int)", afterDefault],
        ["CREATE PROCEDURE c7(a int, OUT b int, c int DEFAULT 1, OUT d int)", afterDefault],
        [
          "CREATE PROCEDURE c8(i int DEFAULT 1, j int)",
          "input parameters after one with a default value must also have defaults",
        ],
        [
          "CREATE PROCEDURE c9(OUT x int DEFAULT 1)",
          "only input parameters can have default values",
        ],
        ["CREATE PROCEDURE d1(VARIADIC x int)", "VARIADIC parameter must be an array"],
      ];
      for (const [sql, message] of refused) {
        assert.deepEqual(await run(sql), { code: "42P13", message }, sql);
      }
      for (const sql of [
        "CREATE PROCEDURE e1(a int, OUT a int)",
        "CREATE PROCEDURE e2(OUT a int, VARIADIC b int[])",
        "CREATE PROCEDURE e3(i int, OUT a int, j int DEFAULT 1)",
        "CREATE PROCEDURE e4(a int DEFAULT 1, INOUT b int DEFAULT 2)",
        "CREATE PROCEDURE e6(a int, VARIADIC b int[] DEFAULT NULL)",
      ]) {
        assert.equal(await run(sql), undefined, sql);
      }
      // A procedure has no RETURNS, and takes a RETURN body in SQL only.
      assert.equal((await run("CREATE PROCEDURE g1() RETURNS int"))?.code, "42601");
      assert.equal(await failure(client, "CREATE PROCEDURE g2() LANGUAGE sql RETURN 1"), undefined);
      assert.deepEqual(await failure(client, "CREATE PROCEDURE g3() LANGUAGE plpgsql RETURN 1"), {
        code: "42P13",
        message: "inline SQL function body only valid for language SQL",
      });
      // The pseudo-type rules of the result apply to the OUT arguments.
      assert.deepEqual(
        await failure(
          client,
          "CREATE PROCEDURE g4(OUT x anyelement) LANGUAGE plpgsql AS 'BEGIN END'",
        ),
        { code: "42P13", message: "cannot determine result data type" },
      );
    });
  });
};
