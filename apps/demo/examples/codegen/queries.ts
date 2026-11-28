import type { Kysely } from "kysely";

import type { AccountsId, DB } from "./generated/database.js";

export const createAccount = (db: Kysely<DB>, email: string) =>
  db.insertInto("accounts").values({ email }).returning("id");

export const createOrder = (db: Kysely<DB>, customer: AccountsId) =>
  db.insertInto("orders").values({ customer_id: customer }).returningAll();
