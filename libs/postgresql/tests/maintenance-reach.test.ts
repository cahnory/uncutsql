// What a CLUSTER or REINDEX reaches in a model, as the driver asks after COMMIT (ADR 0075
// Decision 14).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { dialect, maintenanceReach } from "@uncutsql/postgresql";
import type { Cluster, Reindex } from "@uncutsql/postgresql";

const model = Effect.runSync(
  dialect
    .parse(`CREATE SCHEMA app;
CREATE TABLE app.plain (id integer CONSTRAINT plain_pkey PRIMARY KEY, a integer);
CREATE INDEX plain_a ON app.plain (a);
CREATE TABLE app.p (id integer NOT NULL, a integer, CONSTRAINT p_pkey PRIMARY KEY (id)) PARTITION BY RANGE (id);
CREATE TABLE app.p1 PARTITION OF app.p FOR VALUES FROM (0) TO (10) PARTITION BY RANGE (id);
CREATE TABLE app.p11 PARTITION OF app.p1 FOR VALUES FROM (0) TO (5);
CREATE TABLE app.p2 PARTITION OF app.p FOR VALUES FROM (10) TO (20);
CREATE INDEX p_a ON app.p (a);
CREATE MATERIALIZED VIEW app.m AS SELECT a FROM app.plain;
CREATE INDEX m_a ON app.m (a);
CLUSTER app.m USING m_a;
CREATE TABLE public.other (a integer);
CREATE INDEX other_a ON public.other (a);
CREATE TABLE public.x (r int4range, CONSTRAINT x_r EXCLUDE USING gist (r WITH &&));`)
    .pipe(Effect.flatMap(dialect.toDatabaseSchema)),
);

const reach = (sql: string) => {
  const [statement] = Effect.runSync(dialect.parse(`${sql};`));
  return maintenanceReach(model, statement as Cluster | Reindex);
};

const reindexed = (sql: string) =>
  reach(sql)
    .reindexed.map(({ name, schema }) => `${schema}.${name}`)
    .toSorted();

const clustered = (sql: string) =>
  reach(sql)
    .clustered.map(({ index, name, schema }) => `${schema}.${name} ${index}`)
    .toSorted();

const leaves = ["app.p11_a_idx", "app.p11_pkey", "app.p2_a_idx", "app.p2_pkey"];

test("REINDEX reaches the indexes of a table, of its leaf partitions and of a schema", () => {
  assert.deepEqual(reindexed("REINDEX TABLE app.plain"), ["app.plain_a", "app.plain_pkey"]);
  assert.deepEqual(reindexed("REINDEX INDEX app.plain_pkey"), ["app.plain_pkey"]);
  assert.deepEqual(reindexed("REINDEX TABLE app.p"), leaves);
  assert.deepEqual(reindexed("REINDEX INDEX app.p_a"), ["app.p11_a_idx", "app.p2_a_idx"]);
  assert.deepEqual(reindexed("REINDEX INDEX app.p_pkey"), ["app.p11_pkey", "app.p2_pkey"]);
  assert.deepEqual(reindexed("REINDEX INDEX app.m_a"), ["app.m_a"]);
  assert.deepEqual(reindexed("REINDEX SCHEMA app"), [
    "app.m_a",
    ...leaves,
    "app.plain_a",
    "app.plain_pkey",
  ]);
  assert.deepEqual(reindexed("REINDEX TABLE other"), ["public.other_a"]);
  assert.deepEqual(reindexed("REINDEX SYSTEM"), []);
});

test("CLUSTER reaches each relation with the index it sorts by", () => {
  assert.deepEqual(clustered("CLUSTER app.plain USING plain_pkey"), ["app.plain plain_pkey"]);
  assert.deepEqual(clustered("CLUSTER app.p USING p_a"), ["app.p11 p11_a_idx", "app.p2 p2_a_idx"]);
  assert.deepEqual(clustered("CLUSTER app.p USING p_pkey"), ["app.p11 p11_pkey", "app.p2 p2_pkey"]);
  assert.deepEqual(clustered("CLUSTER app.m"), ["app.m m_a"]);
  assert.deepEqual(clustered("CLUSTER"), ["app.m m_a"]);
});

test("REINDEX CONCURRENTLY skips exclusion indexes and reaches relations without any", () => {
  assert.deepEqual(reindexed("REINDEX TABLE x"), ["public.x_r"]);
  assert.deepEqual(reindexed("REINDEX TABLE CONCURRENTLY x"), []);
  assert.deepEqual(reach("REINDEX TABLE CONCURRENTLY x").relations, [
    { name: "x", schema: "public" },
  ]);
});
