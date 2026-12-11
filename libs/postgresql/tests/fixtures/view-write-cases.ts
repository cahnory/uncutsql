// Writes to views, run by `view-writes.test.ts` and, on PostgreSQL, by `native/view-writes.ts`.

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
CREATE VIEW over_lowered AS SELECT id FROM lowered;`;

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
  // Last: the earlier writes leave rows, and these keep the primary key free of conflicts.
  "UPDATE over_lowered SET id = id + 1000",
  "INSERT INTO over_lowered VALUES (900)",
];
