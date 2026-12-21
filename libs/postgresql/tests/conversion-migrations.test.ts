// `generate` for conversions (ADR 0073 Decisions 2.5 and 5.4 to 5.6, PGC-02-9-c): created after
// their function and schema, an owner changed in place, any other change a drop and a create,
// dropped before their function and schema; the native runs are the `conversions-*` fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { canonicalDatabaseSchema, fromDatabaseSchema } from "../src/index.ts";
import { downMigration, modelOf, script, upMigration } from "./workflow.ts";

const signature = "integer, integer, cstring, internal, integer, boolean";
const make = (name: string) =>
  `CREATE FUNCTION ${name}(${signature}) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859_1', 'iso8859_1_to_utf8';`;
const functions = `${make("cf")} ${make("cf2")}`;

const generated = (before: string, after: string, down = false): string[] => {
  const b = modelOf(before);
  const a = modelOf(after);
  const up = upMigration(b, a);
  const migration = down ? downMigration(up) : up;
  assert.ok(typeof migration !== "string");
  const text = Effect.runSync(down ? script(migration, a, b) : script(migration, b, a));
  return text
    .split("\n")
    .filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line))
    .map((line) => (line.startsWith("CREATE FUNCTION") ? line.replace(/\(.*$/, "") : line));
};

test("a conversion is created after its function and schema, with DEFAULT and its owner", () => {
  assert.deepEqual(
    generated(
      "",
      `CREATE SCHEMA s; CREATE FUNCTION s.cf(${signature}) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859_1', 'iso8859_1_to_utf8';
       CREATE DEFAULT CONVERSION s.c FOR 'latin1' TO 'unicode' FROM s.cf;
       ALTER CONVERSION s.c OWNER TO pg_read_all_data;
       CREATE CONVERSION s.d FOR 'LATIN1' TO 'UTF8' FROM s.cf;`,
    ),
    [
      "CREATE SCHEMA s;",
      "CREATE FUNCTION s.cf",
      "CREATE DEFAULT CONVERSION s.c FOR 'LATIN1' TO 'UTF8' FROM s.cf;",
      "ALTER CONVERSION s.c OWNER TO pg_read_all_data;",
      "CREATE CONVERSION s.d FOR 'LATIN1' TO 'UTF8' FROM s.cf;",
    ],
  );
});

test("a conversion is dropped before its function and schema", () => {
  const before = `CREATE SCHEMA s; CREATE FUNCTION s.cf(${signature}) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859_1', 'iso8859_1_to_utf8';
    CREATE CONVERSION s.c FOR 'LATIN1' TO 'UTF8' FROM s.cf;`;
  assert.deepEqual(generated(before, ""), [
    "DROP CONVERSION s.c;",
    `DROP FUNCTION s.cf(INTEGER, INTEGER, CSTRING, INTERNAL, INTEGER, BOOLEAN) RESTRICT;`,
    "DROP SCHEMA s;",
  ]);
});

test("an owner changes in place; encodings, function and default are a drop and a create", () => {
  const base = `${functions} CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM cf;`;
  assert.deepEqual(
    generated(base, `${base} ALTER CONVERSION c OWNER TO pg_read_all_data;`).filter(
      (line) => !line.startsWith("CREATE FUNCTION"),
    ),
    ["ALTER CONVERSION public.c OWNER TO pg_read_all_data;"],
  );
  assert.deepEqual(generated(`${base} ALTER CONVERSION c OWNER TO pg_read_all_data;`, base), [
    "ALTER CONVERSION public.c OWNER TO CURRENT_USER;",
  ]);
  for (const changed of [
    "CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM cf2;",
    "CREATE CONVERSION c FOR 'LATIN2' TO 'UTF8' FROM cf;",
    "CREATE DEFAULT CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM cf;",
  ]) {
    const after = changed.replace(/ FROM cf2?;/, (match) => match);
    assert.deepEqual(
      generated(`${functions} ${base.slice(functions.length + 1)}`, `${functions} ${after}`),
      [
        "DROP CONVERSION public.c;",
        changed
          .replace("CONVERSION c", "CONVERSION public.c")
          .replace(/FROM cf(2?);/, "FROM public.cf$1;"),
      ],
    );
  }
});

test("a conversion whose function is recreated is dropped and created around it", () => {
  // A renamed argument cannot be replaced in place: the function is dropped and created.
  const body = (first: string) =>
    `CREATE FUNCTION cf(${first} integer, integer, cstring, internal, integer, boolean) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859_1', 'iso8859_1_to_utf8';`;
  const conversion = "CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM cf;";
  const lines = generated(`${body("a")} ${conversion}`, `${body("b")} ${conversion}`);
  const drop = lines.indexOf("DROP CONVERSION public.c;");
  const create = lines.indexOf("CREATE CONVERSION public.c FOR 'LATIN1' TO 'UTF8' FROM public.cf;");
  assert.ok(drop >= 0 && create > drop, lines.join("\n"));
  assert.ok(lines.findIndex((line) => line.startsWith("DROP FUNCTION")) > drop);
  assert.ok(lines.findIndex((line) => line.startsWith("CREATE FUNCTION")) < create);
});

test("a phased migration drops a conversion before creating it around a changed function", () => {
  // The column drop is answered `migrate`, which makes the migration phased.
  const before = modelOf(
    `${make("cf")} ${make("cf3")} CREATE CONVERSION c1 FOR 'LATIN1' TO 'UTF8' FROM cf;
     CREATE TABLE t (a integer, c integer);`,
  );
  const after = modelOf(
    `${make("cf")} ${make("cf3")} CREATE CONVERSION c1 FOR 'LATIN1' TO 'UTF8' FROM cf3;
     CREATE TABLE t (a integer);`,
  );
  const up = upMigration(before, after, { "public.t.c": { action: "migrate" } });
  assert.ok(typeof up !== "string", String(up));
  const lines = Effect.runSync(script(up, before, after))
    .split("\n")
    .map((line) => line.replace(/\(.*$/, ""));
  const drop = lines.indexOf("DROP CONVERSION public.c1;");
  const create = lines.findIndex((line) => line.startsWith("CREATE CONVERSION public.c1"));
  assert.ok(drop >= 0 && create > drop, lines.join("\n"));
});

test("a schema without conversions writes none, and a model with them writes them back", async () => {
  const model = modelOf(`${functions} CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM cf;`);
  const statements = await Effect.runPromise(fromDatabaseSchema(model));
  assert.equal(statements.filter((statement) => statement._tag === "CreateConversion").length, 1);
  const canonical = await Effect.runPromise(canonicalDatabaseSchema(model));
  assert.equal(canonical.conversions?.length, 1);
  assert.equal(
    (await Effect.runPromise(canonicalDatabaseSchema(modelOf(functions)))).conversions,
    undefined,
  );
});

test("two defaults for one pair in one schema are refused when the model is written (Decision 5.6)", async () => {
  const model = modelOf(`${functions} CREATE SCHEMA s;
    CREATE DEFAULT CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM cf;
    CREATE DEFAULT CONVERSION s.c2 FOR 'LATIN1' TO 'UTF8' FROM cf;
    ALTER CONVERSION s.c2 SET SCHEMA public;`);
  assert.equal(model.conversions?.length, 2);
  const result = await Effect.runPromise(Effect.result(fromDatabaseSchema(model)));
  assert.equal(result._tag, "Failure");
});
