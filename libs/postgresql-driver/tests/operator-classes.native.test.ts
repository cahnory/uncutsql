// Operator families and classes in the driver (ADR 0073 Decisions 2.1, 4 and 6.8, PGC-04-6):
// `inspectDatabase` reads the `pg_opfamily`, `pg_opclass`, `pg_amop` and `pg_amproc` rows of managed
// schemas that no extension owns as replay records them, the class members apart from the loose
// ones of the family, and the declared classes of index terms; the fingerprint covers them; a
// migration creates, changes and drops them in its transaction (the script allowlist takes
// `OPERATOR CLASS | FAMILY`); `extract` writes them back. The environment variables of
// `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, diffStructures } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { canonicalDatabaseSchema, dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import { setUpTransaction } from "../src/connection.ts";
import { applyMigrations, extract, inspectDatabase } from "../src/index.ts";
import { listUserNamespaces } from "../src/inspect.ts";
import { applyExtracted } from "./first-migration.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const inspectedModel = async (client: pg.Client) => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const read = await inspectDatabase(client, scope).pipe(Effect.runPromise);
  await client.query("COMMIT");
  return read;
};

const replayedModel = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

const source = (id: number, ...statements: readonly string[]): MigrationSource =>
  migrationSource({
    down: { reason: "Fixture has no rollback SQL." },
    id,
    up: ["BEGIN", ...statements, "COMMIT"].map((statement) => `${statement};\n`).join(""),
  });

const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(
          new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
        )
      : Effect.void,
  );

const prelude = [
  "CREATE TABLE t (a integer, b integer)",
  "CREATE FUNCTION cmp(integer, integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT $1 - $2'",
  "CREATE FUNCTION lt(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 < $2'",
  "CREATE FUNCTION eq(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 = $2'",
  "CREATE OPERATOR <<< (LEFTARG = integer, RIGHTARG = integer, FUNCTION = lt)",
  "CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq, COMMUTATOR = ===)",
];
const classes = [
  "CREATE OPERATOR FAMILY fam USING btree",
  "CREATE OPERATOR CLASS my_ops FOR TYPE integer USING btree FAMILY fam AS OPERATOR 1 <<<, OPERATOR 3 ===, FUNCTION 1 cmp(integer, integer)",
  "CREATE OPERATOR CLASS solo FOR TYPE integer USING btree AS OPERATOR 1 <<<, OPERATOR 3 ===, FUNCTION 1 cmp(integer, integer)",
  "CREATE OPERATOR FAMILY loose USING btree",
  "ALTER OPERATOR FAMILY loose USING btree ADD OPERATOR 3 === (integer, integer), FUNCTION 1 cmp(integer, integer)",
];
const uses = ["CREATE INDEX t_a ON t (a my_ops)"];

const all = [...prelude, ...classes, ...uses];

native("inspect reads families, classes, members and declared index classes like replay", () =>
  server.withDatabase(async (client) => {
    await client.query(`${all.join(";\n")};`);
    const read = await inspectedModel(client);
    const replayed = await Effect.runPromise(
      canonicalDatabaseSchema(await replayedModel(all.join(";\n"))),
    );
    assert.deepEqual(
      read.operatorFamilies?.map((family) => [
        family.identity.name,
        (family.classes ?? []).map((item) => item.identity.name),
      ]),
      [
        ["fam", ["my_ops"]],
        ["loose", []],
        ["solo", ["solo"]],
      ],
    );
    assert.deepEqual(read.operatorFamilies, replayed.operatorFamilies);
    assert.deepEqual(read.tables, replayed.tables);
    const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
    assert.deepEqual(diff.changes, []);
  }),
);

native("a database without families has none in its model", () =>
  server.withDatabase(async (client) => {
    assert.equal((await inspectedModel(client)).operatorFamilies, undefined);
  }),
);

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("the fingerprint covers families, classes, members and owners", () =>
  server.withDatabase(async (client) => {
    await client.query(`${[...prelude, ...classes].join(";\n")};`);
    const first = await fingerprintOf(client);
    const kinds = first.operatorFamilies.map((row) => row["kind"]);
    assert.deepEqual(
      [...new Set(kinds)],
      ["class", "family", "function", "operator"],
      JSON.stringify(first.operatorFamilies),
    );
    assert.equal(first.operatorFamilies.filter((row) => row["class"] !== undefined).length, 0);
    const owned = first.operatorFamilies.filter(
      (row) => row["kind"] === "operator" && String(row["detail"]).includes("of class"),
    );
    assert.equal(owned.length, 4);
    await client.query("ALTER OPERATOR FAMILY fam USING btree OWNER TO pg_read_all_data");
    const owner = (await fingerprintOf(client)).operatorFamilies.find(
      (row) => row["kind"] === "family" && row["name"] === "fam",
    );
    assert.equal(owner?.["role"], "pg_read_all_data");
  }),
);

native("apply creates, rebuilds and drops classes with their indexes", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const members = async (family: string) =>
      (
        await client.query(
          `SELECT count(*)::int AS n FROM pg_amop a JOIN pg_opfamily f ON f.oid = a.amopfamily
           WHERE f.opfname = '${family}'`,
        )
      ).rows[0].n;
    const first = [...prelude];
    const second = [...classes, ...uses];
    const model = async (...parts: readonly (readonly string[])[]) =>
      replayedModel(parts.flat().join(";\n"));
    await Effect.runPromise(
      applyMigrations(url, [source(1, ...first)], await model(first), verify),
    );
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...second)],
        await model(first, second),
        verify,
      ),
    );
    assert.equal(
      (
        await client.query(
          "SELECT count(*)::int AS n FROM pg_opclass WHERE opcnamespace = 'public'::regnamespace",
        )
      ).rows[0].n,
      2,
    );
    const rebuilt = [
      "DROP INDEX t_a",
      "DROP OPERATOR CLASS my_ops USING btree",
      "CREATE OPERATOR CLASS my_ops FOR TYPE integer USING btree FAMILY fam AS OPERATOR 1 <<<, FUNCTION 1 cmp(integer, integer)",
      "CREATE INDEX t_a ON t (a my_ops)",
      "ALTER OPERATOR FAMILY loose USING btree OWNER TO pg_read_all_data",
    ];
    const changed = [
      classes[0]!,
      "CREATE OPERATOR CLASS my_ops FOR TYPE integer USING btree FAMILY fam AS OPERATOR 1 <<<, FUNCTION 1 cmp(integer, integer)",
      ...classes.slice(2),
      "ALTER OPERATOR FAMILY loose USING btree OWNER TO pg_read_all_data",
      ...uses,
    ];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...second), source(3, ...rebuilt)],
        await model(first, changed),
        verify,
      ),
    );
    assert.equal(await members("fam"), 1);
    const drops = [
      "DROP INDEX t_a",
      "DROP OPERATOR CLASS my_ops USING btree",
      "DROP OPERATOR CLASS solo USING btree",
      "DROP OPERATOR FAMILY solo USING btree",
      "DROP OPERATOR FAMILY loose USING btree",
      "DROP OPERATOR FAMILY fam USING btree",
    ];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...second), source(3, ...rebuilt), source(4, ...drops)],
        await model(first),
        verify,
      ),
    );
    assert.equal(
      (
        await client.query(
          "SELECT count(*)::int AS n FROM pg_opfamily WHERE opfnamespace = 'public'::regnamespace",
        )
      ).rows[0].n,
      0,
    );
  }),
);

native("extract writes families and classes and applies on an empty database", () =>
  server.withDatabase(async (client) => {
    await client.query(`${all.join(";\n")};`);
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
    assert.deepEqual(result.omitted, []);
    const written = result.parts.map((part) => part.sql).join("\n");
    assert.ok(written.indexOf("FUNCTION public.cmp") < written.indexOf("CREATE OPERATOR CLASS"));
    await server.withDatabase(async (empty) => {
      await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
      const { rows } = await empty.query(
        "SELECT count(*)::int AS n FROM pg_opclass WHERE oid >= 16384",
      );
      assert.deepEqual(rows, [{ n: 2 }]);
    });
  }),
);

// Members a class does not own (ADR 0073 Decision 2.6): replay keeps what a class writes inside it,
// the engine ties some of it to the family, and the canonical form moves it there.
const unowned = [
  "CREATE TABLE t (a integer, p point)",
  "CREATE FUNCTION pcmp(point, point) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 0'",
  "CREATE FUNCTION cmp(integer, integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT $1 - $2'",
  // GiST: the operator and the optional distance function belong to the family, the required one to the class.
  "CREATE OPERATOR CLASS gist_all FOR TYPE point USING gist AS OPERATOR 1 <<, FUNCTION 1 pcmp(point, point), FUNCTION 8 pcmp(point, point)",
  // GiST with operators only: the class holds nothing in the engine's catalog.
  "CREATE OPERATOR CLASS gist_operators FOR TYPE point USING gist AS OPERATOR 1 >>, OPERATOR 2 <<|",
  // GiST with an ordering operator.
  "CREATE OPERATOR FAMILY sorter USING btree",
  "CREATE OPERATOR CLASS gist_order FOR TYPE point USING gist AS OPERATOR 1 |>>, OPERATOR 15 <-> (point, point) FOR ORDER BY sorter, FUNCTION 1 pcmp(point, point)",
  // btree: the cross-type operator and function belong to the family.
  "CREATE OPERATOR CLASS bt_cross FOR TYPE integer USING btree AS OPERATOR 1 <, OPERATOR 1 < (integer, bigint), FUNCTION 1 cmp(integer, integer), FUNCTION 1 (integer, bigint) btint48cmp(integer, bigint)",
];

native("a class whose members belong to its family: apply, inspect and extract agree", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const desired = await replayedModel(unowned.join(";\n"));
    await Effect.runPromise(applyMigrations(url, [source(1, ...unowned)], desired, verify));
    const read = await inspectedModel(client);
    const canonical = await Effect.runPromise(canonicalDatabaseSchema(desired));
    assert.deepEqual(read.operatorFamilies, canonical.operatorFamilies);
    const empty = canonical.operatorFamilies?.find(
      (family) => family.identity.name === "gist_operators",
    );
    assert.equal(empty?.classes?.[0]?.definition["postgresql:operators"], undefined);
    assert.equal((empty!.definition["postgresql:operators"] as readonly unknown[]).length, 2);
    const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
    assert.deepEqual(result.omitted, []);
    await server.withDatabase(async (other) => {
      await applyExtracted((await server.cluster()).url(other.database!), result.parts);
      assert.deepEqual((await inspectedModel(other)).operatorFamilies, read.operatorFamilies);
    });
  }),
);
