import assert from "node:assert/strict";
import { test } from "node:test";

import { Console, Effect, Fiber } from "effect";

import {
  checkServerVersion,
  parseTarget,
  redactMessage,
  redactTarget,
  setUpTransaction,
  transactionSettings,
  verifyServerVersion,
} from "@uncutsql/postgresql-driver";
import type { PostgresSession } from "@uncutsql/postgresql-driver";

import {
  createClient,
  setUpSteps,
  verifyReplicationRole,
  withMigrationLock,
} from "../src/connection.ts";

const parse = (target: string) => Effect.runSync(parseTarget(target));
const refusal = (target: string) => Effect.runSync(Effect.flip(parseTarget(target))).message;

test("postgres:// and postgresql:// targets are parsed by pg", () => {
  const tcp = parse("postgres://app:secret@db.example.com:6543/shop?sslmode=disable");
  assert.equal(tcp.host, "db.example.com");
  assert.equal(tcp.port, 6543);
  assert.equal(tcp.database, "shop");
  assert.equal(tcp.user, "app");
  assert.equal(tcp.socket, false);
  assert.equal(tcp.redacted, "postgres://app:***@db.example.com:6543/shop?sslmode=disable");

  const socket = parse("postgresql:///shop?host=%2Ftmp%2Fpg%20dir&port=5433&user=postgres");
  assert.equal(socket.host, "/tmp/pg dir");
  assert.equal(socket.port, 5433);
  assert.equal(socket.database, "shop");
  assert.equal(socket.user, "postgres");
  assert.equal(socket.socket, true);

  // libpq options are accepted.
  assert.equal(
    parse("POSTGRESQL://app@localhost/shop?options=-c%20lock_timeout%3D1s").database,
    "shop",
  );
});

test("the target never shows its password when printed", () => {
  const target = parse("postgres://app:hunter2@localhost/shop");
  assert.doesNotMatch(JSON.stringify(target), /hunter2/);
  assert.doesNotMatch(String(Object.values(target)), /hunter2/);
});

test("other targets are refused", () => {
  for (const target of [
    "",
    "shop.db",
    "/var/run/postgresql",
    "file:shop.db",
    "mysql://app:secret@localhost/shop",
    "http://localhost/shop",
    "postgres:shop",
  ]) {
    assert.match(refusal(target), /^expected a postgres:\/\/ or postgresql:\/\/ URL/, target);
  }
  const message = refusal("mysql://app:secret@localhost/shop");
  assert.doesNotMatch(message, /secret/);
  assert.match(message, /mysql:\/\/app:\*\*\*@localhost\/shop/);
});

test("an invalid target is refused without its password", () => {
  const message = refusal("postgres://app:s3cr%zz@localhost/shop?sslnegotiation=bad");
  assert.match(message, /^Invalid PostgreSQL target postgres:\/\/app:\*\*\*@localhost/);
  assert.doesNotMatch(message, /s3cr/);
});

test("redaction masks user-information and parameter passwords", () => {
  assert.equal(redactTarget("postgres://app@localhost/shop"), "postgres://app@localhost/shop");
  assert.equal(redactTarget("postgres://app:@localhost/shop"), "postgres://app:@localhost/shop");
  assert.equal(
    redactTarget("postgresql://app:p%40ss@localhost/shop"),
    "postgresql://app:***@localhost/shop",
  );
  // An unencoded "@" or "/" in the password is still masked.
  assert.equal(
    redactTarget("postgresql://app:p@s/s@localhost/shop"),
    "postgresql://app:***@localhost/shop",
  );
  assert.equal(
    redactTarget("postgres://localhost/shop?user=app&password=hunter2&sslmode=require"),
    "postgres://localhost/shop?user=app&password=***&sslmode=require",
  );
  const target = "postgres://app:p%40ss@localhost/shop?password=other";
  assert.equal(
    redactMessage(
      `failed for ${target}: password "p@ss" or other was rejected; see postgresql://x:y@h/d`,
      target,
    ),
    'failed for postgres://app:***@localhost/shop?password=***: password "***" or *** was rejected; see postgresql://x:***@h/d',
  );
});

test("each transaction sets the session settings and a 5s lock timeout only when unset", async () => {
  assert.deepEqual(transactionSettings("0"), [
    "SET LOCAL search_path = public",
    "SET LOCAL standard_conforming_strings = on",
    "SET LOCAL client_encoding = 'UTF8'",
    "SET LOCAL check_function_bodies = off",
    "SET LOCAL lock_timeout = '5s'",
  ]);
  assert.deepEqual(transactionSettings("1s"), transactionSettings("0").slice(0, 4));

  const fake = (values: Record<string, string>) => {
    const queries: string[] = [];
    const session: PostgresSession = {
      query: async (sql) => {
        queries.push(sql);
        const name = /^SHOW (\w+)$/.exec(sql)?.[1];
        return { rows: name ? [{ [name]: values[name] }] : [] };
      },
    };
    return { queries, session };
  };
  const unset = fake({ lock_timeout: "0" });
  await Effect.runPromise(setUpTransaction(unset.session));
  assert.deepEqual(unset.queries, ["SHOW lock_timeout", ...transactionSettings("0")]);
  const kept = fake({ lock_timeout: "250ms" });
  await Effect.runPromise(setUpTransaction(kept.session));
  assert.deepEqual(kept.queries, ["SHOW lock_timeout", ...transactionSettings("250ms")]);
});

test("steps set the script settings for the session, without lock_timeout", async () => {
  const queries: string[] = [];
  await Effect.runPromise(
    setUpSteps({
      query: async (sql) => {
        queries.push(sql);
        return { rows: [] };
      },
    }),
  );
  assert.deepEqual(queries, [
    "SET search_path = public",
    "SET standard_conforming_strings = on",
    "SET client_encoding = 'UTF8'",
  ]);
});

const poll = "SELECT pg_try_advisory_lock(8461810105991786860) AS acquired";
const unlock = "SELECT pg_advisory_unlock(8461810105991786860)";
const databaseName = "SELECT current_database() AS database";
const waiting =
  "Waiting for the migration lock of database shop: another uncutsql run, or a statement of an interrupted run, holds it.";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** A session whose lock is refused `refusals` times. */
const lockSession = (refusals: number, onPoll?: () => Promise<void>) => {
  const queries: string[] = [];
  const session: PostgresSession = {
    query: async (sql) => {
      queries.push(sql);
      if (sql.includes("pg_settings")) {
        return { rows: [{ setting: "1" }] };
      }
      if (sql === databaseName) {
        return { rows: [{ database: "shop" }] };
      }
      if (sql === poll) {
        await onPoll?.();
        return { rows: [{ acquired: refusals-- <= 0 }] };
      }
      return { rows: [] };
    },
  };
  return { queries, session };
};

test("the migration lock is polled until acquired and released, also on failure", async () => {
  const { queries, session } = lockSession(2);
  const reports: string[] = [];
  const error = await Effect.runPromise(
    Effect.flip(
      withMigrationLock(session, Effect.fail("failed" as const), {
        onLockWait: (message) => Effect.sync(() => void reports.push(message)),
      }),
    ),
  );
  assert.equal(error, "failed");
  assert.deepEqual(queries, [poll, databaseName, poll, poll, unlock]);
  assert.deepEqual(reports, [waiting]);
});

test("without a callback a wait is written to stderr, and an immediate lock says nothing", async () => {
  const written: unknown[] = [];
  const run = (refusals: number) =>
    Effect.runPromise(
      Effect.provideService(
        withMigrationLock(lockSession(refusals).session, Effect.void),
        Console.Console,
        { ...globalThis.console, error: (message: unknown) => void written.push(message) },
      ),
    );
  await run(0);
  assert.deepEqual(written, []);
  await run(1);
  assert.deepEqual(written, [waiting]);
});

test("a deadline wait fails once the lock_timeout has passed, without a report", async () => {
  const { queries, session } = lockSession(Number.POSITIVE_INFINITY);
  const error = await Effect.runPromise(
    Effect.flip(withMigrationLock(session, Effect.void, "deadline")),
  );
  assert.match(error.message, /holds the migration lock; retry when it has finished$/);
  assert.equal(queries.includes(databaseName), false);
  assert.equal(queries.includes(unlock), false);
});

test("a lock acquired by an attempt that is interrupted is released, and use does not run", async () => {
  const started = deferred();
  const answer = deferred();
  const { queries, session } = lockSession(0, () => {
    started.resolve();
    return answer.promise;
  });
  let used = false;
  const fiber = Effect.runFork(
    withMigrationLock(
      session,
      Effect.sync(() => void (used = true)),
    ),
  );
  await started.promise;
  const interrupted = Effect.runPromise(Fiber.interrupt(fiber));
  answer.resolve();
  await interrupted;
  assert.equal(used, false);
  assert.deepEqual(queries, [poll, unlock]);
});

test("only PostgreSQL 18 servers are accepted", async () => {
  Effect.runSync(checkServerVersion("180007"));
  Effect.runSync(checkServerVersion("180000"));
  for (const version of ["170005", "190000", "18000", "1800070", ""]) {
    assert.match(
      Effect.runSync(Effect.flip(checkServerVersion(version))).message,
      /^@uncutsql\/postgresql targets PostgreSQL 18/,
      version,
    );
  }
  const session = (version: string): PostgresSession => ({
    query: async () => ({ rows: [{ server_version_num: version }] }),
  });
  await Effect.runPromise(verifyServerVersion(session("180007")));
  const error = await Effect.runPromise(Effect.flip(verifyServerVersion(session("170005"))));
  assert.match(error.message, /targets PostgreSQL 18/);
});

test("session errors redact the target password", async () => {
  const target = parse("postgres://app:hunter2@localhost/shop");
  const failing: PostgresSession = {
    query: async () => {
      throw new Error("connection to postgres://app:hunter2@localhost/shop lost (hunter2)");
    },
  };
  const error = await Effect.runPromise(Effect.flip(setUpTransaction(failing, target)));
  assert.doesNotMatch(error.message, /hunter2/);
  assert.match(error.message, /postgres:\/\/app:\*\*\*@localhost\/shop lost \(\*\*\*\)/);
});

const driverOptions =
  "-c search_path=public -c standard_conforming_strings=on -c client_encoding=UTF8 -c row_security=on -c default_tablespace= -c default_table_access_method=heap";

const startupOptions = (target: string) =>
  (createClient(target) as unknown as { connectionParameters: { options: string } })
    .connectionParameters.options;

test("the startup options are the user's followed by the driver's", () => {
  const ambient = process.env["PGOPTIONS"];
  const plain = "postgres://app@localhost/shop";
  const withOptions = `${plain}?options=-c%20lock_timeout%3D1s`;
  try {
    delete process.env["PGOPTIONS"];
    assert.equal(startupOptions(plain), driverOptions);
    assert.equal(startupOptions(withOptions), `-c lock_timeout=1s ${driverOptions}`);
    process.env["PGOPTIONS"] = "-c statement_timeout=2s";
    assert.equal(startupOptions(plain), `-c statement_timeout=2s ${driverOptions}`);
    assert.equal(startupOptions(withOptions), `-c lock_timeout=1s ${driverOptions}`);
  } finally {
    if (ambient === undefined) {
      delete process.env["PGOPTIONS"];
    } else {
      process.env["PGOPTIONS"] = ambient;
    }
  }
});

test("only a session_replication_role of origin is accepted", async () => {
  const session = (role: string): PostgresSession => ({
    query: async () => ({ rows: [{ session_replication_role: role }] }),
  });
  await Effect.runPromise(verifyReplicationRole(session("origin")));
  for (const role of ["replica", "local"]) {
    const error = await Effect.runPromise(Effect.flip(verifyReplicationRole(session(role))));
    assert.ok(error.message.startsWith(`session_replication_role is "${role}", not "origin"`));
    assert.match(error.message, /ALTER ROLE … RESET session_replication_role/);
    assert.match(error.message, /ALTER DATABASE … RESET session_replication_role/);
  }
  const failing: PostgresSession = {
    query: async () => {
      throw new Error("lost postgres://app:hunter2@localhost/shop (hunter2)");
    },
  };
  const target = parse("postgres://app:hunter2@localhost/shop");
  const error = await Effect.runPromise(Effect.flip(verifyReplicationRole(failing, target)));
  assert.doesNotMatch(error.message, /hunter2/);
});
