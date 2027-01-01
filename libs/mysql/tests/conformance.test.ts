// Conformance checks of ADR 0009 Decision 8 for the MySQL grammar: every rule has accepted and
// rejected inputs, round-trip symmetry, formatting stability, JSON restoration of the AST, and
// independence of grammar instances, and the model chain with a test-local dialect record.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import {
  assertIndependent,
  captureIsolation,
  grammarConformance,
  modelConformance,
  replayConformance,
} from "@uncutsql/conformance";
import type { RuleCorpus, TextRule } from "@uncutsql/conformance";
import { differences, equivalences, schemas } from "@uncutsql/mysql/conformance";

import { castTypeNames } from "../src/codecs/expression/cast-type.ts";
import {
  binaryPrecedence,
  logicalPrecedence,
  precedence,
} from "../src/codecs/expression/precedence.ts";
import { keywordFunctions, typedLiteralTypes } from "../src/codecs/expression/types.ts";
import { typeNames } from "../src/codecs/type-name.ts";
import { mysqlGrammar } from "../src/grammar.ts";
import { dialect, fromDatabaseSchema, grammar, schema } from "../src/index.ts";
import { mysqlLexicon, nonReservedKeywords, reservedKeywords, trivia } from "../src/tokens.ts";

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

/** The output of a schema codec for every fixture file. */
const deletes = {
  accepted: ["DELETE FROM t", "delete from db.t where a = 1"],
  rejected: ["DELETE t FROM t", "DELETE FROM t LIMIT 1", "TRUNCATE t"],
};
const inserts = {
  accepted: ["INSERT INTO t VALUES (1)", "insert into db.t (a, b) values (1, 'x'), (null, a + 1)"],
  rejected: ["INSERT t VALUES (1)", "INSERT INTO t VALUES ()", "INSERT INTO t SET a = 1"],
};
const truncates = {
  accepted: ["TRUNCATE t", "truncate table db.t"],
  rejected: ["TRUNCATE t, u", "DELETE FROM t"],
};
const updates = {
  accepted: ["UPDATE t SET a = 1", "update db.t as x set x.a = 1, b = a where b > 0"],
  rejected: ["UPDATE t x SET a = 1", "UPDATE t SET a = DEFAULT", "DELETE FROM t"],
};

const formatCorpus = (rule: TextRule = textRule(schema)): ReadonlyMap<string, string> =>
  new Map(
    directories.flatMap((directory) =>
      filesOf(directory).map((file) => [file, format(rule, source(file))] as const),
    ),
  );

/** The exported module-level word lists and tables that grammars read. */
const sharedState = () => ({
  binaryPrecedence: Object.entries(binaryPrecedence),
  castTypeNames: [...castTypeNames],
  keywordFunctions: [...keywordFunctions],
  lexicon: Object.entries(mysqlLexicon).map(([category, words]) => [category, [...words]]),
  logicalPrecedence: Object.entries(logicalPrecedence),
  nonReservedKeywords: [...nonReservedKeywords],
  precedence: Object.entries(precedence),
  reservedKeywords: [...reservedKeywords],
  typedLiteralTypes: [...typedLiteralTypes],
  typeNames: [...typeNames],
});

const isolation = captureIsolation({ corpus: () => formatCorpus(), sharedState });

// ---------------------------------------------------------------------------
// The corpus: inputs for every rule of the grammar.

const valid = filesOf("valid");
const rejected = [...filesOf("rejected/invalid"), ...filesOf("rejected/out-of-scope")];

const table = `CREATE TABLE IF NOT EXISTS app.t (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, a VARCHAR(10) NOT NULL DEFAULT 'x', CONSTRAINT ck CHECK (a <> '')) ENGINE = InnoDB`;

const mysqlCorpus: RuleCorpus = {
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
      "ADD PRIMARY KEY (a)",
      "ADD UNIQUE KEY u (a)",
      "ADD CONSTRAINT c CHECK (a > 0)",
      "ADD FOREIGN KEY (a) REFERENCES p (id)",
      "DROP PRIMARY KEY",
      "DROP INDEX i",
      "DROP FOREIGN KEY f",
      "DROP CHECK c",
      "RENAME INDEX i TO j",
    ],
    rejected: [
      "DROP CONSTRAINT c",
      "ADD a INT",
      "RENAME COLUMN a b",
      "ALTER COLUMN a SET DEFAULT NOW()",
    ],
  },
  castType: {
    accepted: ["SIGNED", "unsigned integer", "DECIMAL(8, 2)", "CHAR(3)", "DATETIME(6)", "JSON"],
    rejected: ["INT", "VARCHAR(3)", "DECIMAL("],
  },
  columnAttribute: {
    accepted: ["NOT NULL", "CONSTRAINT c CHECK (a > 0)", "CONSTRAINT CHECK (a)", "KEY"],
    rejected: [
      "CONSTRAINT c",
      "CONSTRAINT c UNIQUE",
      "REFERENCES p (id)",
      "COMMENT 'x'",
      "NOT ENFORCED",
      "COLLATE utf8mb4_bin",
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
  "columnAttributes.ConstraintCheck": {
    accepted: ["CONSTRAINT c CHECK (a > 0)", "CONSTRAINT CHECK (a)", "constraint `c` check (a)"],
    rejected: [
      "CONSTRAINT c",
      "CONSTRAINT c UNIQUE",
      "CHECK (a)",
      "CONSTRAINT c CHECK (a) ENFORCED",
    ],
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
      "b INT AS (a + 1) STORED NOT NULL UNIQUE KEY",
      "c DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)",
      "d INT CONSTRAINT d_positive CHECK (d > 0) KEY",
    ],
    rejected: [
      "a",
      "select INT",
      "a INT NOT",
      "a INT NOT NULL AS (1)",
      "a INT REFERENCES p (id)",
      "a INT INVISIBLE",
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
      "CREATE DATABASE d DEFAULT ENCRYPTION = 'N'",
      "CREATE DATABASE d READ ONLY = 1",
      "CREATE DATABASE a.b",
      "CREATE TABLE t (a INT)",
    ],
  },
  createIndex: {
    accepted: [
      "CREATE INDEX i ON t (a)",
      "create unique index `U` on db.t (a(10) DESC, (lower(b)) ASC, c)",
      "CREATE INDEX i USING BTREE ON t (a)",
      "CREATE UNIQUE INDEX i ON t (a) using btree",
    ],
    rejected: [
      "CREATE INDEX ON t (a)",
      "CREATE INDEX i ON t",
      "CREATE INDEX i ON a.b.c (x)",
      "CREATE FULLTEXT INDEX f ON t (b)",
      "CREATE SPATIAL INDEX s ON t (g)",
      "CREATE INDEX i USING HASH ON t (a)",
      "CREATE INDEX i USING BTREE ON t (a) USING BTREE",
      "CREATE INDEX i ON t (a) COMMENT 'x'",
      "CREATE INDEX i ON t (a) ALGORITHM = COPY",
      "CREATE INDEX i ON t (a) LOCK = SHARED",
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
      "CREATE TABLE a.b.c (a INT)",
      "CREATE TABLE t LIKE p",
      "CREATE TABLE t (LIKE p)",
      "CREATE TABLE t AS SELECT 1",
      "CREATE TABLE t (a INT) SELECT 1",
      "CREATE TABLE t (a INT) PARTITION BY HASH (a)",
      "CREATE TABLE t (a INT) ENGINE = InnoDB,",
      "CREATE TABLE t (a INT) START TRANSACTION",
    ],
  },
  createView: {
    accepted: [
      "CREATE VIEW v AS SELECT a FROM t",
      "create view db.`V` (x, y) as select t.a, count(*) n from db.t group by t.a",
      "CREATE VIEW v AS SELECT * FROM t UNION ALL SELECT * FROM u ORDER BY a LIMIT 1",
      "CREATE SQL SECURITY INVOKER VIEW v AS SELECT a FROM t",
      "CREATE VIEW v AS SELECT a FROM t WITH LOCAL CHECK OPTION",
    ],
    rejected: [
      "CREATE VIEW v",
      "CREATE VIEW v AS",
      "CREATE VIEW a.b.c AS SELECT a FROM t",
      "CREATE VIEW v (x) AS SELECT a, b FROM t",
      "CREATE OR REPLACE VIEW v AS SELECT a FROM t",
      "CREATE ALGORITHM = MERGE VIEW v AS SELECT a FROM t",
      "CREATE DEFINER = CURRENT_USER VIEW v AS SELECT a FROM t",
      "CREATE SQL SECURITY VIEW v AS SELECT a FROM t",
      "CREATE VIEW v AS SELECT a FROM t WITH CHECK",
      "CREATE TABLE t (a INT)",
    ],
  },
  "dataStatements.delete": deletes,
  "dataStatements.insert": inserts,
  "dataStatements.truncate": truncates,
  "dataStatements.update": updates,
  declareExternalTable: {
    accepted: [
      "DECLARE EXTERNAL TABLE app.t ()",
      "DECLARE EXTERNAL TABLE app.t (id INT NOT NULL PRIMARY KEY, UNIQUE (id))",
    ],
    rejected: [
      "CREATE TABLE app.t (id INT)",
      "DECLARE EXTERNAL TABLE app.t (id INT PRIMARY KEY DESC)",
      "DECLARE EXTERNAL TABLE app.t (PRIMARY KEY (id(5)))",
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
    accepted: ["a AND b OR NOT c", "a BETWEEN 1 AND 2", "CASE WHEN a THEN 1 END"],
    rejected: ["a AND", "(SELECT 1)", "1 +"],
  },
  identifier: {
    accepted: ["account", "`select`", "`Mixed Case`", "`a``b`", "__uncutsql_guard_1"],
    rejected: ["select", '"account"', "`unterminated", "1a b"],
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
      "SELECT a 'x' FROM t",
      "SELECT db.t.* FROM db.t",
      "WITH x AS (SELECT 1 AS a) SELECT a FROM x",
      "SELECT a FROM (SELECT 1 AS a) AS d",
      "SELECT a FROM t, u",
      "SELECT a FROM t NATURAL JOIN u",
      "SELECT a FROM t STRAIGHT_JOIN u",
      "SELECT a FROM t JOIN u JOIN w ON 1",
      "SELECT a FROM t LEFT JOIN u",
      "SELECT a FROM t GROUP BY a WITH ROLLUP",
      "SELECT a FROM t WINDOW w AS ()",
      "VALUES ROW(1)",
      "TABLE t",
      "SELECT a INTO @x FROM t",
      "SELECT a FROM t FOR UPDATE",
      "SELECT a FROM t USE INDEX (i)",
      "SELECT SQL_NO_CACHE a FROM t",
      "SELECT HIGH_PRIORITY a FROM t",
      "SELECT a FROM t UNION (SELECT b FROM u)",
      "SELECT a FROM t OFFSET 1",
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
      "CREATE SCHEMA s; CREATE TABLE s.t (a INT);",
      "DECLARE EXTERNAL TABLE app.t (id INT PRIMARY KEY);",
      ...valid.map(source),
    ],
    rejected: [
      "CREATE TABLE a (x INT) CREATE TABLE b (y INT)",
      "DECLARE EXTERNAL TABLE app.t (PRIMARY KEY (id DESC));",
      ...rejected.map(source),
    ],
  },
  statement: {
    accepted: [
      table,
      "CREATE DATABASE IF NOT EXISTS d",
      "CREATE SCHEMA s CHARSET ascii",
      "CREATE INDEX i ON t (a)",
      "CREATE UNIQUE INDEX u ON t ((a + 1) DESC)",
      "CREATE VIEW v AS SELECT a FROM t",
      "DECLARE EXTERNAL TABLE app.t (id INT PRIMARY KEY)",
    ],
    rejected: [
      "CREATE",
      "DECLARE EXTERNAL VIEW app.v AS SELECT 1",
      "REPLACE INTO t VALUES (1)",
      "CREATE OR REPLACE VIEW v AS SELECT a FROM t",
      "CREATE ALGORITHM = UNDEFINED VIEW v AS SELECT a FROM t",
      "CREATE TRIGGER x",
      "CREATE TEMPORARY TABLE t (a INT)",
      "CREATE TEMPORARY DATABASE d",
      "CREATE FULLTEXT INDEX f ON t (b)",
      "CREATE UNIQUE TABLE t (a INT)",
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
    rejected: ["CREATE TABLE t (a INT)", "CREATE DATABASE d READ ONLY 0"],
  },
  "statements.DECLARE_EXTERNAL_TABLE.codec": {
    accepted: ["DECLARE EXTERNAL TABLE app.t (id INT PRIMARY KEY)"],
    rejected: ["CREATE TABLE app.t (id INT)", "DECLARE EXTERNAL TABLE app.t (UNIQUE (id DESC))"],
  },
  "statements.DELETE.codec": deletes,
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
    rejected: ["CREATE TABLE t (a INT)", "CREATE INDEX i ON t (a) INVISIBLE"],
  },
  "statements.INSERT.codec": inserts,
  "statements.RENAME_TABLE.codec": {
    accepted: ["RENAME TABLE a TO b"],
    rejected: ["DROP TABLE t"],
  },
  "statements.TABLE.codec": {
    accepted: [table],
    rejected: ["CREATE DATABASE d", "CREATE TABLE t (a INT) TABLESPACE x"],
  },
  "statements.TRUNCATE.codec": truncates,
  "statements.UPDATE.codec": updates,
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
      "CONSTRAINT c INDEX i (a)",
      "FULLTEXT INDEX f (a)",
      "SPATIAL KEY s (g)",
      "LIKE p",
      "CHECK (a) NOT ENFORCED",
    ],
  },
  "tableElements.Check": {
    accepted: ["CHECK (a > 0 OR b IS NULL)"],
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
      "FOREIGN KEY (a)",
      "FOREIGN KEY (a) REFERENCES p",
      "FOREIGN KEY (a) REFERENCES p (id) MATCH FULL",
      "FOREIGN KEY (a) REFERENCES p (id) ON DELETE SET DEFAULT",
      "FOREIGN KEY (a) REFERENCES p (id) ON DELETE CASCADE ON DELETE RESTRICT",
    ],
  },
  "tableElements.Index": {
    accepted: [
      "INDEX i (a)",
      "KEY k (a(10) DESC, (lower(b)) ASC)",
      "INDEX i USING BTREE (a)",
      "INDEX i (a) USING BTREE",
    ],
    rejected: [
      "INDEX (a)",
      "INDEX i",
      "INDEX USING BTREE (a)",
      "INDEX i (a) USING HASH",
      "INDEX i (a) USING RTREE",
      "INDEX i (a) USING `BTREE`",
      "INDEX i USING BTREE (a) USING BTREE",
      "INDEX i (a) COMMENT 'x'",
      "INDEX i (a) INVISIBLE",
    ],
  },
  "tableElements.PrimaryKey": {
    accepted: ["PRIMARY KEY (a)", "PRIMARY KEY (a, b(4) DESC)", "PRIMARY KEY USING BTREE (a)"],
    rejected: [
      "PRIMARY KEY",
      "PRIMARY KEY ()",
      "PRIMARY KEY pk (a)",
      "PRIMARY KEY USING HASH (a)",
      "PRIMARY KEY (a) USING HASH",
    ],
  },
  "tableElements.Unique": {
    accepted: [
      "UNIQUE (a)",
      "UNIQUE KEY u (a, b)",
      "UNIQUE INDEX u ((a + 1))",
      "UNIQUE USING BTREE (a)",
      "UNIQUE KEY u (a) USING BTREE",
    ],
    rejected: ["UNIQUE", "UNIQUE u", "UNIQUE (a) KEY_BLOCK_SIZE = 8", "UNIQUE (a) WITH PARSER p"],
  },
  tableOption: {
    accepted: ["ENGINE = InnoDB", "DEFAULT CHARSET = utf8mb4", "COLLATE utf8mb4_bin"],
    rejected: [
      "ENGINE = MyISAM",
      "AUTO_INCREMENT = 10",
      "COMMENT = 'x'",
      "ROW_FORMAT = DYNAMIC",
      "DATA DIRECTORY = '/tmp'",
      "STATS_PERSISTENT = 0",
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
    rejected: ["ENGINE", "ENGINE = MEMORY", "ENGINE_ATTRIBUTE = '{}'"],
  },
  typeName: {
    accepted: ["INT", "varchar(10) character set utf8mb4", "DECIMAL(8, 2)", "bigint unsigned"],
    rejected: ["int(11)", "serial", "bit(1)"],
  },
};

// ---------------------------------------------------------------------------
// (1), (2) and (3): every rule has fixtures; round trip, formatting and JSON restoration.

// The lexicon is data; trivia surrounds every rule. The `schema` fixture holds every valid file.
grammarConformance("MySQL", grammar, mysqlCorpus, { data: ["lexicon"], trivia });

const supported = /is not supported|are not supported/;

test("each fixture directory has five files; rejected ones fail, out-of-scope ones name the form", () => {
  const rule = textRule(schema);
  for (const directory of directories) {
    assert.ok(filesOf(directory).length >= 5, directory);
  }
  for (const file of rejected) {
    const result = run(Effect.result(rule.decode(source(file))));
    assert.ok(Result.isFailure(result), `${file} is accepted`);
    if (file.startsWith("rejected/out-of-scope/")) {
      assert.match(String(result.failure), supported, file);
    }
  }
});

test("every valid fixture formats to a fixed point", () => {
  const rule = textRule(schema);
  for (const file of valid) {
    const once = run(rule.encode(run(rule.decode(source(file)))));
    const twice = run(rule.encode(run(rule.decode(once))));
    assert.equal(twice, once, file);
  }
});

// ---------------------------------------------------------------------------
// (5) Independence.

test("two grammar instances are independent, frozen and leave shared state untouched", () => {
  const first = mysqlGrammar();
  const second = mysqlGrammar();
  assertIndependent({ default: grammar, first, second }, [
    "schema",
    "createTable",
    "createDatabase",
    "createIndex",
    "createView",
    "query",
    "columnAttributes",
    "tableElements",
    "tableOptions",
    "statements",
  ]);
  const left = textRule(first.schema);
  const right = textRule(second.schema);
  // Interleave parses and formats across instances, in both orders.
  for (const [reader, writer] of [
    [left, right],
    [right, left],
  ] as const) {
    for (const file of valid) {
      const value = run(reader.decode(source(file)));
      const formatted = run(writer.encode(value));
      assert.equal(formatted, isolation.corpus.get(file), file);
      assert.deepEqual(run(writer.decode(formatted)), run(reader.decode(formatted)), file);
    }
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
  assert.ok(isolation.corpus.size >= 30, `corpus size ${isolation.corpus.size}`);
});

// ---------------------------------------------------------------------------
// Model conformance with the exported dialect record (ADR 0010 Decision 6).

modelConformance("MySQL", { dialect, fromDatabaseSchema, schemas });

/** Fixtures the static replay cannot read yet, with the slice of ADR 0036 expected to fix each. */
const notReplayableYet: Readonly<Record<string, string>> = {};

replayConformance(
  "MySQL",
  { dialect, differences, equivalences, fromDatabaseSchema, schemas },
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

test("the schema corpus is every valid fixture", () => {
  assert.deepEqual(
    schemas.map((fixture) => fixture.file),
    valid.map((file) => `tests/fixtures/schema/${file}`),
  );
});

test("the ./conformance export is development-only", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.exports["./conformance"], "./tests/conformance/corpus.ts");
  assert.equal(manifest.publishConfig.exports["./conformance"], undefined);
});
