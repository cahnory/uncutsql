import assert from "node:assert/strict";

import { Effect, Schema } from "effect";
import { SqlModel } from "effect/sql";

import { Accounts, Orders } from "./generated/models.ts";
import type { AccountsId } from "./generated/models.ts";

// Type-only usage: provide a PostgreSQL SqlClient layer to run these effects.
export const placeOrder = (email: string, total: string) =>
  Effect.gen(function* () {
    const accounts = yield* SqlModel.makeRepository(Accounts, {
      idColumn: "id",
      spanPrefix: "accounts",
      tableName: "accounts",
    });
    const orders = yield* SqlModel.makeRepository(Orders, {
      idColumn: "id",
      spanPrefix: "orders",
      tableName: "orders",
    });
    const account = yield* accounts.insert({ email });
    const customer: AccountsId = account.id;
    const createdAt: Date = account.created_at;
    const active: boolean = account.active;
    const order = yield* orders.insert({ customer_id: customer, total });
    const placedOn: Date = order.placed_on;
    return { active, createdAt, order, placedOn };
  });

export const rejectsComputedWrites =
  !Schema.is(Accounts.insert)({ email: "a@example.org", id: 1 }) &&
  !Schema.is(Accounts.update)({ display_name: "computed" });

// The insert schemas refuse values the declared column types cannot hold.
assert.equal(Schema.is(Accounts.insert)({ email: "x".repeat(320) }), true);
assert.equal(Schema.is(Accounts.insert)({ email: "x".repeat(321) }), false);
assert.equal(Schema.is(Orders.insert)({ customer_id: 1, total: "9.99" }), true);
assert.equal(Schema.is(Orders.insert)({ customer_id: 1, total: "9.999" }), false);
