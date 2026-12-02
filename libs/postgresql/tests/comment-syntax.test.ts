// ADR 0029 Decision 1: COMMENT ON syntax. The model refuses it until PGA-09-4.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";

import { schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));

const failure = (sql: string): ParseError => {
  const result = Effect.runSync(Effect.result(schemaDocument.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} is rejected`);
  assert.ok(result.failure instanceof ParseError, sql);
  return result.failure;
};

const fixedPoint = (sql: string, expected = sql): void => {
  const once = format(sql);
  assert.equal(once, `${expected};`, sql);
  assert.equal(format(once), once);
  assert.deepEqual(parse(once), parse(sql));
};

const comment = (sql: string) => {
  const [statement] = parse(sql);
  assert.ok(statement?._tag === "CommentOn", sql);
  return statement;
};

test("each of the twelve targets", () => {
  const targets: readonly (readonly [string, object])[] = [
    ["SCHEMA app", { kind: "SCHEMA", name: "app" }],
    ["TABLE app.t", { kind: "TABLE", name: "t", schema: "app" }],
    ["VIEW v", { kind: "VIEW", name: "v" }],
    ["MATERIALIZED VIEW app.m", { kind: "MATERIALIZED VIEW", name: "m", schema: "app" }],
    ["COLUMN t.a", { column: "a", kind: "COLUMN", table: "t" }],
    ["COLUMN app.t.a", { column: "a", kind: "COLUMN", schema: "app", table: "t" }],
    ["SEQUENCE app.s", { kind: "SEQUENCE", name: "s", schema: "app" }],
    ["INDEX i", { kind: "INDEX", name: "i" }],
    [
      "CONSTRAINT t_pkey ON app.t",
      { kind: "CONSTRAINT", name: "t_pkey", schema: "app", table: "t" },
    ],
    ["CONSTRAINT c ON domain", { kind: "CONSTRAINT", name: "c", table: "domain" }],
    ["TRIGGER tg ON v", { kind: "TRIGGER", name: "tg", table: "v" }],
    ["TYPE app.status", { kind: "TYPE", name: "status", schema: "app" }],
    ["FUNCTION f()", { arguments: [], kind: "FUNCTION", name: "f" }],
    ["EXTENSION citext", { kind: "EXTENSION", name: "citext" }],
  ];
  for (const [written, target] of targets) {
    const sql = `COMMENT ON ${written} IS 'x'`;
    assert.deepEqual(comment(sql).target, target, sql);
    fixedPoint(sql);
  }
});

test("names fold, keep their quoted case and may be reserved words", () => {
  fixedPoint("comment on table App.T is 'x'", "COMMENT ON TABLE app.t IS 'x'");
  fixedPoint(`COMMENT ON COLUMN "App"."user"."select" IS 'x'`);
  fixedPoint(
    "COMMENT ON COLUMN app.user.order IS 'x'",
    `COMMENT ON COLUMN app."user"."order" IS 'x'`,
  );
});

test("function signatures", () => {
  const sql =
    'COMMENT ON FUNCTION app.f(IN a integer, INOUT b text[], VARIADIC c public.citext[], double precision, character varying, "Order" app."Kind") IS \'x\'';
  fixedPoint(
    sql,
    `COMMENT ON FUNCTION app.f(IN a INTEGER, INOUT b TEXT[], VARIADIC c public.citext[], DOUBLE PRECISION, CHARACTER VARYING, "Order" app."Kind") IS 'x'`,
  );
  const { target } = comment(sql);
  assert.ok(target.kind === "FUNCTION");
  assert.deepEqual(
    target.arguments.map(({ mode, name }) => [mode, name]),
    [
      ["IN", "a"],
      ["INOUT", "b"],
      ["VARIADIC", "c"],
      [undefined, undefined],
      [undefined, undefined],
      [undefined, "Order"],
    ],
  );
});

test("corpus spellings", () => {
  fixedPoint(
    "COMMENT ON FUNCTION app_private.login(username public.citext, password text) IS 'x'",
    "COMMENT ON FUNCTION app_private.login(username public.citext, password TEXT) IS 'x'",
  );
  fixedPoint(`COMMENT ON FUNCTION app_public."current_user"() IS 'x'`);
  fixedPoint(`COMMENT ON EXTENSION "uuid-ossp" IS 'x'`);
  const sql = "COMMENT ON COLUMN app.t.a IS '(or ''handle'')'";
  assert.equal(comment(sql).text, "(or 'handle')");
  fixedPoint(sql);
});

test("strings decode exactly and are written as standard strings", () => {
  const forms: readonly (readonly [string, string])[] = [
    ["'  A\nb\r\n '", "  A\nb\r\n "],
    ["' '", " "],
    ["E'line1\\nline2 */ end'", "line1\nline2 */ end"],
    ["E'one\ntwo\\\\ \\'q\\''", "one\ntwo\\ 'q'"],
    ["$$it's\n  two \\n lines$$", "it's\n  two \\n lines"],
    ["$doc$\na $$ b\n$doc$", "\na $$ b\n"],
    ["/* c */ $$x$$", "x"],
  ];
  for (const [written, text] of forms) {
    const sql = `COMMENT ON TABLE t IS ${written}`;
    assert.equal(comment(sql).text, text, written);
    fixedPoint(sql, `COMMENT ON TABLE t IS '${text.replaceAll("'", "''")}'`);
  }
});

test("the statement stays where it is", () => {
  fixedPoint("CREATE SCHEMA a;\nCOMMENT ON SCHEMA a IS 'x';\nCREATE SCHEMA b");
});

test("named rejections are located at the offending token", () => {
  const removal = (form: string) =>
    `${form} is not supported yet: a schema file declares the end state; remove the COMMENT ON statement instead`;
  const cases: [string, string, string][] = [
    ["COMMENT ON TABLE t IS ", "NULL", removal("IS NULL")],
    ["COMMENT ON TABLE t IS ", "''", removal("IS ''")],
    ["COMMENT ON TABLE t IS ", "E''", removal("IS ''")],
    ["COMMENT ON TABLE t IS ", "$$$$", removal("IS ''")],
    [
      "COMMENT ON FUNCTION app.f ",
      "IS 'x'",
      "COMMENT ON FUNCTION without argument types is not supported yet: write the argument types",
    ],
    [
      "COMMENT ON FUNCTION f(",
      "OUT a int) IS 'x'",
      "an OUT argument in a COMMENT ON FUNCTION signature is not supported yet",
    ],
    [
      "COMMENT ON FUNCTION f(",
      "IN OUT a int) IS 'x'",
      "an IN OUT argument in a COMMENT ON FUNCTION signature is not supported yet",
    ],
    [
      "COMMENT ON CONSTRAINT c ON ",
      "DOMAIN app.d IS 'x'",
      "COMMENT ON CONSTRAINT … ON DOMAIN is not supported yet",
    ],
    [
      "COMMENT ON COLUMN a.b.c",
      ".d IS 'x'",
      "a database-qualified column name is not supported yet",
    ],
  ];
  for (const kind of [
    "PROCEDURE",
    "ROUTINE",
    "AGGREGATE",
    "DATABASE",
    "ROLE",
    "TABLESPACE",
    "ACCESS METHOD",
    "CAST",
    "COLLATION",
    "CONVERSION",
    "DOMAIN",
    "EVENT TRIGGER",
    "FOREIGN DATA WRAPPER",
    "FOREIGN TABLE",
    "LANGUAGE",
    "LARGE OBJECT",
    "OPERATOR",
    "OPERATOR CLASS",
    "OPERATOR FAMILY",
    "POLICY",
    "PROCEDURAL LANGUAGE",
    "PUBLICATION",
    "RULE",
    "SERVER",
    "STATISTICS",
    "SUBSCRIPTION",
    "TEXT SEARCH CONFIGURATION",
    "TEXT SEARCH DICTIONARY",
    "TEXT SEARCH PARSER",
    "TEXT SEARCH TEMPLATE",
    "TRANSFORM",
  ]) {
    cases.push(["COMMENT ON ", `${kind} x IS 'x'`, `COMMENT ON ${kind} is not supported yet`]);
  }
  for (const [before, rest, message] of cases) {
    const error = failure(before + rest);
    assert.equal(error.offset, before.length, before + rest);
    assert.ok(error.message.includes(message), `${before + rest}: ${error.message}`);
  }
});

test("lexer rejections and malformed statements", () => {
  const cases: readonly (readonly [string, RegExp])[] = [
    ["COMMENT ON TABLE t IS 'a'\n'b'", /adjacent string literals are not supported/],
    ["COMMENT ON TABLE t IS U&'a'", /Unicode escape literals/],
    ["COMMENT ON TABLE t IS $1", /positional parameters/],
    ["COMMENT ON TABLE t IS $$a", /closing \$\$/],
    ["COMMENT ON TABLE t IS x", /string/i],
    ["COMMENT ON TABLE a.b.c IS 'x'", /three-part name/],
    ["COMMENT ON COLUMN a IS 'x'", /"\."/],
    ["COMMENT ON THING t IS 'x'", /COLUMN, CONSTRAINT/],
    ["COMMENT TABLE t IS 'x'", /ON/],
  ];
  for (const [sql, message] of cases) {
    assert.match(failure(sql).message, message, sql);
  }
});

test("toDatabaseSchema refuses COMMENT ON by name", () => {
  const result = Effect.runSync(
    Effect.result(toDatabaseSchema(parse("CREATE TABLE t (a int); COMMENT ON COLUMN t.a IS 'x'"))),
  );
  assert.ok(Result.isFailure(result));
  assert.deepEqual(
    result.failure.diagnostics.map(({ code, message, table }) => [code, message, table.name]),
    [["UnsupportedComment", "COMMENT ON is not supported yet (COMMENT ON COLUMN)", "t"]],
  );
});
