// `TRUNCATE` of referenced tables (ADR 0054 Decision 5.4): the replay refuses, and `CASCADE`
// empties, what PostgreSQL does. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { DataStatementUse, SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const references = `CREATE TABLE p (id integer PRIMARY KEY, self integer REFERENCES p);
CREATE TABLE c (id integer PRIMARY KEY, p integer REFERENCES p);
CREATE TABLE g (c integer REFERENCES c);`;

const replay = (sql: string, found: DataStatementUse[] = []) =>
  Effect.flatMap(dialect.parse(`${references}\n${sql}`), (ast) =>
    dialect.toDatabaseSchema(ast, "after", { onDataStatement: (use) => found.push(use) }),
  );

export const truncateTests = (native: Native, server: NativeServer): void => {
  native("TRUNCATE of a referenced table is refused by PostgreSQL and the replay alike", () =>
    server.withDatabase(async (client) => {
      await client.query(references);
      const refusal = (await client.query("TRUNCATE p").then(
        () => assert.fail("TRUNCATE p was accepted"),
        (error: unknown) => error,
      )) as { code: string; detail: string; hint: string; message: string };
      assert.equal(refusal.code, "0A000");
      const error = (await Effect.runPromise(
        Effect.flip(replay("TRUNCATE p;")),
      )) as SchemaDiffError;
      assert.deepEqual(
        error.diagnostics.map((item) => [item.code, item.message]),
        [
          [
            "DependentObject",
            `TRUNCATE public.p: ${refusal.message}. ${refusal.detail} ${refusal.hint}`,
          ],
        ],
      );
    }),
  );

  native("TRUNCATE forms run, and CASCADE empties what the replay says it writes", () =>
    server.withDatabase(async (client) => {
      await client.query(references);
      for (const sql of [
        "TRUNCATE ONLY (g), g * CONTINUE IDENTITY RESTRICT",
        "TRUNCATE g, c, ONLY p RESTART IDENTITY",
      ]) {
        await client.query(sql);
        await Effect.runPromise(replay(`${sql};`));
      }
      await assert.rejects(client.query("TRUNCATE ONLY g *"), { code: "42601" });
      await client.query(
        "INSERT INTO p VALUES (1, 1); INSERT INTO c VALUES (1, 1); INSERT INTO g VALUES (1)",
      );
      await client.query("TRUNCATE p CASCADE");
      assert.deepEqual(
        await values(client, "SELECT FROM p UNION ALL SELECT FROM c UNION ALL SELECT FROM g"),
        [],
      );
      const found: DataStatementUse[] = [];
      await Effect.runPromise(replay("TRUNCATE p CASCADE;", found));
      const writes = found[0]!.writes;
      assert.ok(writes !== "every table");
      assert.deepEqual(
        writes.tables.map((table) => table.name),
        ["p", "c", "g"],
      );
    }),
  );
};
