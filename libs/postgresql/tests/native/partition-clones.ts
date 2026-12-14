// Clones of foreign keys and row triggers on partitions, and trigger states on partition trees (ADR 0056 Decisions 5.8
// and 8.4, PGT-08-7): the replay of CREATE TABLE, PARTITION OF, ATTACH, DETACH, ADD CONSTRAINT, CREATE TRIGGER and
// ENABLE | DISABLE TRIGGER compared with PostgreSQL 18's catalog (`conparentid`, `conislocal`, `coninhcount`,
// `tgparentid`, `tgenabled`), written back and applied to a second database, and each refusal with PostgreSQL's message.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { tableKey } from "@uncutsql/core";
import type { DatabaseSchema, DatabaseTable, SchemaDiffError } from "@uncutsql/core";

import {
  foreignKeyParent,
  foreignKeySides,
  foreignKeysOf,
  isForeignKeyClone,
} from "../../src/model/partition-foreign-keys.ts";
import { partitionLinkOf } from "../../src/model/partitions.ts";
import { forms, refusals } from "../fixtures/partition-clone-cases.ts";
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

const letters = { always: "A", disabled: "D", replica: "R" } as const;

const letterOf = (state: unknown): string =>
  typeof state === "string" ? letters[state as keyof typeof letters] : "O";

/** The rows `foreignKeyClones` and `triggerLinks` report, from the replayed model. */
export const expectedRows = (model: DatabaseSchema) => {
  const tables = model.tables as readonly DatabaseTable[];
  const relations = new Map(tables.map((table) => [tableKey(table.identity), table] as const));
  const foreignKeys: Row[] = [];
  const triggers: Row[] = [];
  for (const table of tables) {
    const schema = table.identity.schema;
    for (const entry of foreignKeysOf(table)) {
      const { properties } = entry.constraint;
      const clone = isForeignKeyClone(entry.constraint);
      const parent = foreignKeyParent(relations, table, entry);
      foreignKeys.push({
        inheritCount: clone ? properties["inherited"] : 0,
        local: !clone,
        name: entry.name,
        parent: parent?.entry.name ?? null,
        parentTable: parent?.table.name ?? null,
        schema,
        table: table.name,
        target: properties["table"],
      });
      if (properties["notEnforced"] === true) {
        continue;
      }
      const sides = foreignKeySides(relations, table, entry);
      const parentTarget = parent === undefined ? undefined : parent.entry.constraint.properties;
      if (sides.check) {
        triggers.push({
          enabled: letterOf(properties["checkTriggers"]),
          name: `${table.name}.${entry.name}:check`,
          parent: parent === undefined ? null : `${parent.table.name}.${parent.entry.name}:check`,
          parentTable: parent?.table.name ?? null,
          schema,
          table: table.name,
        });
      }
      if (sides.action) {
        triggers.push({
          enabled: letterOf(properties["actionTriggers"]),
          name: `${table.name}.${entry.name}:action`,
          parent: parent === undefined ? null : `${table.name}.${parent.entry.name}:action`,
          parentTable: parentTarget === undefined ? null : (parentTarget["table"] as string),
          schema,
          table: properties["table"],
        });
      }
    }
  }
  for (const trigger of model.triggers ?? []) {
    const clone = (trigger.definition as { readonly inherited?: unknown }).inherited === true;
    const link = partitionLinkOf(relations.get(tableKey(trigger.target)));
    triggers.push({
      enabled: letterOf((trigger.definition as { readonly enabled?: unknown }).enabled),
      name: trigger.name,
      parent: clone ? trigger.name : null,
      parentTable: clone ? (link?.parent.name ?? null) : null,
      schema: trigger.target.schema,
      table: trigger.target.name,
    });
  }
  return { foreignKeys: byName(foreignKeys), triggers: byName(triggers) };
};

/** The rows of the snapshot, as `expectedRows` reports them. */
export const actualRows = (snapshot: Awaited<ReturnType<typeof catalogSnapshot>>) => ({
  foreignKeys: byName(snapshot.foreignKeyClones as readonly Row[]),
  triggers: byName(snapshot.triggerLinks as readonly Row[]),
});

/** Runs the statements in one query: a trigger function body has semicolons. */
const run = async (client: { query: (sql: string) => Promise<unknown> }, sql: string) => {
  {
    await client.query(sql);
  }
};

export const partitionCloneTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, writable] of forms) {
    native(`partition clones: ${name} replays as PostgreSQL's catalog and writes back`, () =>
      server.withDatabase(async (client) => {
        await run(client, sql);
        const direct = await catalogSnapshot(client);
        const model = (await Effect.runPromise(replay(sql))) as DatabaseSchema;
        const expected = expectedRows(model);
        const actual = actualRows(direct);
        assert.deepEqual(expected.foreignKeys, actual.foreignKeys, `${sql}: the foreign keys`);
        assert.deepEqual(expected.triggers, actual.triggers, `${sql}: the triggers`);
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
    native(`partition clones: ${name} is refused as PostgreSQL refuses it`, () =>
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
};
