// Local D1 harness (ADR 0016 Decision 6): Miniflare in-process, a fresh in-memory D1 per check.
// `UNCUTSQL_D1=off` skips the checks with its reason; any other start failure fails the run with a
// remedy.
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { test } from "node:test";

import { Effect } from "effect";

import { openMiniflare } from "../../src/transport.ts";
import type { D1Binding, D1BindingResult } from "../../src/transport.ts";

/** The pinned Miniflare (ADR 0016 Decision 6); it brings workerd 1.20260730.1. */
export const pinnedMiniflare = "4.20260730.0";

/** The members of Miniflare's `D1Database` binding the probes use. */
export interface ProbeDatabase extends D1Binding {
  exec(sql: string): Promise<unknown>;
  prepare(sql: string): ProbeStatement;
}

export interface ProbeStatement {
  all(): Promise<D1BindingResult>;
  bind(...values: unknown[]): ProbeStatement;
  run(): Promise<D1BindingResult>;
}

export const skip: string | false =
  process.env.UNCUTSQL_D1 === "off" ? "UNCUTSQL_D1=off: local D1 checks skipped" : false;

const remedy =
  "Run pnpm install (miniflare 4.20260730.0 and its workerd platform package), or set " +
  "UNCUTSQL_D1=off to skip the local D1 checks";

/** What the runtime (workerd) wrote to its standard streams so far. */
export interface RuntimeOutput {
  readonly text: () => string;
}

/**
 * Runs `body` against a fresh in-memory D1 database, then disposes of its Miniflare. The runtime's
 * output is captured rather than printed: `INSERT OR ROLLBACK` makes it log errors (D1-10).
 */
export const withDatabase = async <T>(
  body: (db: ProbeDatabase, output: RuntimeOutput) => Promise<T>,
  database: { databaseId?: string; persist?: string | false } = {},
): Promise<T> => {
  let text = "";
  const capture = (stream: Readable) => stream.on("data", (chunk) => (text += String(chunk)));
  const exit = await Effect.runPromiseExit(
    openMiniflare(
      { databaseId: database.databaseId ?? randomUUID(), persist: database.persist ?? false },
      undefined,
      {
        handleRuntimeStdio: (stdout: Readable, stderr: Readable) => {
          capture(stdout);
          capture(stderr);
        },
      },
    ),
  );
  if (exit._tag === "Failure") {
    throw new Error(`Local D1 could not start (${String(exit.cause)}). ${remedy}`);
  }
  try {
    return await body(exit.value.binding as ProbeDatabase, { text: () => text });
  } finally {
    await exit.value.dispose();
  }
};

/** A check against a fresh local D1, skipped with its reason under `UNCUTSQL_D1=off`. */
export const local = (
  name: string,
  body: (db: ProbeDatabase, output: RuntimeOutput) => Promise<void>,
): void => {
  test(name, { skip }, () => withDatabase(body));
};

/** The message of a rejected D1 call, with its cause's message when it has one. */
export const failureOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    const cause = (error as { cause?: unknown }).cause;
    const message = error instanceof Error ? error.message : String(error);
    return cause instanceof Error && !message.includes(cause.message)
      ? `${message} (${cause.message})`
      : message;
  }
  throw new Error("expected the D1 call to fail");
};

/** Runs `statements` as one batch. */
export const batch = (db: ProbeDatabase, statements: readonly string[]) =>
  db.batch(statements.map((sql) => db.prepare(sql)));

/** The rows of one query. */
export const rows = async (db: ProbeDatabase, sql: string) =>
  (await db.prepare(sql).all()).results ?? [];
