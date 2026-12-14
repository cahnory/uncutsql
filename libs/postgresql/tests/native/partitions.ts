// Partitions (ADR 0056 Decisions 5.2, 5.3, 5.7 and 5.10, PGT-08-3): the replay of CREATE TABLE … PARTITION OF and of
// DROP TABLE on a partitioned table, compared with PostgreSQL 18's catalog (`relispartition`, `pg_inherits`,
// `pg_get_expr(relpartbound)`, `attislocal`, `attinhcount`, `conislocal`, `coninhcount`), written back and applied to a
// second database, and each refusal with PostgreSQL's message. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { DatabaseSchema, DatabaseTable, SchemaDiffError } from "@uncutsql/core";

import * as alter from "../fixtures/partition-alter-cases.ts";
import * as attach from "../fixtures/partition-attach-cases.ts";
import { drops, forms, refusals } from "../fixtures/partition-of-cases.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import { expectedRows, facts } from "./inheritance.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

type Row = { readonly [key: string]: unknown };

/** The bound as `pg_get_expr(relpartbound)` prints it, from the model's option. */
const boundText = (bound: unknown): string => {
  if (bound === "default") {
    return "DEFAULT";
  }
  const {
    from,
    in: values,
    modulus,
    remainder,
    to,
  } = bound as {
    from?: readonly string[];
    in?: readonly string[];
    modulus?: number;
    remainder?: number;
    to?: readonly string[];
  };
  return values !== undefined
    ? `FOR VALUES IN (${values.join(", ")})`
    : from !== undefined
      ? `FOR VALUES FROM (${from.join(", ")}) TO (${to!.join(", ")})`
      : `FOR VALUES WITH (modulus ${modulus}, remainder ${remainder})`;
};

/** The partitions of the replayed model, as the catalog snapshot reports them. */
const partitionRows = (model: DatabaseSchema): readonly Row[] =>
  (model.tables as readonly DatabaseTable[]).flatMap((table) => {
    const link = table.options?.["postgresql:partitionOf"] as
      | { bound: unknown; name: string; schema: string }
      | undefined;
    return link === undefined
      ? []
      : [
          {
            bound: boundText(link.bound),
            parent: link.name,
            parentSchema: link.schema,
            schema: table.identity.schema,
            table: table.name,
          },
        ];
  });

/** Runs the statements one by one: `DETACH … CONCURRENTLY` refuses to run in a multi-statement query. */
const runEach = async (client: { query: (sql: string) => Promise<unknown> }, sql: string) => {
  for (const statement of sql.split("; ")) {
    await client.query(statement);
  }
};

const byTable = (rows: readonly Row[]) =>
  rows.toSorted((a, b) =>
    `${a["schema"]}.${a["table"]}`.localeCompare(`${b["schema"]}.${b["table"]}`),
  );

export const partitionTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, writable] of [
    ...forms.map(([name, sql]) => [name, sql, true] as const),
    ...attach.forms.map(([name, sql, written]) => [name, sql, written !== false] as const),
    ...alter.forms.map(
      ([name, sql, written]) => [`alter: ${name}`, alter.tree + sql, written !== false] as const,
    ),
  ]) {
    native(`partitions: ${name} replays as PostgreSQL's catalog and writes back`, () =>
      server.withDatabase(async (client) => {
        await runEach(client, sql);
        const direct = await catalogSnapshot(client);
        const model = (await Effect.runPromise(replay(sql))) as DatabaseSchema;
        assert.deepEqual(
          byTable(partitionRows(model)),
          byTable(direct.partitions as readonly Row[]),
          `${sql}: the partitions`,
        );
        const expected = expectedRows(model);
        const actual = facts(direct);
        for (const [key, row] of expected.columns) {
          assert.deepEqual(actual.columns.get(key), row, `${sql}: column ${key}`);
        }
        for (const [key, row] of expected.constraints) {
          assert.deepEqual(actual.constraints.get(key), row, `${sql}: constraint ${key}`);
        }
        if (!writable) {
          return;
        }
        const written = await throughModel(sql);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogSnapshot(other), direct, `${sql}\n${written}`);
        });
      }),
    );
  }

  for (const [name, sql] of drops) {
    native(`partitions: ${name}, as PostgreSQL does`, () =>
      server.withDatabase(async (client) => {
        await client.query(sql);
        const direct = await catalogSnapshot(client);
        const model = (await Effect.runPromise(replay(sql))) as DatabaseSchema;
        assert.deepEqual(
          (model.tables as readonly DatabaseTable[]).map((table) => table.name).toSorted(),
          (direct.relations as readonly Row[])
            .filter((row) => row["kind"] === "r" || row["kind"] === "p")
            .map((row) => row["name"] as string)
            .toSorted(),
          sql,
        );
      }),
    );
  }

  // A temporary tree has no row in the snapshot, which leaves pg_temp out: only acceptance is checked.
  for (const sql of [
    "CREATE TEMP TABLE p (a integer, b text) PARTITION BY LIST (a); CREATE TEMP TABLE c PARTITION OF p (a NOT NULL) FOR VALUES IN (1) ON COMMIT PRESERVE ROWS; CREATE TEMP TABLE d PARTITION OF p FOR VALUES IN (2) PARTITION BY LIST (b); CREATE TEMP TABLE e PARTITION OF d DEFAULT; DROP TABLE p",
    "CREATE TEMP TABLE p (a integer) PARTITION BY RANGE (a); CREATE TEMP TABLE c PARTITION OF p FOR VALUES FROM (1) TO (5); DROP TABLE c; CREATE TEMP TABLE d PARTITION OF p FOR VALUES FROM (1) TO (5)",
  ]) {
    native(
      `partitions: a temporary tree is accepted by PostgreSQL and by replay: ${sql.slice(0, 60)}`,
      () =>
        server.withDatabase(async (client) => {
          await client.query(sql);
          await Effect.runPromise(replay(sql));
        }),
    );
  }

  for (const [name, sql, expected, sameMessage] of [
    ...refusals,
    ...attach.refusals,
    ...alter.refusals.map(
      ([name, sql, expected, same]) =>
        [`alter: ${name}`, alter.tree + sql, expected, same] as const,
    ),
  ]) {
    native(`partitions: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        const [, code, message] = /^(\w+): .*?\b(?:public|pg_temp)\.\w+[^:]*: (.*)$/.exec(
          expected,
        )!;
        const error = (await runEach(client, sql).then(
          () => assert.fail(`${sql} was accepted`),
          (cause: unknown) => cause,
        )) as { detail?: string; message: string };
        const failure = (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;
        const last = failure.diagnostics.at(-1)!;
        assert.equal(last.code, code, `${sql}: ${last.message}`);
        if (sameMessage === false) {
          return;
        }
        assert.equal(error.message, message, sql);
        assert.ok(last.message.endsWith(`: ${error.message}`), `${sql}: ${last.message}`);
      }),
    );
  }
};
