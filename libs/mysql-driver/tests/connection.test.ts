import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { Effect } from "effect";

import {
  checkNameCase,
  checkServerVersion,
  lowerCaseNamesMessage,
  parseTarget,
  redactMessage,
  redactTarget,
  sessionSqlMode,
  sessionStatements,
} from "@uncutsql/mysql-driver";

import {
  connectionCatalogIdentityQuery,
  connectionOptions,
  foldConnectionName,
  openConnection,
  readConnectionCatalogIdentity,
  readConnectionIdentity,
  readLowerCaseTableNames,
  setUpSession,
} from "../src/connection.ts";
import type { MysqlSession } from "../src/connection.ts";
import { lockName } from "../src/history.ts";

const noEnv = {};
const parse = (target: string, env: Record<string, string> = noEnv) =>
  Effect.runSync(parseTarget(target, env));
const refusal = (target: string, env: Record<string, string> = noEnv) =>
  Effect.runSync(Effect.flip(parseTarget(target, env))).message;

test("mysql:// targets name a user, a host and the connection's database", () => {
  const tcp = parse("mysql://app:s%40cret@db.example.com:3307/shop");
  assert.deepEqual(
    { ...tcp },
    {
      database: "shop",
      host: "db.example.com",
      port: 3307,
      redacted: "mysql://app:***@db.example.com:3307/shop",
      socket: undefined,
      ssl: false,
      user: "app",
    },
  );
  assert.ok(!JSON.stringify(tcp).includes("cret"), "the target object holds no password");
  assert.deepEqual(connectionOptions(tcp), {
    charset: "utf8mb4_0900_ai_ci",
    database: "shop",
    flags: ["-IGNORE_SPACE"],
    host: "db.example.com",
    multipleStatements: false,
    password: "s@cret",
    port: 3307,
    user: "app",
  });

  const socket = parse("mysql://root@localhost/my%20db?socket=%2Ftmp%2Fmysql.sock&ssl=true");
  assert.equal(socket.database, "my db");
  assert.equal(socket.socket, "/tmp/mysql.sock");
  assert.equal(socket.ssl, true);
  const options = connectionOptions(socket);
  assert.equal(options.socketPath, "/tmp/mysql.sock");
  assert.equal(options.host, undefined);
  assert.equal(options.password, undefined);
  assert.deepEqual(options.ssl, { rejectUnauthorized: true });
});

test("UNCUTSQL_MYSQL_PASSWORD supplies a password the URL leaves out", () => {
  const env = { UNCUTSQL_MYSQL_PASSWORD: "from-env" };
  assert.equal(connectionOptions(parse("mysql://app@host/shop", env)).password, "from-env");
  // A password in the URL wins.
  assert.equal(connectionOptions(parse("mysql://app:url@host/shop", env)).password, "url");
});

test("any other scheme, shape or parameter is refused", () => {
  for (const target of [
    "postgres://app@host/shop",
    "mysqlx://app@host/shop",
    "app@host/shop",
    "mysql://host/shop",
    "mysql://app@/shop",
    "mysql://app@host",
    "mysql://app@host/",
    "mysql://app@host/a/b",
    "mysql://app@host/shop#x",
    "mysql://app@host/shop?sslmode=require",
    "mysql://app@host/shop?ssl=false",
    "mysql://app@host/shop?socket=",
    "mysql://app@host/shop?socket=/a&socket=/b",
    "mysql://app@host/shop?password=hidden",
  ]) {
    assert.match(refusal(target), /expected mysql:\/\/user@host\/database/, target);
  }
  for (const database of ["mysql", "information_schema", "Performance_Schema", "sys"]) {
    assert.match(
      refusal(`mysql://app@host/${database}`),
      new RegExp(`"${database}" is a system database`),
    );
  }
});

test("every error redacts the password", () => {
  const env = { UNCUTSQL_MYSQL_PASSWORD: "env-secret" };
  for (const target of [
    "mysql://app:hunter2@host/mysql",
    "mysql://app:hunter2@host/shop?ssl=no",
    "postgres://app:hunter2@host/shop",
    "mysql://app@host/shop?password=hunter2",
  ]) {
    const message = refusal(target, env);
    assert.ok(!message.includes("hunter2"), message);
  }
  assert.equal(redactTarget("mysql://a:p%2F@h/d"), "mysql://a:***@h/d");
  assert.equal(redactTarget("mysql://a@h/d"), "mysql://a@h/d");
  assert.equal(
    redactMessage("Access denied using env-secret at mysql://b:other@x/y.", undefined, [
      "env-secret",
    ]),
    "Access denied using *** at mysql://b:***@x/y.",
  );
});

test("a connection failure is redacted and names the target", async () => {
  const target = parse(
    "mysql://app:hunter2@localhost/shop?socket=%2Fnonexistent%2Fmysqld.sock",
    noEnv,
  );
  const error = await Effect.runPromise(Effect.flip(openConnection(target)));
  assert.equal(error._tag, "MysqlExecutionError");
  assert.match(error.message, /^Cannot connect to mysql:\/\/app:\*\*\*@localhost\/shop/);
  assert.ok(!error.message.includes("hunter2"));
});

test("the session sets sql_mode, the connection charset, foreign_key_checks and a 5 s lock wait", () => {
  assert.deepEqual(sessionStatements("31536000"), [
    `SET SESSION sql_mode = '${sessionSqlMode}'`,
    "SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci",
    "SET SESSION foreign_key_checks = 1",
    "SET SESSION lock_wait_timeout = 5",
  ]);
  // A value configured on the server is kept.
  assert.equal(sessionStatements("50").length, 3);
  assert.equal(
    sessionSqlMode,
    "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION",
  );
});

const fakeSession = (readBack: Record<string, unknown>) => {
  const statements: string[] = [];
  const session: MysqlSession = {
    query: async (sql) => {
      statements.push(sql);
      if (sql === "SELECT @@SESSION.lock_wait_timeout AS lock_wait_timeout") {
        return [{ lock_wait_timeout: 31536000 }];
      }
      return sql.startsWith("SELECT") ? [readBack] : [];
    },
  };
  return { session, statements };
};

const goodReadBack = {
  character_set_client: "utf8mb4",
  character_set_connection: "utf8mb4",
  character_set_results: "utf8mb4",
  collation_connection: "utf8mb4_0900_ai_ci",
  foreign_key_checks: 1,
  lock_wait_timeout: 5,
  sql_mode: sessionSqlMode,
};

test("session setup reads the values back and fails when one did not take effect", async () => {
  const good = fakeSession(goodReadBack);
  await Effect.runPromise(setUpSession(good.session));
  assert.deepEqual(good.statements.slice(1, -1), sessionStatements("31536000"));

  const bad = fakeSession({
    ...goodReadBack,
    lock_wait_timeout: 31536000,
    sql_mode: `${sessionSqlMode},ANSI_QUOTES`,
  });
  const error = await Effect.runPromise(Effect.flip(setUpSession(bad.session)));
  assert.match(error.message, /^Session setup did not take effect: sql_mode is /);
  assert.match(error.message, /lock_wait_timeout is "31536000", not 5/);
});

test("the version check accepts the MySQL 8.4 line only", () => {
  for (const version of ["8.4.13", "8.4.0", "8.4.13-commercial"]) {
    Effect.runSync(checkServerVersion(version));
  }
  for (const version of ["8.0.40", "9.1.0", "8.40.1", "8.4", "", "11.4.2-OtherServer"]) {
    const error = Effect.runSync(Effect.flip(checkServerVersion(version)));
    assert.equal(
      error.message,
      `@uncutsql/mysql targets MySQL 8.4 LTS (VERSION() is ${JSON.stringify(version)})`,
    );
  }
});

test("lower_case_table_names=1 refuses names with an upper-case letter", () => {
  Effect.runSync(checkNameCase(1, ["app", "account", "v_1"]));
  Effect.runSync(checkNameCase(0, ["App"]));
  Effect.runSync(checkNameCase(2, ["App"]));
  const error = Effect.runSync(Effect.flip(checkNameCase(1, ["app", "Account", "Éte"])));
  assert.equal(error.message, `${lowerCaseNamesMessage} ("Account", "Éte")`);
  assert.equal(
    lowerCaseNamesMessage,
    "lower_case_table_names=1 stores names in lower case; declare database, table and view names in lower case",
  );
});

test("the basic connection identity reads DATABASE() and lower_case_table_names in one query", async () => {
  const statements: string[] = [];
  const session: MysqlSession = {
    query: async (sql) => {
      statements.push(sql);
      return [{ db: "Shop", lower_case_table_names: 2 }];
    },
  };
  const identity = await Effect.runPromise(readConnectionIdentity(session));
  assert.deepEqual(statements, [
    "SELECT DATABASE() AS db, @@GLOBAL.lower_case_table_names AS lower_case_table_names",
  ]);
  // The actual DATABASE() spelling is kept as the server returns it, case included. The basic
  // identity carries no catalog spellings: those are read separately, only when needed.
  assert.deepEqual(identity, { database: "Shop", lowerCaseTableNames: 2 });
  // The historical reader delegates to the same single read.
  statements.length = 0;
  assert.equal(await Effect.runPromise(readLowerCaseTableNames(session)), 2);
  assert.deepEqual(statements, [
    "SELECT DATABASE() AS db, @@GLOBAL.lower_case_table_names AS lower_case_table_names",
  ]);
});

test("the catalog identity reads the SCHEMATA spellings with the server-flagged current row", async () => {
  const statements: string[] = [];
  const session: MysqlSession = {
    query: async (sql) => {
      statements.push(sql);
      return [
        { is_current: 0, name: "app" },
        { is_current: 1, name: "Shop" },
      ];
    },
  };
  const identity = await Effect.runPromise(readConnectionCatalogIdentity(session));
  assert.deepEqual(statements, [connectionCatalogIdentityQuery]);
  // Every schema spelling is kept as the catalog retains it, and the server-flagged row gives
  // the connection database's catalog spelling independently of DATABASE().
  assert.deepEqual(identity, {
    catalogDatabase: "Shop",
    catalogSchemas: ["app", "Shop"],
  });
  // Zero or several flagged rows leave the catalog spelling unresolved (null), fail-closed.
  const ambiguous: MysqlSession = {
    query: async () => [
      { is_current: 1, name: "Shop" },
      { is_current: 1, name: "SHOP" },
    ],
  };
  assert.equal(
    (await Effect.runPromise(readConnectionCatalogIdentity(ambiguous))).catalogDatabase,
    null,
  );
  const unflagged: MysqlSession = {
    query: async () => [{ is_current: 0, name: "Shop" }],
  };
  assert.equal(
    (await Effect.runPromise(readConnectionCatalogIdentity(unflagged))).catalogDatabase,
    null,
  );
});

test("the connection-name fold is the identity at setting 0 and lower case at 1 and 2", () => {
  assert.equal(foldConnectionName("Shop", 0), "Shop");
  assert.equal(foldConnectionName("Shop", 1), "shop");
  assert.equal(foldConnectionName("Shop", 2), "shop");
  assert.equal(foldConnectionName("shop", 0), "shop");
  // The fold is the historical JavaScript toLowerCase, non-ASCII included.
  assert.equal(foldConnectionName("ÉTE", 1), "éte");
  assert.equal(foldConnectionName("ÉTE", 0), "ÉTE");
});

test("the lock name keeps its exact bytes under the shared fold", () => {
  // The formula the lock name has always used, before the fold was shared.
  const oldLockName = (database: string, lowerCaseTableNames: number): string =>
    `uncutsql:${createHash("sha256")
      .update(lowerCaseTableNames === 0 ? database : database.toLowerCase(), "utf8")
      .digest("hex")
      .slice(0, 32)}`;
  for (const setting of [0, 1, 2]) {
    for (const database of ["shop", "Shop", "my db", "Éte"]) {
      assert.equal(lockName(database, setting), oldLockName(database, setting));
    }
  }
});
