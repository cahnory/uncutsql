// The `DO` and `CALL` statements of `do-call.test.ts`, which `native/do-call.ts` runs on
// PostgreSQL too.

export const setup = `CREATE SCHEMA app;
CREATE TABLE t (a integer);
CREATE PROCEDURE noargs() LANGUAGE plpgsql AS $$ BEGIN END $$;
CREATE PROCEDURE p(a integer, b integer DEFAULT 2) LANGUAGE plpgsql AS $$ BEGIN END $$;
CREATE PROCEDURE o(a integer, OUT b integer) LANGUAGE plpgsql AS $$ BEGIN END $$;
CREATE PROCEDURE v(VARIADIC a integer[]) LANGUAGE plpgsql AS $$ BEGIN END $$;
CREATE PROCEDURE app.there(a integer) LANGUAGE plpgsql AS $$ BEGIN END $$;
CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a';\n`;

export const acceptedCalls: readonly string[] = [
  "DO $$ BEGIN DELETE FROM t; END $$",
  "DO LANGUAGE plpgsql $$ BEGIN END $$",
  "CALL noargs()",
  "CALL public.p(1)",
  "CALL p(1, 3)",
  "CALL p(b => 3, a => 1)",
  "CALL p(1, b := 3)",
  "CALL o(1, NULL)",
  "CALL o(a => 1, b => NULL)",
  "CALL v(1, 2, 3)",
  "CALL v(VARIADIC ARRAY[1, 2])",
  "CALL p(f(1))",
  "CALL app.there(1)",
  "SET search_path = app, public;\nCALL there(1)",
];

interface Refused {
  readonly code: string;
  /** PostgreSQL's message, where replay words it otherwise. */
  readonly engine?: string;
  /** A part of replay's message, and of PostgreSQL's when `engine` is absent. */
  readonly message: string;
  readonly sql: string;
  readonly sqlState: string;
}

const missing = (sql: string): Refused => ({
  code: "UndeclaredFunction",
  engine: "does not exist",
  message: "does not exist",
  sql,
  sqlState: "42883",
});

const argument = (sql: string, message: string, sqlState: string): Refused => ({
  code: "IncompatibleChange",
  message,
  sql,
  sqlState,
});

export const refusedCalls: readonly Refused[] = [
  {
    code: "UndeclaredLanguage",
    message: 'language "nolang" does not exist',
    sql: "DO LANGUAGE nolang $$ $$",
    sqlState: "42704",
  },
  argument(
    "DO LANGUAGE sql $$ SELECT 1 $$",
    'language "sql" does not support inline code execution',
    "0A000",
  ),
  argument(
    "DO LANGUAGE internal $$ $$",
    'language "internal" does not support inline code execution',
    "0A000",
  ),
  argument(
    "CREATE LANGUAGE bare HANDLER plpgsql_call_handler;\nDO LANGUAGE bare $$ $$",
    'language "bare" does not support inline code execution',
    "0A000",
  ),
  {
    code: "UndeclaredLanguage",
    message: 'language "plpgsql" does not exist',
    sql: "DROP EXTENSION plpgsql CASCADE;\nDO $$ $$",
    sqlState: "42704",
  },
  missing("CALL nothing()"),
  missing("CALL p()"),
  missing("CALL p(1, 2, 3)"),
  missing("CALL p(c => 1)"),
  missing("CALL o(1)"),
  missing("CALL there(1)"),
  {
    code: "WrongObjectKind",
    message: "is not a procedure",
    sql: "CALL f(1)",
    sqlState: "42809",
  },
  {
    code: "WrongObjectKind",
    message: "is not a procedure",
    sql: "CALL abs(1)",
    sqlState: "42809",
  },
  {
    code: "WrongObjectKind",
    message: "is not a procedure",
    sql: "CALL sum(1)",
    sqlState: "42809",
  },
  argument("CALL p(a)", 'column "a" does not exist', "42703"),
  argument("CALL p((SELECT 1))", "cannot use subquery in CALL argument", "0A000"),
  argument("CALL p(sum(1))", "aggregate functions are not allowed in CALL arguments", "42803"),
  argument("CALL p(rank() OVER ())", "window functions are not allowed in CALL arguments", "42P20"),
  argument(
    "CALL p(generate_series(1, 2))",
    "set-returning functions are not allowed in CALL arguments",
    "0A000",
  ),
  argument("CALL p(a => 1, a => 2)", 'argument name "a" used more than once', "42601"),
];
