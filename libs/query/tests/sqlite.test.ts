import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { sqliteExecutor } from "../src/index.ts";
import { graphOf, sqliteSql } from "./fixtures.ts";
import { locks } from "./locks.ts";
import { portability, portabilitySeed, portabilitySql } from "./portability.ts";
import { promises } from "./promises.ts";
import { scenario, seedSql } from "./scenarios.ts";
import { transactions } from "./transactions.ts";

test("reads and writes the graph on SQLite", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  await scenario(sqliteExecutor(database), graphOf("sqlite", sqliteSql));
});

test("gives the results PostgreSQL gives (SQLite)", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(portabilitySql.sqlite);
  database.exec(portabilitySeed);
  await portability(sqliteExecutor(database), graphOf("sqlite", portabilitySql.sqlite));
});

test("runs transactions on SQLite", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  await transactions(sqliteExecutor(database), graphOf("sqlite", sqliteSql));
});

test("runs and transactions as Promises on SQLite", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  await promises(sqliteExecutor(database), graphOf("sqlite", sqliteSql));
});

test("locks on SQLite: the database's write lock, between two connections", async () => {
  const directory = mkdtempSync(join(tmpdir(), "graph-locks-"));
  const path = join(directory, "locks.db");
  const setup = new DatabaseSync(path);
  setup.exec(sqliteSql);
  setup.exec(seedSql);
  setup.close();
  // `b` would wait two seconds for the lock: onLocked "fail" must not.
  const a = new DatabaseSync(path, { timeout: 2000 });
  const b = new DatabaseSync(path, { timeout: 2000 });
  try {
    await locks(sqliteExecutor(a), sqliteExecutor(b), graphOf("sqlite", sqliteSql));
  } finally {
    a.close();
    b.close();
    rmSync(directory, { force: true, recursive: true });
  }
});
