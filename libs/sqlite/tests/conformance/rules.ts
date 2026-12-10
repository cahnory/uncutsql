// The rule corpus of the SQLite grammar (ADR 0002 Decision 5): accepted and rejected inputs for
// every rule, shared with the test-only mini-dialect. A derived grammar extends `sqliteCorpus`.
// Exported in development only, through `@uncutsql/sqlite/conformance`.
import type { RuleCorpus, RuleFixture } from "@uncutsql/conformance";

const query = {
  accepted: [
    "SELECT a, b + 1 AS c FROM t WHERE a IN (SELECT x FROM u) ORDER BY a DESC LIMIT 2",
    "WITH c AS (SELECT 1 AS n) SELECT n FROM c UNION ALL VALUES (2)",
  ],
  rejected: ["SELECT", "SELECT 1 FROM", "SELECT 1 UNION"],
};
const createTableSource = `CREATE TABLE "t" ("id" INTEGER PRIMARY KEY, "a" TEXT NOT NULL DEFAULT 'x' CHECK ("a" <> ''), UNIQUE ("a"))`;
const createTableAsSource = `CREATE TABLE "t2" AS SELECT 1 AS "n"`;

/** Inputs that both the SQLite grammar and the mini-dialect read the same way. */
export const shared: RuleCorpus = {
  columnConstraint: {
    accepted: ["NOT NULL", `CONSTRAINT "c" CHECK (a > 0)`, "DEFAULT -1", "DEFAULT (1 + 2)"],
    rejected: ["NOT", "CHECK a", "DEFAULT (a)"],
  },
  "columnConstraints.Check": {
    accepted: ["CHECK (a > 0 AND b IN (1, 2))"],
    rejected: ["CHECK a > 0", "CHECK ()"],
  },
  "columnConstraints.Default": {
    accepted: ["DEFAULT 1", "DEFAULT 'a'", "DEFAULT CURRENT_TIME", "DEFAULT (1 + abs(-2))"],
    rejected: ["DEFAULT (a)", "DEFAULT", "DEFAULT (?)"],
  },
  "columnConstraints.Generated": {
    accepted: ["GENERATED ALWAYS AS (a + 1) STORED", "AS (a * 2)"],
    rejected: ["GENERATED ALWAYS AS a", "AS ()"],
  },
  "columnConstraints.NotNull": {
    accepted: ["NOT NULL", "NOT NULL ON CONFLICT IGNORE"],
    rejected: ["NOT", "NULL NOT"],
  },
  "columnConstraints.PrimaryKey": {
    accepted: ["PRIMARY KEY", "PRIMARY KEY DESC AUTOINCREMENT"],
    rejected: ["PRIMARY", "KEY PRIMARY"],
  },
  "columnConstraints.References": {
    accepted: [`REFERENCES "u" ("id") ON DELETE CASCADE`],
    rejected: ["REFERENCES", "REFERENCES (id)"],
  },
  "columnConstraints.Unique": {
    accepted: ["UNIQUE", "UNIQUE ON CONFLICT REPLACE"],
    rejected: ["UNIQ", "UNIQUE ON"],
  },
  columnDefinition: {
    accepted: [`"a" INTEGER NOT NULL DEFAULT 0`, `"b"`, `"c" VARCHAR(10) UNIQUE`],
    rejected: [`"a" INTEGER NOT`, `"a" DEFAULT`],
  },
  createTable: {
    accepted: [`${createTableSource};`, `CREATE TEMP TABLE IF NOT EXISTS "t" ("a") STRICT;`],
    rejected: [`CREATE TABLE "t";`, `${createTableAsSource};`],
  },
  createTableBodyGrammar: {
    accepted: [createTableSource],
    rejected: [`${createTableSource};`, createTableAsSource],
  },
  createTableGrammar: {
    accepted: [`${createTableSource};`],
    rejected: [`CREATE TABLE "t" ()`, `${createTableAsSource};`],
  },
  createTableStatement: {
    accepted: [`${createTableSource};`, `${createTableAsSource};`],
    rejected: [`CREATE TABLE "t";`, `CREATE TABLE "t" AS;`],
  },
  createTableStatementBodyGrammar: {
    accepted: [createTableSource, createTableAsSource],
    rejected: [`${createTableSource};`, `CREATE TABLE "t" AS`],
  },
  createTableStatementGrammar: {
    accepted: [`${createTableSource};`, `${createTableAsSource};`],
    rejected: [`CREATE TABLE "t" ();`, `CREATE "t" ("a");`],
  },
  expression: {
    accepted: [
      "a + 1 * 2",
      "CASE WHEN a THEN 1 ELSE 2 END",
      "x IN (SELECT 1) AND EXISTS (SELECT 2)",
      "-(1 + 2) COLLATE nocase",
      "sum(a) OVER (PARTITION BY b ORDER BY c)",
    ],
    rejected: ["1 +", "CASE END", "(1, "],
  },
  from: {
    accepted: [`"t"`, `"t", "u" AS "v"`, `"t" LEFT JOIN "u" ON "t"."a" = "u"."a"`],
    rejected: ["", "FROM t", `"t" JOIN`],
  },
  "lexical.aliases.resultAlias": {
    accepted: ["AS x", "x", `AS "x"`],
    rejected: ["AS", "AS select", "FROM"],
  },
  "lexical.aliases.sourceAlias": {
    accepted: ["AS x", "x"],
    rejected: ["AS", "LEFT", "AS select"],
  },
  "lexical.constraintLabels.constraintLabel": {
    accepted: [`CONSTRAINT "c"`, "CONSTRAINT c"],
    rejected: ["CONSTRAINT", "c", "CONSTRAINT select"],
  },
  "lexical.createHeaders.TABLE": {
    accepted: [`CREATE TABLE "t"`, `CREATE TEMP TABLE IF NOT EXISTS "s"."t"`],
    rejected: [`CREATE VIEW "v"`, "CREATE TABLE", "CREATE TABLE select"],
  },
  "lexical.createHeaders.TRIGGER": {
    accepted: [`CREATE TRIGGER "g"`, `CREATE TEMP TRIGGER IF NOT EXISTS "main"."g"`],
    rejected: ["CREATE TRIGGER", `CREATE VIEW "g"`],
  },
  "lexical.createHeaders.VIEW": {
    accepted: [`CREATE VIEW "v"`, "CREATE TEMPORARY VIEW IF NOT EXISTS v"],
    rejected: [`CREATE TABLE "t"`, "CREATE VIEW select"],
  },
  "lexical.foreignKeyClause": {
    accepted: [
      `REFERENCES "u"`,
      `REFERENCES "u" ("a", "b") ON DELETE SET NULL ON UPDATE CASCADE MATCH SIMPLE DEFERRABLE INITIALLY DEFERRED`,
    ],
    rejected: ["REFERENCES", `REFERENCES "u" ()`, "REFERENCES select"],
  },
  "lexical.foreignKeyOption": {
    accepted: ["ON DELETE CASCADE", "ON UPDATE NO ACTION", "MATCH FULL"],
    rejected: ["ON DELETE", "MATCH", "ON INSERT CASCADE"],
  },
  "lexical.indexedColumn": {
    accepted: [`"a"`, `"a" COLLATE "nocase" DESC`, "a ASC"],
    rejected: ["select", `"a" COLLATE`, "CAST"],
  },
  "lexical.indexHint": {
    accepted: [`INDEXED BY "i"`, "NOT INDEXED"],
    rejected: ["INDEXED", "NOT", "INDEXED BY select"],
  },
  "lexical.names.bareName": {
    accepted: ["a", `"a b"`, "'a'", "abort", `"select"`],
    rejected: ["select", "ON", "1"],
  },
  "lexical.names.collationName": {
    accepted: ["nocase", `"nocase"`, "'x'"],
    rejected: ["select", "LEFT", "1"],
  },
  "lexical.names.databaseName": {
    accepted: ["a", `"cast"`, "'a'", "current_date"],
    rejected: ["select", "CAST", "RAISE", "1"],
  },
  "lexical.names.functionName": {
    accepted: ["abs", `"abs"`, "replace"],
    rejected: ["select", "CAST", "'x'"],
  },
  "lexical.names.identifier": {
    accepted: ["a", `"a"`, "[a]", "`a`"],
    rejected: ["select", "'a'", "abort"],
  },
  "lexical.names.nameIdentifier": {
    accepted: ["a", `"a"`, "'a'", "abort"],
    rejected: ["select", "1"],
  },
  "lexical.names.pragmaValueName": {
    accepted: ["a", "ON", "delete", "DEFAULT", "FULL", `"a b"`],
    rejected: ["select", "NULL", "1"],
  },
  "lexical.names.qualifierName": {
    accepted: ["a", `"a"`, "abort"],
    rejected: ["select", "RAISE"],
  },
  "lexical.names.tableKeyColumnName": {
    accepted: ["a", `"a"`, "abort"],
    rejected: ["select", "CAST"],
  },
  "lexical.names.typeWordName": {
    accepted: ["INT", `"x"`, "'x'", "abort"],
    rejected: ["select", "LEFT"],
  },
  "lexical.tableReference": {
    accepted: [`"t"`, `"main"."t"`, "t", `"a.b"`],
    rejected: ["select", `"a".`],
  },
  "lexical.typeNames.cast": {
    accepted: ["INTEGER", "VARCHAR(10)", "DECIMAL(10, 2)", "UNSIGNED BIG INT"],
    rejected: ["INT(", "select", "INT(1_0)"],
  },
  "lexical.typeNames.columnDeclaration": {
    accepted: ["INTEGER", "VARCHAR(10)", "GENERATED"],
    rejected: ["GENERATED ALWAYS AS", "INT(", "select"],
  },
  "lexical.windowNames.baseWindowName": {
    accepted: ["w", `"w"`],
    rejected: ["PARTITION", "rows", "select"],
  },
  "lexical.windowNames.windowLookaheadName": {
    accepted: ["w", `"w"`, "'w'"],
    rejected: ["FILTER", "select"],
  },
  "lexical.windowNames.windowName": {
    accepted: ["w", `"w"`, "FILTER"],
    rejected: ["select", "1"],
  },
  "lexical.windowNames.windowNameAfterKeyword": {
    accepted: ["w", `"w"`],
    rejected: ["FILTER", "select"],
  },
  "queries.cte": query,
  "queries.from-subquery": query,
  "queries.result": query,
  "queries.schema": query,
  query,
  schema: {
    accepted: [
      `${createTableSource};\nCREATE INDEX "i" ON "t" ("a");\nCREATE VIEW "v" AS SELECT "a" FROM "t";`,
      `${createTableAsSource};`,
    ],
    rejected: [`${createTableSource}\nCREATE INDEX "i" ON "t" ("a");`, "CREATE;"],
  },
  schemaGrammar: {
    accepted: [
      `${createTableSource};\nCREATE INDEX "i" ON "t" ("a");`,
      `${createTableSource};\nALTER TABLE "t" RENAME COLUMN "a" TO "b";`,
    ],
    rejected: [`${createTableSource}\n${createTableSource}`],
  },
  "statements.ALTER.codec": {
    accepted: [
      `ALTER TABLE "main"."t" RENAME TO "u"`,
      `ALTER TABLE "t" ADD COLUMN "b" TEXT NOT NULL DEFAULT 'x'`,
      "alter table t add b",
      `ALTER TABLE "t" RENAME COLUMN "a" TO "b"`,
      `ALTER TABLE "t" RENAME "a" TO "b"`,
      `ALTER TABLE "t" DROP COLUMN "a"`,
      "alter table t drop a",
    ],
    rejected: [
      `ALTER TABLE "t" RENAME TO "u";`,
      `ALTER TABLE "t" RENAME COLUMN TO "b"`,
      `ALTER TABLE "t" DROP`,
      `ALTER TABLE "t" ADD`,
    ],
  },
  // The ALTER, data, session, transaction and DROP statements read from their first word.
  "statements.ANALYZE.codec": {
    accepted: ["ANALYZE", `ANALYZE "main"."t"`, "analyze t"],
    rejected: ["ANALYZE;", "ANALYZE a.b.c", "REINDEX"],
  },
  "statements.ATTACH.codec": {
    accepted: [`ATTACH ':memory:' AS "x"`, "attach database ':mem' || 'ory:' as x"],
    rejected: [`ATTACH ':memory:'`, `ATTACH ':memory:' AS "x";`, `DETACH "x"`],
  },
  "statements.BEGIN.codec": {
    accepted: ["BEGIN", "BEGIN IMMEDIATE", "BEGIN DEFERRED TRANSACTION", "BEGIN EXCLUSIVE"],
    rejected: ["BEGIN;", "BEGIN CONCURRENT", "COMMIT"],
  },
  "statements.COMMIT.codec": {
    accepted: ["COMMIT", "COMMIT TRANSACTION"],
    rejected: ["COMMIT;", "ROLLBACK"],
  },
  "statements.DELETE.codec": {
    accepted: [
      `DELETE FROM "main"."t" WHERE "a" > 0`,
      "delete from t",
      `DELETE FROM "t" AS "x" NOT INDEXED RETURNING *`,
    ],
    rejected: [`DELETE FROM "t";`, "DELETE FROM", "DELETE FROM t x"],
  },
  "statements.DETACH.codec": {
    accepted: [`DETACH "x"`, "detach database x"],
    rejected: ["DETACH", "DETACH x;", `ATTACH ':memory:' AS "x"`],
  },
  "statements.DROP.codec": {
    accepted: [
      `DROP TABLE "t"`,
      `DROP INDEX IF EXISTS "main"."i"`,
      "drop view temp.v",
      `DROP TRIGGER "g"`,
    ],
    rejected: [`DROP TABLE "t";`, `DROP TABLE "a", "b"`, `DROP SCHEMA "s"`, "DROP TABLE"],
  },
  // Each other member reads from CREATE, without terminator, and only its own kind.
  "statements.END.codec": {
    accepted: ["END", "end transaction"],
    rejected: ["END;", "ROLLBACK"],
  },
  "statements.EXPLAIN.codec": {
    accepted: ["EXPLAIN SELECT 1", `explain query plan DELETE FROM "t"`, "EXPLAIN VACUUM"],
    rejected: [
      "EXPLAIN",
      "EXPLAIN SELECT 1;",
      "EXPLAIN EXPLAIN SELECT 1",
      "EXPLAIN QUERY SELECT 1",
    ],
  },
  "statements.INDEX.codec": {
    accepted: [`CREATE UNIQUE INDEX "i" ON "t" ("a" DESC) WHERE "a" > 0`],
    rejected: [`CREATE INDEX "i" ON "t" ();`, `CREATE VIEW "v" AS SELECT 1`],
  },
  "statements.INSERT.codec": {
    accepted: [
      `INSERT OR ROLLBACK INTO "main"."u" ("a", "b") SELECT "a", "b" FROM "main"."t"`,
      "insert into t select 1 union select 2",
      `INSERT OR REPLACE INTO "t" ("a") VALUES (1), (2)`,
      `INSERT INTO "t" DEFAULT VALUES`,
      `INSERT INTO "t" ("a") VALUES (1) ON CONFLICT ("a") DO UPDATE SET "a" = "excluded"."a"`,
    ],
    rejected: [
      `INSERT INTO "t" SELECT 1;`,
      "INSERT INTO t",
      "INSERT INTO t VALUES (1) RETURNING t.*",
      "INSERT OR NOTHING INTO t VALUES (1)",
    ],
  },
  "statements.PRAGMA.codec": {
    accepted: [
      "PRAGMA foreign_keys=ON",
      "pragma FOREIGN_KEYS = off",
      "PRAGMA main.user_version",
      "PRAGMA table_info('t')",
      "PRAGMA cache_size=-2000",
    ],
    rejected: ["PRAGMA", "PRAGMA a=", "PRAGMA a()", "PRAGMA a=1;"],
  },
  "statements.REINDEX.codec": {
    accepted: ["REINDEX", `REINDEX "main"."t"`, "reindex nocase"],
    rejected: ["REINDEX;", "REINDEX a.b.c", "ANALYZE"],
  },
  "statements.RELEASE.codec": {
    accepted: [`RELEASE "sp"`, "release savepoint sp"],
    rejected: ["RELEASE", "RELEASE savepoint", "RELEASE sp;"],
  },
  "statements.REPLACE.codec": {
    accepted: [`REPLACE INTO "t" ("a") VALUES (1) RETURNING *`],
    rejected: ["REPLACE OR IGNORE INTO t VALUES (1)", "REPLACE t VALUES (1)"],
  },
  "statements.ROLLBACK.codec": {
    accepted: ["ROLLBACK", "ROLLBACK TRANSACTION", `ROLLBACK TRANSACTION TO SAVEPOINT "sp"`],
    rejected: ["ROLLBACK;", "COMMIT"],
  },
  "statements.SAVEPOINT.codec": {
    accepted: [`SAVEPOINT "sp"`, "savepoint sp"],
    rejected: ["SAVEPOINT", "SAVEPOINT sp;"],
  },
  "statements.SELECT.codec": {
    accepted: [
      `SELECT * FROM "main"."v" LIMIT 0`,
      "VALUES (1)",
      "WITH c AS (SELECT 1) SELECT * FROM c",
    ],
    rejected: ["SELECT 1;", "SELECT"],
  },
  "statements.TABLE.codec": {
    accepted: [createTableSource, createTableAsSource],
    rejected: [`${createTableSource};`, `CREATE INDEX "i" ON "t" ("a")`],
  },
  "statements.TRIGGER.codec": {
    accepted: [`CREATE TEMP TRIGGER "g" AFTER INSERT ON "t" BEGIN SELECT 1; END`],
    rejected: [`CREATE TRIGGER "g" AFTER INSERT ON "t" BEGIN END`, createTableSource],
  },
  "statements.UPDATE.codec": {
    accepted: [
      `UPDATE "main"."t" SET "a" = 1, "b" = "a" WHERE "a" > 0`,
      "update t set a = 1",
      `UPDATE "t" SET "a" = "u"."x" FROM "u" WHERE "u"."x" = "t"."a"`,
      `UPDATE OR ROLLBACK "t" AS "x" INDEXED BY "i" SET ("a", "b") = (1, 2) RETURNING "a"`,
    ],
    rejected: [
      `UPDATE "t" SET "a" = 1;`,
      "UPDATE t",
      "UPDATE t x SET a = 1",
      "UPDATE t SET a = 1 RETURNING t.*",
    ],
  },
  "statements.VACUUM.codec": {
    accepted: ["VACUUM", `VACUUM "main"`, "vacuum main into ''"],
    rejected: ["VACUUM;", "VACUUM main.t", "VACUUM INTO"],
  },
  "statements.VALUES.codec": {
    accepted: ["VALUES (1), (2)"],
    rejected: ["VALUES", "VALUES (1);"],
  },
  "statements.VIEW.codec": {
    accepted: [`CREATE VIEW "v" AS SELECT "a" FROM "t"`],
    rejected: [`CREATE VIEW "v" AS`, createTableSource],
  },
  "statements.VIRTUAL.codec": {
    accepted: [
      `CREATE VIRTUAL TABLE "t" USING fts5(body, tokenize = 'porter')`,
      "create virtual table if not exists main.t using dbstat",
    ],
    rejected: [`CREATE VIRTUAL TABLE "t"`, `CREATE VIRTUAL TABLE "t" USING m(`, createTableSource],
  },
  "statements.WITH.codec": {
    accepted: [
      "WITH c AS (SELECT 1) SELECT * FROM c",
      `WITH "c" AS (SELECT 1) INSERT INTO "t" SELECT * FROM "c"`,
      `WITH "c" AS (SELECT 1) UPDATE "t" SET "a" = 1`,
      `WITH "c" AS (SELECT 1) DELETE FROM "t"`,
    ],
    rejected: ["WITH c AS (SELECT 1)", "WITH c AS (SELECT 1) DROP TABLE t"],
  },
  tableConstraint: {
    accepted: [`PRIMARY KEY ("a", "b")`, "CHECK (a > 0)", `FOREIGN KEY ("a") REFERENCES "u"`],
    rejected: ["PRIMARY KEY", "CHECK a"],
  },
  "tableConstraints.Check": {
    accepted: ["CHECK (a > 0 AND b IN (1, 2))"],
    rejected: ["CHECK a > 0", "CHECK ()"],
  },
  "tableConstraints.ForeignKey": {
    accepted: [`FOREIGN KEY ("a", "b") REFERENCES "u" ("x", "y") ON DELETE CASCADE`],
    rejected: ["FOREIGN KEY", `FOREIGN KEY ("a")`],
  },
  "tableConstraints.PrimaryKey": {
    accepted: [`PRIMARY KEY ("a" DESC, "b") ON CONFLICT ROLLBACK`],
    rejected: ["PRIMARY KEY", "PRIMARY KEY ()"],
  },
  "tableConstraints.Unique": {
    accepted: [`UNIQUE ("a", "b")`],
    rejected: ["UNIQUE", "UNIQUE ()"],
  },
  tableDefinition: {
    accepted: [`("a" INTEGER, "b" TEXT, UNIQUE ("a"), CHECK ("b" <> ''))`],
    rejected: ["()", `(UNIQUE ("a"))`],
  },
};

/** Adds accepted and rejected inputs to the shared fixture of each rule. */
export const extend = (
  base: RuleCorpus,
  additions: Readonly<Record<string, Partial<RuleFixture>>>,
): Record<string, RuleFixture> => {
  const corpus: Record<string, RuleFixture> = { ...base };
  for (const [rule, { accepted = [], rejected = [] }] of Object.entries(additions)) {
    const fixture = corpus[rule] ?? { accepted: [], rejected: [] };
    corpus[rule] = {
      accepted: [...fixture.accepted, ...accepted],
      rejected: [...fixture.rejected, ...rejected],
    };
  }
  return corpus;
};

export const arrayTable = `CREATE TABLE "t" ("a" DEFAULT (ARRAY[1, 2]) CHECK ("a" IN (SELECT ARRAY["a"])) COMMENT 'list', CHECK (ARRAY[1] <> ARRAY[2]))`;
/** ARRAY in the expressions and queries of CREATE TABLE AS, INDEX, VIEW and TRIGGER. */
export const arrayTableAs = `CREATE TABLE "t2" AS SELECT ARRAY["a"] AS "b" FROM "t" WHERE ARRAY["a"] <> ARRAY[2]`;
export const arrayStatements = [
  `CREATE INDEX "i" ON "t" (ARRAY["a", 1] DESC) WHERE ARRAY["a"] <> ARRAY[1]`,
  `CREATE VIEW "v" AS SELECT ARRAY["a"] AS "b" FROM "t" WHERE ARRAY["a"] <> ARRAY[2]`,
  `CREATE TRIGGER "g" AFTER INSERT ON "t" WHEN ARRAY["NEW"."a"] <> ARRAY[1] BEGIN UPDATE "u" SET "b" = ARRAY["NEW"."a"] WHERE ARRAY["b"] IS NOT NULL; END`,
  arrayTableAs,
];
export const arraySchema = arrayStatements.map((statement) => `${statement};`).join("\n");

/**
 * A bare `array` in each name position: a table name, a column name, an alias,
 * a qualifier, a type word, a collation, an index hint, a window name and a
 * constraint label. SQLite reads each one; mini reserves ARRAY and rejects them.
 */
const bareArray: Readonly<Record<string, readonly string[]>> = {
  columnConstraint: ["CONSTRAINT array NOT NULL"],
  columnDefinition: ["array INTEGER"],
  createTable: [`CREATE TABLE array ("a");`, `CREATE TABLE "t" (array);`],
  expression: ["array.a + 1", "a COLLATE array", "CAST(a AS array)", "sum(a) OVER array"],
  "lexical.aliases.resultAlias": ["AS array", "array"],
  "lexical.aliases.sourceAlias": ["AS array", "array"],
  "lexical.constraintLabels.constraintLabel": ["CONSTRAINT array"],
  "lexical.indexHint": ["INDEXED BY array"],
  "lexical.names.bareName": ["array"],
  "lexical.names.collationName": ["array"],
  "lexical.names.databaseName": ["array"],
  "lexical.names.nameIdentifier": ["array"],
  "lexical.names.pragmaValueName": ["array"],
  "lexical.names.qualifierName": ["array"],
  "lexical.names.typeWordName": ["array"],
  "lexical.tableReference": ["array", `"main".array`],
  "lexical.typeNames.cast": ["array"],
  "lexical.windowNames.baseWindowName": ["array"],
  "lexical.windowNames.windowName": ["array"],
  query: [
    "SELECT a AS array FROM t AS array INDEXED BY array",
    "SELECT sum(a) OVER array FROM t WINDOW array AS (ORDER BY a)",
  ],
  tableConstraint: ["CONSTRAINT array CHECK (a)"],
};
/** The same inputs, as accepted or rejected fixtures of each rule. */
export const bareArrayFixtures = (accepted: boolean): Record<string, Partial<RuleFixture>> => {
  const fixtures: Record<string, Partial<RuleFixture>> = {};
  for (const rule of Object.keys(bareArray)) {
    const sources = bareArray[rule] ?? [];
    fixtures[rule] = accepted ? { accepted: sources } : { rejected: sources };
  }
  return fixtures;
};

export const sqliteCorpus = extend(extend(shared, bareArrayFixtures(true)), {
  columnConstraint: {
    accepted: [`COLLATE "nocase"`],
    rejected: ["COMMENT 'a'", "CHECK (ARRAY[1])"],
  },
  "columnConstraints.Collate": { accepted: [`COLLATE "nocase"`], rejected: ["COLLATE"] },
  // SQLite reads `"a" COMMENT 'x'` as a column with type name `COMMENT 'x'`.
  columnDefinition: {
    accepted: [`"a" TEXT COLLATE "nocase"`],
    rejected: [`"a" NOT NULL COMMENT 'x'`],
  },
  createTable: { rejected: [`${arrayTable};`] },
  createTableStatement: { rejected: [`${arrayTableAs};`] },
  createTableStatementBodyGrammar: { rejected: [arrayTableAs] },
  createTableStatementGrammar: { rejected: [`${arrayTableAs};`] },
  expression: { rejected: ["ARRAY[1, 2]"] },
  // `SELECT ARRAY[1]` is the column `ARRAY` with the bracket-quoted alias `1`.
  query: { rejected: ["SELECT 1 WHERE ARRAY[1] = 1"] },
  schema: { rejected: [`${arrayTable};`, arraySchema, ...arrayStatements] },
  schemaGrammar: { rejected: arrayStatements },
  "tableConstraints.Check": { rejected: ["CHECK (ARRAY[a] IN (SELECT ARRAY[1]))"] },
});
