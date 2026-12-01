import { Effect, Schema } from "effect";
import { SqlModel } from "effect/sql";

import { Accounts, AccountsId, Orders, OrdersId } from "./generated/models.ts";

// Type-only usage: provide a DuckDB SqlClient layer to run these effects.
export const placeOrder = (email: string, total: number) =>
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
    const account = yield* accounts.insert({
      address: { city: "Lyon", street: "1 rue de la Paix", zip: "69001" },
      email,
      id: AccountsId.make(1),
      tags: ["new"],
    });
    const customer: AccountsId = account.id;
    const createdAt: Date = account.created_at;
    const tags: readonly (string | null)[] = account.tags;
    const order = yield* orders.insert({
      customer_id: customer,
      id: OrdersId.make(1),
      quantities: [{ key: "apples", value: 3 }],
      total,
    });
    const placedOn: Date = order.placed_on;
    const quantities: readonly { readonly key: string; readonly value: number | null }[] =
      order.quantities;
    return { createdAt, order, placedOn, quantities, tags };
  });

export const rejectsComputedWrites =
  !Schema.is(Accounts.update)({ display_name: "computed" }) &&
  !Schema.is(Accounts.insert)({ display_name: "computed", email: "a@example.org", id: 1 });
