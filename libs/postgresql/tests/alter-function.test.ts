// ALTER FUNCTION, ALTER PROCEDURE and ALTER ROUTINE (ADR 0061 Decisions 7.1 and 7.3, PGO-06-5):
// parse and print, replay into the function entry, resolution of the name, refusals with
// PostgreSQL's messages, and the callers that follow a rename. The native tests compare PostgreSQL.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { functionKey } from "@uncutsql/core";

import { dialect, schema } from "../src/index.ts";
import type {
  AlterFunction,
  AlterFunctionDependsOn,
  AlterFunctionOwner,
  AlterFunctionRename,
  AlterFunctionSetSchema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { parseWithRoles } from "./declared-roles.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(parseWithRoles(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const model = (sql: string) => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${String(Result.isFailure(result) && JSON.stringify(result.failure))}`,
  );
  return result.success;
};

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

const decoded = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(printed.trim().replace(/;$/, ""), expected);
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
  return value[0];
};

const refused = (sql: string) => {
  const result = Effect.runSync(Effect.result(documentCodec.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} is refused`);
  return String(result.failure.message);
};

const functionsOf = (sql: string) => model(sql).functions ?? [];

const one = (sql: string, name = "f") => {
  const found = functionsOf(sql).filter((item) => item.name === name);
  assert.equal(found.length, 1, `${name} is declared once`);
  return found[0]!;
};

const setup = `
CREATE FUNCTION f(a int) RETURNS int LANGUAGE sql AS 'SELECT a';
CREATE FUNCTION f(a text) RETURNS int LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION s() RETURNS SETOF int LANGUAGE sql AS 'SELECT 1';
CREATE PROCEDURE p(a int) LANGUAGE sql AS 'SELECT 1';
`;

test("ALTER FUNCTION, PROCEDURE and ROUTINE parse to typed nodes and print back", () => {
  const options = decoded(
    "alter function public.F(IN a integer, OUT b text, VARIADIC int[]) immutable called on null input external security definer parallel safe cost 5 not leakproof support pg_catalog.s set work_mem to '4MB' set a.b = x, y set c from current set d to default set e = default reset f reset all restrict",
    "ALTER FUNCTION public.f(IN a INTEGER, OUT b TEXT, VARIADIC INTEGER[]) IMMUTABLE CALLED ON NULL INPUT EXTERNAL SECURITY DEFINER PARALLEL SAFE COST 5 NOT LEAKPROOF SUPPORT pg_catalog.s SET work_mem TO '4MB' SET a.b = x, y SET c FROM CURRENT SET d TO DEFAULT SET e = DEFAULT RESET f RESET ALL RESTRICT",
  ) as AlterFunction;
  assert.equal(options.routine, "FUNCTION");
  assert.deepEqual(
    options.options.map((item) => item._tag),
    [
      "Volatility",
      "Strictness",
      "Security",
      "Parallel",
      "Cost",
      "Leakproof",
      "Support",
      "Set",
      "Set",
      "SetFromCurrent",
      "SetDefault",
      "SetDefault",
      "Reset",
      "ResetAll",
    ],
  );
  assert.equal(options.restrict, true);
  assert.deepEqual(
    options.arguments?.map((item) => item.mode),
    ["IN", "OUT", "VARIADIC"],
  );
  // No list, an empty list and a list are three things.
  assert.equal((decoded("ALTER FUNCTION f STABLE") as AlterFunction).arguments, undefined);
  assert.deepEqual((decoded("ALTER FUNCTION f() STABLE") as AlterFunction).arguments, []);
  assert.equal(
    (
      decoded(
        "ALTER PROCEDURE p(int) SECURITY INVOKER",
        "ALTER PROCEDURE p(INTEGER) SECURITY INVOKER",
      ) as AlterFunction
    ).routine,
    "PROCEDURE",
  );
  assert.equal((decoded("ALTER ROUTINE r ROWS 5") as AlterFunction).routine, "ROUTINE");
  assert.deepEqual(
    decoded(
      "ALTER FUNCTION s.f(int) RENAME TO g",
      "ALTER FUNCTION s.f(INTEGER) RENAME TO g",
    ) as AlterFunctionRename,
    {
      _tag: "AlterFunctionRename",
      arguments: [{ type: { name: "integer" } }],
      name: "f",
      routine: "FUNCTION",
      schema: "s",
      target: "g",
    },
  );
  assert.equal(
    (
      decoded(
        "ALTER ROUTINE f OWNER TO current_user",
        "ALTER ROUTINE f OWNER TO CURRENT_USER",
      ) as AlterFunctionOwner
    ).role,
    "CURRENT_USER",
  );
  assert.equal((decoded("ALTER FUNCTION f OWNER TO bob") as AlterFunctionOwner).role, "bob");
  assert.equal(
    (
      decoded(
        "ALTER FUNCTION f(int) SET SCHEMA s",
        "ALTER FUNCTION f(INTEGER) SET SCHEMA s",
      ) as AlterFunctionSetSchema
    ).target,
    "s",
  );
  assert.deepEqual(
    decoded(
      "ALTER FUNCTION f(int) NO DEPENDS ON EXTENSION plpgsql",
      "ALTER FUNCTION f(INTEGER) NO DEPENDS ON EXTENSION plpgsql",
    ) as AlterFunctionDependsOn,
    {
      _tag: "AlterFunctionDependsOn",
      arguments: [{ type: { name: "integer" } }],
      depends: false,
      extension: "plpgsql",
      name: "f",
      routine: "FUNCTION",
    },
  );
  assert.equal(
    (decoded("ALTER FUNCTION f DEPENDS ON EXTENSION plpgsql") as AlterFunctionDependsOn).depends,
    true,
  );
});

test("ALTER routine refuses what PostgreSQL's grammar refuses", () => {
  assert.match(refused("ALTER FUNCTION f"), /ALTER routine action/);
  assert.match(refused("ALTER FUNCTION f RESTRICT"), /ALTER routine action/);
  assert.match(
    refused("ALTER FUNCTION f IMMUTABLE STABLE"),
    /ConflictingFunctionOptions: conflicting or redundant options \(IMMUTABLE, STABLE or VOLATILE\)/,
  );
  assert.match(
    refused("ALTER FUNCTION f STRICT CALLED ON NULL INPUT"),
    /ConflictingFunctionOptions/,
  );
  assert.match(refused("ALTER FUNCTION f SECURITY DEFINER EXTERNAL SECURITY INVOKER"), /SECURITY/);
  // RESTRICT follows the options only, and IF EXISTS is not a form of these statements.
  assert.ok(refused("ALTER FUNCTION f RENAME TO g RESTRICT").length > 0);
  assert.ok(refused("ALTER FUNCTION f OWNER TO bob RESTRICT").length > 0);
  assert.ok(refused("ALTER FUNCTION IF EXISTS f IMMUTABLE").length > 0);
  assert.ok(refused("ALTER FUNCTION f IMMUTABLE RENAME TO g").length > 0);
  assert.ok(refused("ALTER FUNCTION f(a int DEFAULT 1) IMMUTABLE").length > 0);
  assert.ok(refused("ALTER FUNCTION f SET x").length > 0);
});

test("the shared option reader keeps CREATE refusing SET … DEFAULT", () => {
  assert.match(
    refused("CREATE FUNCTION f() RETURNS int LANGUAGE sql SET work_mem TO DEFAULT AS 'SELECT 1'"),
    /not supported yet/,
  );
});

const definitionOf = (sql: string, name = "f", at = 0) =>
  functionsOf(sql).filter((item) => item.name === name)[at]!.definition;

test("options change the definition keys and defaults are absent", () => {
  const sql = `${setup}ALTER FUNCTION f(int) IMMUTABLE STRICT SECURITY DEFINER PARALLEL SAFE LEAKPROOF COST 5;`;
  const altered = functionsOf(sql).find(
    (item) =>
      item.name === "f" &&
      item.signature.length === 1 &&
      (item.signature[0] as { name: string }).name === "integer",
  )!;
  assert.equal(altered.definition["volatility"], "immutable");
  assert.equal(altered.definition["strict"], true);
  assert.equal(altered.definition["security"], "definer");
  assert.equal(altered.definition["parallel"], "safe");
  assert.equal(altered.definition["leakproof"], true);
  assert.equal(altered.definition["cost"], "5");
  // The other overload is untouched.
  assert.equal(definitionOf(sql, "f", 1)["volatility"], undefined);
  // Each option back to its default removes its key; COST 100 is the default of SQL.
  const back = functionsOf(
    `${sql}ALTER FUNCTION f(int) VOLATILE CALLED ON NULL INPUT SECURITY INVOKER PARALLEL UNSAFE NOT LEAKPROOF COST 100;`,
  ).find((item) => item.name === "f")!;
  assert.deepEqual(Object.keys(back.definition).toSorted(), [
    "arguments",
    "body",
    "language",
    "returns",
  ]);
  // The default cost of a C function is 1.
  const c = `CREATE FUNCTION c(text) RETURNS text LANGUAGE c AS '$libdir/x', 'y';`;
  assert.equal(definitionOf(`${c}ALTER FUNCTION c(text) COST 100;`, "c")["cost"], "100");
  assert.equal(definitionOf(`${c}ALTER FUNCTION c(text) COST 1e0;`, "c")["cost"], undefined);
  assert.equal(definitionOf(`${setup}ALTER FUNCTION s ROWS 5;`, "s")["rows"], "5");
  assert.equal(
    definitionOf(`${setup}ALTER FUNCTION s ROWS 5 ROWS 1000;`.replace(" ROWS 1000", ""), "s")[
      "rows"
    ],
    "5",
  );
  assert.equal(
    definitionOf(`${setup}ALTER FUNCTION s ROWS 5; ALTER FUNCTION s ROWS 1000.0;`, "s")["rows"],
    undefined,
  );
  assert.deepEqual(
    definitionOf(`${setup}ALTER FUNCTION f(int) SUPPORT textlike_support;`)["support"],
    { name: "textlike_support", schema: "pg_catalog" },
  );
  assert.deepEqual(
    diagnostics(`${setup}ALTER FUNCTION f(int) SUPPORT nosuch;`).map((item) => item.split(":")[0]),
    ["UndeclaredFunction"],
  );
});

test("options are refused as PostgreSQL refuses them", () => {
  const code = (sql: string) => diagnostics(`${setup}${sql};`);
  assert.match(
    code("ALTER FUNCTION f(int) COST 0")[0]!,
    /^InvalidFunctionOptions: .*COST must be positive/,
  );
  assert.match(
    code("ALTER FUNCTION f(int) ROWS 5")[0]!,
    /^InvalidFunctionOptions: .*ROWS is not applicable when function does not return a set/,
  );
  assert.match(
    code("ALTER FUNCTION s ROWS 0")[0]!,
    /^InvalidFunctionOptions: .*ROWS must be positive/,
  );
  assert.match(
    code("ALTER FUNCTION f(int) SET nosuch TO 1")[0]!,
    /^IncompatibleChange: .*unrecognized configuration parameter "nosuch"/,
  );
  assert.match(
    code("ALTER FUNCTION f(int) RESET nosuch")[0]!,
    /^IncompatibleChange: .*unrecognized configuration parameter "nosuch"/,
  );
  assert.match(
    code("ALTER FUNCTION f(int) SET work_mem TO 1, 2")[0]!,
    /^InvalidFunctionOptions: .*takes only one argument/,
  );
  // A refused statement changes nothing.
  for (const option of [
    "IMMUTABLE",
    "STRICT",
    "LEAKPROOF",
    "PARALLEL SAFE",
    "COST 5",
    "ROWS 5",
    "SUPPORT x",
  ]) {
    assert.match(
      code(`ALTER PROCEDURE p(int) ${option}`)[0]!,
      /^InvalidFunctionOptions: .*invalid attribute in procedure definition/,
      option,
    );
    assert.match(
      code(`ALTER ROUTINE p(int) ${option}`)[0]!,
      /invalid attribute in procedure definition/,
      option,
    );
  }
  // A routine that is a function takes the same options through ALTER ROUTINE.
  assert.equal(definitionOf(`${setup}ALTER ROUTINE f(int) IMMUTABLE;`)["volatility"], "immutable");
  assert.equal(
    definitionOf(`${setup}ALTER ROUTINE p(int) SECURITY DEFINER;`, "p")["security"],
    "definer",
  );
});

test("SET and RESET edit the setting list as proconfig is edited", () => {
  const sets = (statements: string) =>
    definitionOf(`${setup}${statements}`)["set"] as Record<string, unknown> | undefined;
  assert.deepEqual(sets("ALTER FUNCTION f(int) SET work_mem = '4MB' SET enable_seqscan TO off;"), {
    enable_seqscan: "off",
    work_mem: "4MB",
  });
  // Another SET of a name replaces it in place, whatever its case.
  const replaced = sets(
    "ALTER FUNCTION f(int) SET work_mem = '4MB' SET enable_seqscan TO off; ALTER FUNCTION f(int) SET WORK_MEM = '8MB';",
  )!;
  assert.deepEqual(Object.entries(replaced), [
    ["work_mem", "8MB"],
    ["enable_seqscan", "off"],
  ]);
  assert.equal(
    sets(
      "ALTER FUNCTION f(int) SET work_mem = '4MB'; ALTER FUNCTION f(int) SET work_mem TO DEFAULT;",
    ),
    undefined,
  );
  assert.equal(
    sets("ALTER FUNCTION f(int) SET work_mem = '4MB'; ALTER FUNCTION f(int) RESET work_mem;"),
    undefined,
  );
  assert.deepEqual(
    sets(
      "ALTER FUNCTION f(int) SET work_mem = '4MB' SET enable_seqscan = on; ALTER FUNCTION f(int) RESET work_mem;",
    ),
    { enable_seqscan: "on" },
  );
  assert.equal(
    sets(
      "ALTER FUNCTION f(int) SET work_mem = '4MB' SET enable_seqscan = on; ALTER FUNCTION f(int) RESET ALL;",
    ),
    undefined,
  );
  // Left to right inside one statement: RESET ALL keeps what is set after it.
  assert.deepEqual(
    sets("ALTER FUNCTION f(int) SET work_mem = '4MB' RESET ALL SET enable_seqscan = on;"),
    { enable_seqscan: "on" },
  );
  assert.deepEqual(sets("ALTER FUNCTION f(int) SET work_mem FROM CURRENT;"), {
    work_mem: { fromCurrent: true },
  });
  // Resetting what is not set is no error; the name must exist.
  assert.equal(sets("ALTER FUNCTION f(int) RESET work_mem;"), undefined);
  assert.deepEqual(sets("ALTER FUNCTION f(int) SET myapp.x = 'a';"), { "myapp.x": "a" });
});

test("a name resolves by argument types, or when it is unique among its kind", () => {
  const security = (sql: string, at = 0) => definitionOf(`${setup}${sql}`, "f", at)["security"];
  // OUT arguments and argument names are not part of the lookup; the other modes are.
  assert.equal(security("ALTER FUNCTION f(a int) SECURITY DEFINER;"), "definer");
  assert.equal(security("ALTER FUNCTION f(OUT x text, int) SECURITY DEFINER;"), "definer");
  assert.equal(security("ALTER FUNCTION f(INOUT int) SECURITY DEFINER;"), "definer");
  assert.equal(security("ALTER FUNCTION f(VARIADIC int) SECURITY DEFINER;"), "definer");
  assert.equal(security("ALTER FUNCTION public.f(text) SECURITY DEFINER;", 1), "definer");
  assert.equal(security("ALTER FUNCTION s SECURITY DEFINER;", 0), undefined);
  assert.equal(
    definitionOf(`${setup}ALTER FUNCTION s SECURITY DEFINER;`, "s")["security"],
    "definer",
  );
  const refused = (sql: string) => diagnostics(`${setup}${sql};`);
  // Without a list the name must be unique: two overloads are ambiguous, as PostgreSQL says.
  assert.match(
    refused("ALTER FUNCTION f SECURITY DEFINER")[0]!,
    /^AmbiguousFunctionCall: .*function name "public.f" is not unique/,
  );
  assert.match(
    refused("ALTER ROUTINE f SECURITY DEFINER")[0]!,
    /^AmbiguousFunctionCall: .*routine name "public.f" is not unique/,
  );
  assert.match(
    refused("ALTER FUNCTION f(float8) SECURITY DEFINER")[0]!,
    /^UndeclaredFunction: .*does not exist/,
  );
  assert.match(refused("ALTER FUNCTION f() SECURITY DEFINER")[0]!, /^UndeclaredFunction/);
  assert.match(
    refused("ALTER FUNCTION nosuch SECURITY DEFINER")[0]!,
    /^UndeclaredFunction: .*could not find a function named "public.nosuch"/,
  );
  assert.match(
    refused("ALTER FUNCTION nosuch.f(int) SECURITY DEFINER")[0]!,
    /^UndeclaredNamespace: .*schema "nosuch"/,
  );
  // The kind: without a list the other kind is not found, with one it is the wrong kind (42809).
  assert.match(
    refused("ALTER FUNCTION p SECURITY DEFINER")[0]!,
    /^UndeclaredFunction: .*could not find a function named "public.p"/,
  );
  assert.match(
    refused("ALTER PROCEDURE s SECURITY DEFINER")[0]!,
    /^UndeclaredFunction: .*could not find a procedure named "public.s"/,
  );
  assert.match(
    refused("ALTER FUNCTION p(int) SECURITY DEFINER")[0]!,
    /^WrongObjectKind: .*is not a function/,
  );
  assert.match(
    refused("ALTER PROCEDURE f(int) SECURITY DEFINER")[0]!,
    /^WrongObjectKind: .*is not a procedure/,
  );
  assert.match(refused("ALTER FUNCTION p(int) RENAME TO q")[0]!, /^WrongObjectKind/);
  // ALTER ROUTINE reaches both kinds, and a name shared by a function and a procedure is ambiguous.
  assert.equal(
    definitionOf(`${setup}ALTER ROUTINE p SECURITY DEFINER;`, "p")["security"],
    "definer",
  );
  assert.match(
    diagnostics(
      `${setup}CREATE PROCEDURE f(a bigint) LANGUAGE sql AS 'SELECT 1'; ALTER ROUTINE f SECURITY DEFINER;`,
    )[0]!,
    /^AmbiguousFunctionCall/,
  );
  // ... but ALTER FUNCTION f then counts the functions only.
  assert.match(
    diagnostics(
      `CREATE FUNCTION g(a int) RETURNS int LANGUAGE sql AS 'SELECT 1'; CREATE PROCEDURE g(a text) LANGUAGE sql AS 'SELECT 1'; ALTER ROUTINE g SECURITY DEFINER;`,
    )[0]!,
    /^AmbiguousFunctionCall/,
  );
  assert.equal(
    definitionOf(
      `CREATE FUNCTION g(a int) RETURNS int LANGUAGE sql AS 'SELECT 1'; CREATE PROCEDURE g(a text) LANGUAGE sql AS 'SELECT 1'; ALTER FUNCTION g SECURITY DEFINER;`,
      "g",
    )["security"],
    "definer",
  );
});

void functionKey;
void one;
void diagnostics;

const callers = `
CREATE FUNCTION h(a int, b int) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT a + b';
CREATE FUNCTION t0() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE SCHEMA o;
CREATE TABLE t (
  a int DEFAULT h(1, 2),
  b int CHECK (h(b, 1) > 0),
  c int GENERATED ALWAYS AS (h(a, 1)) STORED
);
CREATE INDEX i ON t ((h(a, 2)));
CREATE VIEW v AS SELECT h(a, 1) AS x FROM t;
CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW WHEN (h(NEW.a, 1) > 0) EXECUTE FUNCTION t0();
CREATE FUNCTION w(a int DEFAULT h(1, 1)) RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT h(a, 1); END;
COMMENT ON FUNCTION h(int, int) IS 'adds';
`;

/** Every call to a declared function in the model, as `schema.name`. */
const calledBy = (sql: string): readonly string[] => {
  const found = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      if (record["_tag"] === "FunctionCall" && typeof record["schema"] === "string") {
        found.add(`${record["schema"]}.${String(record["name"])}`);
      }
      Object.values(record).forEach(visit);
    }
  };
  visit(model(sql));
  return [...found].toSorted();
};

test("RENAME TO and SET SCHEMA re-key the entry and every caller follows", () => {
  assert.deepEqual(calledBy(callers), ["public.h"]);
  const renamed = `${callers}ALTER FUNCTION h(int, int) RENAME TO k;`;
  assert.deepEqual(calledBy(renamed), ["public.k"]);
  const keys = functionsOf(renamed).map(functionKey);
  assert.ok(
    keys.includes(
      functionKey({
        identity: { name: "k", schema: "public" },
        signature: [{ name: "integer" }, { name: "integer" }],
      }),
    ),
  );
  assert.ok(!functionsOf(renamed).some((item) => item.name === "h"));
  // The trigger's executed function follows too.
  const triggers = model(`${callers}ALTER FUNCTION t0() RENAME TO t1;`).triggers ?? [];
  assert.deepEqual((triggers[0]!.definition as Record<string, unknown>)["function"], {
    name: "t1",
    schema: "public",
  });
  const moved = `${callers}ALTER FUNCTION h(int, int) SET SCHEMA o;`;
  assert.deepEqual(calledBy(moved), ["o.h"]);
  assert.equal(functionsOf(moved).find((item) => item.name === "h")!.identity.schema, "o");
  const triggerMoved = model(`${callers}ALTER FUNCTION t0() SET SCHEMA o;`).triggers ?? [];
  assert.deepEqual((triggerMoved[0]!.definition as Record<string, unknown>)["function"], {
    name: "t0",
    schema: "o",
  });
  // The comment stays on the routine.
  assert.equal(model(renamed).functions!.find((item) => item.name === "k")!.comment, "adds");
  // The new name is usable and the old one is not.
  const after = `${renamed}CREATE VIEW v2 AS SELECT k(1, 2) AS x;`;
  assert.deepEqual(calledBy(after), ["public.k"]);
  assert.match(
    diagnostics(`${renamed}CREATE VIEW v2 AS SELECT h(1, 2) AS x;`)[0]!,
    /^UndeclaredFunction/,
  );
  // Moving to where the routine is changes nothing.
  assert.deepEqual(calledBy(`${callers}ALTER FUNCTION h(int, int) SET SCHEMA public;`), [
    "public.h",
  ]);
});

test("RENAME TO and SET SCHEMA refuse a collision and a missing schema", () => {
  const twice = `CREATE FUNCTION f(a int) RETURNS int LANGUAGE sql AS 'SELECT 1'; CREATE FUNCTION g(a int) RETURNS int LANGUAGE sql AS 'SELECT 1'; CREATE SCHEMA o; CREATE FUNCTION o.f(a int) RETURNS int LANGUAGE sql AS 'SELECT 1';`;
  assert.match(
    diagnostics(`${twice}ALTER FUNCTION f(int) RENAME TO g;`)[0]!,
    /^DuplicateFunction: .*already exists in schema "public"/,
  );
  assert.match(diagnostics(`${twice}ALTER FUNCTION f(int) RENAME TO f;`)[0]!, /^DuplicateFunction/);
  assert.match(
    diagnostics(`${twice}ALTER FUNCTION f(int) SET SCHEMA o;`)[0]!,
    /^DuplicateFunction: .*already exists in schema "o"/,
  );
  assert.match(
    diagnostics(`${twice}ALTER FUNCTION f(int) SET SCHEMA nosuch;`)[0]!,
    /^UndeclaredNamespace: .*schema "nosuch"/,
  );
  // Another signature is no collision, and a procedure takes the name of a function of other types.
  assert.equal(functionsOf(`${twice}ALTER FUNCTION f(int) RENAME TO g2;`).length, 3);
  assert.match(
    diagnostics(
      `${twice}CREATE PROCEDURE q(a int) LANGUAGE sql AS 'SELECT 1'; ALTER PROCEDURE q(int) RENAME TO g;`,
    )[0]!,
    /^DuplicateFunction/,
  );
});

test("a call that reaches the routine among other overloads cannot follow a rename", () => {
  const overloaded = `CREATE FUNCTION h(a int) RETURNS int LANGUAGE sql AS 'SELECT a'; CREATE FUNCTION h(a text) RETURNS int LANGUAGE sql AS 'SELECT 1'; CREATE VIEW v AS SELECT h(1) AS x;`;
  const [message] = diagnostics(`${overloaded}ALTER FUNCTION h(int) RENAME TO k;`);
  assert.match(
    message!,
    /^NotModelledYet: .*called with other overloads of its name by view public\.v/,
  );
  // A call of another arity reaches one routine only, and follows.
  assert.deepEqual(
    calledBy(
      `${callers}CREATE FUNCTION h(a text) RETURNS int LANGUAGE sql AS 'SELECT 1'; ALTER FUNCTION h(int, int) RENAME TO k;`,
    ),
    ["public.k"],
  );
});

test("OWNER TO, DEPENDS ON EXTENSION and CREATE OR REPLACE", () => {
  const owned = (sql: string) => definitionOf(`${setup}${sql}`, "p")["postgresql:owner"];
  assert.equal(owned("ALTER PROCEDURE p(int) OWNER TO bob;"), "bob");
  assert.equal(
    owned("ALTER PROCEDURE p(int) OWNER TO bob; ALTER ROUTINE p(int) OWNER TO current_user;"),
    undefined,
  );
  assert.equal(owned("ALTER ROUTINE p(int) OWNER TO current_role;"), undefined);
  const depends = (sql: string) =>
    definitionOf(`CREATE EXTENSION pg_trgm; ${setup}${sql}`)["postgresql:dependsOn"];
  assert.deepEqual(depends("ALTER FUNCTION f(int) DEPENDS ON EXTENSION pg_trgm;"), ["pg_trgm"]);
  assert.deepEqual(
    depends(
      "ALTER FUNCTION f(int) DEPENDS ON EXTENSION pg_trgm; ALTER FUNCTION f(int) DEPENDS ON EXTENSION plpgsql;",
    ),
    ["pg_trgm", "plpgsql"],
  );
  assert.equal(
    depends(
      "ALTER FUNCTION f(int) DEPENDS ON EXTENSION pg_trgm; ALTER FUNCTION f(int) NO DEPENDS ON EXTENSION pg_trgm;",
    ),
    undefined,
  );
  assert.deepEqual(depends("ALTER FUNCTION f(int) DEPENDS ON EXTENSION plpgsql;"), ["plpgsql"]);
  assert.match(
    diagnostics(`${setup}ALTER FUNCTION f(int) DEPENDS ON EXTENSION nosuch;`)[0]!,
    /^UndeclaredExtension: .*extension "nosuch" does not exist/,
  );
  assert.match(
    diagnostics(`${setup}ALTER FUNCTION f(int) NO DEPENDS ON EXTENSION nosuch;`)[0]!,
    /^UndeclaredExtension/,
  );
  // CREATE OR REPLACE keeps the owner and the dependency, and replaces the rest.
  const kept = definitionOf(
    `CREATE EXTENSION pg_trgm; ${setup}ALTER FUNCTION f(int) OWNER TO bob; ALTER FUNCTION f(int) SET work_mem = '1MB'; ALTER FUNCTION f(int) DEPENDS ON EXTENSION pg_trgm; CREATE OR REPLACE FUNCTION f(a int) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT 2';`,
  );
  assert.equal(kept["postgresql:owner"], "bob");
  assert.deepEqual(kept["postgresql:dependsOn"], ["pg_trgm"]);
  assert.equal(kept["volatility"], "immutable");
  assert.equal(kept["set"], undefined);
});

test("ALTER FUNCTION does not re-check what uses the function", () => {
  // PostgreSQL does not re-check an index that calls a function whose volatility changes.
  const sql = `CREATE FUNCTION h(a int) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT a'; CREATE TABLE t (a int); CREATE INDEX i ON t ((h(a))); ALTER FUNCTION h(int) VOLATILE;`;
  assert.equal(definitionOf(sql, "h")["volatility"], undefined);
});

test("RENAME leaves the link symbol of a C function alone", () => {
  const head = "CREATE FUNCTION f() RETURNS language_handler LANGUAGE c AS '$libdir/x'";
  assert.equal(one(`${head}; ALTER FUNCTION f() RENAME TO g`, "g").definition["linkSymbol"], "f");
  const linked = "CREATE FUNCTION f() RETURNS language_handler LANGUAGE c AS '$libdir/x', 'g'";
  const dropped = one(`${linked}; ALTER FUNCTION f() RENAME TO g`, "g").definition;
  assert.equal(dropped["linkSymbol"], undefined);
  assert.equal(one(`${linked}; ALTER FUNCTION f() RENAME TO h`, "h").definition["linkSymbol"], "g");
});

test("a rename or move of the SUPPORT function updates the routines that name it", () => {
  const sql = `CREATE SCHEMA s;
    CREATE FUNCTION gs_support(internal) RETURNS internal LANGUAGE internal AS 'generate_series_int4_support';
    CREATE FUNCTION gs(integer, integer) RETURNS SETOF integer LANGUAGE internal IMMUTABLE STRICT SUPPORT gs_support AS 'generate_series_int4';`;
  assert.deepEqual(
    definitionOf(`${sql}ALTER FUNCTION gs_support(internal) RENAME TO x;`, "gs")["support"],
    { name: "x", schema: "public" },
  );
  assert.deepEqual(
    definitionOf(`${sql}ALTER FUNCTION gs_support(internal) SET SCHEMA s;`, "gs")["support"],
    { name: "gs_support", schema: "s" },
  );
});

test("a rename of an overload of the SUPPORT function leaves the routines that name it alone", () => {
  const sql = `CREATE FUNCTION gs_support(internal) RETURNS internal LANGUAGE internal AS 'generate_series_int4_support';
    CREATE FUNCTION gs_support(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1';
    CREATE FUNCTION gs(integer, integer) RETURNS SETOF integer LANGUAGE internal IMMUTABLE STRICT SUPPORT gs_support AS 'generate_series_int4';`;
  assert.deepEqual(
    definitionOf(`${sql}ALTER FUNCTION gs_support(integer) RENAME TO x;`, "gs")["support"],
    { name: "gs_support", schema: "public" },
  );
});
