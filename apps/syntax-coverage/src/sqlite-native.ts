// Native check of the SQLite catalog: each probe runs on a fresh in-memory database of node:sqlite,
// after its item's setup. Each rejection probe must fail to prepare there.
import { DatabaseSync } from "node:sqlite";

import type { Catalog, Item } from "./catalog.ts";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** `check` on a fresh database after the item's setup: its failure, or the one it throws. */
const onDatabase = (
  item: Item,
  check: (database: DatabaseSync) => string | undefined,
): string | undefined => {
  const database = new DatabaseSync(":memory:");
  try {
    if (item.setup !== undefined) {
      database.exec(item.setup);
    }
    const open = database.isTransaction;
    if (open !== (item.openTransaction === true)) {
      return open
        ? "the setup leaves a transaction open but openTransaction is not set"
        : "openTransaction is set but the setup leaves no transaction open";
    }
    return check(database);
  } catch (error) {
    return message(error);
  } finally {
    database.close();
  }
};

const prepares = (database: DatabaseSync, sql: string): boolean => {
  try {
    database.prepare(sql);
    return true;
  } catch {
    return false;
  }
};

/**
 * The probes the engine refuses and the rejection probes it prepares, each naming its form. Empty
 * when the catalog is right about the engine.
 */
export const sqliteFailures = (catalog: Catalog): string[] => {
  const failures: string[] = [];
  for (const section of catalog.sections) {
    for (const item of section.items) {
      if (item.skipNative !== undefined) {
        continue;
      }
      const report = (failure: string | undefined, sql: string) => {
        if (failure !== undefined) {
          failures.push(`${section.title} / ${item.form}: ${failure} in ${sql.trim()}`);
        }
      };
      for (const probe of item.probes) {
        report(
          onDatabase(item, (database) => {
            database.exec(probe);
            return undefined;
          }),
          probe,
        );
      }
      for (const reject of item.rejects ?? []) {
        report(
          onDatabase(item, (database) =>
            prepares(database, reject) ? "the engine accepts the rejection probe" : undefined,
          ),
          reject,
        );
      }
    }
  }
  return failures;
};
