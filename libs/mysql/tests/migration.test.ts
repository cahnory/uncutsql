// Lowering and encoding of ADR 0010 (Decisions 1 to 4): one `unsupported/<case>` fixture per
// diagnostic code, the order of the phases, drop guards, the empty plan, the script format and
// the golden scripts of the pair cases. Their native execution lives in `native.test.ts`.
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import type { DatabaseMigration, DatabaseSchema } from "@uncutsql/core";

import {
  encodeMigration,
  fromDatabaseSchema,
  grammar,
  lowerMigration,
  MigrationPlanError,
  trivia,
} from "../src/index.ts";
import type { MigrationDiagnosticCode, MigrationPlan } from "../src/index.ts";
import { alterStatement } from "../src/migration/alter.ts";
import {
  caseModel,
  caseResolutions,
  downScript,
  migrationScript,
  modelOf,
  scriptStatements,
  upMigration,
} from "./native/migrations.ts";
import type { Resolutions } from "./native/migrations.ts";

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
// Unsupported changes: one fixture per diagnostic code.

const cases = globSync("*/expected.json", { cwd: unsupported })
  .map((file) => file.slice(0, -"/expected.json".length))
  .toSorted();

const expectedOf = (name: string) =>
  JSON.parse(readFileSync(new URL(`${name}/expected.json`, unsupported), "utf8")) as readonly {
    readonly code: MigrationDiagnosticCode;
  }[];

const allCodes: readonly MigrationDiagnosticCode[] = [
  "DanglingColumnReference",
  "DerivedNameCollision",
  "DerivedNameTooLong",
  "IncompatibleForeignKey",
  "ReservedName",
  "RetainedForeignKey",
  "UnresolvedCharset",
  "UnsupportedAccessMethod",
  "UnsupportedCast",
  "UnsupportedConversion",
  "UnsupportedEventTrigger",
  "UnsupportedLanguage",
  "UnsupportedOperator",
  "UnsupportedOperatorFamily",
  "UnsupportedPublication",
  "UnsupportedSecurityLabel",
  "UnsupportedSubscription",
  "UnsupportedTextSearch",
  "UnsupportedRule",
  "UnsupportedExtension",
  "UnsupportedExternal",
  "UnsupportedForeignData",
  "UnsupportedFunction",
  "UnsupportedGeneratedChange",
  "UnsupportedNamespace",
  "UnsupportedPolicy",
  "UnsupportedStatistics",
  "UnsupportedSequence",
  "UnsupportedTableOption",
  "UnsupportedTransform",
  "UnsupportedTrigger",
  "ViewCycle",
  "ViewReferencesMissingRelation",
];

test("every diagnostic code has an unsupported fixture", () => {
  const codes = new Set(cases.flatMap((name) => expectedOf(name).map((item) => item.code)));
  assert.deepEqual([...codes].toSorted(), [...allCodes].toSorted());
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

test("drop guards are the first statements, numbered per script", () => {
  const text = migrationScript(
    modelOf(`CREATE TABLE audit (a INT); CREATE TABLE person (id INT, note TEXT, x INT);
      CREATE TABLE log (a INT)`),
    modelOf("CREATE DATABASE app; CREATE TABLE person (id INT)"),
    {
      audit: { action: "drop_if_empty" },
      log: { action: "drop" },
      "person.note": { action: "drop_if_empty" },
      "person.x": { action: "drop" },
    },
  );
  const statements = scriptStatements(text);
  assert.deepEqual(statements.slice(0, 3), [
    "ALTER TABLE audit ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE)",
    "ALTER TABLE person ADD CONSTRAINT __uncutsql_guard_2 CHECK (note IS NULL)",
    "CREATE DATABASE app",
  ]);
  // The guards vanish with the drops: no cleanup statement.
  assert.equal(statements.filter((line) => line.includes("__uncutsql_guard_")).length, 2);
  assert.ok(statements.includes("ALTER TABLE person DROP COLUMN note, DROP COLUMN x"), text);
});

test("fromDatabaseSchema refuses extensions by name", () => {
  const model = caseModel(new URL("unsupported-extension/", unsupported), "after");
  assert.throws(
    () => Effect.runSync(fromDatabaseSchema(model)),
    /Extension hstore cannot be written: the MySQL subset has no extensions yet; Extension citext cannot be written/,
  );
});

test("fromDatabaseSchema refuses externals by name", () => {
  const model = caseModel(new URL("unsupported-external/", unsupported), "after");
  assert.throws(
    () => Effect.runSync(fromDatabaseSchema(model)),
    /External table auth\.users cannot be written: the MySQL subset has no external objects yet/,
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

test("core's default baseline { tables: [] } lowers as the empty database, up and down", () => {
  const baseline: DatabaseSchema = { tables: [] };
  const model = modelOf("CREATE DATABASE d; CREATE TABLE d.t (a INT); CREATE TABLE u (b INT)");
  const up = upMigration(baseline, model);
  assert.equal(
    Effect.runSync(Effect.flatMap(lowerMigration(up, baseline, model), encodeMigration)),
    migrationScript(modelOf(""), model),
  );
  const down = upMigration(model, baseline, {
    "d.t": { action: "drop" },
    u: { action: "drop" },
  });
  assert.ok(Result.isSuccess(lower(down, model, baseline)));
  // A model with tables still declares its namespaces.
  const { namespaces: _, ...undeclared } = model;
  assert.ok(Result.isFailure(lower(up, baseline, undeclared)));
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

test("the pair cases cover whole objects, table renames and every column, index, charset and constraint alteration", () => {
  assert.deepEqual(pairCases, [
    "add-column",
    "change-column",
    "check-changes",
    "column-checks",
    "column-collation",
    "create-objects",
    "database-charset",
    "drop-column",
    "drop-objects",
    "foreign-key-types",
    "foreign-keys",
    "index-changes",
    "primary-key",
    "rename-column",
    "rename-derived",
    "rename-table",
    "renumbering",
    "reorder-columns",
    "table-charset",
    "view-characteristics",
  ]);
});

for (const name of pairCases) {
  test(`${name}: the up script is expected.sql, and the down script down.sql if any`, () => {
    const directory = new URL(`${name}/`, migrations);
    const before = caseModel(directory, "before");
    const after = caseModel(directory, "after");
    const text = migrationScript(before, after, caseResolutions(directory));
    assert.equal(`${text}\n`, readFileSync(new URL("expected.sql", directory), "utf8"));
    assert.ok(!forbidden.test(text), text);
    assert.ok(existsSync(new URL("check.sql", directory)));
    assert.ok(existsSync(new URL("seed.sql", directory)));
    const down = downScript(before, after, caseResolutions(directory));
    const golden = new URL("down.sql", directory);
    assert.equal(
      down === undefined ? undefined : `${down}\n`,
      existsSync(golden) ? readFileSync(golden, "utf8") : undefined,
    );
    // Type and charset changes have no down plan (core refuses them); `reverse.sql` is the
    // script of the reversed pair, which the native test runs instead.
    const reverse = new URL("reverse.sql", directory);
    if (existsSync(reverse)) {
      assert.equal(down, undefined);
      assert.equal(`${migrationScript(after, before)}\n`, readFileSync(reverse, "utf8"));
    }
  });
}

// ---------------------------------------------------------------------------
// Table alterations (slice 3, part 1).

const warningsOf = (beforeSql: string, afterSql: string, resolutions?: Resolutions) =>
  migrationScript(modelOf(beforeSql), modelOf(afterSql), resolutions)
    .split("\n")
    .filter((line) => line.startsWith("-- WARNING:"));

const codesOf = (beforeSql: string, afterSql: string, resolutions?: Resolutions) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const result = lower(upMigration(before, after, resolutions), before, after);
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError, afterSql);
  return result.failure.diagnostics.map((item) => item.code);
};

test("alterStatement orders one table's actions as ADR 0010 Decision 2 phase 7 does", () => {
  const definition = column("n INT");
  const statement = alterStatement({ name: "t" }, [
    { _tag: "DefaultCharset", charset: "latin1", collation: "latin1_bin" },
    {
      _tag: "AddCheck",
      element: {
        _tag: "Check",
        constraint: "c",
        expression: { _tag: "BooleanLiteral", value: true },
      },
    },
    { _tag: "AddIndex", element: { _tag: "Index", keyParts: [{ column: "n" }], name: "k" } },
    { _tag: "AddPrimaryKey", keyParts: [{ column: "n" }] },
    { _tag: "DropDefault", column: "m" },
    { _tag: "ModifyColumn", column: definition, position: { first: true } },
    { _tag: "AddColumn", column: definition },
    { _tag: "ChangeColumn", column: definition, name: "x" },
    { _tag: "RenameColumn", name: "a", target: "b" },
    { _tag: "DropColumn", column: "z" },
    { _tag: "DropPrimaryKey" },
    { _tag: "RenameIndex", name: "i", target: "j" },
    { _tag: "DropIndex", name: "i2" },
    { _tag: "DropCheck", name: "c0" },
  ]);
  assert.deepEqual(
    statement?._tag === "AlterTable" ? statement.actions.map((action) => action._tag) : [],
    [
      "DropCheck",
      "DropIndex",
      "RenameIndex",
      "DropPrimaryKey",
      "DropColumn",
      "RenameColumn",
      "AddColumn",
      // Modifications keep their order, which positions depend on.
      "ModifyColumn",
      "ChangeColumn",
      "DropDefault",
      "AddPrimaryKey",
      "AddIndex",
      "AddCheck",
      "DefaultCharset",
    ],
  );
  assert.equal(alterStatement({ name: "t" }, []), undefined);
});

test("each altered table gets one ALTER TABLE, in model order", () => {
  assert.deepEqual(
    scriptStatements(
      sqlOf(
        "CREATE TABLE b (x INT); CREATE TABLE a (x INT)",
        "CREATE TABLE a (x INT, y INT); CREATE TABLE b (x INT, KEY k (x), z INT)",
      ),
    ),
    [
      "ALTER TABLE a ADD COLUMN y INT AFTER x",
      "ALTER TABLE b ADD COLUMN z INT AFTER x, ADD INDEX k (x)",
    ],
  );
});

test("added and moved columns take FIRST or AFTER their predecessor in the after table", () => {
  assert.deepEqual(
    scriptStatements(
      sqlOf(
        "CREATE TABLE t (a INT, b INT, c INT)",
        "CREATE TABLE t (x INT, c INT, a INT, y INT, b INT)",
      ),
    ),
    ["ALTER TABLE t ADD COLUMN x INT FIRST, ADD COLUMN y INT AFTER a, MODIFY COLUMN c INT AFTER x"],
  );
  // Columns already behind their predecessor do not move.
  assert.deepEqual(
    scriptStatements(
      sqlOf("CREATE TABLE t (a INT, b INT, c INT)", "CREATE TABLE t (b INT, c INT, a INT)"),
    ),
    ["ALTER TABLE t MODIFY COLUMN b INT FIRST, MODIFY COLUMN c INT AFTER b"],
  );
});

test("a renamed column that changes or moves is a CHANGE COLUMN with the modifications", () => {
  assert.deepEqual(
    scriptStatements(
      migrationScript(
        modelOf("CREATE TABLE t (a INT, b INT)"),
        modelOf("CREATE TABLE t (c BIGINT NOT NULL, b INT)"),
        { "t.a": { action: "rename", target: "c" } },
      ),
    ),
    ["ALTER TABLE t CHANGE COLUMN a c BIGINT NOT NULL"],
  );
});

test("alterations warn of data loss, conversions, NOT NULL and AUTO_INCREMENT", () => {
  assert.deepEqual(
    warningsOf("CREATE TABLE t (a INT, b INT)", "CREATE TABLE t (a INT)", {
      "t.b": { action: "drop" },
    }),
    ["-- WARNING: Dropping column b of t removes its data."],
  );
  assert.deepEqual(warningsOf("CREATE TABLE t (a BIGINT)", "CREATE TABLE t (a INT)"), [
    "-- WARNING: Changing the type of column a of t converts its values; the statement fails if a value does not fit.",
  ]);
  assert.deepEqual(warningsOf("CREATE TABLE t (a INT)", "CREATE TABLE t (a INT NOT NULL)"), [
    "-- WARNING: Column a of t becomes NOT NULL; the statement fails if a row holds NULL.",
  ]);
  assert.deepEqual(
    warningsOf(
      "CREATE TABLE t (a INT PRIMARY KEY)",
      "CREATE TABLE t (a INT AUTO_INCREMENT PRIMARY KEY)",
    ),
    [
      "-- WARNING: Column a of t becomes AUTO_INCREMENT; the server replaces its 0 and NULL values with generated ones.",
    ],
  );
  // Widening needs no warning, nor does a new NOT NULL column without a default.
  assert.deepEqual(
    warningsOf(
      "CREATE TABLE t (a TINYINT, b VARCHAR(5), c DECIMAL(5, 2), d ENUM('x'), e TEXT, f DATETIME)",
      "CREATE TABLE t (a BIGINT, b VARCHAR(9), c DECIMAL(8, 3), d ENUM('x', 'y'), e LONGTEXT, f DATETIME(3), g INT NOT NULL)",
    ),
    [],
  );
  for (const [from, to] of [
    ["INT", "INT UNSIGNED"],
    ["VARCHAR(5)", "TEXT"],
    ["DECIMAL(5, 2)", "DECIMAL(5, 3)"],
    ["ENUM('x', 'y')", "ENUM('y', 'x')"],
    ["DOUBLE", "FLOAT"],
  ] as const) {
    assert.equal(
      warningsOf(`CREATE TABLE t (a ${from})`, `CREATE TABLE t (a ${to})`).length,
      1,
      `${from} → ${to}`,
    );
  }
});

test("only a literal or expression default change is SET DEFAULT or DROP DEFAULT", () => {
  assert.deepEqual(
    scriptStatements(
      sqlOf(
        "CREATE TABLE t (a INT DEFAULT 1, b INT DEFAULT 1, c INT, d DATETIME)",
        "CREATE TABLE t (a INT DEFAULT 2, b INT, c INT DEFAULT (a + 1), d DATETIME DEFAULT CURRENT_TIMESTAMP)",
      ),
    ),
    [
      "ALTER TABLE t MODIFY COLUMN d DATETIME DEFAULT CURRENT_TIMESTAMP, ALTER COLUMN a SET DEFAULT 2, ALTER COLUMN b DROP DEFAULT, ALTER COLUMN c SET DEFAULT (a + 1)",
    ],
  );
});

test("generated columns change expression, and STORED ↔ plain, in place; other storage changes are refused", () => {
  assert.deepEqual(
    scriptStatements(
      sqlOf(
        "CREATE TABLE t (a INT, g INT AS (a) STORED, h INT, v INT AS (a) VIRTUAL)",
        "CREATE TABLE t (a INT, g INT, h INT AS (a) STORED, v INT AS (a + 1) VIRTUAL)",
      ),
    ),
    [
      "ALTER TABLE t MODIFY COLUMN g INT, MODIFY COLUMN h INT GENERATED ALWAYS AS (a) STORED, MODIFY COLUMN v INT GENERATED ALWAYS AS (a + 1) VIRTUAL",
    ],
  );
  for (const [from, to] of [
    ["AS (a) VIRTUAL", "AS (a) STORED"],
    ["AS (a) STORED", "AS (a) VIRTUAL"],
    ["", "AS (a) VIRTUAL"],
    ["AS (a) VIRTUAL", ""],
  ]) {
    assert.deepEqual(
      codesOf(`CREATE TABLE t (a INT, g INT ${from})`, `CREATE TABLE t (a INT, g INT ${to})`),
      ["UnsupportedGeneratedChange"],
      `${from} → ${to}`,
    );
  }
});

test("dropping a column drops the indexes that read it, and a dependent generated column, in one statement", () => {
  assert.deepEqual(
    scriptStatements(
      migrationScript(
        modelOf("CREATE TABLE t (a INT, b INT, g INT AS (b + 1), KEY k (a, b), KEY f ((b * 2)))"),
        modelOf("CREATE TABLE t (a INT)"),
        { "t.b": { action: "drop" }, "t.g": { action: "drop" } },
      ),
    ),
    ["ALTER TABLE t DROP INDEX f, DROP INDEX k, DROP COLUMN b, DROP COLUMN g"],
  );
});

test("a renamed column keeps its column indexes; functional ones are dropped and added", () => {
  assert.deepEqual(
    scriptStatements(
      migrationScript(
        modelOf("CREATE TABLE t (a INT, KEY k (a), KEY f ((a + 1)))"),
        modelOf("CREATE TABLE t (b INT, KEY k (b), KEY f ((b + 1)))"),
        { "t.a": { action: "rename", target: "b" } },
      ),
    ),
    ["ALTER TABLE t DROP INDEX f, RENAME COLUMN a TO b, ADD INDEX f ((b + 1))"],
  );
});

test("DanglingColumnReference covers CHECKs, generated columns and key parts", () => {
  const drop = { "t.b": { action: "drop" } } as const;
  for (const afterSql of [
    "CREATE TABLE t (a INT CHECK (b > 0))",
    "CREATE TABLE t (a INT, CHECK (a < b))",
    "CREATE TABLE t (a INT, g INT AS (b))",
    "CREATE TABLE t (a INT, KEY f ((b + 1)))",
  ]) {
    assert.ok(
      codesOf("CREATE TABLE t (a INT, b INT)", afterSql, drop).includes("DanglingColumnReference"),
      afterSql,
    );
  }
});

test("table renames keep foreign keys that follow the server's renames, and recreate rewritten names", () => {
  assert.deepEqual(
    scriptStatements(
      migrationScript(
        modelOf(`CREATE TABLE p (id INT PRIMARY KEY, CHECK (id > 0), CONSTRAINT p_chk_named CHECK (id < 9));
          CREATE TABLE c (id INT, p_id INT, FOREIGN KEY (p_id) REFERENCES p (id))`),
        modelOf(`CREATE TABLE q (id INT PRIMARY KEY, CHECK (id > 0), CONSTRAINT q_chk_named CHECK (id < 9));
          CREATE TABLE c (id INT, p_id INT, FOREIGN KEY (p_id) REFERENCES q (id))`),
        { p: { action: "rename", target: "q" } },
      ),
    ),
    ["RENAME TABLE p TO q"],
  );
  assert.deepEqual(
    migrationScript(
      modelOf("CREATE TABLE p (id INT, CONSTRAINT p_chk_named CHECK (id < 9))"),
      modelOf("CREATE TABLE q (id INT, CONSTRAINT p_chk_named CHECK (id < 9))"),
      { p: { action: "rename", target: "q" } },
    )
      .split("\n")
      .slice(1),
    [
      "-- WARNING: CHECK q_chk_named of q is recreated as p_chk_named, since the server cannot rename a constraint; its rows are checked again.",
      "RENAME TABLE p TO q;",
      "ALTER TABLE q DROP CHECK q_chk_named, ADD CONSTRAINT p_chk_named CHECK (id < 9);",
    ],
  );
});

test("charset changes write both names explicitly and never CONVERT TO", () => {
  assert.deepEqual(
    scriptStatements(
      sqlOf(
        "CREATE TABLE t (a VARCHAR(5) CHARACTER SET latin1, b INT)",
        "CREATE TABLE t (a VARCHAR(5) CHARACTER SET ascii, b INT)",
      ),
    ),
    ["ALTER TABLE t MODIFY COLUMN a VARCHAR(5) CHARACTER SET ascii COLLATE ascii_general_ci"],
  );
  const table = sqlOf(
    "CREATE TABLE t (a INT, b TEXT) CHARACTER SET latin1",
    "CREATE TABLE t (a INT, b TEXT) CHARACTER SET ascii",
  );
  assert.deepEqual(scriptStatements(table), [
    "ALTER TABLE t MODIFY COLUMN b TEXT CHARACTER SET ascii COLLATE ascii_general_ci, DEFAULT CHARACTER SET = ascii COLLATE = ascii_general_ci",
  ]);
  assert.ok(!/CONVERT TO/i.test(table), table);
  // latin1 does not fit ascii.
  assert.deepEqual(
    table.split("\n").filter((line) => line.startsWith("-- WARNING:")),
    [
      "-- WARNING: Changing the type of column b of t converts its values; the statement fails if a value does not fit.",
    ],
  );
  // A table gaining a pair it had not resolved before only sets its default.
  assert.deepEqual(
    scriptStatements(sqlOf("CREATE TABLE t (a INT)", "CREATE TABLE t (a INT) COLLATE latin1_bin")),
    ["ALTER TABLE t DEFAULT CHARACTER SET = latin1 COLLATE = latin1_bin"],
  );
});

test("an altered table with an option other than the charset keys is refused", () => {
  const before = modelOf("CREATE TABLE t (a INT)");
  const after: DatabaseSchema = {
    ...before,
    tables: [{ ...before.tables[0]!, options: { "mysql:engine": "InnoDB" } }],
  };
  const result = lower(upMigration(before, after), before, after);
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map((item) => item.code),
    ["UnsupportedTableOption"],
  );
});

// ---------------------------------------------------------------------------
// Constraints (slice 4).

test("renumbered CHECKs and foreign keys are recreated with ConstraintRecreated", () => {
  const text = sqlOf(
    `CREATE TABLE p (id INT PRIMARY KEY);
     CREATE TABLE t (a INT CHECK (a > 0), b INT CHECK (b > 0), x INT, y INT,
       FOREIGN KEY (x) REFERENCES p (id), FOREIGN KEY (y) REFERENCES p (id))`,
    `CREATE TABLE p (id INT PRIMARY KEY);
     CREATE TABLE t (a INT, b INT CHECK (b > 0), x INT, y INT, FOREIGN KEY (y) REFERENCES p (id))`,
  );
  assert.deepEqual(
    text.split("\n").filter((line) => line.startsWith("-- WARNING:")),
    [
      "-- WARNING: CHECK t_chk_2 of t is recreated as t_chk_1, since the server cannot rename a constraint; its rows are checked again.",
      "-- WARNING: Foreign key t_ibfk_2 of t is recreated as t_ibfk_1, since the server cannot rename a constraint; its rows are checked again.",
    ],
  );
  // Phase 4 drops both foreign keys, phase 7 the checks and the unneeded index, phase 9 adds.
  assertOrder(text, [
    "ALTER TABLE t DROP FOREIGN KEY t_ibfk_1, DROP FOREIGN KEY t_ibfk_2",
    "ALTER TABLE t DROP CHECK t_chk_1, DROP CHECK t_chk_2, DROP INDEX x",
    "ALTER TABLE t ADD CONSTRAINT t_ibfk_1 FOREIGN KEY (y)",
  ]);
  // Removing the last unnamed CHECK shifts nothing.
  assert.deepEqual(
    scriptStatements(
      sqlOf(
        "CREATE TABLE t (a INT CHECK (a > 0), b INT CHECK (b > 0))",
        "CREATE TABLE t (a INT CHECK (a > 0), b INT)",
      ),
    ),
    ["ALTER TABLE t DROP CHECK t_chk_2"],
  );
});

test("a CHECK that reads a renamed column is dropped and added around the rename", () => {
  assert.deepEqual(
    scriptStatements(
      migrationScript(
        modelOf("CREATE TABLE t (a INT, b INT, CHECK (a > 0), CONSTRAINT kb CHECK (b > 0))"),
        modelOf("CREATE TABLE t (c INT, b INT, CHECK (c > 0), CONSTRAINT kb CHECK (b > 0))"),
        { "t.a": { action: "rename", target: "c" } },
      ),
    ),
    [
      "ALTER TABLE t DROP CHECK t_chk_1, RENAME COLUMN a TO c, ADD CONSTRAINT t_chk_1 CHECK (c > 0)",
    ],
  );
});

test("foreign keys on retyped columns or referencing a dropped key go through phases 4 and 9", () => {
  const retyped = sqlOf(
    "CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE c (p_id INT, FOREIGN KEY (p_id) REFERENCES p (id))",
    "CREATE TABLE p (id BIGINT PRIMARY KEY); CREATE TABLE c (p_id BIGINT, FOREIGN KEY (p_id) REFERENCES p (id))",
  );
  assert.deepEqual(scriptStatements(retyped), [
    "ALTER TABLE c DROP FOREIGN KEY c_ibfk_1",
    "ALTER TABLE p MODIFY COLUMN id BIGINT NOT NULL",
    // The supporting index is rebuilt explicitly, so phase 9 keeps its name.
    "ALTER TABLE c DROP INDEX p_id, MODIFY COLUMN p_id BIGINT, ADD INDEX p_id (p_id)",
    "ALTER TABLE c ADD CONSTRAINT c_ibfk_1 FOREIGN KEY (p_id) REFERENCES p (id)",
  ]);
  // The child is unaltered: phase 7 only rebuilds its supporting index.
  const key = sqlOf(
    "CREATE TABLE p (id INT, k INT NOT NULL, UNIQUE KEY k (k)); CREATE TABLE c (k INT, FOREIGN KEY (k) REFERENCES p (k))",
    "CREATE TABLE p (id INT, k INT NOT NULL, UNIQUE KEY k (k, id), UNIQUE KEY k1 (k)); CREATE TABLE c (k INT, FOREIGN KEY (k) REFERENCES p (k))",
  );
  assert.deepEqual(scriptStatements(key), [
    "ALTER TABLE c DROP FOREIGN KEY c_ibfk_1",
    "ALTER TABLE p DROP INDEX k, ADD UNIQUE KEY k (k, id), ADD UNIQUE KEY k1 (k)",
    "ALTER TABLE c DROP INDEX k, ADD INDEX k (k)",
    "ALTER TABLE c ADD CONSTRAINT c_ibfk_1 FOREIGN KEY (k) REFERENCES p (k)",
  ]);
});

test("IncompatibleForeignKey compares integer and decimal size and sign, and string charsets", () => {
  const pair = (parent: string, child: string) =>
    `CREATE TABLE p (id ${parent} PRIMARY KEY); CREATE TABLE c (p_id ${child}, FOREIGN KEY (p_id) REFERENCES p (id))`;
  for (const [parent, child] of [
    ["INT", "INT UNSIGNED"],
    ["INT", "BIGINT"],
    ["DECIMAL(5, 2)", "DECIMAL(6, 2)"],
    ["VARCHAR(5) CHARACTER SET latin1", "VARCHAR(5) CHARACTER SET ascii"],
    ["VARCHAR(5) COLLATE utf8mb4_bin", "VARCHAR(5) COLLATE utf8mb4_0900_ai_ci"],
  ] as const) {
    assert.deepEqual(codesOf(pair("INT", "INT"), pair(parent, child)), ["IncompatibleForeignKey"]);
  }
  // String lengths may differ.
  assert.deepEqual(
    scriptStatements(sqlOf(pair("VARCHAR(5)", "VARCHAR(5)"), pair("VARCHAR(5)", "VARCHAR(9)"))),
    [
      "ALTER TABLE c DROP FOREIGN KEY c_ibfk_1",
      "ALTER TABLE c DROP INDEX p_id, MODIFY COLUMN p_id VARCHAR(9), ADD INDEX p_id (p_id)",
      "ALTER TABLE c ADD CONSTRAINT c_ibfk_1 FOREIGN KEY (p_id) REFERENCES p (id)",
    ],
  );
});
