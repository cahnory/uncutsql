import assert from "node:assert/strict";

import { Accounts, Orders } from "./generated/schemas.ts";

// The insert schemas refuse values the declared column types cannot hold. No database is needed.
const domain = "@example.org";
const longest = "x".repeat(320 - domain.length) + domain;
assert.equal(Accounts.insert.safeParse({ email: longest }).success, true);
const tooLong = Accounts.insert.safeParse({ email: "x" + longest });
assert.equal(tooLong.error?.issues[0]?.code, "too_big");

// `total` is numeric(12, 2): PostgreSQL would round a third fractional digit away.
assert.equal(Orders.insert.safeParse({ customer_id: 1, total: "9.99" }).success, true);
const tooPrecise = Orders.insert.safeParse({ customer_id: 1, total: "9.999" });
assert.deepEqual(tooPrecise.error?.issues[0]?.path, ["total"]);
