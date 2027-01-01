import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { checkScript, mysqlProfile, splitScript } from "@uncutsql/mysql-driver";
import type { MysqlExecutionError, ScriptStatement } from "@uncutsql/mysql-driver";

import { scriptProtocol, statementTargets } from "../src/script.ts";

const split = (source: string) => Effect.runSync(splitScript(source)).map(({ sql }) => sql);
const check = (source: string): readonly ScriptStatement[] => Effect.runSync(checkScript(source));

const failure = (effect: Effect.Effect<unknown, MysqlExecutionError>): string => {
  const error = Effect.runSync(Effect.flip(effect));
  assert.equal(error._tag, "MysqlExecutionError");
  assert.match(error.message, /^Invalid migration script: /);
  return error.message;
};

test("splits at semicolons outside strings, identifiers and comments", () => {
  assert.deepEqual(split("CREATE DATABASE a;\n\nCREATE DATABASE b;"), [
    "CREATE DATABASE a",
    "CREATE DATABASE b",
  ]);
  // Backslash escapes and doubled quotes in strings.
  assert.deepEqual(split(String.raw`DO 'it\'s; fine';DO 'a'';b'`), [
    String.raw`DO 'it\'s; fine'`,
    "DO 'a'';b'",
  ]);
  assert.deepEqual(split(String.raw`DO '\\';DO 1`), [String.raw`DO '\\'`, "DO 1"]);
  // Doubled backticks in identifiers; a backslash does not escape there.
  assert.deepEqual(split("CREATE TABLE `a``;b` (x INT);DROP TABLE `c\\`"), [
    "CREATE TABLE `a``;b` (x INT)",
    "DROP TABLE `c\\`",
  ]);
  // `#` and `-- ` comments, and block comments.
  assert.deepEqual(split("DO 1 # ;\n; DO 2 /* ; */; DO 3"), ["DO 1", "DO 2", "DO 3"]);
  assert.deepEqual(split("DO 1 -- ;\nDO 2;"), ["DO 1 -- ;\nDO 2"]);
  // `--x` is not a comment: the semicolon after it ends the statement.
  assert.deepEqual(split("DO 1 --;\nDO 2"), ["DO 1 --", "DO 2"]);
  assert.deepEqual(split("DO 1--x;DO 2"), ["DO 1--x", "DO 2"]);
  // The CLI's header lines are trivia, and empty statements are skipped.
  const up = `-- uncutsql-chain v1 root ${"a".repeat(64)}\n;;CREATE DATABASE a;\n`;
  assert.deepEqual(split(up), ["CREATE DATABASE a"]);
  assert.deepEqual(split("DROP DATABASE a;"), ["DROP DATABASE a"]);
});

test("refuses double quotes, version comments, optimizer hints and unterminated tokens", () => {
  assert.match(failure(splitScript('DO "a"')), /double quotes are not supported/);
  assert.match(failure(splitScript("CREATE TABLE t /*!50100 x */ (a INT)")), /version comments/);
  assert.match(failure(splitScript("DO /*+ BKA(t) */ 1")), /optimizer hints/);
  assert.match(failure(splitScript("DO 1 /* x")), /unterminated block comment/);
  assert.match(failure(splitScript("DO 'a")), /unterminated string literal/);
  assert.match(failure(splitScript(String.raw`DO 'a\'`)), /unterminated string literal/);
  assert.match(failure(splitScript("DROP TABLE `a")), /unterminated quoted identifier/);
});

test("allows the statements of generated migrations", () => {
  const allowed = [
    "CREATE DATABASE app",
    "ALTER DATABASE app DEFAULT CHARACTER SET utf8mb4",
    "DROP DATABASE app",
    "CREATE TABLE app.t (a INT, CONSTRAINT c CHECK (a LIKE 'x%'), b INT AS (a + 1))",
    "CREATE TABLE IF NOT EXISTS `t` (a INT) ENGINE = InnoDB",
    "CREATE TABLE p (a INT) PARTITION BY RANGE (a) (PARTITION p0 VALUES LESS THAN (10))",
    "DROP TABLE t",
    "RENAME TABLE a TO b",
    "ALTER TABLE t ADD COLUMN b INT",
    "CREATE VIEW v AS SELECT a FROM t",
    "CREATE VIEW v AS SELECT a FROM t WITH LOCAL CHECK OPTION",
    "CREATE SQL SECURITY INVOKER VIEW v AS SELECT a FROM t",
    "create sql security definer view v as select a from t",
    "DROP VIEW v",
  ];
  assert.deepEqual(
    check(allowed.join(";\n")).map(({ sql }) => sql),
    allowed,
  );
});

test("refuses every other statement", () => {
  const refused = [
    "CREATE TEMPORARY TABLE t (a INT)",
    "CREATE TABLE t LIKE u",
    "CREATE TABLE t (LIKE u)",
    "CREATE TABLE t SELECT 1",
    "CREATE TABLE t (a INT) AS SELECT 1 AS a",
    "CREATE TABLE t (SELECT 1)",
    "CREATE TABLE t TABLE u",
    "CREATE TABLE t VALUES ROW(1)",
    "DROP TEMPORARY TABLE t",
    "CREATE OR REPLACE VIEW v AS SELECT 1",
    "CREATE ALGORITHM = MERGE VIEW v AS SELECT 1",
    "CREATE SQL SECURITY OWNER VIEW v AS SELECT 1",
    "CREATE SQL SECURITY INVOKER TABLE t (a INT)",
    "CREATE INDEX i ON t (a)",
    "DROP INDEX i ON t",
    "START TRANSACTION",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
    "SAVEPOINT s",
    "XA START 'x'",
    "SET foreign_key_checks = 0",
    "USE app",
    "LOCK TABLES t WRITE",
    "UNLOCK TABLES",
    "FLUSH TABLES",
    "DELIMITER //",
    "CALL p()",
    "DO 1",
    "PREPARE s FROM 'SELECT 1'",
    "INSERT t VALUES (1)",
    "INSERT IGNORE INTO t VALUES (1)",
    "INSERT LOW_PRIORITY INTO t VALUES (1)",
    "INSERT INTO t VALUE (1)",
    "INSERT INTO t SET a = 1",
    "INSERT INTO t SELECT a FROM u",
    "INSERT INTO t (SELECT a FROM u)",
    "INSERT INTO t (a) SELECT a FROM u",
    "INSERT INTO t TABLE u",
    "INSERT INTO t WITH c AS (SELECT 1) SELECT * FROM c",
    "INSERT INTO t PARTITION (p0) VALUES (1)",
    "INSERT INTO t VALUES (1) AS new",
    "INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 2",
    "INSERT INTO t VALUES (1) RETURNING a",
    "INSERT INTO t VALUES (1),",
    "REPLACE INTO t VALUES (1)",
    "UPDATE IGNORE t SET a = 1",
    "UPDATE LOW_PRIORITY t SET a = 1",
    "UPDATE t, u SET t.a = u.a",
    "UPDATE t JOIN u ON t.a = u.a SET t.a = 1",
    "UPDATE t PARTITION (p0) SET a = 1",
    "UPDATE t SET a = 1 ORDER BY a",
    "UPDATE t SET a = 1 WHERE a = 2 LIMIT 1",
    // `UPDATE … RETURNING` is not refused here: the server refuses that clause with a syntax error.
    "UPDATE t SET t.order = 1 ORDER BY a",
    "DELETE IGNORE FROM t",
    "DELETE QUICK FROM t",
    "DELETE t FROM t",
    "DELETE FROM t, u USING t",
    "DELETE FROM t USING t",
    "DELETE FROM t AS x",
    "DELETE FROM t PARTITION (p0)",
    "DELETE FROM t ORDER BY a",
    "DELETE FROM t WHERE a = 1 LIMIT 1",
    "DELETE FROM t WHERE t.limit = 1 LIMIT 1",
    "TRUNCATE t, u",
    "TRUNCATE TABLE t CASCADE",
    "SELECT 1",
    "GRANT ALL ON *.* TO u",
    "CREATE USER u",
    // DECLARE EXTERNAL stays out of the script allowlist: externals are declared in the desired
    // model, never executed as migration SQL.
    "DECLARE EXTERNAL TABLE app.t (id INT)",
  ];
  for (const sql of refused) {
    assert.match(
      failure(checkScript(`CREATE DATABASE a;\n${sql};`)),
      /statement 2 is not allowed in a migration: /,
      sql,
    );
  }
});

test("allows the single-table data statements and names what they write", () => {
  const statements = check(
    [
      "INSERT INTO t VALUES (1, 'a;b'), (2, ')')",
      "insert into app.`T x` (a, b) values (1, (2))",
      "UPDATE T SET a = a + 1, b = 'limit' WHERE (a > 0)",
      "UPDATE app.t AS x SET x.a = 1",
      "UPDATE t SET t.order = 1 WHERE t.limit = 2",
      "UPDATE t SET returning = 1 WHERE returning = 2",
      "DELETE FROM t",
      "DELETE FROM app.t WHERE a = 1",
      "DELETE FROM t WHERE t.order = 1",
      "TRUNCATE t",
      "TRUNCATE TABLE app.t",
    ].join(";\n"),
  );
  assert.deepEqual(
    statements.map(({ write }) => write),
    [
      { table: "t" },
      { database: "app", table: "T x" },
      { table: "T" },
      { database: "app", table: "t" },
      { table: "t" },
      { table: "t" },
      { table: "t" },
      { database: "app", table: "t" },
      { table: "t" },
      undefined,
      undefined,
    ],
  );
});

test("refuses data statements on the uncutsql tables", () => {
  for (const sql of [
    "INSERT INTO __uncutsql_migrations VALUES (1)",
    "UPDATE `__uncutsql_progress` SET statements_done = 0",
    "DELETE FROM app.__UNCUTSQL_PROGRESS",
    "TRUNCATE TABLE __uncutsql_migrations",
  ]) {
    assert.match(failure(checkScript(sql)), /cannot access the uncutsql table __uncutsql_/, sql);
  }
  assert.match(failure(checkScript("DELETE FROM __uncutsql_x")), /reserved identifier/);
});

test("recognizes the exact guard forms of Decision 4", () => {
  const [table, column, quoted] = check(
    [
      "ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE)",
      "ALTER TABLE app.account ADD CONSTRAINT __uncutsql_guard_2 CHECK (note IS NULL)",
      "alter table `app`.`a b` add constraint `__uncutsql_guard_10` check (`n``x` is null)",
      "DROP TABLE audit",
    ].join(";\n"),
  );
  assert.deepEqual(table?.guard, {
    constraint: "__uncutsql_guard_1",
    kind: "drop",
    table: "audit",
  });
  assert.deepEqual(column?.guard, {
    constraint: "__uncutsql_guard_2",
    kind: "drop",
    table: "app.account",
  });
  assert.deepEqual(quoted?.guard, {
    constraint: "`__uncutsql_guard_10`",
    kind: "drop",
    table: "`app`.`a b`",
  });
});

test("recognizes the type-change guard and the DROP CHECK that removes guards", () => {
  const statements = check(
    [
      "ALTER TABLE app.t ADD CONSTRAINT __uncutsql_guard_1 CHECK (CAST(`c` AS SIGNED) = `c` AND `c` <> ')')",
      "alter table `a b` add constraint `__uncutsql_guard_2` check ((a > 0) OR b = 'x (')",
      "ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_3 CHECK (TRUE)",
      "ALTER TABLE t DROP CHECK __uncutsql_guard_1, DROP CHECK __uncutsql_guard_2, MODIFY COLUMN c SMALLINT",
      "ALTER TABLE `app`.`t` DROP CHECK `__uncutsql_guard_3`",
    ].join(";\n"),
  );
  assert.deepEqual(
    statements.map(({ guard }) => guard),
    [
      { constraint: "__uncutsql_guard_1", kind: "type_change", table: "app.t" },
      { constraint: "`__uncutsql_guard_2`", kind: "type_change", table: "`a b`" },
      { constraint: "__uncutsql_guard_3", kind: "type_change", table: "t" },
      undefined,
      undefined,
    ],
  );
});

test("refuses near-miss guard forms", () => {
  const nearMisses = [
    "ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_0 CHECK (FALSE)",
    "ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_x CHECK (TRUE)",
    "ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE), DROP COLUMN a",
    "ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_1 CHECK (a > 0), DROP COLUMN a",
    "ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_1 CHECK (a > 0) foo",
    "ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_1 CHECK (__uncutsql_x IS NULL)",
    "ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_1 CHECK (a > __uncutsql_guard_2)",
    "ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE) ENFORCED",
    "ALTER TABLE audit ADD CONSTRAINT __uncutsql_other CHECK (a > 0)",
    "ALTER TABLE audit DROP CHECK __uncutsql_other",
    "ALTER TABLE audit DROP CHECK __uncutsql_guard_0",
    "ALTER TABLE audit DROP CHECK (__uncutsql_guard_1)",
    "ALTER TABLE audit DROP INDEX __uncutsql_guard_1",
    "ALTER TABLE audit DROP CONSTRAINT __uncutsql_guard_1",
    "ALTER TABLE __uncutsql_x ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE)",
    "ALTER TABLE __uncutsql_x DROP CHECK __uncutsql_guard_1",
    "CREATE TABLE t (a INT, CONSTRAINT __uncutsql_guard_1 CHECK (FALSE))",
  ];
  for (const sql of nearMisses) {
    assert.match(failure(checkScript(sql)), /reserved identifier|uncutsql table/, sql);
  }
});

test("refuses the type-change guard and DROP CHECK without data statements", () => {
  const withoutData = scriptProtocol(mysqlProfile.trivia, false);
  for (const sql of [
    "ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (a > 0)",
    "ALTER TABLE t DROP CHECK __uncutsql_guard_1, MODIFY COLUMN c SMALLINT",
  ]) {
    assert.match(failure(withoutData.checkScript(sql)), /reserved identifier/, sql);
  }
  // The drop guards of Decision 4 are recognized as before.
  assert.equal(
    Effect.runSync(
      withoutData.checkScript("ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE)"),
    )[0]?.guard?.kind,
    "drop",
  );
});

test("refuses the history and progress tables and other reserved identifiers", () => {
  for (const sql of [
    "CREATE TABLE __uncutsql_migrations (a INT)",
    "DROP TABLE `__uncutsql_progress`",
    "ALTER TABLE app.__UNCUTSQL_MIGRATIONS ADD COLUMN a INT",
    "ALTER TABLE __uncutsql_migrations ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE)",
  ]) {
    assert.match(failure(checkScript(sql)), /cannot access the uncutsql table __uncutsql_/, sql);
  }
  assert.match(
    failure(checkScript("CREATE DATABASE a;\nCREATE TABLE `__uncutsql_x` (a INT)")),
    /statement 2 uses the reserved identifier "__uncutsql_x"/,
  );
  // Strings and comments are not identifiers.
  assert.equal(
    check("CREATE TABLE t (a VARCHAR(9) DEFAULT '__uncutsql_x') -- __uncutsql_y").length,
    1,
  );
});

const temporaryStatements = [
  "ALTER TABLE t RENAME COLUMN c TO __uncutsql_old_c",
  "RENAME TABLE app.t TO app.`__UNCUTSQL_OLD_t`",
  "CREATE TABLE t (a INT, CONSTRAINT __uncutsql_old_t_chk CHECK (a > 0))",
  "ALTER TABLE t DROP INDEX __uncutsql_old_k, DROP COLUMN __uncutsql_old_c",
  "CREATE VIEW v AS SELECT __uncutsql_old_c FROM __uncutsql_old_t",
  "DROP VIEW __uncutsql_old_v",
  "DROP TABLE __uncutsql_old_t",
  "INSERT INTO __uncutsql_old_t (__uncutsql_old_c) VALUES (1)",
  "UPDATE t SET c = __uncutsql_old_c",
  "UPDATE app.__uncutsql_old_t SET a = 1",
  "DELETE FROM __uncutsql_old_t WHERE __uncutsql_old_c IS NULL",
  "TRUNCATE TABLE __uncutsql_old_t",
  "ALTER TABLE __uncutsql_old_t ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE)",
  "ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_2 CHECK (__uncutsql_old_c IS NULL)",
  "ALTER TABLE __uncutsql_old_t ADD CONSTRAINT __uncutsql_guard_3 CHECK (__uncutsql_old_c < 9)",
  "ALTER TABLE __uncutsql_old_t DROP CHECK __uncutsql_guard_3",
];

test("allows temporary names in every statement form", () => {
  const statements = check(temporaryStatements.join(";\n"));
  assert.equal(statements.length, temporaryStatements.length);
  assert.deepEqual(
    statements.flatMap(({ guard }) => (guard === undefined ? [] : [guard.kind])),
    ["drop", "drop", "type_change"],
  );
  assert.deepEqual(statements[9]?.write, { database: "app", table: "__uncutsql_old_t" });
  assert.deepEqual(statementTargets("RENAME TABLE t TO __uncutsql_old_t", "app"), {
    databases: [],
    relations: ["<default>.t", "<default>.__uncutsql_old_t"],
  });
});

test("refuses temporary names without data statements", () => {
  const withoutData = scriptProtocol(mysqlProfile.trivia, false);
  for (const sql of temporaryStatements) {
    assert.match(failure(withoutData.checkScript(sql)), /reserved identifier/, sql);
  }
});

test("keeps the other reserved names refused beside temporary ones", () => {
  for (const sql of [
    "UPDATE __uncutsql_migrations SET a = __uncutsql_old_a",
    "ALTER TABLE __uncutsql_old_t RENAME TO __uncutsql_progress",
    "ALTER TABLE t RENAME COLUMN __uncutsql_old_c TO __uncutsql_new_c",
    "ALTER TABLE t DROP COLUMN __uncutsql_old",
    "ALTER TABLE __uncutsql_old_t DROP INDEX __uncutsql_guard_1",
    "CREATE TABLE __uncutsql_old_t (a INT, CONSTRAINT __uncutsql_guard_1 CHECK (FALSE))",
  ]) {
    assert.match(failure(checkScript(sql)), /reserved identifier|uncutsql table/, sql);
  }
});
