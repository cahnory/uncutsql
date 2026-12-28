// ADR 0061 Decision 14.2 (PGO-12-2): CREATE, ALTER and DROP STATISTICS in the codec, replay and
// write-back. PostgreSQL's side is in native/statistics.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { withRoles } from "./declared-roles.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const documents = document(schema, trivia);
const parse = (sql: string) => run(documents.decode(sql));
const convert = (sql: string): DatabaseSchema => run(toDatabaseSchema(parse(withRoles(sql))));
const failures = (sql: string) => {
  const result = run(Effect.result(toDatabaseSchema(parse(withRoles(sql)))));
  assert.ok(Result.isFailure(result), sql);
  return result.failure.diagnostics.map((item) => [item.code, item.message] as const);
};
const codes = (sql: string) => failures(sql).map(([code]) => code);
const messages = (sql: string) => failures(sql).map(([, message]) => message);
/** The model written as SQL and read again, which must be the same model. */
const roundTrip = (model: DatabaseSchema): string => {
  const statements: readonly Statement[] = run(
    fromDatabaseSchema(JSON.parse(JSON.stringify(model))),
  );
  const text = run(documents.encode(statements));
  assert.deepEqual(convert(text), model, text);
  return text;
};

const base = "CREATE TABLE t (a int, b int, c text); CREATE SCHEMA s;";
const names = (model: DatabaseSchema) =>
  (model.statistics ?? []).map((item) => `${item.identity.schema}.${item.name}`);
const statisticsOf = (model: DatabaseSchema, name: string) =>
  model.statistics!.find((item) => item.name === name)!;

test("every form parses and is written back canonically", () => {
  for (const sql of [
    "CREATE STATISTICS st ON a, b FROM t",
    "CREATE STATISTICS IF NOT EXISTS s.st ON a, b FROM s.t",
    "CREATE STATISTICS ON a, b FROM t",
    "CREATE STATISTICS st (ndistinct, mcv) ON a, b, c FROM t",
    "CREATE STATISTICS (dependencies) ON a, b FROM t",
    "CREATE STATISTICS st ON (a + b), c FROM t",
    "CREATE STATISTICS st ON (a + b) FROM t",
    "ALTER STATISTICS st OWNER TO r",
    "ALTER STATISTICS st OWNER TO CURRENT_USER",
    "ALTER STATISTICS s.st RENAME TO st2",
    "ALTER STATISTICS st SET SCHEMA s",
    "ALTER STATISTICS st SET STATISTICS 100",
    "ALTER STATISTICS IF EXISTS st SET STATISTICS DEFAULT",
    "DROP STATISTICS st",
    "DROP STATISTICS IF EXISTS st, s.st2 CASCADE",
  ]) {
    const [statement] = parse(sql);
    assert.equal(run(documents.encode([statement!])), `${sql};`, sql);
  }
  // ONLY, `*`, an alias and RESTRICT are read and not kept; a call needs no parentheses.
  for (const [written, canonical] of [
    ["CREATE STATISTICS st ON a, b FROM ONLY t", "CREATE STATISTICS st ON a, b FROM t"],
    ["CREATE STATISTICS st ON a, b FROM t *", "CREATE STATISTICS st ON a, b FROM t"],
    ["CREATE STATISTICS st ON (lower(c)), a FROM t", "CREATE STATISTICS st ON lower(c), a FROM t"],
    [
      "CREATE STATISTICS st ON (CAST(a AS text)), b FROM t",
      "CREATE STATISTICS st ON CAST(a AS TEXT), b FROM t",
    ],
    ["DROP STATISTICS st RESTRICT", "DROP STATISTICS st"],
  ] as const) {
    assert.equal(run(documents.encode(parse(written))), `${canonical};`, written);
  }
});

test("PostgreSQL's grammar refusals are parse errors", () => {
  for (const sql of [
    "CREATE STATISTICS st (foo) ON a, b FROM t",
    'CREATE STATISTICS st ("MCV") ON a, b FROM t',
    "CREATE STATISTICS st ON a, b + 1 FROM t",
    "CREATE STATISTICS st ON t.a, b FROM t",
    "CREATE STATISTICS st ON a, b FROM t, u",
    "ALTER STATISTICS IF EXISTS st RENAME TO x",
    "ALTER STATISTICS IF EXISTS st OWNER TO CURRENT_USER",
    "ALTER STATISTICS IF EXISTS st SET SCHEMA s",
    "ALTER STATISTICS st SET STATISTICS 3000000000",
  ]) {
    assert.throws(() => parse(sql), sql);
  }
  assert.throws(
    () => parse("CREATE STATISTICS st (foo) ON a, b FROM t"),
    /unrecognized statistics kind "foo"/,
  );
});

test("statistics are recorded as PostgreSQL stores them", () => {
  const model = convert(
    `${base} CREATE STATISTICS a1 ON b, a FROM t;
     CREATE STATISTICS a2 (mcv, ndistinct) ON c, a FROM t;
     CREATE STATISTICS a3 (ndistinct, dependencies, mcv) ON a, b FROM t;
     CREATE STATISTICS a4 ON (a + b), c FROM t;
     CREATE STATISTICS a5 ON (t.a + public.t.b) FROM t;
     CREATE STATISTICS a6 ON (a), (b) FROM t;
     CREATE STATISTICS a7 ON (a + b), (lower(c)), c FROM t;
     CREATE STATISTICS a8 ON (a + b) FROM t;`,
  );
  const definition = (name: string) => statisticsOf(model, name).definition;
  assert.deepEqual(definition("a1").columns, ["a", "b"]);
  assert.equal(definition("a1")["postgresql:kinds"], undefined);
  assert.deepEqual(definition("a2")["postgresql:kinds"], ["ndistinct", "mcv"]);
  // Every kind is the default.
  assert.deepEqual(definition("a3"), definition("a1"));
  assert.deepEqual(definition("a4").columns, ["c"]);
  assert.equal((definition("a4").expressions as unknown[]).length, 1);
  // A qualifier is not kept, and a column in parentheses is a column.
  assert.deepEqual(definition("a5").expressions, definition("a8").expressions);
  assert.ok(!JSON.stringify(definition("a5")).includes('"table"'));
  assert.deepEqual(definition("a6"), definition("a1"));
  assert.deepEqual(definition("a7").columns, ["c"]);
  assert.equal((definition("a7").expressions as unknown[]).length, 2);
  assert.equal(statisticsOf(model, "a1").target.name, "t");
});

test("names are placed and derived as PostgreSQL does", () => {
  const model = convert(
    `${base} CREATE TABLE s.u (a int, b int, "Weird col" int);
     CREATE STATISTICS ON a, b FROM t; CREATE STATISTICS ON a, b FROM t; CREATE STATISTICS ON b, a FROM t;
     CREATE STATISTICS ON a, (a + b) FROM t; CREATE STATISTICS ON (a + b) FROM t;
     CREATE STATISTICS ON (a), b FROM t; CREATE STATISTICS ON lower(c), a FROM t;
     CREATE STATISTICS ON a, b FROM s.u;
     CREATE STATISTICS given ON a, b FROM s.u;
     CREATE STATISTICS s.given2 ON a, b FROM t;`,
  );
  assert.deepEqual(
    names(model).toSorted(),
    [
      "public.given",
      "public.t_a_b_stat",
      "public.t_a_b_stat1",
      "public.t_a_expr_stat",
      "public.t_b_a_stat",
      "public.t_expr_b_stat",
      "public.t_expr_a_stat",
      "public.t_expr_stat",
      "s.given2",
      "s.u_a_b_stat",
    ].toSorted(),
  );
  // A long name is shortened to 63 bytes and numbered.
  const long = convert(
    `CREATE TABLE ${"x".repeat(40)} (${Array.from({ length: 6 }, (_, at) => `${"c".repeat(12)}${at} int`).join(", ")});
     CREATE STATISTICS ON ${Array.from({ length: 6 }, (_, at) => `${"c".repeat(12)}${at}`).join(", ")} FROM ${"x".repeat(40)};
     CREATE STATISTICS ON ${Array.from({ length: 6 }, (_, at) => `${"c".repeat(12)}${at}`).join(", ")} FROM ${"x".repeat(40)};`,
  );
  const [numbered, plain] = long.statistics!.map((item) => item.name).toSorted();
  assert.ok(plain!.endsWith("_stat") && plain!.length <= 63, plain);
  assert.ok(numbered!.endsWith("_stat1") && numbered!.length <= 63, numbered);
});

test("PostgreSQL's checks are refused with its words", () => {
  const cases: readonly [sql: string, code: string, message: string][] = [
    [
      "CREATE STATISTICS st ON a FROM t",
      "IncompatibleChange",
      "extended statistics require at least 2 columns",
    ],
    [
      "CREATE STATISTICS st (mcv) ON (a + b) FROM t",
      "IncompatibleChange",
      "when building statistics on a single expression, statistics kinds may not be specified",
    ],
    [
      "CREATE STATISTICS st ON a, a FROM t",
      "DuplicateColumn",
      "duplicate column name in statistics definition",
    ],
    [
      "CREATE STATISTICS st ON (a), a FROM t",
      "DuplicateColumn",
      "duplicate column name in statistics definition",
    ],
    [
      "CREATE STATISTICS st ON (a + 1), (t.a + 1) FROM t",
      "DuplicateColumn",
      "duplicate expression in statistics definition",
    ],
    ["CREATE STATISTICS st ON a, zz FROM t", "UndeclaredColumn", 'column "zz" does not exist'],
    [
      "CREATE STATISTICS st ON a, (zz + 1) FROM t",
      "UndeclaredColumn",
      'column "zz" does not exist',
    ],
    [
      "CREATE STATISTICS st ON xmin, a FROM t",
      "IncompatibleChange",
      "statistics creation on system columns is not supported",
    ],
    [
      "CREATE STATISTICS st ON a, (b IN (SELECT 1)) FROM t",
      "IncompatibleChange",
      "cannot use subquery in statistics expression",
    ],
    [
      "CREATE STATISTICS st ON a, (count(*)) FROM t",
      "IncompatibleChange",
      "aggregate functions are not allowed in statistics expressions",
    ],
    [
      "CREATE STATISTICS st ON a, (generate_series(1, 2)) FROM t",
      "SetReturningFunctionCall",
      "set-returning",
    ],
    [
      "CREATE STATISTICS st ON a, (x.a + 1) FROM t",
      "UndeclaredTable",
      'missing FROM-clause entry for table "x"',
    ],
    [
      "CREATE VIEW v AS SELECT a, b FROM t; CREATE STATISTICS st ON a, b FROM v",
      "WrongObjectKind",
      'cannot define statistics for relation "v"',
    ],
    [
      "CREATE SEQUENCE q; CREATE STATISTICS st ON a, b FROM q",
      "WrongObjectKind",
      'cannot define statistics for relation "q"',
    ],
    [
      "CREATE STATISTICS st ON a, b FROM nope",
      "UndeclaredTable",
      "no earlier CREATE TABLE declares public.nope",
    ],
    ["CREATE STATISTICS nope.st ON a, b FROM t", "UndeclaredNamespace", "nope"],
    [
      "CREATE STATISTICS st ON a, b FROM t; CREATE STATISTICS st ON b, c FROM t",
      "DuplicateStatistics",
      'statistics object "st" already exists',
    ],
    [
      "CREATE STATISTICS st ON a, b FROM t; CREATE STATISTICS IF NOT EXISTS st ON b, c FROM t",
      "IgnoredIfNotExists",
      "differs from the existing statistics",
    ],
    [
      "ALTER STATISTICS st SET STATISTICS 5",
      "UndeclaredStatistics",
      'statistics object "st" does not exist',
    ],
    [
      "ALTER STATISTICS s.st RENAME TO x",
      "UndeclaredStatistics",
      'statistics object "s.st" does not exist',
    ],
    ["ALTER STATISTICS nope.st RENAME TO x", "UndeclaredNamespace", 'schema "nope" does not exist'],
    ["DROP STATISTICS st", "UndeclaredStatistics", 'statistics object "st" does not exist'],
    [
      "CREATE STATISTICS st ON a, b FROM t; ALTER STATISTICS st SET STATISTICS -2",
      "IncompatibleChange",
      "statistics target -2 is too low",
    ],
    [
      "CREATE STATISTICS st ON a, b FROM t; CREATE STATISTICS st2 ON a, b FROM t; ALTER STATISTICS st RENAME TO st2",
      "DuplicateStatistics",
      'statistics object "st2" already exists in schema "public"',
    ],
    [
      "CREATE STATISTICS st ON a, b FROM t; ALTER STATISTICS st RENAME TO st",
      "DuplicateStatistics",
      'statistics object "st" already exists in schema "public"',
    ],
    [
      "CREATE STATISTICS st ON a, b FROM t; CREATE STATISTICS s.st ON a, b FROM t; ALTER STATISTICS st SET SCHEMA s",
      "DuplicateStatistics",
      'statistics object "st" already exists in schema "s"',
    ],
    [
      "CREATE STATISTICS st ON a, b FROM t; ALTER STATISTICS st SET SCHEMA nope",
      "UndeclaredNamespace",
      'schema "nope" does not exist',
    ],
  ];
  for (const [sql, code, message] of cases) {
    const found = failures(`${base} ${sql}`);
    assert.ok(
      found.some(([c, m]) => c === code && m.includes(message)),
      `${sql}: ${JSON.stringify(found)}`,
    );
  }
});

test("IF EXISTS and IF NOT EXISTS leave no effect on what they skip", () => {
  const model = convert(
    `${base} CREATE STATISTICS st ON a, b FROM t;
     CREATE STATISTICS IF NOT EXISTS st ON b, a FROM t;
     ALTER STATISTICS IF EXISTS nope SET STATISTICS 3;
     DROP STATISTICS IF EXISTS nope, nosuch.nope;`,
  );
  assert.deepEqual(names(model), ["public.st"]);
  assert.equal(statisticsOf(model, "st").definition["postgresql:statisticsTarget"], undefined);
});

test("DROP STATISTICS drops all or none", () => {
  assert.ok(
    codes(`${base} CREATE STATISTICS st ON a, b FROM t; DROP STATISTICS st, nope`).includes(
      "UndeclaredStatistics",
    ),
  );
  const model = convert(
    `${base} CREATE STATISTICS st ON a, b FROM t; CREATE STATISTICS s.st2 ON a, b FROM t;
     DROP STATISTICS IF EXISTS st, nope, s.st2;`,
  );
  assert.equal(model.statistics, undefined);
  assert.deepEqual(
    names(
      convert(
        `${base} CREATE STATISTICS st ON a, b FROM t; DROP STATISTICS IF EXISTS nope CASCADE`,
      ),
    ),
    ["public.st"],
  );
});

test("ALTER STATISTICS changes the target, owner, name and schema", () => {
  const model = convert(
    `${base} CREATE STATISTICS st ON a, b FROM t; CREATE STATISTICS st2 ON a, c FROM t;
     CREATE STATISTICS st3 ON b, c FROM t;
     ALTER STATISTICS st SET STATISTICS 100;
     ALTER STATISTICS st2 SET STATISTICS 100; ALTER STATISTICS st2 SET STATISTICS DEFAULT;
     ALTER STATISTICS st3 SET STATISTICS 0; ALTER STATISTICS st3 SET STATISTICS 10001;
     ALTER STATISTICS st OWNER TO someone; ALTER STATISTICS st2 OWNER TO CURRENT_USER;
     ALTER STATISTICS st3 OWNER TO someone; ALTER STATISTICS st3 OWNER TO session_user;
     ALTER STATISTICS st RENAME TO renamed; ALTER STATISTICS st2 SET SCHEMA s;`,
  );
  assert.deepEqual(names(model).toSorted(), ["public.renamed", "public.st3", "s.st2"]);
  assert.equal(statisticsOf(model, "renamed").definition["postgresql:statisticsTarget"], 100);
  assert.equal(statisticsOf(model, "renamed").definition["postgresql:owner"], "someone");
  assert.equal(statisticsOf(model, "st2").definition["postgresql:statisticsTarget"], undefined);
  assert.equal(statisticsOf(model, "st2").definition["postgresql:owner"], undefined);
  assert.equal(statisticsOf(model, "st3").definition["postgresql:statisticsTarget"], 10000);
  assert.equal(statisticsOf(model, "st3").definition["postgresql:owner"], undefined);
  // Moving to the schema it is in has no effect.
  assert.deepEqual(
    names(
      convert(`${base} CREATE STATISTICS st ON a, b FROM t; ALTER STATISTICS st SET SCHEMA public`),
    ),
    ["public.st"],
  );
});

test("statistics follow their tables and columns", () => {
  const sql = `${base} CREATE TABLE u (a int, b int);
    CREATE STATISTICS st1 ON a, b FROM t; CREATE STATISTICS st2 ON a, (b + 1) FROM t;
    CREATE STATISTICS st3 ON a, b FROM u; CREATE STATISTICS st4 ON b, c FROM t;`;
  // A dropped table or column takes its statistics.
  assert.deepEqual(names(convert(`${sql} DROP TABLE u;`)), [
    "public.st1",
    "public.st2",
    "public.st4",
  ]);
  assert.deepEqual(names(convert(`${sql} ALTER TABLE t DROP COLUMN c;`)), [
    "public.st1",
    "public.st2",
    "public.st3",
  ]);
  assert.deepEqual(names(convert(`${sql} ALTER TABLE t DROP COLUMN b;`)), ["public.st3"]);
  assert.deepEqual(names(convert(`${sql} DROP TABLE t, u;`)), []);
  // Renames are followed by what the statistics store; the statistics keep their names.
  const renamed = convert(
    `${sql} ALTER TABLE t RENAME COLUMN b TO bb; ALTER TABLE t RENAME TO tt;`,
  );
  assert.deepEqual(statisticsOf(renamed, "st1").definition.columns, ["a", "bb"]);
  assert.deepEqual(statisticsOf(renamed, "st4").definition.columns, ["bb", "c"]);
  assert.match(JSON.stringify(statisticsOf(renamed, "st2").definition.expressions), /"bb"/);
  assert.equal(statisticsOf(renamed, "st1").target.name, "tt");
  assert.equal(statisticsOf(renamed, "st3").target.name, "u");
  // The table moves alone: the statistics stay in their schema.
  const moved = convert(`${sql} ALTER TABLE t SET SCHEMA s;`);
  assert.equal(statisticsOf(moved, "st1").identity.schema, "public");
  assert.equal(statisticsOf(moved, "st1").target.schema, "s");
  // A retyped column keeps its statistics.
  assert.deepEqual(names(convert(`${sql} ALTER TABLE t ALTER COLUMN a TYPE bigint;`)), [
    "public.st1",
    "public.st2",
    "public.st3",
    "public.st4",
  ]);
});

test("a schema rename moves its statistics, and DROP SCHEMA takes them", () => {
  const sql = `${base} CREATE TABLE s.x (a int, b int);
    CREATE STATISTICS s.on_x ON a, b FROM s.x; CREATE STATISTICS s.on_t ON a, b FROM t;
    CREATE STATISTICS own ON a, b FROM s.x;`;
  const renamed = convert(`${sql} ALTER SCHEMA s RENAME TO s2;`);
  assert.deepEqual(names(renamed).toSorted(), ["public.own", "s2.on_t", "s2.on_x"]);
  assert.equal(statisticsOf(renamed, "own").target.schema, "s2");
  assert.deepEqual(
    names(convert(`${sql} DROP SCHEMA s CASCADE;`)),
    ["public.own"].filter(() => false),
  );
  assert.ok(
    messages(`${base} CREATE STATISTICS s.on_t ON a, b FROM t; DROP SCHEMA s`).some((message) =>
      message.includes("statistics object s.on_t"),
    ),
  );
});

test("a statistics object on a materialized view follows it", () => {
  const model = convert(
    `${base} CREATE MATERIALIZED VIEW m AS SELECT a, b FROM t;
     CREATE STATISTICS ON a, b FROM m;
     ALTER MATERIALIZED VIEW m RENAME TO m2;`,
  );
  assert.equal(model.statistics![0]!.target.name, "m2");
  assert.deepEqual(
    names(
      convert(
        `${base} CREATE MATERIALIZED VIEW m AS SELECT a, b FROM t; CREATE STATISTICS ON a, b FROM m; DROP MATERIALIZED VIEW m;`,
      ),
    ),
    [],
  );
});

test("fromDatabaseSchema writes each statistics object after its table and round-trips", () => {
  const model = convert(
    `${base} CREATE STATISTICS a1 ON b, a FROM t; CREATE STATISTICS s.a2 (mcv, dependencies) ON c, a FROM t;
     CREATE STATISTICS a3 ON (a + b), (lower(c)), c FROM t; CREATE STATISTICS a4 ON (a * 2) FROM t;
     ALTER STATISTICS a1 SET STATISTICS 50; ALTER STATISTICS a1 OWNER TO someone;
     ALTER STATISTICS a3 SET STATISTICS 0;`,
  );
  const text = roundTrip(model);
  assert.ok(text.indexOf("CREATE TABLE") < text.indexOf("CREATE STATISTICS"), text);
  assert.match(text, /ALTER STATISTICS public\.a1 SET STATISTICS 50/);
  assert.match(text, /ALTER STATISTICS public\.a1 OWNER TO someone/);
  assert.equal(roundTrip(convert(text)), text);
  assert.throws(
    () =>
      run(
        fromDatabaseSchema({
          ...model,
          statistics: [{ ...model.statistics![0]!, definition: { columns: ["a"] } }],
        }),
      ),
    /refuses|PostgreSQL/,
  );
});

test("bare terms are the func_expr_windowless forms, shared with index terms", () => {
  const bare = [
    "lower(c)",
    "COALESCE(a, b)",
    "GREATEST(a, b)",
    "LEAST(a, b)",
    "NULLIF(a, b)",
    "CAST(a AS TEXT)",
    "CURRENT_DATE",
    "CURRENT_USER",
    "POSITION('a' IN c)",
    "SUBSTRING(c FROM 1 FOR 1)",
    "TRIM(c)",
    "OVERLAY(c PLACING 'x' FROM 2)",
    "COLLATION FOR (c)",
    "EXTRACT(YEAR FROM CURRENT_DATE)",
    "XMLELEMENT(NAME e, a)",
    "JSON_OBJECT('k' VALUE a)",
  ];
  for (const term of bare) {
    for (const sql of [
      `CREATE STATISTICS st ON a, ${term} FROM t`,
      `CREATE INDEX i ON t (${term})`,
    ]) {
      assert.equal(run(documents.encode(parse(sql))), `${sql};`, sql);
      const parenthesized = sql.replace(term, `(${term})`);
      assert.equal(run(documents.encode(parse(parenthesized))), `${sql};`, parenthesized);
    }
  }
  // Not bare: a `::` cast, an operator, a window or filtered call keep their parentheses.
  for (const term of ["a::TEXT", "a + b", "sum(a) OVER ()", "count(*) FILTER (WHERE a > 1)"]) {
    for (const sql of [
      `CREATE STATISTICS st ON a, (${term}) FROM t`,
      `CREATE INDEX i ON t ((${term}))`,
    ]) {
      assert.equal(run(documents.encode(parse(sql))), `${sql};`, sql);
    }
  }
  for (const sql of [
    "CREATE STATISTICS st ON a, b + 1 FROM t",
    "CREATE STATISTICS st ON a, sum(a) OVER () FROM t",
    "CREATE STATISTICS st ON a, a::text FROM t",
    "CREATE INDEX i ON t (sum(a) OVER ())",
  ]) {
    assert.ok(Result.isFailure(run(Effect.result(documents.decode(sql)))), sql);
  }
});

test("more than 8 terms is PostgreSQL's 54011 refusal, counting columns and expressions", () => {
  const message = "cannot have more than 8 columns in statistics";
  assert.deepEqual(
    messages(
      `CREATE TABLE t (a int, b int, c int); CREATE STATISTICS st ON a, b, c, (a + 1), (a + 2), (a + 3), (a + 4), (a + 5), (a + 6) FROM t`,
    ).map((item) => item.includes(message)),
    [true],
  );
  const eight = `CREATE TABLE t (a int, b int, c int); CREATE STATISTICS st ON a, b, c, (a + 1), (a + 2), (a + 3), (a + 4), (a + 5) FROM t`;
  assert.equal(names(convert(eight)).length, 1);
  assert.deepEqual(codes(`${eight.replace(" FROM t", ", (a + 6) FROM t")}`), [
    "IncompatibleChange",
  ]);
});

test("a type with no default btree operator class is refused in a column or among terms", () => {
  const column = (type: string, setup = "") => `${setup} CREATE TABLE x (j ${type}, a int);`;
  const refused = (sql: string) => {
    const [code, message] = failures(sql)[0]!;
    assert.equal(code, "IncompatibleChange");
    return message;
  };
  assert.match(
    refused(`${column("json")} CREATE STATISTICS st ON j, a FROM x`),
    /column "j" cannot be used in statistics because its type json has no default btree operator class/,
  );
  assert.match(
    refused(`${column("point")} CREATE STATISTICS st ON a, j FROM x`),
    /its type point has no default/,
  );
  assert.match(
    refused(`${column("json[]")} CREATE STATISTICS st ON j, a FROM x`),
    /its type json\[\] has no default/,
  );
  assert.match(
    refused(`${column("dj", "CREATE DOMAIN dj AS json;")} CREATE STATISTICS st ON j, a FROM x`),
    /its type dj has no default/,
  );
  assert.match(
    refused(
      `${column("dk", "CREATE DOMAIN dj AS json; CREATE DOMAIN dk AS dj;")} CREATE STATISTICS st ON j, a FROM x`,
    ),
    /its type dk has no default/,
  );
  assert.match(
    refused(`${column("int")} CREATE STATISTICS st ON a, (to_json(a)) FROM x`),
    /^CREATE STATISTICS public.st: expression cannot be used in multivariate statistics because its type json has no default btree operator class$/,
  );
  // Types that have one, and a single expression, which needs none.
  for (const sql of [
    `${column("int[]")} CREATE STATISTICS st ON j, a FROM x`,
    `${column("cidr")} CREATE STATISTICS st ON j, a FROM x`,
    `${column("regclass")} CREATE STATISTICS st ON j, a FROM x`,
    `${column("varchar(3)")} CREATE STATISTICS st ON j, a FROM x`,
    `${column("c", "CREATE TYPE c AS ENUM ('x');")} CREATE STATISTICS st ON j, a FROM x`,
    `${column("r", "CREATE TYPE r AS RANGE (subtype = int);")} CREATE STATISTICS st ON j, a FROM x`,
    `${column("dj", "CREATE DOMAIN dj AS int;")} CREATE STATISTICS st ON j, a FROM x`,
    `${column("json")} CREATE STATISTICS st ON (to_json(a)) FROM x`,
  ]) {
    assert.equal(convert(sql).statistics?.length, 1, sql);
  }
  // A base type declared with INPUT has none.
  const declared = `CREATE TYPE bt;
    DECLARE EXTERNAL FUNCTION ext.bt_in(cstring) RETURNS bt;
    DECLARE EXTERNAL FUNCTION ext.bt_out(bt) RETURNS cstring;
    CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out);`;
  assert.match(
    refused(`${declared} ${column("bt")} CREATE STATISTICS st ON j, a FROM x`),
    /its type bt has no default/,
  );
});

const fn = (name: string, schema = "") =>
  `CREATE FUNCTION ${schema}${name}(int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select $1';`;
const stats = (model: DatabaseSchema) => JSON.stringify(model.statistics ?? []);

test("the functions of an expression hold back their drop, and CASCADE drops the statistics", () => {
  const setup = `${base} ${fn("f")} CREATE STATISTICS st ON a, f(b) FROM t;`;
  for (const drop of ["DROP FUNCTION f(int)", "DROP ROUTINE f(int)"]) {
    assert.deepEqual(codes(`${setup} ${drop};`), ["DependentObject"], drop);
    assert.ok(
      messages(`${setup} ${drop};`)[0]!.includes("statistics object public.st depends on"),
      drop,
    );
    assert.equal(convert(`${setup} ${drop} CASCADE;`).statistics, undefined, drop);
  }
  assert.ok(convert(`${setup} CREATE STATISTICS st2 ON a, b FROM t;`).statistics!.length === 2);
});

test("a function named by an expression is renamed and moved with it", () => {
  const setup = `${base} ${fn("f")} CREATE STATISTICS st ON a, f(b) FROM t;`;
  const renamed = convert(`${setup} ALTER FUNCTION f(int) RENAME TO g;`);
  assert.ok(stats(renamed).includes('"name":"g"'), stats(renamed));
  assert.ok(!stats(renamed).includes('"name":"f"'), stats(renamed));
  const moved = convert(`${setup} ALTER FUNCTION f(int) SET SCHEMA s;`);
  assert.ok(stats(moved).includes('"schema":"s"'), stats(moved));
  assert.ok(stats(moved).includes('"name":"f"'), stats(moved));
});

test("a type named by an expression holds back its drop and follows its rename and move", () => {
  const setup = `${base} CREATE TYPE pair AS (p int, q int); CREATE STATISTICS st ON ((a, b)::pair) FROM t;`;
  assert.deepEqual(codes(`${setup} DROP TYPE pair;`), ["DependentObject"]);
  assert.equal(convert(`${setup} DROP TYPE pair CASCADE;`).statistics, undefined);
  assert.ok(stats(convert(`${setup} ALTER TYPE pair RENAME TO duo;`)).includes('"name":"duo"'));
  assert.ok(stats(convert(`${setup} ALTER TYPE pair SET SCHEMA s;`)).includes('"schema":"s"'));
});

test("the labels an expression reads follow ALTER TYPE … RENAME VALUE", () => {
  const setup = `${base} CREATE TYPE color AS ENUM ('r', 'g'); CREATE TABLE x (e color, a int);
    CREATE STATISTICS st ON a, (e = 'r') FROM x;`;
  const renamed = stats(convert(`${setup} ALTER TYPE color RENAME VALUE 'r' TO 'red';`));
  assert.ok(renamed.includes('"red"'), renamed);
  assert.ok(!renamed.includes('"r"'), renamed);
});

test("DROP SCHEMA CASCADE drops the statistics that name a function of the schema", () => {
  const setup = `${base} CREATE SCHEMA r; ${fn("f", "r.")} CREATE STATISTICS st ON a, r.f(b) FROM t;`;
  assert.deepEqual(codes(`${setup} DROP SCHEMA r;`), ["DependentObject"]);
  assert.equal(convert(`${setup} DROP SCHEMA r CASCADE;`).statistics, undefined);
  assert.ok(stats(convert(`${setup} ALTER SCHEMA r RENAME TO r2;`)).includes('"schema":"r2"'));
});
