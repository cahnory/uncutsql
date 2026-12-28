// Checks of statements that reach the whole cluster (tablespaces, databases, ALTER SYSTEM): they
// run on the embedded cluster only, outside a transaction block, with in-place tablespaces.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";
import pg from "pg";

import { dialect } from "../../src/index.ts";
import type { Client, Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

export const clusterChecks =
  (native: Native, server: NativeServer, reason: string) =>
  (name: string, body: (client: Client) => Promise<void>): void =>
    native(name, async (t) => {
      if (server.config.kind !== "embedded") {
        t.skip(`${reason}: the embedded server only`);
        return;
      }
      await server.withDatabase(async (client) => {
        await client.query("SET allow_in_place_tablespaces = on");
        await body(client);
      });
    });

export const replay = (statements: readonly string[]) =>
  Effect.flatMap(dialect.parse(statements.join("; ")), (ast) =>
    dialect.toDatabaseSchema(ast, "after"),
  );

/** The code and message of replay's one diagnostic, `undefined` when it accepts. */
export const diagnosed = async (statements: readonly string[]) => {
  const result = await Effect.runPromise(Effect.result(replay(statements)));
  if (Result.isSuccess(result)) {
    return undefined;
  }
  const { diagnostics } = result.failure as unknown as {
    diagnostics: readonly { code: string; message: string }[];
  };
  assert.equal(diagnostics.length, 1, `${statements.at(-1)}: ${JSON.stringify(diagnostics)}`);
  return diagnostics[0]!;
};

export const serverError = async (
  client: Client,
  sql: string,
): Promise<pg.DatabaseError | undefined> => {
  const error = await client.query(sql).then(
    () => undefined,
    (failure: unknown) => failure,
  );
  if (error !== undefined) {
    assert.ok(error instanceof pg.DatabaseError, sql);
  }
  return error as pg.DatabaseError | undefined;
};

/** A statement that replay refuses with `code` and PostgreSQL with `sqlstate` and the same message. */
export type Refusal = readonly [sql: string, code: string, sqlstate: string];

/** Runs each refused statement on the server, and replays it after `setup`. */
export const sameRefusals = async (
  client: Client,
  setup: readonly string[],
  refusals: readonly Refusal[],
): Promise<void> => {
  for (const [sql, code, sqlstate] of refusals) {
    const error = await serverError(client, sql);
    const found = await diagnosed([...setup, sql]);
    assert.equal(error?.code, sqlstate, `${sql}: ${error?.message}`);
    assert.equal(found?.code, code, `${sql}: ${found?.message}`);
    assert.ok(found.message.endsWith(`: ${error.message}`), `${found.message}: ${error.message}`);
  }
};
