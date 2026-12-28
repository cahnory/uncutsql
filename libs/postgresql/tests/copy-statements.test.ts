// ADR 0075 Decision 8 (PGS-05-2): every form of COPY parses to a typed node and is written back
// canonically; the parse refusals are PostgreSQL 18's.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { schema } from "../src/index.ts";
import { commandTag } from "../src/model/command-tags.ts";
import { qualifyNames } from "../src/model/statement-names.ts";
import { trivia } from "../src/tokens.ts";
import { replayed } from "./native/session-settings.ts";

const documents = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(documents.decode(sql));
const nodes = (sql: string) =>
  parse(sql).map((statement) => {
    const { source: _source, ...node } = statement as typeof statement & { source?: unknown };
    return node;
  });
const roundTrip = (sql: string, expected = sql) => {
  const written = Effect.runSync(documents.encode(parse(sql)));
  assert.equal(written, `${expected};`, sql);
  assert.deepEqual(nodes(written), nodes(sql), sql);
};
const failure = (sql: string) => {
  const result = Effect.runSync(Effect.result(documents.decode(sql)));
  assert.ok(Result.isFailure(result), sql);
  return result.failure.message;
};

test("COPY FROM and COPY TO read their table, columns and endpoint", () => {
  for (const sql of [
    "COPY t FROM STDIN",
    "COPY s.t (b, a) FROM STDIN",
    "COPY t FROM '/tmp/data'",
    "COPY t FROM PROGRAM 'cat /dev/null'",
    "COPY t TO STDOUT",
    "COPY s.t (a) TO '/tmp/data'",
    "COPY t TO PROGRAM 'cat > /dev/null'",
    'COPY "binary" TO STDOUT',
  ]) {
    roundTrip(sql);
  }
  // PostgreSQL reads either word in both directions.
  roundTrip("copy t from stdout", "COPY t FROM STDIN");
  roundTrip("COPY t TO STDIN", "COPY t TO STDOUT");
  assert.deepEqual(nodes("COPY s.t (a) FROM PROGRAM 'c' WHERE a > 0")[0], {
    _tag: "CopyFrom",
    columns: ["a"],
    from: { command: "c", kind: "program" },
    name: "t",
    schema: "s",
    where: (nodes("COPY t FROM STDIN WHERE a > 0")[0] as unknown as { where: unknown }).where,
  });
  assert.deepEqual(nodes("COPY t TO 'f'")[0], {
    _tag: "CopyTo",
    name: "t",
    to: { kind: "file", path: "f" },
  });
});

test("COPY FROM reads WHERE after its options", () => {
  roundTrip("COPY t FROM '/dev/null' WHERE a > 0");
  roundTrip(
    "COPY t FROM '/dev/null' (FORMAT csv) WHERE a > 0",
    "COPY t FROM '/dev/null' WITH (FORMAT csv) WHERE a > 0",
  );
});

test("COPY (query) TO reads every preparable statement", () => {
  for (const sql of [
    "COPY (SELECT a FROM t) TO STDOUT",
    "COPY (VALUES (1)) TO STDOUT",
    "COPY (WITH w AS (SELECT a FROM t) SELECT a FROM w) TO STDOUT",
    "COPY (INSERT INTO t VALUES (3) RETURNING a) TO STDOUT",
    "COPY (UPDATE t SET b = 'z' RETURNING a) TO STDOUT",
    "COPY (DELETE FROM t RETURNING a) TO STDOUT",
    "COPY (MERGE INTO t USING u ON t.a = u.a WHEN MATCHED THEN DELETE RETURNING t.a) TO STDOUT",
    "COPY (WITH w AS (DELETE FROM t RETURNING a) SELECT * FROM w) TO STDOUT",
  ]) {
    roundTrip(sql);
  }
  roundTrip("COPY (TABLE t) TO '/dev/null' CSV", "COPY (TABLE t) TO '/dev/null' WITH (FORMAT csv)");
  const node = nodes("COPY (SELECT 1) TO STDOUT")[0] as unknown as { query: { _tag: string } };
  assert.equal(node.query._tag, "QueryStatement");
  // Replay's refusals, not the parser's (planner decision C3).
  roundTrip("COPY (SELECT 1 INTO x) TO STDOUT");
  roundTrip("COPY (DELETE FROM t) TO STDOUT");
});

test("every option is read and printed in one order", () => {
  for (const [written, printed = written] of [
    ["FORMAT text"],
    ["FORMAT binary"],
    ["FORMAT 'csv'", "FORMAT csv"],
    ['format "csv"', "FORMAT csv"],
    ["FREEZE", "FREEZE true"],
    ["FREEZE false"],
    ["FREEZE ON", "FREEZE true"],
    ["FREEZE 'off'", "FREEZE false"],
    ["FREEZE 1", "FREEZE true"],
    ["FREEZE 0", "FREEZE false"],
    ["DELIMITER '|'"],
    ["DELIMITER x", "DELIMITER 'x'"],
    ["NULL 'NIL'"],
    ["NULL nil", "NULL 'nil'"],
    ["NULL default", "NULL 'default'"],
    ["NULL true", "NULL 'true'"],
    ["NULL (x, y)", "NULL 'x.y'"],
    ["NULL *", "NULL '*'"],
    ["NULL 007", "NULL '7'"],
    ["NULL -0x1F", "NULL '-31'"],
    ["NULL +1_000", "NULL '1000'"],
    ["NULL -1.50e3", "NULL '-1.50e3'"],
    ["NULL 99999999999", "NULL '99999999999'"],
    ["DEFAULT '\\D'"],
    ["HEADER", "HEADER true"],
    ["HEADER false"],
    ["HEADER +1", "HEADER true"],
    ["HEADER 'MATCH'", "HEADER match"],
    ["HEADER match"],
    ["QUOTE ''''"],
    ["ESCAPE '\\'"],
    ["FORCE_QUOTE (b)"],
    ["FORCE_QUOTE (a, 'B', on, left)", 'FORCE_QUOTE (a, "B", "on", "left")'],
    ["FORCE_QUOTE *"],
    ["FORCE_NOT_NULL (b)"],
    ["FORCE_NOT_NULL *"],
    ["FORCE_NULL (a, b)"],
    ["FORCE_NULL *"],
    ["ON_ERROR stop"],
    ["ON_ERROR 'IGNORE'", "ON_ERROR ignore"],
    ["REJECT_LIMIT 10"],
    ["REJECT_LIMIT ' +0x10 '", "REJECT_LIMIT 16"],
    ["REJECT_LIMIT 9223372036854775807"],
    ["ENCODING 'UTF8'"],
    ["LOG_VERBOSITY silent"],
    ["LOG_VERBOSITY default"],
    ["LOG_VERBOSITY 'Verbose'", "LOG_VERBOSITY verbose"],
  ] as const) {
    roundTrip(`COPY t FROM STDIN (${written})`, `COPY t FROM STDIN WITH (${printed})`);
  }
  roundTrip(
    "COPY t FROM STDIN WITH (LOG_VERBOSITY verbose, ENCODING 'UTF8', REJECT_LIMIT 1, " +
      "ON_ERROR ignore, FORCE_NULL *, FORCE_NOT_NULL *, FORCE_QUOTE *, ESCAPE 'e', QUOTE 'q', " +
      "HEADER, DEFAULT 'd', NULL 'n', DELIMITER ';', FREEZE, FORMAT csv)",
    "COPY t FROM STDIN WITH (FORMAT csv, FREEZE true, DELIMITER ';', NULL 'n', DEFAULT 'd', " +
      "HEADER true, QUOTE 'q', ESCAPE 'e', FORCE_QUOTE *, FORCE_NOT_NULL *, FORCE_NULL *, " +
      "ON_ERROR ignore, REJECT_LIMIT 1, ENCODING 'UTF8', LOG_VERBOSITY verbose)",
  );
  // Combinations are replay's.
  roundTrip(
    "COPY t TO STDOUT (HEADER match, ON_ERROR ignore)",
    "COPY t TO STDOUT WITH (HEADER match, ON_ERROR ignore)",
  );
});

test("legacy and pre-7.3 spellings give the node of the parenthesized form", () => {
  for (const [legacy, canonical] of [
    ["COPY t TO STDOUT WITH BINARY", "COPY t TO STDOUT WITH (FORMAT binary)"],
    ["COPY t TO STDOUT BINARY", "COPY t TO STDOUT WITH (FORMAT binary)"],
    ["COPY BINARY t TO STDOUT", "COPY t TO STDOUT WITH (FORMAT binary)"],
    ["COPY t FROM STDIN FREEZE", "COPY t FROM STDIN WITH (FREEZE true)"],
    ["COPY t TO STDOUT WITH DELIMITER AS '|'", "COPY t TO STDOUT WITH (DELIMITER '|')"],
    [
      "COPY t TO STDOUT NULL 'NIL' DELIMITER '|'",
      "COPY t TO STDOUT WITH (DELIMITER '|', NULL 'NIL')",
    ],
    ["COPY t TO STDOUT WITH NULL AS 'NIL'", "COPY t TO STDOUT WITH (NULL 'NIL')"],
    ["COPY t TO STDOUT WITH CSV", "COPY t TO STDOUT WITH (FORMAT csv)"],
    ["COPY t TO STDOUT CSV HEADER", "COPY t TO STDOUT WITH (FORMAT csv, HEADER true)"],
    [
      "COPY t TO STDOUT WITH CSV QUOTE AS '''' ESCAPE AS '\\'",
      "COPY t TO STDOUT WITH (FORMAT csv, QUOTE '''', ESCAPE '\\')",
    ],
    ["COPY t TO STDOUT ENCODING 'UTF8'", "COPY t TO STDOUT WITH (ENCODING 'UTF8')"],
    [
      "COPY t TO STDOUT CSV FORCE QUOTE a, b",
      "COPY t TO STDOUT WITH (FORMAT csv, FORCE_QUOTE (a, b))",
    ],
    [
      "COPY t TO STDOUT WITH CSV FORCE QUOTE *",
      "COPY t TO STDOUT WITH (FORMAT csv, FORCE_QUOTE *)",
    ],
    [
      "COPY t FROM STDIN CSV FORCE NOT NULL a, b FORCE NULL *",
      "COPY t FROM STDIN WITH (FORMAT csv, FORCE_NOT_NULL (a, b), FORCE_NULL *)",
    ],
    ["COPY t TO STDOUT USING DELIMITERS '|'", "COPY t TO STDOUT WITH (DELIMITER '|')"],
    [
      "COPY t TO STDOUT DELIMITERS '|' WITH NULL AS 'NIL'",
      "COPY t TO STDOUT WITH (DELIMITER '|', NULL 'NIL')",
    ],
    [
      "COPY t FROM STDIN DELIMITERS '|' WITH (FORMAT csv) WHERE a > 0",
      "COPY t FROM STDIN WITH (FORMAT csv, DELIMITER '|') WHERE a > 0",
    ],
    ["COPY (SELECT 1) TO STDOUT CSV", "COPY (SELECT 1) TO STDOUT WITH (FORMAT csv)"],
  ] as const) {
    roundTrip(legacy, canonical);
    assert.deepEqual(nodes(legacy), nodes(canonical), legacy);
  }
});

// Each message is PostgreSQL 18.7's.
test("COPY refuses at parse what has no node", () => {
  for (const [sql, message] of [
    ["COPY t TO STDOUT WHERE a > 0", "WHERE clause not allowed with COPY TO"],
    ["COPY t TO PROGRAM STDOUT", "STDIN/STDOUT not allowed with PROGRAM"],
    ["COPY t FROM PROGRAM STDIN", "STDIN/STDOUT not allowed with PROGRAM"],
    ["COPY t TO PROGRAM STDIN WHERE a > 0", "STDIN/STDOUT not allowed with PROGRAM"],
    ["COPY (SELECT 1) FROM STDIN", 'syntax error at or near "FROM"'],
    ["COPY t TO STDOUT (FORMAT csv, FORMAT csv)", "conflicting or redundant options"],
    ["COPY BINARY t TO STDOUT CSV", "conflicting or redundant options"],
    ["COPY t TO STDOUT DELIMITERS '|' WITH (DELIMITER '|')", "conflicting or redundant options"],
    ["COPY t TO STDOUT (HEADER, header)", "conflicting or redundant options"],
    ["COPY t TO STDOUT CSV FORCE QUOTE a FORCE QUOTE *", "conflicting or redundant options"],
    ["COPY t TO STDOUT (nothing)", 'option "nothing" not recognized'],
    ['COPY t TO STDOUT ("FORMAT" csv)', 'option "FORMAT" not recognized'],
    ["COPY t TO STDOUT (FORMAT xml)", 'COPY format "xml" not recognized'],
    ["COPY t TO STDOUT (FORMAT 'CSV')", 'COPY format "CSV" not recognized'],
    ["COPY t TO STDOUT (FORMAT)", "format requires a parameter"],
    ["COPY t TO STDOUT (DELIMITER)", "delimiter requires a parameter"],
    ["COPY t TO STDOUT (NULL)", "null requires a parameter"],
    ["COPY t TO STDOUT (ENCODING)", "encoding requires a parameter"],
    ["COPY t TO STDOUT (FREEZE 2)", "freeze requires a Boolean value"],
    ["COPY t TO STDOUT (FREEZE 1.0)", "freeze requires a Boolean value"],
    ["COPY t TO STDOUT (FREEZE '1')", "freeze requires a Boolean value"],
    ["COPY t TO STDOUT (HEADER 2)", 'header requires a Boolean value or "match"'],
    ["COPY t TO STDOUT (HEADER nope)", 'header requires a Boolean value or "match"'],
    ["COPY t FROM STDIN (ON_ERROR)", "on_error requires a parameter"],
    ["COPY t FROM STDIN (ON_ERROR skip)", 'COPY ON_ERROR "skip" not recognized'],
    ["COPY t TO STDOUT (ON_ERROR skip)", "COPY ON_ERROR cannot be used with COPY TO"],
    ["COPY t FROM STDIN (LOG_VERBOSITY)", "log_verbosity requires a parameter"],
    ["COPY t FROM STDIN (LOG_VERBOSITY loud)", 'COPY LOG_VERBOSITY "loud" not recognized'],
    ["COPY t FROM STDIN (REJECT_LIMIT)", "reject_limit requires a numeric value"],
    ["COPY t FROM STDIN (REJECT_LIMIT 1.5)", 'invalid input syntax for type bigint: "1.5"'],
    ["COPY t FROM STDIN (REJECT_LIMIT 'x')", 'invalid input syntax for type bigint: "x"'],
    ["COPY t FROM STDIN (REJECT_LIMIT 0)", "REJECT_LIMIT (0) must be greater than zero"],
    ["COPY t FROM STDIN (REJECT_LIMIT '-2')", "REJECT_LIMIT (-2) must be greater than zero"],
    [
      "COPY t FROM STDIN (REJECT_LIMIT 99999999999999999999)",
      'value "99999999999999999999" is out of range for type bigint',
    ],
    ["COPY t TO STDOUT (FORCE_QUOTE a)", 'argument to option "force_quote" must be a list'],
    ["COPY t TO STDOUT (FORCE_NULL 'a')", 'argument to option "force_null" must be a list'],
    ["COPY t TO STDOUT (FORCE_NOT_NULL)", 'argument to option "force_not_null" must be a list'],
  ] as const) {
    assert.ok(failure(sql).includes(message), `${sql}: ${failure(sql)}`);
  }
});

// PostgreSQL gives each a syntax error.
test("COPY rejects what is no COPY", () => {
  for (const sql of [
    "COPY t",
    "COPY t () TO STDOUT",
    "COPY binary FROM STDIN",
    "COPY t TO STDOUT ()",
    "COPY t TO STDOUT (FORMAT csv,)",
    "COPY t TO STDOUT CSV (FORMAT csv)",
    "COPY t TO STDOUT WITH OIDS",
    "COPY t TO STDOUT CSV HEADER true",
    "COPY t TO STDOUT CSV FORCE QUOTE 'a'",
    "COPY t TO STDOUT (NULL all)",
    "COPY (SELECT 1) TO STDOUT WHERE true",
    "COPY (SELECT 1) (a) TO STDOUT",
    "COPY (COPY t TO STDOUT) TO STDOUT",
    "COPY BINARY (SELECT 1) TO STDOUT",
    "COPY (SELECT 1) TO STDOUT DELIMITERS '|'",
  ]) {
    failure(sql);
  }
});

test("replay models both directions of COPY", async () => {
  const table = "CREATE TABLE t (a integer);";
  for (const sql of ["COPY t FROM STDIN", "COPY t TO STDOUT", "COPY (SELECT a FROM t) TO STDOUT"]) {
    assert.deepEqual(await replayed(`${table}\n${sql};`), [], sql);
  }
});

test("replay gives the read-only refusal of COPY FROM and of a writing query", async () => {
  const table = "CREATE TABLE t (a integer);\nBEGIN READ ONLY;";
  for (const [sql, what] of [
    ["COPY t FROM STDIN", "COPY FROM"],
    ["COPY (DELETE FROM t RETURNING a) TO STDOUT", "DELETE"],
    ["COPY (SELECT a FROM t FOR UPDATE) TO STDOUT", "SELECT FOR UPDATE"],
    ["COPY t TO STDOUT", undefined],
  ] as const) {
    const found = (await replayed(`${table}\n${sql};\nCOMMIT;`)).map(({ message }) => message);
    assert.deepEqual(
      found,
      what === undefined ? [] : [`cannot execute ${what} in a read-only transaction`],
      sql,
    );
  }
});

test("COPY has PostgreSQL's command tags", () => {
  assert.deepEqual(parse("COPY t FROM STDIN; COPY t TO STDOUT").map(commandTag), [
    "COPY FROM",
    "COPY",
  ]);
});

test("the search path reaches the target, the query and WHERE", () => {
  const schemas = { created: () => "s", named: () => "s" };
  for (const [written, qualified] of [
    ["COPY t FROM STDIN WHERE f(a)", "COPY s.t FROM STDIN WHERE s.f(a)"],
    ["COPY t TO STDOUT", "COPY s.t TO STDOUT"],
    ["COPY (SELECT f(a) FROM t) TO STDOUT", "COPY (SELECT s.f(a) FROM s.t) TO STDOUT"],
    ["COPY (DELETE FROM t RETURNING a) TO STDOUT", "COPY (DELETE FROM s.t RETURNING a) TO STDOUT"],
  ] as const) {
    assert.equal(
      Effect.runSync(documents.encode(parse(written).map((item) => qualifyNames(item, schemas)))),
      `${qualified};`,
    );
  }
});
