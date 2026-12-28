// Test support: other sessions on a native database, the locks they hold, the progress row and an
// in-place tablespace.
import type { TestContext } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import type { nativeServer } from "@uncutsql/postgresql/native-testing";

import { openClient, parseTarget } from "../src/connection.ts";

export const withLockTimeout = (target: string, timeout: string) =>
  `${target}${target.includes("?") ? "&" : "?"}options=${encodeURIComponent(`-c lock_timeout=${timeout}`)}`;

/** Another connection to the database of `target` for the duration of `use`. */
export const withSession = async (target: string, use: (client: pg.Client) => Promise<void>) => {
  const client = await Effect.runPromise(openClient(Effect.runSync(parseTarget(target))));
  try {
    await use(client);
  } finally {
    await client.end();
  }
};

export const progressRows = async (client: pg.Client) =>
  (
    await client.query(
      `SELECT id, direction, steps_total, steps_done, last_error FROM public."__uncutsql_progress"`,
    )
  ).rows;

/** The pid of the backend running a statement that starts with `prefix` while it waits on a lock. */
export const waitingBackend = async (client: pg.Client, prefix: string): Promise<number> => {
  for (let attempt = 0; attempt < 400; attempt++) {
    const { rows } = await client.query(
      `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'active'
        AND wait_event_type = 'Lock' AND query LIKE $1`,
      [`${prefix}%`],
    );
    if (rows[0] !== undefined) {
      return rows[0].pid as number;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`No backend waits on ${prefix}`);
};

/** Runs `use` while another session holds an open transaction that ran `statement`. */
export const whileHeld = async <A>(
  target: string,
  statement: string,
  use: () => Promise<A>,
): Promise<A> => {
  let result: A | undefined;
  await withSession(target, async (holder) => {
    await holder.query("BEGIN");
    await holder.query(statement);
    try {
      result = await use();
    } finally {
      await holder.query("COMMIT");
    }
  });
  return result!;
};

/**
 * Runs `body` on an empty database of a server that has the tablespace `space`. In place: the server
 * keeps the files in its data directory, so no path is needed.
 */
export const withTablespace = async (
  server: ReturnType<typeof nativeServer>,
  space: string,
  context: TestContext,
  body: (client: pg.Client) => Promise<void>,
): Promise<void> => {
  await server.withDatabase(async (admin) => {
    try {
      await admin.query("SET allow_in_place_tablespaces = on");
      await admin.query(`CREATE TABLESPACE ${space} LOCATION ''`);
    } catch (error) {
      context.skip(`the server refuses an in-place tablespace: ${String(error)}`);
      return;
    }
    try {
      // Its database is dropped before the tablespace.
      await server.withDatabase(body);
    } finally {
      await admin.query(`DROP TABLESPACE ${space}`);
    }
  });
};
