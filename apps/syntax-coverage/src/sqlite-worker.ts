// The SQLite half of a report run, in a worker thread of `report.ts`: it posts one message, the
// failures of the node:sqlite check or else the text of sqlite.md.
import { parentPort, workerData } from "node:worker_threads";

import { sqliteCatalog } from "../catalogs/sqlite/index.ts";
import { analyzeCatalog } from "./analyze.ts";
import { renderReport } from "./render.ts";
import { sqliteFailures } from "./sqlite-native.ts";

export interface SqliteWorkerData {
  readonly command: string;
  readonly nativeSentence: string;
}

export type SqliteWorkerMessage =
  | { readonly failures: readonly string[] }
  | { readonly text: string };

const { command, nativeSentence } = workerData as SqliteWorkerData;

const run = (): SqliteWorkerMessage => {
  const failures = sqliteFailures(sqliteCatalog);
  return failures.length > 0
    ? { failures }
    : {
        text: renderReport(sqliteCatalog, analyzeCatalog(sqliteCatalog), nativeSentence, command),
      };
};

parentPort?.postMessage(run());
