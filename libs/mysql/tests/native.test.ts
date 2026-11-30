// Native MySQL checks (ADR 0009, Decision 7). All of them live in this file so that `node --test`,
// which runs each file in its own process, starts one server.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import type { RowDataPacket } from "mysql2/promise";

import { cacheDirectory, ensureServer, pinnedArchives, serverVersion } from "./native/download.ts";
import {
  externalCluster,
  nativeServer,
  offReason,
  pinnedVersion,
  resolveServerConfig,
  serverUnavailable,
  startEmbedded,
} from "./native/server.ts";

const server = nativeServer();

/** A check against the native server, skipped with its reason under `UNCUTSQL_MYSQL=off`. */
const native = (name: string, body: (t: TestContext) => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

// ---------------------------------------------------------------------------
// 1. Version and settings: always the first test.

const defaultSqlMode =
  "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";

native(`the server is the pinned MySQL ${pinnedVersion} with the assumed settings`, async (t) => {
  const row = await server.withDatabase(async (client) => {
    const [rows] = await client.query<RowDataPacket[]>(
      `SELECT VERSION() AS version, @@GLOBAL.sql_mode AS globalSqlMode,
        @@SESSION.sql_mode AS sessionSqlMode, @@character_set_server AS characterSetServer,
        @@collation_server AS collationServer,
        @@default_collation_for_utf8mb4 AS defaultCollationForUtf8mb4,
        @@default_storage_engine AS defaultStorageEngine,
        @@lower_case_table_names AS lowerCaseTableNames`,
    );
    return rows[0];
  });
  assert.ok(row !== undefined);
  t.diagnostic(`lower_case_table_names: ${row["lowerCaseTableNames"]}`);
  const { lowerCaseTableNames: _, ...settings } = row;
  assert.deepEqual(settings, {
    characterSetServer: "utf8mb4",
    collationServer: "utf8mb4_0900_ai_ci",
    defaultCollationForUtf8mb4: "utf8mb4_0900_ai_ci",
    defaultStorageEngine: "InnoDB",
    globalSqlMode: defaultSqlMode,
    sessionSqlMode: defaultSqlMode,
    version: serverVersion,
  });
});

native("the embedded server has no TCP listener and no X plugin", async (t) => {
  const cluster = await server.cluster();
  if (server.config.kind !== "embedded") {
    return;
  }
  assert.ok(cluster.directory !== undefined && existsSync(cluster.directory));
  const row = await server.withDatabase(async (client) => {
    const [rows] = await client.query<RowDataPacket[]>(
      `SELECT @@skip_networking AS skipNetworking, @@socket AS socket,
        (SELECT COUNT(*) FROM INFORMATION_SCHEMA.PLUGINS
          WHERE PLUGIN_NAME = 'mysqlx' AND PLUGIN_STATUS = 'ACTIVE') AS activeX`,
    );
    return rows[0];
  });
  assert.deepEqual(
    { activeX: Number(row?.["activeX"]), skipNetworking: Number(row?.["skipNetworking"]) },
    { activeX: 0, skipNetworking: 1 },
  );
  assert.equal(row?.["socket"], cluster.socket);
  t.diagnostic(`embedded MySQL startup: ${Math.round(cluster.startupMs)} ms`);
  t.diagnostic(`server cache: ${cluster.cacheDirectory}`);
});

native("a check's databases are dropped afterward", async () => {
  const cluster = await server.cluster();
  let names: readonly string[] = [];
  await server.withDatabase(async (client) => {
    await client.query("CREATE DATABASE uncutsql_fixture_extra; CREATE TABLE t (a INT)");
    const [rows] = await client.query<RowDataPacket[]>("SELECT DATABASE() AS name");
    names = [String(rows[0]?.["name"]), "uncutsql_fixture_extra"];
  });
  assert.match(names[0] ?? "", new RegExp(`^uncutsql_${process.pid}_\\d+$`));
  const mysql = (await import("mysql2/promise")).default;
  const client = await mysql.createConnection(cluster.connection());
  try {
    const [rows] = await client.query<RowDataPacket[]>("SHOW DATABASES");
    const remaining = rows.map((row) => String(Object.values(row)[0]));
    for (const name of names) {
      assert.ok(!remaining.includes(name), name);
    }
  } finally {
    await client.end();
  }
});

native("a stopped embedded server leaves no directory behind", async () => {
  if (server.config.kind !== "embedded") {
    return;
  }
  const cluster = await startEmbedded();
  assert.ok(cluster.directory !== undefined && existsSync(cluster.directory));
  await cluster.stop();
  assert.ok(!existsSync(cluster.directory), cluster.directory);
});

// ---------------------------------------------------------------------------
// Configuration: the environment switches and the errors of a missing server.

test("configuration: the embedded server is the default", () => {
  assert.deepEqual(resolveServerConfig({}), { kind: "embedded" });
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MYSQL: "", UNCUTSQL_MYSQL_URL: " " }), {
    kind: "embedded",
  });
});

test("configuration: UNCUTSQL_MYSQL=off skips with a visible reason", () => {
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MYSQL: "off" }), {
    kind: "off",
    reason: "UNCUTSQL_MYSQL=off: native MySQL tests are disabled (unset it to run them)",
  });
  assert.equal(
    resolveServerConfig({ UNCUTSQL_MYSQL: "off", UNCUTSQL_MYSQL_URL: "mysql://u@h" }).kind,
    "off",
  );
  assert.throws(() => resolveServerConfig({ UNCUTSQL_MYSQL: "no" }), /must be "off" or unset/);
  const off = nativeServer({ UNCUTSQL_MYSQL: "off" });
  assert.equal(off.skip, offReason);
  assert.equal(server.skip, process.env["UNCUTSQL_MYSQL"] === "off" ? offReason : false);
  return assert.rejects(off.cluster(), { message: offReason });
});

test("configuration: UNCUTSQL_MYSQL_URL selects an external server", () => {
  const url = "mysql://user:se%40cret@db.example:3307";
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MYSQL_URL: url }), { kind: "external", url });
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MYSQL_URL: "mysql://root@localhost/" }), {
    kind: "external",
    url: "mysql://root@localhost/",
  });
  for (const bad of [
    "postgres://user@h",
    "mysqlx://user@h",
    "mysql://h:3306",
    "mysql://user@h/db",
    "mysql://user@h?ssl=true",
    "not a url",
  ]) {
    assert.throws(
      () => resolveServerConfig({ UNCUTSQL_MYSQL_URL: bad }),
      /UNCUTSQL_MYSQL_URL must be mysql:\/\/user\[:password\]@host\[:port\]/,
      bad,
    );
  }
  assert.deepEqual(externalCluster(url).connection("uncutsql_1"), {
    database: "uncutsql_1",
    flags: ["-IGNORE_SPACE"],
    host: "db.example",
    multipleStatements: true,
    password: "se@cret",
    port: 3307,
    user: "user",
  });
  assert.equal(externalCluster("mysql://root@localhost").connection().port, 3306);
});

test("configuration: a failing start reports the underlying error and the remedy", async () => {
  const missing = new Error("network unreachable");
  await assert.rejects(
    startEmbedded({
      load: async () => {
        throw missing;
      },
    }),
    (error: Error) => {
      assert.equal(error.cause, missing);
      assert.match(error.message, /could not start: network unreachable/);
      assert.match(error.message, /network access/);
      assert.match(error.message, /UNCUTSQL_MYSQL_URL/);
      assert.match(error.message, /UNCUTSQL_MYSQL=off/);
      return true;
    },
  );
  assert.match(serverUnavailable(undefined, ["[ERROR] mysqld: boom"]).message, /mysqld: boom/);
});

// ---------------------------------------------------------------------------
// Downloader: pinned archives, checksum and cache, without network access.

test("download: darwin-arm64 is pinned with a SHA-256", () => {
  const archive = pinnedArchives["darwin-arm64"];
  assert.ok(archive !== undefined, "darwin-arm64 has no pinned archive");
  assert.match(archive.file, new RegExp(`^mysql-${pinnedVersion.replaceAll(".", "\\.")}-macos`));
  assert.match(archive.sha256, /^[0-9a-f]{64}$/);
});

test("download: an unpinned platform fails with the remedy", async () => {
  await assert.rejects(ensureServer({ archives: {}, platform: "plan9-mips" }), (error: Error) => {
    assert.match(error.message, /No MySQL 8\.4\.13\.1 archive is pinned for platform plan9-mips/);
    assert.match(error.message, /UNCUTSQL_MYSQL_URL/);
    assert.match(error.message, /UNCUTSQL_MYSQL=off/);
    return true;
  });
});

const fakeFetch =
  (body: Uint8Array<ArrayBuffer>, calls: string[]): typeof fetch =>
  async (input) => {
    calls.push(String(input));
    return new Response(body);
  };

test("download: a checksum mismatch deletes the archive and fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "uncutsql-mysql-test-"));
  try {
    const archives = { "test-x": { file: "server.tar.gz", sha256: "0".repeat(64) } };
    const calls: string[] = [];
    await assert.rejects(
      ensureServer({
        archives,
        fetch: fakeFetch(new TextEncoder().encode("not a server"), calls),
        platform: "test-x",
        root,
      }),
      (error: Error) => {
        assert.match(error.message, /SHA-256 mismatch for server\.tar\.gz/);
        assert.match(error.message, /UNCUTSQL_MYSQL_URL/);
        return true;
      },
    );
    assert.deepEqual(calls, ["https://cdn.mysql.com/Downloads/MySQL-8.4/server.tar.gz"]);
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("download: a verified archive is extracted into the cache and reused", async () => {
  const root = await mkdtemp(join(tmpdir(), "uncutsql-mysql-test-"));
  try {
    const source = join(root, "source");
    mkdirSync(join(source, "mysql-test", "bin"), { recursive: true });
    writeFileSync(join(source, "mysql-test", "bin", "mysqld"), "");
    const tarball = join(root, "server.tar.gz");
    const tar = spawnSync("tar", ["-czf", tarball, "-C", source, "mysql-test"]);
    assert.equal(tar.status, 0, String(tar.stderr));
    const body = new Uint8Array(readFileSync(tarball));
    await rm(source, { recursive: true });
    await rm(tarball);
    const sha256 = createHash("sha256").update(body).digest("hex");
    const archives = { "test-x": { file: "server.tar.gz", sha256 } };
    const calls: string[] = [];
    const options = { archives, fetch: fakeFetch(body, calls), platform: "test-x", root };
    const first = await ensureServer(options);
    assert.equal(first, cacheDirectory("test-x", root));
    assert.equal(first, join(root, `${pinnedVersion}-test-x`));
    assert.ok(existsSync(join(first, "bin", "mysqld")));
    assert.equal(await ensureServer(options), first);
    assert.equal(calls.length, 1);
    assert.deepEqual(await readdir(root), [`${pinnedVersion}-test-x`]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("download: a corrupt archive fails at extraction with the remedy", async () => {
  const root = await mkdtemp(join(tmpdir(), "uncutsql-mysql-test-"));
  try {
    const body = new TextEncoder().encode("not a tarball");
    const sha256 = createHash("sha256").update(body).digest("hex");
    await assert.rejects(
      ensureServer({
        archives: { "test-x": { file: "server.tar.gz", sha256 } },
        fetch: fakeFetch(body, []),
        platform: "test-x",
        root,
      }),
      /Could not extract server\.tar\.gz with the system tar[\s\S]*UNCUTSQL_MYSQL=off/,
    );
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
