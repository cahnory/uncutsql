// Generated drafts with removals and type changes answered `migrate`, filled and
// applied (ADR 0047). Registered by `native.test.ts`; the static checks are in `../expand-fill-contract.test.ts`.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import { Effect } from "effect";

import { diffStructures, planDatabaseMigration } from "@uncutsql/core";

import { dialect } from "../../src/dialect.ts";
import { carryAfter, carryBefore, carryFill, dropping, encoded } from "../fixtures/carry-case.ts";
import {
  enumCases,
  enumRemoval,
  expandCases,
  middleEnum,
  middleRetype,
  retype,
  split,
} from "../fixtures/expand-cases.ts";
import type { ExpandCase } from "../fixtures/expand-cases.ts";
import {
  attachments,
  authored,
  middleSplit,
  readdedLabel,
  reverseRetype,
  tailCases,
} from "../fixtures/tail-cases.ts";
import type { TailCase } from "../fixtures/tail-cases.ts";
import { downMigration, modelOf, script, upMigration } from "../workflow.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { NativeServer } from "./server.ts";

type Native = (name: string, body: (t: TestContext) => Promise<void>) => void;

/** Generates the draft, writes the fill in its slot, and checks it as finalize replays it. */
const finalized = ({ after, before, fill, resolutions }: ExpandCase): string => {
  const draft = Effect.runSync(
    script(
      upMigration(modelOf(before), modelOf(after), resolutions),
      modelOf(before),
      modelOf(after),
    ),
  );
  const up = draft.replace("-- Contract", `${fill}\n-- Contract`);
  const replayed = Effect.runSync(
    Effect.flatMap(dialect.parse(`${before}\n${up}`), dialect.toDatabaseSchema),
  );
  const diff = Effect.runSync(diffStructures(dialect, replayed, modelOf(after)));
  assert.deepEqual(planDatabaseMigration(diff).procedures, []);
  return up;
};

/** The filled up and down of a case, as `generate` writes them. */
const pair = (item: TailCase) => {
  const parent = modelOf(item.before);
  const target = modelOf(item.after);
  const up = upMigration(parent, target, item.resolutions);
  const down = downMigration(up);
  assert.ok(typeof down !== "string", String(down));
  const fill = (draft: string, text: string) =>
    draft.replace("-- Contract", `${text}\n-- Contract`);
  return {
    down: fill(Effect.runSync(script(authored(item, down), target, parent)), item.downFill),
    up: fill(Effect.runSync(script(up, parent, target)), item.fill),
  };
};

const tailTests = (native: Native, server: NativeServer): void => {
  for (const item of tailCases) {
    native(`mirrored down restores the parent: ${item.name}`, async () => {
      const { down, up } = pair(item);
      const expected = await server.withDatabase(async (client) => {
        await client.query(item.before);
        return catalogSnapshot(client);
      });
      await server.withDatabase(async (client) => {
        await client.query(item.before);
        await client.query(item.seed);
        await client.query(up);
        await client.query(down);
        assert.deepEqual(await catalogSnapshot(client), expected);
      });
    });
  }

  native("mirrored down keeps the tail values and positions without firing a trigger", () =>
    server.withDatabase(async (client) => {
      const { down, up } = pair(attachments);
      const rows = `SELECT id, shout, always_id, default_id, number, code, owner, note, upper_code
        FROM items ORDER BY id`;
      await client.query(attachments.before);
      await client.query(attachments.seed);
      const before = (await client.query(rows)).rows;
      await client.query(up);
      await client.query("DELETE FROM log");
      await client.query(down);
      assert.deepEqual((await client.query(rows)).rows, before);
      assert.deepEqual((await client.query("SELECT * FROM log")).rows, []);
      // The deleted third row took a value of each sequence: numbering goes on after it.
      const next = await client.query(`INSERT INTO items (id, code, owner) VALUES (4, 'd', 1)
        RETURNING always_id, default_id, number,
          pg_get_serial_sequence('items', 'always_id') AS always_sequence,
          pg_get_serial_sequence('items', 'default_id') AS default_sequence,
          pg_get_serial_sequence('items', 'number') AS number_sequence`);
      assert.deepEqual(next.rows, [
        {
          always_id: 25,
          always_sequence: "public.items_always_id_seq",
          default_id: "4",
          default_sequence: "public.items_default_id_seq",
          number: 4,
          number_sequence: "public.items_number_seq",
        },
      ]);
      const order = await client.query(`SELECT attname FROM pg_attribute
        WHERE attrelid = 'items'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`);
      assert.deepEqual(
        order.rows.map((row: { attname: string }) => row.attname),
        modelOf(attachments.before)
          .tables.find((table) => table.name === "items")!
          .columns.map((column) => column.name),
      );
    }),
  );

  for (const [item, table] of [
    [middleSplit, "users"],
    [reverseRetype, "orders"],
    [readdedLabel, "people"],
  ] as const) {
    native(`mirrored down gives the values back: ${item.name}`, () =>
      server.withDatabase(async (client) => {
        const { down, up } = pair(item);
        const rows = `SELECT * FROM ${table} ORDER BY id`;
        await client.query(item.before);
        await client.query(item.seed);
        const seeded = (await client.query(rows)).rows;
        await client.query(up);
        await client.query(down);
        assert.deepEqual((await client.query(rows)).rows, seeded);
      }),
    );
  }
};

export const expandFillContractTests = (native: Native, server: NativeServer): void => {
  tailTests(native, server);

  for (const item of [...expandCases, ...enumCases]) {
    native(`expand, fill, contract: ${item.name}`, async () => {
      const up = finalized(item);
      const expected = await server.withDatabase(async (client) => {
        await client.query(item.after);
        return catalogSnapshot(client);
      });
      await server.withDatabase(async (client) => {
        await client.query(item.before);
        await client.query(item.seed);
        await client.query(up);
        assert.deepEqual(await catalogSnapshot(client), expected);
      });
    });
  }

  const columnsOf = async (client: Parameters<typeof catalogSnapshot>[0], table: string) => {
    const { rows } = await client.query(`SELECT attname FROM pg_attribute
      WHERE attrelid = '${table}'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`);
    return rows.map((row: { attname: string }) => row.attname);
  };

  native("expand, fill, contract: the tail keeps order, values and identity", () =>
    server.withDatabase(async (client) => {
      await client.query(middleRetype.before);
      await client.query(middleRetype.seed);
      await client.query(finalized(middleRetype));
      assert.deepEqual(await columnsOf(client, "orders"), ["id", "total", "note", "number"]);
      const { rows } = await client.query("SELECT * FROM orders ORDER BY id");
      assert.deepEqual(rows, [
        { id: 1, note: "a", number: 10, total: 10 },
        { id: 2, note: "b", number: 15, total: 20 },
      ]);
      // Only the fill's two rows fired the trigger, not the copies.
      assert.equal((await client.query("SELECT * FROM log")).rows.length, 2);
      const next = await client.query(
        "INSERT INTO orders (id, total) VALUES (4, 40) RETURNING number",
      );
      assert.deepEqual(next.rows, [{ number: 25 }]);
    }),
  );

  native("expand, fill, contract: a rebuilt enum column keeps its position", () =>
    server.withDatabase(async (client) => {
      await client.query(middleEnum.before);
      await client.query(middleEnum.seed);
      await client.query(finalized(middleEnum));
      assert.deepEqual(await columnsOf(client, "people"), ["id", "mood", "name"]);
      const { rows } = await client.query("SELECT * FROM people ORDER BY id");
      assert.deepEqual(rows, [
        { id: 1, mood: "ok", name: "a" },
        { id: 2, mood: "meh", name: null },
      ]);
    }),
  );

  native("expand, fill, contract: the filled values are kept", () =>
    server.withDatabase(async (client) => {
      await client.query(split.before);
      await client.query(split.seed);
      await client.query(finalized(split));
      const { rows } = await client.query("SELECT first_name, last_name FROM users ORDER BY id");
      assert.deepEqual(rows, [
        { first_name: "Ada", last_name: "Lovelace" },
        { first_name: "Alan", last_name: "Turing" },
      ]);
    }),
  );

  native("expand, fill, contract: a carried UPDATE runs before the contract", () =>
    server.withDatabase(async (client) => {
      const draft = encoded(
        { ...dropping(carryBefore, carryAfter), carry: true },
        carryBefore,
        carryAfter,
      );
      const up = Effect.runSync(
        dialect.carryStatements!(draft, [{ source: carryFill, statements: [0] }]),
      );
      await client.query(carryBefore);
      await client.query("INSERT INTO public.t VALUES (1, 'x', 2), (2, NULL, NULL)");
      await client.query(up);
      const { rows } = await client.query("SELECT * FROM public.t ORDER BY id");
      assert.deepEqual(rows, [
        { b: "2", c: "x", id: 1 },
        { b: null, c: null, id: 2 },
      ]);
    }),
  );

  native("expand, fill, contract: removed enum values are remapped", () =>
    server.withDatabase(async (client) => {
      await client.query(enumRemoval.before);
      await client.query(enumRemoval.seed);
      await client.query(finalized(enumRemoval));
      const { rows } = await client.query("SELECT mood FROM people ORDER BY id");
      assert.deepEqual(rows, [{ mood: "ok" }, { mood: "meh" }]);
    }),
  );

  native("expand, fill, contract: an unfilled NOT NULL retype rolls back", () =>
    server.withDatabase(async (client) => {
      await client.query(retype.before);
      await client.query(retype.seed);
      await assert.rejects(client.query(finalized({ ...retype, fill: "" })), {
        code: "23502",
        column: "total",
      });
      await client.query("ROLLBACK");
      const { rows } = await client.query("SELECT total FROM orders ORDER BY id");
      assert.deepEqual(rows, [{ total: "10.5" }, { total: "20" }]);
    }),
  );

  native("expand, fill, contract: an unfilled NOT NULL column rolls back", () =>
    server.withDatabase(async (client) => {
      await client.query(split.before);
      await client.query(split.seed);
      const unfilled = finalized({
        ...split,
        fill: "UPDATE public.users SET last_name = full_name;",
      });
      await assert.rejects(client.query(unfilled), { code: "23502" });
      await client.query("ROLLBACK");
      const { rows } = await client.query("SELECT * FROM users ORDER BY id");
      assert.deepEqual(rows, [
        { full_name: "Ada Lovelace", id: 1 },
        { full_name: "Alan Turing", id: 2 },
      ]);
    }),
  );
};
