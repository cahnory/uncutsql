// CREATE TABLE … AS and SELECT … INTO (ADR 0054 Decision 6): replay, flows and the model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect, resolveSemanticSchema } from "../src/index.ts";

const source = `
CREATE TABLE public.s (a integer NOT NULL, b varchar(10), c text);
CREATE TABLE public.u (a integer, d numeric(8, 2));
`;

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );
const flows = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));

const columnsOf = (sql: string, table: string) => {
  const result = replay(sql);
  assert.ok(Result.isSuccess(result), String(Result.isFailure(result) && result.failure));
  return result.success.tables
    .find((item) => item.name === table)
    ?.columns.map((column) => ({
      constraints: column.constraints,
      name: column.name,
      type: column.dataType,
    }));
};

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

/** The diagnostics of a replay, none when it succeeds. */
const outcome = (sql: string) => (Result.isSuccess(replay(sql)) ? [] : diagnostics(sql));

test("the table has the typed, nullable columns of the query", () => {
  assert.deepEqual(
    columnsOf(`${source}CREATE TABLE public.t AS SELECT a, b, c AS x, 1 AS n FROM public.s`, "t"),
    [
      { constraints: [], name: "a", type: { name: "integer" } },
      { constraints: [], name: "b", type: { modifiers: [10], name: "character varying" } },
      { constraints: [], name: "x", type: { name: "text" } },
      { constraints: [], name: "n", type: { name: "integer" } },
    ],
  );
});

test("SELECT … INTO creates the same table", () => {
  assert.deepEqual(
    columnsOf(`${source}SELECT a, b INTO public.t FROM public.s`, "t"),
    columnsOf(`${source}CREATE TABLE public.t AS SELECT a, b FROM public.s`, "t"),
  );
  assert.ok(columnsOf(`${source}SELECT a INTO t FROM public.s`, "t"));
});

test("a column list renames the first columns", () => {
  assert.deepEqual(
    columnsOf(`${source}CREATE TABLE public.t (x) AS SELECT a, b FROM public.s`, "t")?.map(
      (column) => column.name,
    ),
    ["x", "b"],
  );
  assert.deepEqual(
    diagnostics(`${source}CREATE TABLE public.t (x, y, z) AS SELECT a, b FROM public.s`),
    ["IncompatibleChange: CREATE TABLE public.t AS too many column names were specified"],
  );
});

test("equal names are refused", () => {
  assert.deepEqual(diagnostics(`${source}CREATE TABLE public.t AS SELECT a, a FROM public.s`), [
    'DuplicateColumn: CREATE TABLE public.t AS column "a" specified more than once',
  ]);
  assert.deepEqual(
    diagnostics(`${source}CREATE TABLE public.t (a, a) AS SELECT a, b FROM public.s`),
    ['DuplicateColumn: CREATE TABLE public.t AS column "a" specified more than once'],
  );
});

test("a column of a type that cannot be inferred is not modelled yet", () => {
  assert.deepEqual(
    diagnostics(`${source}CREATE TABLE public.t AS SELECT 'public.s'::regclass AS x FROM public.s`),
    [
      "NotModelledYet: CREATE TABLE public.t AS column x has a type UncutSQL cannot infer (add a cast, such as x::text); this is not supported yet",
    ],
  );
});

test("a view column of a type that cannot be inferred is not modelled yet", () => {
  for (const [verb, view] of [
    ["VIEW", "CREATE VIEW public.v"],
    ["MATERIALIZED VIEW", "CREATE MATERIALIZED VIEW public.v"],
  ] as const) {
    assert.deepEqual(
      outcome(`${source}${view} AS SELECT 'public.s'::regclass AS x FROM public.s`),
      [
        `NotModelledYet: CREATE ${verb} public.v column x has a type UncutSQL cannot infer (add a cast, such as x::text); this is not supported yet`,
      ],
    );
  }
  // A cast types it; a relation declared later leaves the columns for that statement.
  assert.deepEqual(
    outcome(
      `${source}CREATE VIEW public.v AS SELECT 'public.s'::regclass::text AS x FROM public.s`,
    ),
    [],
  );
  assert.deepEqual(outcome(`CREATE VIEW public.v AS SELECT a FROM public.s; ${source}`), []);
});

test("calls, operators and casts without a match are refused, as PostgreSQL refuses them", () => {
  const view = (select: string) =>
    `${source}CREATE VIEW public.v AS SELECT ${select} AS x FROM public.s`;
  assert.deepEqual(outcome(view("abs(c)")), [
    "UndeclaredFunction: CREATE VIEW public.v function abs(text) does not exist. No function matches the given name and argument types. You might need to add explicit type casts.",
  ]);
  assert.deepEqual(outcome(view("a + c")), [
    "UndeclaredFunction: CREATE VIEW public.v operator does not exist: integer + text. No operator matches the given name and argument types. You might need to add explicit type casts.",
  ]);
  assert.deepEqual(outcome(view("-c")), [
    "UndeclaredFunction: CREATE VIEW public.v operator does not exist: - text. No operator matches the given name and argument types. You might need to add explicit type casts.",
  ]);
  assert.deepEqual(outcome(view("a::point")), [
    "IncompatibleChange: CREATE VIEW public.v cannot cast type integer to point",
  ]);
  assert.deepEqual(outcome(view("a = c")), [
    "UndeclaredFunction: CREATE VIEW public.v operator does not exist: integer = text. No operator matches the given name and argument types. You might need to add explicit type casts.",
  ]);
  // Literals, string casts and the casts of pg_cast are accepted.
  for (const select of ["abs('1')", "c::integer", "a::text", "a::boolean", "a + '1'", "text(a)"]) {
    assert.deepEqual(outcome(view(select)), [], select);
  }
  const overloaded = `CREATE FUNCTION public.f(a numeric, b double precision) RETURNS integer LANGUAGE sql RETURN 1;
    CREATE FUNCTION public.f(a double precision, b numeric) RETURNS text LANGUAGE sql RETURN 'x';
    CREATE FUNCTION public.g(a integer) RETURNS integer LANGUAGE sql RETURN a;`;
  assert.deepEqual(outcome(`${overloaded}${view("f(a, a)")}`), [
    "AmbiguousFunctionCall: CREATE VIEW public.v function f(integer, integer) is not unique. Could not choose a best candidate function. You might need to add explicit type casts.",
  ]);
  assert.deepEqual(outcome(`${overloaded}${view("g(c)")}`), [
    "UndeclaredFunction: CREATE VIEW public.v function g(text) does not exist. No function matches the given name and argument types. You might need to add explicit type casts.",
  ]);
});

test("every operator is resolved by the catalog: no match is refused", () => {
  const view = (select: string) =>
    `${source}CREATE VIEW public.v AS SELECT ${select} AS x FROM public.s`;
  const missing = (signature: string) => [
    `UndeclaredFunction: CREATE VIEW public.v operator does not exist: ${signature}. No operator matches the given name and argument types. You might need to add explicit type casts.`,
  ];
  assert.deepEqual(outcome(view("a === a")), missing("integer === integer"));
  assert.deepEqual(outcome(view("a @@ c")), missing("integer @@ text"));
  assert.deepEqual(outcome(view("c ^@ a")), missing("text ^@ integer"));
  assert.deepEqual(outcome(view("@-@ a")), missing("@-@ integer"));
  assert.deepEqual(outcome(view("a OPERATOR(pg_catalog.+) c")), missing("integer + text"));
  assert.deepEqual(outcome(view("OPERATOR(pg_catalog.-) c")), missing("- text"));
  for (const select of [
    "c ^@ 'a'",
    "c ~ 'a'",
    "c SIMILAR TO 'a%'",
    "c IS NFC NORMALIZED",
    "NORMALIZE(c, NFD)",
    "a OPERATOR(pg_catalog.+) 1",
    "a ISNULL",
    "a BETWEEN SYMMETRIC 2 AND 1",
  ]) {
    assert.deepEqual(outcome(view(select)), [], select);
  }
  // The model does not hold the operators of other schemas: the column is untyped, not refused.
  assert.deepEqual(outcome(view("a OPERATOR(other.+) c")), [
    "NotModelledYet: CREATE VIEW public.v column x has a type UncutSQL cannot infer (add a cast, such as x::text); this is not supported yet",
  ]);
});

test("a RETURN body needs an assignment cast to the declared result", () => {
  const body = (returns: string, expression: string) =>
    outcome(
      `${source}CREATE FUNCTION public.f(t text, i integer) RETURNS ${returns} LANGUAGE sql RETURN ${expression}`,
    );
  assert.deepEqual(body("integer", "t"), [
    "IncompatibleChange: Function public.f: return type mismatch in function declared to return integer. Actual return type is text.",
  ]);
  assert.deepEqual(body("integer", "'1'"), [
    "IncompatibleChange: Function public.f: return type mismatch in function declared to return integer. Actual return type is text.",
  ]);
  for (const [returns, expression] of [
    ["bigint", "i"],
    ["text", "i"],
    ["integer", "i"],
    ["integer", "t::integer"],
    ["boolean", "i = 1"],
  ] as const) {
    assert.deepEqual(body(returns, expression), [], `${returns} ${expression}`);
  }
});

test("AS EXECUTE is not modelled yet", () => {
  assert.deepEqual(diagnostics("CREATE TABLE public.t AS EXECUTE q"), [
    "NotModelledYet: CREATE TABLE public.t AS EXECUTE: prepared statements are not supported yet",
  ]);
});

test("the names of the query are checked", () => {
  const found = diagnostics("CREATE TABLE public.t AS SELECT a FROM public.missing");
  assert.equal(found.length, 1);
  assert.match(found[0]!, /^UndeclaredTable: /);
});

test("IF NOT EXISTS skips an existing table, a repeat without it is a collision", () => {
  const first = `${source}CREATE TABLE public.t AS SELECT a, b FROM public.s;\n`;
  assert.ok(
    columnsOf(`${first}CREATE TABLE IF NOT EXISTS public.t AS SELECT a, b FROM public.s`, "t"),
  );
  assert.match(
    diagnostics(`${first}CREATE TABLE public.t AS SELECT a, b FROM public.s`)[0]!,
    /^RelationNameCollision/,
  );
  assert.match(
    diagnostics(`${first}CREATE TABLE IF NOT EXISTS public.t AS SELECT a FROM public.s`)[0]!,
    /^IgnoredIfNotExists/,
  );
});

test("table properties and WITHOUT OIDS leave the columns alone", () => {
  assert.deepEqual(
    columnsOf(
      `${source}CREATE UNLOGGED TABLE public.t USING heap WITH (fillfactor = 70) TABLESPACE pg_default AS SELECT a FROM public.s WITH NO DATA`,
      "t",
    ),
    columnsOf(`${source}CREATE TABLE public.t AS SELECT a FROM public.s`, "t"),
  );
  assert.deepEqual(
    columnsOf(`${source}CREATE TABLE public.t WITHOUT OIDS AS SELECT a FROM public.s`, "t"),
    columnsOf(`${source}CREATE TABLE public.t AS SELECT a FROM public.s`, "t"),
  );
});

test("a temporary table is outside the model, and ON COMMIT DROP ends with the commit", () => {
  const result = replay(`${source}CREATE TEMP TABLE t AS SELECT a FROM public.s`);
  assert.ok(Result.isSuccess(result));
  assert.equal(
    result.success.tables.some((table) => table.name === "t"),
    false,
  );
  const created = flows(
    `${source}BEGIN;\nCREATE TEMP TABLE t ON COMMIT DROP AS SELECT a FROM public.s;\nCOMMIT`,
  );
  assert.deepEqual(
    created
      .slice(2)
      .flatMap((flow) =>
        flow._tag === "StructureFlow" ? flow.steps.map((step) => step._tag) : [],
      ),
    ["TableCreated", "TableDropped"],
  );
  assert.match(
    diagnostics(`${source}CREATE TABLE public.t ON COMMIT DROP AS SELECT a FROM public.s`)[0]!,
    /^InvalidTemporaryTable/,
  );
  assert.match(
    diagnostics(`${source}CREATE TEMP TABLE public.t AS SELECT a FROM public.s`)[0]!,
    /^InvalidTemporaryTable/,
  );
});

test("a temporary table reads another temporary table", () => {
  assert.ok(
    replay(
      `${source}CREATE TEMP TABLE t AS SELECT a, b FROM public.s;\nCREATE TEMP TABLE v AS SELECT a, b FROM t`,
    ),
  );
});

test("the flows are the creation, then an insert from the query", () => {
  const items = flows(`${source}CREATE TABLE public.t AS SELECT a, b FROM public.s`).slice(2);
  assert.deepEqual(
    items.map((flow) => flow._tag),
    ["StructureFlow", "DataFlow"],
  );
  const structure = items[0]!;
  const insert = items[1]!;
  assert.equal(structure._tag === "StructureFlow" && structure.steps[0]!._tag, "TableCreated");
  assert.deepEqual(
    structure._tag === "StructureFlow" &&
      structure.steps[0]!._tag === "TableCreated" &&
      structure.steps[0]!.columns.map((column) => column.content),
    [{ _tag: "Null" }, { _tag: "Null" }],
  );
  assert.equal(insert._tag === "DataFlow" && insert.write, "insert");
  assert.deepEqual(insert._tag === "DataFlow" && insert.target, { name: "t", schema: "public" });
  assert.deepEqual(insert._tag === "DataFlow" && insert.rows.sources, [
    { name: "s", schema: "public" },
  ]);
  assert.equal(items[0]!.statement, items[1]!.statement);
  assert.equal(items[0]!.statement, 2);
});

test("WITH NO DATA has no insert flow, nor has an existing table", () => {
  assert.deepEqual(
    flows(`${source}CREATE TABLE public.t AS SELECT a FROM public.s WITH NO DATA`)
      .slice(2)
      .map((flow) => flow._tag),
    ["StructureFlow"],
  );
  assert.deepEqual(
    flows(
      `${source}CREATE TABLE public.t AS SELECT a FROM public.s;\nCREATE TABLE IF NOT EXISTS public.t AS SELECT a FROM public.s`,
    )
      .slice(4)
      .map((flow) => flow._tag),
    ["StructureFlow"],
  );
});

test("the flows read the state before the statement", () => {
  const items = flows(
    `${source}WITH w AS (SELECT a FROM public.s) SELECT a INTO public.t FROM w`,
  ).slice(2);
  assert.deepEqual(
    items.map((flow) => flow._tag),
    ["StructureFlow", "DataFlow"],
  );
});

test("a temporary table reading a same-named permanent table reads the permanent one", () => {
  const sql = `CREATE TABLE public.t (a integer);\nCREATE TEMP TABLE t AS SELECT * FROM t`;
  const result = replay(sql);
  assert.ok(Result.isSuccess(result), String(Result.isFailure(result) && result.failure));
  const insert = flows(sql).find((flow) => flow._tag === "DataFlow");
  assert.deepEqual(insert?._tag === "DataFlow" && insert.target, { name: "t", schema: "pg_temp" });
  assert.deepEqual(insert?._tag === "DataFlow" && insert.rows.sources, [
    { name: "t", schema: "public" },
  ]);
});

test("a permanent table created beside a same-named temporary one is the target", () => {
  const sql = `CREATE TEMP TABLE t (a integer);\nCREATE TABLE t AS SELECT 1 AS a`;
  const result = replay(sql);
  assert.ok(Result.isSuccess(result), String(Result.isFailure(result) && result.failure));
  const insert = flows(sql).find((flow) => flow._tag === "DataFlow");
  assert.deepEqual(insert?._tag === "DataFlow" && insert.target, { name: "t", schema: "public" });
});

test("a query that reads through a CTE and joins types its columns", () => {
  assert.deepEqual(
    columnsOf(
      `${source}CREATE TABLE public.t AS SELECT s.a, u.d FROM public.s JOIN public.u ON s.a = u.a`,
      "t",
    )?.map((column) => column.type),
    [{ name: "integer" }, { modifiers: [8, 2], name: "numeric" }],
  );
});

test("the model of CREATE TABLE AS is the model of the equivalent CREATE TABLE", () => {
  const made = replay(`${source}CREATE TABLE public.t AS SELECT a, b, c FROM public.s`);
  const written = replay(`${source}CREATE TABLE public.t (a integer, b varchar(10), c text)`);
  assert.ok(Result.isSuccess(made) && Result.isSuccess(written));
  assert.deepEqual(made.success, written.success);
});

test("code generation sees the created columns", () => {
  const model = (sql: string) => {
    const result = replay(sql);
    assert.ok(Result.isSuccess(result));
    return Effect.runSync(resolveSemanticSchema(result.success)).schema.relations.find(
      ({ identity }) => identity.name === "t",
    );
  };
  const made = model(`${source}CREATE TABLE public.t AS SELECT a, b, c AS x FROM public.s`);
  const written = model(`${source}CREATE TABLE public.t (a integer, b varchar(10), x text)`);
  assert.ok(made && made.kind === "table" && "columns" in made);
  assert.deepEqual(made, written);
  assert.deepEqual(
    made.columns.map((column) => column.identity.key),
    ["a", "b", "x"],
  );
});

test("CHECK, default, generated and index expressions are refused by argument types", () => {
  const fn = "UndeclaredFunction";
  const noFunction = (place: string) =>
    `${fn}: ${place}: function abs(text) does not exist. No function matches the given name and argument types. You might need to add explicit type casts.`;
  const noOperator = (place: string) =>
    `${fn}: ${place}: operator does not exist: integer + text. No operator matches the given name and argument types. You might need to add explicit type casts.`;
  const table = (column: string, element = "") =>
    `CREATE TABLE public.x (i integer, t text${column}${element})`;
  const cases: readonly (readonly [string, string])[] = [
    [table(", CHECK (abs(t) > 0)"), noFunction("a CHECK constraint of table public.x")],
    [table(", CHECK ((i + t) > 0)"), noOperator("a CHECK constraint of table public.x")],
    [
      table(", CHECK (i::point IS NULL)"),
      "IncompatibleChange: a CHECK constraint of table public.x: cannot cast type integer to point",
    ],
    [
      `CREATE TABLE public.x (i integer DEFAULT abs('x'::text))`,
      noFunction("the default of column i"),
    ],
    [
      `CREATE TABLE public.x (i integer DEFAULT 1 + 'a'::text)`,
      noOperator("the default of column i"),
    ],
    [
      table(", g integer GENERATED ALWAYS AS (abs(t)) STORED"),
      noFunction("the generated expression of column g"),
    ],
    [`${table("")}; CREATE INDEX ON public.x ((i + t))`, noOperator("index public.x_expr_idx")],
    [
      `${table("")}; ALTER TABLE public.x ADD CONSTRAINT c CHECK (abs(t) > 0)`,
      noFunction("a CHECK constraint of table public.x"),
    ],
  ];
  for (const [sql, expected] of cases) {
    assert.deepEqual(outcome(sql), [expected], sql);
  }
  const valid = [
    table(", CHECK (abs(i) > 0)"),
    `CREATE TYPE public.e AS ENUM ('a', 'b'); CREATE TABLE public.x (v public.e CHECK (v = 'a'))`,
    table(", g integer GENERATED ALWAYS AS (abs(i)) STORED"),
    `${table("")}; CREATE INDEX ON public.x ((i + 1))`,
  ];
  for (const sql of valid) {
    assert.deepEqual(outcome(sql), [], sql);
  }
});
