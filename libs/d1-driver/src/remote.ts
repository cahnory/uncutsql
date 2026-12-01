// The remote transport (ADR 0016 Decision 4): the D1 REST API's `/query` endpoint with a
// `{ batch: [{ sql, params }] }` body (D1-6), through the global `fetch`, authenticated by the token
// in `CLOUDFLARE_API_TOKEN`. The token is never part of a target or of a message.
import { Effect } from "effect";

import { D1ExecutionError, describeCause } from "./error.ts";
import type { D1RemoteTarget } from "./target.ts";
import type { D1Statement, D1StatementResult, D1Transport } from "./transport.ts";

export const tokenVariable = "CLOUDFLARE_API_TOKEN";
export const apiBase = "https://api.cloudflare.com/client/v4";
export const missingToken = `Set ${tokenVariable} to a Cloudflare API token with the D1 Write permission to use d1:// targets`;
/** How long the transport waits for an answer. D1 itself stops a request after 30 seconds (D1-7). */
export const defaultTimeoutMs = 90_000;
/** Part of every message of a request that may have reached D1 without an answer. */
export const unknownOutcome = "its outcome is unknown";

/** The part of `fetch` the transport uses; the global `fetch` satisfies it. */
export type RemoteFetch = (
  url: string,
  init: {
    readonly body: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly method: "POST";
    readonly signal: AbortSignal;
  },
) => Promise<{ readonly status: number; text(): Promise<string> }>;

export interface RemoteOptions {
  /** Defaults to `process.env`, read when the target is opened. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to the global `fetch`. */
  readonly fetch?: RemoteFetch;
  readonly timeoutMs?: number;
}

interface ApiBody {
  readonly errors?: readonly { readonly code?: unknown; readonly message?: unknown }[];
  readonly result?: unknown;
  readonly success?: unknown;
}

/** The `/query` URL of a remote target. */
export const queryUrl = (target: D1RemoteTarget): string =>
  `${apiBase}/accounts/${encodeURIComponent(target.accountId)}/d1/database/${encodeURIComponent(target.databaseId)}/query`;

const parseBody = (text: string): ApiBody | undefined => {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" ? (value as ApiBody) : undefined;
  } catch {
    return undefined;
  }
};

const apiMessages = (body: ApiBody | undefined): string =>
  (Array.isArray(body?.errors) ? body.errors : [])
    .filter((error) => typeof error?.message === "string" && error.message !== "")
    .map((error) =>
      typeof error.code === "number" ? `${String(error.message)} (${error.code})` : error.message,
    )
    .join("; ");

const decodeResults = (
  body: ApiBody | undefined,
  count: number,
): readonly D1StatementResult[] | string => {
  const result = body?.result;
  if (body?.success !== true || !Array.isArray(result) || result.length !== count) {
    return `The D1 REST API returned an unexpected response (expected ${count} statement results)`;
  }
  const results: D1StatementResult[] = [];
  for (const item of result as readonly unknown[]) {
    const entry = item as {
      error?: unknown;
      meta?: { changes?: unknown };
      results?: unknown;
      success?: unknown;
    } | null;
    if (entry === null || typeof entry !== "object") {
      return "The D1 REST API returned an unexpected statement result";
    }
    if (entry.success === false) {
      return `D1 refused the request: ${typeof entry.error === "string" ? entry.error : "a statement failed"}`;
    }
    const rows = entry.results ?? [];
    if (!Array.isArray(rows)) {
      return "The D1 REST API returned an unexpected statement result";
    }
    results.push({
      changes: typeof entry.meta?.changes === "number" ? entry.meta.changes : 0,
      rows: rows as D1StatementResult["rows"],
    });
  }
  return results;
};

/** The failure of a request that got an HTTP status other than 2xx, with its remedy. */
const statusFailure = (
  target: D1RemoteTarget,
  status: number,
  body: ApiBody | undefined,
): string => {
  const messages = apiMessages(body);
  const detail = `HTTP ${status}${messages ? `: ${messages}` : ""}`;
  if (status === 401 || status === 403) {
    return `Cloudflare refused the API token in ${tokenVariable} (${detail}). Use a token with the D1 Write permission on account ${target.accountId}.`;
  }
  if (status === 404) {
    return `D1 database ${target.databaseId} was not found in account ${target.accountId} (${detail}). Check the d1://<account_id>/<database_id> target.`;
  }
  if (status === 413) {
    return `The request is too big for the D1 REST API (${detail}).`;
  }
  if (status === 429) {
    return `Cloudflare's API rate limit was reached (${detail}). Wait, then run the command again.`;
  }
  if (status >= 500 && !messages) {
    return `The D1 REST API failed (HTTP ${status}), so ${unknownOutcome}`;
  }
  return `D1 refused the request (${detail})`;
};

const send = async (
  target: D1RemoteTarget,
  token: string,
  fetch: RemoteFetch,
  timeoutMs: number,
  statements: readonly D1Statement[],
): Promise<readonly D1StatementResult[] | string> => {
  const body = JSON.stringify({
    batch: statements.map((statement) =>
      typeof statement === "string"
        ? { sql: statement }
        : { params: statement.params, sql: statement.sql },
    ),
  });
  const noAnswer = (cause: unknown) => {
    const name = (cause as { name?: unknown } | null)?.name;
    return name === "TimeoutError" || name === "AbortError"
      ? `D1 sent no answer within ${timeoutMs / 1000} seconds, so ${unknownOutcome}`
      : `The D1 REST API could not be reached (${describeCause(cause)}), so ${unknownOutcome}`;
  };
  let status: number;
  let text: string;
  try {
    const response = await fetch(queryUrl(target), {
      body,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = response.status;
    text = await response.text();
  } catch (cause) {
    return noAnswer(cause);
  }
  const parsed = parseBody(text);
  if (status < 200 || status > 299) {
    return statusFailure(target, status, parsed);
  }
  if (parsed?.success === false) {
    return `D1 refused the request: ${apiMessages(parsed) || "no message"}`;
  }
  return decodeResults(parsed, statements.length);
};

/**
 * The transport of a `d1://` target. It fails with a remedy when `CLOUDFLARE_API_TOKEN` is unset,
 * and removes the token from every message it builds.
 */
export const remoteTransport = (
  target: D1RemoteTarget,
  options: RemoteOptions = {},
): Effect.Effect<D1Transport, D1ExecutionError> =>
  Effect.suspend(() => {
    const token = (options.env ?? process.env)[tokenVariable]?.trim() ?? "";
    if (token === "") {
      return Effect.fail(new D1ExecutionError({ message: missingToken }));
    }
    const fetch: RemoteFetch = options.fetch ?? globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    const scrub = (message: string) => message.split(token).join(`[${tokenVariable}]`);
    return Effect.succeed<D1Transport>({
      batch: (statements) =>
        statements.length
          ? Effect.flatMap(
              Effect.promise(() =>
                send(target, token, fetch, timeoutMs, statements).catch((cause: unknown) =>
                  describeCause(cause),
                ),
              ),
              (result) =>
                typeof result === "string"
                  ? Effect.fail(new D1ExecutionError({ message: scrub(result) }))
                  : Effect.succeed(result),
            )
          : Effect.succeed([]),
      close: () => Effect.void,
    });
  });
