// `SECURITY LABEL` in the driver (ADR 0073 Decision 13.5, PGC-09-7): `inspectDatabase` reads
// `pg_seclabel` as replay records it, the fingerprint covers it, and the allowlist accepts the
// statement. The stock server ships no label provider (Decision 13.3), so the rows are inserted
// into `pg_seclabel` directly, as superuser. The environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { diffStructures } from "@uncutsql/core";
import { canonicalDatabaseSchema, dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import { setUpTransaction } from "../src/connection.ts";
import { inspectDatabase } from "../src/index.ts";
import { listUserNamespaces } from "../src/inspect.ts";
import { parseScript } from "../src/script.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const objects = `
CREATE SCHEMA app;
CREATE TABLE app.t (a int);
CREATE VIEW app.v AS SELECT a FROM app.t;
CREATE SEQUENCE app.q;
CREATE TYPE app.e AS ENUM ('x');
CREATE DOMAIN app.d AS int;
CREATE FUNCTION app.f(int) RETURNS int LANGUAGE sql AS 'select 1';
CREATE PUBLICATION pub;
`;

/** The labels, as `SECURITY LABEL` and as the `pg_seclabel` rows the server would hold. */
const labels: readonly (readonly [string, string, string, number])[] = [
  ["SCHEMA app", "pg_namespace", "'app'::regnamespace", 0],
  ["TABLE app.t", "pg_class", "'app.t'::regclass", 0],
  ["COLUMN app.t.a", "pg_class", "'app.t'::regclass", 1],
  ["VIEW app.v", "pg_class", "'app.v'::regclass", 0],
  ["COLUMN app.v.a", "pg_class", "'app.v'::regclass", 1],
  ["SEQUENCE app.q", "pg_class", "'app.q'::regclass", 0],
  ["TYPE app.e", "pg_type", "'app.e'::regtype", 0],
  ["DOMAIN app.d", "pg_type", "'app.d'::regtype", 0],
  ["FUNCTION app.f(int)", "pg_proc", "'app.f(int)'::regprocedure", 0],
  [
    "PUBLICATION pub",
    "pg_publication",
    "(SELECT oid FROM pg_publication WHERE pubname = 'pub')",
    0,
  ],
  ["LANGUAGE plpgsql", "pg_language", "(SELECT oid FROM pg_language WHERE lanname = 'plpgsql')", 0],
];

const statements = labels
  .map(([target], at) => `SECURITY LABEL FOR dummy ON ${target} IS 'label ${at}';`)
  .join("\n");

const insert = async (client: pg.Client) => {
  for (const [at, [, catalog, oid, sub]] of labels.entries()) {
    await client.query(
      `INSERT INTO pg_seclabel (objoid, classoid, objsubid, provider, label)
       SELECT ${oid}::oid, '${catalog}'::regclass::oid, ${sub}, 'dummy', 'label ${at}'`,
    );
  }
};

const inspectedModel = async (client: pg.Client) => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const read = await inspectDatabase(client, scope).pipe(Effect.runPromise);
  await client.query("COMMIT");
  return read;
};

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("inspect reads pg_seclabel into the securityLabels replay records", () =>
  server.withDatabase(async (client) => {
    await client.query(objects);
    await insert(client);
    const read = await inspectedModel(client);
    const replayed = await Effect.runPromise(
      canonicalDatabaseSchema(
        await Effect.runPromise(
          Effect.flatMap(dialect.parse(objects + statements), dialect.toDatabaseSchema),
        ),
      ),
    );
    assert.equal(read.securityLabels?.length, labels.length);
    const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
    assert.deepEqual(diff.changes, []);
    assert.deepEqual(read.securityLabels, replayed.securityLabels);
  }),
);

native("the fingerprint covers pg_seclabel", () =>
  server.withDatabase(async (client) => {
    await client.query(objects);
    const bare = await fingerprintOf(client);
    assert.deepEqual(bare.securityLabels, []);
    await insert(client);
    const labelled = await fingerprintOf(client);
    assert.equal(labelled.securityLabels?.length, labels.length);
    await client.query("UPDATE pg_seclabel SET label = 'changed' WHERE label = 'label 1'");
    assert.notDeepEqual((await fingerprintOf(client)).securityLabels, labelled.securityLabels);
  }),
);

test("the allowlist accepts SECURITY LABEL of the kinds replay models, not shared objects", () => {
  const wrap = (statement: string) => `BEGIN; ${statement}; COMMIT;`;
  for (const [target] of labels) {
    Effect.runSync(parseScript(wrap(`SECURITY LABEL FOR dummy ON ${target} IS 'l'`)));
    Effect.runSync(parseScript(wrap(`SECURITY LABEL ON ${target} IS NULL`)));
  }
  Effect.runSync(parseScript(wrap("SECURITY LABEL FOR 'dummy' ON EVENT TRIGGER et IS 'l'")));
  Effect.runSync(parseScript(wrap("SECURITY LABEL ON MATERIALIZED VIEW m IS 'l'")));
  for (const target of ["ROLE r", "DATABASE d", "TABLESPACE s", "LARGE OBJECT 1"]) {
    assert.throws(() => Effect.runSync(parseScript(wrap(`SECURITY LABEL ON ${target} IS 'l'`))));
  }
});
