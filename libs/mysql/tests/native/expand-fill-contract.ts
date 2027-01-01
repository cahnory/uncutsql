// Native execution of the expand, fill and contract drafts of `fixtures/expand-cases.ts`, up and
// down with rows (ADR 0065 Decision 8). Registered by `tests/native.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type { Connection, RowDataPacket } from "mysql2/promise";

import { planDownMigration } from "@uncutsql/core";

import { encodeMigration, lowerMigration } from "../../src/index.ts";
import {
  autoIncrementKey,
  autoIncrementKeyless,
  autoIncrementUniqueRemoved,
  expandCases,
} from "../fixtures/expand-cases.ts";
import type { ExpandCase, TableRows } from "../fixtures/expand-cases.ts";
import { catalogSnapshot } from "./catalog.ts";
import { setDriverSession } from "./foundations.ts";
import { modelOf, scriptStatements, upMigration } from "./migrations.ts";
import type { NativeServer } from "./server.ts";

/** The up and down drafts of a case, as `generate` writes them; no down when core refuses one. */
export const drafts = ({ after, before, resolutions }: ExpandCase) => {
  const source = modelOf(before);
  const target = modelOf(after);
  const up = upMigration(source, target, resolutions);
  const down = planDownMigration(up);
  const text = (migration: typeof up, from: typeof source, to: typeof source) =>
    Effect.runSync(Effect.flatMap(lowerMigration(migration, from, to), encodeMigration));
  return {
    // The author accepts the loss of what up added: its drop guards would refuse the filled rows.
    down: typeof down === "string" ? undefined : text({ ...down, dropGuards: [] }, target, source),
    up: text(up, source, target),
  };
};

/** A draft with the author's statements in its fill slot. */
export const filled = (draft: string, fill: string): string =>
  draft.replace("-- Contract", `${fill}\n-- Contract`);

const apply = async (client: Connection, script: string): Promise<void> => {
  for (const statement of scriptStatements(script)) {
    await client.query(statement);
  }
};

const rowsOf = async (client: Connection, expected: TableRows): Promise<TableRows> => {
  const found: { [table: string]: TableRows[string] } = {};
  for (const table of Object.keys(expected)) {
    const [rows] = await client.query<RowDataPacket[]>({
      rowsAsArray: true,
      sql: `SELECT * FROM ${table} ORDER BY 1`,
    });
    found[table] = rows as unknown as TableRows[string];
  }
  return found;
};

export const registerExpandFillContract = (server: NativeServer, driverSqlMode: string): void => {
  const withDriver = <A>(body: (client: Connection) => Promise<A>): Promise<A> =>
    server.withDatabase(async (client) => {
      await setDriverSession(client, driverSqlMode);
      return body(client);
    });
  const fresh = (schema: string) =>
    withDriver(async (client) => {
      await client.query(schema);
      return catalogSnapshot(client, []);
    });

  test(
    "a row the fill leaves out fails NOT NULL instead of being numbered",
    { skip: server.skip },
    async () => {
      const { up } = drafts(autoIncrementKey);
      await withDriver(async (client) => {
        await client.query(autoIncrementKey.before);
        await client.query(autoIncrementKey.seed);
        await assert.rejects(apply(client, up), { errno: 1138 });
        const [rows] = await client.query<RowDataPacket[]>("SELECT id FROM users");
        assert.deepEqual(
          rows.map((row) => row["id"]),
          [null, null],
        );
      });
    },
  );

  test(
    "a partly filled keyless AUTO_INCREMENT retype leaves the other row NULL",
    { skip: server.skip },
    async () => {
      const { up } = drafts(autoIncrementKeyless);
      const partial = autoIncrementKeyless.fill.replace(";", " WHERE name = 'a';");
      await withDriver(async (client) => {
        await client.query(autoIncrementKeyless.before);
        await client.query(autoIncrementKeyless.seed);
        await assert.rejects(apply(client, filled(up, partial)), { errno: 1138 });
        const [rows] = await client.query<RowDataPacket[]>("SELECT id FROM users ORDER BY name");
        assert.deepEqual(
          rows.map((row) => row["id"]),
          [2, null],
        );
      });
    },
  );

  test(
    "a partly filled down of a removed unique counter leaves the other row NULL",
    { skip: server.skip },
    async () => {
      const { down, up } = drafts(autoIncrementUniqueRemoved);
      const partial = autoIncrementUniqueRemoved.downFill!.replace(";", " WHERE id = 1;");
      await withDriver(async (client) => {
        await client.query(autoIncrementUniqueRemoved.before);
        await client.query(autoIncrementUniqueRemoved.seed);
        await apply(client, filled(up, autoIncrementUniqueRemoved.fill));
        await assert.rejects(apply(client, filled(down!, partial)), { errno: 1138 });
        const [rows] = await client.query<RowDataPacket[]>("SELECT seq FROM t ORDER BY id");
        assert.deepEqual(
          rows.map((row) => row["seq"]),
          [2, null],
        );
      });
    },
  );

  for (const item of expandCases) {
    test(`expand, fill and contract: ${item.name}`, { skip: server.skip }, async () => {
      const { down, up } = drafts(item);
      const [after, before] = [await fresh(item.after), await fresh(item.before)];
      await withDriver(async (client) => {
        await client.query(item.before);
        await client.query(item.seed);
        await apply(client, filled(up, item.nativeFill ?? item.fill));
        assert.deepEqual(await catalogSnapshot(client, []), after);
        assert.deepEqual(await rowsOf(client, item.rows.up), item.rows.up);
        if (down !== undefined) {
          await apply(client, filled(down, item.nativeDownFill ?? item.downFill!));
          assert.deepEqual(await catalogSnapshot(client, []), before);
          assert.deepEqual(await rowsOf(client, item.rows.down!), item.rows.down);
        }
      });
    });
  }
};
