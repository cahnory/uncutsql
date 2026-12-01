import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { D1ExecutionError } from "../src/error.ts";
import { splitScript } from "../src/script.ts";

const split = (script: string, schema?: readonly string[]) =>
  Effect.runPromise(splitScript(script, schema));

const refusal = async (script: string): Promise<D1ExecutionError> => {
  const error = await Effect.runPromise(
    Effect.match(splitScript(script), { onFailure: (error) => error, onSuccess: () => undefined }),
  );
  assert.ok(error instanceof D1ExecutionError, script);
  return error;
};

test("statements are sent without surrounding trivia; comment-only segments are not sent", async () => {
  const script = [
    "-- UncutSQL migration 3",
    "-- WARNING: rows of p are copied",
    "",
    "/* block */ CREATE TABLE p (id INTEGER PRIMARY KEY, v TEXT DEFAULT '-- not a comment;'); -- done",
    ";;",
    "INSERT INTO p (v) VALUES ('a;b') ;",
    "CREATE TRIGGER t AFTER INSERT ON p BEGIN",
    "  UPDATE p SET v = 'x' WHERE id = new.id;",
    "END;",
    "-- trailing comment only",
    "",
  ].join("\n");
  assert.deepEqual(await split(script), [
    "CREATE TABLE p (id INTEGER PRIMARY KEY, v TEXT DEFAULT '-- not a comment;');",
    "INSERT INTO p (v) VALUES ('a;b') ;",
    "CREATE TRIGGER t AFTER INSERT ON p BEGIN\n  UPDATE p SET v = 'x' WHERE id = new.id;\nEND;",
  ]);
  assert.deepEqual(await split("-- header\n-- only\n/* comments */\n"), []);
  assert.deepEqual(await split(""), []);
});

test("a last statement without ; loses its trailing comments, not a string's --", async () => {
  assert.deepEqual(await split("SELECT 1 -- note"), ["SELECT 1"]);
  assert.deepEqual(await split("SELECT '-- x' /* y */\n-- z\n"), ["SELECT '-- x'"]);
});

test("statements may use objects created earlier in the script or given as the schema", async () => {
  assert.deepEqual(
    await split("ALTER TABLE t ADD COLUMN b; INSERT INTO t (a, b) VALUES (1, 2);", [
      "CREATE TABLE t (a)",
    ]),
    ["ALTER TABLE t ADD COLUMN b;", "INSERT INTO t (a, b) VALUES (1, 2);"],
  );
  // The closure of D1-17: a replacement references another replacement, then both are renamed.
  const closure = [
    'CREATE TABLE "__p" (id INTEGER PRIMARY KEY);',
    'INSERT INTO "__p" (id) SELECT id FROM "p";',
    'CREATE TABLE "__c" (id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES "__p" (id));',
    'INSERT INTO "__c" (id, p_id) SELECT id, p_id FROM "c";',
    'DROP TABLE "c";',
    'DROP TABLE "p";',
    'ALTER TABLE "__p" RENAME TO "p";',
    'ALTER TABLE "__c" RENAME TO "c";',
    "PRAGMA foreign_key_check;",
    'SELECT * FROM "c";',
  ];
  assert.deepEqual(
    await split(closure.join("\n"), [
      "CREATE TABLE p (id INTEGER PRIMARY KEY)",
      "CREATE TABLE c (id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES p (id))",
    ]),
    closure,
  );
});

test("allowed pragmas and reads of temp.sqlite_schema pass", async () => {
  const allowed = [
    "PRAGMA defer_foreign_keys = ON;",
    "PRAGMA defer_foreign_keys;",
    "PRAGMA foreign_key_check;",
    "SELECT * FROM pragma_foreign_key_check(NULL, 'main');",
    "SELECT name FROM temp.sqlite_schema;",
  ];
  assert.deepEqual(await split(allowed.join("\n")), allowed);
});

const refusals: readonly [string, RegExp][] = [
  ["BEGIN;", /transaction control/],
  ["BEGIN IMMEDIATE;", /transaction control/],
  ["COMMIT;", /transaction control/],
  ["END;", /transaction control/],
  ["ROLLBACK;", /transaction control/],
  ["SAVEPOINT s;", /transaction control/],
  ["RELEASE s;", /transaction control/],
  ["ROLLBACK TO s;", /transaction control/],
  ["ATTACH ':memory:' AS other;", /ATTACH/],
  ["DETACH other;", /ATTACH/],
  ["CREATE TEMP TABLE g (a);", /temp objects/],
  ["CREATE TABLE temp.g (a);", /temp objects/],
  ["CREATE TEMP VIEW v AS SELECT 1;", /temp objects/],
  ["PRAGMA foreign_keys = OFF;", /PRAGMA foreign_keys is refused/],
  ["PRAGMA foreign_keys;", /PRAGMA foreign_keys is refused/],
  ["PRAGMA journal_mode = WAL;", /PRAGMA journal_mode is refused/],
  ["SELECT * FROM pragma_table_info('sqlite_schema');", /PRAGMA table_info is refused/],
];

test("refused statements fail with the statement and the reason, nothing being split", async () => {
  for (const [statement, reason] of refusals) {
    const error = await refusal(
      `-- header\nCREATE TABLE a (x);\n${statement}\nCREATE TABLE b (x);`,
    );
    assert.ok(error instanceof D1ExecutionError);
    assert.equal(error.statement, statement);
    assert.match(error.message, reason, statement);
    assert.match(error.message, /^Refused statement: /);
    assert.ok(error.message.endsWith(`\n  ${statement}`), statement);
  }
  const write = await Effect.runPromiseExit(
    splitScript("INSERT INTO temp.t VALUES (1);", ["CREATE TEMP TABLE t (a)"]),
  );
  assert.match(String(write._tag === "Failure" && write.cause), /temp objects are refused/);
});

test("a statement SQLite cannot read fails with its text", async () => {
  const error = await refusal("CREATE TABLE a (x);\nINSERT INTO missing VALUES (1);\nSELECT 1;");
  assert.equal(error.statement, "INSERT INTO missing VALUES (1);");
  assert.match(error.message, /no such table: missing/);
  assert.match((await refusal("SELEC 1;")).message, /syntax error/);
});
