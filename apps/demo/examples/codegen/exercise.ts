import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { Kysely, SqliteDialect } from "kysely";

import type { AccountsId, DB } from "./generated/database.js";
import { createAccount, createOrder } from "./queries.ts";

// Compile using Kysely, execute the resulting SQL against the native SQLite oracle.
using connection = new DatabaseSync(":memory:");
for (const part of ["accounts", "orders"]) {
  connection.exec(
    readFileSync(new URL("./schema/" + part + ".uncut.sql", import.meta.url), "utf8"),
  );
}
const db = new Kysely<DB>({
  dialect: new SqliteDialect({
    database: async () => {
      throw Error("compile only");
    },
  }),
});
const email = "reader@example.org";
const insert = createAccount(db, email).compile();
assert.deepEqual(insert.parameters, [email]);
const row = connection.prepare(insert.sql).get(email)!;
assert.equal(typeof row.id, "number");
const order = createOrder(db, row.id as AccountsId).compile();
assert.deepEqual(order.parameters, [row.id]);
const saved = connection.prepare(order.sql).get(row.id!)!;
assert.equal(saved.customer_id, row.id);
assert.equal(saved.reviewer_id, null);
assert.equal(typeof saved.created_at, "string");
