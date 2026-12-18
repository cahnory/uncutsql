// ADR 0061 Decision 11 (PGO-09-2): CREATE [OR REPLACE] RULE, ALTER RULE, DROP RULE, ENABLE and
// DISABLE RULE and the "_RETURN" rule in the codec, replay and write-back. PostgreSQL's side is in
// native/rules.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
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

const base = `CREATE TABLE t (a int, b text); CREATE TABLE log (a int, b text);
  CREATE VIEW v AS SELECT a, b FROM t; CREATE TABLE u (a int);`;
const ruleOf = (model: DatabaseSchema, name: string) =>
  model.rules!.find((item) => item.name === name)!;

test("every form parses and is written back canonically", () => {
  for (const sql of [
    "CREATE RULE r AS ON INSERT TO t DO ALSO NOTHING",
    "CREATE OR REPLACE RULE r AS ON UPDATE TO s.t DO INSTEAD NOTHING",
    "CREATE RULE r AS ON DELETE TO t WHERE old.a > 1 DO ALSO INSERT INTO log VALUES (old.a, old.b)",
    "CREATE RULE r AS ON UPDATE TO t DO INSTEAD (UPDATE log SET a = new.a; DELETE FROM log WHERE a = old.a)",
    "CREATE RULE r AS ON INSERT TO t DO ALSO NOTIFY ch",
    "CREATE RULE r AS ON INSERT TO t DO ALSO (NOTIFY ch, 'payload'; SELECT 1)",
    "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO log VALUES (1, 'x') RETURNING a, b",
    'CREATE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD SELECT a, b FROM t',
    "CREATE RULE r AS ON INSERT TO t DO ALSO WITH x AS (SELECT 1 AS n) INSERT INTO log SELECT n, 'x' FROM x",
    "ALTER RULE r ON t RENAME TO q",
    "ALTER RULE r ON s.t RENAME TO q",
    "DROP RULE r ON t",
    "DROP RULE IF EXISTS r ON s.t CASCADE",
  ]) {
    const [statement] = parse(sql);
    assert.equal(run(documents.encode([statement!])), `${sql};`, sql);
  }
  // ALSO is the default and RESTRICT is read and not kept; a single action in parentheses, empty
  // items and a trailing `;` read as the list of their actions.
  for (const [written, canonical] of [
    [
      "CREATE RULE r AS ON INSERT TO t DO NOTHING",
      "CREATE RULE r AS ON INSERT TO t DO ALSO NOTHING",
    ],
    [
      "CREATE RULE r AS ON INSERT TO t DO (NOTIFY a)",
      "CREATE RULE r AS ON INSERT TO t DO ALSO NOTIFY a",
    ],
    ["CREATE RULE r AS ON INSERT TO t DO ()", "CREATE RULE r AS ON INSERT TO t DO ALSO NOTHING"],
    [
      "CREATE RULE r AS ON INSERT TO t DO (;; NOTIFY a;; NOTIFY b;)",
      "CREATE RULE r AS ON INSERT TO t DO ALSO (NOTIFY a; NOTIFY b)",
    ],
    ["DROP RULE r ON t RESTRICT", "DROP RULE r ON t"],
  ] as const) {
    assert.equal(run(documents.encode(parse(written))), `${canonical};`, written);
  }
});

test("NOTIFY is read only as a rule action", () => {
  assert.throws(() => parse("NOTIFY ch"));
});

test("a rule is a model entry sorted by target then name, with its keys", () => {
  const model = convert(`${base}
    CREATE RULE zz AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (NEW.a, NEW.b);
    CREATE RULE aa AS ON UPDATE TO t WHERE NEW.a > OLD.a DO INSTEAD NOTHING;
    CREATE RULE mm AS ON DELETE TO v DO INSTEAD DELETE FROM t WHERE a = OLD.a;
    ALTER TABLE t DISABLE RULE zz;
    ALTER TABLE t ENABLE REPLICA RULE aa;`);
  assert.deepEqual(
    model.rules!.map((item) => [item.target.name, item.name]),
    [
      ["t", "aa"],
      ["t", "zz"],
      ["v", "mm"],
    ],
  );
  const aa = ruleOf(model, "aa");
  assert.deepEqual(aa.identity, { name: "aa", schema: "public" });
  assert.deepEqual(aa.target, { name: "t", schema: "public" });
  assert.deepEqual(Object.keys(aa.definition).sort(), [
    "actions",
    "enabled",
    "event",
    "instead",
    "where",
  ]);
  assert.equal(aa.definition["event"], "update");
  assert.equal(aa.definition["instead"], true);
  assert.equal(aa.definition["enabled"], "replica");
  assert.deepEqual(aa.definition["actions"], []);
  // ALSO and origin are the defaults: their keys are absent.
  const mm = ruleOf(model, "mm");
  assert.deepEqual(Object.keys(mm.definition).sort(), ["actions", "event", "instead"]);
  assert.equal(ruleOf(model, "zz").definition["enabled"], "disabled");
  assert.equal("instead" in ruleOf(model, "zz").definition, false);
  assert.equal("where" in ruleOf(model, "zz").definition, false);
  assert.equal("enabled" in model.rules!.find((item) => item.name === "mm")!.definition, false);
  const text = roundTrip(model);
  assert.match(text, /CREATE RULE aa AS ON UPDATE TO public\.t/);
  assert.match(text, /ENABLE REPLICA RULE aa/);
  assert.match(text, /DISABLE RULE zz/);
});

test('the "_RETURN" rule replaces the query of a view and is never listed', () => {
  const model = convert(`${base}
    CREATE VIEW w WITH (security_barrier = true) AS SELECT a, b FROM t;
    CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO w DO INSTEAD SELECT a, b FROM t WHERE a > 0;
    CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD SELECT a, b FROM t UNION SELECT a, b FROM log;`);
  assert.equal(model.rules, undefined);
  const w = model.views!.find((item) => item.name === "w")!;
  assert.deepEqual(w.options, { "postgresql:securityBarrier": true });
  assert.match(JSON.stringify(w.query), /"where"/);
  assert.match(
    JSON.stringify(model.views!.find((item) => item.name === "v")!.query),
    /CompoundSelect/,
  );
  roundTrip(model);
});

test('the "_RETURN" rule is checked as checkRuleResultList checks it', () => {
  const refused = (rule: string, setup = "") =>
    messages(
      `${base} ${setup} CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD ${rule}`,
    );
  assert.ok(
    refused("SELECT a FROM t")[0]!.includes("SELECT rule's target list has too few entries"),
  );
  assert.ok(
    refused("SELECT a, b, a FROM t")[0]!.includes("SELECT rule's target list has too many entries"),
  );
  assert.ok(
    refused("SELECT a AS c, b FROM t")[0]!.includes(
      `SELECT rule's target entry 1 has different column name from column "a"`,
    ),
  );
  assert.ok(
    refused("SELECT a::bigint AS a, b FROM t")[0]!.includes(
      `SELECT rule's target entry 1 has different type from column "a"`,
    ),
  );
  assert.ok(
    messages(
      `CREATE TABLE tv (a varchar(5)); CREATE VIEW w AS SELECT a FROM tv;
       CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO w DO INSTEAD SELECT a::varchar(3) AS a FROM tv;`,
    )[0]!.includes(`SELECT rule's target entry 1 has different size from column "a"`),
  );
  for (const [rule, text] of [
    ["SELECT a, b FROM t WHERE a > 1", undefined],
    ["NOTHING", "rules on SELECT must have action INSTEAD SELECT"],
    [
      "(SELECT a, b FROM t; SELECT a, b FROM t)",
      "multiple actions for rules on SELECT are not implemented",
    ],
  ] as const) {
    if (text === undefined) {
      assert.doesNotThrow(() =>
        convert(`${base} CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD ${rule}`),
      );
    } else {
      assert.ok(refused(rule)[0]!.includes(text), rule);
    }
  }
  assert.deepEqual(
    codes(`${base} CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v DO ALSO SELECT a, b FROM t`),
    ["IncompatibleChange"],
  );
  assert.deepEqual(
    codes(
      `${base} CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v WHERE true DO INSTEAD SELECT a, b FROM t`,
    ),
    ["IncompatibleChange"],
  );
  assert.ok(
    messages(
      `${base} CREATE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD SELECT a, b FROM t`,
    )[0]!.includes(`"v" is already a view`),
  );
  assert.ok(
    messages(
      `${base} CREATE OR REPLACE RULE r AS ON SELECT TO v DO INSTEAD SELECT a, b FROM t`,
    )[0]!.includes(`view rule for "v" must be named "_RETURN"`),
  );
  // On a table, a materialized view or a non-relation.
  assert.deepEqual(codes(`${base} CREATE RULE r AS ON SELECT TO t DO INSTEAD SELECT 1, 'x'`), [
    "WrongObjectKind",
  ]);
  assert.ok(
    messages(`${base} CREATE MATERIALIZED VIEW m AS SELECT a FROM t;
      CREATE RULE r AS ON SELECT TO m DO INSTEAD SELECT a FROM t`)[0]!.includes(
      "rules on materialized views are not supported",
    ),
  );
});

test("a rule is refused as PostgreSQL refuses it", () => {
  const first = (sql: string) => failures(`${base} ${sql}`)[0]!;
  for (const [sql, code, text] of [
    ["CREATE RULE r AS ON INSERT TO nope DO NOTHING", "UndeclaredTable", "nope"],
    [
      "CREATE INDEX ix ON t (a); CREATE RULE r AS ON INSERT TO ix DO NOTHING",
      "WrongObjectKind",
      'cannot open relation "ix"',
    ],
    [
      "CREATE SEQUENCE sq; CREATE RULE r AS ON INSERT TO sq DO NOTHING",
      "WrongObjectKind",
      'relation "sq" cannot have rules',
    ],
    [
      "CREATE RULE r AS ON INSERT TO t DO NOTHING; CREATE RULE r AS ON UPDATE TO t DO NOTHING",
      "DuplicateRule",
      'rule "r" for relation "t" already exists',
    ],
    [
      'CREATE RULE "_RETURN" AS ON INSERT TO t DO NOTHING',
      "IncompatibleChange",
      'non-view rule for "t" must not be named "_RETURN"',
    ],
    [
      "CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (OLD.a, 'x')",
      "IncompatibleChange",
      "ON INSERT rule cannot use OLD",
    ],
    [
      "CREATE RULE r AS ON DELETE TO t DO ALSO INSERT INTO log VALUES (NEW.a, 'x')",
      "IncompatibleChange",
      "ON DELETE rule cannot use NEW",
    ],
    ["CREATE RULE r AS ON INSERT TO t WHERE OLD.a > 1 DO NOTHING", "UndeclaredColumn", "old"],
    ["CREATE RULE r AS ON UPDATE TO t WHERE a > 1 DO NOTHING", "IncompatibleChange", "ambiguous"],
    ["CREATE RULE r AS ON INSERT TO t WHERE NEW.nope > 1 DO NOTHING", "UndeclaredColumn", "nope"],
    [
      "CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (a, 'x')",
      "UndeclaredColumn",
      "a",
    ],
    [
      "CREATE RULE r AS ON INSERT TO t WHERE true DO ALSO NOTIFY ch",
      "IncompatibleChange",
      "rules with WHERE conditions can only have SELECT, INSERT, UPDATE, or DELETE actions",
    ],
    [
      "CREATE RULE r AS ON INSERT TO t WHERE true DO ALSO SELECT 1 UNION SELECT 2",
      "IncompatibleChange",
      "conditional UNION/INTERSECT/EXCEPT statements are not implemented",
    ],
    [
      "CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (1, 'x') RETURNING a",
      "IncompatibleChange",
      "RETURNING lists are not supported in non-INSTEAD rules",
    ],
    [
      "CREATE RULE r AS ON INSERT TO t WHERE NEW.a > 1 DO INSTEAD INSERT INTO log VALUES (1, 'x') RETURNING a, b",
      "IncompatibleChange",
      "RETURNING lists are not supported in conditional rules",
    ],
    [
      "CREATE RULE r AS ON INSERT TO t DO INSTEAD (INSERT INTO log VALUES (1, 'x') RETURNING a, b; INSERT INTO log VALUES (2, 'x') RETURNING a, b)",
      "IncompatibleChange",
      "cannot have multiple RETURNING lists in a rule",
    ],
    [
      "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO log VALUES (1, 'x') RETURNING a",
      "IncompatibleChange",
      "RETURNING list has too few entries",
    ],
    [
      "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO log VALUES (1, 'x') RETURNING a, b, a",
      "IncompatibleChange",
      "RETURNING list has too many entries",
    ],
    [
      "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO log VALUES (1, 'x') RETURNING b, a",
      "IncompatibleChange",
      `RETURNING list's entry 1 has different type from column "a"`,
    ],
  ] as const) {
    const [found, message] = first(sql);
    assert.equal(found, code, sql);
    assert.ok(message.includes(text), `${sql}: ${message}`);
  }
});

test("OR REPLACE replaces in every document and keeps the state", () => {
  const model = convert(`${base}
    CREATE RULE r AS ON UPDATE TO t DO ALSO INSERT INTO log VALUES (1, 'x');
    ALTER TABLE t DISABLE RULE r;
    CREATE OR REPLACE RULE r AS ON DELETE TO t DO INSTEAD NOTHING;
    CREATE OR REPLACE RULE fresh AS ON DELETE TO u DO INSTEAD NOTHING;`);
  assert.equal(model.rules!.length, 2);
  assert.deepEqual(ruleOf(model, "r").definition, {
    actions: [],
    enabled: "disabled",
    event: "delete",
    instead: true,
  });
});

test("ALTER RULE, DROP RULE and the state of a rule", () => {
  const model = convert(`${base}
    CREATE RULE a AS ON INSERT TO t DO NOTHING; CREATE RULE b AS ON INSERT TO t DO NOTHING;
    ALTER RULE a ON t RENAME TO c; DROP RULE b ON t; DROP RULE IF EXISTS b ON t; DROP RULE IF EXISTS x ON nope;
    ALTER TABLE ONLY t DISABLE RULE c; ALTER TABLE t ENABLE ALWAYS RULE c;`);
  assert.deepEqual(
    model.rules!.map((item) => [item.name, item.identity.name]),
    [["c", "c"]],
  );
  assert.equal(ruleOf(model, "c").definition["enabled"], "always");
  const back = convert(
    `${base} CREATE RULE a AS ON INSERT TO t DO NOTHING; ALTER TABLE t DISABLE RULE a; ALTER TABLE t ENABLE RULE a;`,
  );
  assert.equal("enabled" in ruleOf(back, "a").definition, false);
  const [renamed, dropped, state, view] = [
    failures(`${base} ALTER RULE a ON t RENAME TO b`)[0]!,
    failures(`${base} DROP RULE a ON t`)[0]!,
    failures(`${base} ALTER TABLE t DISABLE RULE a`)[0]!,
    failures(`${base} ALTER TABLE v DISABLE RULE a`)[0]!,
  ];
  for (const [found, text] of [
    [renamed, 'rule "a" for relation "t" does not exist'],
    [dropped, 'rule "a" for relation "t" does not exist'],
    [state, 'rule "a" for relation "t" does not exist'],
  ] as const) {
    assert.equal(found[0], "UndeclaredRule");
    assert.ok(found[1].includes(text), found[1]);
  }
  assert.equal(view[0], "AlterTableTargetNotTable");
  assert.ok(
    messages(
      `${base} CREATE RULE a AS ON INSERT TO t DO NOTHING; CREATE RULE b AS ON INSERT TO t DO NOTHING; ALTER RULE a ON t RENAME TO b`,
    )[0]!.includes('rule "b" for relation "t" already exists'),
  );
  assert.ok(
    messages(
      `${base} CREATE RULE a AS ON INSERT TO t DO NOTHING; ALTER RULE a ON t RENAME TO a`,
    )[0]!.includes('rule "a" for relation "t" already exists'),
  );
  assert.ok(
    messages(`${base} ALTER RULE "_RETURN" ON v RENAME TO x`)[0]!.includes(
      "renaming an ON SELECT rule is not allowed",
    ),
  );
  assert.deepEqual(codes(`${base} DROP RULE "_RETURN" ON v`), ["DependentObject"]);
  assert.deepEqual(codes(`${base} DROP RULE IF EXISTS "_RETURN" ON v`), ["DependentObject"]);
});

test("dropping, renaming or moving a relation drops or moves its rules", () => {
  const model = convert(`${base} CREATE SCHEMA s;
    CREATE RULE r1 AS ON INSERT TO t DO NOTHING;
    CREATE RULE r2 AS ON INSERT TO u DO NOTHING;
    CREATE RULE r3 AS ON INSERT TO v DO NOTHING;
    CREATE RULE r4 AS ON INSERT TO log DO NOTHING;
    ALTER TABLE t RENAME TO t2;
    ALTER TABLE u SET SCHEMA s;
    ALTER VIEW v RENAME TO v2;
    DROP TABLE log;`);
  assert.deepEqual(
    model.rules!.map((item) => [
      item.name,
      item.identity.schema,
      item.target.schema,
      item.target.name,
    ]),
    [
      ["r1", "public", "public", "t2"],
      ["r3", "public", "public", "v2"],
      ["r2", "s", "s", "u"],
    ],
  );
  roundTrip(model);
  const schemas =
    convert(`${base} CREATE SCHEMA s; CREATE TABLE s.x (a int); CREATE VIEW s.y AS SELECT a FROM s.x;
    CREATE RULE r AS ON INSERT TO s.x DO NOTHING; CREATE RULE q AS ON INSERT TO s.y DO NOTHING;
    ALTER SCHEMA s RENAME TO s2;`);
  assert.deepEqual(
    schemas.rules!.map((item) => [item.name, item.identity.schema, item.target.schema]),
    [
      ["r", "s2", "s2"],
      ["q", "s2", "s2"],
    ],
  );
  assert.equal(
    convert(`${base} CREATE SCHEMA s; CREATE TABLE s.x (a int);
      CREATE RULE r AS ON INSERT TO s.x DO NOTHING; DROP SCHEMA s CASCADE; DROP VIEW v;`).rules,
    undefined,
  );
  assert.equal(
    convert(
      `${base} CREATE VIEW w AS SELECT a FROM v; CREATE RULE r AS ON INSERT TO w DO NOTHING; DROP VIEW v CASCADE;`,
    ).rules,
    undefined,
  );
});

test("data statements on a relation with an enabled rule are rewritten; MERGE and WITH parts are refused", () => {
  const rules = `CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (NEW.a, NEW.b);
    CREATE RULE d AS ON DELETE TO v DO INSTEAD DELETE FROM t WHERE a = OLD.a;`;
  for (const sql of [
    "WITH x AS (INSERT INTO t VALUES (1, 'x') RETURNING a) SELECT a FROM x",
    "MERGE INTO t USING u ON t.a = u.a WHEN MATCHED THEN DELETE",
  ]) {
    const found = failures(`${base} ${rules} ${sql}`);
    assert.equal(found[0]![0], "IncompatibleChange", sql);
    assert.match(
      found[0]![1],
      /rules are not supported for data-modifying statements in WITH|MERGE is not supported/,
      sql,
    );
  }
  // The rewrite (PGO-09-4), other events, disabled rules and replica rules.
  for (const sql of [
    "INSERT INTO t VALUES (1, 'x')",
    "DELETE FROM v WHERE a = 1",
    "UPDATE t SET a = 1",
    "DELETE FROM t",
    "SELECT * FROM v",
    `ALTER TABLE t DISABLE RULE r; INSERT INTO t VALUES (1, 'x')`,
    `ALTER TABLE t ENABLE REPLICA RULE r; INSERT INTO t VALUES (1, 'x')`,
  ]) {
    assert.doesNotThrow(() => convert(`${base} ${rules} ${sql}`), sql);
  }
});

// PGO-09-3: a rule depends on everything its condition and actions read or write.
const reading = (from: string, extra = "") =>
  `${extra} CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log SELECT ${from};`;
const withRule = (setup: string, rule: string) => `${base} ${setup} ${rule}`;
/** Tables with no view on them, which would be the first dependent. */
const plain =
  "CREATE TABLE t (a int, b text); CREATE TABLE log (a int, b text); CREATE TABLE u (a int);";

test("dropping what a rule reads is refused with the rule named, and CASCADE drops the rule", () => {
  const cases: readonly (readonly [name: string, setup: string, drop: string, message: string])[] =
    [
      [
        "a table read",
        "CREATE TABLE x (a int);",
        "DROP TABLE x",
        "rule r on table public.t depends on table public.x",
      ],
      [
        "a table written",
        "CREATE TABLE x (a int, b text);",
        "DROP TABLE x",
        "rule r on table public.t depends on table public.x",
      ],
      [
        "a view read",
        "CREATE VIEW w AS SELECT a FROM u;",
        "DROP VIEW w",
        "rule r on table public.t depends on view public.w",
      ],
      [
        "a materialized view read",
        "CREATE MATERIALIZED VIEW w AS SELECT a FROM u;",
        "DROP MATERIALIZED VIEW w",
        "rule r on table public.t depends on materialized view public.w",
      ],
      [
        "a sequence read",
        "CREATE SEQUENCE x;",
        "DROP SEQUENCE x",
        "rule r on table public.t depends on sequence public.x",
      ],
      [
        "a function called",
        "CREATE FUNCTION f(int) RETURNS int LANGUAGE sql IMMUTABLE RETURN $1;",
        "DROP FUNCTION f(int)",
        "rule r on table public.t depends on function public.f",
      ],
      [
        "an aggregate called",
        "CREATE TABLE x (a int); CREATE AGGREGATE ag(int) (sfunc = int4pl, stype = int, initcond = '0');",
        "DROP AGGREGATE ag(int)",
        "rule r on table public.t depends on function public.ag",
      ],
      [
        "a type cast to",
        "CREATE TYPE mood AS ENUM ('a');",
        "DROP TYPE mood",
        "rule r on table public.t depends on type public.mood",
      ],
      [
        "a domain cast to",
        "CREATE DOMAIN dom AS int;",
        "DROP DOMAIN dom",
        "rule r on table public.t depends on type public.dom",
      ],
      [
        "a column read",
        "CREATE TABLE x (a int, b int);",
        "ALTER TABLE x DROP COLUMN a",
        "rule r on table public.t depends on column a",
      ],
    ];
  const rules: Readonly<Record<string, string>> = {
    "a column read": reading("x.a, 'x' FROM x"),
    "a domain cast to": reading("NEW.a::dom, 'x'"),
    "a function called": "CREATE RULE r AS ON INSERT TO t WHERE f(NEW.a) > 1 DO ALSO NOTHING;",
    "a materialized view read": reading("w.a, 'x' FROM w"),
    "an aggregate called": reading("ag(x.a), 'x' FROM x"),
    "a sequence read": reading("last_value, 'x' FROM x"),
    "a table read": reading("x.a, 'x' FROM x"),
    "a table written":
      "CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO x VALUES (NEW.a, NEW.b);",
    "a type cast to": reading("1, 'x' WHERE NEW.b::mood IS NULL").replace(
      "NEW.b::mood",
      "NULL::mood",
    ),
    "a view read": reading("w.a, 'x' FROM w"),
  };
  for (const [name, setup, drop, message] of cases) {
    const sql = withRule(setup, rules[name]!);
    const refused = failures(`${sql} ${drop};`);
    assert.equal(refused[0]![0], "DependentObject", name);
    assert.match(refused[0]![1], new RegExp(message.replace(/\./g, "\\.")), name);
    const kept = convert(`${sql} ${drop} CASCADE;`);
    assert.equal(kept.rules, undefined, name);
  }
});

test("a column a rule reads through OLD and NEW or writes is a dependency, its own relation included", () => {
  for (const [rule, column] of [
    ["CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (NEW.b, 'x')", "b"],
    ["CREATE RULE r AS ON INSERT TO t WHERE b <> 'x' DO ALSO NOTHING", "b"],
    ["CREATE RULE r AS ON DELETE TO t WHERE OLD.a > 1 DO ALSO NOTHING", "a"],
    ["CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log (b) VALUES ('x')", "b"],
  ] as const) {
    const table = rule.includes("INTO log") && rule.includes("(b)") ? "log" : "t";
    const refused = failures(`${plain} ${rule}; ALTER TABLE ${table} DROP COLUMN ${column};`);
    assert.equal(refused[0]![0], "DependentObject", rule);
    assert.match(refused[0]![1], /rule r on table public\.t depends on column/, rule);
    assert.equal(
      convert(`${plain} ${rule}; ALTER TABLE ${table} DROP COLUMN ${column} CASCADE;`).rules,
      undefined,
      rule,
    );
  }
  // A column the rule does not read goes without it.
  assert.equal(
    convert(
      `${plain} CREATE RULE r AS ON INSERT TO t DO ALSO NOTHING; ALTER TABLE t DROP COLUMN b;`,
    ).rules?.length,
    1,
  );
});

test("a type change of a column a rule reads is refused as PostgreSQL refuses it", () => {
  for (const [rule, alter] of [
    [
      "CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (NEW.a, 'x')",
      "ALTER TABLE t",
    ],
    [
      "CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log SELECT u.a, 'x' FROM u",
      "ALTER TABLE u",
    ],
  ] as const) {
    const found = failures(`${plain} ${rule}; ${alter} ALTER COLUMN a TYPE bigint;`);
    assert.equal(found[0]![0], "IncompatibleChange", rule);
    assert.match(
      found[0]![1],
      /cannot alter type of a column used by a view or rule: rule r on table public\.t depends on column a/,
      rule,
    );
  }
  // A column the rule does not read changes type freely.
  assert.doesNotThrow(() =>
    convert(
      `${plain} CREATE RULE r AS ON INSERT TO t DO ALSO NOTHING; ALTER TABLE t ALTER COLUMN b TYPE varchar;`,
    ),
  );
});

test("DROP SCHEMA … CASCADE drops the rules that read what it drops", () => {
  const model = convert(`${base} CREATE SCHEMA s; CREATE TABLE s.x (a int);
    CREATE FUNCTION s.f(int) RETURNS int LANGUAGE sql IMMUTABLE RETURN $1;
    CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log SELECT x.a, 'x' FROM s.x;
    CREATE RULE q AS ON INSERT TO u WHERE s.f(NEW.a) > 1 DO ALSO NOTHING;
    CREATE RULE k AS ON INSERT TO u DO ALSO NOTHING;
    DROP SCHEMA s CASCADE;`);
  assert.deepEqual(
    model.rules!.map((item) => item.name),
    ["k"],
  );
});

test("a rule follows the renames and moves of what it reads, as a view does", () => {
  /** The script with the change, and the script that wrote the result directly. */
  const same = (name: string, changed: string, direct: string) => {
    const left = convert(changed);
    const right = convert(direct);
    assert.deepEqual(left.rules, right.rules, name);
    assert.ok(left.rules !== undefined, name);
    roundTrip(left);
  };
  const rule = (parts: string) => `CREATE RULE r AS ON INSERT TO t ${parts};`;
  const insertFrom = (from: string) => rule(`DO ALSO INSERT INTO log SELECT ${from}`);
  same(
    "a table read, renamed",
    `${base} CREATE TABLE x (a int); ${insertFrom("x.a, 'x' FROM x")} ALTER TABLE x RENAME TO y;`,
    `${base} CREATE TABLE y (a int); ${insertFrom("y.a, 'x' FROM y")}`,
  );
  same(
    "a table written, moved",
    `${base} CREATE SCHEMA s; CREATE TABLE x (a int, b text);
      ${rule("DO ALSO INSERT INTO x VALUES (NEW.a, NEW.b)")} ALTER TABLE x SET SCHEMA s;`,
    `${base} CREATE SCHEMA s; CREATE TABLE s.x (a int, b text);
      ${rule("DO ALSO INSERT INTO s.x VALUES (NEW.a, NEW.b)")}`,
  );
  same(
    "a column read, renamed",
    `${base} CREATE TABLE x (a int); ${insertFrom("x.a, 'x' FROM x")} ALTER TABLE x RENAME COLUMN a TO c;`,
    `${base} CREATE TABLE x (c int); ${insertFrom("x.c AS a, 'x' FROM x")}`,
  );
  same(
    "a column of its own relation, renamed",
    `CREATE TABLE t (a int, b text); CREATE TABLE log (a int, b text);
      CREATE RULE r AS ON UPDATE TO t WHERE NEW.a <> OLD.a DO ALSO INSERT INTO log VALUES (NEW.a, OLD.b);
      ALTER TABLE t RENAME COLUMN a TO c; ALTER TABLE t RENAME COLUMN b TO d;`,
    `CREATE TABLE t (c int, d text); CREATE TABLE log (a int, b text);
      CREATE RULE r AS ON UPDATE TO t WHERE NEW.c <> OLD.c DO ALSO INSERT INTO log VALUES (NEW.c, OLD.d);`,
  );
  same(
    "a bare column of the condition, renamed",
    `CREATE TABLE t (a int); CREATE RULE r AS ON INSERT TO t WHERE a > 1 DO ALSO NOTHING;
      ALTER TABLE t RENAME COLUMN a TO c;`,
    `CREATE TABLE t (c int); CREATE RULE r AS ON INSERT TO t WHERE c > 1 DO ALSO NOTHING;`,
  );
  same(
    "a view read, renamed, moved and its column renamed",
    `${base} CREATE SCHEMA s; CREATE VIEW w AS SELECT a FROM u; ${insertFrom("w.a, 'x' FROM w")}
      ALTER VIEW w RENAME TO y; ALTER VIEW y SET SCHEMA s; ALTER VIEW s.y RENAME COLUMN a TO c;`,
    `${base} CREATE SCHEMA s; CREATE VIEW s.y (c) AS SELECT a FROM u; ${insertFrom("y.c AS a, 'x' FROM s.y")}`,
  );
  same(
    "a rule on a view, its column renamed",
    `${base} CREATE RULE r AS ON INSERT TO v DO INSTEAD INSERT INTO t VALUES (NEW.a, NEW.b);
      ALTER VIEW v RENAME COLUMN a TO c;`,
    `CREATE TABLE t (a int, b text); CREATE TABLE log (a int, b text); CREATE TABLE u (a int);
      CREATE VIEW v (c, b) AS SELECT a, b FROM t;
      CREATE RULE r AS ON INSERT TO v DO INSTEAD INSERT INTO t VALUES (NEW.c, NEW.b);`,
  );
  same(
    "a sequence read, renamed and moved",
    `${base} CREATE SCHEMA s; CREATE SEQUENCE q; ${insertFrom("last_value, 'x' FROM q")}
      ALTER SEQUENCE q RENAME TO q2; ALTER SEQUENCE q2 SET SCHEMA s;`,
    `${base} CREATE SCHEMA s; CREATE SEQUENCE s.q2; ${insertFrom("last_value, 'x' FROM s.q2")}`,
  );
  same(
    "a schema, renamed",
    `${base} CREATE SCHEMA s; CREATE TABLE s.x (a int); ${insertFrom("x.a, 'x' FROM s.x")}
      ALTER SCHEMA s RENAME TO s2;`,
    `${base} CREATE SCHEMA s2; CREATE TABLE s2.x (a int); ${insertFrom("x.a, 'x' FROM s2.x")}`,
  );
  const call = (name: string) => rule(`WHERE ${name}(NEW.a) > 1 DO ALSO NOTHING`);
  same(
    "a function, renamed and moved",
    `${base} CREATE SCHEMA s; CREATE FUNCTION f(int) RETURNS int LANGUAGE sql IMMUTABLE RETURN $1;
      ${call("f")} ALTER FUNCTION f(int) RENAME TO g; ALTER FUNCTION g(int) SET SCHEMA s;`,
    `${base} CREATE SCHEMA s; CREATE FUNCTION s.g(int) RETURNS int LANGUAGE sql IMMUTABLE RETURN $1;
      ${call("s.g")}`,
  );
  const cast = (type: string) =>
    rule(`DO ALSO INSERT INTO log SELECT NEW.a, CAST(NULL AS ${type})::text`);
  same(
    "a type, renamed and moved",
    `${base} CREATE SCHEMA s; CREATE TYPE mood AS ENUM ('a'); ${cast("mood")}
      ALTER TYPE mood RENAME TO feel; ALTER TYPE feel SET SCHEMA s;`,
    `${base} CREATE SCHEMA s; CREATE TYPE s.feel AS ENUM ('a'); ${cast("s.feel")}`,
  );
  same(
    "a domain, renamed and moved",
    `${base} CREATE SCHEMA s; CREATE DOMAIN dom AS int; ${cast("dom")}
      ALTER DOMAIN dom RENAME TO d2; ALTER DOMAIN d2 SET SCHEMA s;`,
    `${base} CREATE SCHEMA s; CREATE DOMAIN s.d2 AS int; ${cast("s.d2")}`,
  );
  same(
    "the relation it is on, renamed",
    `${base} ${insertFrom("t.a, 'x' FROM u, t")} ALTER TABLE t RENAME TO t2;`,
    `CREATE TABLE t2 (a int, b text); CREATE TABLE log (a int, b text); CREATE TABLE u (a int);
      CREATE VIEW v AS SELECT a, b FROM t2;
      CREATE RULE r AS ON INSERT TO t2 DO ALSO INSERT INTO log SELECT t2.a, 'x' FROM u, t2;`,
  );
});

test('the "_RETURN" rule of a view keeps the dependencies of the view', () => {
  const sql = `${base} CREATE TABLE x (a int, b text);
    CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD SELECT a, b FROM x;`;
  assert.equal(failures(`${sql} DROP TABLE x;`)[0]![0], "DependentObject");
  assert.equal(convert(`${sql} DROP TABLE x CASCADE;`).views, undefined);
  assert.ok(convert(`${sql} ALTER TABLE x RENAME TO y;`).views![0]!.query);
});
