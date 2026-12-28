// Lowering and encoding of ADR 0004 (Decisions 1 to 4): one `unsupported/<case>` fixture per
// diagnostic code, the order of each phase, the constraint set modulo renames, identity,
// generation, drop guards, the empty plan and warnings. Native execution of the same code lives
// in `tests/native/migrations.ts`.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import {
  diffStructures,
  mergeMigrationDecisions,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { DatabaseMigration, DatabaseSchema, TypeChangeLiteral } from "@uncutsql/core";

import type { Query } from "../src/codecs/query/types.ts";
import {
  canonicalDatabaseSchema,
  columnDefinition,
  dialect,
  encodeMigration,
  grammar,
  lowerMigration,
  MigrationPlanError,
  tableConstraint,
  typeName,
} from "../src/index.ts";
import type { MigrationDiagnosticCode, MigrationPlan } from "../src/index.ts";
import {
  castable,
  casts,
  keepsEveryValue,
  lossless,
  outsideClosedList,
} from "../src/migration/casts.ts";
import { viewReferences } from "../src/migration/lower.ts";
import { typeConversion } from "../src/migration/type-change.ts";
import { viewInPlace } from "../src/migration/view-changes.ts";
import { queryResultTypes } from "../src/model/query-result-types.ts";
import {
  caseModel,
  caseResolutions,
  downMigration,
  modelOf,
  script,
  upMigration,
} from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const unsupported = new URL("./fixtures/migrations/unsupported/", import.meta.url);

const lower = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(Effect.result(lowerMigration(migration, before, after)));

const planOf = (beforeSql: string, afterSql: string, migration = upMigration): MigrationPlan => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const result = lower(migration(before, after), before, after);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
  return result.success;
};

const reviewedMigration = (before: DatabaseSchema, after: DatabaseSchema): DatabaseMigration => {
  const review = Effect.runSync(prepareMigrationDecisions(before, after, dialect.typeChange));
  const answered = {
    ...review,
    decisions: review.decisions.map((item) => {
      assert.ok("kind" in item);
      return {
        ...item,
        resolution:
          item.kind === "type_change_loss"
            ? { action: "guard" as const }
            : { action: "accept_failure" as const },
      };
    }),
  };
  const { diff } = Effect.runSync(
    resolveMigrationDecisions(before, after, answered, dialect.typeChange),
  );
  return planDatabaseMigration(diff);
};

const sqlOf = (beforeSql: string, afterSql: string): string =>
  Effect.runSync(encodeMigration(planOf(beforeSql, afterSql)));

/** The script of a plan that changes nothing. */
const emptyScript = "BEGIN;\nCOMMIT;";

/** The statements of a script, without the envelope and warnings. */
const statements = (text: string): readonly string[] =>
  text
    .split(/(?<=;)\n/)
    .filter((item) => item !== "BEGIN;" && item !== "COMMIT;" && !item.startsWith("--"));

const position = (lines: readonly string[], prefix: string): number => {
  const index = lines.findIndex((line) => line.startsWith(prefix));
  assert.ok(index >= 0, `${prefix} in\n${lines.join("\n")}`);
  return index;
};

/** Asserts that the statements starting with each prefix appear in this order. */
const assertOrder = (text: string, prefixes: readonly string[]) => {
  const lines = statements(text);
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

/** Every code of ADR 0004 Decision 1; the record type fails to compile if one is missing. */
const diagnosticCodes: { readonly [Code in MigrationDiagnosticCode]: true } = {
  DerivedNameCollision: true,
  GeneratedDependency: true,
  ImplicitSequenceNameCollision: true,
  NewEnumValueUsed: true,
  PredefinedNamespace: true,
  ReservedName: true,
  RetainedForeignKey: true,
  SequenceOwnerNotTable: true,
  SequenceOwnerSchema: true,
  TemporaryNameCollision: true,
  TemporaryNameTooLong: true,
  UnreproducibleTriggerState: true,
  UnresolvedReference: true,
  UnresolvedTypeChange: true,
  UnsatisfiableOrder: true,
  UnsupportedCollationChange: true,
  UnsupportedColumnOrder: true,
  UnsupportedColumnPosition: true,
  UnsupportedEnumValueOrder: true,
  UnsupportedEnumValueRemoval: true,
  UnsupportedExtensionChange: true,
  UnsupportedFunction: true,
  UnsupportedGeneratedChange: true,
  UnsupportedNamespace: true,
  UnsupportedNamespaceChange: true,
  UnsupportedTableOption: true,
  UnsupportedTrigger: true,
  UnsupportedTypeChange: true,
  ViewCycle: true,
  ViewReferencesMissingRelation: true,
};

/**
 * Codes covered by direct lowering tests. Core rejects a sequence owned by a view, and missing
 * type-change answers are tested with both an unanswered plan and partial answers. The temporary
 * name and order codes need a `migrate` answer: `expand-fill-contract.test.ts` covers them.
 */
const directCodes: readonly MigrationDiagnosticCode[] = [
  "SequenceOwnerNotTable",
  "TemporaryNameCollision",
  "TemporaryNameTooLong",
  // Diff refuses states that static SQL cannot reproduce (PGT-04-7); `fromDatabaseSchema`
  // refuses them with its message (`trigger-state.test.ts`).
  "UnreproducibleTriggerState",
  "UnresolvedTypeChange",
  "UnsatisfiableOrder",
  // No catalog extension is not relocatable: `extension-migrations.test.ts` injects one.
  "UnsupportedExtensionChange",
];

test("every diagnostic code of Decision 1 has an unsupported fixture", () => {
  const codes = new Set(cases.flatMap((name) => expectedOf(name).map((item) => item.code)));
  assert.deepEqual([...codes, ...directCodes].toSorted(), Object.keys(diagnosticCodes).toSorted());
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
      // ADR 0028 Decision 4 fixes this message, whose remedy is its second sentence.
      if (item.code.startsWith("UnsupportedEnumValue")) {
        assert.match(item.message, /\. Declare the wanted values under a new type name: /);
        continue;
      }
      if (item.code === "NewEnumValueUsed") {
        assert.match(item.message, /\. Generate and apply a migration that adds the value, /);
        continue;
      }
      // Every message names the object and the remedy.
      assert.match(item.message, /; [a-z]/, item.message);
    }
  });
}

test("values the subset cannot write fail as fromDatabaseSchema refuses them", () => {
  const before = modelOf("");
  const after = modelOf("CREATE TABLE t (a integer)");
  const broken: DatabaseSchema = {
    ...after,
    tables: [{ ...after.tables[0]!, columns: [{ ...after.tables[0]!.columns[0]!, key: "x" }] }],
  };
  const result = lower(upMigration(before, after), before, broken);
  assert.ok(Result.isFailure(result) && result.failure instanceof EncodeError);
});

// ---------------------------------------------------------------------------
// Ordering (Decision 2) for whole-object operations.

test("phase 2 creates namespaces first and phase 13 drops them last", () => {
  const created = sqlOf("", "CREATE SCHEMA app; CREATE TABLE app.t (a integer)");
  assertOrder(created, ["CREATE SCHEMA app", "CREATE TABLE app.t"]);
  const dropped = Effect.runSync(
    Effect.gen(function* () {
      const before = modelOf("CREATE SCHEMA app; CREATE TABLE app.t (a integer)");
      const after = modelOf("");
      const plan = yield* lowerMigration(
        upMigration(before, after, { "app.t": { action: "drop" } }),
        before,
        after,
      );
      return yield* encodeMigration(plan);
    }),
  );
  assertOrder(dropped, ["DROP TABLE app.t", "DROP SCHEMA app"]);
});

test("a predefined namespace is never created", () => {
  assert.equal(sqlOf("", "CREATE SCHEMA IF NOT EXISTS public"), emptyScript);
});

const dropCase = (beforeSql: string, afterSql: string, drops: readonly string[]) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const plan = Effect.runSync(
    lowerMigration(
      upMigration(
        before,
        after,
        Object.fromEntries(drops.map((key) => [key, { action: "drop" as const }])),
      ),
      before,
      after,
    ),
  );
  return { plan, sql: Effect.runSync(encodeMigration(plan)) };
};

test("phase 3 drops affected views, dependents first, before tables (phase 7)", () => {
  const { sql } = dropCase(
    `CREATE TABLE t (a integer); CREATE TABLE u (a integer);
     CREATE VIEW v AS SELECT a FROM t; CREATE VIEW w AS SELECT a FROM v;
     CREATE VIEW x AS SELECT a FROM u`,
    "CREATE TABLE u (a integer); CREATE VIEW x AS SELECT a FROM u",
    ["public.t"],
  );
  assertOrder(sql, ["DROP VIEW public.w", "DROP VIEW public.v", "DROP TABLE public.t"]);
  assert.doesNotMatch(sql, /VIEW public\.x/);
});

test("views read the tables inside nested joins", () => {
  const tables =
    "CREATE TABLE s.t (a integer); CREATE TABLE u (a integer); CREATE TABLE w (a integer);";
  const view = "CREATE VIEW v AS SELECT u.a FROM ((u JOIN (w CROSS JOIN s.t) ON TRUE))";
  const model = modelOf(`CREATE SCHEMA s; ${tables} ${view}`);
  const found = model.views?.[0];
  assert.ok(found !== undefined);
  assert.deepEqual(
    viewReferences(found)
      .map((item) => `${item.schema}.${item.name}`)
      .toSorted(),
    ["public.u", "public.w", "s.t"],
  );
  // Dropping the table of the right-nested join drops the view first.
  const { sql } = dropCase(
    `CREATE SCHEMA s; ${tables} ${view}`,
    "CREATE SCHEMA s; CREATE TABLE u (a integer); CREATE TABLE w (a integer)",
    ["s.t"],
  );
  assertOrder(sql, ["DROP VIEW public.v", "DROP TABLE s.t"]);
});

test("views read the tables inside subqueries", () => {
  const tables =
    "CREATE TABLE s.t (a integer); CREATE TABLE u (a integer); CREATE TABLE w (a integer); CREATE TABLE x (a integer);";
  const view = `CREATE VIEW v AS SELECT (SELECT max(a) FROM s.t) AS m FROM u
    WHERE EXISTS (SELECT 1 FROM w WHERE w.a IN (SELECT a FROM x))`;
  const source = `CREATE SCHEMA s; ${tables} ${view}`;
  const model = modelOf(source);
  const found = model.views?.[0];
  assert.ok(found !== undefined);
  assert.deepEqual(
    viewReferences(found)
      .map((item) => `${item.schema}.${item.name}`)
      .toSorted(),
    ["public.u", "public.w", "public.x", "s.t"],
  );
  // Dropping a table read only inside a nested subquery drops the view first.
  const { sql } = dropCase(
    source,
    "CREATE SCHEMA s; CREATE TABLE s.t (a integer); CREATE TABLE u (a integer); CREATE TABLE w (a integer)",
    ["public.x"],
  );
  assertOrder(sql, ["DROP VIEW public.v", "DROP TABLE public.x"]);
});

test("a view reads the tables in its CTE bodies, not the CTE names", () => {
  const tables =
    "CREATE TABLE t (a integer); CREATE TABLE u (a integer); CREATE TABLE c (a integer);";
  // `c` is shadowed by the CTE everywhere in the query; `u` is read inside a CTE body and a subquery.
  const view = `CREATE VIEW v AS WITH c AS (SELECT a FROM t), d AS (SELECT a FROM c)
    SELECT a FROM d WHERE a IN (SELECT a FROM c) AND EXISTS (WITH e AS (SELECT a FROM u) SELECT a FROM e)`;
  const found = modelOf(`${tables} ${view}`).views?.[0];
  assert.ok(found !== undefined);
  assert.deepEqual(
    viewReferences(found)
      .map((item) => `${item.schema}.${item.name}`)
      .toSorted(),
    ["public.t", "public.u"],
  );
});

test("a CTE hides a table of its name only where it is in scope", () => {
  const tables = "CREATE TABLE t (a integer); CREATE TABLE c (a integer);";
  const referencesOf = (view: string) => {
    const found = modelOf(`${tables} ${view}`).views?.[0];
    assert.ok(found !== undefined);
    return viewReferences(found)
      .map((item) => `${item.schema}.${item.name}`)
      .toSorted();
  };
  // A CTE does not see itself: `c` in its own body is the table.
  assert.deepEqual(referencesOf("CREATE VIEW v AS WITH c AS (SELECT a FROM c) SELECT a FROM c"), [
    "public.c",
  ]);
  // A CTE does not see the ones after it.
  assert.deepEqual(
    referencesOf(
      "CREATE VIEW v AS WITH d AS (SELECT a FROM c), c AS (SELECT a FROM t) SELECT a FROM d",
    ),
    ["public.c", "public.t"],
  );
  // A schema-qualified reference is always the table.
  assert.deepEqual(
    referencesOf("CREATE VIEW v AS WITH c AS (SELECT 1 AS a) SELECT a FROM public.c"),
    ["public.c"],
  );
  // The scope ends with the query that holds the WITH.
  assert.deepEqual(
    referencesOf(
      "CREATE VIEW v AS SELECT a FROM t WHERE EXISTS (WITH c AS (SELECT 1) SELECT 1 FROM c) AND a IN (SELECT a FROM c)",
    ),
    ["public.c", "public.t"],
  );
  // The model keeps a CTE reference unqualified and qualifies the tables.
  const found = modelOf(`${tables} CREATE VIEW v AS WITH c AS (SELECT a FROM t) SELECT a FROM c`)
    .views?.[0];
  assert.ok(found !== undefined);
  const text = JSON.stringify(found.query);
  assert.ok(text.includes('{"_tag":"TableReference","table":"t","schema":"public"}'), text);
  assert.ok(text.includes('{"_tag":"TableReference","table":"c"}'), text);
});

test("dropping a table read in a CTE body drops the view first; a shadowed table does not", () => {
  const tables = "CREATE TABLE t (a integer); CREATE TABLE c (a integer);";
  const source = `${tables} CREATE VIEW v AS WITH c AS (SELECT a FROM t) SELECT a FROM c`;
  const { sql } = dropCase(source, "CREATE TABLE c (a integer)", ["public.t"]);
  assertOrder(sql, ["DROP VIEW public.v", "DROP TABLE public.t"]);
  // `c` is shadowed, so dropping it leaves the view alone.
  const after = `CREATE TABLE t (a integer); CREATE VIEW v AS WITH c AS (SELECT a FROM t) SELECT a FROM c`;
  assert.doesNotMatch(sqlOf(source, after), /DROP VIEW/);
});

test("all dropped tables go in one DROP TABLE, cycles and self-references included", () => {
  const { plan, sql } = dropCase(
    `CREATE TABLE a (id integer PRIMARY KEY, b integer REFERENCES b, parent integer REFERENCES a);
     CREATE TABLE b (id integer PRIMARY KEY, a integer REFERENCES a)`,
    "",
    ["public.a", "public.b"],
  );
  assert.deepEqual(statements(sql), ["DROP TABLE public.a, public.b;"]);
  assert.deepEqual(
    plan.warnings.map((item) => item.code),
    ["TableDataLoss", "TableDataLoss"],
  );
});

test("phases 10 to 12: tables in model order, then foreign keys, indexes and views", () => {
  const sql = sqlOf(
    "",
    `CREATE TABLE child (id integer PRIMARY KEY, parent integer REFERENCES parent);
     CREATE TABLE parent (id integer PRIMARY KEY);
     CREATE INDEX child_parent ON child (parent);
     CREATE VIEW w AS SELECT id FROM public.v;
     CREATE VIEW v AS SELECT id FROM child`,
  );
  assertOrder(sql, [
    "CREATE TABLE public.child",
    "CREATE TABLE public.parent",
    "ALTER TABLE public.child ADD CONSTRAINT child_parent_fkey FOREIGN KEY",
    "CREATE INDEX child_parent",
    "CREATE VIEW public.v",
    "CREATE VIEW public.w",
  ]);
  assert.doesNotMatch(statements(sql)[0]!, /REFERENCES/);
});

test("a created table names every constraint, including implied NOT NULL", () => {
  assert.equal(
    sqlOf(
      "",
      `CREATE TABLE t (id integer PRIMARY KEY, n bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
        c text NOT NULL CHECK (c <> ''), CONSTRAINT own CHECK (id > 0), UNIQUE (c, n))`,
    ),
    [
      "BEGIN;",
      "CREATE TABLE public.t (",
      "  id INTEGER CONSTRAINT t_pkey PRIMARY KEY CONSTRAINT t_id_not_null NOT NULL,",
      "  n BIGINT GENERATED ALWAYS AS IDENTITY CONSTRAINT t_n_key UNIQUE CONSTRAINT t_n_not_null NOT NULL,",
      "  c TEXT CONSTRAINT t_c_not_null NOT NULL CONSTRAINT t_c_check CHECK (c <> ''),",
      "  CONSTRAINT own CHECK (id > 0),",
      "  CONSTRAINT t_c_n_key UNIQUE (c, n)",
      ");",
      "COMMIT;",
    ].join("\n"),
  );
});

test("phases 4 and 12: index changes of a surviving table drop before creating", () => {
  const sql = sqlOf(
    "CREATE TABLE t (a integer, b integer); CREATE INDEX i ON t (a); CREATE INDEX j ON t (b)",
    "CREATE TABLE t (a integer, b integer); CREATE INDEX i ON t (b); CREATE INDEX k ON t (a)",
  );
  assertOrder(sql, ["DROP INDEX public.i", "CREATE INDEX i", "CREATE INDEX k"]);
  assertOrder(sql, ["DROP INDEX public.j", "CREATE INDEX i"]);
});

test("a view that appends a column is replaced in place, the views that read it kept", () => {
  const sql = sqlOf(
    `CREATE TABLE t (a integer, b integer); CREATE VIEW v AS SELECT a FROM t;
     CREATE VIEW w AS SELECT a FROM v; CREATE VIEW x AS SELECT b FROM t`,
    `CREATE TABLE t (a integer, b integer); CREATE VIEW v AS SELECT a, b FROM t;
     CREATE VIEW w AS SELECT a FROM v; CREATE VIEW x AS SELECT b FROM t`,
  );
  assert.deepEqual(statements(sql), [
    "CREATE OR REPLACE VIEW public.v AS SELECT a, b FROM public.t;",
  ]);
});

// ---------------------------------------------------------------------------
// Surviving tables: renames (phase 8) and column work (phase 9).

const resolvedCase = (beforeSql: string, afterSql: string, resolutions: Resolutions) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const plan = Effect.runSync(
    lowerMigration(upMigration(before, after, resolutions), before, after),
  );
  return { plan, sql: Effect.runSync(encodeMigration(plan)) };
};

test("phase 8 renames tables, then columns, then derived constraint names", () => {
  const { sql } = resolvedCase(
    `CREATE TABLE a (id integer PRIMARY KEY, x text UNIQUE CHECK (x <> ''));
     CREATE TABLE b (y integer NOT NULL, CONSTRAINT own CHECK (y > 0))`,
    `CREATE TABLE c (id integer PRIMARY KEY, x text UNIQUE CHECK (x <> ''));
     CREATE TABLE b (z integer NOT NULL, CONSTRAINT own CHECK (z > 0))`,
    {
      "public.a": { action: "rename", target: "c" },
      "public.b.y": { action: "rename", target: "z" },
    },
  );
  assert.deepEqual(statements(sql), [
    "ALTER TABLE public.a RENAME TO c;",
    "ALTER TABLE public.b RENAME COLUMN y TO z;",
    "ALTER TABLE public.c RENAME CONSTRAINT a_pkey TO c_pkey;",
    "ALTER TABLE public.c RENAME CONSTRAINT a_x_key TO c_x_key;",
    "ALTER TABLE public.c RENAME CONSTRAINT a_x_check TO c_x_check;",
    "ALTER TABLE public.c RENAME CONSTRAINT a_id_not_null TO c_id_not_null;",
    "ALTER TABLE public.b RENAME CONSTRAINT b_y_not_null TO b_z_not_null;",
  ]);
});

test("phase 9 per table: drop, add in position order, then type, collation, NOT NULL, default", () => {
  const { plan, sql } = resolvedCase(
    `CREATE TABLE t (a integer, b text, c text, d integer DEFAULT 1, gone integer);
     CREATE TABLE u (k integer PRIMARY KEY)`,
    `CREATE TABLE t (a bigint, b text COLLATE "C", c text NOT NULL, d integer, e integer NOT NULL,
       f integer CONSTRAINT f_key UNIQUE REFERENCES u);
     CREATE TABLE u (k integer PRIMARY KEY, l integer)`,
    { "public.t.gone": { action: "drop" } },
  );
  assert.deepEqual(statements(sql), [
    "ALTER TABLE public.t DROP COLUMN gone;",
    "ALTER TABLE public.t ADD COLUMN e INTEGER CONSTRAINT t_e_not_null NOT NULL;",
    "ALTER TABLE public.t ADD COLUMN f INTEGER CONSTRAINT f_key UNIQUE;",
    "ALTER TABLE public.t ALTER COLUMN a TYPE BIGINT USING a::BIGINT;",
    'ALTER TABLE public.t ALTER COLUMN b TYPE TEXT COLLATE "C";',
    "ALTER TABLE public.t ALTER COLUMN c SET NOT NULL;",
    "ALTER TABLE public.t ALTER COLUMN d DROP DEFAULT;",
    "ALTER TABLE public.u ADD COLUMN l INTEGER;",
    "ALTER TABLE public.t ADD CONSTRAINT t_f_fkey FOREIGN KEY (f) REFERENCES public.u (k);",
  ]);
  assert.deepEqual(
    plan.warnings.map((item) => [item.code, item.column]),
    [
      ["ColumnDataLoss", "gone"],
      ["RowsMayFail", "e"],
      ["RowsMayFail", "c"],
    ],
  );
});

test("phases 3 to 6 drop the views, indexes and constraints that use a dropped column", () => {
  const { sql } = resolvedCase(
    `CREATE TABLE p (id integer PRIMARY KEY);
     CREATE TABLE t (a integer, b integer CHECK (b > 0) REFERENCES p, UNIQUE (a, b));
     CREATE INDEX t_b ON t (b); CREATE VIEW v AS SELECT b FROM t`,
    "CREATE TABLE p (id integer PRIMARY KEY); CREATE TABLE t (a integer)",
    { "public.t.b": { action: "drop" }, "public.v": { action: "drop" } },
  );
  assertOrder(sql, [
    "DROP VIEW public.v",
    "DROP INDEX public.t_b",
    "ALTER TABLE public.t DROP CONSTRAINT t_b_fkey",
    "ALTER TABLE public.t DROP CONSTRAINT t_a_b_key",
    "ALTER TABLE public.t DROP COLUMN b",
  ]);
  assertOrder(sql, [
    "ALTER TABLE public.t DROP CONSTRAINT t_b_check",
    "ALTER TABLE public.t DROP COLUMN b",
  ]);
});

test("retyping a key drops its foreign keys in phase 5 and adds them back in phase 11", () => {
  const sql = sqlOf(
    `CREATE TABLE p (id integer PRIMARY KEY); CREATE TABLE c (p integer REFERENCES p);
     CREATE VIEW v AS SELECT id FROM p`,
    `CREATE TABLE p (id bigint PRIMARY KEY); CREATE TABLE c (p integer REFERENCES p);
     CREATE VIEW v AS SELECT id FROM p`,
  );
  assert.deepEqual(statements(sql), [
    "DROP VIEW public.v;",
    "ALTER TABLE public.c DROP CONSTRAINT c_p_fkey;",
    "ALTER TABLE public.p ALTER COLUMN id TYPE BIGINT USING id::BIGINT;",
    "ALTER TABLE public.c ADD CONSTRAINT c_p_fkey FOREIGN KEY (p) REFERENCES public.p (id);",
    "CREATE VIEW public.v AS SELECT id FROM public.p;",
  ]);
});

test("classified narrowing removes the warning, and collation removal writes COLLATE default", () => {
  const before = 'CREATE TABLE t (a bigint, b varchar(10), c numeric(10, 2), d text COLLATE "C")';
  const after = "CREATE TABLE t (a integer, b varchar(5), c numeric(12, 2), d text)";
  const plan = planOf(before, after, reviewedMigration);
  assert.deepEqual(plan.warnings, []);
  assert.match(
    Effect.runSync(encodeMigration(plan)),
    /ALTER COLUMN d TYPE TEXT COLLATE "default";/,
  );
});

test("lowering refuses an unanswered bigint to integer change", () => {
  const before = modelOf('CREATE TABLE t ("V" bigint)');
  const after = modelOf('CREATE TABLE t ("V" integer)');
  const result = lower(upMigration(before, after), before, after);
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof MigrationPlanError);
  assert.deepEqual(result.failure.diagnostics, [
    {
      code: "UnresolvedTypeChange",
      column: "V",
      message:
        'Cannot change column "V" from bigint to integer without a type-change decision; resolve migration decisions with dialect.typeChange (ADR 0042).',
      table: { name: "t", schema: "public" },
    },
  ]);
});

// ADR 0073 Decision 5.3: a column converted through a declared cast is never lossless.
test("a retype through a declared assignment cast asks and is classified as converting", () => {
  const cast = `CREATE TYPE e AS ENUM ('a', 'b');
    CREATE FUNCTION ef(e) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1';
    CREATE CAST (e AS integer) WITH FUNCTION ef(e) AS ASSIGNMENT;`;
  const before = modelOf(`${cast} CREATE TABLE t (v e)`);
  const after = modelOf(`${cast} CREATE TABLE t (v integer)`);
  const result = lower(upMigration(before, after), before, after);
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map(({ code, column }) => [code, column]),
    [["UnresolvedTypeChange", "v"]],
  );
  // Without the cast the change is refused as unsupported: an enum converts to text only.
  const bare = modelOf("CREATE TYPE e AS ENUM ('a', 'b'); CREATE TABLE t (v e)");
  const bareAfter = modelOf("CREATE TYPE e AS ENUM ('a', 'b'); CREATE TABLE t (v integer)");
  const refused = lower(upMigration(bare, bareAfter), bare, bareAfter);
  assert.ok(Result.isFailure(refused));
  assert.ok(refused.failure instanceof MigrationPlanError);
  assert.equal(refused.failure.diagnostics[0]?.code, "UnsupportedTypeChange");
});

test("numeric to integer requires both loss and failure answers", () => {
  const before = modelOf("CREATE TABLE t (v numeric)");
  const after = modelOf("CREATE TABLE t (v integer)");
  const migration = reviewedMigration(before, after);
  const [answer] = migration.typeChanges ?? [];
  assert.ok(answer?.failure && answer.loss);
  const { failure, loss, ...change } = answer;
  for (const partial of [
    { ...change, failure },
    { ...change, loss },
  ]) {
    const result = lower({ ...migration, typeChanges: [partial] }, before, after);
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof MigrationPlanError);
    assert.deepEqual(
      result.failure.diagnostics.map(({ code, column }) => [code, column]),
      [["UnresolvedTypeChange", "v"]],
    );
  }
});

test("numeric guards run in order immediately before the retype", () => {
  const before = modelOf('CREATE TABLE t (id smallint, "V" numeric, a bigint[])');
  const after = modelOf('CREATE TABLE t (id bigint, "V" integer, a integer[])');
  const review = Effect.runSync(prepareMigrationDecisions(before, after, dialect.typeChange));
  assert.deepEqual(
    review.decisions.map((item) => "kind" in item && item.kind),
    ["type_change_failure", "type_change_loss", "type_change_failure"],
  );
  assert.match(review.decisions[0]!.question, /public\.t\.V from numeric to integer/);
  const answered = {
    ...review,
    decisions: review.decisions.map((item) => ({
      ...item,
      resolution:
        "kind" in item && item.kind === "type_change_loss"
          ? { action: "guard" as const }
          : "column" in item && item.column === "a"
            ? { fallback: { literal: [7, null] } }
            : { action: "accept_failure" as const },
    })),
  };
  const { diff } = Effect.runSync(
    resolveMigrationDecisions(before, after, answered, dialect.typeChange),
  );
  const plan = Effect.runSync(lowerMigration(planDatabaseMigration(diff), before, after));
  assert.deepEqual(plan.warnings, []);
  const sql = Effect.runSync(encodeMigration(plan));
  assert.deepEqual(
    statements(sql).map((line) => line.split(/ WHERE | \(reason/)[0]),
    [
      "ALTER TABLE public.t ALTER COLUMN id TYPE BIGINT USING id::BIGINT;",
      "LOCK TABLE public.t IN ACCESS EXCLUSIVE MODE;",
      'CREATE TEMPORARY TABLE "__uncutsql_drop_guard"',
      'INSERT INTO pg_temp."__uncutsql_drop_guard"',
      'INSERT INTO pg_temp."__uncutsql_drop_guard"',
      'DROP TABLE pg_temp."__uncutsql_drop_guard";',
      'ALTER TABLE public.t ALTER COLUMN "V" TYPE INTEGER USING "V"::INTEGER;',
      "ALTER TABLE public.t ALTER COLUMN a TYPE INTEGER[] USING CASE WHEN a IS NULL THEN NULL WHEN (-2147483648 <= ALL (a)) IS NOT FALSE AND (2147483647 >= ALL (a)) IS NOT FALSE THEN a::INTEGER[] ELSE ARRAY[(7), NULL]::INTEGER[] END;",
    ],
  );
  assert.match(
    sql,
    /type_change_failure: public\.t\.V count=.*WHERE "V" IS NOT NULL AND NOT .* HAVING count\(\*\) > 0/,
  );
  assert.match(
    sql,
    /type_change_loss: public\.t\.V count=.*CASE WHEN -2147483648\.5 < "V" AND 2147483647\.5 > "V" THEN trunc\("V"\) <> "V" ELSE FALSE END/,
  );
});

test("type-change guards follow rename decisions and use target names", () => {
  for (const [table, column, renamed] of [
    ["new_table", "v", "new_table"],
    ["old_table", "new_v", "new_v"],
  ] as const) {
    const before = modelOf("CREATE TABLE old_table (v bigint)");
    const after = modelOf(`CREATE TABLE ${table} (${column} integer)`);
    const review = Effect.runSync(prepareMigrationDecisions(before, after, dialect.typeChange));
    const renamedReview = Effect.runSync(
      mergeMigrationDecisions(
        review,
        {
          ...review,
          decisions: review.decisions.map((item) => ({
            ...item,
            resolution: { action: "rename", target: renamed },
          })),
        },
        dialect.typeChange,
      ),
    );
    assert.ok(
      renamedReview.decisions.some((item) => "kind" in item && item.kind === "type_change_failure"),
    );
    const { diff } = Effect.runSync(
      resolveMigrationDecisions(
        before,
        after,
        {
          ...renamedReview,
          decisions: renamedReview.decisions.map((item) =>
            "kind" in item && item.kind === "type_change_failure"
              ? { ...item, resolution: { action: "accept_failure" } }
              : item,
          ),
        },
        dialect.typeChange,
      ),
    );
    const plan = Effect.runSync(lowerMigration(planDatabaseMigration(diff), before, after));
    const sql = Effect.runSync(encodeMigration(plan));
    assertOrder(sql, [
      "ALTER TABLE public.old_table RENAME",
      `LOCK TABLE public.${table}`,
      'DROP TABLE pg_temp."__uncutsql_drop_guard"',
      `ALTER TABLE public.${table} ALTER COLUMN ${column} TYPE INTEGER`,
    ]);
    assert.ok(sql.includes(`type_change_failure: public.${table}.${column} count=`));
  }
});

test("classification follows numeric modifiers, ranks and generated dependencies", () => {
  const classify = (source: string, target: string) => {
    const before = modelOf(`CREATE TABLE t (v ${source})`);
    const after = modelOf(`CREATE TABLE t (v ${target})`);
    const pending = Effect.runSync(prepareMigrationDecisions(before, after, dialect.typeChange));
    return pending.decisions.map((item) => "kind" in item && item.kind);
  };
  assert.deepEqual(classify("bigint", "numeric(20,1)"), []);
  assert.deepEqual(classify("bigint", "numeric(19,1)"), ["type_change_failure"]);
  assert.deepEqual(classify("numeric(4,0)", "smallint"), ["type_change_failure"]);
  assert.deepEqual(classify("numeric(5,2)[][]", "smallint[][]"), [
    "type_change_failure",
    "type_change_loss",
  ]);
  assert.deepEqual(classify("bigint[]", "integer[][]"), []);
  assert.deepEqual(classify("text", "integer"), []);
  const failure = "type_change_failure";
  const loss = "type_change_loss";
  for (const [source, target, questions] of [
    ["smallint", "real", []],
    ["integer", "real", [loss]],
    ["integer", "double precision", []],
    ["bigint", "real", [loss]],
    ["bigint", "double precision", [loss]],
    ["numeric", "real", [failure, loss]],
    ["numeric(7,0)", "real", []],
    ["numeric(8,0)", "real", [loss]],
    ["numeric(1,45)", "real", [loss]],
    ["numeric(1,46)", "real", [failure, loss]],
    ["numeric(38,0)", "real", [loss]],
    ["numeric(39,0)", "real", [failure, loss]],
    ["numeric", "double precision", [failure, loss]],
    ["numeric(15,0)", "double precision", []],
    ["numeric(16,0)", "double precision", [loss]],
    ["numeric(1,323)", "double precision", [loss]],
    ["numeric(1,324)", "double precision", [failure, loss]],
    ["numeric(308,0)", "double precision", [loss]],
    ["numeric(309,0)", "double precision", [failure, loss]],
    ["real", "double precision", []],
    ["double precision", "real", [failure, loss]],
    ["real", "smallint", [failure, loss]],
    ["real", "integer", [failure, loss]],
    ["real", "bigint", [failure, loss]],
    ["double precision", "smallint", [failure, loss]],
    ["double precision", "integer", [failure, loss]],
    ["double precision", "bigint", [failure, loss]],
    ["real", "numeric", [loss]],
    ["real", "numeric(5,1)", [failure, loss]],
    ["double precision", "numeric", [loss]],
    ["double precision", "numeric(5,1)", [failure, loss]],
    ["numeric(10,2)", "numeric", []],
    ["numeric(10,2)", "numeric(12,3)", []],
    ["numeric(10,2)", "numeric(10,3)", [failure]],
    ["numeric(10,2)", "numeric(10,1)", [loss]],
    ["numeric(10,2)", "numeric(9,1)", [failure, loss]],
    ["numeric(10,2)", "numeric(5,1)", [failure, loss]],
    ["numeric(2,4)", "numeric(1,1)", [loss]],
    ["numeric", "numeric(5,1)", [failure, loss]],
    // Rounding to fewer fractional seconds is asked about.
    ["timestamp(6)", "timestamp(0)", [loss]],
    ["timestamp(0)", "timestamp(6)", []],
  ] as const) {
    assert.deepEqual(classify(source, target), questions, `${source} to ${target}`);
    assert.deepEqual(classify(`${source}[][]`, `${target}[][]`), questions);
  }
  const generated = (type: string) =>
    modelOf(`CREATE TABLE t (v ${type}, g bigint GENERATED ALWAYS AS (v) STORED)`);
  assert.deepEqual(
    Effect.runSync(
      prepareMigrationDecisions(generated("bigint"), generated("integer"), dialect.typeChange),
    ).decisions,
    [],
  );
});

const retypeChange = (before: DatabaseSchema, after: DatabaseSchema) => ({
  after: { column: after.tables[0]!.columns[0]!, schema: after, table: after.tables[0]! },
  before: { column: before.tables[0]!.columns[0]!, schema: before, table: before.tables[0]! },
});

test("every supported assignment cast and enum USING pair is classified", () => {
  const enums = "CREATE TYPE e AS ENUM ('a'); CREATE TYPE other AS ENUM ('b');";
  for (const [source, target] of [
    ...casts().filter(
      ([source, target]) =>
        !outsideClosedList({ name: source }) && !outsideClosedList({ name: target }),
    ),
    ...["e", "text", "character varying", "character"].map((source) => [source, "other"] as const),
    ...["text", "character varying", "character"].map((target) => ["e", target] as const),
  ]) {
    const spelling = target.replace(
      /^(time|timestamp) (with|without) time zone$/u,
      "$1(2) $2 time zone",
    );
    const modified = source === target ? (spelling === target ? `${target}(2)` : spelling) : target;
    for (const rank of ["", "[][]"]) {
      const before = `${enums} CREATE TABLE t (v ${source}${rank});`;
      const after = `${enums} CREATE TABLE t (v ${modified}${rank});`;
      assert.ok(
        typeConversion(retypeChange(modelOf(before), modelOf(after))),
        `${source} to ${modified}${rank}`,
      );
      assert.deepEqual(
        planOf(before, after, reviewedMigration).warnings.map(({ code }) => code),
        modified === "other" ? ["TypeConversion"] : [],
      );
    }
  }
});

test("text to integer produces no migration SQL", () => {
  const before = modelOf("CREATE TABLE t (v text);");
  const after = modelOf("CREATE TABLE t (v integer);");
  const result = Effect.runSync(Effect.result(script(upMigration(before, after), before, after)));
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map(({ code }) => code),
    ["UnsupportedTypeChange"],
  );
});

const escapeRegExp = (text: string): string => text.replace(/[()]/gu, "\\$&");

test("a retype involving a new type without a known cast is refused, naming column and types", () => {
  // Interim rule until PGE-05-3 derives the cast table from the catalog.
  for (const [source, target] of [
    ["money", "numeric"],
    ["integer", "xid8"],
    ["inet", "text"],
    ["bit(4)", "bit(8)"],
    ["bit(8)", "bit(4)"],
    ["bit varying(16)", "bit varying(8)"],
  ] as const) {
    const before = modelOf(`CREATE TABLE t (v ${source});`);
    const after = modelOf(`CREATE TABLE t (v ${target});`);
    const result = Effect.runSync(Effect.result(script(upMigration(before, after), before, after)));
    assert.ok(Result.isFailure(result), source);
    assert.ok(result.failure instanceof MigrationPlanError);
    assert.deepEqual(
      result.failure.diagnostics.map(({ code }) => code),
      ["UnsupportedTypeChange"],
    );
    assert.match(
      result.failure.diagnostics[0]!.message,
      new RegExp(`Column v of public\\.t: .*${escapeRegExp(source)}.*${escapeRegExp(target)}`),
    );
  }
});

test("a bit varying widened to a longer length is generated without USING", () => {
  const sql = sqlOf("CREATE TABLE t (v bit varying(8));", "CREATE TABLE t (v bit varying(16));");
  assert.ok(sql.includes("ALTER TABLE public.t ALTER COLUMN v TYPE BIT VARYING(16);"), sql);
  assert.ok(!sql.includes("USING"), sql);
});

test("replay accepts a bit length change, as PostgreSQL does", () => {
  const replayed = Effect.runSync(
    Effect.flatMap(
      dialect.parse("CREATE TABLE t (b bit(4)); ALTER TABLE t ALTER COLUMN b TYPE bit(8);"),
      (ast) => dialect.toDatabaseSchema(ast),
    ),
  );
  const diff = Effect.runSync(
    diffStructures(dialect, replayed, modelOf("CREATE TABLE t (b bit(8));")),
  );
  assert.deepEqual(diff.changes, []);
});

for (const [base, fallback, invalid] of [
  [
    "vector",
    "[1,-0.5,16777216]",
    [
      "[1,2]",
      "[1, 2,3]",
      "[-0e2,2,3]",
      "[0.1,2,3]",
      "[1.00000000000000001,2,3]",
      "[1e400,2,3]",
      "[01,2,3]",
    ],
  ],
  [
    "halfvec",
    "[1,-0.5,5.9604644775390625e-8]",
    ["[1,2]", "[1,2,3]\n", "[-0,2,3]", "[1.00048828125,2,3]", "[65536,2,3]"],
  ],
  [
    "sparsevec",
    "{1:-0.5,3:16777216}/3",
    [
      "{1:1}/2",
      "{1: 1}/3",
      "{1:-0}/3",
      "{2:1,1:1}/3",
      "{1:1,1:2}/3",
      "{1:0}/3",
      "{01:1}/3",
      "{4:1}/3",
      "{1:0.1}/3",
    ],
  ],
] as const) {
  test(`${base} modifier changes guard dimensions and validate fallbacks`, () => {
    const table = (type: string) =>
      `CREATE SCHEMA vectors; CREATE EXTENSION vector WITH SCHEMA vectors; CREATE TABLE t (v ${type});`;
    const type = `vectors.${base}`;
    for (const rank of ["[][]", ""]) {
      const afterSql = table(`${type}(3)${rank}`);
      const after = modelOf(afterSql);
      const removedSql = table(`${type}${rank}`);
      const removed = modelOf(removedSql);
      assert.equal(typeConversion(retypeChange(after, after)), undefined);
      assert.equal(typeConversion(retypeChange(after, removed))?.classification, "lossless");
      const removal = sqlOf(afterSql, removedSql);
      assert.doesNotMatch(removal, /type_change_failure|type_change_loss/);
      assert.deepEqual(
        Effect.runSync(diffStructures(dialect, removed, modelOf(`${afterSql}\n${removal}`)))
          .changes,
        [],
      );
      for (const from of [type, `${type}(2)`]) {
        const beforeSql = table(`${from}${rank}`);
        const before = modelOf(beforeSql);
        const pending = Effect.runSync(
          prepareMigrationDecisions(before, after, dialect.typeChange),
        );
        assert.deepEqual(
          pending.decisions.map((item) => "kind" in item && item.kind),
          ["type_change_failure"],
        );
        const resolve = (literal?: TypeChangeLiteral) =>
          resolveMigrationDecisions(
            before,
            after,
            {
              ...pending,
              decisions: pending.decisions.map((item) => ({
                ...item,
                resolution:
                  literal === undefined
                    ? { action: "accept_failure" as const }
                    : { fallback: { literal } },
              })),
            },
            dialect.typeChange,
          );
        const generate = (literal?: TypeChangeLiteral) => {
          const { diff } = Effect.runSync(resolve(literal));
          const plan = Effect.runSync(lowerMigration(planDatabaseMigration(diff), before, after));
          assert.deepEqual(plan.warnings, []);
          return Effect.runSync(encodeMigration(plan));
        };
        const assertReplay = (sql: string) => {
          assert.deepEqual(
            Effect.runSync(diffStructures(dialect, after, modelOf(`${beforeSql}\n${sql}`))).changes,
            [],
          );
        };
        const value = rank ? "element" : "v";
        const bytes = `array_send(ARRAY[${value}])`;
        const predicate =
          base === "sparsevec"
            ? `CASE WHEN ${value} IS NOT NULL THEN (((get_byte(${bytes}, 24) + 128) % 256 - 128)::bigint * 16777216 + get_byte(${bytes}, 25)::bigint * 65536 + get_byte(${bytes}, 26)::bigint * 256 + get_byte(${bytes}, 27)::bigint * 1) = 3 ELSE TRUE END`
            : `"vectors".vector_dims(${value}) = 3`;
        const guarded = generate();
        assert.ok(guarded.includes("type_change_failure: public.t.v count="), guarded);
        assert.ok(guarded.includes(predicate), guarded);
        const alter = statements(guarded).find((line) => line.startsWith("ALTER TABLE"))!;
        assert.doesNotMatch(alter, /SELECT|unnest|CASE/);
        assertReplay(guarded);
        if (rank) {
          assert.ok(guarded.includes("SELECT unnest(v) AS element"));
          assert.ok(guarded.includes("WHERE element IS NOT NULL AND (NOT ("));
          for (const literal of [null, [], [fallback], fallback, 0, true] as const) {
            const result = Effect.runSync(Effect.result(resolve(literal)));
            assert.ok(Result.isFailure(result));
            assert.match(
              result.failure.message,
              /A fallback cannot be checked inside the conversion to vectors\./,
            );
          }
        } else {
          const sql = generate(fallback);
          assert.ok(
            sql.includes(
              `CASE WHEN v IS NULL THEN NULL WHEN ${predicate} THEN v::${type}(3) ELSE '${fallback}'::${type}(3) END`,
            ),
            sql,
          );
          const alter = statements(sql).find((line) => line.startsWith("ALTER TABLE"))!;
          assert.doesNotMatch(alter, /SELECT|unnest/);
          const nullFallback = generate(null);
          assert.match(nullFallback, /ELSE NULL::vectors\./);
          for (const literal of [...invalid, true, 1, [1, 2, 3]]) {
            const result = Effect.runSync(Effect.result(resolve(literal)));
            assert.ok(Result.isFailure(result), JSON.stringify(literal));
            assert.match(
              result.failure.message,
              /The fallback literal does not fit the target type/,
            );
          }
          if (base === "sparsevec") {
            const zeroFallback = generate("{}/3");
            assert.match(zeroFallback, /ELSE '\{\}\/3'::vectors\.sparsevec/);
            assertReplay(zeroFallback);
          }
          assertReplay(sql);
          assertReplay(nullFallback);
        }
      }
    }
    for (const [source, target] of [
      [type, `${type}(3)[]`],
      [type, "text"],
    ] as const) {
      const before = modelOf(table(source));
      const after = modelOf(table(target));
      const result = lower(upMigration(before, after), before, after);
      assert.ok(Result.isFailure(result));
      assert.ok(result.failure instanceof MigrationPlanError);
      assert.deepEqual(
        result.failure.diagnostics.map(({ code }) => code),
        ["UnsupportedTypeChange"],
      );
    }
  });
}

test("temporal type changes classify, generate guards and replay for scalars and arrays", () => {
  const failure = "type_change_failure";
  const loss = "type_change_loss";
  const pairs = [
    ["date", "timestamp", [failure], /4714-11-24 BC/],
    ["date", "timestamptz", [failure], /NOT isfinite\(v\)/],
    ["timestamp", "timestamptz", [failure], /NOT isfinite\(v\)/],
    ["timestamptz", "timestamp", [failure], /NOT isfinite\(v\)/],
    ["timestamptz", "date", [failure], /NOT isfinite\(v\)/],
    ["time", "timetz", [failure], /NOT \(FALSE\)/],
    ["timestamptz", "time", [failure], /NOT \(FALSE\)/],
    ["timestamptz", "timetz", [failure], /NOT \(FALSE\)/],
    ["timestamp", "time", [failure, loss], /CASE WHEN isfinite\(v\) THEN TRUE/],
    ["timestamp", "date", [loss], /CASE WHEN isfinite\(v\) THEN v::time <> '00:00:00'/],
    ["timetz", "time", [loss], /CASE WHEN TRUE THEN TRUE/],
    ["time(3)", "interval(3)", [], /USING v::INTERVAL\(3\)/i],
    ["time", "interval(3)", [loss], /substr\(interval_send\(.* <> time_send\(v\)/],
    ["interval", "time", [failure, loss], /CASE WHEN isfinite\(v\) THEN interval_send/],
    ["interval(3)", "interval(4)", [], /USING v::INTERVAL\(4\)/i],
    ["interval(3)", "interval", [], /USING v::INTERVAL/i],
    [
      "interval",
      "interval(3)",
      [failure, loss],
      /BETWEEN -9223372036854775308 AND 9223372036854775307/,
    ],
  ] as const;
  for (const [source, target, questions, predicate] of [
    ...pairs,
    ...["time", "timetz", "timestamp", "timestamptz"].flatMap(
      (base) =>
        [
          [`${base}(3)`, `${base}(4)`, [], /USING v::/],
          [base, `${base}(3)`, [loss], /CASE WHEN TRUE THEN .* <> v/],
        ] as const,
    ),
  ]) {
    for (const rank of ["", "[][]"]) {
      const beforeSql = `CREATE TABLE t (v ${source}${rank});`;
      const afterSql = `CREATE TABLE t (v ${target}${rank});`;
      const before = modelOf(beforeSql);
      const after = modelOf(afterSql);
      const review = Effect.runSync(prepareMigrationDecisions(before, after, dialect.typeChange));
      assert.deepEqual(
        review.decisions.map((item) => "kind" in item && item.kind),
        questions,
      );
      const { diff } = Effect.runSync(
        resolveMigrationDecisions(
          before,
          after,
          {
            ...review,
            decisions: review.decisions.map((item) => ({
              ...item,
              resolution:
                "kind" in item && item.kind === failure
                  ? { action: "accept_failure" }
                  : { action: "guard" },
            })),
          },
          dialect.typeChange,
        ),
      );
      const plan = Effect.runSync(lowerMigration(planDatabaseMigration(diff), before, after));
      assert.deepEqual(plan.warnings, []);
      const sql = Effect.runSync(encodeMigration(plan));
      if (!rank) {
        assert.match(sql, predicate);
      }
      for (const kind of [failure, loss]) {
        assert.equal(
          sql.includes(`${kind}: public.t.v count=`),
          questions.some((question) => question === kind),
        );
      }
      const replayed = modelOf(`${beforeSql}\n${sql}`);
      assert.deepEqual(Effect.runSync(diffStructures(dialect, after, replayed)).changes, []);
    }
  }
});

test("temporal fallbacks require exact ISO input and check reproducible comparisons", () => {
  const before = modelOf("CREATE TABLE t (v timestamptz)");
  const validate = (target: string, literal: TypeChangeLiteral) => {
    const after = modelOf(`CREATE TABLE t (v ${target})`);
    return dialect.typeChange.validateFallback(
      {
        after: { column: after.tables[0]!.columns[0]!, schema: after, table: after.tables[0]! },
        before: { column: before.tables[0]!.columns[0]!, schema: before, table: before.tables[0]! },
      },
      literal,
    );
  };
  for (const [type, value] of [
    ["date", "2024-02-29"],
    ["date", "5874897-12-31"],
    ["date", "-infinity"],
    ["timestamp(3)", "294276-12-31T23:59:59.999"],
    ["timestamp", "infinity"],
    ["timestamptz", "2024-02-29T23:59:59.123456Z"],
    ["timestamptz(2)", "2024-02-29T23:59:59.12-05:30"],
    ["time(0)", "24:00:00"],
    ["time(3)", "00:00:00.001"],
    ["timetz(1)", "12:30:45.1+15:59"],
    ["interval(3)", "P1Y2M3DT4H5M6.123S"],
    ["interval", "PT-0.123456S"],
    ["interval(3)", "-infinity"],
    ["interval(3)", "PT2562047788H54.775S"],
    ["timestamp(3)[]", ["infinity", "2024-02-29T23:59:59.123", null]],
    ["timestamp(3) CHECK (v NOT IN ('2000-01-01T00:00:00.1234', NULL))", "2000-01-01T00:00:00.123"],
    ["timestamptz CHECK (v > '2024-01-01T00:00:00')", "2023-01-01T00:00:00Z"],
  ] as const) {
    assert.equal(validate(type, value), undefined, `${type}: ${value}`);
  }
  for (const [type, value] of [
    ["date", "2023-02-29"],
    ["date", "5874898-01-01"],
    ["date", "today"],
    ["timestamp", "2000-01-01T00:00:00Z"],
    ["timestamp(3)", "2000-01-01T00:00:00.1234"],
    ["timestamp", "294277-01-01T00:00:00"],
    ["timestamptz", "294276-12-31T23:00:00-01:00"],
    ["timestamptz", "2000-01-01T00:00:00"],
    ["time", "24:00:00.000001"],
    ["time", "12:34:60"],
    ["time", "infinity"],
    ["time", 123456],
    ["timetz", "12:30:45"],
    ["timetz", "12:30:45+16:00"],
    ["interval", "1 day"],
    ["interval", "P1DT"],
    ["interval(3)", "PT0.1234S"],
    ["interval", "P2147483648D"],
    ["interval(4)", "PT2562047788H54.7758S"],
    ["interval", "PT-2562047788H-54.775809S"],
    ["interval(2)[]", ["PT1S", 0]],
  ] as const) {
    assert.match(validate(type, value)!, /does not fit/, `${type}: ${value}`);
  }
  assert.match(validate("date NOT NULL", null)!, /nullable/);
  assert.match(
    validate("date CHECK (v BETWEEN '2000-01-01' AND '2000-01-31')", "2000-02-01")!,
    /CHECK/,
  );
  assert.match(
    validate("timestamptz CHECK (v > '2024-01-01T00:00:00Z')", "2024-01-01T01:00:00+01:00")!,
    /CHECK/,
  );
  assert.match(validate("interval CHECK (v > 'P1M')", "P30D")!, /CHECK/);
});

test("a fallback literal holding NUL is refused, not written", () => {
  const before = modelOf("CREATE TABLE t (v integer)");
  const validate = (target: string, literal: TypeChangeLiteral) => {
    const after = modelOf(`CREATE TABLE t (v ${target})`);
    return dialect.typeChange.validateFallback(
      {
        after: { column: after.tables[0]!.columns[0]!, schema: after, table: after.tables[0]! },
        before: { column: before.tables[0]!.columns[0]!, schema: before, table: before.tables[0]! },
      },
      literal,
    );
  };
  assert.equal(validate("text", "a"), undefined);
  assert.match(validate("text", "a\0b")!, /NUL/);
  assert.match(validate("text[]", ["a", "\0"])!, /NUL/);
});

test("numeric fallback validation preserves typmods and evaluates CHECK with NULL", () => {
  const before = modelOf("CREATE TABLE t (v bigint)");
  const validate = (target: string, literal: import("@uncutsql/core").TypeChangeLiteral) => {
    const after = modelOf(`CREATE TABLE t (v ${target})`);
    return dialect.typeChange.validateFallback(
      {
        after: { column: after.tables[0]!.columns[0]!, schema: after, table: after.tables[0]! },
        before: { column: before.tables[0]!.columns[0]!, schema: before, table: before.tables[0]! },
      },
      literal,
    );
  };
  assert.equal(validate("numeric(3,2) CHECK (v BETWEEN -1.25 AND 1.25)", 1.25), undefined);
  assert.match(validate("numeric(3,2) CHECK (v BETWEEN -1.25 AND 1.25)", 1.26)!, /CHECK/);
  assert.match(validate("numeric(3,2)", 1.251)!, /does not fit/);
  assert.equal(validate("numeric(2,4)", 0.0012), undefined);
  assert.match(validate("numeric(2,4)", 0.01)!, /does not fit/);
  assert.equal(validate("integer CHECK (v NOT IN (1, NULL))", 2), undefined);
  assert.match(validate("integer CHECK (v NOT IN (1, NULL))", 1)!, /CHECK/);
  assert.equal(validate("integer CHECK (NOT (v IS NOT NULL AND v > 0))", null), undefined);
  assert.match(validate("integer PRIMARY KEY", null)!, /nullable/);
  assert.match(validate("integer", 2147483648)!, /does not fit/);
  assert.match(validate("bigint", 9007199254740992)!, /does not fit/);
  assert.equal(
    validate("integer[][]", [
      [1, null],
      [2, 3],
    ]),
    undefined,
  );
  assert.equal(validate("integer[][]", []), undefined);
  assert.match(validate("integer[][][][][][][]", [[[[[[[1]]]]]]])!, /does not fit/);
  assert.match(validate("integer[][]", [[], []])!, /does not fit/);
  assert.match(validate("integer[][]", [[1], [2, 3]])!, /does not fit/);
  assert.match(validate("integer[] CHECK (v <> ARRAY[1])", [1])!, /CHECK/);
  assert.match(validate("integer CHECK (v > '7')", 6)!, /CHECK/);
  assert.equal(validate("real", 1.25), undefined);
  assert.equal(validate("double precision", 16777217), undefined);
  assert.match(validate("real", 16777217)!, /does not fit/);
  assert.match(validate("double precision", 0.1)!, /does not fit/);
  assert.match(validate("real", -0)!, /does not fit/);
  assert.match(validate("real CHECK (v > '16777217')", 16777216)!, /CHECK/);
  assert.equal(validate("real CHECK (v < 16777217)", 16777216), undefined);
  assert.equal(validate("real CHECK (v IN (0, 16777217))", 16777216), undefined);
  assert.match(validate("real CHECK (v IN (16777217))", 16777216)!, /CHECK/);
  assert.equal(validate("double precision CHECK (v IN (1.25, NULL))", 1.5), undefined);
  assert.match(validate("double precision CHECK (v BETWEEN 0.1 AND 1.25)", 1.5)!, /CHECK/);
});

test("text, boolean and JSON classifications distinguish explicit casts from assignment", () => {
  const failure = "type_change_failure";
  const loss = "type_change_loss";
  for (const [source, target, explicit, stored] of [
    ["boolean", "text", [], []],
    ["boolean", "varchar(5)", [], []],
    ["boolean", "varchar(4)", [], [failure]],
    ["boolean", "char", [], [failure]],
    ["char(4)", "text", [], []],
    ["varchar(4)", "text", [], []],
    ["char(4)", "varchar", [], []],
    ["char(4)", "varchar(2)", [loss], [failure]],
    ["char(4)", "char(2)", [loss], [failure]],
    ["char(2)", "char(4)", [], []],
    ["text", "varchar", [], []],
    ["text", "varchar(2)", [loss], [failure, loss]],
    ["varchar(4)", "varchar(2)", [loss], [failure, loss]],
    ["varchar(2)", "varchar(4)", [], []],
    ["text", "char", [loss], [failure, loss]],
    ["varchar(2)", "char(4)", [loss], [loss]],
    ["varchar(4)", "char(2)", [loss], [failure, loss]],
    ["json", "jsonb", [failure, loss], [failure, loss]],
    ["jsonb", "json", [], []],
  ] as const) {
    for (const suffix of ["", "[][]"]) {
      for (const generated of [false, true]) {
        const table = (type: string) =>
          generated
            ? `CREATE TABLE t (v ${type}${suffix} GENERATED ALWAYS AS (NULL) STORED)`
            : `CREATE TABLE t (v ${type}${suffix})`;
        const review = Effect.runSync(
          prepareMigrationDecisions(
            modelOf(table(source)),
            modelOf(table(target)),
            dialect.typeChange,
          ),
        );
        assert.deepEqual(
          review.decisions.map((item) => "kind" in item && item.kind),
          generated ? stored : explicit,
          `${source}${suffix} to ${target}${suffix}${generated ? " STORED" : ""}`,
        );
        assert.deepEqual(planOf(table(source), table(target), reviewedMigration).warnings, []);
      }
    }
  }
});

test("text, boolean and JSON fallbacks must fit the target and its evaluable checks", () => {
  const before = modelOf("CREATE TABLE t (v json)");
  for (const [target, literal, error] of [
    ["varchar(1)", "🐘", undefined],
    ["varchar(1)", "🐘 ", /does not fit/],
    ["char(4)", "a ", /does not fit/],
    ["char(4) CHECK (v <> 'a ')", "a", /CHECK/],
    ["text CHECK (v NOT IN ('a', NULL))", "b", undefined],
    ["text CHECK (v NOT IN ('a', NULL))", "a", /CHECK/],
    ["text COLLATE \"C\" CHECK (v > 'a')", "a", /CHECK/],
    ["text CHECK (v > 'a')", "a", undefined],
    ["boolean CHECK (v = 't')", false, /CHECK/],
    ["boolean", "true", /does not fit/],
    ["json", '{"a": 2}', undefined],
    ["json", "not JSON", /does not fit/],
    ["json", '"\\u0000"', undefined],
    ["jsonb", '"\\u0000"', /does not fit/],
    ["jsonb", '"\\ud800"', /does not fit/],
    ["jsonb", '{"a": 1e1000000, "a": 1}', /does not fit/],
    ["jsonb", '{"a": 1e-16384}', /does not fit/],
    ["jsonb", "0e1073741823", undefined],
    ["jsonb", "0e1073741824", /does not fit/],
    ["jsonb[]", ['{"a": 2}', null], undefined],
    ["jsonb[]", ['{"a": 2}', false], /does not fit/],
  ] as const) {
    const after = modelOf(`CREATE TABLE t (v ${target})`);
    const reason = dialect.typeChange.validateFallback(
      {
        after: { column: after.tables[0]!.columns[0]!, schema: after, table: after.tables[0]! },
        before: { column: before.tables[0]!.columns[0]!, schema: before, table: before.tables[0]! },
      },
      literal,
    );
    if (error) {
      assert.match(reason!, error, target);
    } else {
      assert.equal(reason, undefined, target);
    }
  }
});

test("an index equal modulo column renames is kept", () => {
  const { sql } = resolvedCase(
    "CREATE TABLE t (a integer); CREATE INDEX i ON t (a) WHERE a > 0",
    "CREATE TABLE t (b integer); CREATE INDEX i ON t (b) WHERE b > 0",
    { "public.t.a": { action: "rename", target: "b" } },
  );
  assert.deepEqual(statements(sql), ["ALTER TABLE public.t RENAME COLUMN a TO b;"]);
});

test("a changed access method drops and creates the index, a btree spelling changes nothing", () => {
  const table = "CREATE TABLE t (a integer)";
  assert.deepEqual(
    statements(
      sqlOf(`${table}; CREATE INDEX i ON t (a)`, `${table}; CREATE INDEX i ON t USING hash (a)`),
    ),
    ["DROP INDEX public.i;", "CREATE INDEX i ON public.t USING hash (a);"],
  );
  assert.deepEqual(
    statements(
      sqlOf(
        `${table}; CREATE INDEX i ON t USING hash (a)`,
        `${table}; CREATE INDEX i ON t USING brin (a)`,
      ),
    ),
    ["DROP INDEX public.i;", "CREATE INDEX i ON public.t USING brin (a);"],
  );
  assert.equal(
    sqlOf(`${table}; CREATE INDEX i ON t (a)`, `${table}; CREATE INDEX i ON t USING btree (a)`),
    emptyScript,
  );
  // A column rename keeps an index whose method is unchanged, and recreates one whose method changes.
  const rename = { "public.t.a": { action: "rename", target: "b" } } as const;
  assert.deepEqual(
    statements(
      resolvedCase(
        `${table}; CREATE INDEX i ON t USING hash (a)`,
        "CREATE TABLE t (b integer); CREATE INDEX i ON t USING hash (b)",
        rename,
      ).sql,
    ),
    ["ALTER TABLE public.t RENAME COLUMN a TO b;"],
  );
  assert.deepEqual(
    statements(
      resolvedCase(
        `${table}; CREATE INDEX i ON t USING hash (a)`,
        "CREATE TABLE t (b integer); CREATE INDEX i ON t (b)",
        rename,
      ).sql,
    ),
    [
      "DROP INDEX public.i;",
      "ALTER TABLE public.t RENAME COLUMN a TO b;",
      "CREATE INDEX i ON public.t (b);",
    ],
  );
});

test("a changed operator class drops and creates the index, a default spelling changes nothing", () => {
  const table = "CREATE TABLE t (a text, u uuid)";
  assert.deepEqual(
    statements(
      sqlOf(
        `${table}; CREATE INDEX i ON t (a)`,
        `${table}; CREATE INDEX i ON t (a text_pattern_ops)`,
      ),
    ),
    ["DROP INDEX public.i;", "CREATE INDEX i ON public.t (a text_pattern_ops);"],
  );
  assert.equal(
    sqlOf(
      `${table}; CREATE INDEX i ON t (a, u)`,
      `${table}; CREATE INDEX i ON t (a pg_catalog.text_ops, u uuid_ops)`,
    ),
    emptyScript,
  );
  // A column rename keeps an index whose class is unchanged.
  assert.deepEqual(
    statements(
      resolvedCase(
        `${table}; CREATE INDEX i ON t (a text_pattern_ops)`,
        "CREATE TABLE t (b text, u uuid); CREATE INDEX i ON t (b text_pattern_ops)",
        { "public.t.a": { action: "rename", target: "b" } },
      ).sql,
    ),
    ["ALTER TABLE public.t RENAME COLUMN a TO b;"],
  );
});

test("a changed INCLUDE list drops and creates the index, a renamed column keeps it", () => {
  const table = "CREATE TABLE t (a integer, b integer, c integer)";
  const recreated = (include: string) => [
    "DROP INDEX public.i;",
    `CREATE UNIQUE INDEX i ON public.t (a)${include};`,
  ];
  for (const [before, after] of [
    ["", " INCLUDE (b)"],
    [" INCLUDE (b)", ""],
    [" INCLUDE (b, c)", " INCLUDE (c, b)"],
    [" INCLUDE (b)", " INCLUDE (b, c)"],
  ] as const) {
    assert.deepEqual(
      statements(
        sqlOf(
          `${table}; CREATE UNIQUE INDEX i ON t (a)${before}`,
          `${table}; CREATE UNIQUE INDEX i ON t (a)${after}`,
        ),
      ),
      recreated(after),
    );
  }
  // A column rename renames the INCLUDE column too: the index is kept.
  assert.deepEqual(
    statements(
      resolvedCase(
        `${table}; CREATE UNIQUE INDEX i ON t (a) INCLUDE (b, c)`,
        "CREATE TABLE t (a integer, x integer, c integer); CREATE UNIQUE INDEX i ON t (a) INCLUDE (x, c)",
        { "public.t.b": { action: "rename", target: "x" } },
      ).sql,
    ),
    ["ALTER TABLE public.t RENAME COLUMN b TO x;"],
  );
  // An index whose INCLUDE reads a dropped column is dropped before the column.
  assertOrder(
    resolvedCase(
      `${table}; CREATE UNIQUE INDEX i ON t (a) INCLUDE (b, c)`,
      "CREATE TABLE t (a integer, c integer); CREATE UNIQUE INDEX i ON t (a) INCLUDE (c)",
      { "public.t.b": { action: "drop" } },
    ).sql,
    [
      "DROP INDEX public.i;",
      "ALTER TABLE public.t DROP COLUMN b;",
      "CREATE UNIQUE INDEX i ON public.t (a) INCLUDE (c);",
    ],
  );
});

test("names of DEFAULT and NULL only change nothing", () => {
  assert.equal(
    sqlOf(
      "CREATE TABLE t (a integer CONSTRAINT d DEFAULT 1 CONSTRAINT n NULL)",
      "CREATE TABLE t (a integer CONSTRAINT e DEFAULT 1 CONSTRAINT m NULL)",
    ),
    emptyScript,
  );
});

test("the cast table allows assignment casts and array element casts only", () => {
  assert.ok(castable({ name: "integer" }, { name: "bigint" }));
  assert.ok(castable({ name: "bigint" }, { name: "integer" }));
  assert.ok(castable({ dimensions: 1, name: "integer" }, { dimensions: 1, name: "numeric" }));
  assert.ok(castable({ modifiers: [5], name: "character varying" }, { name: "character varying" }));
  assert.ok(!castable({ name: "text" }, { name: "integer" }));
  assert.ok(!castable({ name: "integer" }, { dimensions: 1, name: "integer" }));
  // The table covers every type the model names, from the generated catalog.
  assert.ok(castable({ name: "cidr" }, { name: "inet" }));
  assert.ok(castable({ name: "inet" }, { name: "cidr" }));
  assert.ok(castable({ name: "integer" }, { name: "oid" }));
  assert.ok(!castable({ name: "inet" }, { name: "macaddr" }));
  assert.ok(keepsEveryValue({ name: "cidr" }, { name: "inet" }));
  assert.ok(!keepsEveryValue({ name: "inet" }, { name: "cidr" }));
  assert.ok(!keepsEveryValue({ name: "oid" }, { name: "integer" }));
  assert.ok(!keepsEveryValue({ name: "integer" }, { name: "oid" }));
  assert.ok(!keepsEveryValue({ name: "text" }, { name: "name" }));
  assert.ok(!keepsEveryValue({ name: "macaddr8" }, { name: "macaddr" }));
  assert.ok(keepsEveryValue({ name: "macaddr" }, { name: "macaddr8" }));
  assert.ok(keepsEveryValue({ name: "bit" }, { name: "bit varying" }));
  assert.ok(lossless({ name: "integer" }, { name: "bigint" }));
  assert.ok(!lossless({ name: "bigint" }, { name: "integer" }));
  assert.ok(!lossless({ name: "text" }, { modifiers: [5], name: "character varying" }));
  assert.ok(
    !lossless(
      { name: "timestamp without time zone" },
      { modifiers: [0], name: "timestamp without time zone" },
    ),
  );
});

// ---------------------------------------------------------------------------
// Physical constraint set (Decision 1, "Definitions are compared modulo renames").

test("constraints: equal definitions are kept or renamed, others dropped and added", () => {
  assert.equal(
    sqlOf(
      "CREATE TABLE t (a integer CHECK (a > 0), b text, UNIQUE (b))",
      "CREATE TABLE t (a integer, b text UNIQUE, CHECK (a > 0))",
    ),
    emptyScript,
  );
  assert.deepEqual(
    statements(
      sqlOf(
        `CREATE TABLE t (a integer CONSTRAINT positive CHECK (a > 0), b text UNIQUE,
           c integer CHECK (c > 0))`,
        `CREATE TABLE t (a integer CHECK (a > 0), b text CONSTRAINT b_unique UNIQUE,
           c integer CHECK (c >= 0))`,
      ),
    ),
    [
      "ALTER TABLE public.t DROP CONSTRAINT t_c_check;",
      "ALTER TABLE public.t RENAME CONSTRAINT positive TO t_a_check;",
      "ALTER TABLE public.t RENAME CONSTRAINT t_b_key TO b_unique;",
      "ALTER TABLE public.t ADD CONSTRAINT t_c_check CHECK (c >= 0);",
    ],
  );
});

test("constraints: a table rename and an explicit rename give one RenameConstraint", () => {
  const { sql } = resolvedCase(
    "CREATE TABLE a (id integer PRIMARY KEY, x text UNIQUE)",
    "CREATE TABLE c (id integer PRIMARY KEY, x text CONSTRAINT x_unique UNIQUE)",
    { "public.a": { action: "rename", target: "c" } },
  );
  assert.deepEqual(statements(sql), [
    "ALTER TABLE public.a RENAME TO c;",
    "ALTER TABLE public.c RENAME CONSTRAINT a_pkey TO c_pkey;",
    "ALTER TABLE public.c RENAME CONSTRAINT a_x_key TO x_unique;",
    "ALTER TABLE public.c RENAME CONSTRAINT a_id_not_null TO c_id_not_null;",
  ]);
});

test("phases 5, 6, 8, 9 and 11: constraint drops, renames, NOT NULL, then adds and foreign keys", () => {
  const sql = sqlOf(
    `CREATE TABLE p (id integer PRIMARY KEY, code text CONSTRAINT p_code UNIQUE);
     CREATE TABLE c (id integer CONSTRAINT c_pk PRIMARY KEY, p integer REFERENCES p,
       code text REFERENCES p (code), n integer, CONSTRAINT own CHECK (n > 0))`,
    `CREATE TABLE p (id integer PRIMARY KEY, code text UNIQUE NULLS NOT DISTINCT);
     CREATE TABLE c (id integer, p integer REFERENCES p ON DELETE SET NULL,
       code text REFERENCES p (code), n integer, CONSTRAINT renamed CHECK (n > 0),
       PRIMARY KEY (id, n))`,
  );
  assert.deepEqual(statements(sql), [
    "ALTER TABLE public.c DROP CONSTRAINT c_p_fkey;",
    "ALTER TABLE public.c DROP CONSTRAINT c_code_fkey;",
    "ALTER TABLE public.p DROP CONSTRAINT p_code;",
    "ALTER TABLE public.c DROP CONSTRAINT c_pk;",
    "ALTER TABLE public.c RENAME CONSTRAINT own TO renamed;",
    "ALTER TABLE public.c ALTER COLUMN n SET NOT NULL;",
    "ALTER TABLE public.p ADD CONSTRAINT p_code_key UNIQUE NULLS NOT DISTINCT (code);",
    "ALTER TABLE public.c ADD CONSTRAINT c_pkey PRIMARY KEY (id, n);",
    "ALTER TABLE public.c ADD CONSTRAINT c_p_fkey FOREIGN KEY (p) REFERENCES public.p (id) ON DELETE SET NULL;",
    "ALTER TABLE public.c ADD CONSTRAINT c_code_fkey FOREIGN KEY (code) REFERENCES public.p (code);",
  ]);
});

// ---------------------------------------------------------------------------
// Identity and generation (phase 9).

test("identity: SET NOT NULL before ADD IDENTITY, with a warning about the sequence", () => {
  const plan = planOf(
    "CREATE TABLE t (a integer DEFAULT 1)",
    "CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY (START 5))",
  );
  assert.deepEqual(statements(Effect.runSync(encodeMigration(plan))), [
    "ALTER TABLE public.t ALTER COLUMN a SET NOT NULL;",
    "ALTER TABLE public.t ALTER COLUMN a DROP DEFAULT;",
    "ALTER TABLE public.t ALTER COLUMN a ADD GENERATED ALWAYS AS IDENTITY (START WITH 5);",
  ]);
  assert.deepEqual(
    plan.warnings.map((item) => [item.code, item.column]),
    [
      ["RowsMayFail", "a"],
      ["RowsMayFail", "a"],
    ],
  );
  assert.match(plan.warnings[0]!.message, /does not move its sequence/);
  assert.match(plan.warnings[1]!.message, /fails if a row holds NULL/);
});

test("identity: DROP IDENTITY in phase 6a, before DROP NOT NULL and SET DEFAULT", () => {
  assert.deepEqual(
    statements(
      sqlOf(
        "CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY, b integer GENERATED ALWAYS AS IDENTITY)",
        "CREATE TABLE t (a integer DEFAULT 0, b integer NOT NULL)",
      ),
    ),
    [
      "ALTER TABLE public.t ALTER COLUMN a DROP IDENTITY;",
      "ALTER TABLE public.t ALTER COLUMN b DROP IDENTITY;",
      "ALTER TABLE public.t ALTER COLUMN a DROP NOT NULL;",
      "ALTER TABLE public.t ALTER COLUMN a SET DEFAULT 0;",
    ],
  );
});

test("identity: DROP IDENTITY of a renamed table uses the name before phase 8", () => {
  const { sql } = resolvedCase(
    "CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY)",
    "CREATE TABLE u (a integer NOT NULL)",
    { "public.t": { action: "rename", target: "u" } },
  );
  assert.deepEqual(statements(sql), [
    "ALTER TABLE public.t ALTER COLUMN a DROP IDENTITY;",
    "ALTER TABLE public.t RENAME TO u;",
    "ALTER TABLE public.u RENAME CONSTRAINT t_a_not_null TO u_a_not_null;",
  ]);
});

test("identity: changed generation and options are set, defaults spelled out change nothing", () => {
  assert.deepEqual(
    statements(
      sqlOf(
        "CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY (START 10 MINVALUE 5 CYCLE))",
        "CREATE TABLE t (a integer GENERATED BY DEFAULT AS IDENTITY (INCREMENT -1 MAXVALUE 100 CACHE 4))",
      ),
    ),
    [
      "ALTER TABLE public.t ALTER COLUMN a SET GENERATED BY DEFAULT SET INCREMENT BY -1 SET NO MINVALUE SET MAXVALUE 100 SET START WITH 100 SET CACHE 4 SET NO CYCLE;",
    ],
  );
  assert.equal(
    sqlOf(
      "CREATE TABLE t (a bigint GENERATED ALWAYS AS IDENTITY)",
      "CREATE TABLE t (a bigint GENERATED ALWAYS AS IDENTITY (START 1 INCREMENT 1 MINVALUE 1 CACHE 1 NO CYCLE))",
    ),
    emptyScript,
  );
});

test("generation: SET EXPRESSION, and DROP EXPRESSION for a stored column", () => {
  assert.deepEqual(
    statements(
      sqlOf(
        `CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS (a + 1) STORED,
           c integer GENERATED ALWAYS AS (a + 2) VIRTUAL, d integer GENERATED ALWAYS AS (a) STORED)`,
        `CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS (a * 2) STORED,
           c integer GENERATED ALWAYS AS (a * 3) VIRTUAL, d integer DEFAULT 0)`,
      ),
    ),
    [
      "ALTER TABLE public.t ALTER COLUMN d DROP EXPRESSION;",
      "ALTER TABLE public.t ALTER COLUMN d SET DEFAULT 0;",
      "ALTER TABLE public.t ALTER COLUMN b SET EXPRESSION AS (a * 2);",
      "ALTER TABLE public.t ALTER COLUMN c SET EXPRESSION AS (a * 3);",
    ],
  );
});

test("names of DEFAULT, NULL, GENERATED and identity only change nothing", () => {
  assert.equal(
    sqlOf(
      `CREATE TABLE t (a integer CONSTRAINT i GENERATED ALWAYS AS IDENTITY,
         b integer CONSTRAINT g GENERATED ALWAYS AS (a) STORED)`,
      `CREATE TABLE t (a integer CONSTRAINT j GENERATED ALWAYS AS IDENTITY,
         b integer CONSTRAINT h GENERATED ALWAYS AS (a) STORED)`,
    ),
    emptyScript,
  );
});

// ---------------------------------------------------------------------------
// Drop guards (Decision 4, phase 1).

test("phase 1: drop guards lock every table, then check each in one guard table", () => {
  const { sql } = resolvedCase(
    `CREATE SCHEMA app; CREATE TABLE app.audit (a integer);
     CREATE TABLE app.keep (a integer, "my note" text); CREATE VIEW app.v AS SELECT a FROM app.keep`,
    "CREATE SCHEMA app; CREATE TABLE app.keep (a integer); CREATE VIEW app.v AS SELECT a FROM app.keep",
    {
      "app.audit": { action: "drop_if_empty" },
      "app.keep.my note": { action: "drop_if_empty" },
    },
  );
  assert.deepEqual(statements(sql), [
    "LOCK TABLE app.audit IN ACCESS EXCLUSIVE MODE;",
    "LOCK TABLE app.keep IN ACCESS EXCLUSIVE MODE;",
    'CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)) ON COMMIT DROP;',
    `INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: app.audit contains data', 1 FROM app.audit LIMIT 1;`,
    `INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: app.keep.my note contains data', 1 FROM app.keep WHERE "my note" IS NOT NULL LIMIT 1;`,
    'DROP TABLE pg_temp."__uncutsql_drop_guard";',
    "DROP VIEW app.v;",
    "DROP TABLE app.audit;",
    'ALTER TABLE app.keep DROP COLUMN "my note";',
    "CREATE VIEW app.v AS SELECT a FROM app.keep;",
  ]);
});

test("the guard reason is a string literal", () => {
  const sql = Effect.runSync(
    encodeMigration({
      operations: [{ _tag: "CheckEmpty", table: { name: "it's", schema: "public" } }],
      warnings: [],
    }),
  );
  assert.match(sql, /SELECT 'drop_if_empty: public\.it''s contains data', 1 FROM public\."it's"/);
});

// ---------------------------------------------------------------------------
// Encoding (Decision 3).

test("an empty plan encodes to an empty transaction", () => {
  assert.equal(Effect.runSync(encodeMigration({ operations: [], warnings: [] })), emptyScript);
  assert.equal(sqlOf("CREATE TABLE t (a integer)", "CREATE TABLE t (a integer)"), emptyScript);
});

test("warnings are rendered before the transaction, one line each", () => {
  const { sql } = dropCase(
    `CREATE SCHEMA "Audit Log"; CREATE TABLE "Audit Log".entries (a integer)`,
    "",
    ["Audit Log.entries"],
  );
  assert.equal(
    sql,
    [
      "-- WARNING: Dropping table Audit Log.entries removes all its data.",
      "BEGIN;",
      'DROP TABLE "Audit Log".entries;',
      'DROP SCHEMA "Audit Log";',
      "COMMIT;",
    ].join("\n"),
  );
  const multiline = Effect.runSync(
    encodeMigration({
      operations: [{ _tag: "DropTables", tables: [{ name: "t", schema: "public" }] }],
      warnings: [{ code: "TableDataLoss", message: "line one\nline two", table: { name: "t" } }],
    }),
  );
  assert.equal(multiline.split("\n")[0], "-- WARNING: line one line two");
});

test("scripts never use CASCADE, IF NOT EXISTS, CONCURRENTLY, SET, DO or dollar quotes", () => {
  const sql = sqlOf(
    "",
    `CREATE SCHEMA IF NOT EXISTS app; CREATE TABLE IF NOT EXISTS app.t (id integer PRIMARY KEY, s text DEFAULT '$$');
     CREATE INDEX IF NOT EXISTS i ON app.t (s); CREATE VIEW app.v AS SELECT id FROM app.t`,
  );
  assert.doesNotMatch(sql, /CASCADE|IF NOT EXISTS|CONCURRENTLY|^(SET|RESET|DO)\b/m);
  assert.doesNotMatch(sql.replace(/'[^']*'/g, "''"), /\$/);
});

test("ALTER TABLE actions are written by the dialect's encoders", () => {
  const encode = (action: Parameters<typeof encodeMigration>[0]["operations"][number]) =>
    statements(Effect.runSync(encodeMigration({ operations: [action], warnings: [] })))[0];
  const table = { name: "T", schema: "app" };
  assert.equal(
    encode({ _tag: "AlterTable", action: { _tag: "DropColumn", column: "select" }, table }),
    'ALTER TABLE app."T" DROP COLUMN "select";',
  );
  assert.equal(
    encode({
      _tag: "AlterTable",
      action: { _tag: "RenameConstraint", name: "a", target: "b" },
      table,
    }),
    'ALTER TABLE app."T" RENAME CONSTRAINT a TO b;',
  );
  assert.equal(
    encode({
      _tag: "AlterTable",
      action: {
        _tag: "SetIdentity",
        column: "id",
        generation: "BY DEFAULT",
        options: [
          { _tag: "Start", value: "5" },
          { _tag: "NoMaxValue" },
          { _tag: "Cycle", cycle: false },
        ],
      },
      table,
    }),
    'ALTER TABLE app."T" ALTER COLUMN id SET GENERATED BY DEFAULT SET START WITH 5 SET NO MAXVALUE SET NO CYCLE;',
  );
  assert.equal(
    encode({
      _tag: "AlterTable",
      action: { _tag: "AddIdentity", column: "id", generation: "ALWAYS", options: [] },
      table,
    }),
    'ALTER TABLE app."T" ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY;',
  );
  assert.equal(
    encode({ _tag: "DropIndex", index: { name: "i", schema: "app" } }),
    "DROP INDEX app.i;",
  );
});

// ---------------------------------------------------------------------------
// Materialized views (ADR 0020 Decision 6).

const computed = (view: string) =>
  `-- WARNING: Materialized view ${view} is created: its contents are computed by its query inside the migration transaction`;
const recomputed = (view: string) =>
  `-- WARNING: Materialized view ${view} is recreated: its contents are recomputed by the new query inside the migration transaction`;

test("a materialized view is created WITH DATA by default and dropped by its kind", () => {
  const table = "CREATE TABLE t (a integer)";
  const materialized = `${table}; CREATE MATERIALIZED VIEW m AS SELECT a FROM t WITH NO DATA`;
  const created = sqlOf(table, materialized);
  assert.deepEqual(statements(created), [
    "CREATE MATERIALIZED VIEW public.m AS SELECT a FROM public.t;",
  ]);
  assert.ok(created.startsWith(`${computed("public.m")}\n`), created);
  const plan = planOf(table, materialized);
  assert.equal(plan.warnings[0]?.code, "MaterializedViewComputed");
  const dropped = sqlOf(materialized, table);
  assert.deepEqual(statements(dropped), ["DROP MATERIALIZED VIEW public.m;"]);
  assert.doesNotMatch(dropped, /WARNING/);
  // WITH [NO] DATA and IF NOT EXISTS have no model value: nothing changes.
  assert.equal(
    sqlOf(materialized, `${table}; CREATE MATERIALIZED VIEW IF NOT EXISTS m AS SELECT a FROM t`),
    emptyScript,
  );
});

test("a changed materialized view query is a drop and a create, with its readers", () => {
  const sql = sqlOf(
    `CREATE TABLE t (a integer, b integer); CREATE MATERIALIZED VIEW m AS SELECT a FROM t;
     CREATE VIEW v AS SELECT a FROM m; CREATE MATERIALIZED VIEW n AS SELECT a FROM v`,
    `CREATE TABLE t (a integer, b integer); CREATE MATERIALIZED VIEW m AS SELECT a, b FROM t;
     CREATE VIEW v AS SELECT a FROM m; CREATE MATERIALIZED VIEW n AS SELECT a FROM v`,
  );
  assert.deepEqual(statements(sql), [
    "DROP MATERIALIZED VIEW public.n;",
    "DROP VIEW public.v;",
    "DROP MATERIALIZED VIEW public.m;",
    "CREATE MATERIALIZED VIEW public.m AS SELECT a, b FROM public.t;",
    "CREATE VIEW public.v AS SELECT a FROM public.m;",
    "CREATE MATERIALIZED VIEW public.n AS SELECT a FROM public.v;",
  ]);
  assert.match(sql, new RegExp(`^${recomputed("public.m")}$`, "m"));
  assert.match(sql, new RegExp(`^${recomputed("public.n")}$`, "m"));
  assert.doesNotMatch(sql, /CREATE OR REPLACE/);
});

const matview = (extra: string, query = "SELECT a, b FROM t") =>
  `CREATE TABLE t (a integer, b text);
   CREATE MATERIALIZED VIEW m ${extra.startsWith("WITH") ? `${extra} ` : ""}AS ${query};
   ${extra.startsWith("WITH") ? "" : extra}`;

test("the indexes and properties of a materialized view change in place (ADR 0061 Decision 5)", () => {
  const plain = matview("");
  const indexed = matview(
    "CREATE INDEX m_a ON m (a); CREATE UNIQUE INDEX m_b ON m (b); COMMENT ON INDEX m_b IS 'one';",
  );
  assert.deepEqual(statements(sqlOf(plain, indexed)), [
    "CREATE INDEX m_a ON public.m (a);",
    "CREATE UNIQUE INDEX m_b ON public.m (b);",
    "COMMENT ON INDEX public.m_b IS 'one';",
  ]);
  assert.deepEqual(statements(sqlOf(indexed, plain)), [
    "DROP INDEX public.m_a;",
    "DROP INDEX public.m_b;",
  ]);
  // A changed index is dropped and created, or altered when only its properties differ.
  const changed = matview(
    "CREATE UNIQUE INDEX m_a ON m (a); CREATE UNIQUE INDEX m_b ON m (b) WITH (fillfactor = 70);",
  );
  assert.deepEqual(statements(sqlOf(indexed, changed)), [
    "DROP INDEX public.m_a;",
    "CREATE UNIQUE INDEX m_a ON public.m (a);",
    "ALTER INDEX public.m_b SET (fillfactor = 70);",
    "COMMENT ON INDEX public.m_b IS NULL;",
  ]);
  // Properties, and the clustering that names an index of the same migration.
  const withProperties = `${matview("WITH (fillfactor = 70)")}
    CREATE INDEX m_a ON m (a);
    ALTER MATERIALIZED VIEW m CLUSTER ON m_a;
    ALTER MATERIALIZED VIEW m ALTER COLUMN b SET STATISTICS 200;`;
  const sql = sqlOf(plain, withProperties);
  assert.deepEqual(statements(sql), [
    "ALTER MATERIALIZED VIEW public.m SET (fillfactor = 70);",
    "ALTER MATERIALIZED VIEW public.m ALTER COLUMN b SET STATISTICS 200;",
    "CREATE INDEX m_a ON public.m (a);",
    "ALTER MATERIALIZED VIEW public.m CLUSTER ON m_a;",
  ]);
  assert.doesNotMatch(sql, /DROP|WARNING/);
  // A removed property is written as its default, and a clustering index that goes is released first.
  assert.deepEqual(statements(sqlOf(withProperties, plain)), [
    "ALTER MATERIALIZED VIEW public.m SET WITHOUT CLUSTER;",
    "DROP INDEX public.m_a;",
    "ALTER MATERIALIZED VIEW public.m RESET (fillfactor);",
    "ALTER MATERIALIZED VIEW public.m ALTER COLUMN b SET STATISTICS DEFAULT;",
  ]);
});

test("a materialized view that is created again gets its indexes, properties and comments again", () => {
  const properties = `WITH (fillfactor = 70)`;
  const rest = `CREATE INDEX m_a ON m (a); COMMENT ON INDEX m_a IS 'by a';
    ALTER MATERIALIZED VIEW m CLUSTER ON m_a;
    ALTER MATERIALIZED VIEW m ALTER COLUMN a SET STATISTICS 100;
    COMMENT ON MATERIALIZED VIEW m IS 'the view';`;
  const reader = "CREATE MATERIALIZED VIEW n AS SELECT a FROM m; CREATE INDEX n_a ON n (a);";
  const before = `${matview(properties).replace("AS SELECT a, b FROM t;", `AS SELECT a, b FROM t; ${rest} ${reader}`)}`;
  const after = before.replace("SELECT a, b FROM t;", "SELECT a, b, a + 1 AS c FROM t;");
  const sql = sqlOf(before, after);
  assert.deepEqual(statements(sql), [
    "DROP MATERIALIZED VIEW public.n;",
    "DROP MATERIALIZED VIEW public.m;",
    "CREATE MATERIALIZED VIEW public.m WITH (fillfactor = 70) AS SELECT a, b, a + 1 AS c FROM public.t;",
    "CREATE INDEX m_a ON public.m (a);",
    "ALTER MATERIALIZED VIEW public.m CLUSTER ON m_a, ALTER COLUMN a SET STATISTICS 100;",
    "CREATE MATERIALIZED VIEW public.n AS SELECT a FROM public.m;",
    "CREATE INDEX n_a ON public.n (a);",
    "COMMENT ON MATERIALIZED VIEW public.m IS 'the view';",
    "COMMENT ON INDEX public.m_a IS 'by a';",
  ]);
});

test("a change between plain and materialized drops one kind and creates the other", () => {
  const table = "CREATE TABLE t (a integer)";
  const plain = `${table}; CREATE VIEW m AS SELECT a FROM t`;
  const materialized = `${table}; CREATE MATERIALIZED VIEW m AS SELECT a FROM t`;
  assert.deepEqual(statements(sqlOf(plain, materialized)), [
    "DROP VIEW public.m;",
    "CREATE MATERIALIZED VIEW public.m AS SELECT a FROM public.t;",
  ]);
  assert.deepEqual(statements(sqlOf(materialized, plain)), [
    "DROP MATERIALIZED VIEW public.m;",
    "CREATE VIEW public.m AS SELECT a FROM public.t;",
  ]);
});

test("a materialized view reading a changed table is dropped before and created after it", () => {
  const sql = sqlOf(
    `CREATE TABLE t (a integer, b integer); CREATE MATERIALIZED VIEW m AS SELECT a FROM t;
     CREATE VIEW v AS SELECT a FROM m`,
    `CREATE TABLE t (a integer); CREATE MATERIALIZED VIEW m AS SELECT a FROM t;
     CREATE VIEW v AS SELECT a FROM m`,
  );
  assertOrder(sql, [
    "DROP VIEW public.v",
    "DROP MATERIALIZED VIEW public.m",
    "ALTER TABLE public.t DROP COLUMN b",
    "CREATE MATERIALIZED VIEW public.m",
    "CREATE VIEW public.v",
  ]);
  assert.match(sql, new RegExp(`^${recomputed("public.m")}$`, "m"));
});

// ---------------------------------------------------------------------------
// Sequences (ADR 0022 Decision 5): phases 6a, 7b, 8, 8b and 11b, retyping, switches, warnings.

const warningsOf = (beforeSql: string, afterSql: string) =>
  planOf(beforeSql, afterSql).warnings.map((item) => [item.code, item.column ?? null]);

test("sequences: phase 8b creates without OWNED BY, phase 11b sets the owner", () => {
  assert.deepEqual(
    statements(
      sqlOf(
        "CREATE TABLE t (a integer)",
        "CREATE TABLE t (a integer); CREATE SEQUENCE s AS integer START WITH 5 INCREMENT BY 2 CACHE 3 CYCLE OWNED BY t.a",
      ),
    ),
    [
      "CREATE SEQUENCE public.s AS INTEGER START WITH 5 INCREMENT BY 2 CACHE 3 CYCLE;",
      "ALTER SEQUENCE public.s OWNED BY public.t.a;",
    ],
  );
});

test("sequences: a created serial table is preceded by its sequence and followed by OWNED BY", () => {
  assert.deepEqual(statements(sqlOf("", "CREATE TABLE t (id serial PRIMARY KEY)")), [
    "CREATE SEQUENCE public.t_id_seq AS INTEGER;",
    "CREATE TABLE public.t (\n  id INTEGER CONSTRAINT t_id_not_null NOT NULL CONSTRAINT t_pkey PRIMARY KEY DEFAULT nextval('t_id_seq'::regclass)\n);",
    "ALTER SEQUENCE public.t_id_seq OWNED BY public.t.id;",
  ]);
});

test("sequences: a sequence dropped with its owner table or column has no DROP SEQUENCE", () => {
  assert.deepEqual(statements(sqlOf("CREATE TABLE t (id serial)", "")), ["DROP TABLE public.t;"]);
  assert.deepEqual(warningsOf("CREATE TABLE t (id serial)", ""), [
    ["TableDataLoss", null],
    ["SequenceDataLoss", null],
  ]);
  assert.deepEqual(
    statements(sqlOf("CREATE TABLE t (id serial, a integer)", "CREATE TABLE t (a integer)")),
    ["ALTER TABLE public.t ALTER COLUMN id DROP DEFAULT;", "ALTER TABLE public.t DROP COLUMN id;"],
  );
  assert.match(
    planOf("CREATE TABLE t (id serial)", "").warnings[1]!.message,
    /^Sequence public\.t_id_seq is dropped: its current value is lost\.$/,
  );
});

test("sequences: phase 6a releases defaults, then 7 drops tables, then 7b drops sequences", () => {
  const sql = sqlOf(
    `CREATE SEQUENCE s; CREATE SEQUENCE r;
     CREATE TABLE t (a bigint DEFAULT nextval('s'), keep bigint DEFAULT nextval('s'));
     CREATE TABLE u (b bigint DEFAULT nextval('s'))`,
    "CREATE TABLE t (keep bigint)",
  );
  assert.deepEqual(statements(sql), [
    "ALTER TABLE public.t ALTER COLUMN a DROP DEFAULT;",
    "ALTER TABLE public.t ALTER COLUMN keep DROP DEFAULT;",
    "DROP TABLE public.u;",
    "DROP SEQUENCE public.s, public.r RESTRICT;",
    "ALTER TABLE public.t DROP COLUMN a;",
  ]);
});

test("sequences: an owner that is dropped or changes is released in 6a and set in 11b", () => {
  assert.deepEqual(
    statements(
      sqlOf(
        "CREATE TABLE t (a integer); CREATE TABLE u (b integer); CREATE SEQUENCE s OWNED BY t.a",
        "CREATE TABLE u (b integer); CREATE SEQUENCE s OWNED BY u.b",
      ),
    ),
    [
      "ALTER SEQUENCE public.s OWNED BY NONE;",
      "DROP TABLE public.t;",
      "ALTER SEQUENCE public.s OWNED BY public.u.b;",
    ],
  );
  assert.deepEqual(
    statements(
      sqlOf(
        "CREATE TABLE t (a integer); CREATE SEQUENCE s OWNED BY t.a",
        "CREATE TABLE t (a integer); CREATE SEQUENCE s",
      ),
    ),
    ["ALTER SEQUENCE public.s OWNED BY NONE;"],
  );
});

test("sequences: phase 8 renames tables, then columns, then sequences, then constraints", () => {
  const { plan, sql } = resolvedCase(
    "CREATE TABLE t (id serial, a integer DEFAULT 0)",
    "CREATE TABLE u (id serial, a integer DEFAULT 0)",
    { "public.t": { action: "rename", target: "u" } },
  );
  assert.deepEqual(statements(sql), [
    "ALTER TABLE public.t RENAME TO u;",
    "ALTER SEQUENCE public.t_id_seq RENAME TO u_id_seq;",
    "ALTER TABLE public.u RENAME CONSTRAINT t_id_not_null TO u_id_not_null;",
  ]);
  assert.deepEqual(plan.warnings, []);
});

test("sequences: phase 8b alters only changed parameters, with START moving with the bounds", () => {
  const alter = (beforeSql: string, afterSql: string) => statements(sqlOf(beforeSql, afterSql));
  assert.deepEqual(alter("CREATE SEQUENCE s", "CREATE SEQUENCE s INCREMENT 1 MINVALUE 3"), [
    "ALTER SEQUENCE public.s MINVALUE 3 START WITH 3;",
  ]);
  assert.deepEqual(alter("CREATE SEQUENCE s", "CREATE SEQUENCE s AS integer"), [
    "ALTER SEQUENCE public.s AS INTEGER;",
  ]);
  assert.deepEqual(alter("CREATE SEQUENCE s MAXVALUE 100 CACHE 5 CYCLE", "CREATE SEQUENCE s"), [
    "ALTER SEQUENCE public.s NO MAXVALUE CACHE 1 NO CYCLE;",
  ]);
  assert.deepEqual(alter("CREATE SEQUENCE s", "CREATE SEQUENCE s INCREMENT -1"), [
    "ALTER SEQUENCE public.s INCREMENT BY -1 NO MINVALUE NO MAXVALUE START WITH -1;",
  ]);
  assert.deepEqual(alter("CREATE SEQUENCE s AS integer MAXVALUE 70", "CREATE SEQUENCE s"), [
    "ALTER SEQUENCE public.s AS BIGINT NO MAXVALUE;",
  ]);
  assert.deepEqual(alter("CREATE SEQUENCE s", "CREATE SEQUENCE s START 10"), [
    "ALTER SEQUENCE public.s START WITH 10;",
  ]);
  assert.deepEqual(warningsOf("CREATE SEQUENCE s", "CREATE SEQUENCE s START 10"), [
    ["SequenceStartChanged", null],
  ]);
  assert.deepEqual(warningsOf("CREATE SEQUENCE s", "CREATE SEQUENCE s CACHE 10"), []);
  assert.ok(
    statements(sqlOf("CREATE SEQUENCE s", "CREATE SEQUENCE s START 10")).every(
      (line) => !line.includes("RESTART"),
    ),
  );
});

test("sequences: serial to bigserial alters the sequence in 8b and the column in 9", () => {
  assert.deepEqual(
    statements(sqlOf("CREATE TABLE t (id serial)", "CREATE TABLE t (id bigserial)")),
    [
      "ALTER SEQUENCE public.t_id_seq AS BIGINT;",
      "ALTER TABLE public.t ALTER COLUMN id TYPE BIGINT USING id::BIGINT;",
    ],
  );
});

test("sequences: serial to identity drops the default and sequence, then adds the identity", () => {
  const [beforeSql, afterSql] = [
    "CREATE TABLE t (id serial)",
    "CREATE TABLE t (id integer GENERATED BY DEFAULT AS IDENTITY (START WITH 5))",
  ];
  assert.deepEqual(statements(sqlOf(beforeSql, afterSql)), [
    "ALTER TABLE public.t ALTER COLUMN id DROP DEFAULT;",
    "DROP SEQUENCE public.t_id_seq RESTRICT;",
    "ALTER TABLE public.t ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (START WITH 5);",
  ]);
  const plan = planOf(beforeSql, afterSql);
  assert.deepEqual(
    plan.warnings.map((item) => [item.code, item.column ?? null]),
    [
      ["SequenceRestarted", "id"],
      ["SequenceDataLoss", null],
    ],
  );
  assert.match(plan.warnings[0]!.message, /public\.t\.id .*restarts at START \(5\)/);
});

test("sequences: identity to serial drops the identity, then creates, sets and owns", () => {
  const [beforeSql, afterSql] = [
    "CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY)",
    "CREATE TABLE t (id serial)",
  ];
  assert.deepEqual(statements(sqlOf(beforeSql, afterSql)), [
    "ALTER TABLE public.t ALTER COLUMN id DROP IDENTITY;",
    "CREATE SEQUENCE public.t_id_seq AS INTEGER;",
    "ALTER TABLE public.t ALTER COLUMN id SET DEFAULT nextval('t_id_seq'::regclass);",
    "ALTER SEQUENCE public.t_id_seq OWNED BY public.t.id;",
  ]);
  assert.deepEqual(warningsOf(beforeSql, afterSql), [["SequenceRestarted", "id"]]);
});

test("sequences: a move to another schema is a drop and a create that restarts", () => {
  const schemas = "CREATE SCHEMA a; CREATE SCHEMA b;";
  const [beforeSql, afterSql] = [
    `${schemas} CREATE SEQUENCE a.s`,
    `${schemas} CREATE SEQUENCE b.s START 7`,
  ];
  assert.deepEqual(statements(sqlOf(beforeSql, afterSql)), [
    "DROP SEQUENCE a.s RESTRICT;",
    "CREATE SEQUENCE b.s AS BIGINT START WITH 7;",
  ]);
  const plan = planOf(beforeSql, afterSql);
  assert.deepEqual(
    plan.warnings.map((item) => item.code),
    ["SequenceDataLoss", "SequenceRestarted"],
  );
  assert.match(plan.warnings[1]!.message, /a\.s moves to b\.s/);
});

test("sequences: ImplicitSequenceNameCollision considers model sequences (P4c)", () => {
  const before = modelOf("CREATE TABLE t (id serial)");
  const after = modelOf(
    "CREATE TABLE t (id integer GENERATED BY DEFAULT AS IDENTITY); CREATE SEQUENCE t_id_seq AS integer",
  );
  const result = lower(upMigration(before, after), before, after);
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map((item) => [item.code, item.column]),
    [["ImplicitSequenceNameCollision", "id"]],
  );
});

test("sequences: SequenceOwnerNotTable for a JSON-restored owner that is a view", () => {
  const model = modelOf("CREATE TABLE t (a integer); CREATE VIEW v AS SELECT a FROM t");
  const restored: DatabaseSchema = {
    ...model,
    sequences: [
      {
        definition: { dataType: "bigint" },
        identity: { name: "s", schema: "public" },
        name: "s",
        owner: { column: "a", table: { name: "v", schema: "public" } },
      },
    ],
  };
  const result = lower({ procedures: [] }, restored, restored);
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map(({ code, table }) => ({ code, table })),
    [{ code: "SequenceOwnerNotTable", table: { name: "s", schema: "public" } }],
  );
  assert.match(result.failure.diagnostics[0]!.message, /v is a view, not a table; /);
});

test("the published codecs are the grammar's own", () => {
  assert.equal(columnDefinition, grammar.columnDefinition);
  assert.equal(tableConstraint, grammar.tableConstraint);
  assert.equal(typeName, grammar.typeName);
});

// ---------------------------------------------------------------------------
// Table properties (ADR 0056 Decision 2.4).

const propertyStatements = (beforeSql: string, afterSql: string): readonly string[] =>
  statements(sqlOf(beforeSql, afterSql));

test("a new table writes its storage clauses in CREATE TABLE and its owner after its indexes", () => {
  const text = sqlOf(
    "CREATE EXTENSION unlisted_ext",
    `CREATE EXTENSION unlisted_ext;
     CREATE UNLOGGED TABLE t (a integer NOT NULL) USING columnar WITH (fillfactor = 70) TABLESPACE fast;
     CREATE UNIQUE INDEX t_a ON t (a);
     ALTER TABLE t OWNER TO alice;
     ALTER TABLE t REPLICA IDENTITY USING INDEX t_a;
     ALTER TABLE t CLUSTER ON t_a`,
  );
  const lines = statements(text);
  assert.match(lines[0]!, /^CREATE UNLOGGED TABLE public\.t \(/);
  assert.match(lines[0]!, /\) USING columnar WITH \(fillfactor = 70\) TABLESPACE fast;$/);
  assertOrder(text, [
    "CREATE UNIQUE INDEX t_a",
    "ALTER TABLE public.t OWNER TO alice",
    "ALTER TABLE public.t CLUSTER ON t_a",
    "ALTER TABLE public.t REPLICA IDENTITY USING INDEX t_a",
  ]);
});

test("a changed table lowers each property to its action, and a removed one to the default", () => {
  const before = `CREATE EXTENSION unlisted_ext;
     CREATE UNLOGGED TABLE t (a integer) USING columnar WITH (fillfactor = 70, toast.autovacuum_enabled = false) TABLESPACE fast;
     ALTER TABLE t OWNER TO alice`;
  assert.deepEqual(
    propertyStatements("CREATE EXTENSION unlisted_ext; CREATE TABLE t (a integer)", before),
    [
      "ALTER TABLE public.t SET UNLOGGED;",
      "ALTER TABLE public.t SET ACCESS METHOD columnar;",
      "ALTER TABLE public.t SET (fillfactor = 70, toast.autovacuum_enabled = false);",
      "ALTER TABLE public.t SET TABLESPACE fast;",
      "ALTER TABLE public.t OWNER TO alice;",
    ],
  );
  assert.deepEqual(
    propertyStatements(before, "CREATE EXTENSION unlisted_ext; CREATE TABLE t (a integer)"),
    [
      "ALTER TABLE public.t SET LOGGED;",
      "ALTER TABLE public.t SET ACCESS METHOD DEFAULT;",
      "ALTER TABLE public.t RESET (fillfactor, toast.autovacuum_enabled);",
      "ALTER TABLE public.t SET TABLESPACE pg_default;",
      "ALTER TABLE public.t OWNER TO CURRENT_USER;",
    ],
  );
});

test("parameters added and removed together are one SET and one RESET", () => {
  assert.deepEqual(
    propertyStatements(
      "CREATE TABLE t (a integer) WITH (fillfactor = 70, autovacuum_enabled = false)",
      "CREATE TABLE t (a integer) WITH (fillfactor = 80, toast_tuple_target = 4096)",
    ),
    [
      "ALTER TABLE public.t SET (fillfactor = 80, toast_tuple_target = 4096);",
      "ALTER TABLE public.t RESET (autovacuum_enabled);",
    ],
  );
});

test("a foreign key from a table that becomes logged waits for the table it references", () => {
  const unlogged = `CREATE UNLOGGED TABLE p (id integer PRIMARY KEY);
     CREATE UNLOGGED TABLE c (id integer PRIMARY KEY, p integer REFERENCES p)`;
  const logged = `CREATE TABLE p (id integer PRIMARY KEY);
     CREATE TABLE c (id integer PRIMARY KEY, p integer REFERENCES p)`;
  assert.deepEqual(propertyStatements(unlogged, logged), [
    "ALTER TABLE public.p SET LOGGED;",
    "ALTER TABLE public.c SET LOGGED;",
  ]);
  assert.deepEqual(propertyStatements(logged, unlogged), [
    "ALTER TABLE public.c SET UNLOGGED;",
    "ALTER TABLE public.p SET UNLOGGED;",
  ]);
});

test("an index rebuilt under its name is followed by the properties that name it, options unchanged", () => {
  const before = `CREATE TABLE t (a int NOT NULL, b int NOT NULL);
     CREATE UNIQUE INDEX t_k ON t (a);
     CREATE INDEX t_c ON t (a);
     ALTER TABLE t REPLICA IDENTITY USING INDEX t_k;
     ALTER TABLE t CLUSTER ON t_c`;
  const after = before.replaceAll("(a)", "(b)");
  const text = sqlOf(before, after);
  assertOrder(text, [
    "CREATE UNIQUE INDEX t_k",
    "CREATE INDEX t_c",
    "ALTER TABLE public.t REPLICA IDENTITY USING INDEX t_k",
    "ALTER TABLE public.t CLUSTER ON t_c",
  ]);
});

test("an unchanged replica identity index is not written again when another property changes", () => {
  const before = `CREATE TABLE t (a int NOT NULL, b int NOT NULL) WITH (fillfactor = 70);
     CREATE UNIQUE INDEX t_k ON t (a);
     ALTER TABLE t REPLICA IDENTITY USING INDEX t_k`;
  const after = before.replace("fillfactor = 70", "fillfactor = 80");
  assert.deepEqual(propertyStatements(before, after), [
    "ALTER TABLE public.t SET (fillfactor = 80);",
  ]);
});

test("an unknown table option is refused with its key", () => {
  const before = modelOf("CREATE TABLE t (a integer)");
  const after = {
    ...before,
    tables: before.tables.map((table) => ({ ...table, options: { "postgresql:engine": "x" } })),
  };
  const result = lower(upMigration(before, after), before, after);
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map((item) => item.code),
    ["UnsupportedTableOption"],
  );
  assert.match(result.failure.diagnostics[0]!.message, /option postgresql:engine, which a /);
});

test("a new column writes storage and compression inline and the rest as ALTER COLUMN", () => {
  assert.deepEqual(
    propertyStatements(
      "CREATE TABLE t (a integer)",
      `CREATE TABLE t (a integer, b text STORAGE EXTERNAL COMPRESSION pglz, c integer);
       ALTER TABLE t ALTER b SET STATISTICS 500;
       ALTER TABLE t ALTER c SET (n_distinct = 5)`,
    ),
    [
      "ALTER TABLE public.t ADD COLUMN b TEXT STORAGE EXTERNAL COMPRESSION pglz;",
      "ALTER TABLE public.t ADD COLUMN c INTEGER;",
      "ALTER TABLE public.t ALTER COLUMN b SET STATISTICS 500;",
      "ALTER TABLE public.t ALTER COLUMN c SET (n_distinct = 5);",
    ],
  );
  const created = propertyStatements(
    "",
    "CREATE TABLE t (b text STORAGE MAIN); ALTER TABLE t ALTER b SET STATISTICS 7",
  );
  assert.match(created[0]!, /b TEXT STORAGE MAIN/);
  assert.equal(created[1], "ALTER TABLE public.t ALTER COLUMN b SET STATISTICS 7;");
});

test("changed column properties are ALTER COLUMN actions, DEFAULT when removed", () => {
  const set = `CREATE TABLE t (a text STORAGE EXTERNAL COMPRESSION pglz);
     ALTER TABLE t ALTER a SET STATISTICS 100;
     ALTER TABLE t ALTER a SET (n_distinct = 5)`;
  const none = "CREATE TABLE t (a text)";
  assert.deepEqual(propertyStatements(none, set), [
    "ALTER TABLE public.t ALTER COLUMN a SET STORAGE EXTERNAL;",
    "ALTER TABLE public.t ALTER COLUMN a SET COMPRESSION pglz;",
    "ALTER TABLE public.t ALTER COLUMN a SET STATISTICS 100;",
    "ALTER TABLE public.t ALTER COLUMN a SET (n_distinct = 5);",
  ]);
  assert.deepEqual(propertyStatements(set, none), [
    "ALTER TABLE public.t ALTER COLUMN a SET STORAGE DEFAULT;",
    "ALTER TABLE public.t ALTER COLUMN a SET COMPRESSION DEFAULT;",
    "ALTER TABLE public.t ALTER COLUMN a SET STATISTICS DEFAULT;",
    "ALTER TABLE public.t ALTER COLUMN a RESET (n_distinct);",
  ]);
  assert.deepEqual(
    propertyStatements(
      set,
      `CREATE TABLE t (a text STORAGE MAIN COMPRESSION pglz);
       ALTER TABLE t ALTER a SET STATISTICS 100;
       ALTER TABLE t ALTER a SET (n_distinct_inherited = 6)`,
    ),
    [
      "ALTER TABLE public.t ALTER COLUMN a SET STORAGE MAIN;",
      "ALTER TABLE public.t ALTER COLUMN a SET (n_distinct_inherited = 6);",
      "ALTER TABLE public.t ALTER COLUMN a RESET (n_distinct);",
    ],
  );
});

test("a retype writes the storage and compression again, but not the statistics", () => {
  const lines = propertyStatements(
    `CREATE TABLE t (a varchar(40) STORAGE EXTERNAL COMPRESSION pglz, b varchar(9) STORAGE MAIN);
     ALTER TABLE t ALTER a SET STATISTICS 100`,
    `CREATE TABLE t (a text STORAGE EXTERNAL COMPRESSION pglz, b text);
     ALTER TABLE t ALTER a SET STATISTICS 100`,
  );
  assert.deepEqual(lines.slice(2), [
    "ALTER TABLE public.t ALTER COLUMN a SET STORAGE EXTERNAL;",
    "ALTER TABLE public.t ALTER COLUMN a SET COMPRESSION pglz;",
  ]);
  assert.match(lines[0]!, /ALTER COLUMN a TYPE TEXT/);
});

test("a column copied by a down's tail re-creation keeps its storage and compression", () => {
  const withC = modelOf(
    `CREATE TABLE t (a integer, c integer, b text STORAGE EXTERNAL COMPRESSION pglz);
     ALTER TABLE t ALTER b SET (n_distinct = 3)`,
  );
  const without = modelOf(
    `CREATE TABLE t (a integer, b text STORAGE EXTERNAL COMPRESSION pglz);
     ALTER TABLE t ALTER b SET (n_distinct = 3)`,
  );
  const down = downMigration(upMigration(withC, without, { "public.t.c": { action: "migrate" } }));
  assert.ok(typeof down !== "string", String(down));
  const text = Effect.runSync(script(down, without, withC));
  assert.match(text, /ADD COLUMN b TEXT STORAGE EXTERNAL COMPRESSION pglz/);
  assert.match(text, /-- Contract\nALTER TABLE public.t ALTER COLUMN b SET \(n_distinct = 3\);/);
});

// ADR 0056 Decision 2.4: changed index properties are written with `ALTER INDEX`, never a rebuild.

test("a change besides the index properties still rebuilds the index", () => {
  const text = sqlOf(
    `CREATE TABLE t (a integer, b integer); CREATE INDEX i ON t (a) WITH (fillfactor = 70)`,
    `CREATE TABLE t (a integer, b integer); CREATE INDEX i ON t (b) WITH (fillfactor = 90)`,
  );
  assert.match(text, /DROP INDEX public.i;/);
  assert.match(text, /CREATE INDEX i ON public.t \(b\) WITH \(fillfactor = '90'\);/);
  assert.doesNotMatch(text, /ALTER INDEX/);
});

test("the statistics and dependencies of a new table's indexes and keys follow them", () => {
  const text = sqlOf(
    `CREATE EXTENSION pg_trgm`,
    `CREATE EXTENSION pg_trgm;
     CREATE TABLE t (a integer, b text, CONSTRAINT t_a_key UNIQUE (a));
     CREATE INDEX i ON t (a, lower(b));
     ALTER INDEX i ALTER COLUMN 2 SET STATISTICS 90;
     ALTER INDEX i DEPENDS ON EXTENSION pg_trgm;
     ALTER INDEX t_a_key DEPENDS ON EXTENSION pg_trgm`,
  );
  assertOrder(text, [
    "CREATE INDEX i ",
    "ALTER INDEX public.i ALTER COLUMN 2 SET STATISTICS 90",
    "ALTER INDEX public.i DEPENDS ON EXTENSION pg_trgm",
  ]);
  assert.match(text, /ALTER INDEX public.t_a_key DEPENDS ON EXTENSION pg_trgm;/);
});

test("a dependency is removed before its extension is dropped", () => {
  const text = sqlOf(
    `CREATE EXTENSION pg_trgm; CREATE TABLE t (a text); CREATE INDEX i ON t (a);
     ALTER INDEX i DEPENDS ON EXTENSION pg_trgm`,
    `CREATE TABLE t (a text); CREATE INDEX i ON t (a)`,
  );
  assertOrder(text, ["ALTER INDEX public.i NO DEPENDS ON EXTENSION pg_trgm", "DROP EXTENSION"]);
});

test("a rebuilt index gets its statistics and dependencies again", () => {
  const text = sqlOf(
    `CREATE EXTENSION pg_trgm; CREATE TABLE t (a text, b text); CREATE INDEX i ON t (lower(a))`,
    `CREATE EXTENSION pg_trgm; CREATE TABLE t (a text, b text); CREATE INDEX i ON t (lower(b));
     ALTER INDEX i ALTER COLUMN 1 SET STATISTICS 70; ALTER INDEX i DEPENDS ON EXTENSION pg_trgm`,
  );
  assertOrder(text, [
    "DROP INDEX public.i",
    "CREATE INDEX i ",
    "ALTER INDEX public.i ALTER COLUMN 1 SET STATISTICS 70",
    "ALTER INDEX public.i DEPENDS ON EXTENSION pg_trgm",
  ]);
});

const retypeSetup = (type: string, statistics: number, extra = "") =>
  `CREATE EXTENSION pg_trgm; CREATE TABLE t (a ${type}, b text${extra});
   CREATE INDEX i ON t (a, lower(b)); ALTER INDEX i ALTER COLUMN 2 SET STATISTICS ${statistics};
   ALTER INDEX i DEPENDS ON EXTENSION pg_trgm;`;

test("a retype writes the statistics and dependencies of the rebuilt index again, once", () => {
  const text = sqlOf(retypeSetup("integer", 90), retypeSetup("bigint", 90));
  assertOrder(text, [
    "ALTER TABLE public.t ALTER COLUMN a TYPE BIGINT",
    "ALTER INDEX public.i ALTER COLUMN 2 SET STATISTICS 90",
    "ALTER INDEX public.i DEPENDS ON EXTENSION pg_trgm",
  ]);
  assert.equal(text.split("SET STATISTICS").length, 2);
  assert.equal(text.split("DEPENDS ON EXTENSION").length, 2);
});

test("a retype and a changed statistics target write one SET STATISTICS", () => {
  const text = sqlOf(retypeSetup("integer", 90), retypeSetup("bigint", 120));
  assert.equal(text.split("SET STATISTICS 120").length, 2);
  assert.equal(text.split("SET STATISTICS").length, 2);
  assert.equal(text.split("DEPENDS ON EXTENSION").length, 2);
});

test("a retype writes the dependency of a kept key again", () => {
  const key = (type: string) =>
    `CREATE EXTENSION pg_trgm; CREATE TABLE t (a ${type}, CONSTRAINT t_a_key UNIQUE (a));
     ALTER INDEX t_a_key DEPENDS ON EXTENSION pg_trgm`;
  const text = sqlOf(key("integer"), key("bigint"));
  assertOrder(text, [
    "ALTER TABLE public.t ALTER COLUMN a TYPE BIGINT",
    "ALTER INDEX public.t_a_key DEPENDS ON EXTENSION pg_trgm",
  ]);
});

test("a retype of a column the index does not use writes no ALTER INDEX", () => {
  const text = sqlOf(
    retypeSetup("integer", 90, ", c integer"),
    retypeSetup("integer", 90, ", c bigint"),
  );
  assert.match(text, /ALTER COLUMN c TYPE BIGINT/);
  assert.doesNotMatch(text, /ALTER INDEX/);
});

test("a changed tablespace of an index or a key is SET TABLESPACE, and removing it is pg_default", () => {
  const text = sqlOf(
    `CREATE TABLE t (a integer, CONSTRAINT t_a_key UNIQUE (a) USING INDEX TABLESPACE ts1);
     CREATE INDEX i ON t (a) TABLESPACE ts1`,
    `CREATE TABLE t (a integer, CONSTRAINT t_a_key UNIQUE (a) USING INDEX TABLESPACE ts2);
     CREATE INDEX i ON t (a)`,
  );
  assert.deepEqual(statements(text), [
    "ALTER INDEX public.t_a_key SET TABLESPACE ts2;",
    "ALTER INDEX public.i SET TABLESPACE pg_default;",
  ]);
});

test("validity, enforcement, deferrability and NO INHERIT change in place; a valid constraint becomes not valid by drop and add", () => {
  const parent = "CREATE TABLE p (id integer PRIMARY KEY); ";
  const child = "CREATE TABLE c (a integer, n integer); ";
  const fk = (clause: string) =>
    `ALTER TABLE c ADD CONSTRAINT c_a_fkey FOREIGN KEY (a) REFERENCES p (id) ${clause};`;
  assert.deepEqual(statements(sqlOf(parent + child + fk("NOT VALID"), parent + child + fk(""))), [
    "ALTER TABLE public.c VALIDATE CONSTRAINT c_a_fkey;",
  ]);
  assert.deepEqual(statements(sqlOf(parent + child + fk(""), parent + child + fk("NOT VALID"))), [
    "ALTER TABLE public.c DROP CONSTRAINT c_a_fkey;",
    "ALTER TABLE public.c ADD CONSTRAINT c_a_fkey FOREIGN KEY (a) REFERENCES public.p (id) NOT VALID;",
  ]);
  assert.deepEqual(
    statements(sqlOf(parent + child + fk("NOT ENFORCED"), parent + child + fk("DEFERRABLE"))),
    ["ALTER TABLE public.c ALTER CONSTRAINT c_a_fkey DEFERRABLE INITIALLY IMMEDIATE ENFORCED;"],
  );
  // A CHECK cannot change its enforcement in place.
  const check = (clause: string) =>
    `ALTER TABLE c ADD CONSTRAINT c_n_check CHECK (n > 0) ${clause};`;
  assert.deepEqual(
    statements(sqlOf(parent + child + check("NOT ENFORCED"), parent + child + check(""))),
    [
      "ALTER TABLE public.c DROP CONSTRAINT c_n_check;",
      "ALTER TABLE public.c ADD CONSTRAINT c_n_check CHECK (n > 0);",
    ],
  );
});

test("an added NOT NULL with NOT VALID or NO INHERIT is ADD CONSTRAINT and warns only when it is validated", () => {
  const before = "CREATE TABLE t (id integer, b integer);";
  const notValid = `${before} ALTER TABLE t ADD CONSTRAINT t_b_not_null NOT NULL b NOT VALID;`;
  const kept = sqlOf(before, notValid);
  assert.deepEqual(statements(kept), ["ALTER TABLE public.t ADD NOT NULL b NOT VALID;"]);
  assert.doesNotMatch(kept, /WARNING/);
  const plain = sqlOf(before, "CREATE TABLE t (id integer, b integer NOT NULL);");
  assert.deepEqual(statements(plain), ["ALTER TABLE public.t ALTER COLUMN b SET NOT NULL;"]);
  assert.match(plain, /WARNING/);
  assert.deepEqual(
    statements(sqlOf(before, "CREATE TABLE t (id integer, b integer NOT NULL NO INHERIT);")),
    ["ALTER TABLE public.t ADD NOT NULL b NO INHERIT;"],
  );
  assert.deepEqual(
    statements(
      sqlOf(
        "CREATE TABLE t (id integer);",
        "CREATE TABLE t (id integer, c integer); ALTER TABLE t ADD CONSTRAINT t_c_not_null NOT NULL c NOT VALID;",
      ),
    ),
    [
      "ALTER TABLE public.t ADD COLUMN c INTEGER;",
      "ALTER TABLE public.t ADD NOT NULL c NOT VALID;",
    ],
  );
});

test("sequences: an unlogged created sequence is CREATE SEQUENCE then SET UNLOGGED", () => {
  assert.deepEqual(statements(sqlOf("", "CREATE SEQUENCE s; ALTER SEQUENCE s SET UNLOGGED")), [
    "CREATE SEQUENCE public.s AS BIGINT;",
    "ALTER SEQUENCE public.s SET UNLOGGED;",
  ]);
});

test("sequences: a standalone sequence changes persistence in place, up and down", () => {
  const [logged, unlogged] = [
    "CREATE SEQUENCE s",
    "CREATE SEQUENCE s; ALTER SEQUENCE s SET UNLOGGED",
  ];
  assert.deepEqual(statements(sqlOf(logged, unlogged)), ["ALTER SEQUENCE public.s SET UNLOGGED;"]);
  assert.deepEqual(statements(sqlOf(unlogged, logged)), ["ALTER SEQUENCE public.s SET LOGGED;"]);
});

test("sequences: a sequence that moves schema keeps its persistence as drop and create", () => {
  const schemas = "CREATE SCHEMA a; CREATE SCHEMA b;";
  const [beforeSql, afterSql] = [
    `${schemas} CREATE SEQUENCE a.s`,
    `${schemas} CREATE SEQUENCE b.s; ALTER SEQUENCE b.s SET UNLOGGED`,
  ];
  assert.deepEqual(statements(sqlOf(beforeSql, afterSql)), [
    "DROP SEQUENCE a.s RESTRICT;",
    "CREATE SEQUENCE b.s AS BIGINT;",
    "ALTER SEQUENCE b.s SET UNLOGGED;",
  ]);
  assert.ok(planOf(beforeSql, afterSql).warnings.some((item) => item.code === "SequenceDataLoss"));
});

test("identity: a persistence the table statement gives is not written again", () => {
  const identity = (table: string, option = "") =>
    `${table} t (id integer GENERATED ALWAYS AS IDENTITY${option})`;
  // The table becomes unlogged and takes its identity along: nothing more to write.
  assert.deepEqual(statements(sqlOf(identity("CREATE TABLE"), identity("CREATE UNLOGGED TABLE"))), [
    "ALTER TABLE public.t SET UNLOGGED;",
  ]);
  // The identity stays logged while its table becomes unlogged.
  assert.deepEqual(
    statements(sqlOf(identity("CREATE TABLE"), identity("CREATE UNLOGGED TABLE", " (LOGGED)"))),
    ["ALTER TABLE public.t SET UNLOGGED;", "ALTER SEQUENCE public.t_id_seq SET LOGGED;"],
  );
  // An identity changes in place; the table is untouched.
  assert.deepEqual(
    statements(sqlOf(identity("CREATE TABLE"), identity("CREATE TABLE", " (UNLOGGED)"))),
    ["ALTER SEQUENCE public.t_id_seq SET UNLOGGED;"],
  );
  assert.deepEqual(
    statements(sqlOf(identity("CREATE TABLE", " (UNLOGGED)"), identity("CREATE TABLE"))),
    ["ALTER SEQUENCE public.t_id_seq SET LOGGED;"],
  );
  // A table that becomes logged with an identity that stays unlogged.
  assert.deepEqual(
    statements(sqlOf(identity("CREATE UNLOGGED TABLE"), identity("CREATE TABLE", " (UNLOGGED)"))),
    ["ALTER TABLE public.t SET LOGGED;", "ALTER SEQUENCE public.t_id_seq SET UNLOGGED;"],
  );
});

test("identity: an added identity writes its persistence in its options", () => {
  assert.deepEqual(
    statements(
      sqlOf(
        "CREATE TABLE t (a integer)",
        "CREATE TABLE t (a integer, id integer GENERATED ALWAYS AS IDENTITY (UNLOGGED))",
      ),
    ),
    [
      "ALTER TABLE public.t ADD COLUMN id INTEGER GENERATED ALWAYS AS IDENTITY (UNLOGGED) CONSTRAINT t_id_not_null NOT NULL;",
    ],
  );
  // The column is added before the table changes, so its sequence follows the table afterwards.
  assert.deepEqual(
    statements(
      sqlOf(
        "CREATE TABLE t (a integer)",
        "CREATE UNLOGGED TABLE t (a integer, id integer GENERATED ALWAYS AS IDENTITY (LOGGED))",
      ),
    ),
    [
      "ALTER TABLE public.t ADD COLUMN id INTEGER GENERATED ALWAYS AS IDENTITY (LOGGED) CONSTRAINT t_id_not_null NOT NULL;",
      "ALTER TABLE public.t SET UNLOGGED;",
      "ALTER SEQUENCE public.t_id_seq SET LOGGED;",
    ],
  );
});

test("sequences: a serial column follows its table's persistence", () => {
  const serial = (table: string) => `${table} t (id serial)`;
  assert.deepEqual(statements(sqlOf(serial("CREATE TABLE"), serial("CREATE UNLOGGED TABLE"))), [
    "ALTER TABLE public.t SET UNLOGGED;",
  ]);
  // The sequence stays unlogged when its table becomes logged.
  assert.deepEqual(
    statements(
      sqlOf(
        serial("CREATE UNLOGGED TABLE"),
        `${serial("CREATE TABLE")}; ALTER SEQUENCE t_id_seq SET UNLOGGED`,
      ),
    ),
    ["ALTER TABLE public.t SET LOGGED;", "ALTER SEQUENCE public.t_id_seq SET UNLOGGED;"],
  );
});

// ---------------------------------------------------------------------------
// Inheritance (ADR 0056 Decisions 6.5 and 6.7).

const refusalsOf = (beforeSql: string, afterSql: string) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const result = lower(upMigration(before, after), before, after);
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  return result.failure.diagnostics;
};

test("an inherited change is written on the parent only, a child's own additions first", () => {
  const before = "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p)";
  // The parent's new column reaches the child: one statement.
  assert.deepEqual(
    statements(
      sqlOf(before, "CREATE TABLE p (a integer, x integer); CREATE TABLE c () INHERITS (p)"),
    ),
    ["ALTER TABLE public.p ADD COLUMN x INTEGER;"],
  );
  // A child that declares the column too adds it before the parent does, so that PostgreSQL merges.
  assert.deepEqual(
    statements(
      sqlOf(
        before,
        "CREATE TABLE p (a integer, x integer); CREATE TABLE c (x integer) INHERITS (p)",
      ),
    ),
    ["ALTER TABLE public.c ADD COLUMN x INTEGER;", "ALTER TABLE public.p ADD COLUMN x INTEGER;"],
  );
});

test("a created child is written after its parent, up and down", () => {
  const schema = "CREATE TABLE c (a integer); CREATE TABLE p (a integer); ALTER TABLE c INHERIT p";
  const text = sqlOf("", schema);
  assert.ok(text.indexOf("CREATE TABLE public.p") < text.indexOf("CREATE TABLE public.c"), text);
  assert.match(text, /CREATE TABLE public\.c \([\s\S]*\) INHERITS \(public\.p\);/);
  // The down of dropping the whole schema re-creates it, so it goes through the same lowering.
  const drop = upMigration(modelOf(schema), modelOf(""), {
    "public.c": { action: "migrate" },
    "public.p": { action: "migrate" },
  });
  const down = downMigration(drop);
  assert.ok(typeof down !== "string", String(down));
  const downText = Effect.runSync(script(down, modelOf(""), modelOf(schema)));
  assert.ok(
    downText.indexOf("CREATE TABLE public.p") < downText.indexOf("CREATE TABLE public.c"),
    downText,
  );
});

test("NO INHERIT and INHERIT start at the first parent that differs, the child's columns first", () => {
  const parents =
    "CREATE TABLE p (a integer); CREATE TABLE q (a integer); CREATE TABLE r (a integer);";
  const child = (list: string) => `${parents} CREATE TABLE c (a integer) INHERITS (${list})`;
  assert.deepEqual(statements(sqlOf(child("p, q"), child("p, r"))), [
    "ALTER TABLE public.c NO INHERIT public.q;",
    "ALTER TABLE public.c INHERIT public.r;",
  ]);
  assert.deepEqual(statements(sqlOf(child("p, q"), child("q, p"))), [
    "ALTER TABLE public.c NO INHERIT public.p;",
    "ALTER TABLE public.c NO INHERIT public.q;",
    "ALTER TABLE public.c INHERIT public.q;",
    "ALTER TABLE public.c INHERIT public.p;",
  ]);
  assert.deepEqual(
    statements(
      sqlOf(
        "CREATE TABLE p (a integer, b integer); CREATE TABLE c (a integer)",
        "CREATE TABLE p (a integer, b integer); CREATE TABLE c (a integer, b integer) INHERITS (p)",
      ),
    ),
    ["ALTER TABLE public.c ADD COLUMN b INTEGER;", "ALTER TABLE public.c INHERIT public.p;"],
  );
});

test("marks that NO INHERIT and INHERIT cannot reach are refused with the table, the column and the property", () => {
  const table = { name: "c", schema: "public" };
  // A local column never becomes inherited only again.
  const local = refusalsOf(
    "CREATE TABLE p (a integer); CREATE TABLE c (a integer) INHERITS (p)",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p)",
  );
  assert.deepEqual(
    local.map(({ code, column, table }) => ({ code, column, table })),
    [{ code: "UnsupportedTableOption", column: "a", table }],
  );
  assert.match(
    local[0]!.message,
    /Table public\.c: column a is inherited only .*\(property local\)/,
  );
  // A column that INHERIT needs is added local, so the target cannot mark it inherited only.
  const required = refusalsOf(
    "CREATE TABLE p (a integer); CREATE TABLE c (a integer)",
    "CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p)",
  );
  assert.deepEqual(
    required.map(({ code, column }) => [code, column]),
    [["UnsupportedTableOption", "a"]],
  );
  // A constraint is named too.
  const check = refusalsOf(
    "CREATE TABLE p (a integer, CONSTRAINT ok CHECK (a > 0)); CREATE TABLE c (a integer, CONSTRAINT ok CHECK (a > 0)) INHERITS (p)",
    "CREATE TABLE p (a integer, CONSTRAINT ok CHECK (a > 0)); CREATE TABLE c (a integer) INHERITS (p)",
  );
  assert.ok(
    check.some(
      ({ code, message }) =>
        code === "UnsupportedTableOption" && message.includes("check constraint ok"),
    ),
  );
});

test("a parent's column added before the child's own columns is refused as a position", () => {
  const diagnostics = refusalsOf(
    "CREATE TABLE p (a integer); CREATE TABLE c (z integer) INHERITS (p)",
    "CREATE TABLE p (a integer, x integer); CREATE TABLE c (z integer) INHERITS (p)",
  );
  assert.deepEqual(
    diagnostics.map(({ code }) => code),
    ["UnsupportedColumnPosition"],
  );
});

// ---------------------------------------------------------------------------
// Schemas and sequences (PGO-03-6, ADR 0061 Decisions 2.3, 2.5 and 6.2).

test("schemas: a new schema is created, then given its owner; a changed owner is OWNER TO", () => {
  assert.deepEqual(statements(sqlOf("", "CREATE SCHEMA s; ALTER SCHEMA s OWNER TO pg_monitor")), [
    "CREATE SCHEMA s;",
    "ALTER SCHEMA s OWNER TO pg_monitor;",
  ]);
  const owned = "CREATE SCHEMA s; ALTER SCHEMA s OWNER TO pg_monitor";
  assert.deepEqual(statements(sqlOf("CREATE SCHEMA s", owned)), [
    "ALTER SCHEMA s OWNER TO pg_monitor;",
  ]);
  assert.deepEqual(
    statements(sqlOf(owned, "CREATE SCHEMA s; ALTER SCHEMA s OWNER TO pg_read_all_data")),
    ["ALTER SCHEMA s OWNER TO pg_read_all_data;"],
  );
  assert.deepEqual(statements(sqlOf(owned, "CREATE SCHEMA s")), [
    "ALTER SCHEMA s OWNER TO CURRENT_USER;",
  ]);
  assert.deepEqual(statements(sqlOf("", "ALTER SCHEMA public OWNER TO pg_monitor")), [
    "ALTER SCHEMA public OWNER TO pg_monitor;",
  ]);
});

test("sequences: a created sequence is owned after its creation and persistence; an owner changes in place", () => {
  assert.deepEqual(
    statements(
      sqlOf(
        "",
        "CREATE SEQUENCE s; ALTER SEQUENCE s SET UNLOGGED; ALTER SEQUENCE s OWNER TO pg_monitor",
      ),
    ),
    [
      "CREATE SEQUENCE public.s AS BIGINT;",
      "ALTER SEQUENCE public.s SET UNLOGGED;",
      "ALTER SEQUENCE public.s OWNER TO pg_monitor;",
    ],
  );
  const owned = "CREATE SEQUENCE s; ALTER SEQUENCE s OWNER TO pg_monitor";
  assert.deepEqual(statements(sqlOf("CREATE SEQUENCE s", owned)), [
    "ALTER SEQUENCE public.s OWNER TO pg_monitor;",
  ]);
  assert.deepEqual(statements(sqlOf(owned, "CREATE SEQUENCE s")), [
    "ALTER SEQUENCE public.s OWNER TO CURRENT_USER;",
  ]);
});

test("schemas: a schema whose tables are all answered rename is ALTER SCHEMA RENAME", () => {
  const before =
    "CREATE SCHEMA a; CREATE TABLE a.t (id serial PRIMARY KEY); CREATE VIEW a.v AS SELECT id FROM a.t";
  const after =
    "CREATE SCHEMA b; CREATE TABLE b.t (id serial PRIMARY KEY); CREATE VIEW b.v AS SELECT id FROM b.t";
  const { sql } = resolvedCase(before, after, { "a.t": { action: "rename", target: "b.t" } });
  assert.deepEqual(statements(sql), ["ALTER SCHEMA a RENAME TO b;"]);
  // The owner and the comment are compared as usual.
  const owned = resolvedCase(
    before,
    `${after}; ALTER SCHEMA b OWNER TO pg_monitor; COMMENT ON SCHEMA b IS 'x'`,
    { "a.t": { action: "rename", target: "b.t" } },
  );
  assert.deepEqual(statements(owned.sql), [
    "ALTER SCHEMA a RENAME TO b;",
    "ALTER SCHEMA b OWNER TO pg_monitor;",
    "COMMENT ON SCHEMA b IS 'x';",
  ]);
});

test("schemas: a rename that fails a condition keeps today's lowering", () => {
  const before = "CREATE SCHEMA a; CREATE TABLE a.t (id integer PRIMARY KEY)";
  // (ii) The table is not answered rename: it is dropped and created.
  assert.ok(
    !statements(sqlOf(before, "CREATE SCHEMA b; CREATE TABLE b.t (id integer PRIMARY KEY)")).some(
      (item) => item.startsWith("ALTER SCHEMA"),
    ),
  );
  // (ii) The table is renamed to another name.
  const renamed = resolvedCase(
    before,
    "CREATE SCHEMA b; CREATE TABLE b.u (id integer PRIMARY KEY)",
    {
      "a.t": { action: "rename", target: "b.u" },
    },
  );
  assert.ok(!statements(renamed.sql).some((item) => item.startsWith("ALTER SCHEMA")));
  assert.ok(statements(renamed.sql).includes("ALTER TABLE a.t SET SCHEMA b;"));
  // (iii) A view of the schema changes its definition.
  const changed = resolvedCase(
    `${before}; CREATE VIEW a.v AS SELECT id FROM a.t`,
    "CREATE SCHEMA b; CREATE TABLE b.t (id integer PRIMARY KEY); CREATE VIEW b.v AS SELECT id + 1 AS id FROM b.t",
    { "a.t": { action: "rename", target: "b.t" } },
  );
  assert.ok(!statements(changed.sql).some((item) => item.startsWith("ALTER SCHEMA")));
  // (i) Two schemas are removed.
  assert.ok(
    !statements(
      sqlOf(
        "CREATE SCHEMA a; CREATE SCHEMA c; CREATE SEQUENCE a.s",
        "CREATE SCHEMA b; CREATE SEQUENCE b.s",
      ),
    ).some((item) => item.startsWith("ALTER SCHEMA")),
  );
});

test("schemas: a sequence moved to another schema is dropped and created, or follows its table", () => {
  const moved = resolvedCase(
    "CREATE SCHEMA a; CREATE SCHEMA b; CREATE TABLE a.t (id serial PRIMARY KEY)",
    "CREATE SCHEMA a; CREATE SCHEMA b; CREATE TABLE b.t (id serial PRIMARY KEY)",
    { "a.t": { action: "rename", target: "b.t" } },
  );
  // The owned sequence follows the table's SET SCHEMA: no statement of its own.
  assert.deepEqual(statements(moved.sql), ["ALTER TABLE a.t SET SCHEMA b;"]);
});

test("a target without public is refused with the history table's reason", () => {
  const before = modelOf("");
  const after = {
    ...before,
    namespaces: (before.namespaces ?? []).filter((item) => item.name !== "public"),
  };
  const result = lower(upMigration(before, after), before, after);
  assert.ok(Result.isFailure(result));
  assert.ok(
    result.failure.message.includes(
      "Namespace public holds the migration history table and cannot be dropped; keep public in the schema",
    ),
    result.failure.message,
  );
});

test("canonical: schemas and sequences keep their owner, but owned sequences and public's default", () => {
  const model = modelOf(
    `CREATE SCHEMA s AUTHORIZATION pg_monitor; CREATE SEQUENCE s.q; ALTER SEQUENCE s.q SET UNLOGGED;
     ALTER SEQUENCE s.q OWNER TO pg_monitor; ALTER SCHEMA public OWNER TO pg_database_owner;
     CREATE TABLE t (id serial); ALTER TABLE t OWNER TO pg_monitor`,
  );
  const canonical = Effect.runSync(canonicalDatabaseSchema(model));
  const namespace = (name: string) => canonical.namespaces?.find((item) => item.name === name);
  assert.deepEqual(namespace("s")?.options, { "postgresql:owner": "pg_monitor" });
  assert.deepEqual(namespace("public")?.options, { "postgresql:predefined": true });
  const sequence = (name: string) => canonical.sequences?.find((item) => item.name === name);
  assert.equal(sequence("q")?.definition["unlogged"], true);
  assert.equal(sequence("q")?.definition["postgresql:owner"], "pg_monitor");
  assert.equal(sequence("t_id_seq")?.definition["postgresql:owner"], undefined);
});

const itemTable = "CREATE TABLE item (id integer PRIMARY KEY, name text, price integer);";

test("views: option and default changes are made in place, never by a drop (ADR 0061 Decision 3)", () => {
  const sql = sqlOf(
    `${itemTable} CREATE VIEW v WITH (security_barrier = true) AS SELECT id, name FROM item;
     ALTER VIEW v ALTER COLUMN name SET DEFAULT 'a'; CREATE VIEW w AS SELECT id FROM v`,
    `${itemTable} CREATE VIEW v WITH (security_invoker = true) AS SELECT id, name FROM item;
     ALTER VIEW v ALTER COLUMN id SET DEFAULT 0; CREATE VIEW w AS SELECT id FROM v`,
  );
  assert.deepEqual(statements(sql), [
    "ALTER VIEW public.v SET (security_invoker = true);",
    "ALTER VIEW public.v RESET (security_barrier);",
    "ALTER VIEW public.v ALTER id SET DEFAULT 0;",
    "ALTER VIEW public.v ALTER name DROP DEFAULT;",
  ]);
});

test("views: a query that keeps the columns and appends some is replaced, its readers kept", () => {
  const sql = sqlOf(
    `${itemTable} CREATE VIEW v AS SELECT id FROM item; CREATE VIEW w AS SELECT id FROM v`,
    `${itemTable} CREATE VIEW v AS SELECT id, name FROM item; CREATE VIEW w AS SELECT id FROM v`,
  );
  assert.deepEqual(statements(sql), [
    "CREATE OR REPLACE VIEW public.v AS SELECT id, name FROM public.item;",
  ]);
});

test("views: a kept column the typer cannot type means drop and create, in both directions", () => {
  // Replay refuses an untyped view column, so the model is edited: the cast of the first column
  // of a replayed view is rewritten from text to regclass.
  const typed = modelOf(`${itemTable} CREATE VIEW v AS SELECT id, name FROM item`);
  const cast = modelOf(
    `${itemTable} CREATE VIEW v AS SELECT 'public.item'::text AS id, name FROM item`,
  );
  const untyped = structuredClone(cast);
  const viewOf = (model: DatabaseSchema) => {
    const view = model.views?.[0];
    assert.ok(view);
    return view;
  };
  const column = (viewOf(untyped).query as any).body.columns[0].expression;
  assert.equal(column.type.name, "text");
  column.type.name = "regclass";
  assert.equal(
    queryResultTypes(viewOf(untyped).query as unknown as Query, untyped)?.[0]?.type,
    "untyped",
  );
  const directions: readonly (readonly [DatabaseSchema, DatabaseSchema])[] = [
    [untyped, typed],
    [typed, untyped],
  ];
  for (const [before, after] of directions) {
    assert.equal(
      Effect.runSync(viewInPlace(viewOf(before), viewOf(after), { after, before }, new Set())),
      undefined,
    );
    // Lowering refuses the model up front (`fromDatabaseSchema` reparses the emitted view), so no
    // DROP and CREATE is emitted.
    const result = lower(upMigration(before, after), before, after);
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof EncodeError);
  }
});

test("views: a query that breaks the column rules is dropped and created with its dependents", () => {
  for (const query of [
    "SELECT name, id FROM item",
    "SELECT id AS key FROM item",
    "SELECT 1 AS id",
  ]) {
    const sql = sqlOf(
      `${itemTable} CREATE VIEW v AS SELECT id, name FROM item; CREATE VIEW w AS SELECT id FROM v`,
      `${itemTable} CREATE VIEW v AS ${query}; CREATE VIEW w AS SELECT 1 AS id`,
    );
    assertOrder(sql, ["DROP VIEW public.v", "CREATE VIEW public.v"]);
    assert.match(sql, /DROP VIEW public\.w/);
  }
});

test("views: a view that a table change drops is created again with options and defaults", () => {
  const { sql } = dropCase(
    `${itemTable} CREATE VIEW v WITH (security_barrier = true) AS SELECT id, name FROM item;
     ALTER VIEW v ALTER COLUMN name SET DEFAULT 'a'; ALTER VIEW v OWNER TO pg_monitor`,
    `${itemTable.replace("name text", "name varchar")} CREATE VIEW v WITH (security_barrier = true) AS SELECT id, name FROM item;
     ALTER VIEW v ALTER COLUMN name SET DEFAULT 'a'; ALTER VIEW v OWNER TO pg_monitor`,
    [],
  );
  assert.deepEqual(
    statements(sql).filter((line) => line.includes("VIEW")),
    [
      "DROP VIEW public.v;",
      "CREATE VIEW public.v WITH (security_barrier = true) AS SELECT id, name FROM public.item;",
      "ALTER VIEW public.v OWNER TO pg_monitor;",
      "ALTER VIEW public.v ALTER name SET DEFAULT 'a';",
    ],
  );
});

test("views: the owner is set after the view, and a removed owner returns to the running role", () => {
  const owned = `${itemTable} CREATE VIEW v AS SELECT id FROM item; ALTER VIEW v OWNER TO pg_monitor`;
  const plain = `${itemTable} CREATE VIEW v AS SELECT id FROM item`;
  assert.deepEqual(statements(sqlOf(plain, owned)), ["ALTER VIEW public.v OWNER TO pg_monitor;"]);
  assert.deepEqual(statements(sqlOf(owned, plain)), ["ALTER VIEW public.v OWNER TO CURRENT_USER;"]);
  assert.deepEqual(statements(sqlOf("", owned)).slice(-2), [
    "CREATE VIEW public.v AS SELECT id FROM public.item;",
    "ALTER VIEW public.v OWNER TO pg_monitor;",
  ]);
});

test("canonical: a view keeps its options, owner and column default presence", () => {
  const model = modelOf(
    `${itemTable} CREATE VIEW v WITH (security_barrier = true) AS SELECT id, name FROM item WITH LOCAL CHECK OPTION;
     ALTER VIEW v ALTER COLUMN name SET DEFAULT 'a'; ALTER VIEW v OWNER TO pg_monitor`,
  );
  const canonical = Effect.runSync(canonicalDatabaseSchema(model));
  assert.deepEqual(canonical.views?.[0]?.options, {
    "postgresql:checkOption": "local",
    "postgresql:columnDefaults": { name: { kind: "Default", properties: {} } },
    "postgresql:owner": "pg_monitor",
    "postgresql:securityBarrier": true,
  });
});

// Routines (ADR 0061 Decisions 2.5 and 7.8, PGO-06-7): ALTER, OR REPLACE or recreate.

const routineBase = `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql AS $$ SELECT $1 $$;`;

test("a routine whose options only change is altered in place", () => {
  const text = sqlOf(
    routineBase,
    `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql STABLE STRICT SECURITY DEFINER LEAKPROOF PARALLEL SAFE COST 5 AS $$ SELECT $1 $$;`,
  );
  assert.deepEqual(statements(text), [
    "ALTER FUNCTION public.f(INTEGER) STABLE STRICT SECURITY DEFINER LEAKPROOF PARALLEL SAFE COST 5;",
  ]);
  const back = sqlOf(
    `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql STABLE STRICT SECURITY DEFINER LEAKPROOF PARALLEL SAFE COST 5 AS $$ SELECT $1 $$;`,
    routineBase,
  );
  assert.deepEqual(statements(back), [
    "ALTER FUNCTION public.f(INTEGER) VOLATILE CALLED ON NULL INPUT SECURITY INVOKER NOT LEAKPROOF PARALLEL UNSAFE COST 100;",
  ]);
});

test("a settings change uses SET, RESET and RESET ALL", () => {
  const set = (list: string) =>
    `CREATE FUNCTION f() RETURNS integer LANGUAGE sql ${list} AS $$ SELECT 1 $$;`;
  assert.deepEqual(
    statements(
      sqlOf(
        set("SET work_mem = '1MB' SET statement_timeout = 5"),
        set("SET statement_timeout = 7 SET search_path = public"),
      ),
    ),
    [
      "ALTER FUNCTION public.f() RESET work_mem SET statement_timeout TO 7 SET search_path TO public;",
    ],
  );
  assert.deepEqual(statements(sqlOf(set("SET work_mem = '1MB'"), set(""))), [
    "ALTER FUNCTION public.f() RESET ALL;",
  ]);
});

test("a routine whose body changes is replaced, with every option it keeps written", () => {
  const text = sqlOf(
    `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql STABLE AS $$ SELECT $1 $$;`,
    `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql STABLE PARALLEL SAFE AS $$ SELECT $1 + 1 $$;`,
  );
  assert.deepEqual(statements(text), [
    "CREATE OR REPLACE FUNCTION public.f(INTEGER) RETURNS INTEGER LANGUAGE sql STABLE PARALLEL SAFE AS $$ SELECT $1 + 1 $$;",
  ]);
});

test("a routine whose result changes is dropped and created", () => {
  const text = sqlOf(
    routineBase,
    `CREATE FUNCTION f(integer) RETURNS bigint LANGUAGE sql SECURITY DEFINER AS $$ SELECT $1 $$;`,
  );
  assertOrder(text, ["DROP FUNCTION public.f(INTEGER)", "CREATE FUNCTION public.f(INTEGER)"]);
  assert.ok(!text.includes("ALTER FUNCTION"));
});

test("a removed SUPPORT is replaced, as ALTER FUNCTION has no action for it", () => {
  const support = `CREATE FUNCTION s(internal) RETURNS internal LANGUAGE internal AS 'generate_series_int4_support';`;
  const gs = (option: string) =>
    `CREATE FUNCTION gs(integer, integer) RETURNS SETOF integer LANGUAGE internal STRICT ${option} AS 'generate_series_int4';`;
  const text = sqlOf(`${support}${gs("SUPPORT s")}`, `${support}${gs("")}`);
  assert.deepEqual(statements(text), [
    "CREATE OR REPLACE FUNCTION public.gs(INTEGER, INTEGER) RETURNS SETOF INTEGER LANGUAGE internal STRICT AS $$generate_series_int4$$;",
  ]);
});

test("a SUPPORT function is created before the function that names it, and dropped after it", () => {
  const support = `CREATE FUNCTION s(internal) RETURNS internal LANGUAGE internal AS 'generate_series_int4_support';`;
  const gs = `CREATE FUNCTION gs(integer, integer) RETURNS SETOF integer LANGUAGE internal STRICT SUPPORT s AS 'generate_series_int4';`;
  assertOrder(sqlOf("", `${support}${gs}`), [
    "CREATE FUNCTION public.s(INTERNAL)",
    "CREATE FUNCTION public.gs(",
  ]);
  const drop = statements(sqlOf(`${support}${gs}`, ""));
  assert.deepEqual(drop, [
    "DROP FUNCTION public.gs(INTEGER, INTEGER), public.s(INTERNAL) RESTRICT;",
  ]);
});

test("the owner is written after creation, and kept through a replacement", () => {
  const owned = (role: string, body = "SELECT $1") =>
    `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql AS $$ ${body} $$; ${role === "" ? "" : `ALTER FUNCTION f(integer) OWNER TO ${role};`}`;
  assert.deepEqual(statements(sqlOf("", owned("alice"))), [
    "CREATE FUNCTION public.f(INTEGER) RETURNS INTEGER LANGUAGE sql AS $$ SELECT $1 $$;",
    "ALTER FUNCTION public.f(INTEGER) OWNER TO alice;",
  ]);
  assert.deepEqual(statements(sqlOf(owned("alice"), owned("bob"))), [
    "ALTER FUNCTION public.f(INTEGER) OWNER TO bob;",
  ]);
  assert.deepEqual(statements(sqlOf(owned("alice"), owned(""))), [
    "ALTER FUNCTION public.f(INTEGER) OWNER TO CURRENT_USER;",
  ]);
  assert.deepEqual(statements(sqlOf(owned("alice"), owned("alice", "SELECT $1 + 1"))), [
    "CREATE OR REPLACE FUNCTION public.f(INTEGER) RETURNS INTEGER LANGUAGE sql AS $$ SELECT $1 + 1 $$;",
  ]);
  const both = sqlOf(owned("alice"), owned("bob", "SELECT $1 + 1"));
  assertOrder(both, [
    "CREATE OR REPLACE FUNCTION",
    "ALTER FUNCTION public.f(INTEGER) OWNER TO bob",
  ]);
  assert.equal(emptyScript, sqlOf(owned("alice"), owned("alice")));
});

test("a recreated routine is given its owner again", () => {
  const text = sqlOf(
    `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql AS $$ SELECT $1 $$; ALTER FUNCTION f(integer) OWNER TO alice;`,
    `CREATE FUNCTION f(integer) RETURNS bigint LANGUAGE sql AS $$ SELECT $1 $$; ALTER FUNCTION f(bigint) OWNER TO alice;`.replace(
      "f(bigint)",
      "f(integer)",
    ),
  );
  assertOrder(text, [
    "DROP FUNCTION public.f(INTEGER)",
    "CREATE FUNCTION public.f(INTEGER)",
    "ALTER FUNCTION public.f(INTEGER) OWNER TO alice",
  ]);
});

test("procedures are created, altered, replaced and dropped as procedures", () => {
  const p = (options: string, body = "SELECT v") =>
    `CREATE PROCEDURE p(v integer) LANGUAGE sql ${options} AS $$ ${body} $$;`;
  assert.deepEqual(statements(sqlOf("", p("SECURITY DEFINER"))), [
    "CREATE PROCEDURE public.p(v INTEGER) LANGUAGE sql SECURITY DEFINER AS $$ SELECT v $$;",
  ]);
  assert.deepEqual(statements(sqlOf(p(""), p("SECURITY DEFINER SET work_mem = '1MB'"))), [
    "ALTER PROCEDURE public.p(INTEGER) SECURITY DEFINER SET work_mem TO '1MB';",
  ]);
  assert.deepEqual(
    statements(sqlOf(p("SECURITY DEFINER"), p("SECURITY DEFINER", "SELECT v + 1"))),
    [
      "CREATE OR REPLACE PROCEDURE public.p(v INTEGER) LANGUAGE sql SECURITY DEFINER AS $$ SELECT v + 1 $$;",
    ],
  );
  assert.deepEqual(statements(sqlOf(p(""), "")), ["DROP PROCEDURE public.p(INTEGER) RESTRICT;"]);
  assert.deepEqual(statements(sqlOf(`${p("")}${routineBase}`, "")), [
    "DROP ROUTINE public.f(INTEGER), public.p(INTEGER) RESTRICT;",
  ]);
});

test("a BEGIN ATOMIC routine is created after what its body reads, and dropped before it", () => {
  const table = `CREATE TABLE t (a integer);`;
  const helper = `CREATE FUNCTION h(integer) RETURNS integer LANGUAGE sql IMMUTABLE RETURN $1;`;
  const routines = `CREATE FUNCTION g() RETURNS bigint LANGUAGE sql BEGIN ATOMIC SELECT sum(h(a)) FROM t; END;
    CREATE PROCEDURE w(v integer) LANGUAGE sql BEGIN ATOMIC INSERT INTO t VALUES (v); END;`;
  assertOrder(sqlOf("", `${table}${helper}${routines}`), [
    "CREATE FUNCTION public.h(",
    "CREATE TABLE public.t",
    "CREATE FUNCTION public.g(",
    "CREATE PROCEDURE public.w(",
  ]);
  assertOrder(sqlOf(`${table}${helper}${routines}`, `${helper}`), [
    "DROP ROUTINE public.w(INTEGER), public.g()",
    "DROP TABLE public.t",
  ]);
});

test("a recreated SUPPORT function recreates the routines that name it", () => {
  const support = (argument: string) =>
    `CREATE FUNCTION s(${argument}internal) RETURNS internal LANGUAGE internal AS 'generate_series_int4_support';`;
  const gs = `CREATE FUNCTION gs(integer, integer) RETURNS SETOF integer LANGUAGE internal STRICT SUPPORT s AS 'generate_series_int4';`;
  const text = sqlOf(`${support("")}${gs}`, `${support("x ")}${gs}`);
  assertOrder(text, [
    "DROP FUNCTION public.gs(INTEGER, INTEGER), public.s(INTERNAL)",
    "CREATE FUNCTION public.s(x INTERNAL)",
    "CREATE FUNCTION public.gs(",
  ]);
});

// Aggregates (ADR 0061 Decisions 2.5 and 9, PGO-07-5).

const aggregateStep = `CREATE FUNCTION st(integer, integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT $1 + $2 $$;`;
const aggregateOf = (options = "") =>
  `CREATE AGGREGATE ag(integer) (SFUNC = st, STYPE = integer${options});`;

test("an aggregate is created after its support function and dropped before it", () => {
  assertOrder(sqlOf("", `${aggregateStep}${aggregateOf()}`), [
    "CREATE FUNCTION public.st(",
    "CREATE AGGREGATE public.ag(INTEGER) (SFUNC = public.st, STYPE = INTEGER)",
  ]);
  assertOrder(sqlOf(`${aggregateStep}${aggregateOf()}`, ""), [
    "DROP AGGREGATE public.ag(INTEGER) RESTRICT",
    "DROP FUNCTION public.st(INTEGER, INTEGER) RESTRICT",
  ]);
});

test("an aggregate whose support function reads a table is late too, and replays", () => {
  const reads = `CREATE TABLE t (a integer);
CREATE FUNCTION s(integer, integer) RETURNS integer LANGUAGE sql RETURN (SELECT count(*) FROM t)::integer + $2;
CREATE AGGREGATE ag(integer) (SFUNC = s, STYPE = integer);`;
  const created = sqlOf("", reads);
  assertOrder(created, [
    "CREATE TABLE public.t",
    "CREATE FUNCTION public.s(",
    "CREATE AGGREGATE public.ag(INTEGER)",
  ]);
  assertOrder(sqlOf(reads, ""), [
    "DROP AGGREGATE public.ag(INTEGER) RESTRICT",
    "DROP FUNCTION public.s(",
    "DROP TABLE public.t",
  ]);
  const replayed = Effect.runSync(
    Effect.flatMap(dialect.parse(created), (ast) => dialect.toDatabaseSchema(ast)),
  );
  assert.deepEqual(Effect.runSync(diffStructures(dialect, replayed, modelOf(reads))).changes, []);
});

test("an aggregate is replaced in place, and its owner changed with ALTER AGGREGATE", () => {
  assert.deepEqual(
    statements(
      sqlOf(
        `${aggregateStep}${aggregateOf()}`,
        `${aggregateStep}${aggregateOf(", PARALLEL = SAFE")}`,
      ),
    ),
    [
      "CREATE OR REPLACE AGGREGATE public.ag(INTEGER) (SFUNC = public.st, STYPE = INTEGER, PARALLEL = SAFE);",
    ],
  );
  const owned = `${aggregateStep}${aggregateOf()}ALTER AGGREGATE ag(integer) OWNER TO alice;`;
  assert.deepEqual(statements(sqlOf(`${aggregateStep}${aggregateOf()}`, owned)), [
    "ALTER AGGREGATE public.ag(INTEGER) OWNER TO alice;",
  ]);
  assert.deepEqual(statements(sqlOf(owned, `${aggregateStep}${aggregateOf()}`)), [
    "ALTER AGGREGATE public.ag(INTEGER) OWNER TO CURRENT_USER;",
  ]);
});

test("an aggregate whose kind changes is dropped and created", () => {
  const ordered = `CREATE AGGREGATE ag(ORDER BY integer) (SFUNC = st, STYPE = integer, FINALFUNC = fin);`;
  const finish = `CREATE FUNCTION fin(integer) RETURNS integer LANGUAGE sql AS $$ SELECT $1 $$;`;
  assertOrder(sqlOf(`${aggregateStep}${aggregateOf()}`, `${aggregateStep}${finish}${ordered}`), [
    "DROP AGGREGATE public.ag(INTEGER)",
    "CREATE AGGREGATE public.ag(ORDER BY INTEGER)",
  ]);
});

const eventSetup = `CREATE FUNCTION f() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END $$;
CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TABLE t (id integer);`;
const eventTrigger = (name: string) =>
  `CREATE EVENT TRIGGER ${name} ON ddl_command_end EXECUTE FUNCTION f();`;

test("event triggers: state and owner are altered, anything else is dropped and created", () => {
  const plain = `${eventSetup}${eventTrigger("a")}`;
  assert.deepEqual(statements(sqlOf(plain, `${plain}ALTER EVENT TRIGGER a DISABLE;`)), [
    "ALTER EVENT TRIGGER a DISABLE;",
  ]);
  assert.deepEqual(statements(sqlOf(`${plain}ALTER EVENT TRIGGER a ENABLE ALWAYS;`, plain)), [
    "ALTER EVENT TRIGGER a ENABLE;",
  ]);
  const owned = `${plain}ALTER EVENT TRIGGER a OWNER TO admin;`;
  assert.deepEqual(statements(sqlOf(plain, owned)), ["ALTER EVENT TRIGGER a OWNER TO admin;"]);
  assert.deepEqual(statements(sqlOf(owned, plain)), [
    "ALTER EVENT TRIGGER a OWNER TO CURRENT_USER;",
  ]);
  assert.deepEqual(
    statements(
      sqlOf(plain, `${eventSetup}CREATE EVENT TRIGGER a ON sql_drop EXECUTE FUNCTION f();`),
    ),
    ["DROP EVENT TRIGGER a;", "CREATE EVENT TRIGGER a ON sql_drop EXECUTE FUNCTION public.f();"],
  );
  // A rebuilt event trigger keeps its state and owner.
  assert.deepEqual(
    statements(
      sqlOf(
        plain,
        `${eventSetup}CREATE EVENT TRIGGER a ON sql_drop EXECUTE FUNCTION f();ALTER EVENT TRIGGER a DISABLE;`,
      ),
    ).slice(-2),
    [
      "CREATE EVENT TRIGGER a ON sql_drop EXECUTE FUNCTION public.f();",
      "ALTER EVENT TRIGGER a DISABLE;",
    ],
  );
});

test("event triggers are dropped first and created after the triggers and before comments", () => {
  const before = `${eventSetup}${eventTrigger("gone")}`;
  const after = `${eventSetup}CREATE TABLE u (id integer);
CREATE TRIGGER u_touch AFTER INSERT ON u FOR EACH ROW EXECUTE FUNCTION touch();
${eventTrigger("added")} COMMENT ON TABLE u IS 'u';`;
  const text = sqlOf(before, after);
  assertOrder(text, [
    "DROP EVENT TRIGGER gone",
    "CREATE TABLE public.u",
    "CREATE TRIGGER u_touch",
    "CREATE EVENT TRIGGER added",
    "COMMENT ON TABLE",
  ]);
  assert.equal(statements(text)[0], "DROP EVENT TRIGGER gone;");
});

test("an event trigger that runs a recreated function is dropped first and created again", () => {
  const before = modelOf(`${eventSetup}${eventTrigger("a")}`);
  // The model of the new function is hand-made: SQL cannot say a function recreated in place.
  const function_ = before.functions!.find((item) => item.name === "f")!;
  const changed = {
    ...function_,
    definition: {
      ...function_.definition,
      returns: { ...(function_.definition["returns"] as object), setOf: true },
    },
  };
  const after = {
    ...before,
    functions: before.functions!.map((item) => (item === function_ ? changed : item)),
  };
  const plan = Effect.runSync(
    lowerMigration(
      { procedures: [{ _tag: "ReplaceFunction", after: changed, before: function_ }] },
      before,
      after,
    ),
  );
  assertOrder(Effect.runSync(encodeMigration(plan)), [
    "DROP EVENT TRIGGER a",
    "DROP FUNCTION public.f",
    "CREATE FUNCTION public.f",
    "CREATE EVENT TRIGGER a",
  ]);
});
