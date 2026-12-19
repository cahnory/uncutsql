// ADR 0061 Decision 9.1, PGO-07-1: CREATE [OR REPLACE] AGGREGATE in both syntaxes, the model of an
// aggregate and the checks of its support functions, INITCOND and SORTOP. The native twin is
// tests/native/aggregates.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseFunction, DatabaseSchema } from "@uncutsql/core";

import {
  fromDatabaseSchema,
  functionDependents,
  lowerMigration,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf, upMigration } from "./workflow.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const failure = (sql: string): string => {
  const result = Effect.runSync(Effect.result(schemaDocument.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} is rejected`);
  return String(result.failure);
};
const outcome = (sql: string) => Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
const convert = (sql: string): DatabaseSchema => {
  const result = outcome(sql);
  assert.ok(Result.isSuccess(result), `${sql} maps to a model`);
  return result.success;
};
const only = (sql: string): DatabaseFunction => {
  const found = convert(sql).functions ?? [];
  assert.equal(found.length, 1);
  return found[0]!;
};
const problems = (sql: string): { code: string; message: string }[] => {
  const result = outcome(sql);
  assert.ok(Result.isFailure(result), `${sql} is refused`);
  return result.failure.diagnostics.map(({ code, message }) => ({ code, message }));
};
const refusal = (sql: string) => problems(sql)[0]!;

test("CREATE AGGREGATE forms round-trip", () => {
  for (const sql of [
    "CREATE AGGREGATE a(INTEGER) (SFUNC = int4pl, STYPE = INTEGER)",
    "CREATE OR REPLACE AGGREGATE public.a(INTEGER) (SFUNC = int4pl, STYPE = INTEGER)",
    "CREATE AGGREGATE a(x INTEGER, IN y INTEGER) (SFUNC = int4pl, STYPE = INTEGER)",
    "CREATE AGGREGATE a(*) (SFUNC = int8inc, STYPE = BIGINT, INITCOND = '0')",
    "CREATE AGGREGATE a(INTEGER) (SFUNC = int4pl, STYPE = INTEGER, SSPACE = 4, FINALFUNC = int4abs, FINALFUNC_MODIFY = SHAREABLE, COMBINEFUNC = int4pl, INITCOND = '1', PARALLEL = SAFE)",
    "CREATE AGGREGATE a(INTEGER) (SFUNC = int4pl, STYPE = INTEGER, MSFUNC = int4pl, MINVFUNC = int4mi, MSTYPE = INTEGER, MSSPACE = -1, MFINALFUNC = int4abs, MFINALFUNC_EXTRA = FALSE, MFINALFUNC_MODIFY = READ_WRITE, MINITCOND = '2')",
    "CREATE AGGREGATE a(INTEGER) (SFUNC = int4pl, STYPE = INTEGER, FINALFUNC = int4abs, FINALFUNC_EXTRA, SORTOP = >)",
    "CREATE AGGREGATE a(INTEGER) (SFUNC = int4larger, STYPE = INTEGER, SORTOP = OPERATOR(pg_catalog.<))",
    "CREATE AGGREGATE a(FLOAT ORDER BY ANYELEMENT) (SFUNC = ordered_set_transition, STYPE = INTERNAL, FINALFUNC = percentile_disc_final, FINALFUNC_EXTRA)",
    "CREATE AGGREGATE a(ORDER BY ANYELEMENT) (SFUNC = ordered_set_transition, STYPE = INTERNAL, FINALFUNC = mode_final, FINALFUNC_EXTRA)",
    "CREATE AGGREGATE a(IN f FLOAT ORDER BY IN v ANYELEMENT) (SFUNC = ordered_set_transition, STYPE = INTERNAL, FINALFUNC = percentile_disc_final)",
    `CREATE AGGREGATE a(VARIADIC "any" ORDER BY VARIADIC "any") (SFUNC = ordered_set_transition_multi, STYPE = INTERNAL, FINALFUNC = rank_final, FINALFUNC_EXTRA, HYPOTHETICAL)`,
    "CREATE AGGREGATE a (BASETYPE = INTEGER, SFUNC = int4pl, STYPE = INTEGER, INITCOND = '0', SORTOP = >)",
    'CREATE OR REPLACE AGGREGATE a (BASETYPE = "any", SFUNC = int8inc, STYPE = BIGINT, INITCOND = 0)',
  ]) {
    const once = format(sql).replace(/FLOAT/g, "DOUBLE PRECISION");
    assert.equal(once, `${sql.replace(/FLOAT/g, "DOUBLE PRECISION")};`);
    assert.deepEqual(parse(once), parse(sql.replace(/FLOAT/g, "DOUBLE PRECISION")));
  }
  // Names of options are not case-sensitive; the canonical print is upper case.
  assert.equal(
    format(
      "create aggregate a(int) (sfunc = int4pl, stype = int, parallel = safe, hypothetical = false)",
    ),
    "CREATE AGGREGATE a(INTEGER) (SFUNC = int4pl, STYPE = INTEGER, PARALLEL = SAFE, HYPOTHETICAL = FALSE);",
  );
  assert.match(
    failure("CREATE AGGREGATE a(INTEGER DEFAULT 1) (SFUNC = int4pl, STYPE = INTEGER)"),
    /./,
  );
  assert.match(
    failure("CREATE AGGREGATE a(* ORDER BY INTEGER) (SFUNC = int4pl, STYPE = INTEGER)"),
    /./,
  );
  assert.match(
    failure("CREATE AGGREGATE a(INTEGER) (SFUNC = int4pl, STYPE = INTEGER, BOGUS = 1)"),
    /BOGUS|bogus/,
  );
  assert.match(failure("CREATE AGGREGATE a(INTEGER) ()"), /./);
  assert.match(failure("CREATE AGGREGATE a(SFUNC = int4pl, STYPE = INTEGER)"), /BASETYPE/);
});

test("an aggregate is a functions entry with kind aggregate", () => {
  const plain = only("CREATE AGGREGATE a(integer) (SFUNC = int4pl, STYPE = integer)");
  assert.equal(plain.definition["kind"], "aggregate");
  assert.deepEqual(plain.signature, [{ name: "integer" }]);
  assert.deepEqual(plain.definition["sfunc"], { name: "int4pl", schema: "pg_catalog" });
  assert.deepEqual(plain.definition["returns"], { type: { name: "integer" } });
  // Defaults are absent: SSPACE 0, PARALLEL UNSAFE, the FINALFUNC_MODIFY of the kind.
  assert.deepEqual(
    only(
      "CREATE AGGREGATE a(integer) (SFUNC = int4pl, STYPE = integer, SSPACE = 0, PARALLEL = UNSAFE, FINALFUNC_MODIFY = READ_ONLY, FINALFUNC_EXTRA = FALSE)",
    ),
    plain,
  );
  assert.deepEqual(
    only("CREATE AGGREGATE a(*) (SFUNC = int8inc, STYPE = bigint, INITCOND = '0')").signature,
    [],
  );
  // The BASETYPE form is stored as the new one is; BASETYPE = ANY has no argument.
  assert.deepEqual(
    only("CREATE AGGREGATE a(BASETYPE = integer, SFUNC = int4pl, STYPE = integer)"),
    plain,
  );
  assert.deepEqual(
    only("CREATE AGGREGATE a(BASETYPE = ANY, SFUNC = int8inc, STYPE = bigint, INITCOND = '0')"),
    only("CREATE AGGREGATE a(*) (SFUNC = int8inc, STYPE = bigint, INITCOND = '0')"),
  );
  // Options come in any order, and the last of a name wins.
  assert.deepEqual(
    only("CREATE AGGREGATE a(integer) (STYPE = integer, SFUNC = int4larger, SFUNC = int4pl)"),
    plain,
  );
  const full = only(
    "CREATE AGGREGATE a(integer) (SFUNC = int4pl, STYPE = integer, SSPACE = 4, FINALFUNC = int4abs, FINALFUNC_MODIFY = SHAREABLE, COMBINEFUNC = int4pl, INITCOND = '1', MSFUNC = int4pl, MINVFUNC = int4mi, MSTYPE = integer, MSSPACE = 8, MFINALFUNC = int4abs, MFINALFUNC_MODIFY = READ_WRITE, MINITCOND = '2', SORTOP = >, PARALLEL = SAFE)",
  ).definition;
  assert.deepEqual(
    [
      full["sspace"],
      full["finalfuncModify"],
      full["mfinalfuncModify"],
      full["parallel"],
      full["initcond"],
      full["minitcond"],
      full["msspace"],
    ],
    [4, "shareable", "read_write", "safe", "1", "2", 8],
  );
  assert.deepEqual(full["sortop"], { name: ">", schema: "pg_catalog" });
  assert.deepEqual(full["minvfunc"], { name: "int4mi", schema: "pg_catalog" });
  const ordered = only(
    "CREATE AGGREGATE a(double precision ORDER BY ANYELEMENT) (SFUNC = ordered_set_transition, STYPE = INTERNAL, FINALFUNC = percentile_disc_final, FINALFUNC_EXTRA)",
  );
  assert.equal(ordered.definition["directArguments"], 1);
  assert.deepEqual(ordered.signature, [{ name: "double precision" }, { name: "anyelement" }]);
  assert.deepEqual(ordered.definition["returns"], { type: { name: "anyelement" } });
  const hypothetical = only(
    `CREATE AGGREGATE a(VARIADIC "any" ORDER BY VARIADIC "any") (SFUNC = ordered_set_transition_multi, STYPE = internal, FINALFUNC = rank_final, FINALFUNC_EXTRA, HYPOTHETICAL)`,
  );
  // One argument, as proargtypes has it.
  assert.deepEqual(hypothetical.signature, [{ name: "any" }]);
  assert.equal(hypothetical.definition["hypothetical"], true);
  assert.deepEqual(hypothetical.definition["returns"], { type: { name: "bigint" } });
});

test("an aggregate round-trips through fromDatabaseSchema", () => {
  for (const sql of [
    "CREATE AGGREGATE a(integer) (SFUNC = int4pl, STYPE = integer, INITCOND = '1', SORTOP = >, PARALLEL = SAFE)",
    "CREATE AGGREGATE a(*) (SFUNC = int8inc, STYPE = bigint, INITCOND = '0')",
    "CREATE AGGREGATE a(integer) (SFUNC = int4larger, STYPE = integer, MSFUNC = int4pl, MINVFUNC = int4mi, MSTYPE = integer, MSSPACE = 8, MFINALFUNC_MODIFY = SHAREABLE, FINALFUNC = int4abs, FINALFUNC_MODIFY = READ_WRITE)",
    "CREATE AGGREGATE a(double precision ORDER BY ANYELEMENT) (SFUNC = ordered_set_transition, STYPE = INTERNAL, FINALFUNC = percentile_disc_final, FINALFUNC_EXTRA)",
    `CREATE AGGREGATE a(VARIADIC "any" ORDER BY VARIADIC "any") (SFUNC = ordered_set_transition_multi, STYPE = internal, FINALFUNC = rank_final, FINALFUNC_EXTRA, HYPOTHETICAL)`,
  ]) {
    const model = convert(sql);
    const written = Effect.runSync(
      Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), schemaDocument.encode),
    );
    assert.match(written, /CREATE AGGREGATE public\.a\(/);
    assert.doesNotMatch(written, /CREATE FUNCTION/);
    assert.deepEqual(convert(written), model);
  }
});

test("an aggregate whose support function reads a table is written after that function", () => {
  const model = convert(`CREATE TABLE t (a integer);
CREATE FUNCTION s(integer, integer) RETURNS integer LANGUAGE sql RETURN (SELECT count(*) FROM t)::integer + $2;
CREATE AGGREGATE ag(integer) (SFUNC = s, STYPE = integer);`);
  const written = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), schemaDocument.encode),
  );
  const positions = [
    "CREATE TABLE public.t",
    "CREATE FUNCTION public.s(",
    "CREATE AGGREGATE public.ag(",
  ].map((text) => written.indexOf(text));
  assert.ok(
    positions.every((position) => position >= 0),
    written,
  );
  assert.deepEqual(
    positions,
    positions.toSorted((left, right) => left - right),
    written,
  );
});

test("support functions are checked by signature", () => {
  const create = (options: string, head = "(integer)") => `CREATE AGGREGATE a${head} (${options})`;
  assert.deepEqual(refusal(create("SFUNC = int4pl")), {
    code: "InvalidFunctionOptions",
    message: "Aggregate public.a: aggregate stype must be specified",
  });
  assert.deepEqual(refusal(create("STYPE = integer")), {
    code: "InvalidFunctionOptions",
    message: "Aggregate public.a: aggregate sfunc must be specified",
  });
  assert.deepEqual(refusal(create("SFUNC = nosuch, STYPE = integer")), {
    code: "UndeclaredFunction",
    message: "Aggregate public.a: function nosuch(integer, integer) does not exist",
  });
  assert.deepEqual(refusal(create("SFUNC = int4pl, STYPE = text")), {
    code: "UndeclaredFunction",
    message: "Aggregate public.a: function int4pl(text, integer) does not exist",
  });
  assert.deepEqual(refusal(create("SFUNC = int4eq, STYPE = integer")), {
    code: "InvalidFunctionResult",
    message: "Aggregate public.a: return type of transition function int4eq is not integer",
  });
  assert.deepEqual(refusal(create("SFUNC = int4pl, STYPE = integer, FINALFUNC = int4pl")), {
    code: "UndeclaredFunction",
    message: "Aggregate public.a: function int4pl(integer) does not exist",
  });
  assert.deepEqual(refusal(create("SFUNC = int4pl, STYPE = integer, COMBINEFUNC = int8pl")), {
    code: "InvalidFunctionArguments",
    message: "Aggregate public.a: function int8pl(bigint, bigint) requires run-time type coercion",
  });
  assert.equal(
    refusal(create("SFUNC = int4pl, STYPE = integer, COMBINEFUNC = int4eq")).code,
    "InvalidFunctionResult",
  );
  assert.equal(
    refusal(create("SFUNC = int4pl, STYPE = integer, SERIALFUNC = int4pl")).message,
    "Aggregate public.a: must specify both or neither of serialization and deserialization functions",
  );
  assert.equal(
    refusal(
      create("SFUNC = int4pl, STYPE = integer, SERIALFUNC = int4send, DESERIALFUNC = int4recv"),
    ).message,
    "Aggregate public.a: serialization functions may be specified only when the aggregate transition data type is internal",
  );
  assert.equal(
    refusal(create("SFUNC = int4pl, STYPE = integer, MSFUNC = int4pl")).message,
    "Aggregate public.a: aggregate msfunc must not be specified without mstype",
  );
  assert.equal(
    refusal(create("SFUNC = int4pl, STYPE = integer, MSTYPE = integer")).message,
    "Aggregate public.a: aggregate msfunc must be specified when mstype is specified",
  );
  assert.equal(
    refusal(create("SFUNC = int4pl, STYPE = integer, HYPOTHETICAL")).message,
    "Aggregate public.a: only ordered-set aggregates can be hypothetical",
  );
  assert.equal(
    refusal(create("SFUNC = int4pl, STYPE = integer, FINALFUNC_MODIFY = bogus")).message,
    'Aggregate public.a: parameter "finalfunc_modify" must be READ_ONLY, SHAREABLE, or READ_WRITE',
  );
  assert.equal(
    refusal(create("SFUNC = int8_avg_accum, STYPE = internal", "(bigint)")).message.slice(0, 56),
    'Aggregate public.a: unsafe use of pseudo-type "internal"',
  );
  assert.equal(
    refusal(create("SFUNC = int4pl, STYPE = integer", "(OUT integer)")).message,
    "Aggregate public.a: aggregates cannot have output arguments",
  );
  assert.equal(
    refusal(create("SFUNC = array_append, STYPE = anycompatiblearray", "(anyelement)")).message,
    "Aggregate public.a: cannot determine transition data type. A result of type anycompatiblearray requires at least one input of type anycompatible, anycompatiblearray, anycompatiblenonarray, anycompatiblerange, or anycompatiblemultirange.",
  );
  // Accepted: polymorphic support functions resolve against the state and argument types.
  assert.equal(
    only(create("SFUNC = array_append, STYPE = integer[], INITCOND = '{}'")).definition[
      "returns"
    ] !== undefined,
    true,
  );
  assert.equal(
    only(
      create(
        "SFUNC = int8_avg_accum, STYPE = internal, FINALFUNC = numeric_poly_avg, COMBINEFUNC = int8_avg_combine, SERIALFUNC = int8_avg_serialize, DESERIALFUNC = int8_avg_deserialize",
        "(bigint)",
      ),
    ).definition["returns"] !== undefined,
    true,
  );
});

test("declared functions are support functions", () => {
  const strict = "RETURNS text LANGUAGE sql STRICT AS 'SELECT $1'";
  const declared = `CREATE FUNCTION t(a text, b integer) ${strict}`;
  // A strict function whose state type differs from the argument type needs an initial value.
  assert.equal(
    refusal(`${declared}; CREATE AGGREGATE a(integer) (SFUNC = t, STYPE = text)`).message,
    "Aggregate public.a: must not omit initial value when transition function is strict and transition type is not compatible with input type",
  );
  const model = convert(
    `${declared}; CREATE AGGREGATE a(integer) (SFUNC = t, STYPE = text, INITCOND = '')`,
  );
  assert.deepEqual(
    model.functions?.map((item) => item.definition["kind"] ?? "function"),
    ["function", "aggregate"],
  );
  // An unqualified name finds a declared function of `public`; a qualified one its schema.
  assert.equal(
    problems(
      `${declared}; CREATE AGGREGATE a(integer) (SFUNC = other.t, STYPE = text, INITCOND = '')`,
    )[0]!.code,
    "UndeclaredNamespace",
  );
  // The aggregate depends on its support functions.
  assert.equal(
    problems(
      `${declared}; CREATE AGGREGATE a(integer) (SFUNC = t, STYPE = text, INITCOND = ''); DROP FUNCTION t(text, integer)`,
    )[0]!.code,
    "DependentObject",
  );
  assert.deepEqual(
    convert(
      `${declared}; CREATE AGGREGATE a(integer) (SFUNC = t, STYPE = text, INITCOND = ''); DROP FUNCTION t(text, integer) CASCADE`,
    ).functions,
    undefined,
  );
});

test("INITCOND and SORTOP are checked", () => {
  const create = (options: string) =>
    `CREATE AGGREGATE a(integer) (SFUNC = int4pl, STYPE = integer, ${options})`;
  assert.deepEqual(refusal(create("INITCOND = 'x'")), {
    code: "IncompatibleChange",
    message: 'Aggregate public.a: invalid input syntax for type integer: "x"',
  });
  assert.equal(
    refusal(create("MSFUNC = int4pl, MINVFUNC = int4mi, MSTYPE = integer, MINITCOND = 'x'")).code,
    "IncompatibleChange",
  );
  // A number is its text; an `internal` state has no input function to check.
  assert.equal(only(create("INITCOND = 5")).definition["initcond"], "5");
  assert.equal(only(create("INITCOND = -5")).definition["initcond"], "-5");
  assert.deepEqual(refusal(create("SORTOP = ===")), {
    code: "UndeclaredFunction",
    message: "Aggregate public.a: operator does not exist: integer === integer",
  });
  assert.equal(
    refusal(create("SORTOP = OPERATOR(public.>)")).message,
    "Aggregate public.a: operator does not exist: integer public.> integer",
  );
  assert.equal(
    refusal("CREATE AGGREGATE a(integer, integer) (SFUNC = int4pl3, STYPE = integer, SORTOP = >)")
      .code,
    "UndeclaredFunction",
  );
  assert.equal(
    refusal(
      "CREATE AGGREGATE a(double precision ORDER BY ANYELEMENT) (SFUNC = ordered_set_transition, STYPE = INTERNAL, FINALFUNC = percentile_disc_final, FINALFUNC_EXTRA, SORTOP = >)",
    ).message,
    "Aggregate public.a: sort operator can only be specified for single-argument aggregates",
  );
});

test("aggregates share the name space of functions and procedures", () => {
  const aggregate = "CREATE AGGREGATE a(integer) (SFUNC = int4pl, STYPE = integer)";
  const tail = "LANGUAGE sql AS 'SELECT 1'";
  assert.equal(refusal(`${aggregate}; ${aggregate}`).code, "DuplicateFunction");
  assert.equal(
    refusal(`${aggregate}; CREATE FUNCTION a(integer) RETURNS integer ${tail}`).code,
    "DuplicateFunction",
  );
  assert.equal(
    refusal(`CREATE FUNCTION a(integer) RETURNS integer ${tail}; ${aggregate}`).code,
    "DuplicateFunction",
  );
  assert.equal(
    refusal(`CREATE PROCEDURE a(integer) ${tail}; ${aggregate}`).code,
    "DuplicateFunction",
  );
  // OR REPLACE of another kind is refused, in both directions.
  assert.equal(
    refusal(
      `CREATE FUNCTION a(integer) RETURNS integer ${tail}; ${aggregate.replace("CREATE", "CREATE OR REPLACE")}`,
    ).code,
    "WrongObjectKind",
  );
  assert.equal(
    refusal(`${aggregate}; CREATE OR REPLACE FUNCTION a(integer) RETURNS integer ${tail}`).code,
    "WrongObjectKind",
  );
  // OR REPLACE replaces an aggregate in place, in every document.
  const replaced = only(
    `${aggregate}; CREATE OR REPLACE AGGREGATE a(integer) (SFUNC = int4larger, STYPE = integer)`,
  );
  assert.deepEqual(replaced.definition["sfunc"], { name: "int4larger", schema: "pg_catalog" });
  // Another kind of aggregate cannot replace it.
  assert.equal(
    refusal(
      `${aggregate}; CREATE OR REPLACE AGGREGATE a(ORDER BY integer) (SFUNC = int4pl, STYPE = integer)`,
    ).code,
    "InvalidFunctionReplacement",
  );
  // Other signatures are other aggregates.
  assert.equal(
    (
      convert(`${aggregate}; CREATE AGGREGATE a(bigint) (SFUNC = int8pl, STYPE = bigint)`)
        .functions ?? []
    ).length,
    2,
  );
});

test("calls of declared aggregates resolve and are placed as built-in ones", () => {
  const base = `CREATE TABLE t (a integer, b integer);
    CREATE AGGREGATE agg(integer) (SFUNC = int4pl, STYPE = integer);
    CREATE AGGREGATE omode(ORDER BY anyelement) (SFUNC = ordered_set_transition, STYPE = internal, FINALFUNC = mode_final, FINALFUNC_EXTRA);`;
  // Every form resolves.
  for (const use of [
    "CREATE VIEW v AS SELECT agg(a) AS s, agg(DISTINCT a) AS d, agg(a ORDER BY a) AS o, agg(a) FILTER (WHERE a > 0) AS f FROM t",
    "CREATE VIEW v AS SELECT agg(a) OVER (ORDER BY b) AS w FROM t",
    "CREATE VIEW v AS SELECT omode() WITHIN GROUP (ORDER BY a) AS m FROM t",
    "CREATE VIEW v AS SELECT b, public.agg(a) AS s FROM t GROUP BY b",
  ]) {
    assert.equal(outcome(`${base} ${use}`)._tag, "Success", use);
  }
  // The placement rules are the built-in ones.
  for (const [use, message] of [
    ["SELECT a FROM t WHERE agg(a) > 0", "aggregate functions are not allowed in WHERE"],
    ["SELECT agg(agg(a)) FROM t", "aggregate function calls cannot be nested"],
    ["SELECT omode(a) FROM t", "WITHIN GROUP is required for ordered-set aggregate omode"],
    [
      "CREATE TABLE u (c integer DEFAULT agg(1))",
      "aggregate functions are not allowed in DEFAULT expressions",
    ],
  ] as const) {
    const found = refusal(`${base} ${use}`);
    assert.equal(found.code, "IncompatibleChange", use);
    assert.equal(found.message, message, use);
  }
  // A call that no overload takes is unresolved.
  assert.equal(
    refusal(`${base} CREATE VIEW v AS SELECT agg(a, b) FROM t`).code,
    "UndeclaredFunction",
  );
  assert.equal(refusal(`${base} CREATE VIEW v AS SELECT agg(*) FROM t`).code, "UndeclaredFunction");
  assert.equal(
    outcome(
      `${base} CREATE AGGREGATE star(*) (SFUNC = int8inc, STYPE = bigint, INITCOND = '0'); CREATE VIEW v AS SELECT star(*) FROM t`,
    )._tag,
    "Success",
  );
  // A trigger WHEN calls no aggregate.
  const trigger = refusal(
    `${base} CREATE FUNCTION tf() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'; CREATE TRIGGER g BEFORE INSERT ON t FOR EACH ROW WHEN (agg(NEW.a) > 0) EXECUTE FUNCTION tf()`,
  );
  assert.match(trigger.message, /aggregate functions are not allowed/);
  // A declared function of the same name in another signature is still callable.
  assert.equal(
    outcome(
      `${base} CREATE FUNCTION agg(text) RETURNS text LANGUAGE sql AS 'SELECT $1'; SELECT agg('x') FROM t`,
    )._tag,
    "Success",
  );
});

test("a view that calls a declared aggregate depends on it", () => {
  const model = convert(`CREATE TABLE t (a integer);
    CREATE AGGREGATE agg(integer) (SFUNC = int4pl, STYPE = integer);
    CREATE AGGREGATE omode(ORDER BY anyelement) (SFUNC = ordered_set_transition, STYPE = internal, FINALFUNC = mode_final, FINALFUNC_EXTRA);
    CREATE VIEW v AS SELECT agg(a) AS s, omode() WITHIN GROUP (ORDER BY a) AS m FROM t`);
  const keys = [...functionDependents(model)]
    .filter(([, dependents]) => dependents.some((item) => item.kind === "view"))
    .map(([key]) => key);
  assert.equal(keys.length, 2, keys.join(", "));
});

test("generate writes an aggregate (PGO-07-5)", () => {
  const before = modelOf("CREATE TABLE t (a integer)");
  const after = modelOf(
    "CREATE TABLE t (a integer); CREATE AGGREGATE agg(integer) (SFUNC = int4pl, STYPE = integer)",
  );
  const result = Effect.runSync(
    Effect.result(lowerMigration(upMigration(before, after), before, after)),
  );
  assert.ok(Result.isSuccess(result));
  assert.ok(
    result.success.operations.some(
      (operation) =>
        operation._tag === "CreateFunction" && operation.definition._tag === "CreateAggregate",
    ),
  );
});
