// `generate` for operators (ADR 0073 Decisions 2.5, 3.1 and 3.2, PGC-03-7): created after the
// functions and types they name, changed in place where PostgreSQL 18 allows, otherwise dropped and
// created with the stored expressions that use them, dropped before their functions; the native runs
// are the `operators-*` fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { canonicalDatabaseSchema } from "../src/index.ts";
import { operatorOperations } from "../src/migration/operators.ts";
import { modelOf, script, upMigration } from "./workflow.ts";

const functions = `
  CREATE FUNCTION eq(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 = $2';
  CREATE FUNCTION ne(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 <> $2';
  CREATE FUNCTION sel(internal, oid, internal, integer) RETURNS double precision LANGUAGE c AS '$libdir/x', 'sel';
  CREATE FUNCTION jsel(internal, oid, internal, smallint, internal) RETURNS double precision LANGUAGE c AS '$libdir/x', 'jsel';`;

const generated = (before: string, after: string): string[] => {
  const up = upMigration(modelOf(before), modelOf(after));
  assert.ok(typeof up !== "string");
  const text = Effect.runSync(script(up, modelOf(before), modelOf(after)));
  return text
    .split("\n")
    .filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line))
    .map((line) => (line.startsWith("CREATE FUNCTION") ? line.replace(/\(.*$/, "") : line));
};

const operators = (lines: readonly string[]) =>
  lines.filter((line) => /OPERATOR/.test(line) && !line.startsWith("CREATE FUNCTION"));

test("an operator is created after its function with every key and its owner", () => {
  const lines = generated(
    "",
    `${functions}
     CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq, COMMUTATOR = ===, NEGATOR = !==, RESTRICT = sel, JOIN = jsel, HASHES, MERGES);
     CREATE OPERATOR !== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ne, NEGATOR = ===, COMMUTATOR = !==);
     ALTER OPERATOR === (integer, integer) OWNER TO pg_read_all_data;`,
  );
  const first = lines.findIndex((line) => line.startsWith("CREATE OPERATOR"));
  assert.ok(first > lines.findLastIndex((line) => line.startsWith("CREATE FUNCTION")));
  assert.deepEqual(operators(lines), [
    "CREATE OPERATOR public.!== (FUNCTION = public.ne, LEFTARG = INTEGER, RIGHTARG = INTEGER, COMMUTATOR = OPERATOR(public.!==), NEGATOR = OPERATOR(public.===));",
    "CREATE OPERATOR public.=== (FUNCTION = public.eq, LEFTARG = INTEGER, RIGHTARG = INTEGER, COMMUTATOR = OPERATOR(public.===), NEGATOR = OPERATOR(public.!==), RESTRICT = public.sel, JOIN = public.jsel, HASHES, MERGES);",
    "ALTER OPERATOR public.===(INTEGER, INTEGER) OWNER TO pg_read_all_data;",
  ]);
});

test("an operator is dropped before its functions", () => {
  const before = `${functions} CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq);`;
  const lines = generated(before, "");
  assert.equal(lines[0], "DROP OPERATOR public.===(INTEGER, INTEGER);");
  assert.ok(lines.slice(1).every((line) => line.startsWith("DROP FUNCTION")));
});

test("estimators, the owner and unset links change in place", () => {
  const base = `${functions} CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq);`;
  assert.deepEqual(
    operators(
      generated(
        base,
        `${functions} CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq, RESTRICT = sel, JOIN = jsel);
         ALTER OPERATOR === (integer, integer) SET (COMMUTATOR = ===, HASHES, MERGES);
         ALTER OPERATOR === (integer, integer) OWNER TO pg_read_all_data;`,
      ),
    ),
    [
      "ALTER OPERATOR public.===(INTEGER, INTEGER) SET (RESTRICT = public.sel, JOIN = public.jsel, COMMUTATOR = OPERATOR(public.===), HASHES, MERGES);",
      "ALTER OPERATOR public.===(INTEGER, INTEGER) OWNER TO pg_read_all_data;",
    ],
  );
  const set = `${base} ALTER OPERATOR === (integer, integer) SET (RESTRICT = sel, JOIN = jsel);`;
  assert.deepEqual(operators(generated(set, base)), [
    "ALTER OPERATOR public.===(INTEGER, INTEGER) SET (RESTRICT = NONE, JOIN = NONE);",
  ]);
  assert.deepEqual(
    operators(
      generated(`${base} ALTER OPERATOR === (integer, integer) OWNER TO pg_read_all_data;`, base),
    ),
    ["ALTER OPERATOR public.===(INTEGER, INTEGER) OWNER TO CURRENT_USER;"],
  );
});

test("a link set between two kept operators is made once, in place", () => {
  const pair = (links: boolean) => `${functions}
    CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq${links ? ", NEGATOR = !==" : ""});
    CREATE OPERATOR !== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ne${links ? ", NEGATOR = ===" : ""});`;
  assert.deepEqual(operators(generated(pair(false), pair(true))), [
    "ALTER OPERATOR public.!==(INTEGER, INTEGER) SET (NEGATOR = OPERATOR(public.===));",
  ]);
});

test("a new operator linking back to a kept one needs no change of the kept one", () => {
  const first = `${functions} CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq);`;
  const lines = operators(
    generated(
      first,
      `${functions}
       CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq);
       CREATE OPERATOR !== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ne, NEGATOR = ===);`,
    ),
  );
  assert.deepEqual(lines, [
    "CREATE OPERATOR public.!== (FUNCTION = public.ne, LEFTARG = INTEGER, RIGHTARG = INTEGER, NEGATOR = OPERATOR(public.===));",
  ]);
});

test("a shell is completed by CREATE OPERATOR, and a dropped link needs no change of the other", () => {
  const shell = `${functions} CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq, NEGATOR = !==);`;
  const full = `${shell} CREATE OPERATOR !== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ne, NEGATOR = ===);`;
  assert.deepEqual(operators(generated(shell, full)), [
    "CREATE OPERATOR public.!== (FUNCTION = public.ne, LEFTARG = INTEGER, RIGHTARG = INTEGER, NEGATOR = OPERATOR(public.===));",
  ]);
  // Dropping the full operator clears the link of the other, which the after model no longer has.
  assert.deepEqual(
    operators(
      generated(
        full,
        `${functions} CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq);`,
      ),
    ),
    ["DROP OPERATOR public.!==(INTEGER, INTEGER);"],
  );
});

test("any other change drops and creates the operator", () => {
  const base = `${functions} CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq, RESTRICT = sel);`;
  for (const changed of [
    "CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ne, RESTRICT = sel);",
    "CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq, RESTRICT = sel, COMMUTATOR = ===, HASHES);",
  ]) {
    const lines = operators(generated(base, `${functions} ${changed}`));
    assert.equal(lines.length > 0, true);
  }
  assert.deepEqual(
    operators(
      generated(
        `${base} CREATE OPERATOR !== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ne, HASHES);`,
        `${base} CREATE OPERATOR !== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ne);`,
      ),
    ),
    [
      "DROP OPERATOR public.!==(INTEGER, INTEGER);",
      "CREATE OPERATOR public.!== (FUNCTION = public.ne, LEFTARG = INTEGER, RIGHTARG = INTEGER);",
    ],
  );
});

test("a link that changes or goes drops and creates the operator that holds it", () => {
  const linked = `${functions}
    CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq, NEGATOR = !==);
    CREATE OPERATOR !== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ne, NEGATOR = ===);`;
  const unlinked = `${functions}
    CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq);
    CREATE OPERATOR !== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ne);`;
  const lines = operators(generated(linked, unlinked));
  assert.deepEqual(
    lines.map((line) => line.split("(")[0]!.trim()),
    [
      "DROP OPERATOR public.!==",
      "DROP OPERATOR public.===",
      "CREATE OPERATOR public.!==",
      "CREATE OPERATOR public.===",
    ],
  );
});

test("a recreated operator rebuilds the views, indexes and constraints that use it", () => {
  const model = (restrict: boolean, operator = "===") => `${functions}
    CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ${restrict ? "ne" : "eq"});
    CREATE TABLE t (a integer, b integer, CONSTRAINT c CHECK (a ${operator} b));
    CREATE INDEX i ON t (a) WHERE a ${operator} 1;
    CREATE VIEW v AS SELECT a FROM t WHERE a ${operator} b;`;
  const lines = generated(model(false), model(true));
  const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
  assert.ok(at("DROP VIEW") < at("DROP OPERATOR"));
  assert.ok(at("DROP INDEX") < at("DROP OPERATOR"));
  assert.ok(at("ALTER TABLE public.t DROP CONSTRAINT c") < at("DROP OPERATOR"));
  assert.ok(at("DROP OPERATOR") < at("CREATE OPERATOR"));
  assert.ok(at("CREATE OPERATOR") < at("CREATE VIEW"));
  assert.ok(at("CREATE OPERATOR") < at("CREATE INDEX"));
  assert.ok(at("CREATE OPERATOR") < at("ALTER TABLE public.t ADD CONSTRAINT c"));
});

test("a full operator that becomes a shell is dropped and its holder creates the shell", () => {
  const before = `${functions} CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq, NEGATOR = !==);
    CREATE OPERATOR !== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ne, NEGATOR = ===);`;
  const after = `${functions} CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq, NEGATOR = !==);`;
  assert.deepEqual(operators(generated(after, after)), []);
  const lines = operators(generated(before, after));
  assert.deepEqual(
    lines.map((line) => line.split("(")[0]!.trim()),
    ["DROP OPERATOR public.!==", "DROP OPERATOR public.===", "CREATE OPERATOR public.==="],
  );
});

test("a shell that no written operator creates is reported by the planner", () => {
  const base = modelOf(
    `${functions} CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq);`,
  );
  const [full] = base.operators!;
  const shell = {
    definition: {},
    identity: { name: "~~~", schema: "public" },
    left: full!.left!,
    right: full!.right,
  };
  // A model written by `fromDatabaseSchema` never holds one; a model read from a database may.
  const found = operatorOperations({ after: [full!, shell], before: [full!] });
  assert.deepEqual(found.standaloneShells, [shell]);
  assert.deepEqual(
    operatorOperations({ after: [full!, shell], before: [full!, shell] }).standaloneShells,
    [],
  );
});

test("a kept operator whose function is recreated early is refused", () => {
  const model = (body: string) => `
    CREATE FUNCTION eq(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 = $2';
    CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq);
    CREATE FUNCTION use(integer) RETURNS integer LANGUAGE sql IMMUTABLE ${body}`;
  assert.ok(model("AS 'SELECT 1'").length > 0);
  const before = modelOf(`
    CREATE FUNCTION eq(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 = $2';
    CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq);`);
  const after = modelOf(`
    CREATE FUNCTION eq(integer, integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1';
    CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq);`);
  assert.throws(
    () => Effect.runSync(script(upMigration(before, after) as never, before, after)),
    (error: unknown) =>
      /UnsupportedFunction|change them in separate migrations/.test(String(error)),
  );
});

test("the canonical model keeps the owner of an operator", () => {
  const model = modelOf(`${functions}
    CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq);
    ALTER OPERATOR === (integer, integer) OWNER TO pg_read_all_data;`);
  const canonical = Effect.runSync(canonicalDatabaseSchema(model));
  assert.equal(canonical.operators?.length, 1);
  assert.equal(canonical.operators?.[0]?.definition["postgresql:owner"], "pg_read_all_data");
});
