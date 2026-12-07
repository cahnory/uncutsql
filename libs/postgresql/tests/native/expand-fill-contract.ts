// Generated drafts with removals and type changes answered `migrate`, filled and
// applied (ADR 0047). Registered by `native.test.ts`; the static checks are in `../expand-fill-contract.test.ts`.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import { Effect } from "effect";

import { diffStructures, planDatabaseMigration } from "@uncutsql/core";

import { dialect } from "../../src/dialect.ts";
import { enumCases, enumRemoval, expandCases, retype, split } from "../fixtures/expand-cases.ts";
import type { ExpandCase } from "../fixtures/expand-cases.ts";
import { modelOf, script, upMigration } from "../workflow.ts";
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

export const expandFillContractTests = (native: Native, server: NativeServer): void => {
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
