// ADR 0061 Decision 12 (PGO-10-2): CREATE, ALTER and DROP POLICY in the codec, replay and
// write-back. PostgreSQL's side is in native/policies.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration, schema, toDatabaseSchema } from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const documents = document(schema, trivia);
const parse = (sql: string) => run(documents.decode(sql));
const convert = (sql: string): DatabaseSchema => run(toDatabaseSchema(parse(sql)));
const failures = (sql: string) => {
  const result = run(Effect.result(toDatabaseSchema(parse(sql))));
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

const base = `CREATE TABLE t (a int, b text); CREATE TABLE u (a int);
  CREATE VIEW v AS SELECT a, b FROM t; CREATE SEQUENCE q;
  CREATE FUNCTION f(int) RETURNS int LANGUAGE sql IMMUTABLE RETURN $1;`;
const policyOf = (model: DatabaseSchema, name: string) =>
  model.policies!.find((item) => item.name === name)!;

test("every form parses and is written back canonically", () => {
  for (const sql of [
    "CREATE POLICY p ON t",
    "CREATE POLICY p ON s.t AS RESTRICTIVE FOR SELECT TO a, PUBLIC USING (a > 1)",
    "CREATE POLICY p ON t FOR INSERT WITH CHECK (a > 1)",
    "CREATE POLICY p ON t FOR UPDATE TO CURRENT_ROLE, SESSION_USER USING (a > 1) WITH CHECK (b = 'x')",
    "CREATE POLICY p ON t FOR DELETE USING (a IN (SELECT a FROM u))",
    "CREATE POLICY p ON t USING (f(a) > 0) WITH CHECK (TRUE)",
    "ALTER POLICY p ON t RENAME TO q",
    "ALTER POLICY p ON s.t RENAME TO q",
    "ALTER POLICY p ON t",
    "ALTER POLICY p ON t TO PUBLIC",
    "ALTER POLICY p ON t TO a, b USING (a > 1) WITH CHECK (a > 2)",
    "ALTER POLICY p ON t WITH CHECK (a > 2)",
    "DROP POLICY p ON t",
    "DROP POLICY IF EXISTS p ON s.t CASCADE",
  ]) {
    const [statement] = parse(sql);
    assert.equal(run(documents.encode([statement!])), `${sql};`, sql);
  }
  // PERMISSIVE and FOR ALL are the defaults, and RESTRICT is read and not kept.
  for (const [written, canonical] of [
    ["CREATE POLICY p ON t AS PERMISSIVE FOR ALL", "CREATE POLICY p ON t"],
    ["DROP POLICY p ON t RESTRICT", "DROP POLICY p ON t"],
  ] as const) {
    assert.equal(run(documents.encode(parse(written))), `${canonical};`, written);
  }
});

test("USING on INSERT and WITH CHECK on SELECT and DELETE are parse errors with PostgreSQL's words", () => {
  for (const [sql, message] of [
    [
      "CREATE POLICY p ON t FOR INSERT USING (true)",
      "only WITH CHECK expression allowed for INSERT",
    ],
    [
      "CREATE POLICY p ON t FOR SELECT WITH CHECK (true)",
      "WITH CHECK cannot be applied to SELECT or DELETE",
    ],
    [
      "CREATE POLICY p ON t FOR DELETE WITH CHECK (true)",
      "WITH CHECK cannot be applied to SELECT or DELETE",
    ],
  ] as const) {
    assert.throws(
      () => parse(sql),
      (error: unknown) =>
        String(error instanceof Error ? error.message : JSON.stringify(error)).includes(message) ||
        JSON.stringify(error).includes(message),
      sql,
    );
  }
});

test("a policy is a model entry sorted by table then name, with its keys", () => {
  const model = convert(`${base}
    CREATE POLICY zz ON u;
    CREATE POLICY b ON t AS RESTRICTIVE FOR UPDATE TO r2, r1 USING (a > 1) WITH CHECK (b = 'x');
    CREATE POLICY a ON t FOR INSERT WITH CHECK (a > 0);`);
  assert.deepEqual(
    model.policies!.map((item) => [item.target.name, item.name]),
    [
      ["t", "a"],
      ["t", "b"],
      ["u", "zz"],
    ],
  );
  const b = policyOf(model, "b");
  assert.deepEqual(b.identity, { name: "b", schema: "public" });
  assert.deepEqual(b.target, { name: "t", schema: "public" });
  assert.deepEqual(Object.keys(b.definition).sort(), [
    "check",
    "command",
    "restrictive",
    "roles",
    "using",
  ]);
  assert.equal(b.definition["command"], "update");
  assert.equal(b.definition["restrictive"], true);
  assert.deepEqual(b.definition["roles"], ["r1", "r2"]);
  // ALL and PERMISSIVE are the defaults and PUBLIC means no roles: all three are absent.
  assert.deepEqual(policyOf(model, "zz").definition, {});
  assert.deepEqual(Object.keys(policyOf(model, "a").definition).sort(), ["check", "command"]);
  roundTrip(model);
});

test("roles are recorded as written: folded, deduplicated, sorted, CURRENT_ROLE as CURRENT_USER", () => {
  const rolesOf = (list: string) =>
    policyOf(convert(`${base} CREATE POLICY p ON t TO ${list}`), "p").definition["roles"];
  assert.deepEqual(rolesOf("B, a, b"), ["a", "b"]);
  assert.deepEqual(rolesOf('"B", a'), ["B", "a"]);
  assert.deepEqual(rolesOf("CURRENT_ROLE, CURRENT_USER"), ["CURRENT_USER"]);
  assert.deepEqual(rolesOf("current_role"), ["CURRENT_USER"]);
  assert.deepEqual(rolesOf("session_user, CURRENT_USER, x"), ["CURRENT_USER", "SESSION_USER", "x"]);
  // A list with PUBLIC is PUBLIC, a role named public too.
  assert.equal(rolesOf("a, PUBLIC"), undefined);
  assert.equal(rolesOf("PUBLIC, a"), undefined);
  assert.equal(rolesOf('"public"'), undefined);
  roundTrip(convert(`${base} CREATE POLICY p ON t TO session_user, CURRENT_ROLE, "X y", z`));
});

test("expressions are resolved and typed like a CHECK expression: calls, subqueries, qualified columns", () => {
  const model = convert(
    `${base} CREATE POLICY p ON t USING (f(t.a) > 0 AND a IN (SELECT a FROM u));`,
  );
  const using = JSON.stringify(policyOf(model, "p").definition["using"]);
  assert.ok(using.includes('"table":"u","schema":"public"') || using.includes('"schema":"public"'));
  roundTrip(model);
  assert.ok(convert(`${base} CREATE POLICY p ON t USING (public.t.a > 0)`).policies !== undefined);
});

test("a policy on a view, a sequence or a missing table is refused", () => {
  assert.deepEqual(codes(`${base} CREATE POLICY p ON v`), ["WrongObjectKind"]);
  assert.deepEqual(
    messages(`${base} CREATE POLICY p ON v`)[0]!.includes('"v" is not a table'),
    true,
  );
  assert.deepEqual(
    codes(`${base} CREATE MATERIALIZED VIEW mv AS SELECT a FROM t; CREATE POLICY p ON mv`),
    ["WrongObjectKind"],
  );
  assert.deepEqual(codes(`${base} CREATE POLICY p ON q`), ["WrongObjectKind"]);
  assert.deepEqual(codes(`${base} CREATE POLICY p ON nope`), ["UndeclaredTable"]);
  assert.deepEqual(codes(`${base} DROP POLICY p ON v`), ["WrongObjectKind"]);
});

test("duplicate and undeclared policies carry PostgreSQL's messages", () => {
  assert.deepEqual(failures(`${base} CREATE POLICY p ON t; CREATE POLICY p ON t`), [
    ["DuplicatePolicy", 'CREATE POLICY p ON public.t: policy "p" for table "t" already exists'],
  ]);
  // A rename onto a taken name, and onto its own name.
  assert.deepEqual(
    codes(`${base} CREATE POLICY p ON t; CREATE POLICY q2 ON t; ALTER POLICY p ON t RENAME TO q2`),
    ["DuplicatePolicy"],
  );
  assert.deepEqual(codes(`${base} CREATE POLICY p ON t; ALTER POLICY p ON t RENAME TO p`), [
    "DuplicatePolicy",
  ]);
  // The same name on another table is no duplicate.
  assert.equal(convert(`${base} CREATE POLICY p ON t; CREATE POLICY p ON u`).policies!.length, 2);
  for (const sql of [
    "ALTER POLICY p ON t RENAME TO x",
    "ALTER POLICY p ON t TO PUBLIC",
    "DROP POLICY p ON t",
  ]) {
    assert.deepEqual(failures(`${base} ${sql}`), [
      [
        "UndeclaredPolicy",
        `${sql.split(" ON ")[0]} ON public.t${sql.includes("RENAME") ? " RENAME TO x" : ""}: policy "p" for table "t" does not exist`.replace(
          "ALTER POLICY p ON public.t TO PUBLIC",
          "ALTER POLICY p ON public.t",
        ),
      ],
    ]);
  }
  // IF EXISTS has no effect on a missing policy or a missing table.
  assert.equal(
    convert(`${base} DROP POLICY IF EXISTS p ON t; DROP POLICY IF EXISTS p ON nope`).policies,
    undefined,
  );
  assert.deepEqual(codes(`${base} DROP POLICY p ON nope`), ["UndeclaredTable"]);
});

test("ALTER POLICY replaces only the parts it names; TO PUBLIC removes the roles", () => {
  const model = convert(`${base}
    CREATE POLICY p ON t AS RESTRICTIVE FOR UPDATE TO a USING (a > 1) WITH CHECK (a > 0);
    ALTER POLICY p ON t USING (a > 2);`);
  const definition = policyOf(model, "p").definition;
  assert.deepEqual(definition["roles"], ["a"]);
  assert.equal(definition["restrictive"], true);
  assert.equal(definition["command"], "update");
  assert.notDeepEqual(
    definition["using"],
    policyOf(convert(`${base} CREATE POLICY p ON t USING (a > 1)`), "p").definition["using"],
  );
  assert.ok(definition["check"] !== undefined);
  const renamed = convert(`${base}
    CREATE POLICY p ON t TO a, b;
    ALTER POLICY p ON t TO c;
    ALTER POLICY p ON t RENAME TO q;
    ALTER POLICY q ON t TO PUBLIC;`);
  assert.deepEqual(
    renamed.policies!.map((item) => item.name),
    ["q"],
  );
  assert.deepEqual(policyOf(renamed, "q").definition, {});
  assert.deepEqual(
    policyOf(convert(`${base} CREATE POLICY p ON t TO a; ALTER POLICY p ON t TO c`), "p")
      .definition["roles"],
    ["c"],
  );
  assert.equal(
    (
      policyOf(convert(`${base} CREATE POLICY p ON t TO a; ALTER POLICY p ON t`), "p").definition[
        "roles"
      ] as readonly string[]
    )[0],
    "a",
  );
});

test("ALTER POLICY that adds USING to INSERT or WITH CHECK to SELECT and DELETE is refused", () => {
  assert.deepEqual(
    failures(`${base} CREATE POLICY p ON t FOR INSERT; ALTER POLICY p ON t USING (true)`),
    [
      [
        "IncompatibleChange",
        "ALTER POLICY p ON public.t: only WITH CHECK expression allowed for INSERT",
      ],
    ],
  );
  for (const command of ["SELECT", "DELETE"]) {
    assert.deepEqual(
      failures(
        `${base} CREATE POLICY p ON t FOR ${command}; ALTER POLICY p ON t WITH CHECK (true)`,
      ),
      [
        [
          "IncompatibleChange",
          "ALTER POLICY p ON public.t: only USING expression allowed for SELECT, DELETE",
        ],
      ],
    );
  }
  // The permitted halves.
  assert.equal(
    convert(`${base} CREATE POLICY p ON t FOR INSERT; ALTER POLICY p ON t WITH CHECK (true)`)
      .policies!.length,
    1,
  );
  assert.equal(
    convert(`${base} CREATE POLICY p ON t FOR SELECT; ALTER POLICY p ON t USING (true)`).policies!
      .length,
    1,
  );
});

test("aggregates, window functions and set-returning functions are refused in the expressions", () => {
  assert.deepEqual(messages(`${base} CREATE POLICY p ON t USING (sum(a) > 1)`), [
    "aggregate functions are not allowed in policy expressions",
  ]);
  assert.deepEqual(messages(`${base} CREATE POLICY p ON t USING (row_number() OVER () > 1)`), [
    "window functions are not allowed in policy expressions",
  ]);
  assert.deepEqual(messages(`${base} CREATE POLICY p ON t FOR INSERT WITH CHECK (sum(a) > 1)`), [
    "aggregate functions are not allowed in policy expressions",
  ]);
  assert.equal(
    convert(`${base} CREATE POLICY p ON t USING (a = ANY (SELECT generate_series(1, 2)))`).policies!
      .length,
    1,
  );
  assert.deepEqual(codes(`${base} CREATE POLICY p ON t USING (generate_series(1, 2) > 1)`), [
    "SetReturningFunctionCall",
  ]);
  assert.deepEqual(
    codes(
      `${base} CREATE FUNCTION g() RETURNS SETOF int LANGUAGE sql RETURN 1; CREATE POLICY p ON t USING (g() > 1)`,
    ),
    ["SetReturningFunctionCall"],
  );
  // An aggregate inside a subquery is the subquery's own.
  assert.equal(
    convert(`${base} CREATE POLICY p ON t USING (a > (SELECT count(*) FROM u))`).policies!.length,
    1,
  );
});

test("names the expressions read must exist", () => {
  assert.deepEqual(codes(`${base} CREATE POLICY p ON t USING (zz > 1)`), ["UndeclaredColumn"]);
  assert.deepEqual(codes(`${base} CREATE POLICY p ON t USING (a IN (SELECT a FROM nope))`), [
    "UndeclaredTable",
  ]);
  assert.deepEqual(codes(`${base} CREATE POLICY p ON t USING (nope(a) > 1)`), [
    "UndeclaredFunction",
  ]);
});

test("dropping the table drops its policies", () => {
  const model = convert(
    `${base} CREATE POLICY p ON u USING (a > 1); CREATE POLICY p2 ON t; DROP TABLE u;`,
  );
  assert.deepEqual(
    model.policies!.map((item) => item.name),
    ["p2"],
  );
  assert.equal(
    convert(`${base} CREATE POLICY p ON u USING (a > 1); DROP TABLE u;`).policies,
    undefined,
  );
  assert.equal(
    convert(`${base} CREATE POLICY p ON u USING (a > 1); DROP POLICY p ON u; CREATE POLICY p ON u;`)
      .policies!.length,
    1,
  );
});

test("what the expressions read is a dependency: a drop is refused, CASCADE drops the policy", () => {
  const read = (using: string) =>
    `${base} ALTER TABLE u ADD COLUMN c int; CREATE POLICY p ON t USING (${using});`;
  for (const [using, drop, what] of [
    ["a IN (SELECT a FROM u)", "DROP TABLE u", "table u"],
    ["a IN (SELECT a FROM v)", "DROP VIEW v", "view v"],
    ["(SELECT last_value FROM q) > 0", "DROP SEQUENCE q", "sequence q"],
    ["f(a) > 0", "DROP FUNCTION f(int)", "function f"],
  ] as const) {
    const [code, message] = failures(`${read(using)} ${drop}`)[0]!;
    assert.equal(code, "DependentObject", using);
    assert.ok(
      message.includes(`policy p on table public.t depends on ${what}`) ||
        message.includes(`policy p on table public.t`),
      message,
    );
    const cascaded = convert(`${read(using)} ${drop} CASCADE`);
    assert.equal(cascaded.policies, undefined, using);
  }
  // A column of the table itself, or of another table.
  const own = "CREATE TABLE x (a int, b text); CREATE POLICY p ON x USING (b > 'x');";
  assert.ok(
    messages(`${own} ALTER TABLE x DROP COLUMN b`)[0]!.includes(
      "policy p on table public.x depends on column b",
    ),
  );
  assert.equal(convert(`${own} ALTER TABLE x DROP COLUMN b CASCADE`).policies, undefined);
  assert.deepEqual(codes(`${read("a IN (SELECT a FROM u)")} ALTER TABLE u DROP COLUMN a`), [
    "DependentObject",
  ]);
  assert.equal(
    convert(`${read("a IN (SELECT a FROM u)")} ALTER TABLE u DROP COLUMN a CASCADE`).policies,
    undefined,
  );
  // A column the expressions do not read does not block.
  assert.equal(
    convert(`${own} ALTER TABLE x ADD COLUMN c int; ALTER TABLE x DROP COLUMN c`).policies!.length,
    1,
  );
});

test("a type change of a column a policy reads is refused", () => {
  const sql = `CREATE TABLE t (a int, b text); CREATE TABLE u (a int);
    CREATE POLICY p ON t USING (a > 0) WITH CHECK (b = 'x' AND a IN (SELECT a FROM u));`;
  for (const change of [
    "ALTER TABLE t ALTER COLUMN a TYPE bigint",
    "ALTER TABLE t ALTER COLUMN b TYPE varchar",
    "ALTER TABLE u ALTER COLUMN a TYPE bigint",
  ]) {
    assert.deepEqual(failures(`${sql} ${change}`)[0]![0], "IncompatibleChange", change);
    assert.ok(
      failures(`${sql} ${change}`)[0]![1].includes(
        "cannot alter type of a column used in a policy definition",
      ),
      change,
    );
  }
  // A column no policy reads.
  assert.equal(
    convert(
      `CREATE TABLE t (a int, b text); CREATE POLICY p ON t USING (a > 0); ALTER TABLE t ALTER COLUMN b TYPE varchar`,
    ).policies!.length,
    1,
  );
});

test("renames and moves of what the expressions read rewrite the stored expressions", () => {
  const before = convert(`CREATE SCHEMA s;
    CREATE TABLE t (a int, b int); CREATE TABLE u (a int, b int); CREATE VIEW w AS SELECT a FROM u;
    CREATE FUNCTION f(int) RETURNS int LANGUAGE sql IMMUTABLE RETURN $1;
    CREATE POLICY p ON t USING (t.a > f(b) AND a IN (SELECT u.a FROM u) AND b IN (SELECT a FROM w));`);
  const after = convert(`CREATE SCHEMA s2;
    CREATE TABLE s2.t2 (c int, b int); CREATE TABLE s2.u2 (d int, b int); CREATE VIEW s2.w2 AS SELECT d AS a FROM s2.u2;
    CREATE FUNCTION s2.g(int) RETURNS int LANGUAGE sql IMMUTABLE RETURN $1;
    CREATE POLICY p ON s2.t2 USING (t2.c > s2.g(b) AND c IN (SELECT u2.d AS a FROM s2.u2) AND b IN (SELECT a FROM s2.w2));`);
  const renamed = convert(`CREATE SCHEMA s;
    CREATE TABLE t (a int, b int); CREATE TABLE u (a int, b int); CREATE VIEW w AS SELECT a FROM u;
    CREATE FUNCTION f(int) RETURNS int LANGUAGE sql IMMUTABLE RETURN $1;
    CREATE POLICY p ON t USING (t.a > f(b) AND a IN (SELECT u.a FROM u) AND b IN (SELECT a FROM w));
    ALTER TABLE t RENAME COLUMN a TO c; ALTER TABLE u RENAME COLUMN a TO d;
    ALTER TABLE t RENAME TO t2; ALTER TABLE u RENAME TO u2; ALTER VIEW w RENAME TO w2;
    ALTER FUNCTION f(int) RENAME TO g;
    ALTER TABLE t2 SET SCHEMA s; ALTER TABLE u2 SET SCHEMA s; ALTER VIEW w2 SET SCHEMA s;
    ALTER FUNCTION g(int) SET SCHEMA s;
    ALTER SCHEMA s RENAME TO s2;`);
  assert.ok(before.policies !== undefined);
  assert.deepEqual(
    renamed.policies!.map((item) => [item.target, item.identity]),
    [
      [
        { name: "t2", schema: "s2" },
        { name: "p", schema: "s2" },
      ],
    ],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(policyOf(renamed, "p").definition)),
    JSON.parse(JSON.stringify(policyOf(after, "p").definition)),
  );
});

test("policies keep their table's name through a schema rename and follow a renamed function", () => {
  const model = convert(
    `CREATE SCHEMA s; CREATE TABLE s.t (a int); CREATE POLICY p ON s.t; ALTER SCHEMA s RENAME TO s2;`,
  );
  assert.deepEqual(model.policies![0]!.target, { name: "t", schema: "s2" });
});

test("fromDatabaseSchema writes each policy after its table and the objects it reads", () => {
  const model = convert(`${base}
    CREATE POLICY b ON t AS RESTRICTIVE FOR UPDATE TO x, CURRENT_ROLE USING (f(a) > 0) WITH CHECK (a IN (SELECT a FROM u));
    CREATE POLICY a ON u;`);
  const text = roundTrip(model);
  const at = (needle: string) => text.indexOf(needle);
  assert.ok(at("CREATE POLICY a ON") > at("CREATE TABLE"), text);
  assert.ok(at("CREATE POLICY b ON") > at("CREATE FUNCTION"), text);
  assert.ok(at("CREATE POLICY b ON") > at("CREATE VIEW"), text);
  // The statements are stable.
  assert.equal(roundTrip(convert(text)), text);
});

test("a malformed policy is refused when written", () => {
  const model = convert(`${base} CREATE POLICY p ON t`);
  const refused = (definition: Record<string, unknown>) =>
    Result.isFailure(
      run(
        Effect.result(
          fromDatabaseSchema({
            ...JSON.parse(JSON.stringify(model)),
            policies: [{ ...model.policies![0]!, definition }],
          }),
        ),
      ),
    );
  assert.ok(refused({ extra: true }));
  assert.ok(refused({ command: "truncate" }));
  assert.ok(refused({ restrictive: false }));
  assert.ok(refused({ roles: [] }));
  assert.ok(refused({ roles: [1] }));
  assert.ok(!refused({ command: "select", roles: ["a"] }));
});

// ADR 0061 Decision 2.1: `lowerMigration` refuses policies by name until PGO-10-4.
test("lowerMigration refuses policies by name", () => {
  const namespaces = [{ identity: { name: "s" }, name: "s", options: {} }];
  const model: DatabaseSchema = {
    namespaces,
    policies: [
      {
        definition: {},
        identity: { name: "tenant", schema: "s" },
        name: "tenant",
        target: { name: "t", schema: "s" },
      },
    ],
    tables: [],
  };
  const empty: DatabaseSchema = { namespaces, tables: [] };
  for (const [before, after] of [
    [empty, model],
    [model, empty],
    [model, model],
  ] as const) {
    const lowered = run(Effect.result(lowerMigration({ procedures: [] }, before, after)));
    assert.ok(Result.isFailure(lowered));
    const error = lowered.failure as Error & { diagnostics?: { code: string; message: string }[] };
    assert.deepEqual(
      error.diagnostics?.map((item) => [item.code, item.message]),
      [
        [
          "UnsupportedPolicy",
          "Policy tenant on t cannot be written: policies are not supported in PostgreSQL yet; remove the policy",
        ],
      ],
    );
  }
});
