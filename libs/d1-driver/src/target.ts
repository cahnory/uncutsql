// Target forms of ADR 0016 Decision 4, parsed by the driver itself (ADR 0007 Decision 5 item 2).
import { isAbsolute, resolve } from "node:path";

import { Effect } from "effect";

import { D1ExecutionError } from "./error.ts";

/** A local database: Miniflare's D1, persisted in `persist`, an absolute directory. */
export interface D1LocalTarget {
  readonly databaseId: string;
  readonly kind: "local";
  readonly persist: string;
}

/** A remote database, reached through the D1 REST API with `CLOUDFLARE_API_TOKEN`. */
export interface D1RemoteTarget {
  readonly accountId: string;
  readonly databaseId: string;
  readonly kind: "remote";
}

export type D1Target = D1LocalTarget | D1RemoteTarget;

/** Wrangler's local D1 directory, relative to the directory holding the Wrangler configuration. */
export const defaultPersistDirectory = ".wrangler/state/v3/d1";

/** A D1 target holds no secret: the API token comes from `CLOUDFLARE_API_TOKEN`. */
export const redactTarget = (target: string): string => target;

const forms =
  "expected d1-local://<database_id>[?persist=<directory>] or d1://<account_id>/<database_id>";

const invalid = (target: string, reason: string) =>
  Effect.fail(new D1ExecutionError({ message: `Invalid D1 target ${target}: ${reason}` }));

const segment = /^[^/?#\s]+$/;

const decode = (text: string): string | undefined => {
  try {
    const value = decodeURIComponent(text);
    return segment.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Parses `d1-local://<database_id>[?persist=<directory>]` and `d1://<account_id>/<database_id>`.
 * A relative `persist` directory, and the default `.wrangler/state/v3/d1`, resolve against `cwd`.
 */
export const parseTarget = (
  target: string,
  cwd: string = process.cwd(),
): Effect.Effect<D1Target, D1ExecutionError> =>
  Effect.suspend(() => {
    const local = /^d1-local:\/\/([^?#]*)(?:\?([^#]*))?$/i.exec(target);
    if (local) {
      const databaseId = decode(local[1]!);
      if (databaseId === undefined) {
        return invalid(target, "expected one database_id after d1-local://");
      }
      const query = new URLSearchParams(local[2] ?? "");
      const keys = [...query.keys()];
      const unknown = keys.find((key) => key !== "persist");
      if (unknown !== undefined) {
        return invalid(target, `unknown parameter ${unknown}; only persist is accepted`);
      }
      const persist = query.getAll("persist");
      if (persist.length > 1 || persist[0] === "") {
        return invalid(target, "persist takes one non-empty directory");
      }
      const directory = persist[0] ?? defaultPersistDirectory;
      return Effect.succeed<D1Target>({
        databaseId,
        kind: "local",
        persist: isAbsolute(directory) ? directory : resolve(cwd, directory),
      });
    }
    const remote = /^d1:\/\/([^/?#]*)\/([^/?#]*)$/i.exec(target);
    if (remote) {
      const accountId = decode(remote[1]!);
      const databaseId = decode(remote[2]!);
      return accountId === undefined || databaseId === undefined
        ? invalid(target, "expected d1://<account_id>/<database_id>")
        : Effect.succeed<D1Target>({ accountId, databaseId, kind: "remote" });
    }
    return invalid(target, forms);
  });
