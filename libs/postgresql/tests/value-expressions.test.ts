// Value expressions (ADR 0057 Decision 2, PGE-06-1): database-qualified and whole-row references,
// subscripts on a subquery, field expansion, named and `VARIADIC` arguments, `TREAT`, implicit row
// constructors and multidimensional `ARRAY[…]`. Each is a typed node that prints canonically,
// replays, and lowers as `Opaque` where the data-flow model cannot compute it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DataFlow } from "@uncutsql/core";

import { dialect, expression, schema } from "../src/index.ts";
import type { Expression } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { lastFlow, verdict } from "./fit-verdict.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const full = document(expression);
const decode = (source: string): Expression => run(full.decode(source));
const encode = (value: Expression): string => run(full.encode(value));

const roundTrip = (source: string, expected = source) => {
  const value = decode(source);
  const rendered = encode(value);
  assert.equal(rendered, expected, source);
  assert.deepEqual(decode(rendered), value, source);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${source} survives JSON`);
  return value;
};

const failure = (source: string) => {
  const result = run(Effect.result(full.decode(source)));
  assert.ok(Result.isFailure(result), `${source} should be rejected`);
  return result.failure;
};

test("a database-qualified column is recorded as written", () => {
  assert.deepEqual(roundTrip("db.public.t.c"), {
    _tag: "ColumnReference",
    column: "c",
    database: "db",
    schema: "public",
    table: "t",
  });
  assert.match(failure("a.b.c.d.e").message, /at most database.schema.table.column/);
  const encoded = run(
    Effect.result(expression.encode({ _tag: "ColumnReference", column: "c", database: "db" })),
  );
  assert.ok(Result.isFailure(encoded));
});

test("a whole-row reference is an argument or a row element", () => {
  assert.deepEqual(roundTrip("count(t.*)"), {
    _tag: "FunctionCall",
    arguments: [{ _tag: "WholeRowReference", table: "t" }],
    name: "count",
  });
  roundTrip("f(s.t.*, 1)");
  roundTrip("ROW(t.*, 1)");
  roundTrip("(t.*, 1)");
  roundTrip("f(db.s.t.*)");
  // Elsewhere `t.*` is left to the query.
  assert.equal(failure("t.* + 1").committed, false);
});

test("subscripts and fields follow a subquery", () => {
  roundTrip("(SELECT ARRAY[1, 2])[1]");
  roundTrip("(SELECT c FROM t).f");
  roundTrip("(SELECT ARRAY[1, 2])[1:2]");
});

test("named, mixed and VARIADIC arguments are call arguments", () => {
  assert.deepEqual(roundTrip("f(a => 1, b => 2)").valueOf(), {
    _tag: "FunctionCall",
    arguments: [
      { _tag: "CallArgument", name: "a", value: { _tag: "NumericLiteral", value: "1" } },
      { _tag: "CallArgument", name: "b", value: { _tag: "NumericLiteral", value: "2" } },
    ],
    name: "f",
  });
  // `:=` is the old spelling of `=>`.
  roundTrip("f(a := 3)", "f(a => 3)");
  roundTrip("f(4, b => 5)");
  roundTrip("f(VARIADIC ARRAY[1, 2])");
  roundTrip("f(VARIADIC v => ARRAY[3])");
  roundTrip("f(1, VARIADIC a)");
  // A `=` is a comparison, not a name.
  assert.equal(decode("f(a = 1)")._tag, "FunctionCall");
  const bad = run(
    Effect.result(
      expression.encode({
        _tag: "FunctionCall",
        arguments: [{ _tag: "CallArgument", value: { _tag: "NumericLiteral", value: "1" } }],
        name: "f",
      }),
    ),
  );
  assert.ok(Result.isFailure(bad));
  roundTrip("f(x => 1, VARIADIC y => a)");
  roundTrip("f(1, x => 2)");
  // VARIADIC is last and never with DISTINCT or ALL; no positional argument follows a named one.
  for (const text of [
    "f(VARIADIC a, b)",
    "f(VARIADIC a, VARIADIC b)",
    "count(DISTINCT VARIADIC a)",
    "f(ALL VARIADIC a)",
    "f(a => 1, 2)",
  ]) {
    assert.ok(failure(text), text);
  }
  const variadic = { _tag: "CallArgument", value: { _tag: "NumericLiteral", value: "1" } } as const;
  const notLast = run(
    Effect.result(
      expression.encode({
        _tag: "FunctionCall",
        arguments: [
          { ...variadic, variadic: true },
          { _tag: "NumericLiteral", value: "2" },
        ],
        name: "f",
      }),
    ),
  );
  assert.ok(Result.isFailure(notLast));
});

test("TREAT is a typed node, and TREAT without AS is not a call", () => {
  assert.deepEqual(roundTrip("TREAT(i AS BIGINT)"), {
    _tag: "TreatExpression",
    expression: { _tag: "ColumnReference", column: "i" },
    type: { name: "bigint" },
  });
  roundTrip("treat(t AS text)", "TREAT(t AS TEXT)");
  // TREAT is a column-name key word in PostgreSQL: no function is called `treat`.
  assert.match(failure("treat(i)").message, /TREAT\(expression AS type\)/);
  assert.match(failure("treat(i, 1)").message, /TREAT\(expression AS type\)/);
});

test("implicit rows have at least two elements and take no indirection", () => {
  assert.deepEqual(roundTrip("(1, 'a')"), {
    _tag: "RowExpression",
    elements: [
      { _tag: "NumericLiteral", value: "1" },
      { _tag: "StringLiteral", value: "a" },
    ],
    implicit: true,
  });
  roundTrip("(1, 2)::pair");
  roundTrip("ROW(1, 2)");
  assert.equal(decode("(1)")._tag, "NumericLiteral");
  assert.match(failure("(t.*)").message, /t\.\* is read as an argument or a row element/);
  const one = run(
    Effect.result(
      expression.encode({
        _tag: "RowExpression",
        elements: [{ _tag: "NumericLiteral", value: "1" }],
        implicit: true,
      }),
    ),
  );
  assert.ok(Result.isFailure(one));
});

test("multidimensional ARRAY nests arrays that are all written [..]", () => {
  assert.deepEqual(roundTrip("ARRAY[[1, 2], [3, 4]]"), {
    _tag: "ArrayExpression",
    elements: [
      {
        _tag: "ArrayExpression",
        elements: [
          { _tag: "NumericLiteral", value: "1" },
          { _tag: "NumericLiteral", value: "2" },
        ],
        nested: true,
      },
      {
        _tag: "ArrayExpression",
        elements: [
          { _tag: "NumericLiteral", value: "3" },
          { _tag: "NumericLiteral", value: "4" },
        ],
        nested: true,
      },
    ],
  });
  roundTrip("ARRAY[[[1], [2]], [[3], [4]]]");
  roundTrip("ARRAY[ARRAY[1, 2], ARRAY[3, 4]]");
  // A bracketed array mixed with an expression is not PostgreSQL's grammar.
  failure("ARRAY[[1, 2], 3]");
  failure("ARRAY[1, [2]]");
});

const structure = `CREATE TYPE pair AS (a integer, b text);
CREATE TABLE t (id integer PRIMARY KEY, ia integer[], n integer, p pair);
CREATE FUNCTION g(x integer, y integer DEFAULT 0) RETURNS integer LANGUAGE sql RETURN x + y;
CREATE FUNCTION pairs() RETURNS pair LANGUAGE sql RETURN ROW(1, 'a')::pair;
`;

const diagnostics = (sql: string) => {
  const result = Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );
  return Result.isFailure(result)
    ? (
        result.failure as { diagnostics: readonly { code: string; message: string }[] }
      ).diagnostics.map(({ code, message }) => `${code}: ${message}`)
    : [];
};

test("the forms replay in a view, and an unresolvable call is still refused", () => {
  for (const select of [
    "g(x => 1, y => 2)",
    "g(y => 2, x => 1)",
    "g(1, y => 2)",
    "g(x := 3)",
    "count(t.*)",
    "to_json(ROW(t.*, 1))",
    "to_json((n, id))",
    "(p).a",
    "a(p)",
    "TREAT(n AS bigint)",
    "ARRAY[[1, 2], [3, 4]]",
    "(SELECT ARRAY[1, 2])[1]",
    "db.public.t.n",
  ]) {
    assert.deepEqual(
      diagnostics(`${structure}CREATE VIEW v AS SELECT ${select} AS x FROM t;`),
      [],
      select,
    );
  }
  assert.deepEqual(diagnostics(`${structure}CREATE VIEW v AS SELECT (p).* FROM t;`), []);
  assert.deepEqual(diagnostics(`${structure}CREATE VIEW v AS SELECT (pairs()).*;`), []);
  // `nosuch(n)` has no field of that name to select, and no function.
  assert.match(
    diagnostics(`${structure}CREATE VIEW v AS SELECT g(z => 1) AS x FROM t;`).join("\n"),
    /UndeclaredFunction|does not exist/,
  );
});

test("a(n) of a non-composite argument is not a field selection", () => {
  const pair = "CREATE TYPE pair AS (a integer, b text);\n";
  const refused = (sql: string) => diagnostics(`${pair}${sql}`).join("\n");
  assert.match(refused("CREATE TABLE t (n integer, CHECK (a(n) > 0));"), /UndeclaredFunction/);
  assert.match(
    refused("CREATE TABLE t (n integer); ALTER TABLE t ADD CHECK (a(n) > 0);"),
    /UndeclaredFunction/,
  );
  assert.match(
    refused("CREATE TABLE t (n integer); CREATE VIEW v AS SELECT 1 FROM t WHERE a(n) > 0;"),
    /UndeclaredFunction/,
  );
  // A select-list call is typed, and says what PostgreSQL says.
  assert.match(
    refused("CREATE TABLE t (n integer); CREATE VIEW v AS SELECT a(n) FROM t;"),
    /UndeclaredFunction: .*function a\(integer\) does not exist/,
  );
  assert.deepEqual(diagnostics(`${pair}CREATE TABLE t (n integer, p pair, CHECK (a(p) > 0));`), []);
  assert.deepEqual(
    diagnostics(
      `${pair}CREATE TABLE t (n integer); CREATE VIEW v AS SELECT 1 FROM t WHERE a(ROW(1, 'x')::pair) > 0;`,
    ),
    [],
  );
  assert.deepEqual(
    diagnostics(`${pair}CREATE TABLE t (n integer, CHECK (a(ROW(1, 'x')::pair) > 0));`),
    [],
  );
  assert.deepEqual(
    diagnostics(
      `${pair}CREATE TABLE t (n integer, p pair); CREATE VIEW v AS SELECT 1 FROM t WHERE a(p) > 0;`,
    ),
    [],
  );
});

test("field expansion is a select-list item only", () => {
  const sql = `${structure}CREATE VIEW v AS SELECT (p).* FROM t;`;
  const [view] = run(document(schema, trivia).decode(sql)).slice(-1) as readonly {
    query: { body: { columns: readonly { _tag: string }[] } };
  }[];
  assert.equal(view!.query.body.columns[0]!._tag, "FieldExpansion");
  const printed = run(document(schema, trivia).encode(run(document(schema, trivia).decode(sql))));
  assert.match(printed, /SELECT \(p\)\.\* FROM t/);
  // A function call without parentheses around it has no `.*`.
  assert.ok(
    Result.isFailure(
      Effect.runSync(
        Effect.result(dialect.parse(`${structure}CREATE VIEW v AS SELECT pairs().*;`)),
      ),
    ),
  );
  assert.ok(
    Result.isFailure(
      Effect.runSync(
        Effect.result(dialect.parse(`${structure}INSERT INTO t (id) VALUES (1) RETURNING (p).*;`)),
      ),
    ),
  );
});

const flow = (sql: string): DataFlow => lastFlow(`${structure}${sql};`);

test("a subscripted assignment is Opaque over the column and never proven to fit", () => {
  const statement = flow("UPDATE t SET ia[1] = 5 WHERE id = 1");
  const [assignment] = statement.assignments;
  assert.equal(assignment!.column, "ia");
  assert.equal(assignment!.value._tag, "Opaque");
  // An array column accepts any value its element type accepts: the write is a runtime error at
  // worst, never garbage, so the verdict is the column's and not a guess about the element.
  assert.deepEqual(statement.domains?.targets.find((item) => item.column === "ia")?.accepts, {
    nullable: true,
    values: "anything",
  });
  assert.equal(verdict(statement, "ia"), "Fits");
  // A read of an element is Opaque too, so a plain column never fits from it.
  const read = flow("UPDATE t SET n = ia[1] WHERE id = 1");
  assert.equal(read.assignments[0]!.value._tag, "Opaque");
  assert.equal(verdict(read, "n"), "MayNotFit");
  // The same for a field of a composite and for a multidimensional constructor.
  assert.equal(flow("UPDATE t SET n = (p).a").assignments[0]!.value._tag, "Opaque");
  assert.equal(
    flow("UPDATE t SET ia = ARRAY[[1, 2], [3, 4]]").assignments[0]!.value._tag,
    "Opaque",
  );
});
