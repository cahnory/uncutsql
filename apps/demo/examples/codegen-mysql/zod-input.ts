import assert from "node:assert/strict";

import { Accounts, Orders } from "./generated/schemas.ts";

// ADR 0065 Decision 9: the generated schemas enforce the declared type limits without a database.
assert.equal(Accounts.insert.safeParse({ email: "😀".repeat(320) }).success, true);
const tooLong = Accounts.insert.safeParse({ email: "😀".repeat(321) });
assert.equal(tooLong.success, false);
assert.equal(tooLong.error?.issues[0]?.code, "too_big");
assert.equal(Accounts.update.safeParse({ public_id: "😀".repeat(36) }).success, true);
assert.equal(Accounts.update.safeParse({ public_id: "😀".repeat(37) }).success, false);
assert.equal(Accounts.update.safeParse({ initial: "" }).success, true);
assert.equal(Accounts.update.safeParse({ initial: "x" }).success, false);
assert.equal(Orders.update.safeParse({ code: "" }).success, true);
assert.equal(Orders.update.safeParse({ code: "x" }).success, false);

const validOrder = { customer_id: 1, score: 1.5, total: "9999999999.99" };
assert.equal(Orders.insert.safeParse(validOrder).success, true);
assert.equal(Orders.insert.safeParse({ ...validOrder, customer_id: 4_294_967_295 }).success, true);
assert.equal(Orders.insert.safeParse({ ...validOrder, customer_id: -1 }).success, false);
assert.equal(Orders.insert.safeParse({ ...validOrder, customer_id: 4_294_967_296 }).success, false);
assert.equal(Orders.insert.safeParse({ ...validOrder, customer_id: 1.5 }).success, false);
assert.equal(Orders.insert.safeParse({ ...validOrder, total: "10000000000.00" }).success, false);
assert.equal(Orders.insert.safeParse({ ...validOrder, total: "9.999" }).success, false);
for (const score of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
  assert.equal(Orders.insert.safeParse({ ...validOrder, score }).success, false);
  assert.equal(Orders.update.safeParse({ score }).success, false);
}
