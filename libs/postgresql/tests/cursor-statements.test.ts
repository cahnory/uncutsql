// ADR 0075 Decision 7 (PGS-04-2): DECLARE, FETCH, MOVE and CLOSE parse to typed nodes and are
// written back canonically. Replay does not model them yet.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { schema } from "../src/index.ts";
import { commandTag } from "../src/model/command-tags.ts";
import { trivia } from "../src/tokens.ts";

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

test("DECLARE reads its options in any order and prints them canonically", () => {
  const query = "SELECT a FROM st_t";
  for (const [written, printed = written] of [
    [`DECLARE c CURSOR FOR ${query}`],
    ["DECLARE c CURSOR FOR VALUES (1), (2)"],
    ["DECLARE c CURSOR FOR TABLE st_t"],
    [`DECLARE c CURSOR FOR ${query} FOR UPDATE`],
    ["DECLARE c CURSOR FOR WITH q AS (SELECT 1) SELECT * FROM q"],
    [`DECLARE c BINARY CURSOR FOR ${query}`],
    [`DECLARE c ASENSITIVE CURSOR FOR ${query}`],
    [`DECLARE c INSENSITIVE CURSOR FOR ${query}`],
    [`DECLARE c SCROLL CURSOR FOR ${query}`],
    [`DECLARE c NO SCROLL CURSOR FOR ${query}`],
    [`DECLARE c CURSOR WITH HOLD FOR ${query}`],
    [`DECLARE c CURSOR WITHOUT HOLD FOR ${query}`, `DECLARE c CURSOR FOR ${query}`],
    [`DECLARE c BINARY INSENSITIVE SCROLL CURSOR WITH HOLD FOR ${query}`],
    [
      `DECLARE c SCROLL BINARY INSENSITIVE BINARY SCROLL CURSOR FOR ${query}`,
      `DECLARE c BINARY INSENSITIVE SCROLL CURSOR FOR ${query}`,
    ],
    [
      `DECLARE c NO SCROLL ASENSITIVE CURSOR FOR ${query}`,
      `DECLARE c ASENSITIVE NO SCROLL CURSOR FOR ${query}`,
    ],
  ] as const) {
    roundTrip(written, printed);
  }
  assert.deepEqual(nodes("DECLARE c NO SCROLL CURSOR WITH HOLD FOR SELECT 1")[0], {
    _tag: "DeclareCursor",
    hold: true,
    name: "c",
    query: (nodes("SELECT 1")[0] as unknown as { query: unknown }).query,
    scroll: false,
  });
});

test("a cursor may be named external or as an option", () => {
  for (const name of ["external", '"EXTERNAL"', "cursor", "scroll", "hold"]) {
    roundTrip(`DECLARE ${name} CURSOR FOR SELECT 1`);
  }
  roundTrip("DECLARE external BINARY SCROLL CURSOR FOR SELECT 1");
  assert.equal(nodes("DECLARE external CURSOR FOR SELECT 1")[0]!._tag, "DeclareCursor");
});

test("DECLARE refuses what PostgreSQL refuses", () => {
  assert.match(
    failure("DECLARE c SCROLL NO SCROLL CURSOR FOR SELECT 1"),
    /cannot specify both SCROLL and NO SCROLL/,
  );
  assert.match(
    failure("DECLARE c INSENSITIVE ASENSITIVE CURSOR FOR SELECT 1"),
    /cannot specify both ASENSITIVE and INSENSITIVE/,
  );
  assert.match(
    failure("DECLARE c CURSOR FOR WITH q AS (DELETE FROM t RETURNING a) SELECT * FROM q"),
    /DECLARE CURSOR must not contain data-modifying statements in WITH/,
  );
  failure("DECLARE c CURSOR FOR SELECT 1 INTO x");
  failure("DECLARE c CURSOR FOR DELETE FROM t");
  failure("DECLARE c CURSOR SELECT 1");
});

test("FETCH and MOVE read every direction", () => {
  const forms: readonly (readonly [string, string])[] = [
    ["c", "NEXT"],
    ["FROM c", "NEXT"],
    ["IN c", "NEXT"],
    ["NEXT c", "NEXT"],
    ["FORWARD c", "NEXT"],
    ["1 c", "NEXT"],
    ["+1 FROM c", "NEXT"],
    ["PRIOR IN c", "PRIOR"],
    ["BACKWARD c", "PRIOR"],
    ["FIRST FROM c", "FIRST"],
    ["ABSOLUTE 1 c", "FIRST"],
    ["LAST c", "LAST"],
    ["ABSOLUTE -1 FROM c", "LAST"],
    ["ABSOLUTE 2 FROM c", "ABSOLUTE 2"],
    ["ABSOLUTE 0 c", "ABSOLUTE 0"],
    ["RELATIVE -1 IN c", "RELATIVE -1"],
    ["RELATIVE -0 c", "RELATIVE 0"],
    ["2 c", "FORWARD 2"],
    ["- 1 c", "FORWARD -1"],
    ["0 c", "FORWARD 0"],
    ["ALL c", "ALL"],
    ["FORWARD ALL IN c", "ALL"],
    ["FORWARD 2 FROM c", "FORWARD 2"],
    ["BACKWARD 2 FROM c", "BACKWARD 2"],
    ["BACKWARD -1 c", "BACKWARD -1"],
    ["BACKWARD ALL IN c", "BACKWARD ALL"],
  ];
  for (const verb of ["FETCH", "MOVE"]) {
    for (const [rest, direction] of forms) {
      roundTrip(`${verb} ${rest}`, `${verb} ${direction} FROM c`);
    }
  }
});

test("a direction word is the cursor when nothing that makes it a direction follows", () => {
  for (const name of [
    "next",
    "prior",
    "first",
    "last",
    "absolute",
    "relative",
    "forward",
    "backward",
  ]) {
    roundTrip(`FETCH ${name}`, `FETCH NEXT FROM ${name}`);
    roundTrip(`MOVE FROM ${name}`, `MOVE NEXT FROM ${name}`);
    roundTrip(`CLOSE ${name}`);
  }
  roundTrip("FETCH next next", "FETCH NEXT FROM next");
  roundTrip("FETCH forward backward", "FETCH NEXT FROM backward");
});

test("FETCH refuses counts and names PostgreSQL does not read", () => {
  for (const sql of [
    "FETCH",
    "FETCH 1.5 c",
    "FETCH 2147483648 c",
    "FETCH ABSOLUTE c d",
    "FETCH ALL",
    "FETCH select",
    "CLOSE",
  ]) {
    failure(sql);
  }
});

test("CLOSE reads a name or ALL", () => {
  roundTrip("CLOSE c");
  roundTrip("CLOSE ALL");
  roundTrip('CLOSE "all"');
  assert.deepEqual(nodes("CLOSE ALL"), [{ _tag: "CloseAllCursors" }]);
});

test("command tags", () => {
  assert.deepEqual(
    parse("DECLARE c CURSOR FOR SELECT 1; FETCH c; MOVE c; CLOSE c; CLOSE ALL").map(commandTag),
    ["DECLARE CURSOR", "FETCH", "MOVE", "CLOSE CURSOR", "CLOSE CURSOR ALL"],
  );
});
