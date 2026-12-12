// `DROP INDEX` and `DROP TABLE` lists and `IF EXISTS` (ADR 0056 Decisions 7.2 and 9.3): the replay
// refuses and skips what PostgreSQL does. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const setup = `CREATE TABLE t (a integer, b integer);
CREATE INDEX i ON t (a);
CREATE INDEX j ON t (b);
CREATE VIEW v AS SELECT a FROM t;`;

const replay = (sql: string) =>
  Effect.flatMap(dialect.parse(`${setup}\n${sql}`), (ast) =>
    dialect.toDatabaseSchema(ast, "after"),
  );

export const dropsTests = (native: Native, server: NativeServer): void => {
  native("DROP INDEX CONCURRENTLY of a list is refused by PostgreSQL and the replay alike", () =>
    server.withDatabase(async (client) => {
      await client.query(setup);
      const refusal = (await client.query("DROP INDEX CONCURRENTLY IF EXISTS i, j").then(
        () => assert.fail("the list was accepted"),
        (error: unknown) => error,
      )) as { code: string; message: string };
      assert.equal(refusal.code, "0A000");
      const error = (await Effect.runPromise(
        Effect.flip(replay("DROP INDEX CONCURRENTLY IF EXISTS i, j;")),
      )) as SchemaDiffError;
      assert.deepEqual(
        error.diagnostics.map((item) => [item.code, item.message]),
        [["IncompatibleChange", `DROP INDEX public.i, public.j: ${refusal.message}`]],
      );
    }),
  );

  native("IF EXISTS skips missing names, and another kind of relation still refuses", () =>
    server.withDatabase(async (client) => {
      await client.query(setup);
      await assert.rejects(client.query("DROP INDEX IF EXISTS nope, i, v"), { code: "42809" });
      await assert.rejects(client.query("DROP TABLE IF EXISTS nope, v"), { code: "42809" });
      assert.deepEqual(
        await values(client, "SELECT indexname FROM pg_indexes WHERE tablename = 't' ORDER BY 1"),
        [["i"], ["j"]],
      );
      await client.query("DROP INDEX IF EXISTS nope, i; DROP TABLE IF EXISTS nope, t CASCADE");
      for (const sql of ["DROP INDEX IF EXISTS nope, i, v;", "DROP TABLE IF EXISTS nope, v;"]) {
        const error = (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.code),
          ["WrongObjectKind"],
        );
      }
    }),
  );
};
