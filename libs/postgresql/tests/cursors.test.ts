// `DECLARE`, `FETCH`, `MOVE` and `CLOSE` in replay and data flows (ADR 0075 Decision 7, planner
// decisions E8 to E10 of PGS-04).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { combineDocuments } from "../src/documents.ts";
import { dialect } from "../src/index.ts";
import { cursorsOf } from "../src/model/cursors.ts";
import { scriptDiagnostics } from "../src/script-diagnostics.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (sql: string) => run(dialect.parse(sql));

type Failure = { diagnostics: readonly { code: string; message: string }[] };

const failures = (result: Result.Result<unknown, unknown>) =>
  Result.isFailure(result)
    ? (result.failure as Failure).diagnostics.map(({ code, message }) => `${code}: ${message}`)
    : [];

const replay = (sql: string) => run(Effect.result(dialect.toDatabaseSchema(parse(sql))));
const diagnostics = (sql: string) => failures(replay(sql));

const flows = (sql: string) => run(dialect.toDataFlow!(parse(sql)));

/** The writes of each statement from `from`: its flows' tags and side writes. */
const writes = (sql: string, from: number) =>
  flows(sql)
    .filter((flow) => flow.statement >= from)
    .map((flow) =>
      flow._tag === "DataFlow"
        ? `${flow.statement} ${flow.write}${flow.sideWrites === "every table" ? " every" : ""}`
        : `${flow.statement} structure`,
    );

const table = "CREATE TABLE t (a integer PRIMARY KEY, b text);";
const c = "DECLARE c CURSOR FOR SELECT a FROM t";
const held = "DECLARE c CURSOR WITH HOLD FOR SELECT a FROM t";

const refuses = (script: string, ...expected: readonly string[]) => {
  assert.deepEqual(diagnostics(`${table} ${script}`), expected, script);
};

const exists = 'DuplicateCursor: DECLARE c: cursor "c" already exists';
const missing = (verb: string) => `UndeclaredCursor: ${verb} c: cursor "c" does not exist`;

test("a name is declared once and used while open", () => {
  refuses(`BEGIN; ${c}; FETCH c; MOVE c; CLOSE c; ${c}; COMMIT;`);
  refuses(`BEGIN; ${c}; ${c}; COMMIT;`, exists);
  refuses("FETCH c;", missing("FETCH"));
  refuses("MOVE c;", missing("MOVE"));
  refuses("CLOSE c;", missing("CLOSE"));
  refuses("CLOSE ALL;");
  refuses(`BEGIN; ${c}; CLOSE ALL; FETCH c; COMMIT;`, missing("FETCH"));
});

test("a cursor without WITH HOLD ends with its transaction", () => {
  // What follows a COMMIT of the envelope is late too.
  for (const end of ["COMMIT", "COMMIT AND CHAIN", "ROLLBACK", "PREPARE TRANSACTION 'g'"]) {
    const found = diagnostics(table + " BEGIN; " + c + "; " + end + "; FETCH c;");
    assert.equal(found.includes(missing("FETCH")), true, end);
  }
  refuses(`${held}; FETCH c;`);
  refuses(`BEGIN; ${held}; COMMIT AND CHAIN; ROLLBACK; FETCH c;`);
  refuses(`BEGIN; ${held}; ROLLBACK; FETCH c;`, missing("FETCH"));
});

test("a rollback closes what it undoes declared and restores nothing", () => {
  refuses(`BEGIN; SAVEPOINT s; ${held}; ROLLBACK TO s; FETCH c; COMMIT;`, missing("FETCH"));
  refuses(
    `BEGIN; SAVEPOINT s; SAVEPOINT u; ${c}; RELEASE u; ROLLBACK TO s; FETCH c; COMMIT;`,
    missing("FETCH"),
  );
  refuses(`BEGIN; ${c}; SAVEPOINT s; CLOSE c; ROLLBACK TO s; FETCH c; COMMIT;`, missing("FETCH"));
  refuses(`BEGIN; ${c}; SAVEPOINT s; FETCH c; ROLLBACK TO s; FETCH c; COMMIT;`);
});

test("PostgreSQL's refusals of a DECLARE", () => {
  const locked = (options: string) =>
    `BEGIN; DECLARE c ${options} FOR SELECT a FROM t FOR UPDATE; COMMIT;`;
  refuses(
    locked("CURSOR WITH HOLD"),
    "IncompatibleChange: DECLARE c: DECLARE CURSOR WITH HOLD ... FOR UPDATE is not supported",
  );
  refuses(
    locked("SCROLL CURSOR"),
    "IncompatibleChange: DECLARE c: DECLARE SCROLL CURSOR ... FOR UPDATE is not supported",
  );
  refuses(
    locked("INSENSITIVE CURSOR"),
    "IncompatibleChange: DECLARE c: DECLARE INSENSITIVE CURSOR ... FOR UPDATE is not valid",
  );
  refuses(locked("NO SCROLL CURSOR"));
  // A locking clause of a subquery is not the cursor query's.
  refuses(
    "BEGIN; DECLARE c SCROLL CURSOR FOR SELECT * FROM (SELECT a FROM t FOR UPDATE) s; COMMIT;",
  );
  refuses("BEGIN; DECLARE c SCROLL CURSOR FOR SELECT 1 FOR UPDATE; COMMIT;");
  assert.throws(
    () => parse("DECLARE c CURSOR FOR WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d"),
    /data-modifying statements in WITH/,
  );
  refuses(c, "UnmatchedTransaction: DECLARE CURSOR can only be used in transaction blocks");
  assert.equal(
    diagnostics("BEGIN; DECLARE c CURSOR FOR SELECT a FROM u; COMMIT;")[0]!.split(":")[0],
    "UndeclaredTable",
  );
});

test("a DECLARE after COMMIT and a locking query in a read-only transaction", () => {
  refuses(
    `BEGIN; COMMIT; ${held}; FETCH c; MOVE c; CLOSE c;`,
    ...["DECLARE CURSOR", "FETCH", "MOVE", "CLOSE CURSOR"].map(
      (tag) =>
        `StatementAfterCommit: ${tag} comes after COMMIT: the migration runner runs only steps after COMMIT, so write it between BEGIN and COMMIT`,
    ),
  );
  refuses(
    `BEGIN READ ONLY; ${c} FOR UPDATE; COMMIT;`,
    "ReadOnlyTransaction: cannot execute SELECT FOR UPDATE in a read-only transaction",
  );
  refuses(`BEGIN READ ONLY; ${c}; FETCH c; MOVE c; CLOSE c; COMMIT;`);
});

test("PREPARE TRANSACTION refuses a WITH HOLD cursor declared in the transaction", () => {
  const refusal =
    "IncompatibleChange: cannot PREPARE a transaction that has created a cursor WITH HOLD";
  refuses(`BEGIN; ${held}; PREPARE TRANSACTION 'g';`, refusal);
  refuses(`BEGIN; ${held}; CLOSE c; PREPARE TRANSACTION 'g';`);
  refuses(`${held}; BEGIN; PREPARE TRANSACTION 'g'; FETCH c;`);
});

test("a NO SCROLL cursor only scans forward", () => {
  const backward = "IncompatibleChange: FETCH c: cursor can only scan forward";
  const script = (direction: string, scroll: string) =>
    `BEGIN; DECLARE c ${scroll} CURSOR FOR SELECT a FROM t; FETCH ${direction} FROM c; COMMIT;`;
  for (const direction of [
    "PRIOR",
    "LAST",
    "BACKWARD",
    "BACKWARD 0",
    "BACKWARD ALL",
    "FORWARD -1",
    "ABSOLUTE -2",
    "RELATIVE -1",
    "-1",
  ]) {
    refuses(script(direction, "NO SCROLL"), backward);
    refuses(script(direction, "SCROLL"));
    refuses(script(direction, ""));
  }
  for (const direction of [
    "NEXT",
    "FIRST",
    "ALL",
    "0",
    "FORWARD 0",
    "BACKWARD -1",
    "ABSOLUTE 0",
    "ABSOLUTE 2",
    "RELATIVE 0",
  ]) {
    refuses(script(direction, "NO SCROLL"));
  }
});

test("the state of each statement: cursor, position, held", () => {
  const found = cursorsOf(
    parse(
      `BEGIN; ${held}; FETCH 0 c; FETCH c; MOVE 0 c; MOVE ALL c; MOVE c; COMMIT; FETCH ABSOLUTE 0 c; FETCH c;`,
    ),
  );
  const state = (at: number) => [found[at]?.cursor, found[at]?.positioned, found[at]?.held];
  assert.deepEqual([2, 3, 4, 5, 6, 8, 9].map(state), [
    [1, false, false],
    [1, false, false],
    [1, true, false],
    [1, true, false],
    [1, false, false],
    [1, true, true],
    [1, false, true],
  ]);
  assert.deepEqual(found[7]?.kept, [1]);
});

test("each document starts with no cursor", () => {
  const statements = combineDocuments([parse(`${table} ${held};`), parse("FETCH c;")]);
  assert.deepEqual(failures(run(Effect.result(dialect.toDatabaseSchema(statements)))), [
    missing("FETCH"),
  ]);
});

test("DECLARE has its query's flows; FETCH, MOVE and CLOSE none", () => {
  const sql = `${table} BEGIN; ${c}; FETCH c; MOVE c; CLOSE c; COMMIT;`;
  assert.deepEqual(writes(sql, 2), [
    "2 none",
    "3 structure",
    "4 structure",
    "5 structure",
    "6 structure",
  ]);
  const [declared] = flows(sql).filter((flow) => flow.statement === 2);
  const [query] = flows(`${table} BEGIN; SELECT a FROM t;`).filter((flow) => flow.statement === 2);
  assert.deepEqual(declared, query);
});

test("a cursor whose query may write gives its write again", () => {
  const setup = `${table} CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1';`;
  const calling = "CURSOR WITH HOLD FOR SELECT f() FROM t";
  assert.deepEqual(
    writes(
      `${setup} BEGIN; DECLARE c ${calling}; FETCH c; MOVE c; COMMIT AND CHAIN; FETCH c; COMMIT;`,
      3,
    ),
    [
      "3 none every",
      "4 none every",
      "5 none every",
      "6 structure",
      "6 none every",
      "7 none every",
      "8 structure",
    ],
  );
  // Without WITH HOLD the COMMIT runs nothing; an undone cursor writes nothing.
  assert.deepEqual(writes(`${setup} BEGIN; DECLARE c CURSOR FOR SELECT f(); COMMIT;`, 3), [
    "3 none every",
    "4 structure",
  ]);
  assert.deepEqual(writes(`${setup} BEGIN; DECLARE c ${calling}; FETCH c; ROLLBACK;`, 3), [
    "3 structure",
    "4 structure",
    "5 structure",
  ]);
});

test("the set_config calls of a cursor's query may not run exactly once", () => {
  assert.match(
    diagnostics(
      "BEGIN; DECLARE c CURSOR FOR SELECT set_config('search_path', 'o', false); COMMIT;",
    )[0]!,
    /^OpaqueStatement: set_config\('search_path', …\) that may not run exactly once/,
  );
});

test("a cursor's query is told as a data statement of kind query", () => {
  const told: string[] = [];
  run(
    dialect.toDatabaseSchema(parse(`${table} BEGIN; ${c}; COMMIT;`), "after", {
      onDataStatement: (use) => void told.push(`${use.kind} ${use.print}`),
    }),
  );
  assert.deepEqual(told, [`query ${c}`]);
});

const declared = (query: string, setup = "") =>
  `${setup} BEGIN; DECLARE c CURSOR FOR ${query}; FETCH c;`;
const update = (target: string) => `UPDATE ${target} SET b = 'n' WHERE CURRENT OF c;`;

/** The refusals of the script `before`, then the write of `target`, then `COMMIT`. */
const currentOf = (before: string, target = "t") =>
  diagnostics(`${table} ${before} ${update(target)} COMMIT;`);

const refusal = (message: string, target = "t") => [
  `IncompatibleChange: UPDATE public.${target}: cursor "c" ${message}`,
];
const notUpdatable = (target = "t") =>
  refusal(`is not a simply updatable scan of table "${target}"`, target);

test("WHERE CURRENT OF needs a cursor positioned in this transaction", () => {
  assert.deepEqual(currentOf(declared("SELECT * FROM t")), []);
  assert.deepEqual(currentOf("BEGIN;"), [
    'UndeclaredCursor: UPDATE public.t: cursor "c" does not exist',
  ]);
  assert.deepEqual(diagnostics(`${table} DELETE FROM t WHERE CURRENT OF c;`), [
    'UndeclaredCursor: DELETE FROM public.t: cursor "c" does not exist',
  ]);
  const unpositioned = refusal("is not positioned on a row");
  assert.deepEqual(currentOf(`BEGIN; ${c};`), unpositioned);
  assert.deepEqual(currentOf(`BEGIN; ${c}; FETCH ALL FROM c;`), unpositioned);
  assert.deepEqual(
    currentOf(`${held}; FETCH c; BEGIN;`),
    refusal("is held from a previous transaction"),
  );
});

test("a query PostgreSQL never updates through is refused", () => {
  for (const query of [
    "SELECT 1",
    "VALUES (1)",
    "SELECT a FROM t GROUP BY a",
    "SELECT 1 FROM t HAVING true",
    "SELECT DISTINCT * FROM t",
    "SELECT count(*) FROM t",
    "SELECT count(*) OVER () FROM t",
    "SELECT generate_series(1, 2) FROM t",
    "SELECT * FROM t UNION SELECT * FROM t",
    "SELECT * FROM (SELECT DISTINCT * FROM t) s",
    "WITH w AS MATERIALIZED (SELECT * FROM t) SELECT * FROM w",
    "WITH w AS (SELECT * FROM t) SELECT * FROM w, w x",
    "SELECT (SELECT a FROM t LIMIT 1)",
  ]) {
    assert.deepEqual(currentOf(declared(query)), notUpdatable(), query);
  }
});

test("a query the plan decides on is accepted", () => {
  for (const query of [
    "TABLE t",
    "SELECT * FROM t ORDER BY b LIMIT 1",
    "SELECT * FROM t a, t b",
    "SELECT * FROM t UNION ALL SELECT * FROM t",
    "SELECT * FROM (SELECT * FROM t) s",
    "WITH w AS (SELECT * FROM t) SELECT * FROM w",
    "SELECT * FROM t WHERE EXISTS (SELECT 1)",
  ]) {
    assert.deepEqual(currentOf(declared(query)), [], query);
  }
});

test("with a locking clause the target is locked exactly once", () => {
  const u = "CREATE TABLE u (a integer);";
  for (const query of [
    "SELECT * FROM t FOR UPDATE",
    "SELECT * FROM t a, t b FOR SHARE OF a",
    "SELECT * FROM (SELECT * FROM t FOR UPDATE) s",
    "WITH w AS (SELECT * FROM t FOR UPDATE) SELECT * FROM w",
  ]) {
    assert.deepEqual(currentOf(declared(query)), [], query);
  }
  const unlocked = refusal('does not have a FOR UPDATE/SHARE reference to table "t"');
  assert.deepEqual(currentOf(declared("SELECT * FROM t, u FOR UPDATE OF u", u)), unlocked);
  assert.deepEqual(currentOf(declared("SELECT * FROM u FOR UPDATE", u)), unlocked);
  assert.deepEqual(
    currentOf(declared("SELECT * FROM t a, t b FOR UPDATE")),
    refusal('has multiple FOR UPDATE/SHARE references to table "t"'),
  );
});

test("the table is found through views, partitions and children", () => {
  const view = "CREATE VIEW v AS SELECT * FROM t;";
  assert.deepEqual(currentOf(declared("SELECT * FROM v", view)), []);
  assert.deepEqual(currentOf(declared("SELECT * FROM v", view), "v"), [
    "IncompatibleChange: UPDATE public.v: WHERE CURRENT OF on a view is not implemented",
  ]);
  const partitions =
    "CREATE TABLE p (a integer, b text) PARTITION BY RANGE (a); CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (2); CREATE TABLE p2 PARTITION OF p FOR VALUES FROM (2) TO (9);";
  assert.deepEqual(currentOf(declared("SELECT * FROM p", partitions), "p"), []);
  assert.deepEqual(currentOf(declared("SELECT * FROM p", partitions), "p2"), []);
  assert.deepEqual(currentOf(declared("SELECT * FROM p1", partitions), "ONLY p"), []);
  assert.deepEqual(currentOf(declared("SELECT * FROM p1", partitions), "p"), [
    'IncompatibleChange: UPDATE public.p: cursor "c" is not a simply updatable scan of table "p2"',
  ]);
  const inherited = "CREATE TABLE h (b text); CREATE TABLE h1 () INHERITS (h);";
  assert.deepEqual(currentOf(declared("SELECT * FROM h", inherited), "h"), []);
  assert.deepEqual(currentOf(declared("SELECT * FROM ONLY h", inherited), "ONLY h"), []);
  assert.deepEqual(currentOf(declared("SELECT * FROM ONLY h", inherited), "h"), [
    'IncompatibleChange: UPDATE public.h: cursor "c" is not a simply updatable scan of table "h1"',
  ]);
});

test("the cursor is looked up when the statement runs", () => {
  refuses(`PREPARE p AS ${update("t")}`);
  refuses(
    `BEGIN; PREPARE p AS ${update("t")} DECLARE c CURSOR FOR SELECT * FROM t; FETCH c; EXECUTE p; COMMIT;`,
  );
  refuses(
    `PREPARE p AS ${update("t")} EXECUTE p;`,
    'UndeclaredCursor: UPDATE public.t: cursor "c" does not exist',
  );
  refuses(
    "WITH d AS (DELETE FROM t WHERE CURRENT OF c) SELECT 1;",
    'UndeclaredCursor: DELETE FROM public.t: cursor "c" does not exist',
  );
  refuses(
    "CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC DELETE FROM t WHERE CURRENT OF c; END;",
  );
  refuses(
    "CREATE TABLE u (a integer); CREATE RULE r AS ON DELETE TO u DO ALSO DELETE FROM t WHERE CURRENT OF c;",
  );
  // Nothing runs under an unconditional INSTEAD NOTHING.
  refuses(`CREATE RULE r AS ON UPDATE TO t DO INSTEAD NOTHING; ${update("t")}`);
});

test("WHERE CURRENT OF writes the rows of its cursor's reads, not known which", () => {
  const found = (script: string) =>
    flows(`${table} ${script} COMMIT;`).flatMap((flow) =>
      flow._tag === "DataFlow" && flow.write !== "none" ? [flow] : [],
    );
  const columns = (names: readonly string[]) =>
    names.map((column) => ({ column, table: { name: "t", schema: "public" } }));
  const query = declared("SELECT a FROM t WHERE b = 'x'");
  for (const [write, assigned] of [
    ["UPDATE t SET b = 'n'", ["b"]],
    ["DELETE FROM t", []],
  ] as const) {
    const [flow, ...others] = found(`${query} ${write} WHERE CURRENT OF c;`);
    assert.equal(others.length, 0);
    assert.equal(flow!.mayAbort, true);
    assert.deepEqual(flow!.rows.shape, {
      _tag: "Filtered",
      condition: { _tag: "OpaqueCondition", reads: columns(["a", "b"]) },
    });
    assert.deepEqual(flow!.reads, columns(["a", "b"]));
    assert.deepEqual(
      flow!.assignments.map((item) => item.column),
      assigned,
    );
  }
  // A rule's action gets the condition too.
  const rule =
    "CREATE TABLE log (n integer); CREATE RULE r AS ON UPDATE TO t DO ALSO INSERT INTO log VALUES (OLD.a);";
  assert.deepEqual(
    found(`${rule} ${query} ${update("t")}`).map((flow) => flow.rows.shape._tag),
    ["Opaque", "Filtered"],
  );
});

test("the editor shows an undeclared cursor", () => {
  const { shown } = scriptDiagnostics(parse("FETCH c;"));
  assert.deepEqual(
    [...shown.values()].flat().map((item) => item.code),
    ["UndeclaredCursor"],
  );
});
