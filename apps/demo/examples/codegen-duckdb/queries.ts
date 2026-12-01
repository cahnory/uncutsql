import type { Kysely } from "kysely";

import type { AccountsId, DB, OrdersId } from "./generated/database.js";

// DuckDB has no AUTO_INCREMENT on these keys: the application supplies `id`.
export const createAccount = (db: Kysely<DB>, id: AccountsId, email: string) =>
  db.insertInto("accounts").values({
    address: { city: "Lyon", street: "1 rue de la Paix", zip: "69001" },
    email,
    id,
    tags: ["new"],
  });

export const createOrder = (db: Kysely<DB>, id: OrdersId, customer: AccountsId, total: number) =>
  db.insertInto("orders").values({
    customer_id: customer,
    id,
    quantities: [{ key: "apples", value: 3 }],
    total,
  });

export const ordersPlacedSince = (db: Kysely<DB>, since: Date) =>
  db
    .selectFrom("orders")
    .innerJoin("accounts", "accounts.id", "orders.customer_id")
    .select([
      "orders.id",
      "orders.total",
      "orders.placed_on",
      "orders.quantities",
      "accounts.email",
      "accounts.tags",
      "accounts.address",
    ])
    .where("orders.placed_on", ">=", since)
    .where("accounts.plan", "=", "pro");
