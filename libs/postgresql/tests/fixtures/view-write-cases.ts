// Writes to views, run by `view-writes.test.ts` and, on PostgreSQL, by `native/view-writes.ts`.
import { Effect } from "effect";

import { tableKey } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { resolveDataStatement } from "../../src/model/data-resolution.ts";
import type { DataStatement, ViewWrite } from "../../src/model/data-resolution.ts";

export const viewStructure = `CREATE TABLE t (id integer PRIMARY KEY, a integer, b text DEFAULT 'x');
CREATE TABLE u (k integer);
CREATE VIEW simple AS SELECT id, a AS n, b FROM t WHERE a > 0;
CREATE VIEW nested (key, number) AS SELECT x.id, x.n FROM simple AS x WHERE x.b IS NULL;
CREATE VIEW computed AS SELECT id, a + 1 AS next, a, ctid AS place, id::integer AS same FROM t;
CREATE VIEW whole AS SELECT id, t AS line FROM t;
CREATE VIEW distinct_view AS SELECT DISTINCT id FROM t;
CREATE VIEW grouped AS SELECT a FROM t GROUP BY a;
CREATE VIEW having_view AS SELECT 1 AS one FROM t HAVING true;
CREATE VIEW compound AS SELECT id FROM t UNION SELECT k FROM u;
CREATE VIEW with_view AS WITH c AS (SELECT 1) SELECT id FROM t;
CREATE VIEW limited AS SELECT id FROM t LIMIT 1;
CREATE VIEW counted AS SELECT count(*) AS total FROM t;
CREATE VIEW series AS SELECT id, generate_series(1, 2) AS s FROM t;
CREATE VIEW joined AS SELECT t.id FROM t, u;
CREATE VIEW derived AS SELECT d.id FROM (SELECT id FROM t) AS d;
CREATE VIEW constant AS SELECT 1 AS one;
CREATE VIEW sampled AS SELECT id FROM t TABLESAMPLE system (50);
CREATE VIEW over_grouped AS SELECT a FROM grouped;
CREATE MATERIALIZED VIEW stored AS SELECT id FROM t;
CREATE VIEW over_stored AS SELECT id FROM stored;
CREATE FUNCTION skip() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE TRIGGER insert_joined INSTEAD OF INSERT ON joined FOR EACH ROW EXECUTE FUNCTION skip();
CREATE TRIGGER update_joined INSTEAD OF UPDATE ON joined FOR EACH ROW EXECUTE FUNCTION skip();
CREATE VIEW over_joined AS SELECT id FROM joined;
CREATE VIEW partial AS SELECT id, a FROM t;
CREATE TRIGGER insert_partial INSTEAD OF INSERT ON partial FOR EACH ROW EXECUTE FUNCTION skip();
CREATE VIEW lowered AS SELECT id, lower(b) FROM t;
CREATE VIEW over_lowered AS SELECT id FROM lowered;
CREATE VIEW defaulted AS SELECT id, a + 1 AS next, a FROM t;
ALTER VIEW defaulted ALTER COLUMN next SET DEFAULT 5;
CREATE VIEW over_defaulted AS SELECT id, a FROM defaulted;`;

const updatable = "IncompatibleChange";

const merged = (view: string, clauses: string, sqlstate: string) => ({
  code: updatable,
  sql: `MERGE INTO ${view} USING u ON u.k = 1 ${clauses}`,
  sqlstate,
  verb: `MERGE INTO public.${view}`,
});

const notUpdatable = (view: string) => ({
  code: updatable,
  sql: `DELETE FROM ${view}`,
  sqlstate: "55000",
  verb: `DELETE FROM public.${view}`,
});

export const refusedViewWrites: readonly {
  readonly code: string;
  readonly sql: string;
  readonly sqlstate: string;
  readonly verb: string;
}[] = [
  merged("grouped", "WHEN MATCHED THEN DELETE", "55000"),
  merged("grouped", "WHEN MATCHED THEN UPDATE SET a = 1", "55000"),
  merged("grouped", "WHEN NOT MATCHED THEN INSERT VALUES (1)", "55000"),
  merged("joined", "WHEN NOT MATCHED THEN INSERT VALUES (1) WHEN MATCHED THEN DELETE", "55000"),
  merged("partial", "WHEN NOT MATCHED THEN INSERT VALUES (1) WHEN MATCHED THEN DELETE", "0A000"),
  merged("computed", "WHEN MATCHED THEN UPDATE SET next = 1", "0A000"),
  merged("computed", "WHEN NOT MATCHED THEN INSERT VALUES (1, 2)", "0A000"),
  ...[
    "distinct_view",
    "grouped",
    "having_view",
    "compound",
    "with_view",
    "limited",
    "counted",
    "series",
    "joined",
    "derived",
    "constant",
    "sampled",
    "over_stored",
  ].map(notUpdatable),
  { ...notUpdatable("over_grouped") },
  {
    code: updatable,
    sql: "INSERT INTO grouped VALUES (1)",
    sqlstate: "55000",
    verb: "INSERT INTO public.grouped",
  },
  {
    code: updatable,
    sql: "UPDATE grouped SET a = 1",
    sqlstate: "55000",
    verb: "UPDATE public.grouped",
  },
  ...[
    "INSERT INTO computed (id, next) VALUES (1, 2)",
    "INSERT INTO computed VALUES (1, 2)",
    "INSERT INTO computed (place) VALUES (NULL)",
    "INSERT INTO computed (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET next = 1",
  ].map((sql) => ({
    code: updatable,
    sql,
    sqlstate: "0A000",
    verb: "INSERT INTO public.computed",
  })),
  {
    code: updatable,
    sql: "UPDATE computed SET next = 1",
    sqlstate: "0A000",
    verb: "UPDATE public.computed",
  },
  {
    code: updatable,
    sql: "UPDATE whole SET line = NULL",
    sqlstate: "0A000",
    verb: "UPDATE public.whole",
  },
  {
    code: "UndeclaredConstraint",
    sql: "INSERT INTO simple (id) VALUES (1) ON CONFLICT ON CONSTRAINT t_pkey DO NOTHING",
    sqlstate: "42704",
    verb: "INSERT INTO public.simple",
  },
  {
    code: updatable,
    sql: "INSERT INTO simple (id) VALUES (1) ON CONFLICT (n) DO NOTHING",
    sqlstate: "42P10",
    verb: "INSERT INTO public.simple",
  },
  {
    code: updatable,
    sql: "INSERT INTO joined VALUES (1) ON CONFLICT (id) DO NOTHING",
    sqlstate: "42P10",
    verb: "INSERT INTO public.joined",
  },
  // An omitted column takes its view default, which writes it (ADR 0061 Decision 4.3).
  ...[
    "INSERT INTO defaulted (id) VALUES (10)",
    "INSERT INTO defaulted DEFAULT VALUES",
    "INSERT INTO defaulted VALUES (10)",
  ].map((sql) => ({
    code: updatable,
    sql,
    sqlstate: "0A000",
    verb: "INSERT INTO public.defaulted",
  })),
  {
    code: updatable,
    sql: "INSERT INTO over_defaulted (id) VALUES (10)",
    sqlstate: "0A000",
    verb: "INSERT INTO public.over_defaulted",
  },
  merged("defaulted", "WHEN NOT MATCHED THEN INSERT (id) VALUES (u.k)", "0A000"),
  merged("over_defaulted", "WHEN NOT MATCHED THEN INSERT DEFAULT VALUES", "0A000"),
  {
    code: "WrongObjectKind",
    sql: "TRUNCATE simple",
    sqlstate: "42809",
    verb: "TRUNCATE public.simple",
  },
  {
    code: "WrongObjectKind",
    sql: "DELETE FROM stored",
    sqlstate: "42809",
    verb: "DELETE FROM public.stored",
  },
];

export const acceptedViewWrites: readonly string[] = [
  "INSERT INTO simple VALUES (1, 1, 'y')",
  "INSERT INTO simple (id, n) VALUES (2, 2) ON CONFLICT (id) DO UPDATE SET n = excluded.n",
  "INSERT INTO simple (id) VALUES (7) ON CONFLICT DO NOTHING",
  "UPDATE simple AS s SET n = s.n + 1 WHERE s.id = 1 RETURNING *, old.n, new.b",
  "DELETE FROM simple WHERE n IN (SELECT k FROM u) RETURNING simple.n",
  "UPDATE nested SET number = key WHERE number > 0",
  "INSERT INTO nested VALUES (3, 3)",
  "DELETE FROM nested USING u WHERE u.k = nested.key",
  "UPDATE computed SET a = next, same = id WHERE place IS NOT NULL",
  "DELETE FROM computed WHERE next > 0",
  "DELETE FROM whole WHERE line IS NOT NULL",
  "INSERT INTO joined VALUES (1)",
  "INSERT INTO joined VALUES (1) ON CONFLICT DO NOTHING",
  "UPDATE joined SET id = 1",
  "UPDATE over_joined SET id = 1",
  "MERGE INTO simple USING u ON simple.id = u.k WHEN MATCHED AND u.k = 0 THEN DELETE WHEN MATCHED THEN UPDATE SET n = u.k WHEN NOT MATCHED THEN INSERT VALUES (u.k, 1, 'm') WHEN NOT MATCHED BY SOURCE THEN UPDATE SET b = b RETURNING merge_action(), simple.*",
  "MERGE INTO nested USING u ON nested.key = u.k WHEN NOT MATCHED THEN INSERT VALUES (u.k, 3)",
  "MERGE INTO joined USING u ON joined.id = u.k WHEN MATCHED THEN UPDATE SET id = u.k WHEN NOT MATCHED THEN INSERT VALUES (u.k)",
  "MERGE INTO partial USING u ON partial.id = u.k WHEN MATCHED THEN DELETE",
  "MERGE INTO grouped USING u ON grouped.a = u.k WHEN MATCHED THEN DO NOTHING",
  // A view default is written only by the inserts that omit its column.
  "UPDATE defaulted SET a = 1 WHERE next > 0",
  "MERGE INTO over_defaulted USING u ON over_defaulted.id = u.k WHEN MATCHED THEN UPDATE SET a = u.k",
  // Last: the earlier writes leave rows, and these keep the primary key free of conflicts.
  "UPDATE over_lowered SET id = id + 1000",
  "INSERT INTO over_lowered VALUES (900)",
];

/** Views with column defaults and check options, for the rows PostgreSQL stores (ADR 0061 Decision 4). */
export const viewRowStructure = `CREATE TABLE t (id integer, a integer DEFAULT 1, b text DEFAULT 'base', c integer DEFAULT 7);
CREATE VIEW v AS SELECT id, a, b, c FROM t;
ALTER VIEW v ALTER COLUMN b SET DEFAULT 'view';
CREATE VIEW w AS SELECT id, a FROM v;
ALTER VIEW w ALTER COLUMN a SET DEFAULT 42;
CREATE VIEW x (key, label) AS SELECT id, b FROM v;
ALTER VIEW x ALTER COLUMN label SET DEFAULT 'renamed';
CREATE TABLE s (id integer, a integer);
CREATE VIEW s1 AS SELECT * FROM s WHERE a > 0;
CREATE VIEW s2 AS SELECT * FROM s1 WHERE a < 10 WITH LOCAL CHECK OPTION;
CREATE VIEW s3 AS SELECT * FROM s1 WHERE a < 10 WITH CASCADED CHECK OPTION;
CREATE VIEW s4 AS SELECT * FROM s3 WHERE a <> 5;`;

/** Inserts through views with column defaults, and the `id` of the row each stores in `t`. */
export const defaultedInserts: readonly (readonly [sql: string, id: number])[] = [
  ["INSERT INTO v (id) VALUES (1)", 1],
  ["INSERT INTO v (id, b) VALUES (2, DEFAULT)", 2],
  ["INSERT INTO v VALUES (3)", 3],
  ["INSERT INTO w (id) VALUES (4)", 4],
  ["INSERT INTO x (key) VALUES (5)", 5],
  ["INSERT INTO x VALUES (6, DEFAULT)", 6],
  ["INSERT INTO w (id, a) VALUES (7, DEFAULT)", 7],
  ["INSERT INTO v (id) SELECT 8", 8],
  [
    "MERGE INTO w USING (VALUES (9)) AS n (k) ON w.id = n.k WHEN NOT MATCHED THEN INSERT (id) VALUES (n.k)",
    9,
  ],
];

/**
 * Rows `(id, a)` inserted into `s` through a view: `LOCAL` checks the view's own `WHERE`,
 * `CASCADED` those of the views under it too, and a view under no check option checks nothing.
 */
export const checkedInserts: readonly (readonly [view: string, id: number, a: number])[] = [
  ["s2", 1, -5],
  ["s2", 2, 20],
  ["s3", 3, -5],
  ["s3", 4, 5],
  ["s4", 5, -5],
  ["s4", 6, 5],
  ["s1", 7, -1],
];

/** How a write `sql` through a view of `structure` is done, as the data-flow lowering resolves it. */
export const viewWriteOf = (structure: string, sql: string): ViewWrite | undefined => {
  const model = Effect.runSync(
    Effect.flatMap(dialect.parse(structure), (ast) => dialect.toDatabaseSchema(ast)),
  );
  const statement = Effect.runSync(dialect.parse(`${sql};`)).at(-1) as DataStatement;
  return resolveDataStatement(
    {
      comments: new Map(),
      declaredExternalFunctions: [],
      enums: new Map(),
      externalTables: [],
      functions: new Map(),
      indexes: new Map(),
      relations: new Map(model.tables.map((table) => [tableKey(table.identity), table])),
      sequences: new Map(),
      tableIndexes: new Map(),
      triggers: new Map(),
      views: new Map((model.views ?? []).map((view) => [tableKey(view.identity), view])),
    },
    new Map(),
    statement,
  ).view;
};
