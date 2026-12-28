// Every operator, resolved by the catalog (ADR 0057 Decision 2.6, PGE-06-3): their lowering in the
// data-flow model. Parsing is in `expression.test.ts`, typing in `query-result-types.test.ts`. The
// statements that declare operators (ADR 0073 Decisions 3.1 and 3.2, PGC-03-2) follow; the engine's
// messages for them are checked in `native/operators.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, DataFlow, SchemaDiffError, ValueExpression } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { withRoles } from "./declared-roles.ts";
import { lastFlow, verdict } from "./fit-verdict.ts";

const structure = `CREATE TABLE t (
  id integer PRIMARY KEY, c text, d text NOT NULL, n integer, ok boolean, j jsonb, ia integer[]
);`;
const flow = (sql: string): DataFlow => lastFlow(`${structure}${sql};`);
const t = { name: "t", schema: "public" };
const reads = (...names: string[]) => names.map((column) => ({ column, table: t }));
const shape = (where: string) => flow(`DELETE FROM t WHERE ${where}`).rows.shape;
const valueOf = (expression: string): ValueExpression =>
  flow(`UPDATE t SET ok = ${expression}`).assignments[0]!.value;

test("a regex, SIMILAR TO or other new predicate is an OpaqueCondition over its reads", () => {
  for (const where of [
    "c ~ 'x'",
    "c ~* 'x'",
    "c !~ 'x'",
    "c !~* 'x'",
    "c SIMILAR TO 'x%'",
    "c NOT SIMILAR TO 'x#%' ESCAPE '#'",
    "c ^@ 'x'",
    "c OPERATOR(pg_catalog.~) 'x'",
    "j @> '{}'",
    "ia && ARRAY[1]",
    "j @? '$.a'",
    "c IS NFC NORMALIZED",
    "ok IS UNKNOWN",
    "n BETWEEN SYMMETRIC 2 AND 1",
  ]) {
    const found = shape(where);
    assert.equal(found._tag, "Filtered", where);
    assert.equal(
      (found as { condition: { _tag: string } }).condition._tag,
      "OpaqueCondition",
      where,
    );
  }
  assert.deepEqual(shape("c ~ 'x'"), {
    _tag: "Filtered",
    condition: { _tag: "OpaqueCondition", reads: reads("c") },
  });
  // Combined, each operand keeps its own reads.
  assert.deepEqual(shape("c ~ 'x' AND NOT (j @> '{}')"), {
    _tag: "Filtered",
    condition: {
      _tag: "And",
      conditions: [
        { _tag: "OpaqueCondition", reads: reads("c") },
        { _tag: "Not", condition: { _tag: "OpaqueCondition", reads: reads("j") } },
      ],
    },
  });
});

test("only what reduces exactly to the existing vocabulary is lowered", () => {
  assert.equal((shape("c ISNULL") as { condition: { _tag: string } }).condition._tag, "IsNull");
  const notnull = (shape("c NOTNULL") as { condition: { negated: boolean } }).condition;
  assert.equal(notnull.negated, true);
  assert.equal((shape("c != 'x'") as { condition: { op: string } }).condition.op, "!=");
  // `OPERATOR(schema.op)` may name another schema's operator, so it is never the comparison.
  assert.equal(
    (shape("c OPERATOR(pg_catalog.=) 'x'") as { condition: { _tag: string } }).condition._tag,
    "OpaqueCondition",
  );
});

test("a value of a new operator is Opaque over the columns it reads", () => {
  for (const expression of ["c ~ 'x'", "c SIMILAR TO 'x'", "j @> '{}'", "c ^@ 'x'"]) {
    assert.equal(valueOf(expression)._tag, "Opaque", expression);
  }
  assert.deepEqual(valueOf("c ~ 'x'"), { _tag: "Opaque", reads: reads("c") });
  assert.notEqual(flow("UPDATE t SET c = c || d").assignments[0]!.value._tag, "Opaque");
  assert.equal(
    flow("UPDATE t SET c = c OPERATOR(pg_catalog.||) d").assignments[0]!.value._tag,
    "Opaque",
  );
});

test("a regex condition never proves a fit", () => {
  // `c` may be NULL and `d` may not: only a condition that excludes NULL could prove the write.
  const fits = (where: string) =>
    verdict(flow(`UPDATE t SET d = CASE WHEN ${where} THEN c ELSE 'b' END`), "d");
  assert.equal(fits("c ~ 'x'"), "MayNotFit");
  assert.equal(fits("c SIMILAR TO 'x%'"), "MayNotFit");
  assert.equal(fits("c !~* 'x'"), "MayNotFit");
  // The condition does not disturb a value that fits without it.
  assert.equal(
    verdict(flow("UPDATE t SET d = CASE WHEN c ~ 'x' THEN 'a' ELSE 'b' END"), "d"),
    "Fits",
  );
  const update = flow("UPDATE t SET d = c WHERE c ~ 'x'");
  assert.deepEqual(update.rows.shape, {
    _tag: "Filtered",
    condition: { _tag: "OpaqueCondition", reads: reads("c") },
  });
  assert.equal(verdict(update, "d"), "MayNotFit");
});

test("a subquery, row or array comparison is an OpaqueCondition and never proves a fit", () => {
  for (const where of [
    "c LIKE ANY (ARRAY['a%'])",
    "c ~ ALL (ARRAY['a'])",
    "n OPERATOR(pg_catalog.=) ANY (ia)",
    "n = ANY (ia)",
    "n IN (SELECT id FROM t)",
    "n <> ALL (SELECT id FROM t)",
    "(n, id) = (1, 2)",
    "ROW(n, id) < ROW(1, 2)",
    "(n, id) IN (SELECT n, id FROM t)",
    "(n, id) IS NULL",
    "(n, id) IS NOT NULL",
    "(n, id) IS DISTINCT FROM (1, 2)",
  ]) {
    const found = shape(where);
    assert.equal(found._tag, "Filtered", where);
    assert.equal(
      (found as { condition: { _tag: string } }).condition._tag,
      "OpaqueCondition",
      where,
    );
  }
  // `c` may be NULL and `d` may not: only a condition that excludes NULL could prove the write.
  const fits = (where: string) =>
    verdict(flow(`UPDATE t SET d = CASE WHEN ${where} THEN c ELSE 'b' END`), "d");
  assert.equal(fits("c = ANY (ARRAY['a'])"), "MayNotFit");
  assert.equal(fits("c IN (SELECT d FROM t)"), "MayNotFit");
  assert.equal(fits("(c, d) = ('a', 'b')"), "MayNotFit");
  assert.equal(fits("(c, d) IS NOT NULL"), "MayNotFit");
});

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const model = (sql: string): DatabaseSchema =>
  Effect.runSync(toDatabaseSchema(parse(withRoles(sql))));

/** The diagnostics of `sql`, as `[code, message]`. */
const refusals = (sql: string): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(withRoles(sql)))));
  return Result.isFailure(result)
    ? (result.failure as SchemaDiffError).diagnostics.map((item) => [item.code, item.message])
    : [];
};

const accepted = (sql: string) => assert.deepEqual(refusals(sql), [], sql);
const refused = (sql: string, code: string, text: string) => {
  const [first, ...rest] = refusals(sql);
  assert.ok(first !== undefined, `${sql} is refused`);
  assert.equal(rest.length, 0, `${sql}: ${JSON.stringify(rest)}`);
  assert.equal(first[0], code, sql);
  assert.ok(first[1].includes(text), `${sql}: ${first[1]}`);
};

const eq = "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int)";
const names = (database: DatabaseSchema) =>
  (database.operators ?? []).map((item) => `${item.identity.schema}.${item.identity.name}`);

test("operator statements parse and are written back canonically", () => {
  for (const [sql, written] of [
    [eq, "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = INTEGER, RIGHTARG = INTEGER)"],
    [
      "create operator s.=== (procedure = f, rightarg = int)",
      "CREATE OPERATOR s.=== (FUNCTION = f, RIGHTARG = INTEGER)",
    ],
    [
      "CREATE OPERATOR === (FUNCTION = f, LEFTARG = int, RIGHTARG = int, COMMUTATOR = OPERATOR(s.!==), NEGATOR = !==, RESTRICT = eqsel, JOIN = s.j, HASHES, MERGES)",
      "CREATE OPERATOR === (FUNCTION = f, LEFTARG = INTEGER, RIGHTARG = INTEGER, COMMUTATOR = OPERATOR(s.!==), NEGATOR = !==, RESTRICT = eqsel, JOIN = s.j, HASHES, MERGES)",
    ],
    [
      "CREATE OPERATOR === (FUNCTION = f, LEFTARG = int, RIGHTARG = int, SORT1 = <, LTCMP = <)",
      "CREATE OPERATOR === (FUNCTION = f, LEFTARG = INTEGER, RIGHTARG = INTEGER, MERGES)",
    ],
    [
      "CREATE OPERATOR === (FUNCTION = f, LEFTARG = int, RIGHTARG = int, COMMUTATOR = OPERATOR(===))",
      "CREATE OPERATOR === (FUNCTION = f, LEFTARG = INTEGER, RIGHTARG = INTEGER, COMMUTATOR = ===)",
    ],
    ["ALTER OPERATOR ===(int, int) OWNER TO r", "ALTER OPERATOR ===(INTEGER, INTEGER) OWNER TO r"],
    [
      "ALTER OPERATOR s.!!!(NONE, int) SET SCHEMA t",
      "ALTER OPERATOR s.!!!(NONE, INTEGER) SET SCHEMA t",
    ],
    [
      "ALTER OPERATOR ===(int, int) SET (RESTRICT = NONE, JOIN = j, COMMUTATOR = ===, NEGATOR = !==, HASHES, MERGES)",
      "ALTER OPERATOR ===(INTEGER, INTEGER) SET (RESTRICT = NONE, JOIN = j, COMMUTATOR = ===, NEGATOR = !==, HASHES, MERGES)",
    ],
    [
      "DROP OPERATOR IF EXISTS ===(int, int), s.!!!(NONE, int) CASCADE",
      "DROP OPERATOR IF EXISTS ===(INTEGER, INTEGER), s.!!!(NONE, INTEGER) CASCADE",
    ],
    ["DROP OPERATOR ===(int, int) RESTRICT", "DROP OPERATOR ===(INTEGER, INTEGER)"],
  ] as const) {
    assert.equal(format(sql), `${written};`, sql);
  }
  // The AST keeps the canonical word: PROCEDURE and the obsolete attributes read as FUNCTION and MERGES.
  assert.deepEqual(
    parse("CREATE OPERATOR s.=== (PROCEDURE = f, RIGHTARG = int, SORT2 = <)").at(0),
    {
      _tag: "CreateOperator",
      function: { name: "f" },
      merges: true,
      name: "===",
      right: { type: { name: "integer" } },
      schema: "s",
    },
  );
});

test("operator statements outside the grammar are parse errors", () => {
  for (const bad of [
    "CREATE OPERATOR === ()",
    "CREATE OPERATOR === (FUNCTION = f, UNKNOWN = int)",
    "CREATE OPERATOR === (FUNCTION = f, HASHES = true)",
    "CREATE OPERATOR === (FUNCTION f)",
    "CREATE OPERATOR === FUNCTION = f",
    "ALTER OPERATOR ===(int, int)",
    "ALTER OPERATOR ===(int, int) SET ()",
    "ALTER OPERATOR ===(int, int) SET (FUNCTION = f)",
    "ALTER OPERATOR ===(int, int) SET (LEFTARG = int)",
    "ALTER OPERATOR ===(int, int) RENAME TO !==",
    "ALTER OPERATOR ===(int) OWNER TO r",
    "DROP OPERATOR ===(int, NONE)",
    "DROP OPERATOR ===(NONE, NONE)",
    "DROP OPERATOR ===(int)",
    "DROP OPERATOR",
    "DROP OPERATOR ===(int, int) CASCADE RESTRICT",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(schemaDocument.decode(bad)))), bad);
  }
});

test("an operator is a model entry with its function, links and flags", () => {
  const database = model(
    `CREATE FUNCTION ne(integer, integer) RETURNS boolean LANGUAGE sql AS 'SELECT $1 <> $2' IMMUTABLE;
     CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int, NEGATOR = !==, RESTRICT = eqsel, JOIN = eqjoinsel, HASHES, MERGES);
     CREATE OPERATOR !== (FUNCTION = ne, LEFTARG = int, RIGHTARG = int, NEGATOR = ===);`,
  );
  assert.deepEqual(names(database), ["public.!==", "public.==="]);
  const [negated, equal] = database.operators!;
  assert.deepEqual(equal?.definition, {
    "postgresql:function": { name: "int4eq", schema: "pg_catalog" },
    "postgresql:hashes": true,
    "postgresql:join": { name: "eqjoinsel", schema: "pg_catalog" },
    "postgresql:merges": true,
    "postgresql:negator": { name: "!==", schema: "public" },
    "postgresql:restrict": { name: "eqsel", schema: "pg_catalog" },
  });
  assert.deepEqual(negated?.definition, {
    "postgresql:function": { name: "ne", schema: "public" },
    "postgresql:negator": { name: "===", schema: "public" },
  });
  assert.deepEqual(equal?.left, { name: "integer" });
  assert.deepEqual(equal?.right, { name: "integer" });
  // A prefix operator has no left type.
  const prefix = model("CREATE OPERATOR !!! (FUNCTION = int4um, RIGHTARG = int)").operators![0]!;
  assert.equal(prefix.left, undefined);
});

test("a COMMUTATOR or NEGATOR that does not exist makes a shell, which a later CREATE completes", () => {
  const shell = model(`${eq.replace(")", ", COMMUTATOR = ====)")};`).operators!;
  assert.equal(shell.length, 2);
  const made = shell.find((item) => item.identity.name === "====")!;
  assert.deepEqual(made.definition, { "postgresql:commutator": { name: "===", schema: "public" } });
  const completed = model(
    `${eq.replace(")", ", COMMUTATOR = ====)")}; CREATE OPERATOR ==== (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int, COMMUTATOR = ===);`,
  ).operators!;
  assert.deepEqual(
    completed.map((item) => [item.identity.name, Object.keys(item.definition).toSorted()]),
    [
      ["====", ["postgresql:commutator", "postgresql:function"]],
      ["===", ["postgresql:commutator", "postgresql:function"]],
    ],
  );
  // Dropping an operator clears the links that point to it.
  const dropped = model(
    `${eq.replace(")", ", COMMUTATOR = ====)")}; DROP OPERATOR ===(int, int);`,
  ).operators!;
  assert.deepEqual(
    dropped.map((item) => item.definition),
    [{}],
  );
});

test("CREATE OPERATOR checks what PostgreSQL checks", () => {
  refused(
    "CREATE OPERATOR === (LEFTARG = int, RIGHTARG = int)",
    "IncompatibleChange",
    "operator function must be specified",
  );
  refused(
    "CREATE OPERATOR === (FUNCTION = int4eq)",
    "IncompatibleChange",
    "operator argument types must be specified",
  );
  refused(
    "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int)",
    "IncompatibleChange",
    "operator right argument type must be specified",
  );
  refused(
    "CREATE OPERATOR === (FUNCTION = nosuch, LEFTARG = int, RIGHTARG = int)",
    "UndeclaredFunction",
    "function nosuch(integer, integer) does not exist",
  );
  refused(
    "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = nosuch, RIGHTARG = int)",
    "UndeclaredType",
    "nosuch",
  );
  refused(
    `${eq.replace(")", ", RESTRICT = nosuch)")}`,
    "UndeclaredFunction",
    "function nosuch(internal, oid, internal, integer) does not exist",
  );
  refused(
    `${eq.replace(")", ", RESTRICT = int4pl)")}`,
    "UndeclaredFunction",
    "function int4pl(internal",
  );
  refused(
    "CREATE OPERATOR === (FUNCTION = int4pl, LEFTARG = int, RIGHTARG = int, HASHES)",
    "IncompatibleChange",
    "only boolean operators can hash",
  );
  refused(
    "CREATE OPERATOR === (FUNCTION = int4um, RIGHTARG = int, COMMUTATOR = ===)",
    "IncompatibleChange",
    "only binary operators can have commutators",
  );
  refused(`${eq}; ${eq}`, "DuplicateOperator", "operator === already exists");
  refused(
    "CREATE OPERATOR nosch.=== (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int)",
    "UndeclaredNamespace",
    "nosch",
  );
  accepted(
    `${eq}; CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = bigint)`.replace(
      "int4eq, LEFTARG = int, RIGHTARG = bigint",
      "int48eq, LEFTARG = int, RIGHTARG = bigint",
    ),
  );
});

test("ALTER and DROP OPERATOR name an operator that exists", () => {
  refused(
    "ALTER OPERATOR ===(int, int) OWNER TO CURRENT_USER",
    "UndeclaredOperator",
    "operator does not exist",
  );
  refused("DROP OPERATOR ===(int, int)", "UndeclaredOperator", "operator does not exist");
  accepted("DROP OPERATOR IF EXISTS ===(int, int)");
  accepted("DROP OPERATOR IF EXISTS ===(nosuch, int)");
  refused("DROP OPERATOR =(int, int)", "DependentObject", "required by the database system");
  accepted(
    `${eq}; ALTER OPERATOR ===(int, int) OWNER TO CURRENT_USER; ALTER OPERATOR ===(int, int) SET (RESTRICT = eqsel, JOIN = eqjoinsel, HASHES, MERGES); DROP OPERATOR ===(int, int);`,
  );
  refused(
    `${eq}; ALTER OPERATOR ===(int, int) SET (RESTRICT = int4pl)`,
    "UndeclaredFunction",
    "int4pl",
  );
  const moved = model(`${eq}; CREATE SCHEMA s; ALTER OPERATOR ===(int, int) SET SCHEMA s;`);
  assert.deepEqual(names(moved), ["s.==="]);
  refused(
    `${eq}; CREATE SCHEMA s; CREATE OPERATOR s.=== (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int); ALTER OPERATOR ===(int, int) SET SCHEMA s;`,
    "DuplicateOperator",
    "already exists in schema",
  );
});

test("DROP FUNCTION, DROP TYPE and DROP SCHEMA of what an operator uses", () => {
  const fn =
    "CREATE FUNCTION f(integer, integer) RETURNS boolean LANGUAGE sql AS 'SELECT $1 = $2';";
  const op = "CREATE OPERATOR === (FUNCTION = f, LEFTARG = integer, RIGHTARG = integer);";
  refused(`${fn} ${op} DROP FUNCTION f(integer, integer)`, "DependentObject", "operator");
  assert.deepEqual(
    model(`${fn} ${op} DROP FUNCTION f(integer, integer) CASCADE`).operators ?? [],
    [],
  );
  assert.deepEqual(
    model(`${fn} ${op} ALTER FUNCTION f(integer, integer) RENAME TO g`).operators?.[0]?.definition,
    { "postgresql:function": { name: "g", schema: "public" } },
  );
  const enumFn =
    "CREATE TYPE t AS ENUM ('a'); CREATE FUNCTION g(t, t) RETURNS boolean LANGUAGE sql AS 'SELECT true'; CREATE OPERATOR === (FUNCTION = g, LEFTARG = t, RIGHTARG = t);";
  refused(`${enumFn} DROP TYPE t`, "DependentObject", "depends on type");
  assert.deepEqual(model(`${enumFn} DROP TYPE t CASCADE`).operators ?? [], []);
  const inSchema =
    "CREATE SCHEMA s; CREATE FUNCTION f(integer, integer) RETURNS boolean LANGUAGE sql AS 'SELECT $1 = $2'; CREATE OPERATOR s.=== (FUNCTION = f, LEFTARG = integer, RIGHTARG = integer);";
  refused(`${inSchema} DROP SCHEMA s`, "DependentObject", "operator");
  assert.deepEqual(model(`${inSchema} DROP SCHEMA s CASCADE`).operators ?? [], []);
  assert.deepEqual(names(model(`${inSchema} ALTER SCHEMA s RENAME TO r`)), ["r.==="]);
});

test("a model that holds an operator is written and replays to itself; a shell alone is refused", () => {
  const database = model(
    `${eq.replace(")", ", COMMUTATOR = ====, RESTRICT = eqsel)")}; ALTER OPERATOR ===(int, int) OWNER TO r;
     CREATE FUNCTION isz(integer) RETURNS boolean LANGUAGE sql AS 'SELECT $1 = 0';
     CREATE OPERATOR !!! (FUNCTION = isz, RIGHTARG = int, NEGATOR = !!!!);`,
  );
  const written = Effect.runSync(fromDatabaseSchema(JSON.parse(JSON.stringify(database))));
  assert.ok(written.some((statement) => statement._tag === "CreateOperator"));
  assert.ok(written.some((statement) => statement._tag === "AlterOperatorOwner"));
  assert.ok(
    Result.isSuccess(
      Effect.runSync(Effect.result(fromDatabaseSchema(JSON.parse(JSON.stringify(database))))),
    ),
  );
  // PostgreSQL has no statement that creates a shell alone.
  const shells = (database.operators ?? []).filter(
    (item) => item.definition["postgresql:function"] === undefined,
  );
  assert.ok(shells.length > 0);
  const refusedShell = Effect.runSync(
    Effect.result(
      fromDatabaseSchema(JSON.parse(JSON.stringify({ ...database, operators: shells }))),
    ),
  );
  assert.ok(Result.isFailure(refusedShell));
});

test("schema dependencies: an operator needs its schema and declares the shells it links", () => {
  const dependencies = (sql: string) =>
    dialect.schemaDependencies!(Effect.runSync(dialect.parse(sql)));
  const needs = (sql: string) =>
    dependencies(sql).needs.map((item) => [item.key.kind, item.key.key]);
  const declares = (sql: string) => dependencies(sql).declares.map((item) => item.kind);
  assert.deepEqual(needs(eq), []);
  assert.deepEqual(needs(eq.replace("===", "s.===")), [["schema", "s"]]);
  assert.deepEqual(declares(eq.replace(")", ", NEGATOR = !==)")), ["operator", "operator"]);
  assert.deepEqual(
    needs("ALTER OPERATOR ===(int, int) OWNER TO r").map(([kind]) => kind),
    ["operator"],
  );
});

// ADR 0073 Decisions 3.3 and 3.4 (PGC-03-3): declared and extension operators type like built-in ones.
test("declared operators are resolved where an expression is typed", () => {
  const table = "CREATE TABLE t (a integer, b bigint);";
  const view = (expression: string) =>
    `${table} CREATE VIEW v AS SELECT ${expression} AS x FROM t;`;
  accepted(
    `${eq}; ${table} CREATE VIEW v AS SELECT a === a AS x FROM t; ALTER TABLE t ADD CHECK (a === 1)`,
  );
  // An operator no declaration holds is refused, as PostgreSQL does.
  refused(
    `${eq}; ${view("a ==== a")}`,
    "UndeclaredFunction",
    "operator does not exist: integer ==== integer",
  );
  // `OPERATOR(schema.op)` resolves in that schema.
  accepted(`${eq}; ${view("a OPERATOR(public.===) a")}`);
  accepted(`CREATE SCHEMA s; ${eq.replace("=== (", "s.=== (")}; ${view("a OPERATOR(s.===) a")}`);
  refused(`${eq}; ${view("a OPERATOR(s.===) a")}`, "UndeclaredFunction", "operator does not exist");
  refused(
    `${eq}; ${view("a OPERATOR(public.====) a")}`,
    "UndeclaredFunction",
    "operator does not exist",
  );
  // An operator of another schema is not on the search path.
  refused(
    `CREATE SCHEMA s; ${eq.replace("=== (", "s.=== (")}; ${view("a === a")}`,
    "UndeclaredFunction",
    "operator does not exist: integer === integer",
  );
  // A built-in operator of the same signature hides a declared one.
  accepted(
    `CREATE OPERATOR + (FUNCTION = int4pl, LEFTARG = int, RIGHTARG = int); ${view("a + a")}`,
  );
});

test("a call that resolves to a shell is refused with PostgreSQL's message", () => {
  const shell = `${eq.replace(")", ", COMMUTATOR = ====)")}; CREATE TABLE t (a integer);`;
  refused(
    `${shell} CREATE VIEW v AS SELECT a ==== a AS x FROM t`,
    "UndeclaredOperator",
    "operator is only a shell: integer ==== integer",
  );
  refused(
    `${shell} CREATE VIEW v AS SELECT a OPERATOR(public.====) a AS x FROM t`,
    "UndeclaredOperator",
    "operator is only a shell: integer public.==== integer",
  );
});

test("a declared extension that the catalog does not list leaves unresolved operators unrefused", () => {
  const view = "CREATE TABLE t (a integer); CREATE VIEW v AS SELECT a ==== a AS x FROM t;";
  refused(view, "UndeclaredFunction", "operator does not exist");
  // The operator is not refused: its column is untyped, which a view reports as not modelled yet.
  refused(`CREATE EXTENSION some_unlisted_ext; ${view}`, "NotModelledYet", "cannot infer");
  // A catalog extension's operators are known: pgvector's distance is a double precision.
  const vector = "CREATE EXTENSION vector; CREATE TABLE e (v vector(3));";
  accepted(
    `${vector} CREATE VIEW d AS SELECT v <-> v AS x FROM e; CREATE TABLE r (c double precision); INSERT INTO r SELECT v <-> v FROM e`,
  );
});

// Dependents of a declared operator (ADR 0073 Decision 2.6, PGC-03-4).
const base =
  "CREATE FUNCTION eqf(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 = $2';" +
  " CREATE OPERATOR === (FUNCTION = eqf, LEFTARG = integer, RIGHTARG = integer);" +
  " CREATE TABLE u (a integer, b integer);";
const used = [
  ["a view", "CREATE VIEW v AS SELECT a FROM u WHERE a === b", "view public.v"],
  ["a default", "CREATE TABLE w (x boolean DEFAULT (1 === 1))", "the default of column x"],
  ["a CHECK", "CREATE TABLE w (x integer, CONSTRAINT c CHECK (x === 1))", "check constraint c"],
  ["an index", "CREATE INDEX i ON u (a) WHERE a === b", "index i"],
  ["an index expression", "CREATE INDEX i ON u ((a === b))", "index i"],
  [
    "a materialized view",
    "CREATE MATERIALIZED VIEW v AS SELECT a FROM u WHERE a === b",
    "materialized view public.v",
  ],
  [
    "a generated column",
    "CREATE TABLE w (x integer, y boolean GENERATED ALWAYS AS (x === 1) STORED)",
    "generated column y",
  ],
] as const;

test("DROP OPERATOR refuses what a stored expression uses, and CASCADE drops the users", () => {
  for (const [what, use, text] of used) {
    refused(
      `${base} ${use}; DROP OPERATOR ===(integer, integer)`,
      "DependentObject",
      `cannot drop operator ===(integer,integer) because other objects depend on it (${text}`,
    );
    const after = model(`${base} ${use}; DROP OPERATOR ===(integer, integer) CASCADE`);
    assert.deepEqual(after.operators ?? [], [], what);
  }
  const dropped = (use: string) =>
    model(`${base} ${use}; DROP OPERATOR ===(integer, integer) CASCADE`);
  assert.deepEqual(dropped(used[0][1]).views ?? [], []);
  assert.deepEqual(
    dropped(used[1][1]).tables.find((item) => item.identity.name === "w")?.columns?.[0]
      ?.constraints,
    [],
  );
  assert.deepEqual(
    dropped(used[2][1]).tables.find((item) => item.identity.name === "w")?.constraints,
    [],
  );
  assert.deepEqual(
    dropped(used[3][1]).tables.find((item) => item.identity.name === "u")?.indexes ?? [],
    [],
  );
  assert.deepEqual(
    dropped(used[6][1])
      .tables.find((item) => item.identity.name === "w")
      ?.columns?.map((column) => column.name),
    ["x"],
  );
  // A domain's CHECK is not dropped with CASCADE in this model.
  const domain = `${base} CREATE DOMAIN d AS integer CHECK (VALUE === 1);`;
  refused(`${domain} DROP OPERATOR ===(integer, integer)`, "DependentObject", "check constraint");
  refused(
    `${domain} DROP OPERATOR ===(integer, integer) CASCADE`,
    "DependentObject",
    "CASCADE does not drop it",
  );
  // A prefix operator and a qualified use are found, a built-in one is not.
  const prefix = `${base} CREATE OPERATOR !!! (FUNCTION = int4um, RIGHTARG = int);`;
  refused(
    `${prefix} CREATE VIEW v AS SELECT !!! a FROM u; DROP OPERATOR !!!(NONE, integer)`,
    "DependentObject",
    "view public.v",
  );
  refused(
    `${base} CREATE VIEW v AS SELECT a OPERATOR(public.===) b FROM u; DROP OPERATOR ===(integer, integer)`,
    "DependentObject",
    "view public.v",
  );
  accepted(
    `${base} CREATE VIEW v AS SELECT a OPERATOR(pg_catalog.=) b FROM u; DROP OPERATOR ===(integer, integer)`,
  );
  accepted(`${base} CREATE VIEW v AS SELECT a = b FROM u; DROP OPERATOR ===(integer, integer)`);
});

test("DROP FUNCTION CASCADE of an operator's function drops the operator and its users", () => {
  const sql = `${base} CREATE VIEW v AS SELECT a FROM u WHERE a === b;`;
  refused(`${sql} DROP FUNCTION eqf(integer, integer)`, "DependentObject", "operator");
  const after = model(`${sql} DROP FUNCTION eqf(integer, integer) CASCADE`);
  assert.deepEqual(after.operators ?? [], []);
  assert.deepEqual(after.views ?? [], []);
  // An SQL-standard body that uses the operator goes with it.
  const body = `${base} CREATE FUNCTION g(integer) RETURNS boolean LANGUAGE sql BEGIN ATOMIC SELECT $1 === 1; END;`;
  refused(`${body} DROP OPERATOR ===(integer, integer)`, "DependentObject", "function");
  const gone = model(`${body} DROP OPERATOR ===(integer, integer) CASCADE`);
  assert.deepEqual(
    (gone.functions ?? []).map((item) => item.name),
    ["eqf"],
  );
});

test("ALTER OPERATOR SET SCHEMA keeps the uses meaning the operator", () => {
  const use = `${base} CREATE SCHEMA s; CREATE VIEW v AS SELECT a === b AS r, a OPERATOR(public.===) b AS q FROM u;`;
  const moved = model(`${use} ALTER OPERATOR ===(integer, integer) SET SCHEMA s`);
  assert.deepEqual(names(moved), ["s.==="]);
  const text = fromDatabaseSchema(moved);
  const sql = Effect.runSync(Effect.result(text));
  assert.ok(Result.isSuccess(sql));
  const written = String(
    Effect.runSync(
      schemaDocument.encode(Result.isSuccess(sql) ? sql.success : (undefined as never)),
    ),
  );
  assert.ok(written.includes("OPERATOR(s.===)"), written);
  assert.ok(!written.includes("OPERATOR(public.===)"), written);
  // Moved again, the uses follow; the move to `public` leaves the plain form.
  const back = model(
    `${use} ALTER OPERATOR ===(integer, integer) SET SCHEMA s; ALTER OPERATOR s.===(integer, integer) SET SCHEMA public`,
  );
  assert.deepEqual(names(back), ["public.==="]);
  const plain = Effect.runSync(fromDatabaseSchema(back));
  const plainText = String(Effect.runSync(schemaDocument.encode(plain as never)));
  assert.ok(plainText.includes("a === b AS q"), plainText);
  // A name a built-in operator also has cannot be told, and refuses the move.
  const plus =
    "CREATE FUNCTION pf(text, text) RETURNS text LANGUAGE sql AS 'SELECT $1'; CREATE SCHEMA s;" +
    " CREATE OPERATOR + (FUNCTION = pf, LEFTARG = text, RIGHTARG = text);";
  refused(
    `${plus} CREATE TABLE u (a integer); CREATE VIEW v AS SELECT a + a FROM u; ALTER OPERATOR +(text, text) SET SCHEMA s`,
    "NotModelledYet",
    "view public.v",
  );
});
