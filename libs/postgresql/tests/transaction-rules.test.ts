// PostgreSQL's transaction-block rules, in every document (ADR 0075 Decision 4).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { SchemaDiffError } from "@uncutsql/core";
import type { DiffDiagnostic } from "@uncutsql/core";
import { dialect, languageService } from "@uncutsql/postgresql";

const replay = (text: string) => Effect.flatMap(dialect.parse(text), dialect.toDatabaseSchema);

const diagnostics = (text: string): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(Effect.result(replay(text)));
  if (result._tag === "Success") {
    return [];
  }
  assert.ok(result.failure instanceof SchemaDiffError, String(result.failure));
  return result.failure.diagnostics;
};

const codes = (text: string) =>
  diagnostics(text).map(({ code, statement }) => `${code}@${statement}`);

const table = "CREATE TABLE public.t (a integer, b text);";
const enumType = "CREATE TYPE public.s AS ENUM ('a');";

test("a data statement between BEGIN and COMMIT, or without an envelope, is accepted", () => {
  assert.deepEqual(codes(`${table}\nBEGIN;\nINSERT INTO public.t (a) SELECT 1;\nCOMMIT;`), []);
  assert.deepEqual(codes(`${table}\nINSERT INTO public.t (a) SELECT 1;`), []);
});

test("a label added in the transaction and used by an INSERT names the rebuild and two migrations", () => {
  const sql = `${enumType}\nCREATE TABLE public.t (a public.s);\nBEGIN;\nALTER TYPE public.s ADD VALUE 'b';\nINSERT INTO public.t (a) SELECT 'b';\nCOMMIT;`;
  assert.deepEqual(codes(sql), ["NewEnumValueUsed@4"]);
  const { message } = diagnostics(sql)[0]!;
  assert.match(message, /'b'/);
  assert.match(message, /Rebuild the type/);
  assert.match(message, /two migrations/);
});

test("a cast and a comparison with an added label are diagnosed; an old label is not", () => {
  const head = `${enumType}\nCREATE TABLE public.t (a public.s);\nBEGIN;\nALTER TYPE public.s ADD VALUE 'b';\n`;
  assert.deepEqual(
    codes(
      `${head}INSERT INTO public.t (a) SELECT x.a FROM public.t AS x WHERE x.a = 'b';\nCOMMIT;`,
    ),
    ["NewEnumValueUsed@4"],
  );
  assert.deepEqual(
    codes(`${head}INSERT INTO public.t (a) SELECT CAST('b' AS public.s);\nCOMMIT;`),
    ["NewEnumValueUsed@4"],
  );
  assert.deepEqual(codes(`${head}INSERT INTO public.t (a) SELECT 'a';\nCOMMIT;`), []);
});

test("RETURNING reads an added label of the old and new rows", () => {
  const head = `${enumType}\nCREATE TABLE public.t (a public.s);\nBEGIN;\nALTER TYPE public.s ADD VALUE 'b';\n`;
  for (const written of [
    "DELETE FROM public.t RETURNING old.a = 'b'",
    "UPDATE public.t SET a = 'a' RETURNING WITH (NEW AS n) n.a = 'b'",
    "INSERT INTO public.t DEFAULT VALUES RETURNING a = 'b'",
  ]) {
    assert.deepEqual(codes(`${head}${written};\nCOMMIT;`), ["NewEnumValueUsed@4"], written);
  }
});

const after = (sql: string) => `BEGIN;\n${table}\nCOMMIT;\n${sql};`;

test("a statement after COMMIT that is not a step is StatementAfterCommit", () => {
  for (const [sql, subject] of [
    ["INSERT INTO public.t (a) SELECT 1", "INSERT INTO public.t"],
    ["CREATE TABLE public.u (a integer)", "CREATE TABLE"],
    ["CREATE INDEX i ON public.t (a)", "CREATE INDEX"],
    ["DROP TABLE public.t", "DROP TABLE"],
    ["COMMENT ON TABLE public.t IS 'x'", "COMMENT"],
    ["ALTER SYSTEM SET work_mem = '1MB'", "ALTER SYSTEM"],
  ] as const) {
    assert.deepEqual(codes(after(sql)), ["StatementAfterCommit@3"], sql);
    assert.equal(
      diagnostics(after(sql))[0]!.message,
      `${subject} comes after COMMIT: the migration runner runs only steps after COMMIT, so write it between BEGIN and COMMIT`,
    );
  }
});

test("a second transaction after the envelope is StatementAfterCommit", () => {
  assert.deepEqual(codes(after("BEGIN; CREATE TABLE public.u (a integer); COMMIT")), [
    "StatementAfterCommit@3",
    "StatementAfterCommit@4",
    "StatementAfterCommit@5",
  ]);
});

test("the steps are accepted after COMMIT", () => {
  const partitioned =
    "CREATE TABLE public.p (a integer) PARTITION BY LIST (a);\nCREATE TABLE public.p1 PARTITION OF public.p FOR VALUES IN (1);";
  const script = `BEGIN;\n${table}\n${partitioned}\nCOMMIT;
CREATE INDEX CONCURRENTLY i ON public.t (a);
COMMENT ON INDEX public.i IS 'x';
DROP INDEX CONCURRENTLY public.i;
ALTER TABLE public.p DETACH PARTITION public.p1 CONCURRENTLY;
VACUUM;
VACUUM (FULL, ANALYZE) public.t;
ANALYZE public.t (a);
CLUSTER;
CREATE INDEX CONCURRENTLY j ON public.t (a);
CLUSTER public.t USING j;
REINDEX TABLE public.t;
REINDEX SCHEMA public;
REINDEX DATABASE;
REINDEX SYSTEM;
REINDEX TABLE CONCURRENTLY public.t;`;
  assert.deepEqual(codes(script), []);
});

test("an unmatched statement after the envelope has that one code", () => {
  for (const sql of [
    "COMMIT",
    "ROLLBACK",
    "SAVEPOINT s",
    "RELEASE s",
    "ROLLBACK TO s",
    "LOCK TABLE public.t IN ACCESS EXCLUSIVE MODE",
  ]) {
    assert.deepEqual(codes(after(sql)), ["UnmatchedTransaction@3"], sql);
  }
});

test("the forms refused outside a transaction block are accepted inside one", () => {
  for (const sql of [
    "LOCK TABLE public.t IN ACCESS EXCLUSIVE MODE",
    "SAVEPOINT s; RELEASE s",
    "SAVEPOINT s; ROLLBACK TO s",
    "COMMIT AND CHAIN",
    "ROLLBACK AND CHAIN",
  ]) {
    assert.deepEqual(codes(`${table}\nBEGIN; ${sql}; COMMIT;`), [], sql);
  }
});

const partitioned = `CREATE TABLE public.p (a integer) PARTITION BY LIST (a);
CREATE TABLE public.p1 PARTITION OF public.p FOR VALUES IN (1);`;
const subscribed = (parameters: string) =>
  `CREATE SUBSCRIPTION s CONNECTION 'dbname=x' PUBLICATION p WITH (${parameters});`;
const disabled = subscribed("connect = false");
const enabled = `${subscribed("connect = false")} ALTER SUBSCRIPTION s ENABLE;`;
const database = "CREATE DATABASE d;";
const space = "CREATE TABLESPACE sp LOCATION '/tmp/sp';";

/** The form, what it needs, and PostgreSQL's words for it. */
const blocked: readonly (readonly [sql: string, before: string, what: string])[] = [
  ["CREATE INDEX CONCURRENTLY i ON public.t (a)", table, "CREATE INDEX CONCURRENTLY"],
  [
    "DROP INDEX CONCURRENTLY public.i",
    `${table} CREATE INDEX i ON public.t (a);`,
    "DROP INDEX CONCURRENTLY",
  ],
  [
    "ALTER TABLE public.p DETACH PARTITION public.p1 CONCURRENTLY",
    partitioned,
    "ALTER TABLE ... DETACH CONCURRENTLY",
  ],
  ["CREATE DATABASE e", "", "CREATE DATABASE"],
  ["DROP DATABASE d", database, "DROP DATABASE"],
  ["ALTER DATABASE d SET TABLESPACE sp", `${database} ${space}`, "ALTER DATABASE SET TABLESPACE"],
  ["CREATE TABLESPACE other LOCATION '/tmp/other'", "", "CREATE TABLESPACE"],
  ["DROP TABLESPACE sp", space, "DROP TABLESPACE"],
  ["ALTER SYSTEM SET work_mem = '1MB'", "", "ALTER SYSTEM"],
  [
    subscribed("enabled = false").slice(0, -1),
    "",
    "CREATE SUBSCRIPTION ... WITH (create_slot = true)",
  ],
  ["ALTER SUBSCRIPTION s REFRESH PUBLICATION", enabled, "ALTER SUBSCRIPTION ... REFRESH"],
  ["ALTER SUBSCRIPTION s SET PUBLICATION q", enabled, "ALTER SUBSCRIPTION with refresh"],
  ["ALTER SUBSCRIPTION s ADD PUBLICATION q", enabled, "ALTER SUBSCRIPTION with refresh"],
  [
    "ALTER SUBSCRIPTION s DROP PUBLICATION p",
    `${subscribed("connect = false").replace("PUBLICATION p", "PUBLICATION p, q")} ALTER SUBSCRIPTION s ENABLE;`,
    "ALTER SUBSCRIPTION with refresh",
  ],
  [
    "ALTER SUBSCRIPTION s SET (failover = false)",
    disabled,
    "ALTER SUBSCRIPTION ... SET (failover)",
  ],
  [
    "ALTER SUBSCRIPTION s SET (two_phase = false)",
    disabled,
    "ALTER SUBSCRIPTION ... SET (two_phase)",
  ],
  ["DROP SUBSCRIPTION s", disabled, "DROP SUBSCRIPTION"],
];

for (const [sql, before, what] of blocked) {
  test(`${sql} is refused in a transaction block only`, () => {
    for (const script of [`${before}\nBEGIN;\n${sql};\nCOMMIT;`, `${before}\nBEGIN;\n${sql};`]) {
      const found = diagnostics(script);
      assert.deepEqual(
        found.map(({ code }) => code),
        ["InTransactionBlock"],
        script,
      );
      assert.ok(found[0]!.message.startsWith(`${what} cannot run inside a transaction block`));
    }
    assert.deepEqual(codes(`${before}\n${sql};`), [], "without BEGIN");
    assert.deepEqual(codes(`${before}\nBEGIN; ROLLBACK;\n${sql};`), [], "after a rollback");
  });
}

test("subscription forms that change nothing remote run in a block", () => {
  const inBlock = (before: string, sql: string) => codes(`${before}\nBEGIN; ${sql}; COMMIT;`);
  assert.deepEqual(inBlock("", subscribed("connect = false").slice(0, -1)), []);
  assert.deepEqual(
    inBlock("", subscribed("create_slot = false, enabled = false").slice(0, -1)),
    [],
  );
  assert.deepEqual(inBlock(disabled, "ALTER SUBSCRIPTION s SET (two_phase = true)"), []);
  assert.deepEqual(
    inBlock(enabled, "ALTER SUBSCRIPTION s SET PUBLICATION q WITH (refresh = false)"),
    [],
  );
  const slotless = `${disabled} ALTER SUBSCRIPTION s SET (slot_name = NONE);`;
  assert.deepEqual(inBlock(slotless, "DROP SUBSCRIPTION s"), []);
  assert.deepEqual(inBlock("", "DROP SUBSCRIPTION IF EXISTS s"), []);
});

test("the engine's first refusal is the only one", () => {
  const codesIn = (sql: string) => diagnostics(`BEGIN;\n${sql};\nCOMMIT;`).map(({ code }) => code);
  // Refused before the object is looked up.
  assert.deepEqual(codesIn("DROP DATABASE nothing"), ["InTransactionBlock"]);
  assert.deepEqual(codesIn("DROP TABLESPACE nothing"), ["InTransactionBlock"]);
  assert.deepEqual(codesIn("DROP INDEX CONCURRENTLY public.nothing"), ["InTransactionBlock"]);
  // Refused after.
  assert.deepEqual(codesIn("DROP SUBSCRIPTION nothing"), ["UndeclaredSubscription"]);
  assert.deepEqual(codesIn("ALTER SUBSCRIPTION nothing REFRESH PUBLICATION"), [
    "UndeclaredSubscription",
  ]);
});

test("a label added in a transaction without COMMIT is not usable in it", () => {
  const sql = `${enumType}\nCREATE TABLE public.t (a public.s);\nBEGIN;\nALTER TYPE public.s ADD VALUE 'b';\nINSERT INTO public.t (a) SELECT 'b';`;
  assert.deepEqual(codes(sql), ["NewEnumValueUsed@4"]);
  const chained = `${enumType}\nCREATE TABLE public.t (a public.s);\nBEGIN;\nALTER TYPE public.s ADD VALUE 'b';\nCOMMIT AND CHAIN;\nINSERT INTO public.t (a) SELECT 'b';`;
  assert.deepEqual(codes(chained), []);
});

test("the language service shows the block codes at their statement", () => {
  for (const [source, start, text] of [
    [`BEGIN;\nCREATE DATABASE d;\nCOMMIT;`, "CREATE DATABASE", "cannot run inside"],
    [after("DROP TABLE public.t"), "DROP TABLE", "comes after COMMIT"],
    ["SAVEPOINT s;", "SAVEPOINT", "can only be used in transaction blocks"],
  ] as const) {
    const found = languageService.analyze(source).diagnostics;
    assert.equal(found.length, 1, source);
    assert.equal(found[0]!.start, source.indexOf(start));
    assert.ok(found[0]!.message.includes(text), found[0]!.message);
  }
});
