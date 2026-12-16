// Writes through views (ADR 0054 Decision 5.2): the replay refuses what PostgreSQL refuses, in its
// words, and accepts what it runs. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { DataFlow, SchemaDiffError } from "@uncutsql/core";

import { dialect, grammar } from "../../src/index.ts";
import {
  acceptedViewWrites,
  checkedInserts,
  defaultedInserts,
  refusedViewWrites,
  viewRowStructure,
  viewStructure,
  viewWriteOf,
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

  // ADR 0061 Decision 4.3: the row PostgreSQL stores holds each known value the flow assigns.
  native("an insert through a view stores the view defaults its flow assigns", () =>
    server.withDatabase(async (client) => {
      await client.query(viewRowStructure);
      for (const [sql, id] of defaultedInserts) {
        await client.query(sql);
        const { rows } = await client.query("SELECT * FROM t WHERE id = $1", [id]);
        assert.equal(rows.length, 1, sql);
        const flows = Effect.runSync(
          Effect.flatMap(dialect.parse(`${viewRowStructure}\n${sql};`), (ast) =>
            dialect.toDataFlow!(ast),
          ),
        );
        const flow = flows.at(-1) as DataFlow;
        const known = flow.assignments.flatMap(({ column, value }) =>
          value._tag === "Literal" ? [[column, String(value.value)]] : [],
        );
        // Every column but the inserted `id` is filled by a default the flow knows.
        assert.deepEqual(
          known
            .map(([column]) => column)
            .filter((column) => column !== "id")
            .toSorted(),
          ["a", "b", "c"],
          sql,
        );
        for (const [column, value] of known) {
          assert.equal(String(rows[0][column!]), value, `${sql}: ${column}`);
        }
      }
    }),
  );

  // ADR 0061 Decision 4.2: PostgreSQL stores the row exactly when every recorded condition holds.
  native("a write through a check-option view aborts exactly when a recorded check fails", () =>
    server.withDatabase(async (client) => {
      await client.query(viewRowStructure);
      for (const [view, id, a] of checkedInserts) {
        const sql = `INSERT INTO ${view} VALUES (${id}, ${a})`;
        const write = viewWriteOf(viewRowStructure, sql);
        assert.equal(write?._tag, "Table", sql);
        const { checks } = write as Extract<typeof write, { _tag: "Table" }>;
        const holds = [];
        for (const { alias, columnAliases, condition } of checks) {
          const printed = Effect.runSync(grammar.expression.encode(condition));
          const { rows } = await client.query(
            `SELECT coalesce(${printed}, false) AS ok FROM (VALUES (${id}, ${a})) AS ${alias} (${columnAliases.join(", ")})`,
          );
          holds.push(rows[0].ok as boolean);
        }
        const outcome = await client.query(sql).then(
          () => "stored",
          (error: { code?: string; message: string }) => {
            assert.equal(error.code, "44000", `${sql}: ${error.message}`);
            // PostgreSQL names the view whose check failed: one the resolution records.
            const named = /for view "([^"]+)"/.exec(error.message)?.[1];
            assert.ok(
              checks.some((check) => check.view.name === named),
              `${sql}: ${named}`,
            );
            return "aborted";
          },
        );
        assert.equal(outcome, holds.every(Boolean) ? "stored" : "aborted", sql);
        const flow = Effect.runSync(
          Effect.flatMap(dialect.parse(`${viewRowStructure}\n${sql};`), (ast) =>
            dialect.toDataFlow!(ast),
          ),
        ).at(-1) as DataFlow;
        assert.equal(flow.mayAbort, true, sql);
      }
    }),
  );
};
