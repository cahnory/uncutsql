import type { Kysely } from "kysely";

import type { AccountsId, DB } from "./generated/database.js";

// MySQL has no RETURNING: read `insertId` from the insert result instead.
export const createAccount = (db: Kysely<DB>, email: string) =>
  db.insertInto("accounts").values({ email });

export const createOrder = (db: Kysely<DB>, customer: AccountsId, total: string) =>
  db.insertInto("orders").values({ customer_id: customer, total });

export const ordersPlacedSince = (db: Kysely<DB>, since: Date) =>
  db
    .selectFrom("orders")
    .innerJoin("accounts", "accounts.id", "orders.customer_id")
    .select(["orders.id", "orders.total", "orders.placed_on", "accounts.email", "accounts.plan"])
    .where("orders.placed_on", ">=", since)
    .where("accounts.active", "=", 1);
