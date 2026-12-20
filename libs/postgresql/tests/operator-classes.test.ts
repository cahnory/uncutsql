// ADR 0073 Decisions 4.1, 4.2 and 14.4: `CREATE | ALTER | DROP OPERATOR FAMILY | CLASS`. The engine's
// messages for the same statements are checked in `native/operator-classes.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const model = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));

/** The diagnostics of `sql`, as `[code, message]`. */
const refusals = (sql: string): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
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

test("operator class and family statements parse and are written back", () => {
  for (const sql of [
    "CREATE OPERATOR FAMILY f USING btree",
    "CREATE OPERATOR FAMILY s.f USING hash",
    "CREATE OPERATOR CLASS c FOR TYPE INTEGER USING btree AS OPERATOR 1 <",
    "CREATE OPERATOR CLASS s.c DEFAULT FOR TYPE POINT USING btree AS FUNCTION 1 pc(POINT, POINT)",
    "CREATE OPERATOR CLASS c FOR TYPE INTEGER USING btree FAMILY s.f AS OPERATOR 1 s.< (INTEGER, INTEGER)",
    "CREATE OPERATOR CLASS c FOR TYPE POINT USING gist AS OPERATOR 1 << FOR SEARCH, OPERATOR 15 <-> (POINT, POINT) FOR ORDER BY float_ops, STORAGE BOX",
    "CREATE OPERATOR CLASS c FOR TYPE INTEGER USING btree AS FUNCTION 1 (INTEGER, INTEGER) btint4cmp(INTEGER, INTEGER), FUNCTION 2 (INTEGER) f",
    "ALTER OPERATOR FAMILY f USING btree ADD OPERATOR 1 < (INTEGER, INTEGER), FUNCTION 1 btint4cmp",
    "ALTER OPERATOR FAMILY f USING btree DROP OPERATOR 1 (INTEGER), FUNCTION 1 (INTEGER, INTEGER)",
    "ALTER OPERATOR FAMILY f USING btree RENAME TO g",
    "ALTER OPERATOR FAMILY s.f USING btree OWNER TO CURRENT_USER",
    "ALTER OPERATOR FAMILY f USING btree SET SCHEMA s",
    "ALTER OPERATOR CLASS c USING btree RENAME TO d",
    "ALTER OPERATOR CLASS c USING btree OWNER TO SESSION_USER",
    "ALTER OPERATOR CLASS c USING btree SET SCHEMA s",
    "DROP OPERATOR CLASS c USING btree",
    "DROP OPERATOR CLASS IF EXISTS s.c USING btree CASCADE",
    "DROP OPERATOR FAMILY IF EXISTS f USING hash CASCADE",
  ]) {
    assert.equal(format(sql), `${sql};`);
  }
  assert.equal(
    format("DROP OPERATOR FAMILY f USING btree RESTRICT"),
    "DROP OPERATOR FAMILY f USING btree;",
  );
  assert.equal(
    format("create operator class c for type int using btree as operator 1 <"),
    "CREATE OPERATOR CLASS c FOR TYPE INTEGER USING btree AS OPERATOR 1 <;",
  );
  for (const bad of [
    "CREATE OPERATOR FAMILY f",
    "CREATE OPERATOR CLASS c FOR TYPE int USING btree",
    "CREATE OPERATOR CLASS c FOR TYPE int USING btree AS",
    "CREATE OPERATOR CLASS c FOR TYPE int USING btree AS OPERATOR < ",
    "CREATE OPERATOR CLASS c FOR TYPE int USING btree AS OPERATOR 1 < (int)",
    "CREATE OPERATOR CLASS c FOR TYPE int USING btree AS OPERATOR 1 < (NONE, int)",
    "CREATE OPERATOR CLASS c USING btree AS OPERATOR 1 <",
    "ALTER OPERATOR FAMILY f USING btree",
    "ALTER OPERATOR CLASS c USING btree ADD OPERATOR 1 < (int, int)",
    "ALTER OPERATOR FAMILY f USING btree DROP OPERATOR 1",
    "ALTER OPERATOR FAMILY f RENAME TO g",
    "DROP OPERATOR CLASS c",
    "DROP OPERATOR CLASS c USING btree, d USING btree",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(schemaDocument.decode(bad)))), bad);
  }
  // The operator statements keep their forms.
  assert.equal(
    format("CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int)"),
    "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = INTEGER, RIGHTARG = INTEGER);",
  );
});

const sequence = `CREATE OPERATOR FAMILY f USING btree;
CREATE OPERATOR CLASS c DEFAULT FOR TYPE point USING btree FAMILY f AS FUNCTION 1 btint4cmp(int, int), STORAGE point;
CREATE OPERATOR CLASS d FOR TYPE int USING btree AS OPERATOR 1 < (int, bigint), OPERATOR 2 <=, STORAGE int;
ALTER OPERATOR FAMILY f USING btree ADD OPERATOR 1 < (int, int), FUNCTION 1 (bigint, bigint) btint8cmp;
ALTER OPERATOR FAMILY d USING btree OWNER TO CURRENT_USER;
ALTER OPERATOR CLASS c USING btree OWNER TO SESSION_USER;`;

test("replay builds the families with their classes, sorted, with the defaults absent", () => {
  const families = model(sequence).operatorFamilies!;
  assert.deepEqual(
    families.map((family) => [family.identity.name, family.method, (family.classes ?? []).length]),
    [
      ["d", "btree", 1],
      ["f", "btree", 1],
    ],
  );
  const [d, f] = families;
  assert.deepEqual(d!.classes![0]!.definition["postgresql:operators"], [
    {
      left: { name: "integer" },
      operator: { name: "<", schema: "pg_catalog" },
      right: { name: "bigint" },
      strategy: 1,
    },
    {
      left: { name: "integer" },
      operator: { name: "<=", schema: "pg_catalog" },
      right: { name: "integer" },
      strategy: 2,
    },
  ]);
  // A STORAGE equal to the type is not kept; a default class says so.
  assert.equal(d!.classes![0]!.definition["postgresql:storage"], undefined);
  assert.equal(d!.classes![0]!.definition["postgresql:default"], undefined);
  assert.equal(d!.definition["postgresql:owner"], "CURRENT_USER");
  assert.equal(f!.classes![0]!.definition["postgresql:default"], true);
  assert.equal(f!.classes![0]!.definition["postgresql:storage"], undefined);
  assert.equal(f!.classes![0]!.definition["postgresql:owner"], "SESSION_USER");
  assert.deepEqual(f!.definition["postgresql:operators"], [
    {
      left: { name: "integer" },
      operator: { name: "<", schema: "pg_catalog" },
      right: { name: "integer" },
      strategy: 1,
    },
  ]);
  assert.equal((f!.definition["postgresql:functions"] as readonly { support: number }[]).length, 1);
});

test("fromDatabaseSchema writes families, classes and loose members and reads them back", () => {
  const database = model(sequence);
  const written = Effect.runSync(fromDatabaseSchema(database));
  const text = String(Effect.runSync(schemaDocument.encode(written as never)));
  assert.ok(text.includes("CREATE OPERATOR FAMILY public.d USING btree;"), text);
  assert.ok(
    text.includes("CREATE OPERATOR CLASS public.d FOR TYPE INTEGER USING btree AS OPERATOR 1"),
    text,
  );
  assert.ok(text.includes("FAMILY public.f AS"), text);
  assert.ok(text.includes("ALTER OPERATOR FAMILY public.f USING btree ADD OPERATOR 1"), text);
  assert.ok(
    text.includes("ALTER OPERATOR CLASS public.c USING btree OWNER TO SESSION_USER;"),
    text,
  );
  assert.deepEqual(model(text).operatorFamilies, database.operatorFamilies);
  // A class that no statement rebuilds is refused.
  assert.ok(
    Result.isFailure(
      Effect.runSync(
        Effect.result(
          fromDatabaseSchema({
            ...database,
            operatorFamilies: [
              {
                classes: [
                  {
                    definition: { "postgresql:type": { name: "integer" } },
                    identity: { name: "e", schema: "public" },
                  },
                ],
                definition: {},
                identity: { name: "e", schema: "public" },
                method: "btree",
              },
            ],
          }),
        ),
      ),
    ),
  );
});

test("canonical members: a class keeps what it owns, its family has the rest, an empty class is written with them", () => {
  const sql = "CREATE OPERATOR CLASS c FOR TYPE point USING gist AS OPERATOR 1 <<, OPERATOR 2 >>;";
  const replayed = model(sql);
  // Replay keeps the members in the class; the engine ties a GiST operator to the family.
  assert.equal(
    (
      replayed.operatorFamilies![0]!.classes![0]!.definition[
        "postgresql:operators"
      ] as readonly unknown[]
    ).length,
    2,
  );
  const canonical = Effect.runSync(canonicalDatabaseSchema(replayed));
  const [family] = canonical.operatorFamilies!;
  assert.equal(family!.classes![0]!.definition["postgresql:operators"], undefined);
  assert.deepEqual(
    (family!.definition["postgresql:operators"] as readonly { strategy: number }[]).map(
      (member) => member.strategy,
    ),
    [1, 2],
  );
  // The class has no member of its own: it is written with the loose members of its family that
  // have its type, and the family adds nothing.
  const text = String(
    Effect.runSync(schemaDocument.encode(Effect.runSync(fromDatabaseSchema(canonical)) as never)),
  );
  assert.ok(
    text.includes("CREATE OPERATOR CLASS public.c FOR TYPE POINT USING gist AS OPERATOR 1"),
    text,
  );
  assert.ok(!text.includes("ALTER OPERATOR FAMILY"), text);
  assert.deepEqual(Effect.runSync(canonicalDatabaseSchema(model(text))), canonical);
  // A class that finds no member of its type in its family is refused.
  const [first] = family!.definition["postgresql:operators"] as readonly object[];
  const elsewhere = Effect.runSync(
    Effect.result(
      fromDatabaseSchema({
        ...canonical,
        operatorFamilies: [
          {
            ...family!,
            definition: { "postgresql:operators": [{ ...first, left: { name: "box" } }] },
          },
        ],
      }),
    ),
  );
  assert.ok(Result.isFailure(elsewhere));
});

test("a class without FAMILY uses the family of its name or creates it", () => {
  const own = model(
    "CREATE OPERATOR FAMILY c USING btree; CREATE OPERATOR CLASS c FOR TYPE int USING btree AS OPERATOR 1 <;",
  ).operatorFamilies!;
  assert.equal(own.length, 1);
  assert.equal(own[0]!.classes!.length, 1);
  assert.equal(
    model("CREATE OPERATOR CLASS c FOR TYPE int USING btree AS OPERATOR 1 <;").operatorFamilies!
      .length,
    1,
  );
  // DROP CLASS keeps the family; DROP FAMILY drops its classes.
  const kept = model(
    "CREATE OPERATOR CLASS c FOR TYPE int USING btree AS OPERATOR 1 <; DROP OPERATOR CLASS c USING btree;",
  ).operatorFamilies!;
  assert.deepEqual(
    kept.map((family) => family.classes ?? []),
    [[]],
  );
  assert.equal(
    model(
      "CREATE OPERATOR CLASS c FOR TYPE int USING btree AS OPERATOR 1 <; DROP OPERATOR FAMILY c USING btree;",
    ).operatorFamilies,
    undefined,
  );
});

test("refusals mirror the engine's", () => {
  refused(
    "CREATE OPERATOR CLASS c FOR TYPE int USING btree AS OPERATOR 6 <",
    "IncompatibleChange",
    "invalid operator number 6, must be between 1 and 5",
  );
  refused(
    "CREATE OPERATOR CLASS c FOR TYPE int USING heap AS OPERATOR 1 <",
    "WrongObjectKind",
    'access method "heap" is not of type INDEX',
  );
  refused(
    "CREATE OPERATOR CLASS c FOR TYPE int USING nosuch AS OPERATOR 1 <",
    "UndeclaredAccessMethod",
    'access method "nosuch" does not exist',
  );
  refused(
    "CREATE OPERATOR FAMILY f USING btree; CREATE OPERATOR FAMILY f USING btree",
    "DuplicateOperatorFamily",
    'operator family "f" for access method "btree" already exists',
  );
  refused(
    "CREATE OPERATOR CLASS c FOR TYPE int USING btree AS OPERATOR 1 +",
    "IncompatibleChange",
    "index search operators must return boolean",
  );
  refused(
    "CREATE OPERATOR CLASS c FOR TYPE int USING btree AS FUNCTION 1 nosuch(int, int)",
    "UndeclaredFunction",
    "function nosuch(integer, integer) does not exist",
  );
  refused(
    "CREATE OPERATOR CLASS c DEFAULT FOR TYPE int USING btree AS OPERATOR 1 <",
    "DuplicateOperatorClass",
    'could not make operator class "c" be default for type pg_catalog.int4',
  );
  refused(
    "CREATE OPERATOR FAMILY f USING btree; ALTER OPERATOR FAMILY f USING btree ADD OPERATOR 1 <",
    "IncompatibleChange",
    "operator argument types must be specified in ALTER OPERATOR FAMILY",
  );
  accepted("DROP OPERATOR CLASS IF EXISTS nosuch USING btree");
});

test("built-in and extension classes and families are no objects of a schema file (Decision 14.4)", () => {
  refused(
    "DROP OPERATOR CLASS int4_ops USING btree",
    "DependentObject",
    "cannot drop operator class int4_ops for access method btree because it is required by the database system",
  );
  refused(
    "DROP OPERATOR FAMILY integer_ops USING btree",
    "DependentObject",
    "cannot drop operator family integer_ops for access method btree because it is required by the database system",
  );
  refused(
    "ALTER OPERATOR CLASS int4_ops USING btree RENAME TO x",
    "UndeclaredOperatorClass",
    "operator class int4_ops is built in, which no schema file declares",
  );
  refused(
    "ALTER OPERATOR FAMILY integer_ops USING btree RENAME TO x",
    "UndeclaredOperatorFamily",
    "operator family integer_ops is built in, which no schema file declares",
  );
  refused(
    "CREATE OPERATOR CLASS c FOR TYPE point USING btree FAMILY integer_ops AS STORAGE point",
    "UndeclaredOperatorFamily",
    "operator family integer_ops is built in, which no schema file declares",
  );
  const extension = "CREATE EXTENSION btree_gist;";
  refused(
    `${extension} DROP OPERATOR CLASS gist_int4_ops USING gist`,
    "DependentObject",
    "cannot drop operator class gist_int4_ops for access method gist because extension btree_gist requires it",
  );
  refused(
    `${extension} DROP OPERATOR FAMILY gist_int4_ops USING gist`,
    "DependentObject",
    "cannot drop operator family gist_int4_ops for access method gist because extension btree_gist requires it",
  );
  refused(
    `${extension} ALTER OPERATOR CLASS gist_int4_ops USING gist OWNER TO CURRENT_USER`,
    "UndeclaredOperatorClass",
    "operator class gist_int4_ops is provided by extension btree_gist, which no schema file declares",
  );
  refused(
    `${extension} ALTER OPERATOR FAMILY gist_int4_ops USING gist RENAME TO x`,
    "UndeclaredOperatorFamily",
    "operator family gist_int4_ops is provided by extension btree_gist, which no schema file declares",
  );
  refused(
    `${extension} CREATE OPERATOR CLASS c FOR TYPE point USING gist FAMILY gist_int4_ops AS STORAGE point`,
    "UndeclaredOperatorFamily",
    "operator family gist_int4_ops is provided by extension btree_gist, which no schema file declares",
  );
});

// What other statements do to families and classes (ADR 0073 Decision 2.6, PGC-04-4). The engine's
// messages and the catalog rows left are compared in `native/operator-classes.ts`.
const cmp = "CREATE FUNCTION cmp(integer, integer) RETURNS integer LANGUAGE sql AS 'SELECT 0';";
const lt = `CREATE FUNCTION lt(integer, integer) RETURNS boolean LANGUAGE sql AS 'SELECT true';
  CREATE OPERATOR <<< (LEFTARG = integer, RIGHTARG = integer, FUNCTION = lt);`;
const names = (sql: string) =>
  (model(sql).operatorFamilies ?? []).map((family) => [
    family.identity.name,
    (family.classes ?? []).map((item) => item.identity.name),
  ]);
const members = (sql: string, key: "postgresql:functions" | "postgresql:operators") =>
  (model(sql).operatorFamilies ?? []).flatMap((family) =>
    [family.definition, ...(family.classes ?? []).map((item) => item.definition)].flatMap(
      (definition) => (definition[key] as readonly unknown[] | undefined) ?? [],
    ),
  ).length;

test("a member function of a class refuses DROP FUNCTION, and CASCADE drops the class", () => {
  const setup = `${cmp} CREATE OPERATOR FAMILY f USING btree;
    CREATE OPERATOR CLASS c FOR TYPE integer USING btree FAMILY f AS OPERATOR 1 <, FUNCTION 1 cmp(integer, integer);`;
  refused(
    `${setup} DROP FUNCTION cmp(integer, integer)`,
    "DependentObject",
    "operator class c for access method btree depends on function",
  );
  assert.deepEqual(names(`${setup} DROP FUNCTION cmp(integer, integer) CASCADE`), [["f", []]]);
  assert.equal(
    members(`${setup} DROP FUNCTION cmp(integer, integer) CASCADE`, "postgresql:operators"),
    0,
  );
});

test("a member operator of a class refuses DROP OPERATOR, and CASCADE drops the class", () => {
  const setup = `${lt} CREATE OPERATOR CLASS c FOR TYPE integer USING btree AS OPERATOR 1 <<<;`;
  refused(
    `${setup} DROP OPERATOR <<< (integer, integer)`,
    "DependentObject",
    "operator class c for access method btree depends on operator",
  );
  assert.deepEqual(names(`${setup} DROP OPERATOR <<< (integer, integer) CASCADE`), [["c", []]]);
  // A function that the operator runs goes with the operator and its class.
  assert.deepEqual(names(`${setup} DROP FUNCTION lt(integer, integer) CASCADE`), [["c", []]]);
});

test("a member of a family alone goes with its function or operator, with or without CASCADE", () => {
  const loose = `${cmp} ${lt} CREATE OPERATOR FAMILY f USING btree;
    ALTER OPERATOR FAMILY f USING btree ADD OPERATOR 1 <<< (integer, integer), FUNCTION 1 (integer, integer) cmp(integer, integer);`;
  assert.equal(members(loose, "postgresql:operators"), 1);
  for (const drop of [
    "DROP FUNCTION cmp(integer, integer)",
    "DROP FUNCTION cmp(integer, integer) CASCADE",
  ]) {
    assert.equal(members(`${loose} ${drop}`, "postgresql:functions"), 0, drop);
    assert.equal(members(`${loose} ${drop}`, "postgresql:operators"), 1, drop);
  }
  for (const drop of [
    "DROP OPERATOR <<< (integer, integer)",
    "DROP OPERATOR <<< (integer, integer) CASCADE",
  ]) {
    assert.equal(members(`${loose} ${drop}`, "postgresql:operators"), 0, drop);
    assert.equal(members(`${loose} ${drop}`, "postgresql:functions"), 1, drop);
  }
  // A cross-type member of a class and the operators of a GiST class are members of the family.
  const cross = `${cmp} CREATE OPERATOR CLASS c FOR TYPE integer USING btree AS OPERATOR 1 <, FUNCTION 1 (integer, bigint) cmp(integer, integer);`;
  accepted(`${cross} DROP FUNCTION cmp(integer, integer)`);
  assert.equal(members(`${cross} DROP FUNCTION cmp(integer, integer)`, "postgresql:functions"), 0);
  assert.equal(
    members(
      `${lt} CREATE OPERATOR CLASS c FOR TYPE integer USING gist AS OPERATOR 1 <<<; DROP OPERATOR <<< (integer, integer)`,
      "postgresql:operators",
    ),
    0,
  );
});

test("DROP OPERATOR CLASS leaves the members of the family alone in the family", () => {
  const sql =
    "CREATE OPERATOR FAMILY f USING btree; CREATE OPERATOR CLASS c FOR TYPE integer USING btree FAMILY f AS OPERATOR 1 <, OPERATOR 1 < (integer, bigint); DROP OPERATOR CLASS c USING btree;";
  assert.deepEqual(names(sql), [["f", []]]);
  assert.equal(members(sql, "postgresql:operators"), 1);
});

test("a sort family goes with DROP OPERATOR FAMILY, and its members with it", () => {
  const setup = `CREATE OPERATOR FAMILY s USING btree;
    CREATE OPERATOR CLASS c FOR TYPE point USING gist AS OPERATOR 15 <-> (point, point) FOR ORDER BY s;`;
  assert.equal(members(setup, "postgresql:operators"), 1);
  const dropped = `${setup} DROP OPERATOR FAMILY s USING btree`;
  accepted(dropped);
  assert.deepEqual(names(dropped), [["c", ["c"]]]);
  assert.equal(members(dropped, "postgresql:operators"), 0);
  assert.equal(members(`${dropped} CASCADE`, "postgresql:operators"), 0);
});

test("a type refuses DROP TYPE while a class has it, and CASCADE drops the class", () => {
  const input =
    "CREATE TYPE t AS ENUM ('a'); CREATE OPERATOR CLASS c FOR TYPE t USING btree AS OPERATOR 1 =(anyenum, anyenum);";
  refused(
    `${input} DROP TYPE t`,
    "DependentObject",
    "operator class c for access method btree depends on type",
  );
  assert.deepEqual(names(`${input} DROP TYPE t CASCADE`), [["c", []]]);
  const storage =
    "CREATE TYPE t AS ENUM ('a'); CREATE OPERATOR CLASS c FOR TYPE point USING gist AS OPERATOR 1 <<, STORAGE t;";
  refused(
    `${storage} DROP TYPE t`,
    "DependentObject",
    "operator class c for access method gist depends on type",
  );
  assert.deepEqual(names(`${storage} DROP TYPE t CASCADE`), [["c", []]]);
  // The members of a family alone that name the type go with it.
  const loose =
    "CREATE TYPE t AS ENUM ('a'); CREATE OPERATOR FAMILY f USING btree; ALTER OPERATOR FAMILY f USING btree ADD FUNCTION 1 (t, t) btint4cmp(integer, integer);";
  assert.equal(members(loose, "postgresql:functions"), 1);
  assert.equal(members(`${loose} DROP TYPE t`, "postgresql:functions"), 0);
});

test("ALTER TYPE and ALTER FUNCTION carry the families and classes", () => {
  const enumClass =
    "CREATE SCHEMA s; CREATE TYPE t AS ENUM ('a'); CREATE OPERATOR CLASS c FOR TYPE t USING btree AS OPERATOR 1 =(anyenum, anyenum), FUNCTION 1 (t, t) btint4cmp(integer, integer);";
  for (const change of ["ALTER TYPE t RENAME TO u", "ALTER TYPE t SET SCHEMA s"]) {
    const [family] = model(`${enumClass} ${change}`).operatorFamilies ?? [];
    const [item] = family?.classes ?? [];
    const type = item?.definition["postgresql:type"] as { name: string; schema?: string };
    assert.equal(type.name, change.includes("RENAME") ? "u" : "t", change);
    assert.equal(type.schema, change.includes("SET SCHEMA") ? "s" : "public", change);
  }
  const fn = `CREATE SCHEMA s; ${cmp} CREATE OPERATOR CLASS c FOR TYPE integer USING btree AS OPERATOR 1 <, FUNCTION 1 cmp(integer, integer);`;
  for (const [change, name, schema] of [
    ["ALTER FUNCTION cmp(integer, integer) RENAME TO cmp2", "cmp2", "public"],
    ["ALTER FUNCTION cmp(integer, integer) SET SCHEMA s", "cmp", "s"],
  ] as const) {
    const [family] = model(`${fn} ${change}`).operatorFamilies ?? [];
    const [item] = family?.classes ?? [];
    const [member] = (item?.definition["postgresql:functions"] ?? []) as readonly {
      function: { name: string; schema: string };
    }[];
    assert.deepEqual([member?.function.name, member?.function.schema], [name, schema], change);
    // The renamed function is still the one the class depends on.
    refused(
      `${fn} ${change}; DROP FUNCTION ${schema}.${name}(integer, integer)`,
      "DependentObject",
      "operator class c for access method btree depends on function",
    );
  }
  const op = `CREATE SCHEMA s; ${lt} CREATE OPERATOR CLASS c FOR TYPE integer USING btree AS OPERATOR 1 <<<;
    ALTER OPERATOR <<< (integer, integer) SET SCHEMA s;`;
  const [family] = model(op).operatorFamilies ?? [];
  const [item] = family?.classes ?? [];
  const [member] = (item?.definition["postgresql:operators"] ?? []) as readonly {
    operator: { schema: string };
  }[];
  assert.equal(member?.operator.schema, "s");
});

test("a declared index method takes its families and classes with it", () => {
  const setup =
    "CREATE ACCESS METHOD am TYPE INDEX HANDLER bthandler; CREATE OPERATOR FAMILY f USING am; CREATE OPERATOR CLASS c FOR TYPE integer USING am AS OPERATOR 1 <;";
  assert.equal((model(setup).operatorFamilies ?? []).length, 2);
  for (const drop of ["DROP ACCESS METHOD am", "DROP ACCESS METHOD am CASCADE"]) {
    accepted(`${setup} ${drop}`);
    assert.equal(model(`${setup} ${drop}`).operatorFamilies, undefined, drop);
  }
});

test("a schema refuses DROP SCHEMA while it holds a family or class, and CASCADE drops them", () => {
  const setup =
    "CREATE SCHEMA s; CREATE OPERATOR FAMILY s.f USING btree; CREATE OPERATOR CLASS s.c FOR TYPE integer USING btree AS OPERATOR 1 <;";
  refused(
    `${setup} DROP SCHEMA s`,
    "DependentObject",
    "operator family s.f for access method btree depends on schema s",
  );
  assert.equal(model(`${setup} DROP SCHEMA s CASCADE`).operatorFamilies, undefined);
  // A class of another schema goes with its schema; the members of the family alone stay.
  const apart =
    "CREATE SCHEMA s; CREATE OPERATOR FAMILY f USING btree; CREATE OPERATOR CLASS s.c FOR TYPE integer USING btree FAMILY f AS OPERATOR 1 <, OPERATOR 1 < (integer, bigint);";
  refused(
    `${apart} DROP SCHEMA s`,
    "DependentObject",
    "operator class s.c for access method btree depends on schema s",
  );
  assert.deepEqual(names(`${apart} DROP SCHEMA s CASCADE`), [["f", []]]);
  assert.equal(members(`${apart} DROP SCHEMA s CASCADE`, "postgresql:operators"), 1);
});

test("ALTER SCHEMA … RENAME requalifies families, classes and what they name", () => {
  const sql = `CREATE SCHEMA s; CREATE FUNCTION s.cmp(integer, integer) RETURNS integer LANGUAGE sql AS 'SELECT 0';
    CREATE OPERATOR FAMILY s.sort USING btree;
    CREATE OPERATOR FAMILY s.f USING gist;
    ALTER OPERATOR FAMILY s.f USING gist ADD OPERATOR 15 <-> (point, point) FOR ORDER BY s.sort;
    CREATE OPERATOR CLASS s.c FOR TYPE integer USING btree AS OPERATOR 1 <, FUNCTION 1 s.cmp(integer, integer);
    ALTER SCHEMA s RENAME TO r;`;
  const found = model(sql).operatorFamilies ?? [];
  assert.deepEqual(
    found.map((family) => [family.identity.schema, family.identity.name]),
    [
      ["r", "c"],
      ["r", "f"],
      ["r", "sort"],
    ],
  );
  const text = JSON.stringify(found);
  assert.ok(!text.includes('"s"'), text);
  refused(`${sql} DROP FUNCTION r.cmp(integer, integer)`, "DependentObject", "operator class r.c");
});

test("a catalog extension's function or type used by a member refuses DROP EXTENSION", () => {
  const setup =
    "CREATE EXTENSION citext; CREATE OPERATOR CLASS c FOR TYPE citext USING btree AS FUNCTION 1 citext_cmp(citext, citext);";
  refused(
    `${setup} DROP EXTENSION citext`,
    "DependentObject",
    "operator class c for access method btree",
  );
  assert.deepEqual(names(`${setup} DROP EXTENSION citext CASCADE`), [["c", []]]);
});

// ADR 0073 Decision 4.3: index checks resolve declared classes.
const btreeItems =
  "OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >, FUNCTION 1 btint4cmp(integer, integer)";
const checks = `CREATE TABLE tb (n integer, p point);
  CREATE OPERATOR CLASS c FOR TYPE integer USING btree AS ${btreeItems};
  CREATE OPERATOR CLASS pc DEFAULT FOR TYPE point USING btree AS FUNCTION 1 (point, point) btint4cmp(integer, integer);`;

const indexTerms = (sql: string) =>
  model(sql).tables.flatMap((item) => (item.indexes ?? []).map((index) => index.terms));

test("a class name the schema does not declare parses and replay refuses it", () => {
  refused(
    `${checks} CREATE INDEX i ON tb (n nope)`,
    "UndeclaredOperatorClass",
    'operator class "nope" does not exist for access method "btree"',
  );
  refused(
    `${checks} CREATE INDEX i ON tb (n s.c)`,
    "UndeclaredOperatorClass",
    'operator class "s.c" does not exist for access method "btree"',
  );
  refused(
    `${checks} ALTER TABLE tb ADD EXCLUDE USING btree (n nope WITH =)`,
    "UndeclaredOperatorClass",
    'operator class "nope" does not exist for access method "btree"',
  );
  refused(
    `${checks} CREATE TABLE pt (n integer) PARTITION BY RANGE (n nope)`,
    "UndeclaredOperatorClass",
    'operator class "nope" does not exist for access method "btree"',
  );
  refused(
    `${checks} CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_OPCLASS = nope)`,
    "UndeclaredOperatorClass",
    'operator class "nope" does not exist for access method "btree"',
  );
  assert.equal(format("CREATE INDEX i ON tb (n s.nope)"), "CREATE INDEX i ON tb (n s.nope);");
});

test("declared classes resolve in indexes, exclusions, partition keys and range types", () => {
  accepted(`${checks} CREATE INDEX i ON tb (n c)`);
  accepted(`${checks} CREATE INDEX i ON tb (n public.c)`);
  accepted(`${checks} ALTER TABLE tb ADD EXCLUDE USING btree (n c WITH =)`);
  accepted(`${checks} CREATE TABLE pt (n integer) PARTITION BY RANGE (n c)`);
  accepted(`${checks} CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_OPCLASS = c)`);
  // A default class, written or not, is not in the model; another is.
  assert.deepEqual(
    indexTerms(`${checks} CREATE INDEX i ON tb (p)`)
      .flat()
      .map((t) => (t as { opclass?: string }).opclass),
    [undefined],
  );
  assert.deepEqual(
    indexTerms(`${checks} CREATE INDEX i ON tb (p pc)`)
      .flat()
      .map((t) => (t as { opclass?: string }).opclass),
    [undefined],
  );
  assert.deepEqual(
    indexTerms(`${checks} CREATE INDEX i ON tb (n c)`)
      .flat()
      .map((t) => (t as { opclass?: string }).opclass),
    ["c"],
  );
  const moved = `${checks} CREATE SCHEMA s; ALTER OPERATOR CLASS c USING btree SET SCHEMA s; CREATE INDEX i ON tb (n s.c)`;
  assert.deepEqual(
    indexTerms(moved)
      .flat()
      .map((t) => (t as { opclassSchema?: string }).opclassSchema),
    ["s"],
  );
  // A class that does not take the column's type.
  refused(
    `${checks} CREATE INDEX i ON tb (n pc)`,
    "UnsupportedIndexMethodOption",
    'operator class "pc" does not accept data type',
  );
  refused(
    `${checks} CREATE TABLE pt (n integer) PARTITION BY RANGE (n pc)`,
    "IncompatibleChange",
    'operator class "pc" does not accept data type',
  );
});

test("a declared default class is the default of its type: partition keys and statistics", () => {
  const point = "CREATE TABLE t (p point, n integer);";
  refused(
    `${point} CREATE TABLE pt (p point) PARTITION BY RANGE (p)`,
    "IncompatibleChange",
    "has no default operator class",
  );
  accepted(
    `${point} CREATE OPERATOR CLASS pc DEFAULT FOR TYPE point USING btree AS FUNCTION 1 (point, point) btint4cmp(integer, integer); CREATE TABLE pt (p point) PARTITION BY RANGE (p)`,
  );
});

test("an index on a declared index method needs a class of the method", () => {
  const method = `CREATE TABLE tb (n integer, p point);
    CREATE ACCESS METHOD am TYPE INDEX HANDLER bthandler;`;
  refused(
    `${method} CREATE INDEX i ON tb USING am (n)`,
    "UndeclaredOperatorClass",
    'has no default operator class for access method "am"',
  );
  const declared = `${method} CREATE OPERATOR CLASS ac DEFAULT FOR TYPE integer USING am AS ${btreeItems};`;
  accepted(`${declared} CREATE INDEX i ON tb USING am (n)`);
  accepted(`${declared} CREATE INDEX i ON tb USING am (n ac)`);
  refused(
    `${declared} CREATE INDEX i ON tb USING am (p)`,
    "UndeclaredOperatorClass",
    "has no default operator class",
  );
  refused(
    `${declared} CREATE INDEX i ON tb USING am (n int4_ops)`,
    "UnsupportedIndexMethodOption",
    "does not exist for access method am",
  );
});

test("what uses a class refuses its drop, or goes with it under CASCADE", () => {
  const users: readonly [string, string][] = [
    ["index", `${checks} CREATE INDEX i ON tb (n c);`],
    ["default index", `${checks} CREATE INDEX i ON tb (p);`],
    ["exclusion", `${checks} ALTER TABLE tb ADD CONSTRAINT x EXCLUDE USING btree (n c WITH =);`],
    ["partition key", `${checks} CREATE TABLE pt (n integer) PARTITION BY RANGE (n c);`],
    ["range type", `${checks} CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_OPCLASS = c);`],
  ];
  for (const [what, before] of users) {
    const name = what === "default index" ? "pc" : "c";
    refused(
      `${before} DROP OPERATOR CLASS ${name} USING btree`,
      "DependentObject",
      `cannot drop operator class ${name} for access method btree because other objects depend on it`,
    );
    refused(
      `${before} DROP OPERATOR FAMILY ${name} USING btree`,
      "DependentObject",
      `cannot drop operator family ${name} for access method btree because other objects depend on it`,
    );
    const after = model(`${before} DROP OPERATOR CLASS ${name} USING btree CASCADE`);
    assert.deepEqual(
      [
        after.tables.flatMap((item) => item.indexes ?? []).length,
        after.tables
          .flatMap((item) => item.constraints ?? [])
          .filter((item) => item.kind === "Exclude").length,
        after.tables.map((item) => item.identity.name),
        (after.types ?? []).map((item) => item.identity.name),
      ],
      [0, 0, ["tb"], []],
      what,
    );
  }
  // A class that nothing uses goes alone.
  accepted(`${checks} DROP OPERATOR CLASS c USING btree`);
});

test("RENAME and SET SCHEMA of a class rewrite the terms that name it", () => {
  const before = `${checks} CREATE INDEX i ON tb (n c); ALTER TABLE tb ADD CONSTRAINT x EXCLUDE USING btree (n c WITH =);
    CREATE TABLE pt (n integer) PARTITION BY RANGE (n c); CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_OPCLASS = c);`;
  const written = (sql: string) => {
    const found = model(sql);
    const terms = (value: unknown) =>
      (value as readonly Record<string, unknown>[]).map((t) => [t["opclass"], t["opclassSchema"]]);
    const [table, partitioned] = [
      found.tables.find((item) => item.identity.name === "tb")!,
      found.tables.find((item) => item.identity.name === "pt")!,
    ];
    return [
      terms(table.indexes![0]!.terms),
      terms(table.constraints!.find((item) => item.kind === "Exclude")!.properties["elements"]),
      terms((partitioned.options!["postgresql:partitionBy"] as { key: unknown }).key),
      [
        found.types![0]!.definition["postgresql:subtype-opclass"],
        found.types![0]!.definition["postgresql:subtype-opclass-schema"],
      ],
    ];
  };
  assert.deepEqual(written(before), [
    [["c", undefined]],
    [["c", undefined]],
    [["c", undefined]],
    ["c", undefined],
  ]);
  assert.deepEqual(written(`${before} ALTER OPERATOR CLASS c USING btree RENAME TO d`), [
    [["d", undefined]],
    [["d", undefined]],
    [["d", undefined]],
    ["d", undefined],
  ]);
  const moved = `${before} CREATE SCHEMA s; ALTER OPERATOR CLASS c USING btree SET SCHEMA s;`;
  assert.deepEqual(written(moved), [[["c", "s"]], [["c", "s"]], [["c", "s"]], ["c", "s"]]);
  assert.deepEqual(written(`${moved} ALTER SCHEMA s RENAME TO u`), [
    [["c", "u"]],
    [["c", "u"]],
    [["c", "u"]],
    ["c", "u"],
  ]);
  assert.deepEqual(
    written(`${moved} ALTER OPERATOR CLASS s.c USING btree SET SCHEMA public`),
    written(before),
  );
  // The drops of what a class needs reach what uses it.
  const cascaded = model(
    `${before} CREATE SCHEMA s; ALTER OPERATOR CLASS c USING btree SET SCHEMA s; DROP SCHEMA s CASCADE`,
  );
  assert.equal(cascaded.tables.flatMap((item) => item.indexes ?? []).length, 0);
});
