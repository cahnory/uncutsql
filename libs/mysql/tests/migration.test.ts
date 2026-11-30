// Lowering and encoding of ADR 0010 slice 2 (Decisions 1 to 3): one `unsupported/<case>` fixture
// per diagnostic code of the slice, the order of the phases it exercises, the empty plan, the
// script format and the golden scripts of the pair cases. Their native execution lives in
// `native.test.ts`.
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import type { DatabaseMigration, DatabaseSchema } from "@uncutsql/core";

import {
  encodeMigration,
  grammar,
  lowerMigration,
  MigrationPlanError,
  trivia,
} from "../src/index.ts";
import type { MigrationDiagnosticCode, MigrationPlan } from "../src/index.ts";
import {
  caseModel,
  caseResolutions,
  migrationScript,
  modelOf,
  scriptStatements,
  upMigration,
} from "./native/migrations.ts";

const migrations = new URL("./fixtures/migrations/", import.meta.url);
const unsupported = new URL("unsupported/", migrations);
const valid = new URL("./fixtures/schema/valid/", import.meta.url);

const header =
  "-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.";

const lower = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(Effect.result(lowerMigration(migration, before, after)));

const sqlOf = (beforeSql: string, afterSql: string): string =>
  migrationScript(modelOf(beforeSql), modelOf(afterSql));

const position = (lines: readonly string[], prefix: string): number => {
  const index = lines.findIndex((line) => line.startsWith(prefix));
  assert.ok(index >= 0, `${prefix} in\n${lines.join("\n")}`);
  return index;
};

/** Asserts that the statements starting with each prefix appear in this order. */
const assertOrder = (text: string, prefixes: readonly string[]) => {
  const lines = scriptStatements(text);
  const positions = prefixes.map((prefix) => position(lines, prefix));
  assert.deepEqual(
    positions,
    positions.toSorted((left, right) => left - right),
    `${prefixes.join(" < ")} in\n${text}`,
  );
};

// ---------------------------------------------------------------------------
// Unsupported changes: one fixture per diagnostic code of the slice.

const cases = globSync("*/expected.json", { cwd: unsupported })
  .map((file) => file.slice(0, -"/expected.json".length))
  .toSorted();

const expectedOf = (name: string) =>
  JSON.parse(readFileSync(new URL(`${name}/expected.json`, unsupported), "utf8")) as readonly {
    readonly code: MigrationDiagnosticCode;
  }[];

/** The codes this slice reports; the others come with alterations (slices 3 and 4). */
const sliceCodes: readonly MigrationDiagnosticCode[] = [
  "DerivedNameCollision",
  "DerivedNameTooLong",
  "ReservedName",
  "RetainedForeignKey",
  "UnresolvedCharset",
  "UnsupportedAlteration",
  "UnsupportedNamespace",
  "UnsupportedTableOption",
  "UnsupportedTrigger",
  "ViewCycle",
  "ViewReferencesMissingRelation",
];

test("every diagnostic code of the slice has an unsupported fixture", () => {
  const codes = new Set(cases.flatMap((name) => expectedOf(name).map((item) => item.code)));
  assert.deepEqual([...codes].toSorted(), [...sliceCodes].toSorted());
});

for (const name of cases) {
  test(`unsupported/${name} fails with its diagnostics`, () => {
    const directory = new URL(`${name}/`, unsupported);
    const before = caseModel(directory, "before");
    const after = caseModel(directory, "after");
    const result = lower(upMigration(before, after, caseResolutions(directory)), before, after);
    assert.ok(Result.isFailure(result), `${name} lowers`);
    assert.ok(result.failure instanceof MigrationPlanError, result.failure.message);
    assert.deepEqual(
      result.failure.diagnostics.map(({ code, column, table }) => ({
        code,
        ...(column === undefined ? {} : { column }),
        table,
      })),
      expectedOf(name),
    );
    for (const item of result.failure.diagnostics) {
      // Every message names the object and the remedy.
      assert.match(item.message, /; [a-z]/, item.message);
    }
  });
}

test("drop guards are refused until slice 4 lowers them", () => {
  const before = modelOf("CREATE TABLE t (a INT)");
  const after = modelOf("");
  const migration = upMigration(before, after, { t: { action: "drop_if_empty" } });
  assert.ok(migration.dropGuards?.length);
  const result = lower(migration, before, after);
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map((item) => item.code),
    ["UnsupportedAlteration"],
  );
});

test("values the subset cannot write fail as fromDatabaseSchema refuses them", () => {
  const before = modelOf("");
  const after = modelOf("CREATE TABLE t (a INT)");
  const broken: DatabaseSchema = {
    ...after,
    tables: [{ ...after.tables[0]!, columns: [{ ...after.tables[0]!.columns[0]!, key: "x" }] }],
  };
  const result = lower(upMigration(before, after), before, broken);
  assert.ok(Result.isFailure(result) && result.failure instanceof EncodeError);
});

// ---------------------------------------------------------------------------
// Ordering (Decision 2) for whole-object statements.

test("phase 2 creates and alters databases first and phase 11 drops them last", () => {
  assertOrder(sqlOf("", "CREATE DATABASE app; CREATE TABLE app.t (a INT)"), [
    "CREATE DATABASE app",
    "CREATE TABLE app.t",
  ]);
  assertOrder(sqlOf("CREATE DATABASE app; CREATE TABLE app.t (a INT)", ""), [
    "DROP TABLE app.t",
    "DROP DATABASE app",
  ]);
  assert.deepEqual(
    scriptStatements(
      sqlOf("CREATE DATABASE app CHARACTER SET latin1", "CREATE DATABASE app CHARACTER SET ascii"),
    ),
    ["ALTER DATABASE app CHARACTER SET = ascii COLLATE = ascii_general_ci"],
  );
});

test("phases 3, 5, 8 and 10: views dropped, tables dropped, tables created, views created", () => {
  const text = sqlOf(
    "CREATE TABLE a (x INT); CREATE VIEW va AS SELECT x FROM a",
    "CREATE TABLE b (x INT); CREATE VIEW vb AS SELECT x FROM b",
  );
  assert.deepEqual(scriptStatements(text), [
    "DROP VIEW va",
    "DROP TABLE a",
    "CREATE TABLE b (x INT)",
    "CREATE VIEW vb AS SELECT x FROM b",
  ]);
});

test("phase 3 drops the readers of dropped relations, dependents first, in one statement", () => {
  const text = sqlOf(
    `CREATE TABLE t (x INT); CREATE TABLE k (x INT);
     CREATE VIEW v1 AS SELECT x FROM t; CREATE VIEW v2 AS SELECT x FROM v1;
     CREATE VIEW v3 AS SELECT x FROM v2; CREATE VIEW other AS SELECT x FROM k;
     CREATE VIEW r AS SELECT x FROM k`,
    "CREATE TABLE k (x INT); CREATE VIEW other AS SELECT x FROM k; CREATE VIEW r AS SELECT x, 1 AS y FROM k",
  );
  assert.deepEqual(scriptStatements(text), [
    "DROP VIEW v3, v2, v1, r",
    "DROP TABLE t",
    "CREATE VIEW r AS SELECT x, 1 AS y FROM k",
  ]);
});

test("phase 10 creates views after their dependencies, including recreated readers", () => {
  const text = sqlOf(
    "CREATE TABLE t (x INT); CREATE VIEW base AS SELECT x FROM t; CREATE VIEW top AS SELECT x FROM base",
    "CREATE TABLE t (x INT); CREATE VIEW base AS SELECT x, x AS y FROM t; CREATE VIEW top AS SELECT x FROM base",
  );
  assert.deepEqual(scriptStatements(text), [
    "DROP VIEW top, base",
    "CREATE VIEW base AS SELECT x, x AS y FROM t",
    "CREATE VIEW top AS SELECT x FROM base",
  ]);
});

test("phase 4 drops the foreign keys of a cycle among dropped tables, then phase 5 the tables, children first", () => {
  const cycle = `CREATE TABLE a (id INT PRIMARY KEY, b INT, FOREIGN KEY (b) REFERENCES b (id));
    CREATE TABLE b (id INT PRIMARY KEY, a INT, FOREIGN KEY (a) REFERENCES a (id));
    CREATE TABLE c (id INT PRIMARY KEY, a INT, self INT, FOREIGN KEY (a) REFERENCES a (id),
      FOREIGN KEY (self) REFERENCES c (id))`;
  const text = sqlOf(cycle, "");
  assert.deepEqual(scriptStatements(text), [
    "ALTER TABLE b DROP FOREIGN KEY b_ibfk_1",
    "DROP TABLE c, a, b",
  ]);
  assert.deepEqual(
    text.split("\n").filter((line) => line.startsWith("-- WARNING:")),
    [
      "-- WARNING: Dropping table c removes all its data.",
      "-- WARNING: Dropping table a removes all its data.",
      "-- WARNING: Dropping table b removes all its data.",
    ],
  );
});

test("phase 8 creates referenced tables first; phase 9 adds the foreign keys of cycles", () => {
  const text = sqlOf(
    "",
    `CREATE TABLE child (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES parent (id));
     CREATE TABLE parent (id INT PRIMARY KEY, up INT, FOREIGN KEY (up) REFERENCES parent (id));
     CREATE TABLE x (id INT PRIMARY KEY, y INT, FOREIGN KEY (y) REFERENCES y (id));
     CREATE TABLE y (id INT PRIMARY KEY, x INT, FOREIGN KEY (x) REFERENCES x (id))`,
  );
  assert.deepEqual(scriptStatements(text), [
    "CREATE TABLE parent (id INT NOT NULL, up INT, PRIMARY KEY (id), INDEX up (up), CONSTRAINT parent_ibfk_1 FOREIGN KEY (up) REFERENCES parent (id))",
    "CREATE TABLE child (id INT NOT NULL, p INT, PRIMARY KEY (id), INDEX p (p), CONSTRAINT child_ibfk_1 FOREIGN KEY (p) REFERENCES parent (id))",
    "CREATE TABLE y (id INT NOT NULL, x INT, PRIMARY KEY (id), INDEX x (x))",
    "CREATE TABLE x (id INT NOT NULL, y INT, PRIMARY KEY (id), INDEX y (y), CONSTRAINT x_ibfk_1 FOREIGN KEY (y) REFERENCES y (id))",
    "ALTER TABLE y ADD CONSTRAINT y_ibfk_1 FOREIGN KEY (x) REFERENCES x (id)",
  ]);
});

test("CREATE TABLE names every CHECK and foreign key and moves column checks to the table", () => {
  const text = sqlOf(
    "CREATE TABLE p (id INT PRIMARY KEY)",
    `CREATE TABLE p (id INT PRIMARY KEY);
     CREATE TABLE IF NOT EXISTS t (a INT CHECK (a > 0), b INT CONSTRAINT bp CHECK (b > 0),
       CONSTRAINT fa FOREIGN KEY ia (a) REFERENCES p (id), FOREIGN KEY ib (b) REFERENCES p (id),
       CHECK (a < b))`,
  );
  assert.deepEqual(scriptStatements(text), [
    "CREATE TABLE t (a INT, b INT, INDEX fa (a), INDEX ib (b), CONSTRAINT t_chk_1 CHECK (a > 0), CONSTRAINT bp CHECK (b > 0), CONSTRAINT fa FOREIGN KEY (a) REFERENCES p (id), CONSTRAINT t_ibfk_1 FOREIGN KEY (b) REFERENCES p (id), CONSTRAINT t_chk_2 CHECK (a < b))",
  ]);
});

test("each table gets one statement per phase", () => {
  for (const file of globSync("*.sql", { cwd: valid })) {
    const model = modelOf(readFileSync(new URL(file, valid), "utf8"));
    for (const text of [migrationScript(modelOf(""), model), migrationScript(model, modelOf(""))]) {
      const lines = scriptStatements(text);
      assert.equal(new Set(lines).size, lines.length, `${file}\n${text}`);
      assert.ok(lines.filter((line) => line.startsWith("DROP TABLE")).length <= 1, file);
      assert.ok(lines.filter((line) => line.startsWith("DROP VIEW")).length <= 1, file);
    }
  }
});

// ---------------------------------------------------------------------------
// Script format (Decision 3).

test("an empty plan encodes to an empty script", () => {
  assert.equal(Effect.runSync(encodeMigration({ statements: [], warnings: [] })), "");
  assert.equal(sqlOf("CREATE TABLE t (a INT)", "CREATE TABLE t (a INT)"), "");
});

test("a script is the fixed first line, the warnings, then one statement per line", () => {
  const plan: MigrationPlan = {
    statements: [
      { _tag: "DropTables", tables: [{ name: "audit" }] },
      { _tag: "DropDatabase", name: "legacy" },
    ],
    warnings: [
      {
        code: "TableDataLoss",
        message: "Dropping table audit removes all its data.\nTwice.",
        table: { name: "audit" },
      },
    ],
  };
  assert.equal(
    Effect.runSync(encodeMigration(plan)),
    [
      header,
      "-- WARNING: Dropping table audit removes all its data. Twice.",
      "DROP TABLE audit;",
      "DROP DATABASE legacy;",
    ].join("\n"),
  );
});

const column = (text: string) =>
  Effect.runSync(document(grammar.columnDefinition, trivia).decode(text));

test("every planned statement and action is written through the dialect's codecs", () => {
  const plan: MigrationPlan = {
    statements: [
      { _tag: "Guard", name: "__uncutsql_guard_1", table: { name: "audit" } },
      {
        _tag: "Guard",
        column: "note",
        name: "__uncutsql_guard_2",
        table: { name: "select", schema: "app" },
      },
      {
        _tag: "RenameTables",
        pairs: [
          [{ name: "a", schema: "app" }, "b"],
          [{ name: "c" }, "order"],
        ],
      },
      {
        _tag: "AlterTable",
        actions: [
          { _tag: "DropForeignKey", name: "f" },
          { _tag: "DropCheck", name: "c" },
          { _tag: "DropIndex", name: "i" },
          { _tag: "DropPrimaryKey" },
          { _tag: "DropColumn", column: "key" },
          { _tag: "RenameColumn", name: "a", target: "b" },
          { _tag: "RenameIndex", name: "i", target: "j" },
          { _tag: "AddColumn", column: column("n INT NOT NULL"), position: { first: true } },
          { _tag: "ModifyColumn", column: column("m INT"), position: { after: "n" } },
          {
            _tag: "SetDefault",
            column: "n",
            value: { _tag: "Default", literal: { _tag: "StringLiteral", value: "it's" } },
          },
          { _tag: "DropDefault", column: "m" },
          { _tag: "AddPrimaryKey", keyParts: [{ column: "n" }] },
          { _tag: "AddIndex", element: { _tag: "Unique", keyParts: [{ column: "n" }], name: "u" } },
          {
            _tag: "AddIndex",
            element: { _tag: "Index", keyParts: [{ column: "m", order: "DESC" }], name: "k" },
          },
          {
            _tag: "AddCheck",
            element: {
              _tag: "Check",
              constraint: "c2",
              expression: { _tag: "BooleanLiteral", value: true },
            },
          },
          {
            _tag: "AddForeignKey",
            element: {
              _tag: "ForeignKey",
              columns: ["n"],
              constraint: "f2",
              referencedColumns: ["id"],
              referencedTable: "p",
            },
          },
          { _tag: "DefaultCharset", charset: "latin1", collation: "latin1_bin" },
        ],
        table: { name: "t" },
      },
    ],
    warnings: [],
  };
  assert.deepEqual(scriptStatements(Effect.runSync(encodeMigration(plan))), [
    "ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE)",
    "ALTER TABLE app.`select` ADD CONSTRAINT __uncutsql_guard_2 CHECK (note IS NULL)",
    "RENAME TABLE app.a TO app.b, c TO `order`",
    [
      "ALTER TABLE t DROP FOREIGN KEY f, DROP CHECK c, DROP INDEX i, DROP PRIMARY KEY,",
      "DROP COLUMN `key`, RENAME COLUMN a TO b, RENAME INDEX i TO j, ADD COLUMN n INT NOT NULL FIRST,",
      "MODIFY COLUMN m INT AFTER n, ALTER COLUMN n SET DEFAULT 'it''s', ALTER COLUMN m DROP DEFAULT,",
      "ADD PRIMARY KEY (n), ADD UNIQUE KEY u (n), ADD INDEX k (m DESC), ADD CONSTRAINT c2 CHECK (TRUE),",
      "ADD CONSTRAINT f2 FOREIGN KEY (n) REFERENCES p (id),",
      "DEFAULT CHARACTER SET = latin1 COLLATE = latin1_bin",
    ].join(" "),
  ]);
  const unnamed = encodeMigration({
    statements: [
      {
        _tag: "AlterTable",
        actions: [
          {
            _tag: "AddCheck",
            element: { _tag: "Check", expression: { _tag: "BooleanLiteral", value: true } },
          },
        ],
        table: { name: "t" },
      },
    ],
    warnings: [],
  });
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(unnamed))));
});

const forbidden =
  /"|^(BEGIN|COMMIT|ROLLBACK|START|SET|USE|LOCK|UNLOCK|DELIMITER)\b|\/\*|IF NOT EXISTS|IF EXISTS/m;

test("corpus scripts hold no double quote, transaction control, SET, USE, LOCK or comment", () => {
  for (const file of globSync("*.sql", { cwd: valid })) {
    const model = modelOf(readFileSync(new URL(file, valid), "utf8"));
    for (const text of [migrationScript(modelOf(""), model), migrationScript(model, modelOf(""))]) {
      const [first, ...rest] = text.split("\n");
      assert.equal(first, header, file);
      assert.ok(!forbidden.test(text), `${file}\n${text}`);
      for (const line of rest) {
        assert.ok(line.startsWith("-- WARNING: ") || line.endsWith(";"), line);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Pair cases: the golden up script.

const pairCases = globSync("*/expected.sql", { cwd: migrations })
  .map((file) => file.slice(0, -"/expected.sql".length))
  .toSorted();

test("the pair cases include create and drop", () => {
  assert.deepEqual(pairCases, ["create-objects", "drop-objects"]);
});

for (const name of pairCases) {
  test(`${name}: the up script is expected.sql`, () => {
    const directory = new URL(`${name}/`, migrations);
    const text = migrationScript(
      caseModel(directory, "before"),
      caseModel(directory, "after"),
      caseResolutions(directory),
    );
    assert.equal(`${text}\n`, readFileSync(new URL("expected.sql", directory), "utf8"));
    assert.ok(!forbidden.test(text), text);
    assert.ok(existsSync(new URL("check.sql", directory)));
  });
}
