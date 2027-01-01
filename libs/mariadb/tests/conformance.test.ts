// Conformance checks of ADR 0012 Decision 5 for the MariaDB grammar: every rule has accepted and
// rejected inputs, round-trip symmetry, formatting stability, JSON restoration of the AST, and
// independence from a second MariaDB grammar and from MySQL's.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import {
  assertIndependent,
  captureIsolation,
  grammarConformance,
  modelConformance,
  replayConformance,
  scriptPairs,
} from "@uncutsql/conformance";
import type { RuleCorpus, TextRule } from "@uncutsql/conformance";
import {
  excludedMysqlFixtures,
  mariadbSchemas,
  mysqlSchemas,
  schemas,
} from "@uncutsql/mariadb/conformance";
import { grammar as mysql } from "@uncutsql/mysql";
import type { Statement } from "@uncutsql/mysql";
import { differences, equivalences, schemas as mysqlFixtures } from "@uncutsql/mysql/conformance";
import { mysqlLexicon, mysqlTrivia } from "@uncutsql/mysql/tokens";

import { externalTableMessage, namedColumnCheckMessage } from "../src/grammar.ts";
import {
  dialect,
  fromDatabaseSchema,
  grammar,
  mariadbGrammar,
  schema,
  trivia,
} from "../src/index.ts";
import { nonReservedKeywords, reservedKeywords } from "../src/lexer/keywords.ts";
import { mariadbTrivia } from "../src/lexer/trivia.ts";

// ---------------------------------------------------------------------------
// Fixtures and the snapshot taken before any other grammar exists in this process.

const fixtures = new URL("./fixtures/schema/", import.meta.url);
const directories = ["valid", "rejected/invalid", "rejected/out-of-scope"] as const;

/** The `.sql` files of a fixture directory, as paths relative to `fixtures/schema/`. */
const filesOf = (directory: string): readonly string[] =>
  globSync("*.sql", { cwd: new URL(`${directory}/`, fixtures) })
    .map((file) => `${directory}/${file}`)
    .toSorted();

const source = (file: string): string => readFileSync(new URL(file, fixtures), "utf8");

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const textRule = <A>(codec: Codec<A>): TextRule => document(codec, trivia) as unknown as TextRule;

/** Decodes and re-encodes `text`, or describes the rejection. */
const format = (rule: TextRule, text: string): string => {
  const result = run(Effect.result(rule.decode(text)));
  return Result.isSuccess(result)
    ? run(rule.encode(result.success))
    : `rejected: ${String(result.failure)}`;
};

/** The output of a schema codec for every fixture file and every accepted MySQL fixture. */
const formatCorpus = (rule: TextRule = textRule(schema)): ReadonlyMap<string, string> =>
  new Map([
    ...mysqlSchemas.map((fixture) => [fixture.file, format(rule, fixture.text)] as const),
    ...directories.flatMap((directory) =>
      filesOf(directory).map((file) => [file, format(rule, source(file))] as const),
    ),
  ]);

/** The exported module-level word lists and comment rules that grammars read. */
const sharedState = () => ({
  mariadbTrivia: JSON.stringify(mariadbTrivia),
  mysqlLexicon: Object.entries(mysqlLexicon).map(([category, words]) => [category, [...words]]),
  mysqlTrivia: JSON.stringify(mysqlTrivia),
  nonReservedKeywords: [...nonReservedKeywords],
  reservedKeywords: [...reservedKeywords],
});

const isolation = captureIsolation({ corpus: () => formatCorpus(), sharedState });

// ---------------------------------------------------------------------------
// The corpus: inputs for every rule of the grammar.

const valid = filesOf("valid");
const rejected = [...filesOf("rejected/invalid"), ...filesOf("rejected/out-of-scope")];

const table = `CREATE TABLE IF NOT EXISTS app.t (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, a VARCHAR(10) NOT NULL DEFAULT 'x', CONSTRAINT ck CHECK (a <> '')) ENGINE = InnoDB`;

/** MySQL's accepted `CONSTRAINT [symbol] CHECK` column attributes, which MariaDB refuses (P12). */
const constraintChecks = ["CONSTRAINT c CHECK (a > 0)", "CONSTRAINT CHECK (a)"];

const mariadbCorpus: RuleCorpus = {
  alterDatabase: {
    accepted: ["ALTER DATABASE d CHARACTER SET = latin1 COLLATE = latin1_bin"],
    rejected: ["CREATE DATABASE d", "ALTER DATABASE d", "ALTER DATABASE d READ ONLY 0"],
  },
  alterTable: {
    accepted: ["ALTER TABLE d.t ADD COLUMN a INT FIRST, DROP COLUMN b"],
    rejected: ["CREATE TABLE t (a INT)", "ALTER TABLE t", "ALTER TABLE t DROP COLUMN a,"],
  },
  alterTableAction: {
    accepted: [
      "ADD COLUMN a INT AFTER b",
      "MODIFY COLUMN a BIGINT NOT NULL",
      "CHANGE COLUMN a b INT FIRST",
      "DROP COLUMN a",
      "RENAME COLUMN a TO b",
      "ALTER COLUMN a SET DEFAULT 1",
      "ALTER COLUMN a DROP DEFAULT",
      "DEFAULT CHARACTER SET = ascii COLLATE = ascii_bin",
      "DROP CONSTRAINT c",
    ],
    rejected: [
      "DROP CONSTRAINT",
      "DROP CONSTRAINT IF EXISTS c",
      "ADD a INT",
      "RENAME COLUMN a b",
      "ALTER COLUMN a SET DEFAULT NOW()",
    ],
  },
  castType: {
    accepted: ["SIGNED", "unsigned integer", "DECIMAL(8, 2)", "CHAR(3)", "DATETIME(6)", "FLOAT"],
    rejected: ["INT", "VARCHAR(3)", "DECIMAL(", "JSON", "REAL", "YEAR", "FLOAT(3)"],
  },
  columnAttribute: {
    accepted: ["NOT NULL", "CHECK (a > 0)", "KEY"],
    rejected: [
      ...constraintChecks,
      "CONSTRAINT c",
      "CONSTRAINT c UNIQUE",
      "REFERENCES p (id)",
      "COMMENT 'x'",
      "NOT ENFORCED",
      "COLLATE utf8mb4_bin",
      "INVISIBLE",
    ],
  },
  "columnAttributes.AutoIncrement": {
    accepted: ["AUTO_INCREMENT", "auto_increment"],
    rejected: ["AUTO_INCREMENT = 1", "AUTOINCREMENT"],
  },
  "columnAttributes.Check": {
    accepted: ["CHECK (a > 0 AND b IN (1, 2))", "check (a is not null)"],
    rejected: ["CHECK a > 0", "CHECK ()", "CHECK (a) ENFORCED", "CHECK (a) NOT ENFORCED"],
  },
  "columnAttributes.Default": {
    accepted: [
      "DEFAULT 1",
      "DEFAULT -1.5",
      "DEFAULT +2",
      "DEFAULT 'a'",
      "DEFAULT TRUE",
      "DEFAULT false",
      "DEFAULT NULL",
      "DEFAULT CURRENT_TIMESTAMP",
      "DEFAULT now(3)",
      "DEFAULT localtimestamp()",
      "DEFAULT (1)",
      "DEFAULT (a + 1)",
    ],
    rejected: [
      "DEFAULT",
      "DEFAULT 1 + 1",
      "DEFAULT a",
      "DEFAULT -'1'",
      "DEFAULT NOW",
      "DEFAULT CURRENT_DATE",
      "DEFAULT CURRENT_TIMESTAMP(7)",
      "DEFAULT DATE '2026-01-01'",
    ],
  },
  "columnAttributes.Generated": {
    accepted: [
      "GENERATED ALWAYS AS (a + 1) STORED",
      "AS (a * 2) VIRTUAL",
      "as (a)",
      "generated always as (concat(a, 'b'))",
    ],
    rejected: ["AS a", "GENERATED ALWAYS AS ()", "GENERATED AS (a)", "AS (a) PERSISTENT"],
  },
  "columnAttributes.NotNull": {
    accepted: ["NOT NULL", "not null"],
    rejected: ["NOT", "NULL NOT"],
  },
  "columnAttributes.Null": {
    accepted: ["NULL", "null"],
    rejected: ["NOT NULL", "NULLS"],
  },
  "columnAttributes.OnUpdate": {
    accepted: ["ON UPDATE CURRENT_TIMESTAMP", "on update now(6)", "ON UPDATE LOCALTIME(2)"],
    rejected: ["ON UPDATE", "ON UPDATE CASCADE", "ON DELETE CURRENT_TIMESTAMP"],
  },
  "columnAttributes.PrimaryKey": {
    accepted: ["PRIMARY KEY", "KEY", "primary key"],
    rejected: ["PRIMARY", "PRIMARY KEY (a)"],
  },
  "columnAttributes.Unique": {
    accepted: ["UNIQUE", "UNIQUE KEY"],
    rejected: ["UNIQUE (a)", "UNIQUE INDEX"],
  },
  columnDefinition: {
    accepted: [
      "a INT",
      "`Mixed Case` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL DEFAULT ''",
      "b INT AS (a + 1) STORED UNIQUE KEY CHECK (b > 0)",
      "c DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)",
      "d INT CHECK (d > 0) KEY",
      "e LONGTEXT COLLATE utf8mb4_bin",
    ],
    rejected: [
      "a",
      "select INT",
      "offset INT",
      "a INT NOT",
      "a INT NOT NULL AS (1)",
      "b INT AS (a + 1) STORED NOT NULL",
      "b INT AS (a + 1) NULL",
      "b INT AS (a + 1) PRIMARY KEY",
      "d INT CONSTRAINT d_positive CHECK (d > 0)",
      "d INT CHECK (d > 0) CHECK (d < 9)",
      "a INT REFERENCES p (id)",
      "a INT INVISIBLE",
      "a JSON",
      "a UUID",
      "a INET4",
      "a INET6",
    ],
  },
  createDatabase: {
    accepted: [
      "CREATE DATABASE d",
      "create schema if not exists `D` default charset = utf8mb4 default collate utf8mb4_bin",
      "CREATE DATABASE d CHARACTER SET latin1 COLLATE latin1_swedish_ci",
    ],
    rejected: [
      "CREATE DATABASE",
      "CREATE DATABASE d ENCRYPTION 'Y'",
      "CREATE DATABASE d READ ONLY = 1",
      "CREATE DATABASE a.b",
      "CREATE OR REPLACE DATABASE d",
      "CREATE TABLE t (a INT)",
    ],
  },
  createIndex: {
    accepted: [
      "CREATE INDEX i ON t (a)",
      "create unique index `U` on db.t (a(10) DESC, c ASC, b)",
      "CREATE INDEX i USING HASH ON t (a)",
      "CREATE UNIQUE INDEX i ON t (a) using btree",
    ],
    rejected: [
      "CREATE INDEX ON t (a)",
      "CREATE INDEX i ON t",
      "CREATE INDEX i ON a.b.c (x)",
      "CREATE INDEX i ON t ((lower(b)))",
      "CREATE FULLTEXT INDEX f ON t (b)",
      "CREATE INDEX i USING HASH ON t (a) USING HASH",
      "CREATE INDEX i ON t (a) USING RTREE",
      "CREATE INDEX i ON t (a) IGNORED",
      "CREATE OR REPLACE INDEX i ON t (a)",
      "CREATE TABLE t (a INT)",
    ],
  },
  createTable: {
    accepted: [
      table,
      "CREATE TABLE t (a INT)",
      "create table t (a int, b text, unique (a)) engine innodb, default character set = utf8mb4 collate utf8mb4_bin",
    ],
    rejected: [
      "CREATE TABLE t",
      "CREATE TABLE t ()",
      "CREATE TABLE t (a INT,)",
      "CREATE TEMPORARY TABLE t (a INT)",
      "CREATE OR REPLACE TABLE t (a INT)",
      "CREATE TABLE t (a INT) WITH SYSTEM VERSIONING",
      "CREATE TABLE t LIKE p",
      "CREATE TABLE t AS SELECT 1",
      "CREATE TABLE t (a INT, KEY k ((a + 1)))",
      "CREATE TABLE t (a INT) PARTITION BY HASH (a)",
      "CREATE TABLE t (a INT /*M! NOT NULL */)",
    ],
  },
  createView: {
    accepted: [
      "CREATE VIEW v AS SELECT a FROM t",
      "create view db.`V` (x, y) as select t.a, count(*) n from db.t group by t.a",
      "CREATE VIEW v AS SELECT * FROM t UNION ALL SELECT * FROM u ORDER BY a LIMIT 1",
    ],
    rejected: [
      "CREATE VIEW v",
      "CREATE VIEW v AS",
      "CREATE VIEW v (x) AS SELECT a, b FROM t",
      "CREATE OR REPLACE VIEW v AS SELECT a FROM t",
      "CREATE ALGORITHM = MERGE VIEW v AS SELECT a FROM t",
      "CREATE VIEW v AS SELECT CAST(a AS JSON) AS j FROM t",
      "CREATE TABLE t (a INT)",
    ],
  },
  dropDatabase: {
    accepted: ["DROP DATABASE d"],
    rejected: ["DROP TABLE t", "DROP DATABASE IF EXISTS d"],
  },
  dropTable: {
    accepted: ["DROP TABLE t", "drop table db.a, `B`"],
    rejected: [
      "DROP TABLE",
      "DROP TABLE t,",
      "DROP TABLE IF EXISTS t",
      "DROP TEMPORARY TABLE t",
      "DROP TABLE t CASCADE",
      "DROP TABLE a.b.c",
      "DROP VIEW v",
    ],
  },
  dropView: {
    accepted: ["DROP VIEW v", "drop view db.a, b"],
    rejected: ["DROP VIEW", "DROP VIEW IF EXISTS v", "DROP VIEW v RESTRICT", "DROP TABLE t"],
  },
  expression: {
    accepted: ["a AND b OR NOT c", "a BETWEEN 1 AND 2", "CASE WHEN a THEN 1 END", "json_valid(a)"],
    rejected: ["a AND", "(SELECT 1)", "1 +", "a || b", "CAST(a AS YEAR)"],
  },
  identifier: {
    accepted: ["account", "`select`", "`offset`", "`Mixed Case`", "`a``b`", "schema"],
    rejected: ["select", "offset", "returning", '"account"', "`unterminated", "1a b"],
  },
  query: {
    accepted: [
      "SELECT a FROM t",
      "select distinct t.*, a x, b + 1 AS y from db.t as t left outer join u using (a) where a > 1 group by a having count(*) > 1",
      "SELECT a FROM t JOIN u ON t.a = u.a CROSS JOIN w",
      "SELECT a FROM t UNION SELECT b FROM u INTERSECT ALL SELECT c FROM w EXCEPT DISTINCT SELECT d FROM x",
      "SELECT a FROM t ORDER BY a DESC, b LIMIT 2, 3",
      "SELECT 1 AS one LIMIT 1 OFFSET 2",
    ],
    rejected: [
      "SELECT",
      "SELECT a + 1 FROM t",
      "SELECT a FROM t, u",
      "SELECT a FROM t OFFSET 1",
      "SELECT a FROM t RETURNING a",
      "SELECT a FROM t /*M! WHERE a > 1 */",
    ],
  },
  renameTable: {
    accepted: ["RENAME TABLE a TO b", "rename table db.a to db.`c`, b TO a"],
    rejected: ["RENAME TABLE a", "RENAME TABLE a TO", "RENAME TABLE a TO b,", "RENAME USER a TO b"],
  },
  schema: {
    accepted: [
      "",
      ";;",
      `${table};\nCREATE DATABASE app`,
      "/*m! lower case is a plain comment */ CREATE TABLE t (a INT)",
      ...valid.map(source),
      ...mysqlSchemas.map((fixture) => fixture.text),
    ],
    rejected: [
      "CREATE TABLE a (x INT) CREATE TABLE b (y INT)",
      "/*M! CREATE TABLE t (a INT) */",
      "/*M!100000 CREATE TABLE t (a INT) */",
      ...rejected.map(source),
    ],
  },
  statement: {
    accepted: [
      table,
      "CREATE DATABASE IF NOT EXISTS d",
      "CREATE SCHEMA s CHARSET ascii",
      "CREATE INDEX i ON t (a)",
      "CREATE UNIQUE INDEX u ON t (a DESC)",
      "CREATE VIEW v AS SELECT a FROM t",
    ],
    rejected: [
      "CREATE",
      "TRUNCATE TABLE t",
      "CREATE SEQUENCE s",
      "CREATE OR REPLACE VIEW v AS SELECT a FROM t",
      "CREATE TEMPORARY TABLE t (a INT)",
      "CREATE UNIQUE INDEX u ON t ((a + 1) DESC)",
    ],
  },
  "statements.ALTER_DATABASE.codec": {
    accepted: ["ALTER SCHEMA d COLLATE utf8mb4_bin"],
    rejected: ["ALTER TABLE t DROP COLUMN a"],
  },
  "statements.ALTER_TABLE.codec": {
    accepted: ["ALTER TABLE t DROP COLUMN a"],
    rejected: ["ALTER SCHEMA d COLLATE utf8mb4_bin"],
  },
  "statements.DATABASE.codec": {
    accepted: ["CREATE DATABASE d", "CREATE SCHEMA d"],
    rejected: ["CREATE TABLE t (a INT)", "CREATE DATABASE d COMMENT 'x'"],
  },
  "statements.DROP_DATABASE.codec": {
    accepted: ["DROP SCHEMA d"],
    rejected: ["DROP VIEW v"],
  },
  "statements.DROP_TABLE.codec": {
    accepted: ["DROP TABLE t"],
    rejected: ["DROP VIEW v"],
  },
  "statements.DROP_VIEW.codec": {
    accepted: ["DROP VIEW v"],
    rejected: ["DROP TABLE t"],
  },
  "statements.INDEX.codec": {
    accepted: ["CREATE UNIQUE INDEX u ON t (a)"],
    rejected: ["CREATE TABLE t (a INT)", "CREATE INDEX i ON t ((a + 1))"],
  },
  "statements.RENAME_TABLE.codec": {
    accepted: ["RENAME TABLE a TO b"],
    rejected: ["DROP TABLE t"],
  },
  "statements.TABLE.codec": {
    accepted: [table],
    rejected: ["CREATE DATABASE d", "CREATE TABLE t (a JSON)"],
  },
  "statements.VIEW.codec": {
    accepted: ["CREATE VIEW v AS SELECT a FROM t"],
    rejected: ["CREATE TABLE t (a INT)", "CREATE VIEW v AS SELECT a FROM t FOR SHARE"],
  },
  tableElement: {
    accepted: [
      "a INT",
      "CHECK (a > 0)",
      "CONSTRAINT pk PRIMARY KEY (a, b)",
      "CONSTRAINT UNIQUE (a)",
      "CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (b)",
      "KEY k (a)",
    ],
    rejected: [
      "CONSTRAINT c",
      "FULLTEXT INDEX f (a)",
      "KEY k ((a + 1))",
      "a INT CONSTRAINT c CHECK (a > 0)",
      "PERIOD FOR p (a, b)",
    ],
  },
  "tableElements.Check": {
    accepted: ["CHECK (a > 0 OR b IS NULL)", "CHECK (json_valid(doc))"],
    rejected: ["CHECK a", "CHECK (a) ENFORCED"],
  },
  "tableElements.ForeignKey": {
    accepted: [
      "FOREIGN KEY (a) REFERENCES p (id)",
      "FOREIGN KEY fk_idx (a, b) REFERENCES db.p (x, y) ON DELETE CASCADE ON UPDATE SET NULL",
      "foreign key (a) references p (id) on update restrict on delete no action",
    ],
    rejected: [
      "FOREIGN KEY REFERENCES p (id)",
      "FOREIGN KEY (a) REFERENCES p",
      "FOREIGN KEY (a) REFERENCES p (id) MATCH FULL",
      "FOREIGN KEY (a) REFERENCES p (id) ON DELETE SET DEFAULT",
    ],
  },
  "tableElements.Index": {
    accepted: [
      "INDEX i (a)",
      "KEY k (a(10) DESC, b ASC)",
      "INDEX i (a) USING HASH",
      "KEY k USING BTREE (a)",
    ],
    rejected: [
      "INDEX (a)",
      "INDEX i",
      "KEY k (a(10) DESC, (lower(b)) ASC)",
      "INDEX i USING HASH (a) USING BTREE",
      "INDEX i (a) IGNORED",
    ],
  },
  "tableElements.PrimaryKey": {
    accepted: ["PRIMARY KEY (a)", "PRIMARY KEY (a, b(4) DESC)"],
    rejected: [
      "PRIMARY KEY",
      "PRIMARY KEY ()",
      "PRIMARY KEY ((a + 1))",
      "PRIMARY KEY USING HASH (a)",
      "PRIMARY KEY (a) USING HASH",
    ],
  },
  "tableElements.Unique": {
    accepted: [
      "UNIQUE (a)",
      "UNIQUE KEY u (a, b)",
      "UNIQUE INDEX u (a(3))",
      "UNIQUE USING HASH (a)",
      "UNIQUE KEY u (a) USING HASH",
    ],
    rejected: ["UNIQUE", "UNIQUE u", "UNIQUE INDEX u ((a + 1))"],
  },
  tableOption: {
    accepted: ["ENGINE = InnoDB", "DEFAULT CHARSET = utf8mb4", "COLLATE utf8mb4_uca1400_ai_ci"],
    rejected: [
      "ENGINE = Aria",
      "ENGINE = MyISAM",
      "AUTO_INCREMENT = 10",
      "PAGE_COMPRESSED = 1",
      "WITH SYSTEM VERSIONING",
    ],
  },
  "tableOptions.CharacterSet": {
    accepted: ["CHARACTER SET utf8mb4", "default charset = 'latin1'", "CHARSET `ascii`"],
    rejected: ["CHARACTER SET", "CHARACTER utf8mb4", "DEFAULT utf8mb4"],
  },
  "tableOptions.Collate": {
    accepted: ["COLLATE utf8mb4_bin", "DEFAULT COLLATE = latin1_swedish_ci"],
    rejected: ["COLLATE", "COLLATE = ''"],
  },
  "tableOptions.Engine": {
    accepted: ["ENGINE = InnoDB", "engine innodb", "ENGINE 'INNODB'"],
    rejected: ["ENGINE", "ENGINE = MEMORY", "ENGINE = Aria"],
  },
  typeName: {
    accepted: ["INT", "varchar(10) character set utf8mb4", "DECIMAL(8, 2)", "longtext"],
    rejected: ["int(11)", "serial", "json", "uuid", "inet4", "INET6"],
  },
};

// ---------------------------------------------------------------------------
// (1), (2) and (3): every rule has fixtures; round trip, formatting and JSON restoration.

// `columnAttributes.ConstraintCheck`, the external-table and the data statement codecs refuse every
// input they read,
// so they have no accepted input: the tests below check them, and the generic checks run over the
// other members. Every other codec is `grammar`'s own.
const { ConstraintCheck, ...columnAttributes } = grammar.columnAttributes;
const { dataStatements, declareExternalTable, ...grammarFields } = grammar;
const { DECLARE_EXTERNAL_TABLE, DELETE, INSERT, TRUNCATE, UPDATE, ...statementMembers } =
  grammar.statements;
const checkable = {
  ...grammarFields,
  columnAttributes: Object.freeze(columnAttributes),
  statements: Object.freeze(statementMembers),
};

grammarConformance("MariaDB", checkable, mariadbCorpus, { data: ["lexicon"], trivia });

test("MariaDB: columnAttributes.ConstraintCheck refuses what MySQL's member reads", () => {
  for (const input of [...constraintChecks, "constraint `c` check (a)"]) {
    const result = run(Effect.result(document(ConstraintCheck, trivia).decode(input)));
    assert.ok(Result.isFailure(result), input);
    assert.ok(result.failure instanceof ParseError, input);
    assert.equal(result.failure.committed, true, input);
    assert.deepEqual(result.failure.expected, [namedColumnCheckMessage], input);
    const value = run(document(mysql.columnAttributes.ConstraintCheck).decode(input));
    assert.ok(Result.isFailure(run(Effect.result(ConstraintCheck.encode(value)))), input);
  }
});

test("MariaDB: external-table codecs refuse what MySQL's grammar reads", () => {
  const input = "DECLARE EXTERNAL TABLE app.t (id INT PRIMARY KEY)";
  const value = run(document(mysql.declareExternalTable, trivia).decode(input));
  for (const codec of [declareExternalTable, DECLARE_EXTERNAL_TABLE.codec]) {
    const result = run(Effect.result(document(codec, trivia).decode(input)));
    assert.ok(Result.isFailure(result), input);
    assert.ok(result.failure instanceof ParseError, input);
    assert.equal(result.failure.committed, true, input);
    assert.deepEqual(result.failure.expected, [externalTableMessage], input);
    assert.ok(Result.isFailure(run(Effect.result(codec.encode(value)))), input);
  }
});

test("MariaDB: data statement codecs refuse what MySQL's grammar reads", () => {
  for (const [input, codecs] of [
    ["DELETE FROM t", [dataStatements.delete, DELETE.codec]],
    ["INSERT INTO t VALUES (1)", [dataStatements.insert, INSERT.codec]],
    ["TRUNCATE TABLE t", [dataStatements.truncate, TRUNCATE.codec]],
    ["UPDATE t SET a = 1", [dataStatements.update, UPDATE.codec]],
  ] as const) {
    const value = run(document(mysql.statement, trivia).decode(input));
    for (const codec of codecs as readonly Codec<Statement>[]) {
      const result = run(Effect.result(document(codec, trivia).decode(input)));
      assert.ok(Result.isFailure(result), input);
      assert.ok(result.failure instanceof ParseError, input);
      assert.equal(result.failure.committed, true, input);
      assert.ok(Result.isFailure(run(Effect.result(codec.encode(value)))), input);
    }
  }
});

test("each fixture directory has five files, and the rejected ones fail to parse", () => {
  const rule = textRule(schema);
  for (const directory of directories) {
    assert.ok(filesOf(directory).length >= 5, directory);
  }
  for (const file of rejected) {
    assert.ok(Result.isFailure(run(Effect.result(rule.decode(source(file))))), file);
  }
});

test("every valid fixture and accepted MySQL fixture formats to a fixed point", () => {
  const rule = textRule(schema);
  for (const { file, text } of schemas) {
    const once = run(rule.encode(run(rule.decode(text))));
    const twice = run(rule.encode(run(rule.decode(once))));
    assert.equal(twice, once, file);
  }
});

// ---------------------------------------------------------------------------
// The corpus: MySQL's valid fixtures that the subset accepts, then MariaDB's.

test("the corpus excludes exactly the MySQL fixtures that the subset rejects", () => {
  const rule = textRule(schema);
  const refused = mysqlFixtures
    .filter((fixture) => Result.isFailure(run(Effect.result(rule.decode(fixture.text)))))
    .map((fixture) => fixture.file.slice(fixture.file.lastIndexOf("/") + 1));
  assert.deepEqual(refused, Object.keys(excludedMysqlFixtures).toSorted());
  assert.equal(mysqlSchemas.length + refused.length, mysqlFixtures.length);
  for (const fixture of mysqlSchemas) {
    assert.match(fixture.file, /^\.\.\/mysql\/tests\/fixtures\/schema\/valid\/[a-z-]+\.sql$/);
    assert.equal(
      fixture.text,
      readFileSync(new URL(`../${fixture.file}`, import.meta.url), "utf8"),
    );
  }
  assert.deepEqual(
    mariadbSchemas.map((fixture) => fixture.file),
    valid.map((file) => `tests/fixtures/schema/${file}`),
  );
  assert.deepEqual(schemas, [...mysqlSchemas, ...mariadbSchemas]);
});

test("the ./conformance export is development-only", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.exports["./conformance"], "./tests/conformance/corpus.ts");
  assert.equal(manifest.publishConfig.exports["./conformance"], undefined);
});

// ---------------------------------------------------------------------------
// Model checks (ADR 0012 slice 6): format and JSON restoration of every corpus file's model.

modelConformance("MariaDB", { dialect, fromDatabaseSchema, schemas });

/**
 * Fixtures the static replay cannot read yet, with the slice of ADR 0036 expected to fix each.
 * MariaDB runs MySQL's equivalence and difference pairs, its own pairs and its schemas.
 */
const notReplayableYet: Readonly<Record<string, string>> = {};

replayConformance(
  "MariaDB",
  {
    dialect,
    differences,
    equivalences: [
      ...equivalences,
      ...scriptPairs(new URL("./fixtures/equivalence/", import.meta.url)),
    ],
    fromDatabaseSchema,
    schemas,
  },
  notReplayableYet,
);

// ADR 0037 H1: `rebase` lowers a regenerated migration between normal-form models.
test("every schema fixture can be written from its normal form", () => {
  for (const { file, text } of schemas) {
    const model = run(Effect.flatMap(dialect.parse(text), (ast) => dialect.toDatabaseSchema(ast)));
    assert.doesNotThrow(
      () => run(Effect.flatMap(dialect.normalizeSchema!(model), fromDatabaseSchema)),
      file,
    );
  }
});

// ---------------------------------------------------------------------------
// (5) Independence.

test("MariaDB grammars are independent of each other and of MySQL's grammar", () => {
  const second = mariadbGrammar();
  assertIndependent({ default: grammar, mysql, second }, [
    "schema",
    "createTable",
    "createDatabase",
    "createIndex",
    "createView",
    "query",
    "castType",
    "typeName",
    "columnAttributes",
    "tableElements",
    "tableOptions",
    "statements",
  ]);
  const left = textRule(grammar.schema);
  const right = textRule(second.schema);
  const mysqlRule = document(mysql.schema) as unknown as TextRule;
  // Interleave parses and formats across the MariaDB instances, in both orders, and MySQL's.
  for (const [reader, writer] of [
    [left, right],
    [right, left],
  ] as const) {
    for (const { file, text } of schemas) {
      const value = run(reader.decode(text));
      const formatted = run(writer.encode(value));
      const key = file.startsWith("../") ? file : file.slice("tests/fixtures/schema/".length);
      assert.equal(formatted, isolation.corpus.get(key), file);
      assert.deepEqual(run(writer.decode(formatted)), run(reader.decode(formatted)), file);
      // MySQL's grammar reads every corpus file but those with `USING HASH`, which it refuses
      // (ADR 0021 Decision 2); it skips `/*m!` as a plain comment too.
      assert.equal(
        Result.isSuccess(run(Effect.result(mysqlRule.decode(text)))),
        !/USING HASH/i.test(text),
        file,
      );
    }
  }
  // MySQL's grammar still reads the forms MariaDB rejects.
  for (const fixture of mysqlFixtures) {
    assert.ok(Result.isSuccess(run(Effect.result(mysqlRule.decode(fixture.text)))), fixture.file);
  }
  // Each instance formats the whole corpus byte-identically to the snapshot.
  for (const rule of [left, right]) {
    const outputs = formatCorpus(rule);
    assert.deepEqual([...outputs.keys()], [...isolation.corpus.keys()]);
    for (const [file, output] of isolation.corpus) {
      assert.equal(outputs.get(file), output, file);
    }
  }
  isolation.assertUnchanged();
  assert.ok(isolation.corpus.size >= 25, `corpus size ${isolation.corpus.size}`);
});
