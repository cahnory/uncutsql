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
    diagnostics(`${source}CREATE TABLE public.t AS SELECT current_user AS x FROM public.s`),
    [
      "NotModelledYet: CREATE TABLE public.t AS column x has a type UncutSQL cannot infer (add a cast, such as x::text); this is not supported yet",
    ],
  );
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
