// ADR 0073 Decisions 4.1, 4.2 and 14.4: `CREATE | ALTER | DROP OPERATOR FAMILY | CLASS`. The engine's
// messages for the same statements are checked in `native/operator-classes.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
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
