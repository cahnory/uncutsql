// Partitioned indexes and cloned keys (ADR 0056 Decisions 5.5, 5.7, 5.8 and 6.6, PGT-08-6): the replay of CREATE INDEX on
// partitioned tables, ON ONLY, ALTER INDEX … ATTACH PARTITION, the indexes and keys that PARTITION OF and ATTACH give, and
// DETACH, compared with PostgreSQL 18's catalog (relkind `I`, `pg_inherits` on indexes, `indisvalid`, `conparentid`,
// `coninhcount`), written back and applied to a second database, and each refusal with PostgreSQL's message.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { tableKey } from "@uncutsql/core";
import type { DatabaseIndex, DatabaseSchema, DatabaseTable, SchemaDiffError } from "@uncutsql/core";

import {
  attachedToOf,
  indexIsComplete,
  keyConstraintsOf,
  keyDefinition,
  keyIsComplete,
  keyParents,
} from "../../src/model/partition-indexes.ts";
import { isPartitioned } from "../../src/model/partitioning.ts";
import { partitionLinkOf } from "../../src/model/partitions.ts";
import { forms, refusals } from "../fixtures/partitioned-index-cases.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

type Row = { readonly [key: string]: unknown };

const byName = (rows: readonly Row[]) =>
  rows.toSorted((a, b) =>
    `${a["schema"]}.${a["table"]}.${a["name"]}`.localeCompare(
      `${b["schema"]}.${b["table"]}.${b["name"]}`,
    ),
  );

/** The rows `indexAttachments` and `keyClones` report, from the replayed model. */
export const expectedRows = (model: DatabaseSchema) => {
  const tables = model.tables as readonly DatabaseTable[];
  const relations = new Map(tables.map((table) => [tableKey(table.identity), table] as const));
  const tableIndexes = new Map<string, DatabaseIndex[]>(
    tables.map((table) => [tableKey(table.identity), [...(table.indexes ?? [])]]),
  );
  const attachments: Row[] = [];
  const clones: Row[] = [];
  for (const table of tables) {
    const key = tableKey(table.identity);
    const schema = table.identity.schema;
    const kind = isPartitioned(table) ? "I" : "i";
    for (const index of table.indexes ?? []) {
      attachments.push({
        kind,
        name: index.name,
        parent: attachedToOf(index)?.name ?? null,
        schema,
        table: table.name,
        valid: kind === "i" ? true : indexIsComplete({ relations, tableIndexes }, key, index),
      });
    }
    const link = partitionLinkOf(table);
    const parent = link === undefined ? undefined : relations.get(tableKey(link.parent));
    for (const item of keyConstraintsOf(table)) {
      const cloned = keyParents(item.constraint) > 0;
      const source =
        cloned && parent !== undefined
          ? keyConstraintsOf(parent).find(
              (other) => other.kind === item.kind && keyDefinition(other) === keyDefinition(item),
            )
          : undefined;
      attachments.push({
        kind,
        name: item.name,
        parent: source?.name ?? null,
        schema,
        table: table.name,
        valid: kind === "i" ? true : keyIsComplete({ relations }, key, item),
      });
      clones.push({
        inheritCount: keyParents(item.constraint),
        local: !cloned,
        name: item.name,
        parent: source?.name ?? null,
        schema,
        table: table.name,
        type: { Exclude: "x", PrimaryKey: "p", Unique: "u" }[item.kind],
      });
    }
  }
  return { attachments: byName(attachments), clones: byName(clones) };
};

/** The rows of the snapshot, as `expectedRows` reports them. */
export const actualRows = (snapshot: Awaited<ReturnType<typeof catalogSnapshot>>) => ({
  attachments: byName(snapshot.indexAttachments as readonly Row[]),
  clones: byName(snapshot.keyClones as readonly Row[]),
});

/** Runs the statements one by one, so that a failure names the statement. */
const run = async (client: { query: (sql: string) => Promise<unknown> }, sql: string) => {
  for (const statement of sql.split("; ")) {
    await client.query(statement);
  }
};

export const partitionedIndexTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, writable] of forms) {
    native(`partitioned indexes: ${name} replays as PostgreSQL's catalog and writes back`, () =>
      server.withDatabase(async (client) => {
        await run(client, sql);
        const direct = await catalogSnapshot(client);
        const model = (await Effect.runPromise(replay(sql))) as DatabaseSchema;
        const expected = expectedRows(model);
        const actual = actualRows(direct);
        assert.deepEqual(expected.attachments, actual.attachments, `${sql}: the indexes`);
        assert.deepEqual(expected.clones, actual.clones, `${sql}: the keys`);
        if (writable === false) {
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

  for (const [name, sql, expected, sameMessage] of refusals) {
    native(`partitioned indexes: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        const [, code, message] = /^(\w+): .*?\b(?:public|pg_temp)\.\w+[^:]*: (.*)$/.exec(
          expected,
        )!;
        const error = (await run(client, sql).then(
          () => assert.fail(`${sql} was accepted`),
          (cause: unknown) => cause,
        )) as { message: string };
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

  // The native check of what is accepted and what is not, by statement, outside the shared cases.
  native("partitioned indexes: ON ONLY is accepted on a table that is not partitioned", () =>
    server.withDatabase(async (client) => {
      const sql = "CREATE TABLE t (a integer); CREATE INDEX i ON ONLY t (a)";
      await run(client, sql);
      const model = (await Effect.runPromise(replay(sql))) as DatabaseSchema;
      assert.equal(model.tables[0]!.indexes!.length, 1);
    }),
  );
};
