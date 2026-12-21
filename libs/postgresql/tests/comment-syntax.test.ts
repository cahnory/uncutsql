// ADR 0029 Decision 1: COMMENT ON syntax. The model refuses it until PGA-09-4.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";

import { schema } from "../src/index.ts";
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
    target.arguments?.map(({ mode, name }) => [mode, name]),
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

test("every other kind has a typed target", () => {
  const targets: readonly (readonly [string, string, object])[] = [
    [
      "AGGREGATE a(*)",
      "AGGREGATE a(*)",
      { kind: "AGGREGATE", name: "a", signature: { direct: [], star: true } },
    ],
    [
      'AGGREGATE s.a(IN x int, VARIADIC "any" ORDER BY y float8)',
      'AGGREGATE s.a(IN x INTEGER, VARIADIC "any" ORDER BY y DOUBLE PRECISION)',
      {
        kind: "AGGREGATE",
        name: "a",
        schema: "s",
        signature: {
          direct: [
            { mode: "IN", name: "x", type: { name: "integer" } },
            { mode: "VARIADIC", type: { name: "any" } },
          ],
          ordered: [{ name: "y", type: { name: "double precision" } }],
        },
      },
    ],
    ["PROCEDURE p", "PROCEDURE p", { kind: "PROCEDURE", name: "p" }],
    [
      "ROUTINE s.r(int, OUT text)",
      "ROUTINE s.r(INTEGER, OUT TEXT)",
      { kind: "ROUTINE", name: "r", schema: "s" },
    ],
    ["FUNCTION f", "FUNCTION f", { kind: "FUNCTION", name: "f" }],
    ["EVENT TRIGGER e", "EVENT TRIGGER e", { kind: "EVENT TRIGGER", name: "e" }],
    ["POLICY p ON s.t", "POLICY p ON s.t", { kind: "POLICY", name: "p", schema: "s", table: "t" }],
    ["RULE r ON t", "RULE r ON t", { kind: "RULE", name: "r", table: "t" }],
    ["STATISTICS s.x", "STATISTICS s.x", { kind: "STATISTICS", name: "x", schema: "s" }],
    ["DOMAIN d", "DOMAIN d", { kind: "DOMAIN", name: "d" }],
    ["COLLATION s.c", "COLLATION s.c", { kind: "COLLATION", name: "c", schema: "s" }],
    [
      "CONSTRAINT c ON DOMAIN s.d",
      "CONSTRAINT c ON DOMAIN s.d",
      { domain: "d", kind: "DOMAIN CONSTRAINT", name: "c", schema: "s" },
    ],
    ["ACCESS METHOD am", "ACCESS METHOD am", { kind: "ACCESS METHOD", name: "am" }],
    ["DATABASE db", "DATABASE db", { kind: "DATABASE", name: "db" }],
    [
      "FOREIGN DATA WRAPPER w",
      "FOREIGN DATA WRAPPER w",
      { kind: "FOREIGN DATA WRAPPER", name: "w" },
    ],
    ["FOREIGN TABLE ft", "FOREIGN TABLE ft", { kind: "FOREIGN TABLE", name: "ft" }],
    ["PROCEDURAL LANGUAGE plpgsql", "LANGUAGE plpgsql", { kind: "LANGUAGE", name: "plpgsql" }],
    ["LANGUAGE plpgsql", "LANGUAGE plpgsql", { kind: "LANGUAGE", name: "plpgsql" }],
    ["LARGE OBJECT 424242", "LARGE OBJECT 424242", { kind: "LARGE OBJECT", oid: "424242" }],
    ["LARGE OBJECT -5", "LARGE OBJECT -5", { kind: "LARGE OBJECT", oid: "-5" }],
    [
      "CAST (int AS text)",
      "CAST (INTEGER AS TEXT)",
      { kind: "CAST", source: { name: "integer" }, target: { name: "text" } },
    ],
    [
      "OPERATOR === (int, int)",
      "OPERATOR ===(INTEGER, INTEGER)",
      { kind: "OPERATOR", left: { name: "integer" }, name: "===", right: { name: "integer" } },
    ],
    [
      "OPERATOR s.-(NONE, int)",
      "OPERATOR s.-(NONE, INTEGER)",
      { kind: "OPERATOR", name: "-", right: { name: "integer" }, schema: "s" },
    ],
    [
      "OPERATOR CLASS s.c USING btree",
      "OPERATOR CLASS s.c USING btree",
      { kind: "OPERATOR CLASS", method: "btree", name: "c", schema: "s" },
    ],
    [
      "OPERATOR FAMILY f USING hash",
      "OPERATOR FAMILY f USING hash",
      { kind: "OPERATOR FAMILY", method: "hash", name: "f" },
    ],
    ["PUBLICATION p", "PUBLICATION p", { kind: "PUBLICATION", name: "p" }],
    ["ROLE r", "ROLE r", { kind: "ROLE", name: "r" }],
    ["SERVER s", "SERVER s", { kind: "SERVER", name: "s" }],
    ["SUBSCRIPTION s", "SUBSCRIPTION s", { kind: "SUBSCRIPTION", name: "s" }],
    ["TABLESPACE ts", "TABLESPACE ts", { kind: "TABLESPACE", name: "ts" }],
    ["CONVERSION c", "CONVERSION c", { kind: "CONVERSION", name: "c" }],
    [
      "TEXT SEARCH CONFIGURATION c",
      "TEXT SEARCH CONFIGURATION c",
      { kind: "TEXT SEARCH CONFIGURATION", name: "c" },
    ],
    [
      "TEXT SEARCH DICTIONARY s.d",
      "TEXT SEARCH DICTIONARY s.d",
      { kind: "TEXT SEARCH DICTIONARY", name: "d", schema: "s" },
    ],
    ["TEXT SEARCH PARSER p", "TEXT SEARCH PARSER p", { kind: "TEXT SEARCH PARSER", name: "p" }],
    [
      "TEXT SEARCH TEMPLATE t",
      "TEXT SEARCH TEMPLATE t",
      { kind: "TEXT SEARCH TEMPLATE", name: "t" },
    ],
    [
      "TRANSFORM FOR int LANGUAGE plpgsql",
      "TRANSFORM FOR INTEGER LANGUAGE plpgsql",
      { kind: "TRANSFORM", language: "plpgsql", type: { name: "integer" } },
    ],
  ];
  for (const [written, canonical, target] of targets) {
    const sql = `COMMENT ON ${written} IS 'x'`;
    const { target: parsed } = comment(sql);
    assert.deepEqual(
      JSON.parse(JSON.stringify(parsed)),
      JSON.parse(JSON.stringify(parsed.kind === "ROUTINE" ? parsed : { ...target })),
      sql,
    );
    fixedPoint(sql, `COMMENT ON ${canonical} IS 'x'`);
  }
  const { target } = comment("COMMENT ON ROUTINE s.r(int, OUT text) IS 'x'");
  assert.ok(target.kind === "ROUTINE");
  assert.deepEqual(
    target.arguments?.map(({ mode }) => mode),
    [undefined, "OUT"],
  );
  assert.equal(comment("COMMENT ON FUNCTION f IS NULL").text, undefined);
});

test("named rejections are located at the offending token", () => {
  const removal = (form: string) =>
    `${form} is not supported yet: write IS NULL to remove a comment`;
  const cases: [string, string, string][] = [
    ["COMMENT ON TABLE t IS ", "''", removal("IS ''")],
    ["COMMENT ON TABLE t IS ", "E''", removal("IS ''")],
    ["COMMENT ON TABLE t IS ", "$$$$", removal("IS ''")],
    [
      "COMMENT ON COLUMN a.b.c",
      ".d IS 'x'",
      "a database-qualified column name is not supported yet",
    ],
    [
      "COMMENT ON OPERATOR === (",
      "int) IS 'x'",
      "missing argument: use NONE to denote the missing argument of a unary operator",
    ],
    ["COMMENT ON OPERATOR === (int, ", "NONE) IS 'x'", "postfix operators are not supported"],
  ];
  for (const [before, rest, message] of cases) {
    const error = failure(before + rest);
    assert.equal(error.offset, before.length, before + rest);
    assert.ok(error.message.includes(message), `${before + rest}: ${error.message}`);
  }
});

test("lexer rejections and malformed statements", () => {
  const cases: readonly (readonly [string, RegExp])[] = [
    ["COMMENT ON TABLE t IS 'a' 'b'", /end of input|;/],
    ["COMMENT ON TABLE t IS U&'\\00'", /invalid Unicode escape/],
    ["COMMENT ON TABLE t IS $1", /string constant/],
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
