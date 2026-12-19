import assert from "node:assert/strict";

import { Effect, Schema } from "effect";
import { SqlModel } from "effect/sql";

import { Accounts, Orders } from "./generated/models.ts";
import type { AccountsId } from "./generated/models.ts";

// Type-only usage: provide a MySQL SqlClient layer to run these effects.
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
    const active: number = account.active;
    const order = yield* orders.insert({ customer_id: customer, total });
    const placedOn: Date = order.placed_on;
    return { active, createdAt, order, placedOn };
  });

export const rejectsComputedWrites =
  !Schema.is(Accounts.update)({ display_name: "computed" }) &&
  !Schema.is(Accounts.insert)({ display_name: "computed", email: "a@example.org" });

// ADR 0065 Decision 9: the generated schemas enforce the declared type limits without a database.
assert.equal(Schema.is(Accounts.insert)({ email: "😀".repeat(320) }), true);
assert.equal(Schema.is(Accounts.insert)({ email: "😀".repeat(321) }), false);
assert.equal(Schema.is(Accounts.update)({ public_id: "😀".repeat(36) }), true);
assert.equal(Schema.is(Accounts.update)({ public_id: "😀".repeat(37) }), false);
assert.equal(Schema.is(Accounts.update)({ initial: "" }), true);
assert.equal(Schema.is(Accounts.update)({ initial: "x" }), false);
assert.equal(Schema.is(Orders.update)({ code: "" }), true);
assert.equal(Schema.is(Orders.update)({ code: "x" }), false);

const validOrder = { customer_id: 1, score: 1.5, total: "9999999999.99" };
assert.equal(Schema.is(Orders.insert)(validOrder), true);
assert.equal(Schema.is(Orders.insert)({ ...validOrder, customer_id: 4_294_967_295 }), true);
assert.equal(Schema.is(Orders.insert)({ ...validOrder, customer_id: -1 }), false);
assert.equal(Schema.is(Orders.insert)({ ...validOrder, customer_id: 4_294_967_296 }), false);
assert.equal(Schema.is(Orders.insert)({ ...validOrder, customer_id: 1.5 }), false);
assert.equal(Schema.is(Orders.insert)({ ...validOrder, total: "10000000000.00" }), false);
assert.equal(Schema.is(Orders.insert)({ ...validOrder, total: "9.999" }), false);
for (const score of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
  assert.equal(Schema.is(Orders.insert)({ ...validOrder, score }), false);
  assert.equal(Schema.is(Orders.update)({ score }), false);
}
