// Lexical forms (ADR 0057 Decision 2.1, PGE-04-1): every form is accepted by PostgreSQL, decodes to
// the value the engine reads, and its canonical spelling reads back to that value; the refusals
// are the engine's. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { dialect, expression, query } from "../../src/index.ts";
import type { Expression } from "../../src/index.ts";
import { asLabelOnlyKeywords } from "../../src/lexer/keywords.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const decode = (sql: string) => Effect.runSync(Effect.result(document(expression).decode(sql)));
const encode = (value: Expression) => Effect.runSync(document(expression).encode(value));

/** Forms that PostgreSQL accepts, in the order of the lexical structure chapter. */
const accepted: readonly string[] = [
  "'a'\n'b'",
  "'a' -- note\n  -- more\n'b'",
  "E'a\\n'\n'b'",
  "'it''s'",
  "$$it's$$",
  "$tag$ $$ $tag$",
  "$é$x$é$",
  "U&'d\\0061t\\+000061'",
  "U&'d!0061t' UESCAPE '!'",
  "U&'d!!x' UESCAPE '!'",
  "U&'\\D83D\\DE00'",
  "U&'x' UESCAPE E'!'",
  "U&'x' UESCAPE $$!$$",
  "u&'a'\n'\\0062'",
  "B'101'",
  "x'1F'",
  "X'aF0'",
  "B''",
  "B'01'\n'10'",
  "X'1'\n-- c\n'F'",
  "0x1F",
  "0X80000000",
  "0xFFFFFFFFFFFFFFFF",
  "0o_1_755",
  "0b1_0",
  "1_000e1_0",
  "1_0.0_1e+1_0",
  "1.5_0",
  ".5_5",
];

/** Forms that PostgreSQL refuses, with its message. */
const refused: readonly (readonly [string, string])[] = [
  ["U&'\\D83D'", "invalid Unicode surrogate pair"],
  ["U&'\\0000'", "invalid Unicode escape value"],
  ["U&'\\00'", "invalid Unicode escape"],
  ["U&'x' UESCAPE 'ab'", "invalid Unicode escape character"],
  ["U&'x' UESCAPE '+'", "invalid Unicode escape character"],
  ["U&'x' UESCAPE 5", "UESCAPE must be followed by a simple string literal"],
  ["B'2'", '"2" is not a valid binary digit'],
  ["X'g'", '"g" is not a valid hexadecimal digit'],
  ["$$a", "unterminated dollar-quoted string"],
  ["'a' /* c */\n'b'", "syntax error"],
  ["'a' 'b'", "syntax error"],
  ["1_", "trailing junk after numeric literal"],
  ["0xg", "trailing junk after numeric literal"],
  ["0x", "invalid hexadecimal integer"],
  ["0b", "invalid binary integer"],
];

/** Typed constants `type 'string'` (PGE-04-2): qualified, modified, multi-word, interval fields. */
const typedConstants: readonly string[] = [
  "pg_catalog.int4 '1'",
  "int8 '9'",
  "numeric(5,2) '1.5'",
  "varchar(3) 'ab'",
  "timestamp with time zone '2026-01-01 00:00:00+00'",
  "timestamptz '2026-01-01 00:00:00+00'",
  "time(2) without time zone '01:02:03.456'",
  "bit varying '101'",
  "bit(3) '101'",
  "double precision '1.5'",
  "interval '1 day'",
  "interval '1' day",
  "interval '1-2' year to month",
  "interval '1 2:03:04.5678' day to second(2)",
  "interval(2) '1.234 s'",
  "interval '1.234' second(2)",
  "interval '1.5 hours' minute",
];

/** Bare label spellings: the engine accepts them, and so do we. */
const labels: readonly string[] = [
  "SELECT 1 abort",
  "SELECT 1 between",
  "SELECT 1 and, 2 in, 3 is, 4 like, 5 collate, 6 not, 7 or",
  "SELECT 1 select, 2 default",
  "SELECT 1 at, 2 analyze",
  'SELECT 1 u&"x"',
];

/** Key words the engine refuses as a bare label. */
const asLabelOnly: readonly string[] = ["array", "day", "from", "order", "over", "window"];

/** The diagnostics of replaying `sql`: code and message. */
const replayed = (sql: string): readonly string[] => {
  const result = Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );
  return Result.isSuccess(result)
    ? []
    : (
        result.failure as { diagnostics: readonly { code: string; message: string }[] }
      ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

/** What the engine's `error.code` and message say about a statement it refuses. */
const refusedWith = async (
  client: { query: (sql: string) => Promise<unknown> },
  sql: string,
  code: string,
  message: RegExp,
) =>
  assert.rejects(client.query(sql), (error: { code?: string; message: string }) => {
    assert.equal(error.code, code, sql);
    assert.match(error.message, message, sql);
    return true;
  });

export const lexicalFormsTests = (native: Native, server: NativeServer): void => {
  native("$n is accepted in function bodies and PREPARE and refused elsewhere", () =>
    server.withDatabase(async (client) => {
      const setup = "CREATE TABLE pt (a integer, b integer[]);";
      await client.query(setup);
      // Where the engine gives a parameter a value, we do too.
      for (const sql of [
        "PREPARE ex_p (int) AS SELECT $1 AS x",
        "PREPARE ex_p (int, text) AS SELECT $2 AS x WHERE $1 > 0",
        "PREPARE ex_p (int[]) AS SELECT $1[1] AS x",
        "PREPARE ex_p (point) AS SELECT ($1)[0] AS x",
        "PREPARE ex_p (int) AS INSERT INTO pt (a) VALUES ($1)",
        "PREPARE ex_p (int) AS UPDATE pt SET a = $1",
        "PREPARE ex_p (int) AS DELETE FROM pt WHERE a = $1",
        "PREPARE ex_p AS SELECT $1::int",
        "CREATE FUNCTION ex_fp(int) RETURNS int LANGUAGE sql RETURN $1",
      ]) {
        await client.query(sql);
        await client.query("DEALLOCATE ALL");
        assert.deepEqual(replayed(`${setup} ${sql};`), [], sql);
      }
      await client.query(
        "CREATE FUNCTION ex_fq(int, OUT int, int) RETURNS int LANGUAGE sql RETURN $2",
      );
      assert.deepEqual(
        replayed("CREATE FUNCTION ex_fq(int, OUT int, int) RETURNS int LANGUAGE sql RETURN $2;"),
        [],
      );
      // Elsewhere, or past the last parameter, PostgreSQL has no such parameter (42P02).
      for (const sql of [
        "SELECT $1",
        "CREATE TABLE ex_d (a integer DEFAULT $1)",
        "CREATE VIEW ex_v AS SELECT $1 AS x",
        "INSERT INTO pt (a) VALUES ($1)",
        "CREATE FUNCTION ex_fr(int) RETURNS int LANGUAGE sql RETURN $2",
        "CREATE FUNCTION ex_fs(int DEFAULT $1) RETURNS int LANGUAGE sql RETURN 1",
      ]) {
        await refusedWith(client, sql, "42P02", /there is no parameter \$[12]/);
        const found = replayed(`${setup} ${sql};`);
        assert.equal(found.length, 1, sql);
        assert.match(found[0]!, /^IncompatibleChange: .*there is no parameter \$[12]$/, sql);
      }
    }),
  );

  native("subscripts and field selection are refused as the engine refuses them", () =>
    server.withDatabase(async (client) => {
      await client.query("CREATE TYPE ex_pair AS (x integer, y text)");
      await client.query(
        "CREATE TABLE ex_sp (p ex_pair, n integer, t text, ia integer[], pt point)",
      );
      await client.query("INSERT INTO ex_sp VALUES (ROW(1, 'a'), 1, 'a', '{1,2}', point(1, 2))");
      const setup =
        "CREATE TYPE ex_pair AS (x integer, y text); CREATE TABLE ex_sp (p ex_pair, n integer, t text, ia integer[], pt point);";
      for (const [column, type] of [
        ["n", "integer"],
        ["t", "text"],
      ] as const) {
        await refusedWith(
          client,
          `SELECT ${column}[1] FROM ex_sp`,
          "42804",
          new RegExp(`cannot subscript type ${type} because it does not support subscripting`),
        );
        assert.deepEqual(
          replayed(`${setup} CREATE TABLE ex_r AS SELECT ${column}[1] AS v FROM ex_sp;`),
          [
            `IncompatibleChange: CREATE TABLE public.ex_r AS cannot subscript type ${type} because it does not support subscripting`,
          ],
        );
      }
      await refusedWith(
        client,
        "SELECT (p).z FROM ex_sp",
        "42703",
        /column "z" not found in data type ex_pair/,
      );
      assert.deepEqual(replayed(`${setup} CREATE TABLE ex_r AS SELECT (p).z AS v FROM ex_sp;`), [
        'UndeclaredColumn: CREATE TABLE public.ex_r AS column "z" not found in data type ex_pair',
      ]);
      // What the engine accepts is accepted here and typed as it types it.
      for (const [sql, type] of [
        ["ia[1]", "integer"],
        ["ia[1:2]", "integer[]"],
        ["pt[0]", "double precision"],
        ["(p).y", "text"],
      ] as const) {
        const { rows } = await client.query<{ ty: string }>(
          `SELECT pg_typeof(${sql})::text AS ty FROM ex_sp`,
        );
        assert.equal(rows[0]?.ty, type, sql);
        assert.deepEqual(
          replayed(`${setup} CREATE TABLE ex_r AS SELECT ${sql} AS v FROM ex_sp;`),
          [],
          sql,
        );
      }
      // A plain subscript in a sliced chain reads as [1:n]: both spellings select the same elements.
      const { rows: slices } = await client.query<{ a: string; b: string }>(
        "SELECT ((ARRAY[[1,2],[3,4]])[1:2][2])::text AS a, ((ARRAY[[1,2],[3,4]])[1:2][1:2])::text AS b",
      );
      assert.equal(slices[0]?.a, slices[0]?.b);
    }),
  );

  native(
    "calls, operators, casts and RETURN bodies with no match are refused as the engine refuses them",
    () =>
      server.withDatabase(async (client) => {
        const setup = `CREATE TABLE ex_t (i integer, t text);
        CREATE FUNCTION ex_amb(a numeric, b double precision) RETURNS integer LANGUAGE sql RETURN 1;
        CREATE FUNCTION ex_amb(a double precision, b numeric) RETURNS text LANGUAGE sql RETURN 'x';`;
        await client.query(setup);
        for (const [select, state, message, found] of [
          [
            "abs(t)",
            "42883",
            /function abs\(text\) does not exist/,
            /^UndeclaredFunction: CREATE VIEW public\.ex_v function abs\(text\) does not exist\. No function matches the given name and argument types\. You might need to add explicit type casts\.$/,
          ],
          [
            "i + t",
            "42883",
            /operator does not exist: integer \+ text/,
            /^UndeclaredFunction: CREATE VIEW public\.ex_v operator does not exist: integer \+ text\. No operator matches the given name and argument types\. You might need to add explicit type casts\.$/,
          ],
          [
            "ex_amb(i, i)",
            "42725",
            /function ex_amb\(integer, integer\) is not unique/,
            /^AmbiguousFunctionCall: CREATE VIEW public\.ex_v function ex_amb\(integer, integer\) is not unique\. Could not choose a best candidate function\. You might need to add explicit type casts\.$/,
          ],
          [
            "i::point",
            "42846",
            /cannot cast type integer to point/,
            /^IncompatibleChange: CREATE VIEW public\.ex_v cannot cast type integer to point$/,
          ],
        ] as const) {
          await refusedWith(client, `SELECT ${select} FROM ex_t`, state, message);
          const sql = `${setup} CREATE VIEW ex_v AS SELECT ${select} AS x FROM ex_t;`;
          const reported = replayed(sql);
          assert.equal(reported.length, 1, sql);
          assert.match(reported[0]!, found, sql);
        }
        // A string literal and an explicit cast through the input and output functions are accepted.
        for (const select of ["abs('1')", "t::integer", "i::text", "i + '1'", "i::boolean"]) {
          await client.query(`SELECT ${select} FROM ex_t`);
          assert.deepEqual(
            replayed(`${setup} CREATE VIEW ex_v AS SELECT ${select} AS x FROM ex_t;`),
            [],
            select,
          );
        }
        // CHECK, default and generated expressions are refused by the same rules.
        for (const [element, state, message, found] of [
          [
            "CHECK (abs(t) > 0)",
            "42883",
            /function abs\(text\) does not exist/,
            /^UndeclaredFunction: a CHECK constraint of table public\.ex_c: function abs\(text\) does not exist\. No function matches/,
          ],
          [
            "CHECK ((i + t) > 0)",
            "42883",
            /operator does not exist: integer \+ text/,
            /^UndeclaredFunction: a CHECK constraint of table public\.ex_c: operator does not exist: integer \+ text\. No operator matches/,
          ],
          [
            "CHECK (i::point IS NULL)",
            "42846",
            /cannot cast type integer to point/,
            /^IncompatibleChange: a CHECK constraint of table public\.ex_c: cannot cast type integer to point$/,
          ],
          [
            "d integer DEFAULT 1 + 'a'::text",
            "42883",
            /operator does not exist: integer \+ text/,
            /^UndeclaredFunction: the default of column d: operator does not exist: integer \+ text\. No operator matches/,
          ],
          [
            "g integer GENERATED ALWAYS AS (abs(t)) STORED",
            "42883",
            /function abs\(text\) does not exist/,
            /^UndeclaredFunction: the generated expression of column g: function abs\(text\) does not exist\. No function matches/,
          ],
        ] as const) {
          const sql = `CREATE TABLE ex_c (i integer, t text, ${element})`;
          await refusedWith(client, sql, state, message);
          const reported = replayed(`${sql};`);
          assert.equal(reported.length, 1, sql);
          assert.match(reported[0]!, found, sql);
        }
        for (const [at, element] of [
          "CHECK (abs(i) > 0)",
          "g integer GENERATED ALWAYS AS (abs(i)) STORED",
        ].entries()) {
          const sql = `CREATE TABLE ex_ok_c${at} (i integer, t text, ${element})`;
          await client.query(sql);
          assert.deepEqual(replayed(`${sql};`), [], sql);
        }
        // A RETURN body needs an assignment cast to the declared type; a bare literal is text there.
        await refusedWith(
          client,
          "CREATE FUNCTION ex_rl() RETURNS integer LANGUAGE sql RETURN '1'",
          "42P13",
          /return type mismatch in function declared to return integer/,
        );
        assert.deepEqual(
          replayed("CREATE FUNCTION ex_rl() RETURNS integer LANGUAGE sql RETURN '1';"),
          [
            "IncompatibleChange: Function public.ex_rl: return type mismatch in function declared to return integer. Actual return type is text.",
          ],
        );
        await refusedWith(
          client,
          "CREATE FUNCTION ex_r(t text) RETURNS integer LANGUAGE sql RETURN t",
          "42P13",
          /return type mismatch in function declared to return integer/,
        );
        assert.deepEqual(
          replayed("CREATE FUNCTION ex_r(t text) RETURNS integer LANGUAGE sql RETURN t;"),
          [
            "IncompatibleChange: Function public.ex_r: return type mismatch in function declared to return integer. Actual return type is text.",
          ],
        );
        for (const [at, body] of ["i", "i::text"].entries()) {
          const sql = `CREATE FUNCTION ex_ok${at}(i integer) RETURNS ${body === "i::text" ? "text" : "bigint"} LANGUAGE sql RETURN ${body}`;
          await client.query(sql).catch((error: Error) => assert.fail(`${sql}: ${error.message}`));
          assert.deepEqual(replayed(`${sql};`), [], sql);
        }
      }),
  );

  native("lexical forms decode to the value the engine reads", () =>
    server.withDatabase(async (client) => {
      for (const sql of accepted) {
        const found = decode(sql);
        assert.ok(Result.isSuccess(found), sql);
        const value = found.success;
        const spelled = encode(value);
        const read = async (text: string) => {
          const { rows } = await client.query<{ t: string; ty: string }>(
            `SELECT (${text})::text AS t, pg_typeof(${text})::text AS ty`,
          );
          return rows[0]!;
        };
        const engine = await read(sql);
        const canonical = await read(spelled);
        assert.deepEqual(canonical, engine, `${sql} is written ${spelled}`);
        if (value._tag === "StringLiteral") {
          assert.equal(value.value, engine.t, sql);
        } else if (value._tag === "BitStringLiteral") {
          assert.equal(value.value, engine.t, sql);
          assert.equal(engine.ty, "bit", sql);
        } else {
          assert.equal(value._tag, "NumericLiteral", sql);
          assert.equal(Number(value.value), Number(engine.t), sql);
        }
      }
    }),
  );

  native("typed constants have the type and value of their canonical spelling", () =>
    server.withDatabase(async (client) => {
      for (const sql of typedConstants) {
        const found = decode(sql);
        assert.ok(Result.isSuccess(found), sql);
        assert.equal(found.success._tag, "TypedLiteral", sql);
        const spelled = encode(found.success);
        const read = async (text: string) => {
          const { rows } = await client.query<{ t: string; ty: string }>(
            `SELECT (${text})::text AS t, pg_typeof(${text})::text AS ty`,
          );
          return rows[0]!;
        };
        assert.deepEqual(await read(spelled), await read(sql), `${sql} is written ${spelled}`);
      }
      for (const sql of ["interval day '1'", "interval(2) '1' day"]) {
        await assert.rejects(client.query(`SELECT ${sql}`), /syntax error/, sql);
        assert.ok(Result.isFailure(decode(sql)), sql);
      }
    }),
  );

  native("lexical forms that PostgreSQL refuses are refused with its message", () =>
    server.withDatabase(async (client) => {
      for (const [sql, message] of refused) {
        await assert.rejects(client.query(`SELECT ${sql}`), new RegExp(message), sql);
        const found = decode(sql);
        assert.ok(Result.isFailure(found), sql);
      }
    }),
  );

  native("bare column labels are the BARE_LABEL key words of kwlist.h", () =>
    server.withDatabase(async (client) => {
      for (const sql of labels) {
        await client.query(sql);
        const found = Effect.runSync(Effect.result(document(query).decode(sql)));
        assert.ok(Result.isSuccess(found), sql);
      }
      for (const word of asLabelOnly) {
        await assert.rejects(client.query(`SELECT 1 ${word}`), /syntax error/, word);
        const found = Effect.runSync(Effect.result(document(query).decode(`SELECT 1 ${word}`)));
        assert.ok(Result.isFailure(found), word);
      }
      // The set is the engine's.
      const { rows } = await client.query<{ words: string }>(
        "SELECT string_agg(word, ' ' ORDER BY word) AS words FROM pg_get_keywords() WHERE NOT barelabel",
      );
      assert.equal(asLabelOnlyKeywords.join(" "), rows[0]!.words);
    }),
  );
};
