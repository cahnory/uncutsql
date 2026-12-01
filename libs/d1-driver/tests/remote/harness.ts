// The opt-in remote D1 checks (ADR 0016 Decision 6): they run only when UNCUTSQL_D1_REMOTE names a
// disposable d1:// database and CLOUDFLARE_API_TOKEN holds a token with D1 Write.
import { Effect } from "effect";

import type { D1ExecutionError } from "../../src/error.ts";
import { remoteTransport } from "../../src/remote.ts";
import { parseTarget } from "../../src/target.ts";
import type { D1Statement, D1StatementResult, D1Transport } from "../../src/transport.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** `false` when both variables are set, otherwise the reason the remote checks are skipped. */
export const remoteSkip = (env: Env): string | false =>
  env.UNCUTSQL_D1_REMOTE && env.CLOUDFLARE_API_TOKEN
    ? false
    : "set UNCUTSQL_D1_REMOTE=d1://<account_id>/<database_id> and CLOUDFLARE_API_TOKEN to run the remote D1 checks against a disposable database";

export const skip = remoteSkip(process.env);

/** The remote target, as written in UNCUTSQL_D1_REMOTE. */
export const remoteTarget = (): string => process.env.UNCUTSQL_D1_REMOTE ?? "";

/** The transport to the remote target. */
export const openRemote = (): Promise<D1Transport> =>
  Effect.runPromise(
    Effect.flatMap(parseTarget(remoteTarget()), (target) =>
      target.kind === "remote"
        ? remoteTransport(target)
        : Effect.die(
            new Error("UNCUTSQL_D1_REMOTE must be a d1://<account_id>/<database_id> target"),
          ),
    ),
  );

/** Runs one batch; a failure resolves to its message. */
export const send = (
  transport: D1Transport,
  statements: readonly D1Statement[],
): Promise<readonly D1StatementResult[] | string> =>
  Effect.runPromise(
    Effect.catch(transport.batch(statements), (error: D1ExecutionError) =>
      Effect.succeed<readonly D1StatementResult[] | string>(error.message),
    ),
  );

/**
 * Empties the database: every view and table of `main` other than `sqlite_…` and `_cf_…` names
 * (D1-11), in one batch with deferred foreign keys.
 */
export const reset = async (transport: D1Transport): Promise<void> => {
  const objects = await send(transport, [
    String.raw`SELECT type, name FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\_%' ESCAPE '\' AND name NOT LIKE '\_cf\_%' ESCAPE '\'`,
  ]);
  if (typeof objects === "string") {
    throw new Error(objects);
  }
  const rows = objects[0]!.rows;
  if (!rows.length) {
    return;
  }
  const quote = (name: unknown) => `"${String(name).replaceAll('"', '""')}"`;
  const result = await send(transport, [
    "PRAGMA defer_foreign_keys = ON",
    ...rows.filter((row) => row.type === "view").map((row) => `DROP VIEW ${quote(row.name)}`),
    ...rows.filter((row) => row.type === "table").map((row) => `DROP TABLE ${quote(row.name)}`),
  ]);
  if (typeof result === "string") {
    throw new Error(`Could not empty the remote database: ${result}`);
  }
};
