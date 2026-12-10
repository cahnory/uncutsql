// Native check of the SQLite catalog: each probe runs on a fresh in-memory database of node:sqlite,
// after its item's setup.
import { DatabaseSync } from "node:sqlite";

import type { Catalog } from "./catalog.ts";

/** The probes the engine refuses, as `<form>: <error> in <probe>`. Empty when all run. */
export const sqliteFailures = (catalog: Catalog): string[] => {
  const failures: string[] = [];
  for (const section of catalog.sections) {
    for (const item of section.items) {
      if (item.skipNative !== undefined) {
        continue;
      }
      for (const probe of item.probes) {
        const database = new DatabaseSync(":memory:");
        try {
          if (item.setup !== undefined) {
            database.exec(item.setup);
          }
          database.exec(probe);
        } catch (error) {
          failures.push(
            `${section.title} / ${item.form}: ${error instanceof Error ? error.message : String(error)} in ${probe.trim()}`,
          );
        } finally {
          database.close();
        }
      }
    }
  }
  return failures;
};
