// Lowering and encoding of ADR 0010 (Decisions 1 to 4): one `unsupported/<case>` fixture per
// diagnostic code, the order of the phases, drop guards, the empty plan, the script format and
// the golden scripts of the pair cases. Their native execution lives in `native.test.ts`.
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import type { DatabaseMigration, DatabaseSchema, DatabaseTable, SchemaValue } from "@uncutsql/core";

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
  "UnprovenCaseAlias",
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

// ---------------------------------------------------------------------------
// MYF-03 G1: valid external tables under the open profile lower with the managed procedures.
// External foreign keys are type-checked statically at generate — the user decision is static
// control, not deferral to the server — by the same rules as managed targets; the incompatible
// cases, their managed parity and the target-precedence controls are covered below and in
// external-references.test.ts. The rule follows the server behavior proven natively on the
// pinned MySQL 8.4 (user decision 2026-12-24): the permanent definitions are the
// `externalTypeCases` of tests/native/externals.ts, run by tests/native.test.ts — UNRUN in this
// repo state, the parent runs them serially before public enablement.

test("valid external tables lower up and down with two managed databases (MYF-03 G1)", () => {
  const before = modelOf(`CREATE DATABASE app;
    DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE app.t (id INT PRIMARY KEY);`);
  const after = modelOf(`CREATE DATABASE app;
    CREATE DATABASE other;
    DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE app.t (id INT PRIMARY KEY);
    CREATE TABLE other.c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`);
  const up = migrationScript(before, after);
  // Only managed procedures and qualified references are lowered: no DECLARE EXTERNAL and no
  // statement creates, alters or drops the external table (ADR 0065 Decision 10.4).
  assert.ok(!up.includes("DECLARE EXTERNAL"), up);
  assert.deepEqual(scriptStatements(up), [
    "CREATE DATABASE other",
    "CREATE TABLE other.c (x INT, INDEX x (x), CONSTRAINT c_ibfk_1 FOREIGN KEY (x) REFERENCES auth.users (id))",
  ]);
  const down = downScript(before, after);
  assert.ok(down !== undefined, "the down migration lowers");
  assert.ok(!down.includes("DECLARE EXTERNAL"), down);
  assert.deepEqual(scriptStatements(down), [
    "ALTER TABLE other.c ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE)",
    "DROP TABLE other.c",
    "DROP DATABASE other",
  ]);
});

test("an external foreign key parent creates no managed ordering edge (MYF-03 G1)", () => {
  const before = modelOf(`CREATE DATABASE app;
    DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);`);
  // Model order puts b first; the foreign keys order a before b, and the external parent
  // auth.users creates no edge: no statement creates, alters or drops it.
  const after = modelOf(`CREATE DATABASE app;
    DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE app.b (y INT, FOREIGN KEY (y) REFERENCES app.a (x));
    CREATE TABLE app.a (x INT PRIMARY KEY, FOREIGN KEY (x) REFERENCES auth.users (id));`);
  const up = migrationScript(before, after);
  assert.ok(!up.includes("DECLARE EXTERNAL"), up);
  assert.deepEqual(scriptStatements(up), [
    "CREATE TABLE app.a (x INT NOT NULL, PRIMARY KEY (x), CONSTRAINT a_ibfk_1 FOREIGN KEY (x) REFERENCES auth.users (id))",
    "CREATE TABLE app.b (y INT, INDEX y (y), CONSTRAINT b_ibfk_1 FOREIGN KEY (y) REFERENCES app.a (x))",
  ]);
});

test("a managed view reading an external table lowers (MYF-03 G1)", () => {
  const before = modelOf(`CREATE DATABASE app;
    DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);`);
  const after = modelOf(`CREATE DATABASE app;
    DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
    CREATE VIEW app.v AS SELECT id FROM auth.users;`);
  const up = migrationScript(before, after);
  assert.ok(!up.includes("DECLARE EXTERNAL"), up);
  assert.deepEqual(scriptStatements(up), ["CREATE VIEW app.v AS SELECT id FROM auth.users"]);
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

test("IncompatibleForeignKey follows the proven server type alignment (MYF-03 native alignment)", () => {
  const pair = (parent: string, child: string) =>
    `CREATE TABLE p (id ${parent} PRIMARY KEY); CREATE TABLE c (p_id ${child}, FOREIGN KEY (p_id) REFERENCES p (id))`;
  // Refused, as the pinned server refuses them with errno 3780: integer size and signedness,
  // numeric families, and declared string charset or collation pairs.
  for (const [parent, child] of [
    ["INT", "INT UNSIGNED"],
    ["INT UNSIGNED", "INT"],
    ["INT", "BIGINT"],
    ["INT", "DECIMAL(10, 2)"],
    ["DECIMAL(10, 2)", "INT"],
    ["INT", "VARCHAR(10)"],
    ["VARCHAR(10)", "INT"],
    ["VARCHAR(5) CHARACTER SET latin1", "VARCHAR(5) CHARACTER SET ascii"],
    ["VARCHAR(5) COLLATE utf8mb4_bin", "VARCHAR(5) COLLATE utf8mb4_0900_ai_ci"],
  ] as const) {
    assert.deepEqual(codesOf(pair("INT", "INT"), pair(parent, child)), ["IncompatibleForeignKey"]);
  }
  // Compatible, as the pinned server accepts them: DECIMAL precision and scale differences and
  // string lengths alone never refuse the join — the migration retypes the child and recreates
  // the foreign key instead of refusing it.
  for (const [parent, child] of [
    ["DECIMAL(5, 2)", "DECIMAL(6, 2)"],
    ["DECIMAL(10, 3)", "DECIMAL(10, 2)"],
    ["VARCHAR(5)", "VARCHAR(9)"],
  ] as const) {
    const script = sqlOf(pair(parent, parent), pair(parent, child));
    assert.ok(script.includes("FOREIGN KEY"), `${parent} / ${child}:\n${script}`);
  }
  // String lengths may differ, with the exact retyped-child statements.
  assert.deepEqual(
    scriptStatements(sqlOf(pair("VARCHAR(5)", "VARCHAR(5)"), pair("VARCHAR(5)", "VARCHAR(9)"))),
    [
      "ALTER TABLE c DROP FOREIGN KEY c_ibfk_1",
      "ALTER TABLE c DROP INDEX p_id, MODIFY COLUMN p_id VARCHAR(9), ADD INDEX p_id (p_id)",
      "ALTER TABLE c ADD CONSTRAINT c_ibfk_1 FOREIGN KEY (p_id) REFERENCES p (id)",
    ],
  );
});

/** An external `auth.users (id <type> PRIMARY KEY)` table for the static-control tests. */
const externalUsers = (dataType: SchemaValue): DatabaseTable => ({
  columns: [{ constraints: [], dataType, key: "id", name: "id" }],
  constraints: [{ kind: "PrimaryKey", properties: { columns: ["id"] } }],
  identity: { name: "users", schema: "auth" },
  name: "users",
  options: {},
});

test("generate refuses type-incompatible external foreign keys statically (MYF-03 G1 static control)", () => {
  const cases: readonly [string, string][] = [
    [
      "integer size",
      `DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
       CREATE TABLE c (x BIGINT, FOREIGN KEY (x) REFERENCES auth.users (id));`,
    ],
    [
      "signedness",
      `DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
       CREATE TABLE c (x INT UNSIGNED, FOREIGN KEY (x) REFERENCES auth.users (id));`,
    ],
    [
      "numeric family",
      `DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
       CREATE TABLE c (x DECIMAL(10,2), FOREIGN KEY (x) REFERENCES auth.users (id));`,
    ],
    [
      "numeric family, reverse",
      `DECLARE EXTERNAL TABLE auth.users (id DECIMAL(10,2) PRIMARY KEY);
       CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`,
    ],
    [
      "numeric vs string",
      `DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
       CREATE TABLE c (x VARCHAR(10), FOREIGN KEY (x) REFERENCES auth.users (id));`,
    ],
    [
      "string vs numeric",
      `DECLARE EXTERNAL TABLE auth.users (id VARCHAR(10) PRIMARY KEY);
       CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`,
    ],
    [
      "charset pair",
      `DECLARE EXTERNAL TABLE auth.users (id VARCHAR(10) CHARACTER SET utf8mb4 PRIMARY KEY);
       CREATE TABLE c (x VARCHAR(10) CHARACTER SET latin1, FOREIGN KEY (x) REFERENCES auth.users (id));`,
    ],
  ];
  for (const [what, sql] of cases) {
    const model = modelOf(sql);
    const result = lower({ procedures: [] }, model, model);
    assert.ok(Result.isFailure(result), what);
    assert.ok(
      result.failure instanceof MigrationPlanError,
      `${what}: ${result.failure.constructor.name}`,
    );
    assert.deepEqual(
      result.failure.diagnostics.map(({ code, column, table }) => ({ code, column, table })),
      [{ code: "IncompatibleForeignKey", column: "x", table: { name: "c" } }],
      what,
    );
    assert.match(
      result.failure.diagnostics[0]!.message,
      /joins column x to auth\.users\.id, whose type differs in size, sign, charset or collation/,
      what,
    );
  }
});

test("the external-target diagnostic is exactly the managed-target one (MYF-03 G1 static control)", () => {
  const diagnosticsOf = (model: DatabaseSchema) => {
    const result = lower({ procedures: [] }, model, model);
    assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
    return result.failure.diagnostics;
  };
  // The same identities, columns and foreign key, the parent external then managed: the
  // diagnostics are byte-identical, the static control applying the managed rules unchanged.
  const external = modelOf(`DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE c (x BIGINT, FOREIGN KEY (x) REFERENCES auth.users (id));`);
  const managed = modelOf(`CREATE DATABASE auth;
    CREATE TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE c (x BIGINT, FOREIGN KEY (x) REFERENCES auth.users (id));`);
  assert.deepEqual(diagnosticsOf(external), diagnosticsOf(managed));
});

test("compatible external foreign keys still lower (MYF-03 G1 static control)", () => {
  for (const sql of [
    `DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
     CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`,
    // String lengths alone are not compared: only a declared charset pair is.
    `DECLARE EXTERNAL TABLE auth.users (id VARCHAR(20) PRIMARY KEY);
     CREATE TABLE c (x VARCHAR(10), FOREIGN KEY (x) REFERENCES auth.users (id));`,
    `DECLARE EXTERNAL TABLE auth.users (id VARCHAR(10) CHARACTER SET utf8mb4 PRIMARY KEY);
     CREATE TABLE c (x VARCHAR(10) CHARACTER SET utf8mb4, FOREIGN KEY (x) REFERENCES auth.users (id));`,
    // DECIMAL precision and scale differences are compatible, as the pinned server accepts them.
    `DECLARE EXTERNAL TABLE auth.users (id DECIMAL(10,2) PRIMARY KEY);
     CREATE TABLE c (x DECIMAL(12,2), FOREIGN KEY (x) REFERENCES auth.users (id));`,
    `DECLARE EXTERNAL TABLE auth.users (id DECIMAL(10,3) PRIMARY KEY);
     CREATE TABLE c (x DECIMAL(10,2), FOREIGN KEY (x) REFERENCES auth.users (id));`,
  ]) {
    const model = modelOf(sql);
    const result = lower({ procedures: [] }, model, model);
    assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : sql);
  }
});

test("the type rule ignores display width and decimal signedness on JSON-restored shapes (MYF-03 native alignment)", () => {
  // INT(n) display width and UNSIGNED on DECIMAL are refused by the grammar ("integer display
  // widths are deprecated", "UNSIGNED is deprecated on DECIMAL"), so their native acceptance is
  // proven native-only — the `externalTypeCases` of tests/native/externals.ts, which the parent
  // runs serially. The rule itself is covered here through direct model dataType shapes: on the
  // same integer name display-width precision is ignored while signedness is still compared, and
  // the same DECIMAL name ignores unsigned in both directions. The writer refuses the
  // non-canonical shapes afterwards in its own channel — never as an IncompatibleForeignKey plan
  // diagnostic, which would mean the rule itself refused the join.
  const swapColumns = (table: DatabaseTable, dataType: SchemaValue): DatabaseTable => ({
    ...table,
    columns: table.columns.map((column) => ({ ...column, dataType })),
  });
  const managed = modelOf(`CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES p (id));`);
  const external = modelOf(`DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`);
  const managedWith = (parent: SchemaValue, child: SchemaValue): DatabaseSchema => ({
    ...managed,
    tables: managed.tables.map((table) => swapColumns(table, table.name === "c" ? child : parent)),
  });
  const externalWith = (parent: SchemaValue, child: SchemaValue): DatabaseSchema => ({
    ...external,
    externals: {
      tables: (external.externals?.tables ?? []).map((table) => swapColumns(table, parent)),
    },
    tables: external.tables.map((table) => swapColumns(table, child)),
  });
  const lower0 = (model: DatabaseSchema) => lower({ procedures: [] }, model, model);
  // Display width on the same integer name is ignored, for a managed and an external target
  // alike: no IncompatibleForeignKey fires; the writer refuses the shape in its own channel.
  for (const [label, model] of [
    ["managed", managedWith({ name: "int", precision: 5 }, { name: "int", precision: 10 })],
    ["external", externalWith({ name: "int", precision: 5 }, { name: "int", precision: 10 })],
  ] as const) {
    const result = lower0(model);
    assert.ok(Result.isFailure(result), `${label}: accepted`);
    assert.ok(
      result.failure instanceof EncodeError,
      `${label}: ${result.failure.constructor.name}`,
    );
    assert.match(result.failure.message, /unsupported column data type/, label);
  }
  // Signedness is still compared on the same shape family, before the writer runs.
  const signedness = lower0(
    managedWith({ name: "int", precision: 5 }, { name: "int", precision: 10, unsigned: true }),
  );
  assert.ok(Result.isFailure(signedness) && signedness.failure instanceof MigrationPlanError);
  assert.deepEqual(
    signedness.failure.diagnostics.map(({ code }) => code),
    ["IncompatibleForeignKey"],
  );
  // The same DECIMAL name ignores unsigned in both directions.
  for (const [label, parent, child] of [
    [
      "signed parent",
      { name: "decimal", precision: 10, scale: 2 },
      { name: "decimal", precision: 10, scale: 2, unsigned: true },
    ],
    [
      "unsigned parent",
      { name: "decimal", precision: 10, scale: 2, unsigned: true },
      { name: "decimal", precision: 10, scale: 2 },
    ],
  ] as const) {
    const result = lower0(managedWith(parent, child));
    assert.ok(Result.isFailure(result), `${label}: accepted`);
    assert.ok(
      result.failure instanceof EncodeError,
      `${label}: ${result.failure.constructor.name}`,
    );
    assert.match(result.failure.message, /unsupported column data type/, label);
  }
  // A writer-valid DECIMAL precision difference on JSON shapes lowers cleanly.
  const precision = lower0(
    managedWith(
      { name: "decimal", precision: 10, scale: 2 },
      { name: "decimal", precision: 12, scale: 2 },
    ),
  );
  assert.ok(
    Result.isSuccess(precision),
    Result.isFailure(precision) ? precision.failure.message : "",
  );
});

test("a target that is both managed and external type-checks once, against the managed table (MYF-03 G1 static control)", () => {
  // Managed auth.users INT and external auth.users BIGINT share the exact key; the child's
  // BIGINT column is incompatible with the managed INT and compatible with the external BIGINT.
  // The managed target wins, so exactly one diagnostic fires — no duplicate from the external.
  const model = modelOf(`CREATE DATABASE auth;
    CREATE TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE c (x BIGINT, FOREIGN KEY (x) REFERENCES auth.users (id));`);
  const both: DatabaseSchema = {
    ...model,
    externals: { tables: [externalUsers({ name: "bigint" })] },
  };
  const result = lower({ procedures: [] }, both, both);
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map(({ code, column }) => ({ code, column })),
    [{ code: "IncompatibleForeignKey", column: "x" }],
  );
  // The reverse assignment — managed compatible, external incompatible — produces no type
  // diagnostic at all: the external target is never consulted on a shared key.
  const reversed = modelOf(`CREATE DATABASE auth;
    CREATE TABLE auth.users (id BIGINT PRIMARY KEY);
    CREATE TABLE c (x BIGINT, FOREIGN KEY (x) REFERENCES auth.users (id));`);
  const reversedBoth: DatabaseSchema = {
    ...reversed,
    externals: { tables: [externalUsers({ name: "int" })] },
  };
  const reversedResult = lower({ procedures: [] }, reversedBoth, reversedBoth);
  assert.ok(Result.isFailure(reversedResult));
  assert.ok(
    !(reversedResult.failure instanceof MigrationPlanError),
    "the external target produced a plan diagnostic",
  );
  assert.doesNotMatch(reversedResult.failure.message, /type differs/);
});

test("an ambiguous case-folded target produces no external type diagnostic (MYF-03 G1 static control)", () => {
  // Managed auth.Users case-matches the reference auth.users, so the reference stays on the
  // managed path and the external auth.users is never a target: no type diagnostic fires.
  const model = modelOf(`CREATE DATABASE auth;
    CREATE TABLE auth.Users (id INT PRIMARY KEY);
    CREATE TABLE c (x BIGINT, FOREIGN KEY (x) REFERENCES auth.Users (id));`);
  const ambiguous: DatabaseSchema = {
    ...model,
    externals: { tables: [externalUsers({ name: "bigint" })] },
    tables: model.tables.map((table) =>
      table.name === "c"
        ? {
            ...table,
            constraints: table.constraints.map((item) =>
              item.kind === "ForeignKey"
                ? { ...item, properties: { ...item.properties, table: "users" } }
                : item,
            ),
          }
        : table,
    ),
  };
  const result = lower({ procedures: [] }, ambiguous, ambiguous);
  assert.ok(Result.isFailure(result));
  assert.ok(
    !(result.failure instanceof MigrationPlanError),
    "the ambiguous target produced a plan diagnostic",
  );
  assert.doesNotMatch(result.failure.message, /type differs/);
});

// ---------------------------------------------------------------------------
// MYF-03 G1 review: caller-supplied procedures and drop guards never target an external table or
// namespace. The public lowering accepts them, so it refuses them upfront — after the shape and
// identity gates, before any other diagnostic or phase — with a typed UnsupportedExternal
// diagnostic: no external SQL is emitted and no requested external operation returns an empty
// plan. The diff-generated controls are the external-table up/down, ordering and view tests
// above, which are unchanged.

const procedureModel = () =>
  modelOf(`DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE c (x INT);`);

test("caller-supplied procedures targeting an external table or namespace are refused (MYF-03 G1 review)", () => {
  const model = procedureModel();
  const users = model.externals!.tables![0]!;
  const people: DatabaseTable = {
    ...users,
    identity: { name: "people", schema: "auth" },
    name: "people",
  };
  const usersCaseVariant: DatabaseTable = {
    ...users,
    identity: { name: "Users", schema: "auth" },
    name: "Users",
  };
  const view = modelOf(`CREATE DATABASE app;
    CREATE VIEW app.v AS SELECT 1 AS id;`).views![0]!;
  const externalView = { ...view, identity: { name: "users", schema: "auth" }, name: "users" };
  const externalViewPeople = {
    ...view,
    identity: { name: "people", schema: "auth" },
    name: "people",
  };
  const authNamespace = { identity: { name: "auth" }, name: "auth", options: {} };
  const cases: readonly [string, DatabaseMigration][] = [
    [
      "RenameTable",
      { procedures: [{ _tag: "RenameTable", after: people, before: users, changes: [] }] },
    ],
    [
      "RenameTable case variant",
      {
        procedures: [{ _tag: "RenameTable", after: people, before: usersCaseVariant, changes: [] }],
      },
    ],
    ["DropTable", { procedures: [{ _tag: "DropTable", table: users }] }],
    ["CreateTable", { procedures: [{ _tag: "CreateTable", table: users }] }],
    [
      "AlterTable",
      { procedures: [{ _tag: "AlterTable", after: users, before: users, changes: [] }] },
    ],
    ["CreateView", { procedures: [{ _tag: "CreateView", view: externalView }] }],
    ["DropView", { procedures: [{ _tag: "DropView", view: externalView }] }],
    [
      "ReplaceView",
      { procedures: [{ _tag: "ReplaceView", after: externalViewPeople, before: externalView }] },
    ],
    ["CreateNamespace", { procedures: [{ _tag: "CreateNamespace", namespace: authNamespace }] }],
    ["DropNamespace", { procedures: [{ _tag: "DropNamespace", namespace: authNamespace }] }],
    [
      "AlterNamespace",
      { procedures: [{ _tag: "AlterNamespace", after: authNamespace, before: authNamespace }] },
    ],
    ["dropGuard", { dropGuards: [{ table: { name: "users", schema: "auth" } }], procedures: [] }],
  ];
  for (const [what, migration] of cases) {
    const result = lower(migration, model, model);
    assert.ok(Result.isFailure(result), `${what} lowers`);
    assert.ok(
      result.failure instanceof MigrationPlanError,
      `${what}: ${result.failure.constructor.name}`,
    );
    assert.deepEqual(
      result.failure.diagnostics.map(({ code }) => code),
      ["UnsupportedExternal"],
      what,
    );
    assert.match(
      result.failure.diagnostics[0]!.message,
      /cannot be lowered: no procedure targets an external (table|database) in the MySQL subset; remove the procedure/,
      what,
    );
  }
});

test("the procedure refusal reads the externals of both models, and managed procedures are unchanged (MYF-03 G1 review)", () => {
  const withExternal = procedureModel();
  const without = modelOf("CREATE TABLE c (x INT);");
  const users = withExternal.externals!.tables![0]!;
  // External in the before model only: a drop of it is still refused.
  const beforeOnly = lower(
    { procedures: [{ _tag: "DropTable", table: users }] },
    withExternal,
    without,
  );
  assert.ok(Result.isFailure(beforeOnly) && beforeOnly.failure instanceof MigrationPlanError);
  assert.deepEqual(
    beforeOnly.failure.diagnostics.map(({ code }) => code),
    ["UnsupportedExternal"],
  );
  // External in the after model only: a create of it is still refused, not an empty plan.
  const afterOnly = lower(
    { procedures: [{ _tag: "CreateTable", table: users }] },
    without,
    withExternal,
  );
  assert.ok(Result.isFailure(afterOnly) && afterOnly.failure instanceof MigrationPlanError);
  assert.deepEqual(
    afterOnly.failure.diagnostics.map(({ code }) => code),
    ["UnsupportedExternal"],
  );
  // Managed-procedure control: a drop of the managed child lowers exactly as before.
  const managed = lower(
    { procedures: [{ _tag: "DropTable", table: withExternal.tables[0]! }] },
    withExternal,
    withExternal,
  );
  assert.ok(Result.isSuccess(managed), Result.isFailure(managed) ? managed.failure.message : "");
  assert.deepEqual(managed.success.statements, [{ _tag: "DropTables", tables: [{ name: "c" }] }]);
});

test("doubly-invalid models keep the early-plan and first-declaration order (MYF-03 G1 review)", () => {
  // An invalid external declaration (VARCHAR 65536) together with an incompatible foreign key:
  // the early plan diagnostics fire before fromDatabaseSchema validation, so the type diagnostic
  // wins and the invalid declaration is never reached.
  const invalid = modelOf(`DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE c (x BIGINT, FOREIGN KEY (x) REFERENCES auth.users (id));`);
  const badDeclaration: DatabaseSchema = {
    ...invalid,
    externals: { tables: [externalUsers({ length: 65536, name: "varchar" })] },
  };
  const badResult = lower({ procedures: [] }, badDeclaration, badDeclaration);
  assert.ok(Result.isFailure(badResult) && badResult.failure instanceof MigrationPlanError);
  assert.deepEqual(
    badResult.failure.diagnostics.map(({ code }) => code),
    ["IncompatibleForeignKey"],
  );
  // Duplicate external declarations, hand-restored: the external target lookup is
  // first-declaration-wins, as the walk's registry is, and the early plan diagnostics still
  // precede the validation that refuses the duplicates. First INT, then BIGINT, child BIGINT:
  // the first declaration is incompatible, so the type diagnostic fires.
  const duplicated = modelOf(`DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE c (x BIGINT, FOREIGN KEY (x) REFERENCES auth.users (id));`);
  const firstInt: DatabaseSchema = {
    ...duplicated,
    externals: { tables: [externalUsers({ name: "int" }), externalUsers({ name: "bigint" })] },
  };
  const firstResult = lower({ procedures: [] }, firstInt, firstInt);
  assert.ok(Result.isFailure(firstResult) && firstResult.failure instanceof MigrationPlanError);
  assert.deepEqual(
    firstResult.failure.diagnostics.map(({ code }) => code),
    ["IncompatibleForeignKey"],
  );
  // Reversed declarations: the first (BIGINT) is compatible with the child, so no plan
  // diagnostic fires and the validation that refuses the duplicates runs instead.
  const firstBigint: DatabaseSchema = {
    ...duplicated,
    externals: { tables: [externalUsers({ name: "bigint" }), externalUsers({ name: "int" })] },
  };
  const reversedResult = lower({ procedures: [] }, firstBigint, firstBigint);
  assert.ok(Result.isFailure(reversedResult));
  assert.ok(
    !(reversedResult.failure instanceof MigrationPlanError),
    "the second declaration produced a plan diagnostic",
  );
  assert.doesNotMatch(reversedResult.failure.message, /type differs/);
});

test("procedure endpoints resolve in the model where their phase operates (MYF-03 G1 review)", () => {
  // Registries are per model: an opposite-model managed decoy neither suppresses nor causes a
  // refusal. Before endpoints and drop guards resolve against before; after endpoints against
  // after; both sides of ALTER/RENAME/REPLACE independently.
  const externalBefore = procedureModel();
  const externalAfter = procedureModel();
  const managedBoth = modelOf(`CREATE DATABASE auth;
    CREATE TABLE auth.users (id INT PRIMARY KEY);
    CREATE TABLE auth.people (id INT PRIMARY KEY);
    CREATE TABLE c (x INT);`);
  const managedUsers = managedBoth.tables.find((table) => table.name === "users")!;
  const managedPeople = managedBoth.tables.find((table) => table.name === "people")!;
  const users = externalBefore.externals!.tables![0]!;
  const externalPeopleAfter = modelOf(`DECLARE EXTERNAL TABLE auth.people (id INT PRIMARY KEY);
    CREATE TABLE c (x INT);`);
  const extPeople = externalPeopleAfter.externals!.tables![0]!;
  const authNamespace = { identity: { name: "auth" }, name: "auth", options: {} };
  const refuse = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) => {
    const result = lower(migration, before, after);
    assert.ok(Result.isFailure(result), "the external endpoint lowers");
    assert.ok(result.failure instanceof MigrationPlanError, result.failure.constructor.name);
    assert.deepEqual(
      result.failure.diagnostics.map(({ code }) => code),
      ["UnsupportedExternal"],
    );
  };
  const allow = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) => {
    const result = lower(migration, before, after);
    assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
  };
  // DropTable: the dropped table exists in before. External before + managed after decoy refuses;
  // managed before + external after decoy is a legitimate managed drop.
  refuse({ procedures: [{ _tag: "DropTable", table: users }] }, externalBefore, managedBoth);
  allow({ procedures: [{ _tag: "DropTable", table: managedUsers }] }, managedBoth, externalAfter);
  // CreateTable: the created table exists in after. Managed before decoy + external after refuses;
  // external before decoy + managed after is a legitimate managed create.
  refuse({ procedures: [{ _tag: "CreateTable", table: users }] }, managedBoth, externalAfter);
  allow(
    { procedures: [{ _tag: "CreateTable", table: managedUsers }] },
    externalBefore,
    managedBoth,
  );
  // DropNamespace / CreateNamespace resolve the same way.
  refuse(
    { procedures: [{ _tag: "DropNamespace", namespace: authNamespace }] },
    externalBefore,
    managedBoth,
  );
  allow(
    { procedures: [{ _tag: "DropNamespace", namespace: authNamespace }] },
    managedBoth,
    externalAfter,
  );
  refuse(
    { procedures: [{ _tag: "CreateNamespace", namespace: authNamespace }] },
    managedBoth,
    externalAfter,
  );
  allow(
    { procedures: [{ _tag: "CreateNamespace", namespace: authNamespace }] },
    externalBefore,
    managedBoth,
  );
  // RenameTable: each side resolves in its own model — the before endpoint against before, the
  // after endpoint against after.
  refuse(
    { procedures: [{ _tag: "RenameTable", after: managedPeople, before: users, changes: [] }] },
    externalBefore,
    managedBoth,
  );
  refuse(
    { procedures: [{ _tag: "RenameTable", after: extPeople, before: managedUsers, changes: [] }] },
    managedBoth,
    externalPeopleAfter,
  );
  allow(
    {
      procedures: [
        { _tag: "RenameTable", after: managedPeople, before: managedUsers, changes: [] },
      ],
    },
    managedBoth,
    managedBoth,
  );
  // Folded decoys resolve per model as well: an opposite-model folded managed match neither
  // suppresses nor causes a refusal.
  const foldedManagedAfter = modelOf(`CREATE DATABASE auth;
    CREATE TABLE auth.Users (id INT PRIMARY KEY);
    CREATE TABLE c (x INT);`);
  refuse({ procedures: [{ _tag: "DropTable", table: users }] }, externalBefore, foldedManagedAfter);
  const foldedManagedUsers = foldedManagedAfter.tables.find((table) => table.name === "Users")!;
  allow(
    { procedures: [{ _tag: "DropTable", table: foldedManagedUsers }] },
    foldedManagedAfter,
    externalAfter,
  );
  // Views and drop guards resolve by the same endpoint rule.
  const view = modelOf(`CREATE DATABASE app;
    CREATE VIEW app.v AS SELECT 1 AS id;`).views![0]!;
  const extView = { ...view, identity: { name: "users", schema: "auth" }, name: "users" };
  refuse({ procedures: [{ _tag: "DropView", view: extView }] }, externalBefore, managedBoth);
  refuse({ procedures: [{ _tag: "CreateView", view: extView }] }, managedBoth, externalAfter);
  const managedViewBefore = modelOf(`CREATE DATABASE app;
    CREATE VIEW app.v AS SELECT 1 AS id;
    CREATE TABLE c (x INT);`);
  const externalViewAfter = modelOf(`DECLARE EXTERNAL TABLE app.v (id INT PRIMARY KEY);
    CREATE TABLE c (x INT);`);
  allow(
    { procedures: [{ _tag: "DropView", view: managedViewBefore.views![0]! }] },
    managedViewBefore,
    externalViewAfter,
  );
  refuse(
    { dropGuards: [{ table: { name: "users", schema: "auth" } }], procedures: [] },
    externalBefore,
    managedBoth,
  );
  allow(
    { dropGuards: [{ table: { name: "users", schema: "auth" } }], procedures: [] },
    managedBoth,
    externalAfter,
  );
});

// Review turn 20, blocker 3: the lowering registries and guards read the same fail-closed
// relation as the replay walk. A procedure target, drop guard, foreign-key target or view read
// that matches no registry key but may alias an external declaration — the part key intentionally
// keeps non-ASCII spellings exact, so the registries alone cannot see the alias — is refused with
// the dedicated UnprovenCaseAlias plan diagnostic: no SQL naming a possible alias is ever emitted,
// and no requested operation returns an empty success. Exact external targets keep their
// UnsupportedExternal refusal, proven ASCII variants keep theirs, managed precedence is
// unchanged, and a genuinely missing target stays allowed, as before.

const OS_CAPS = "ΟΣ";
const osRegular = "οσ";
const UMLAUT_CAPS = "Ä";

test("a procedure target or drop guard that may alias an external declaration is refused (review turn 20, blocker 3)", () => {
  const model = modelOf(`DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT);`);
  const external = (model.externals?.tables ?? [])[0]!;
  const alias: DatabaseTable = {
    ...external,
    identity: { name: osRegular, schema: "ext" },
    name: osRegular,
  };
  // The reviewer's fail-open: a DropTable targeting the alias used to lower successfully and
  // encode DROP TABLE for it.
  const cases: readonly [string, DatabaseMigration, readonly string[]][] = [
    ["DropTable", { procedures: [{ _tag: "DropTable", table: alias }] }, ["UnprovenCaseAlias"]],
    ["CreateTable", { procedures: [{ _tag: "CreateTable", table: alias }] }, ["UnprovenCaseAlias"]],
    [
      "AlterTable",
      { procedures: [{ _tag: "AlterTable", after: alias, before: alias, changes: [] }] },
      ["UnprovenCaseAlias"],
    ],
    [
      "RenameTable both endpoints alias",
      { procedures: [{ _tag: "RenameTable", after: alias, before: alias, changes: [] }] },
      ["UnprovenCaseAlias"],
    ],
    [
      "RenameTable before alias, after exact",
      { procedures: [{ _tag: "RenameTable", after: external, before: alias, changes: [] }] },
      ["UnprovenCaseAlias", "UnsupportedExternal"],
    ],
    [
      "dropGuard",
      { dropGuards: [{ table: { name: osRegular, schema: "ext" } }], procedures: [] },
      ["UnprovenCaseAlias"],
    ],
  ];
  for (const [what, migration, codes] of cases) {
    const result = lower(migration, model, model);
    assert.ok(Result.isFailure(result), `${what} lowers`);
    assert.ok(
      result.failure instanceof MigrationPlanError,
      `${what}: ${result.failure.constructor.name}`,
    );
    assert.deepEqual(
      result.failure.diagnostics.map(({ code }) => code),
      codes,
      what,
    );
    assert.match(result.failure.diagnostics[0]!.message, /no Unicode fold is proven/, what);
  }
  // Controls: the exact external target keeps its UnsupportedExternal refusal, and a proven ASCII
  // variant of it too (the part key folds ASCII provenly).
  for (const [what, table] of [
    ["exact", external],
    ["ASCII variant", { ...external, identity: { name: "p", schema: "ext" }, name: "p" }],
  ] as const) {
    const asciiModel = modelOf(`DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY);
      CREATE TABLE c (x INT);`);
    const target = what === "exact" ? (asciiModel.externals?.tables ?? [])[0]! : table;
    const result = lower(
      { procedures: [{ _tag: "DropTable", table: target }] },
      asciiModel,
      asciiModel,
    );
    assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError, what);
    assert.deepEqual(
      result.failure.diagnostics.map(({ code }) => code),
      ["UnsupportedExternal"],
      what,
    );
  }
  // A managed procedure is unchanged, and a genuinely missing target stays allowed when every
  // declaration is all-ASCII and proven distinct from it (the proven ASCII fold decides), as
  // before the fail-closed relation existed. Near a non-ASCII declaration a missing target is
  // over-refused instead — the documented fail-closed price (review turn 21 blocker 3).
  const managed = lower(
    { procedures: [{ _tag: "DropTable", table: model.tables[0]! }] },
    model,
    model,
  );
  assert.ok(Result.isSuccess(managed), Result.isFailure(managed) ? managed.failure.message : "");
  const asciiModel = modelOf(`DECLARE EXTERNAL TABLE ext.P (id INT PRIMARY KEY);
    CREATE TABLE c (x INT);`);
  const missing = lower(
    {
      procedures: [
        {
          _tag: "DropTable",
          table: {
            ...asciiModel.externals!.tables![0]!,
            identity: { name: "nosuch", schema: "ext" },
            name: "nosuch",
          },
        },
      ],
    },
    asciiModel,
    asciiModel,
  );
  assert.ok(Result.isSuccess(missing), Result.isFailure(missing) ? missing.failure.message : "");
});

test("a namespace procedure target that may alias an external database is refused (review turn 20, blocker 3)", () => {
  // The external database is ext; the may-alias target Äxt has the same length and
  // fold-consistent ASCII positions, so no registry key matches it and the dedicated diagnostic
  // fires instead of emitting DROP DATABASE for a possible alias.
  const model = modelOf(`DECLARE EXTERNAL TABLE ext.t (id INT PRIMARY KEY);`);
  for (const name of [`${UMLAUT_CAPS}xt`]) {
    const result = lower(
      {
        procedures: [
          { _tag: "DropNamespace", namespace: { identity: { name }, name, options: {} } },
        ],
      },
      model,
      model,
    );
    assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError, name);
    assert.deepEqual(
      result.failure.diagnostics.map(({ code }) => code),
      ["UnprovenCaseAlias"],
      name,
    );
  }
  // The reverse direction: the external database carries the non-ASCII spelling.
  const reverse = modelOf(`DECLARE EXTERNAL TABLE ${UMLAUT_CAPS}xt.t (id INT PRIMARY KEY);`);
  const result = lower(
    {
      procedures: [
        {
          _tag: "DropNamespace",
          namespace: { identity: { name: "ext" }, name: "ext", options: {} },
        },
      ],
    },
    reverse,
    reverse,
  );
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  // Controls: the exact external database keeps UnsupportedExternal, a managed database is
  // untouched, and an unrelated missing name stays allowed.
  const exact = lower(
    {
      procedures: [
        {
          _tag: "DropNamespace",
          namespace: { identity: { name: "ext" }, name: "ext", options: {} },
        },
      ],
    },
    model,
    model,
  );
  assert.ok(Result.isFailure(exact) && exact.failure instanceof MigrationPlanError);
  assert.deepEqual(
    exact.failure.diagnostics.map(({ code }) => code),
    ["UnsupportedExternal"],
  );
  const unrelated = lower(
    {
      procedures: [
        {
          _tag: "DropNamespace",
          namespace: { identity: { name: "other" }, name: "other", options: {} },
        },
      ],
    },
    model,
    model,
  );
  assert.ok(
    Result.isSuccess(unrelated),
    Result.isFailure(unrelated) ? unrelated.failure.message : "",
  );
});

test("a foreign key or view read that may alias an external declaration is refused at generate (review turn 20, blocker 3)", () => {
  const withForeignKeyTable = (model: DatabaseSchema, table: string): DatabaseSchema => ({
    ...model,
    tables: model.tables.map((item) => ({
      ...item,
      constraints: item.constraints.map((constraint) =>
        constraint.kind === "ForeignKey"
          ? { ...constraint, properties: { ...constraint.properties, table } }
          : constraint,
      ),
    })),
  });
  // Hand-restored: the walk refuses the alias, so the model is built from the accepted exact
  // document with the reference spelling swapped.
  const exact = modelOf(`DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES ext.${OS_CAPS} (id));`);
  const aliased = withForeignKeyTable(exact, osRegular);
  const fkResult = lower({ procedures: [] }, aliased, aliased);
  assert.ok(Result.isFailure(fkResult) && fkResult.failure instanceof MigrationPlanError);
  assert.deepEqual(
    fkResult.failure.diagnostics.map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  assert.match(fkResult.failure.diagnostics[0]!.message, /no Unicode fold is proven/);
  // The exact control lowers, as before.
  const exactResult = lower({ procedures: [] }, exact, exact);
  assert.ok(
    Result.isSuccess(exactResult),
    Result.isFailure(exactResult) ? exactResult.failure.message : "",
  );
  // A view read that may alias an external declaration is refused before the missing-relation
  // diagnostic.
  const viewExact = modelOf(`DECLARE EXTERNAL TABLE ext.${OS_CAPS} (id INT PRIMARY KEY);
    CREATE VIEW v AS SELECT id FROM ext.${OS_CAPS};`);
  const viewQuery = viewExact.views![0]!.query as unknown as { body: { from: { table: string } } };
  const viewAliased: DatabaseSchema = {
    ...viewExact,
    views: viewExact.views!.map((view) => ({
      ...view,
      query: {
        ...viewQuery,
        body: { ...viewQuery.body, from: { ...viewQuery.body.from, table: osRegular } },
      },
    })),
  };
  const viewResult = lower({ procedures: [] }, viewAliased, viewAliased);
  assert.ok(Result.isFailure(viewResult) && viewResult.failure instanceof MigrationPlanError);
  assert.deepEqual(
    viewResult.failure.diagnostics.map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  // The exact view control lowers, as before.
  const viewExactResult = lower({ procedures: [] }, viewExact, viewExact);
  assert.ok(
    Result.isSuccess(viewExactResult),
    Result.isFailure(viewExactResult) ? viewExactResult.failure.message : "",
  );
});

test("a combining-mark procedure target against a non-ASCII declaration is refused (review turn 21, blocker 3)", () => {
  // İ is one code point and i+U+0307 is two: no length premise is claimed, so the hand-restored
  // target is an unproven alias of the declaration and is refused — where the length shortcut
  // once called the pair proven distinct and the DropTable lowered successfully.
  const I_DOT = "İ";
  const combining = "i\u0307";
  const model = modelOf(`DECLARE EXTERNAL TABLE ext.${I_DOT} (id INT PRIMARY KEY);
    CREATE TABLE c (x INT);`);
  const external = (model.externals?.tables ?? [])[0]!;
  const result = lower(
    {
      procedures: [
        {
          _tag: "DropTable",
          table: { ...external, identity: { name: combining, schema: "ext" }, name: combining },
        },
      ],
    },
    model,
    model,
  );
  assert.ok(Result.isFailure(result), "the combining-mark DropTable lowered");
  assert.ok(result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map(({ code }) => code),
    ["UnprovenCaseAlias"],
  );
  assert.match(result.failure.diagnostics[0]!.message, /no Unicode fold is proven/);
  // The exact control keeps its UnsupportedExternal refusal.
  const exact = lower({ procedures: [{ _tag: "DropTable", table: external }] }, model, model);
  assert.ok(Result.isFailure(exact) && exact.failure instanceof MigrationPlanError);
  assert.deepEqual(
    exact.failure.diagnostics.map(({ code }) => code),
    ["UnsupportedExternal"],
  );
});
