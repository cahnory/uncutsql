// Writes through views (ADR 0054 Decision 5.2): the replay refuses what PostgreSQL refuses, in its
// words, and accepts what it runs. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import {
  acceptedViewWrites,
  refusedViewWrites,
  viewStructure,
} from "../fixtures/view-write-cases.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const replay = (sql: string) =>
  Effect.flatMap(dialect.parse(`${viewStructure}\n${sql};`), (ast) =>
    dialect.toDatabaseSchema(ast),
  );

export const viewWriteTests = (native: Native, server: NativeServer): void => {
  for (const { code, sql, sqlstate, verb } of refusedViewWrites) {
    native(`PostgreSQL and the replay refuse alike: ${sql}`, () =>
      server.withDatabase(async (client) => {
        await client.query(viewStructure);
        const refused = (await client.query(sql).then(
          () => assert.fail(`${sql} was accepted`),
          (error: unknown) => error,
        )) as { code: string; detail?: string; hint?: string; message: string };
        assert.equal(refused.code, sqlstate);
        const error = (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;
        const { detail, hint, message } = refused;
        const reason = `${message}${detail ? `. ${detail}` : ""}${hint ? ` ${hint}` : ""}`;
        // A materialized view and `TRUNCATE` keep the wording of the other wrong kinds.
        const words =
          code === "WrongObjectKind" ? error.diagnostics[0]!.message : `${verb}: ${reason}`;
        assert.deepEqual(
          error.diagnostics.map((item) => [item.code, item.message]),
          [[code, words]],
        );
      }),
    );
  }

  native("PostgreSQL runs the view writes the replay accepts", () =>
    server.withDatabase(async (client) => {
      await client.query(viewStructure);
      for (const sql of acceptedViewWrites) {
        await client.query(sql);
        await Effect.runPromise(replay(sql));
      }
    }),
  );
};
