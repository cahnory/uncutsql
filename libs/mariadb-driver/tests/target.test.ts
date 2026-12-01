// Target parsing and redaction (ADR 0012 Decision 5): the `mariadb` scheme, MySQL's system
// databases and parameters, and `UNCUTSQL_MARIADB_PASSWORD`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { executor, parseTarget, redactTarget } from "@uncutsql/mariadb-driver";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const flip = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));

test("a mariadb:// target names the host, port, database, socket and TLS", async () => {
  const parsed = await run(
    parseTarget("mariadb://app:s3cret@db.example.com:3307/shop?socket=/tmp/m.sock&ssl=true", {}),
  );
  assert.deepEqual(
    { ...parsed },
    {
      database: "shop",
      host: "db.example.com",
      port: 3307,
      redacted: "mariadb://app:***@db.example.com:3307/shop?socket=/tmp/m.sock&ssl=true",
      socket: "/tmp/m.sock",
      ssl: true,
      user: "app",
    },
  );
  assert.ok(!JSON.stringify(parsed).includes("s3cret"));
  const plain = await run(parseTarget("MariaDB://app@db/Shop%20One", {}));
  assert.deepEqual(
    [plain.database, plain.port, plain.socket, plain.ssl],
    ["Shop One", undefined, undefined, false],
  );
});

test("other schemes, missing parts, unknown parameters and system databases are refused", async () => {
  const cases: readonly (readonly [string, RegExp])[] = [
    ["mysql://app:s3cret@db/shop", /expected mariadb:\/\/user@host\/database$/],
    ["mariadb://db/shop", /expected mariadb:\/\/user@host\/database$/],
    ["mariadb://app@db", /\(the database is required\)$/],
    ["mariadb://app@db/shop?charset=utf8", /unsupported parameter "charset"/],
    ["mariadb://app@db/shop?ssl=true&ssl=true", /the parameter "ssl" is repeated/],
  ];
  for (const [target, expected] of cases) {
    const error = await flip(parseTarget(target, {}));
    assert.match(error.message, expected, target);
    // The refusal does not name MySQL (ADR 0012 Decision 4).
    assert.match(error.message, /^Invalid target "/, target);
    assert.ok(!error.message.includes("MySQL"), target);
    assert.ok(!error.message.includes("s3cret"), target);
  }
  for (const database of ["mysql", "information_schema", "Performance_Schema", "sys"]) {
    const error = await flip(parseTarget(`mariadb://app@db/${database}`, {}));
    assert.match(error.message, new RegExp(`"${database}" is a system database`));
  }
  // `test`, which mariadb-install-db creates, is not a system database (P19).
  assert.equal((await run(parseTarget("mariadb://app@db/test", {}))).database, "test");
});

test("the environment password is UNCUTSQL_MARIADB_PASSWORD and is masked in refusals", async () => {
  const error = await flip(
    parseTarget("mariadb://app@db/hunter2-db?x=1", { UNCUTSQL_MARIADB_PASSWORD: "hunter2" }),
  );
  assert.ok(!error.message.includes("hunter2"), error.message);
  // MySQL's variable is not read: its value is not a secret of this target.
  const other = await flip(
    parseTarget("mariadb://app@db/hunter2-db?x=1", { UNCUTSQL_MYSQL_PASSWORD: "hunter2" }),
  );
  assert.match(other.message, /hunter2-db/);
});

test("redactTarget masks the user-info and query passwords", () => {
  assert.equal(redactTarget("mariadb://app:s3cret@db/shop"), "mariadb://app:***@db/shop");
  assert.equal(redactTarget("mariadb://app:p%40ss@db/shop"), "mariadb://app:***@db/shop");
  assert.equal(
    redactTarget("mariadb://app@db/shop?password=s3cret&ssl=true"),
    "mariadb://app@db/shop?password=***&ssl=true",
  );
  assert.equal(redactTarget("mariadb://app@db/shop"), "mariadb://app@db/shop");
});

test("the executor parses its targets as MariaDB targets, before connecting", async () => {
  const error = await flip(executor.checkpoint("mysql://app:hunter2@db/shop"));
  assert.match(error.message, /expected mariadb:\/\/user@host\/database/);
  assert.ok(!error.message.includes("hunter2"));
});
