import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect, Schema } from "effect";
import { SqlClient, SqlModel } from "effect/sql";

import type { AccountsId } from "./generated/database.js";
import { Accounts } from "./generated/models.ts";

const program = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(readFileSync(new URL("./schema/accounts.uncut.sql", import.meta.url), "utf8"));
  const accounts = yield* SqlModel.makeRepository(Accounts, {
    idColumn: "id",
    spanPrefix: "accounts",
    tableName: "accounts",
  });
  const account = yield* accounts.insert({ email: "FIRST@example.org" });
  assert.ok(account instanceof Accounts);
  assert.equal(account.display_name, "first@example.org");
  const id: AccountsId = account.id;
  const updated = yield* accounts.update({ email: "next@example.org", id });
  assert.equal(updated.display_name, "next@example.org");
  assert.equal((yield* accounts.findById(id)).email, updated.email);
  assert.equal(Schema.is(Accounts.insert)({}), false);
  assert.equal(Schema.is(Accounts.update)({ display_name: "computed" }), false);
  yield* accounts.delete(id);
});

await Effect.runPromise(program.pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))));
