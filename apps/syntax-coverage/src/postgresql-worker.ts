// One part of the PostgreSQL analysis of a report run, in a worker thread of `report.ts`: it posts
// one message, the results of the sections of its part.
import { parentPort, workerData } from "node:worker_threads";

import { postgresqlCatalog } from "../catalogs/postgresql/index.ts";
import { analyzeCatalog } from "./analyze.ts";
import { splitSections } from "./catalog.ts";

export interface PostgresqlWorkerData {
  /** The index of the part to analyse. */
  readonly part: number;
  /** The number of parts of the split. */
  readonly parts: number;
}

const { part, parts } = workerData as PostgresqlWorkerData;

parentPort?.postMessage(
  analyzeCatalog({
    ...postgresqlCatalog,
    sections: splitSections(postgresqlCatalog.sections, parts)[part]!,
  }),
);
