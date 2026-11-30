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
