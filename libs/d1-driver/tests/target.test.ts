import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { defaultPersistDirectory, parseTarget, redactTarget } from "../src/target.ts";
import { localTransport, missingMiniflare } from "../src/transport.ts";

const parse = (target: string) => Effect.runPromise(parseTarget(target, "/work/app"));
const failure = async (target: string) => {
  const exit = await Effect.runPromiseExit(parseTarget(target, "/work/app"));
  assert.equal(exit._tag, "Failure", target);
  return String(exit.cause);
};

test("d1-local defaults to Wrangler's local D1 directory in the working directory", async () => {
  assert.equal(defaultPersistDirectory, ".wrangler/state/v3/d1");
  assert.deepEqual(await parse("d1-local://5f1e2b4c-0000-4000-8000-000000000001"), {
    databaseId: "5f1e2b4c-0000-4000-8000-000000000001",
    kind: "local",
    persist: "/work/app/.wrangler/state/v3/d1",
  });
});

test("d1-local takes a persist directory, relative to the working directory or absolute", async () => {
  assert.deepEqual(await parse("d1-local://db?persist=state/d1"), {
    databaseId: "db",
    kind: "local",
    persist: "/work/app/state/d1",
  });
  assert.equal((await parse("d1-local://db?persist=%2Ftmp%2Fd1")).kind, "local");
  assert.deepEqual(await parse("d1-local://db?persist=/tmp/my%20d1"), {
    databaseId: "db",
    kind: "local",
    persist: "/tmp/my d1",
  });
});

test("d1 parses an account and a database", async () => {
  assert.deepEqual(await parse("d1://account/database"), {
    accountId: "account",
    databaseId: "database",
    kind: "remote",
  });
});

test("malformed targets fail with the expected forms or the reason", async () => {
  assert.match(await failure("sqlite:./dev.db"), /expected d1-local:\/\/<database_id>/);
  assert.match(await failure("d1-local://"), /one database_id/);
  assert.match(await failure("d1-local://a/b"), /one database_id/);
  assert.match(await failure("d1-local://db?persist="), /persist takes one non-empty directory/);
  assert.match(await failure("d1-local://db?persist=a&persist=b"), /persist takes one/);
  assert.match(await failure("d1-local://db?token=x"), /unknown parameter token/);
  assert.match(await failure("d1://account"), /d1:\/\/<account_id>\/<database_id>/);
  assert.match(await failure("d1://account/database/extra"), /expected d1-local/);
  assert.match(await failure("d1://account/database?x=1"), /expected d1-local/);
});

test("redactTarget returns targets unchanged: they hold no secret", () => {
  for (const target of ["d1://account/database", "d1-local://db?persist=/tmp/d1"]) {
    assert.equal(redactTarget(target), target);
  }
});

test("a local target without miniflare fails with the install remedy", async () => {
  const absent = Object.assign(new Error("Cannot find package 'miniflare'"), {
    code: "ERR_MODULE_NOT_FOUND",
  });
  const exit = await Effect.runPromiseExit(
    localTransport(
      { databaseId: "db", kind: "local", persist: "/work/app/.wrangler/state/v3/d1" },
      () => Promise.reject(absent),
    ),
  );
  assert.equal(exit._tag, "Failure");
  assert.match(String(exit.cause), new RegExp(missingMiniflare));
  assert.equal(missingMiniflare, "Install miniflare to use d1-local targets");
});
