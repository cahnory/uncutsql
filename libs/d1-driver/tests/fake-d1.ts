// A recorded fake of the D1 REST API's `/query` endpoint: it records each request, checks the
// bearer token, and runs a `{ batch }` body as one transaction on an in-memory `node:sqlite`
// database per database id (foreign keys on, as on D1), answering in the API's response shape.
import { DatabaseSync } from "node:sqlite";

import type { RemoteFetch } from "../src/remote.ts";

export interface RecordedRequest {
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string>>;
  readonly method: string;
  readonly url: string;
}

export const respond = (status: number, body: unknown) =>
  Promise.resolve({ status, text: () => Promise.resolve(JSON.stringify(body)) });

const apiError = (status: number, code: number, message: string) =>
  respond(status, { errors: [{ code, message }], messages: [], result: null, success: false });

const route = /\/client\/v4\/accounts\/([^/]+)\/d1\/database\/([^/]+)\/query$/;

export const fakeD1 = (token: string) => {
  const databases = new Map<string, DatabaseSync>();
  const requests: RecordedRequest[] = [];
  const fetch: RemoteFetch = async (url, init) => {
    const body: unknown = JSON.parse(init.body);
    requests.push({ body, headers: init.headers, method: init.method, url });
    if (init.headers.authorization !== `Bearer ${token}`) {
      return apiError(403, 10000, "Authentication error");
    }
    const match = route.exec(url);
    if (!match) {
      return apiError(404, 7003, "Could not route to the requested path");
    }
    const id = decodeURIComponent(match[2]!);
    let database = databases.get(id);
    if (!database) {
      database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
      databases.set(id, database);
    }
    const statements = (body as { batch: { params?: unknown[]; sql: string }[] }).batch;
    database.exec("BEGIN");
    try {
      const result = statements.map(({ params, sql }) => {
        const rows = database.prepare(sql).all(...((params ?? []) as never[]));
        const changes = database.prepare("SELECT changes() AS changes").get()!.changes;
        return { meta: { changes }, results: rows, success: true };
      });
      database.exec("COMMIT");
      return respond(200, { errors: [], messages: [], result, success: true });
    } catch (cause) {
      database.exec("ROLLBACK");
      return apiError(400, 7500, `${(cause as Error).message}: SQLITE_ERROR`);
    }
  };
  return { databases, fetch, requests };
};
