import assert from "node:assert/strict";
import { test } from "node:test";

import { redactUrlMessage, redactUrlTarget } from "@uncutsql/core";

test("redactUrlTarget masks the user-info and query passwords", () => {
  assert.equal(redactUrlTarget("db://app:p@ss/w@host/x"), "db://app:***@host/x");
  assert.equal(
    redactUrlTarget("db://app@host/x?password=s3cret&ssl=true"),
    "db://app@host/x?password=***&ssl=true",
  );
  assert.equal(redactUrlTarget("db://app@host/x?password="), "db://app@host/x?password=");
  assert.equal(redactUrlTarget("db://app@host/x"), "db://app@host/x");
});

test("redactUrlMessage masks raw and decoded passwords, extra secrets and URLs of the schemes", () => {
  const target = "db://app:p%40ss@host/x?password=a+b";
  const message = `connect ${target} failed: p@ss, a b, env-secret; see db://u:other@h, x://u:kept@h.`;
  assert.equal(
    redactUrlMessage(message, { schemes: ["db"], secrets: ["env-secret"], target }),
    "connect db://app:***@host/x?password=*** failed: ***, ***, ***; see db://u:***@h, x://u:kept@h.",
  );
});

test("redactUrlMessage masks a secret that contains another whole", () => {
  assert.equal(
    redactUrlMessage("abc and abcdef", { schemes: [], secrets: ["abc", "abcdef"] }),
    "*** and ***",
  );
});
