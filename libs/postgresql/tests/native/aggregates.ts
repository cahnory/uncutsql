// CREATE [OR REPLACE] AGGREGATE on PostgreSQL 18.7 (ADR 0061 Decision 9.1, PGO-07-1): the
// `pg_aggregate` and `pg_proc` rows, the defaults PostgreSQL stores, and the refusals of
// `DefineAggregate` and `AggregateCreate` that `model/aggregates.ts` mirrors. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import type pg from "pg";

import { refusals as replayRefusals } from "./aggregate-window-calls.ts";
import type { Native } from "./expand-contract.ts";
import { failure } from "./function-options.ts";
import type { NativeServer } from "./server.ts";

const row = async (client: pg.Client, name: string) =>
  (
    await client.query(
      `SELECT p.proargtypes::text AS args, p.prorettype::regtype::text AS ret, p.proargmodes::text AS modes,
              p.provolatile, p.proparallel, p.proisstrict, p.procost, p.prorows,
              a.aggkind, a.aggnumdirectargs, a.aggfinalmodify, a.aggmfinalmodify,
              a.aggfinalextra, a.aggmfinalextra, a.aggtransspace, a.aggmtransspace,
              a.aggsortop::regoperator::text AS sortop, a.aggtranstype::regtype::text AS stype,
              a.aggmtranstype::regtype::text AS mstype, a.agginitval, a.aggminitval,
              a.aggfinalfn::text AS finalfn, a.aggtransfn::text AS sfunc
         FROM pg_aggregate a JOIN pg_proc p ON p.oid = a.aggfnoid WHERE p.proname = $1`,
      [name],
    )
  ).rows[0] as Record<string, unknown>;

const refusals: readonly (readonly [string, string, string])[] = [
  ["(int) (SFUNC = int4pl)", "42P13", "aggregate stype must be specified"],
  ["(int) (STYPE = int)", "42P13", "aggregate sfunc must be specified"],
  [
    "(int) (SFUNC = nosuch, STYPE = int)",
    "42883",
    "function nosuch(integer, integer) does not exist",
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = text)",
    "42883",
    "function int4pl(text, integer) does not exist",
  ],
  [
    "(int) (SFUNC = int4eq, STYPE = int)",
    "42804",
    "return type of transition function int4eq is not integer",
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, INITCOND = 'x')",
    "22P02",
    'invalid input syntax for type integer: "x"',
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, MSTYPE = int)",
    "42P13",
    "aggregate msfunc must be specified when mstype is specified",
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, MSFUNC = int4pl)",
    "42P13",
    "aggregate msfunc must not be specified without mstype",
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, MINITCOND = '1')",
    "42P13",
    "aggregate minitcond must not be specified without mstype",
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, FINALFUNC_MODIFY = bogus)",
    "42601",
    'parameter "finalfunc_modify" must be READ_ONLY, SHAREABLE, or READ_WRITE',
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, PARALLEL = bogus)",
    "42601",
    'parameter "parallel" must be SAFE, RESTRICTED, or UNSAFE',
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, HYPOTHETICAL)",
    "42P13",
    "only ordered-set aggregates can be hypothetical",
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, SORTOP = ===)",
    "42883",
    "operator does not exist: integer === integer",
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, COMBINEFUNC = int8pl)",
    "42804",
    "function int8pl(bigint, bigint) requires run-time type coercion",
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, COMBINEFUNC = int4eq)",
    "42804",
    "return type of combine function int4eq is not integer",
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, SERIALFUNC = int4pl)",
    "42P13",
    "must specify both or neither of serialization and deserialization functions",
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, SERIALFUNC = int4send, DESERIALFUNC = int4recv)",
    "42P13",
    "serialization functions may be specified only when the aggregate transition data type is internal",
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, FINALFUNC = int4pl)",
    "42883",
    "function int4pl(integer) does not exist",
  ],
  [
    "(int) (SFUNC = int4pl, STYPE = int, SSPACE = 4294967296)",
    "42601",
    "sspace requires an integer value",
  ],
  ["(OUT int) (SFUNC = int4pl, STYPE = int)", "0A000", "aggregates cannot have output arguments"],
  [
    "(a int, a int) (SFUNC = int4pl, STYPE = int)",
    "42P13",
    'parameter name "a" used more than once',
  ],
  [
    "(int, int) (SFUNC = int4pl, STYPE = int)",
    "42883",
    "function int4pl(integer, integer, integer) does not exist",
  ],
  [
    "(int8) (SFUNC = int8_avg_accum, STYPE = internal)",
    "42P13",
    'unsafe use of pseudo-type "internal"',
  ],
  [
    "(anyelement) (SFUNC = array_append, STYPE = anycompatiblearray)",
    "42P13",
    "cannot determine transition data type",
  ],
  [
    "(int ORDER BY int) (SFUNC = int4pl, STYPE = int, SORTOP = >)",
    "42P13",
    "sort operator can only be specified for single-argument aggregates",
  ],
  [
    "(ORDER BY int) (SFUNC = ordered_set_transition, STYPE = internal, HYPOTHETICAL)",
    "42P13",
    "a hypothetical-set aggregate must have direct arguments matching its aggregated arguments",
  ],
  [
    '(VARIADIC "any" ORDER BY int) (SFUNC = ordered_set_transition_multi, STYPE = internal, FINALFUNC = rank_final, FINALFUNC_EXTRA)',
    "0A000",
    "an ordered-set aggregate with a VARIADIC direct argument must have one VARIADIC aggregated argument of the same data type",
  ],
  ["(int) (SFUNC = nosuch.int4pl, STYPE = int)", "3F000", 'schema "nosuch" does not exist'],
  ["(BASETYPE = int, STYPE = int)", "42P13", "aggregate sfunc must be specified"],
  ["(SFUNC = int4pl, STYPE = int)", "42P13", "aggregate input type must be specified"],
];

export const aggregateTests = (native: Native, server: NativeServer): void => {
  native("CREATE AGGREGATE refusals", async () => {
    await server.withDatabase(async (client) => {
      for (const [at, [definition, code, message]] of refusals.entries()) {
        const found = await failure(client, `CREATE AGGREGATE a${at} ${definition}`);
        assert.deepEqual(found, { code, message }, definition);
      }
    });
  });

  native("aggregates share the name space of functions", async () => {
    await server.withDatabase(async (client) => {
      await client.query("CREATE AGGREGATE a(int) (SFUNC = int4pl, STYPE = int)");
      assert.deepEqual(
        await failure(client, "CREATE AGGREGATE a(int) (SFUNC = int4pl, STYPE = int)"),
        {
          code: "42723",
          message: 'function "a" already exists with same argument types',
        },
      );
      assert.deepEqual(
        await failure(client, "CREATE FUNCTION a(int) RETURNS int LANGUAGE sql AS 'SELECT 1'"),
        { code: "42723", message: 'function "a" already exists with same argument types' },
      );
      await client.query("CREATE FUNCTION f(int) RETURNS int LANGUAGE sql AS 'SELECT 1'");
      assert.deepEqual(
        await failure(client, "CREATE OR REPLACE AGGREGATE f(int) (SFUNC = int4pl, STYPE = int)"),
        { code: "42809", message: "cannot change routine kind" },
      );
      assert.deepEqual(
        await failure(
          client,
          "CREATE OR REPLACE FUNCTION a(int) RETURNS int LANGUAGE sql AS 'SELECT 1'",
        ),
        { code: "42809", message: "cannot change routine kind" },
      );
      assert.equal(
        await failure(
          client,
          "CREATE OR REPLACE AGGREGATE a(int) (SFUNC = int4larger, STYPE = int)",
        ),
        undefined,
      );
      assert.equal((await row(client, "a"))["sfunc"], "int4larger");
    });
  });

  native("pg_aggregate and pg_proc rows of an aggregate", async () => {
    await server.withDatabase(async (client) => {
      await client.query("CREATE AGGREGATE plain(int) (SFUNC = int4pl, STYPE = int)");
      const plain = await row(client, "plain");
      // Defaults are absent as pg_aggregate stores them.
      assert.deepEqual(
        { ...plain },
        {
          aggfinalextra: false,
          aggfinalmodify: "r",
          agginitval: null,
          aggkind: "n",
          aggmfinalextra: false,
          aggmfinalmodify: "r",
          aggminitval: null,
          aggmtransspace: 0,
          aggnumdirectargs: 0,
          aggtransspace: 0,
          args: "23",
          finalfn: "-",
          modes: null,
          mstype: "-",
          procost: 1,
          proisstrict: false,
          proparallel: "u",
          prorows: 0,
          provolatile: "i",
          ret: "integer",
          sfunc: "int4pl",
          sortop: "0",
          stype: "integer",
        },
      );
      await client.query(
        "CREATE AGGREGATE star(*) (SFUNC = int8inc, STYPE = int8, INITCOND = '0')",
      );
      assert.equal((await row(client, "star"))["args"], "");
      await client.query(
        "CREATE AGGREGATE oldany(BASETYPE = ANY, SFUNC = int8inc, STYPE = int8, INITCOND = '0')",
      );
      assert.equal((await row(client, "oldany"))["args"], "");
      await client.query(
        "CREATE AGGREGATE oldint(BASETYPE = int, SFUNC = int4pl, STYPE = int, SORTOP = >)",
      );
      assert.equal((await row(client, "oldint"))["args"], "23");
      assert.equal((await row(client, "oldint"))["sortop"], ">(integer,integer)");
      // An ordered-set aggregate: modify defaults to READ_WRITE, direct then aggregated arguments.
      await client.query(
        "CREATE AGGREGATE ord(float8 ORDER BY anyelement) (SFUNC = ordered_set_transition, STYPE = internal, FINALFUNC = percentile_disc_final, FINALFUNC_EXTRA)",
      );
      const ord = await row(client, "ord");
      assert.equal(ord["aggkind"], "o");
      assert.equal(ord["aggnumdirectargs"], 1);
      assert.equal(ord["aggfinalmodify"], "w");
      assert.equal(ord["aggmfinalmodify"], "w");
      assert.equal(ord["args"], "701 2283");
      assert.equal(ord["ret"], "anyelement");
      // VARIADIC "any" on both sides is one argument.
      await client.query(
        'CREATE AGGREGATE hyp(VARIADIC "any" ORDER BY VARIADIC "any") (SFUNC = ordered_set_transition_multi, STYPE = internal, FINALFUNC = rank_final, FINALFUNC_EXTRA, HYPOTHETICAL, PARALLEL = SAFE)',
      );
      const hyp = await row(client, "hyp");
      assert.equal(hyp["aggkind"], "h");
      assert.equal(hyp["aggnumdirectargs"], 1);
      assert.equal(hyp["args"], "2276");
      assert.equal(hyp["modes"], "{v}");
      assert.equal(hyp["proparallel"], "s");
      assert.equal(hyp["ret"], "bigint");
      // The moving-aggregate options.
      await client.query(
        "CREATE AGGREGATE mov(int) (SFUNC = int4larger, STYPE = int, INITCOND = '1', MSFUNC = int4pl, MINVFUNC = int4mi, MSTYPE = int, MINITCOND = '2', MSSPACE = 8, MFINALFUNC_EXTRA, MFINALFUNC_MODIFY = SHAREABLE, FINALFUNC_MODIFY = READ_WRITE, SSPACE = -1)",
      );
      const mov = await row(client, "mov");
      assert.deepEqual(
        [
          mov["aggmfinalmodify"],
          mov["aggfinalmodify"],
          mov["aggmtransspace"],
          mov["aggtransspace"],
          mov["agginitval"],
          mov["aggminitval"],
          mov["aggmfinalextra"],
        ],
        ["s", "w", 8, -1, "1", "2", true],
      );
      // The result is the final function's, else the state type.
      await client.query(
        "CREATE AGGREGATE fin(int) (SFUNC = int4pl, STYPE = int, FINALFUNC = int4abs)",
      );
      assert.equal((await row(client, "fin"))["finalfn"], "int4abs");
      await client.query(
        "CREATE AGGREGATE arr(int) (SFUNC = array_append, STYPE = int[], INITCOND = '{}')",
      );
      assert.equal((await row(client, "arr"))["ret"], "integer[]");
    });
  });

  native("a declared support function", async () => {
    await server.withDatabase(async (client) => {
      await client.query(
        "CREATE FUNCTION s(a int, b int) RETURNS int STRICT LANGUAGE sql AS 'SELECT $1 + $2'",
      );
      await client.query("CREATE AGGREGATE d(int) (SFUNC = s, STYPE = int)");
      // Dropping a support function needs CASCADE: the aggregate depends on it.
      assert.equal((await failure(client, "DROP FUNCTION s(int, int)"))?.code, "2BP01");
      await client.query(
        "CREATE FUNCTION t(a text, b int) RETURNS text STRICT LANGUAGE sql AS 'SELECT $1'",
      );
      assert.deepEqual(await failure(client, "CREATE AGGREGATE e(int) (SFUNC = t, STYPE = text)"), {
        code: "42P13",
        message:
          "must not omit initial value when transition function is strict and transition type is not compatible with input type",
      });
      assert.equal(
        await failure(client, "CREATE AGGREGATE e(int) (SFUNC = t, STYPE = text, INITCOND = '')"),
        undefined,
      );
    });
  });

  native("calls of declared aggregates are refused as PostgreSQL refuses them", async () => {
    const setup = `CREATE TABLE t (i integer, j integer);
      CREATE FUNCTION add3(integer, integer, integer) RETURNS integer LANGUAGE sql AS 'SELECT $1 + $2 + $3';
      CREATE AGGREGATE two(integer, integer) (SFUNC = add3, STYPE = integer);
      CREATE AGGREGATE plain(integer) (SFUNC = int4pl, STYPE = integer);
      CREATE AGGREGATE omode(ORDER BY anyelement) (SFUNC = ordered_set_transition, STYPE = internal, FINALFUNC = mode_final, FINALFUNC_EXTRA);`;
    const calls: readonly (readonly [string, string])[] = [
      ["SELECT i FROM t WHERE plain(i) > 0", "aggregate functions are not allowed in WHERE"],
      ["SELECT plain(plain(i)) FROM t", "aggregate function calls cannot be nested"],
      [
        "SELECT two(i) WITHIN GROUP (ORDER BY j) FROM t",
        "two is not an ordered-set aggregate, so it cannot have WITHIN GROUP",
      ],
      [
        "CREATE VIEW v AS SELECT plain(i) WITHIN GROUP (ORDER BY j) FROM t",
        "function plain(integer, integer) does not exist",
      ],
      ["SELECT omode(i) FROM t", "WITHIN GROUP is required for ordered-set aggregate omode"],
      [
        "SELECT omode() WITHIN GROUP (ORDER BY i DESC) FILTER (WHERE i > 0) OVER () FROM t",
        "OVER is not supported for ordered-set aggregate omode",
      ],
      [
        "SELECT plain(DISTINCT i) OVER () FROM t",
        "DISTINCT is not implemented for window functions",
      ],
    ];
    await server.withDatabase(async (client) => {
      await client.query(setup);
      const wrong: string[] = [];
      for (const [sql, message] of calls) {
        const error = await client.query(sql).then(
          () => ({ code: "", message: "accepted" }),
          (found: { code: string; message: string }) => found,
        );
        const ours = replayRefusals(`${setup} ${sql};`);
        // An unresolved call is `UndeclaredFunction` (42883) with the model's own message.
        const same =
          ours.includes(message) ||
          (error.code === "42883" && ours.startsWith("UndeclaredFunction"));
        if (error.message !== message || !same) {
          wrong.push(`${sql} | engine ${error.code}: ${error.message} | replay: ${ours}`);
        }
      }
      assert.deepEqual(wrong, []);
    });
  });
};
