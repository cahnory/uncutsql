import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  document,
  EncodeError,
  literal,
  make,
  ParseError,
  prefixed,
  transform,
} from "@uncutsql/codec";
import type { Codec, Value } from "@uncutsql/codec";

import {
  createTableStatement,
  expression,
  grammar,
  primaryMember,
  queryGrammar,
  schema,
  sqlExpression,
  sqliteGrammar,
  stringValue,
} from "../src/index.ts";
import type {
  BetweenExpression,
  BinaryExpression,
  BindParameter,
  BlobLiteral,
  CaseExpression,
  CastExpression,
  CollateExpression,
  ColumnReference,
  ExistsExpression,
  Expression,
  FunctionCall,
  InExpression,
  InQueryExpression,
  InTableExpression,
  KeywordLiteral,
  NullLiteral,
  NullTestExpression,
  NumericLiteral,
  PatternExpression,
  Query,
  RaiseIgnoreExpression,
  RaiseMessageExpression,
  ResultColumn,
  RowValueExpression,
  SqliteGrammar,
  SqliteLexicon,
  StringLiteral,
  SubqueryExpression,
  UnaryExpression,
} from "../src/index.ts";
import { keyword } from "../src/tokens.ts";

// A test-local dialect: the SQLite expression plus one primary form, `#TODAY`.
interface Today {
  readonly _tag: "Today";
}
type TestExpression =
  | RaiseIgnoreExpression
  | RaiseMessageExpression<TestExpression>
  | RowValueExpression<TestExpression>
  | BindParameter
  | PatternExpression<TestExpression>
  | CaseExpression<TestExpression>
  | CastExpression<TestExpression>
  | CollateExpression<TestExpression>
  | InExpression<TestExpression>
  | InTableExpression<TestExpression>
  | InQueryExpression<TestExpression>
  | SubqueryExpression<TestExpression>
  | ExistsExpression<TestExpression>
  | BetweenExpression<TestExpression>
  | FunctionCall<TestExpression>
  | BlobLiteral
  | KeywordLiteral
  | NullLiteral
  | NumericLiteral
  | StringLiteral
  | ColumnReference
  | UnaryExpression<TestExpression>
  | BinaryExpression<TestExpression>
  | NullTestExpression<TestExpression>
  | Today;

const today: Codec<Today> = transform(literal("#TODAY"), {
  decode: (): Today => ({ _tag: "Today" }),
  encode: (_value: Today): "#TODAY" => "#TODAY",
});
const makeTestGrammar = () =>
  sqliteGrammar<TestExpression>({
    primaryExpressions: (base) => ({ ...base, Today: primaryMember(today, "grouped") }),
  });
const test_ = makeTestGrammar();
const testExpression = document(test_.expression);
const testQuery = document(test_.queries.result);
const sqliteQuery = document(queryGrammar);

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const failure = <A, E>(effect: Effect.Effect<A, E>): E => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isFailure(result));
  return result.failure;
};
const column = (value: TestExpression, alias: string): ResultColumn<TestExpression> => ({
  _tag: "ExpressionColumn",
  alias,
  expression: value,
});
const select = (...columns: ResultColumn<TestExpression>[]): Query<TestExpression> => ({
  _tag: "SelectQuery",
  columns,
});
const node: Today = { _tag: "Today" };

test("a primary expression override is read and written inside a subquery", () => {
  const source = "SELECT (SELECT #TODAY)";
  const value = run(testQuery.decode(source));
  assert.deepEqual(
    value,
    select(
      column(
        { _tag: "SubqueryExpression", query: select(column(node, "#TODAY")) },
        "(SELECT #TODAY)",
      ),
    ),
  );
  const rendered = run(testQuery.encode(value));
  assert.match(rendered, /^SELECT \(SELECT #TODAY\b/);
  assert.deepEqual(run(testQuery.decode(rendered)), value);
});

test("a primary expression override reaches every expression and query position", () => {
  for (const source of [
    "#TODAY",
    "(#TODAY)",
    "#TODAY + 1 * #TODAY",
    "NOT #TODAY",
    "-#TODAY",
    "#TODAY COLLATE nocase",
    "#TODAY ISNULL",
    "#TODAY BETWEEN #TODAY AND #TODAY",
    "#TODAY LIKE 'a' ESCAPE #TODAY",
    "#TODAY IN (#TODAY, 1)",
    "#TODAY IN (SELECT #TODAY)",
    "(1, #TODAY)",
    "(SELECT #TODAY)",
    "EXISTS (SELECT #TODAY)",
    "CASE #TODAY WHEN #TODAY THEN #TODAY ELSE #TODAY END",
    "CAST(#TODAY AS TEXT)",
    "coalesce(#TODAY, max(#TODAY) OVER (PARTITION BY #TODAY ORDER BY #TODAY))",
    "RAISE(ABORT, #TODAY)",
  ]) {
    const value = run(testExpression.decode(source));
    const rendered = run(testExpression.encode(value));
    assert.ok(rendered.includes("#TODAY"), source);
    assert.deepEqual(run(testExpression.decode(rendered)), value, source);
  }
  for (const source of [
    "SELECT a FROM (SELECT #TODAY AS a)",
    "WITH c AS (SELECT #TODAY AS a) SELECT a FROM c",
    "SELECT 1 FROM t JOIN u ON #TODAY WHERE #TODAY GROUP BY #TODAY HAVING #TODAY",
    "SELECT 1 ORDER BY #TODAY LIMIT #TODAY OFFSET #TODAY",
    "VALUES (#TODAY), ((SELECT #TODAY))",
    "SELECT 1 UNION SELECT #TODAY",
  ]) {
    const value = run(testQuery.decode(source));
    const rendered = run(testQuery.encode(value));
    assert.ok(rendered.includes("#TODAY"), source);
    assert.deepEqual(run(testQuery.decode(rendered)), value, source);
  }
  for (const context of ["cte", "from-subquery", "result", "schema"] as const) {
    const codec = document(test_.queries[context]);
    const value = run(codec.decode("SELECT (SELECT #TODAY) AS a"));
    assert.deepEqual(run(codec.decode(run(codec.encode(value)))), value, context);
  }
});

test("the default grammar rejects a form added by another grammar", () => {
  for (const source of ["#TODAY", "(SELECT #TODAY)", "1 + #TODAY"]) {
    assert.ok(failure(sqlExpression.decode(source)) instanceof ParseError, source);
    assert.ok(failure(document(grammar.expression).decode(source)) instanceof ParseError, source);
    assert.ok(failure(document(sqliteGrammar().expression).decode(source)) instanceof ParseError);
  }
  assert.ok(failure(sqliteQuery.decode("SELECT (SELECT #TODAY)")) instanceof ParseError);
  assert.ok(
    failure(document(grammar.queries.result).decode("SELECT (SELECT #TODAY)")) instanceof
      ParseError,
  );
  // Encoding dispatches on the member record: a node without a member is an error.
  // @ts-expect-error The SQLite expression has no Today node.
  const foreign: Expression = node;
  const error = failure(expression.encode(foreign));
  assert.ok(error instanceof EncodeError);
  assert.match(error.message, /Today/);
  assert.ok(
    failure(
      expression.encode({ _tag: "BinaryExpression", left: foreign, operator: "+", right: foreign }),
    ) instanceof EncodeError,
  );
});

test("each sqliteGrammar call returns a distinct frozen record", () => {
  const first = sqliteGrammar();
  const second = sqliteGrammar();
  assert.notEqual(first, second);
  assert.notEqual(first.expression, second.expression);
  assert.notEqual(first, grammar);
  for (const instance of [first, second, grammar, test_]) {
    assert.ok(Object.isFrozen(instance));
    assert.ok(Object.isFrozen(instance.queries));
    assert.deepEqual(Object.keys(instance.queries).toSorted(), [
      "cte",
      "from-subquery",
      "result",
      "schema",
    ]);
    assert.equal(new Set(Object.values(instance.queries)).size, 4);
  }
  assert.notEqual(first.queries.result, second.queries.result);
  assert.throws(() => Object.assign(first, { expression: second.expression }), TypeError);
  assert.throws(() => Object.assign(first.queries, { result: second.queries.result }), TypeError);
  // The published codec is the default instance's field.
  assert.equal(expression, grammar.expression);
});

test("grammars are independent: building or using one does not change another", () => {
  const before = run(sqlExpression.decode("a + (SELECT b FROM t WHERE c IN (1, 2))"));
  const other = makeTestGrammar();
  assert.notEqual(other.expression, test_.expression);
  run(document(other.expression).decode("#TODAY + (SELECT #TODAY)"));
  assert.ok(failure(sqlExpression.decode("#TODAY")) instanceof ParseError);
  const fresh = sqliteGrammar();
  for (const instance of [grammar, fresh]) {
    const codec = document(instance.expression);
    const value = run(codec.decode("a + (SELECT b FROM t WHERE c IN (1, 2))"));
    assert.deepEqual(value, before);
    assert.equal(run(codec.encode(value)), run(sqlExpression.encode(before)));
  }
  // An override that keeps the SQLite forms builds the SQLite grammar.
  const same = sqliteGrammar({ primaryExpressions: (base) => base });
  assert.deepEqual(run(document(same.expression).decode("NOT a = b AND c")), {
    _tag: "BinaryExpression",
    left: {
      _tag: "UnaryExpression",
      operand: {
        _tag: "BinaryExpression",
        left: { _tag: "ColumnReference", parts: ["a"] },
        operator: "=",
        right: { _tag: "ColumnReference", parts: ["b"] },
      },
      operator: "NOT",
    },
    operator: "AND",
    right: { _tag: "ColumnReference", parts: ["c"] },
  });
});

test("an override can replace a base form and choose where a new form is tried", () => {
  // `NULL` is read by the new form because it is placed before the base forms.
  const first = sqliteGrammar<TestExpression>({
    primaryExpressions: (base) => ({
      Today: primaryMember(
        transform(literal("NULL"), {
          decode: (): Today => ({ _tag: "Today" }),
          encode: (_value: Today): "NULL" => "NULL",
        }),
        "grouped",
      ),
      ...base,
    }),
  });
  assert.deepEqual(run(document(first.expression).decode("NULL")), node);
  // Placed after them, the base NULL literal wins.
  const last = sqliteGrammar<TestExpression>({
    primaryExpressions: (base) => ({
      ...base,
      Today: primaryMember(
        transform(literal("NULL"), {
          decode: (): Today => ({ _tag: "Today" }),
          encode: (_value: Today): "NULL" => "NULL",
        }),
        "grouped",
      ),
    }),
  });
  assert.deepEqual(run(document(last.expression).decode("NULL")), { _tag: "NullLiteral" });
  // A member's precedence is data: a low one parenthesizes the form as an operand.
  const loose = sqliteGrammar<TestExpression>({
    primaryExpressions: (base) => ({
      ...base,
      Today: { constant: "grouped", decode: today.decode, encode: today.encode, precedence: 0 },
    }),
  });
  const codec = document(loose.expression);
  assert.equal(run(codec.encode(run(codec.decode("#TODAY")))), "#TODAY");
  assert.equal(run(codec.encode(run(codec.decode("1 + #TODAY")))), "1 + (#TODAY)");
});

test("assembly builds the recursive chain once; reading and writing build nothing", () => {
  const calls = new Map<string, number>();
  let decodes = 0;
  let encodes = 0;
  const called = (name: string) => calls.set(name, (calls.get(name) ?? 0) + 1);
  // Counts the calls of a factory.
  const spy =
    <Args extends unknown[], R>(name: string, factory: (...args: Args) => R) =>
    (...args: Args): R => {
      called(name);
      return factory(...args);
    };
  // Counts the calls of a codec factory, and of its codecs' decoders and encoders.
  const spyCodec =
    <Args extends unknown[], A>(name: string, factory: (...args: Args) => Codec<A>) =>
    (...args: Args): Codec<A> => {
      called(name);
      const codec = factory(...args);
      return make<A>({
        decode: (cursor) => {
          decodes++;
          return codec.decode(cursor);
        },
        encode: (value) => {
          encodes++;
          return codec.encode(value);
        },
      });
    };
  const instance = sqliteGrammar({
    instrumentRules: (rules) => ({
      existsExpression: spy("existsExpression", rules.existsExpression),
      expressionFamily: spy("expressionFamily", rules.expressionFamily),
      fromClause: spyCodec("fromClause", rules.fromClause),
      inExpression: spy("inExpression", rules.inExpression),
      parenthesizedExpression: spy("parenthesizedExpression", rules.parenthesizedExpression),
      query: spyCodec("query", rules.query),
      selectCore: spyCodec("selectCore", rules.selectCore),
      sqliteLexical: spy("sqliteLexical", rules.sqliteLexical),
      subqueryExpression: spy("subqueryExpression", rules.subqueryExpression),
      tableSource: spyCodec("tableSource", rules.tableSource),
    }),
  });
  // Building the grammar runs no decoder or encoder. It builds the lexical
  // record once, one query per context and one FROM clause; the expression is
  // built on first use.
  assert.equal(decodes, 0);
  assert.equal(encodes, 0);
  const assembled = Object.fromEntries(calls);
  assert.deepEqual(assembled, {
    fromClause: 1,
    query: 4,
    selectCore: 4,
    sqliteLexical: 1,
    tableSource: 1,
  });
  assert.ok(Object.isFrozen(instance.lexical) && Object.isFrozen(instance.lexicon));
  // The grammar's lexicon is a further frozen copy of SQLite's.
  assert.notEqual(instance.lexicon, grammar.lexicon);
  assert.notEqual(instance.lexical, grammar.lexical);
  assert.throws(() => (instance.lexicon.reservedWords as Set<string>).add("ARRAY"), TypeError);

  const corpus = [
    "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 3) SELECT n FROM c",
    "WITH a AS (WITH b AS (SELECT 1 AS x) SELECT x FROM b) SELECT x FROM a",
    "SELECT a FROM (SELECT b AS a FROM (SELECT 1 AS b) AS i) AS o",
    "SELECT 1 FROM (t JOIN (u, (SELECT 1 AS x) AS v) ON t.a = v.x)",
    "SELECT (SELECT max(x) FROM t WHERE EXISTS (SELECT 1 FROM u WHERE a IN (SELECT a FROM v)))",
    "SELECT (1, 2) = (SELECT 1, 2) FROM ((t)) WHERE (a) IN (VALUES (1)) UNION SELECT 2",
  ];
  const codec = document(instance.queries.result);
  const roundTrip = () => {
    for (const source of corpus) {
      const value = run(codec.decode(source));
      assert.deepEqual(value, run(sqliteQuery.decode(source)), source);
      const rendered = run(codec.encode(value));
      assert.equal(rendered, run(sqliteQuery.encode(value)), source);
      assert.deepEqual(run(codec.decode(rendered)), value, source);
    }
  };
  roundTrip();
  assert.ok(decodes > 0 && encodes > 0);
  // However deep the nesting, every factory ran once per instance: the first
  // use tied the expression knot, and nested reads reused the assembled codecs.
  const used = Object.fromEntries(calls);
  assert.deepEqual(used, {
    ...assembled,
    existsExpression: 1,
    expressionFamily: 1,
    inExpression: 1,
    parenthesizedExpression: 1,
    subqueryExpression: 1,
  });
  roundTrip();
  assert.deepEqual(Object.fromEntries(calls), used);
  // Reading and writing the lexical codecs builds no lexical record either.
  const lexicalRoundTrip = <A>(rule: Codec<A>, source: string) => {
    const text = document(rule);
    assert.equal(run(text.encode(run(text.decode(source)))), source);
  };
  lexicalRoundTrip(instance.lexical.tableReference, `"main"."t"`);
  lexicalRoundTrip(instance.lexical.createHeaders.VIEW, `CREATE TEMPORARY VIEW IF NOT EXISTS "v"`);
  lexicalRoundTrip(instance.lexical.foreignKeyClause, `REFERENCES "u" ("id") ON DELETE CASCADE`);
  lexicalRoundTrip(instance.lexical.indexHint, `INDEXED BY "i"`);
  lexicalRoundTrip(instance.lexical.indexedColumn, `"a" COLLATE "nocase" DESC`);
  lexicalRoundTrip(instance.lexical.typeNames.cast, "VARCHAR(10)");
  lexicalRoundTrip(instance.lexical.typeNames.columnDeclaration, "UNSIGNED BIG INT");
  assert.deepEqual(Object.fromEntries(calls), used);
});

// A test-local column constraint: `COMMENT '<text>'`.
interface CommentConstraint {
  readonly _tag: "Comment";
  readonly text: string;
}
const comment: Codec<CommentConstraint> = transform(
  prefixed(keyword("COMMENT"), stringValue, " "),
  {
    decode: (text): CommentConstraint => ({ _tag: "Comment", text }),
    encode: (value: CommentConstraint) => value.text,
  },
);
const sqliteColumn = document(grammar.columnDefinition);

test("a columnConstraints override that removes a form rejects it", () => {
  const without = sqliteGrammar({ columnConstraints: ({ Collate: _removed, ...base }) => base });
  const column = document(without.columnDefinition);
  for (const source of ['"a" TEXT COLLATE "nocase"', '"a" TEXT NOT NULL COLLATE "nocase"']) {
    assert.ok(failure(column.decode(source)) instanceof ParseError, source);
    // The default grammar, and so the published codecs, keep the form.
    assert.equal(run(sqliteColumn.encode(run(sqliteColumn.decode(source)))), source);
  }
  assert.ok(failure(document(without.columnConstraint).decode("COLLATE x")) instanceof ParseError);
  assert.deepEqual(Object.keys(without.columnConstraints), [
    "PrimaryKey",
    "NotNull",
    "Unique",
    "Default",
    "Check",
    "References",
    "Generated",
  ]);
  // The other forms are unchanged.
  const source =
    '"id" INTEGER CONSTRAINT "pk" PRIMARY KEY NOT NULL DEFAULT (1 + 2) CHECK ("id" > 0)';
  const value = run(column.decode(source));
  assert.deepEqual(value, run(sqliteColumn.decode(source)));
  assert.equal(run(column.encode(value)), run(sqliteColumn.encode(value)));
  // Encoding dispatches on the member record: the removed constraint is an error.
  const collate: Value<typeof grammar.columnConstraint> = { _tag: "Collate", collation: "x" };
  // @ts-expect-error The grammar's constraint type no longer contains Collate.
  const error = failure(without.columnConstraint.encode(collate));
  assert.ok(error instanceof EncodeError);
  assert.match(error.message, /Collate/);
});

test("a columnConstraints override that adds a form reads and writes it", () => {
  const withComment = sqliteGrammar({
    columnConstraints: (base) => ({ ...base, Comment: comment }),
  });
  const column = document(withComment.columnDefinition);
  const source = `"a" TEXT NOT NULL COMMENT 'the a' CONSTRAINT "c" COMMENT 'named' COLLATE "nocase"`;
  const value = run(column.decode(source));
  assert.deepEqual(value, {
    constraints: [
      { _tag: "NotNull" },
      { _tag: "Comment", text: "the a" },
      { _tag: "Comment", name: "c", text: "named" },
      { _tag: "Collate", collation: "nocase", name: "c" },
    ],
    name: "a",
    typeName: "TEXT",
  });
  assert.deepEqual(run(column.decode(run(column.encode(value)))), value);
  assert.ok(failure(sqliteColumn.decode(source)) instanceof ParseError);
  // The member keeps its key's position: it is tried after the base forms.
  assert.deepEqual(Object.keys(withComment.columnConstraints).at(-1), "Comment");
  assert.notEqual(withComment.columnConstraint, grammar.columnConstraint);
});

test("a columnConstraints override reaches CREATE TABLE and the schema", () => {
  const withComment = sqliteGrammar({
    columnConstraints: (base) => ({ ...base, Comment: comment }),
  });
  const table = `CREATE TABLE "t" ("a" TEXT NOT NULL COMMENT 'the a', "b" INTEGER, CHECK ("b" > 0))`;
  const source = `${table};\nCREATE INDEX "i" ON "t" ("b");\nCREATE VIEW "v" AS SELECT "a" FROM "t";`;
  const statements = run(withComment.schema.decode(source));
  assert.deepEqual(
    statements.map((statement) => statement._tag),
    ["CreateTable", "CreateIndex", "CreateView"],
  );
  const created = statements[0];
  assert.ok(created?._tag === "CreateTable");
  assert.deepEqual(created.columns[0]?.constraints, [
    { _tag: "NotNull" },
    { _tag: "Comment", text: "the a" },
  ]);
  assert.deepEqual(run(withComment.schema.decode(run(withComment.schema.encode(statements)))), [
    ...statements,
  ]);
  // The single-statement codecs read the same CREATE TABLE.
  assert.deepEqual(run(withComment.createTableStatement.decode(`${table};`)), created);
  assert.deepEqual(run(withComment.createTable.decode(`${table};`)), created);
  // The default grammar, and so the published schema, does not know the form.
  assert.ok(failure(grammar.schema.decode(source)) instanceof ParseError);
  assert.ok(failure(schema.decode(source)) instanceof ParseError);
  assert.equal(schema, grammar.schema);
  assert.equal(createTableStatement, grammar.createTableStatement);
});

test("a tableConstraints override that removes a form rejects it", () => {
  const without = sqliteGrammar({ tableConstraints: ({ Check: _removed, ...base }) => base });
  const source = 'CREATE TABLE "t" ("a" INTEGER, PRIMARY KEY ("a"), CHECK ("a" > 0));';
  assert.ok(failure(without.schema.decode(source)) instanceof ParseError);
  assert.ok(failure(without.createTableStatement.decode(source)) instanceof ParseError);
  assert.ok(
    failure(document(without.tableConstraint).decode('CHECK ("a" > 0)')) instanceof ParseError,
  );
  // The default grammar, and so the published schema, keeps the form.
  assert.equal(run(schema.encode(run(schema.decode(source)))), source);
  assert.deepEqual(Object.keys(without.tableConstraints), ["PrimaryKey", "Unique", "ForeignKey"]);
  assert.deepEqual(Object.keys(grammar.tableConstraints), [
    "PrimaryKey",
    "Unique",
    "Check",
    "ForeignKey",
  ]);
  assert.ok(Object.isFrozen(without.tableConstraints));
  assert.ok(Object.isFrozen(grammar.tableConstraints));
  // The other forms and the column constraints are unchanged.
  const kept = 'CREATE TABLE "t" ("a" INTEGER CHECK ("a" > 0), UNIQUE ("a"));';
  assert.deepEqual(run(without.schema.decode(kept)), run(schema.decode(kept)));
  // Encoding dispatches on the member record: the removed constraint is an error.
  const check: Value<typeof grammar.tableConstraint> = {
    _tag: "Check",
    expression: { _tag: "NullLiteral" },
  };
  // @ts-expect-error The grammar's table constraint type no longer contains Check.
  const error = failure(without.tableConstraint.encode(check));
  assert.ok(error instanceof EncodeError);
  assert.match(error.message, /Check/);
});

test("a tableConstraints override that adds a form reaches CREATE TABLE and the schema", () => {
  const withComment = sqliteGrammar({
    tableConstraints: (base) => ({ ...base, Comment: comment }),
  });
  const table = `CREATE TABLE "t" ("a" TEXT NOT NULL, PRIMARY KEY ("a"), CONSTRAINT "c" COMMENT 'the t', CHECK ("a" != ''))`;
  const source = `${table};\nCREATE INDEX "i" ON "t" ("a");`;
  const statements = run(withComment.schema.decode(source));
  assert.deepEqual(
    statements.map((statement) => statement._tag),
    ["CreateTable", "CreateIndex"],
  );
  const created = statements[0];
  assert.ok(created?._tag === "CreateTable");
  assert.deepEqual(
    created.tableConstraints.map((constraint) => constraint._tag),
    ["PrimaryKey", "Comment", "Check"],
  );
  assert.deepEqual(created.tableConstraints[1], { _tag: "Comment", name: "c", text: "the t" });
  assert.equal(run(withComment.schema.encode(statements)), source);
  assert.deepEqual(run(withComment.schema.decode(run(withComment.schema.encode(statements)))), [
    ...statements,
  ]);
  // The single-statement codecs read the same CREATE TABLE.
  assert.deepEqual(run(withComment.createTableStatement.decode(`${table};`)), created);
  assert.deepEqual(run(withComment.createTable.decode(`${table};`)), created);
  // The member keeps its key's position: it is tried after the base forms.
  assert.deepEqual(Object.keys(withComment.tableConstraints).at(-1), "Comment");
  assert.notEqual(withComment.tableConstraint, grammar.tableConstraint);
  // The default grammar, and so the published schema, does not know the form.
  assert.ok(failure(grammar.schema.decode(source)) instanceof ParseError);
  assert.ok(failure(schema.decode(source)) instanceof ParseError);
  assert.equal(schema, grammar.schema);
});

test("an expression override reaches table CHECK constraints through the schema", () => {
  const source =
    'CREATE TABLE "t" ("a" DEFAULT (#TODAY), CHECK (#TODAY > 0));\nCREATE VIEW "v" AS SELECT 1;';
  const statements = run(test_.schema.decode(source));
  const created = statements[0];
  assert.ok(created?._tag === "CreateTable");
  assert.deepEqual(created.columns[0]?.constraints, [{ _tag: "Default", value: node }]);
  assert.deepEqual(created.tableConstraints, [
    {
      _tag: "Check",
      expression: {
        _tag: "BinaryExpression",
        left: node,
        operator: ">",
        right: { _tag: "NumericLiteral", value: "0" },
      },
    },
  ]);
  assert.equal(statements[1]?._tag, "CreateView");
  assert.deepEqual(run(test_.schema.decode(run(test_.schema.encode(statements)))), [...statements]);
  assert.ok(failure(grammar.schema.decode(source)) instanceof ParseError);
});

test("an expression override reaches DEFAULT, CHECK and GENERATED", () => {
  const column = document(test_.columnDefinition);
  const source =
    '"a" DEFAULT (#TODAY) CHECK (#TODAY IN (1, #TODAY)) GENERATED ALWAYS AS (#TODAY + 1)';
  const value = run(column.decode(source));
  assert.deepEqual(value.constraints, [
    { _tag: "Default", value: node },
    {
      _tag: "Check",
      expression: {
        _tag: "InExpression",
        operand: node,
        operator: "IN",
        values: [{ _tag: "NumericLiteral", value: "1" }, node],
      },
    },
    {
      _tag: "Generated",
      expression: {
        _tag: "BinaryExpression",
        left: node,
        operator: "+",
        right: { _tag: "NumericLiteral", value: "1" },
      },
    },
  ]);
  assert.equal(run(column.encode(value)), source);
  assert.ok(failure(sqliteColumn.decode(source)) instanceof ParseError);
});

test("DEFAULT reads the constant classification of each member", () => {
  // The same form, classified as a value that is not a constant.
  const variable = sqliteGrammar<TestExpression>({
    primaryExpressions: (base) => ({ ...base, Today: primaryMember(today, false) }),
  });
  const constraint = document(variable.columnConstraint);
  for (const source of ["DEFAULT (#TODAY)", "DEFAULT (1 + #TODAY)", "DEFAULT (abs(#TODAY))"]) {
    assert.ok(failure(constraint.decode(source)) instanceof ParseError, source);
    const accepted = run(document(test_.columnConstraint).decode(source));
    assert.ok(failure(constraint.encode(accepted)) instanceof EncodeError, source);
  }
  // CHECK has no such restriction.
  assert.deepEqual(run(constraint.decode("CHECK (#TODAY)")), { _tag: "Check", expression: node });
  // A literal or a signed number is written as is, any other constant in parentheses.
  const sqliteConstraint = document(grammar.columnConstraint);
  for (const source of ["DEFAULT -1", "DEFAULT 'a'", "DEFAULT CURRENT_TIME", "DEFAULT (-a1)"]) {
    const result = Effect.runSync(Effect.result(sqliteConstraint.decode(source)));
    if (source === "DEFAULT (-a1)") {
      assert.ok(Result.isFailure(result), source);
    } else {
      assert.ok(Result.isSuccess(result), source);
      assert.equal(run(sqliteConstraint.encode(result.success)), source);
    }
  }
  assert.equal(
    run(
      sqliteConstraint.encode({
        _tag: "Default",
        value: {
          _tag: "UnaryExpression",
          operand: { _tag: "NumericLiteral", value: "1" },
          operator: "NOT",
        },
      }),
    ),
    "DEFAULT (NOT 1)",
  );
});

/** Whether a read succeeds, without a type parameter per codec. */
const reads = (effect: Effect.Effect<unknown, unknown>): boolean =>
  Result.isSuccess(Effect.runSync(Effect.result(effect)));

test("a lexicon override can release a reserved word as a contextual name", () => {
  const released = sqliteGrammar({
    lexicon: (base) => ({ ...base, contextualNames: new Set([...base.contextualNames, "group"]) }),
  });
  const source = "CREATE TABLE group (group INTEGER, CHECK (group > 0));";
  assert.ok(!reads(grammar.createTable.decode(source)));
  const formatted = run(released.createTable.encode(run(released.createTable.decode(source))));
  assert.equal(formatted, `CREATE TABLE "group" ("group" INTEGER, CHECK ("group" > 0));`);
  // The words are folded to uppercase, and the default grammar keeps its own.
  assert.ok(released.lexicon.contextualNames.has("GROUP"));
  assert.ok(released.lexicon.reservedWords.has("GROUP"));
  assert.ok(!grammar.lexicon.contextualNames.has("GROUP"));
});

// A grammar that reserves WIDGET through Sets that the test keeps, and changes
// once assembly is done. Both tests below read it after the changes.
const reservedWords = new Set(["WIDGET"]);
const contextualNames = new Set<string>();
const held: { base?: SqliteLexicon } = {};
const assembled = sqliteGrammar({
  lexicon: (base) => {
    held.base = base;
    for (const word of base.reservedWords) {
      reservedWords.add(word);
    }
    for (const word of base.contextualNames) {
      contextualNames.add(word);
    }
    return { contextualNames, reservedWords };
  },
});
const before = [[...assembled.lexicon.reservedWords], [...assembled.lexicon.contextualNames]];
reservedWords.delete("WIDGET");
reservedWords.add("GADGET");
contextualNames.add("GROUP");
// `base` holds fresh Sets: changing them reaches neither this grammar nor SQLite's.
if (held.base?.reservedWords instanceof Set) {
  held.base.reservedWords.add("THING");
}

test("changing the Sets of a lexicon override after assembly changes no grammar", () => {
  assert.ok(held.base?.reservedWords.has("THING"));
  const table = assembled.createTable;
  assert.ok(!reads(table.decode("CREATE TABLE t (widget);")));
  assert.ok(reads(table.decode(`CREATE TABLE t ("widget");`)));
  for (const word of ["gadget", "thing"]) {
    assert.ok(reads(table.decode(`CREATE TABLE t (${word});`)), word);
  }
  assert.ok(!reads(table.decode("CREATE TABLE group (a);")));
  assert.deepEqual(
    [[...assembled.lexicon.reservedWords], [...assembled.lexicon.contextualNames]],
    before,
  );
  assert.ok(!grammar.lexicon.reservedWords.has("THING"));
  // The exposed lexicon is a frozen copy.
  assert.ok(Object.isFrozen(assembled.lexicon));
  assert.notEqual(assembled.lexicon.reservedWords, reservedWords);
  const exposed = assembled.lexicon.reservedWords;
  assert.ok(exposed instanceof Set);
  assert.throws(() => exposed.add("GADGET"), TypeError);
});

test("a lexicon override reaches every name of the CREATE TABLE chain", () => {
  // The whole chain: column constraint members and labels, column definitions,
  // table constraint members and labels, the table definition and the header.
  const reserving = assembled.createTable;
  const sources = [
    "CREATE TABLE $ (a);",
    "CREATE TABLE main.$ (a);",
    "CREATE TABLE t ($ INTEGER);",
    "CREATE TABLE t (a $);",
    "CREATE TABLE t (a CONSTRAINT $ NOT NULL);",
    "CREATE TABLE t (a COLLATE $);",
    "CREATE TABLE t (a REFERENCES $);",
    "CREATE TABLE t (a REFERENCES u ($));",
    "CREATE TABLE t (a CHECK ($ > 0));",
    "CREATE TABLE t (a, CONSTRAINT $ CHECK (a));",
    "CREATE TABLE t (a, PRIMARY KEY ($ DESC));",
    "CREATE TABLE t (a, UNIQUE (a COLLATE $));",
    "CREATE TABLE t (a, FOREIGN KEY ($) REFERENCES u);",
    "CREATE TABLE t (a, FOREIGN KEY (a) REFERENCES $ (b));",
  ];
  for (const source of sources) {
    const bare = source.replace("$", "widget");
    assert.ok(reads(grammar.createTable.decode(bare)), bare);
    assert.ok(!reads(reserving.decode(bare)), bare);
    const quoted = source.replace("$", `"widget"`);
    assert.ok(reads(reserving.decode(quoted)), quoted);
  }
});

// Compile-only: the member record is checked against the expression type.
const compileOnly = (): void => {
  const accepted: SqliteGrammar<TestExpression> = makeTestGrammar();
  void accepted;
  // @ts-expect-error A grammar with another expression type must override the forms.
  sqliteGrammar<TestExpression>();
  // @ts-expect-error A grammar with another expression type must override the forms.
  sqliteGrammar<TestExpression>({});
  // @ts-expect-error The Today node has no member.
  sqliteGrammar<TestExpression>({ primaryExpressions: (base) => base });
  sqliteGrammar<TestExpression>({
    primaryExpressions: (base) => ({
      ...base,
      // @ts-expect-error A member without a precedence is not a member.
      Today: { constant: "grouped", decode: today.decode, encode: today.encode },
    }),
  });
  sqliteGrammar<TestExpression>({
    // @ts-expect-error Removing a base form leaves its node kind without a member.
    primaryExpressions: ({ CaseExpression: _removed, ...base }) => ({
      ...base,
      Today: primaryMember(today, "grouped"),
    }),
  });
  sqliteGrammar<TestExpression>({
    primaryExpressions: (base) => ({
      ...base,
      // @ts-expect-error A member must encode its own node kind.
      Today: primaryMember(expression, "grouped"),
    }),
  });
  // @ts-expect-error The SQLite grammar cannot add a node its expression does not contain.
  sqliteGrammar({
    primaryExpressions: (base) => ({ ...base, Today: primaryMember(today, "grouped") }),
  });
};
void compileOnly;
