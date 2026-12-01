// Native MariaDB checks (ADR 0012, Decision 7). All of them live in this file so that `node --test`,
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

import type { Connection, RowDataPacket } from "mysql2/promise";

import { grammar } from "../src/index.ts";
import {
  atomicityProbe,
  castProbe,
  castTypes,
  catalogProbe,
  charsetProbe,
  checkNameProbe,
  clientProbe,
  columnTypeProbe,
  columnTypes,
  commentCases,
  databaseProbe,
  descCoveredIndexes,
  embeddedDatabases,
  expectedAtomicity,
  expectedCatalog,
  expectedCharsets,
  expectedCheckNames,
  expectedClient,
  expectedForeignKeyNames,
  expectedFormDependence,
  expectedGenerated,
  expectedInlineReferences,
  expectedKeywords,
  expectedLock,
  expectedRenames,
  expectedSemantic,
  expectedSession,
  foreignKeyAlterations,
  foreignKeyExamples,
  foreignKeyNamingCases,
  foreignKeyProbe,
  foreignKeyRefusalCases,
  generatedProbe,
  inlineReferencesProbe,
  keywordProbe,
  lexicalCases,
  lockProbe,
  mysqlNames,
  outcomes,
  precedenceCases,
  renameProbe,
  semanticProbe,
  sessionProbe,
  setOperationCases,
  setOperationProbe,
  systemDatabases,
} from "./native/probes.ts";
import {
  buildFromSource,
  cacheDirectory,
  ensureServer,
  externalCluster,
  mariadb,
  nativeServer,
  offReason,
  pinnedVersion,
  resolveServerConfig,
  serverUnavailable,
  serverVersion,
  startEmbedded,
} from "./native/server.ts";

const server = nativeServer();

/** A check against the native server, skipped with its reason under `UNCUTSQL_MARIADB=off`. */
const native = (name: string, body: (t: TestContext) => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

// ---------------------------------------------------------------------------
// 1. Version and settings (probe P1): always the first test.

const defaultSqlMode = [
  "STRICT_TRANS_TABLES",
  "ERROR_FOR_DIVISION_BY_ZERO",
  "NO_AUTO_CREATE_USER",
  "NO_ENGINE_SUBSTITUTION",
];

const defaultCharacterSetCollations = [
  "utf8mb3=utf8mb3_uca1400_ai_ci",
  "ucs2=ucs2_uca1400_ai_ci",
  "utf8mb4=utf8mb4_uca1400_ai_ci",
  "utf16=utf16_uca1400_ai_ci",
  "utf32=utf32_uca1400_ai_ci",
];

const modeSet = (value: unknown): string[] =>
  String(value)
    .split(",")
    .filter((mode) => mode !== "")
    .sort();

native(`the server is the pinned MariaDB ${pinnedVersion} with the assumed settings`, async (t) => {
  const row = await server.withDatabase(async (client) => {
    const [rows] = await client.query<RowDataPacket[]>(
      `SELECT VERSION() AS version, @@version_comment AS versionComment,
        @@GLOBAL.sql_mode AS globalSqlMode, @@SESSION.sql_mode AS sessionSqlMode,
        @@character_set_server AS characterSetServer, @@collation_server AS collationServer,
        @@character_set_collations AS characterSetCollations,
        @@default_storage_engine AS defaultStorageEngine,
        CAST(@@explicit_defaults_for_timestamp AS CHAR) AS explicitDefaultsForTimestamp,
        @@lower_case_table_names AS lowerCaseTableNames`,
    );
    return rows[0];
  });
  assert.ok(row !== undefined);
  t.diagnostic(`VERSION(): ${row["version"]}`);
  t.diagnostic(`version_comment: ${row["versionComment"]}`);
  t.diagnostic(`lower_case_table_names: ${row["lowerCaseTableNames"]}`);
  assert.equal(row["version"], serverVersion);
  assert.match(String(row["version"]), /^12\.3\.4.*-MariaDB/);
  assert.deepEqual(modeSet(row["globalSqlMode"]), [...defaultSqlMode].sort());
  assert.deepEqual(modeSet(row["sessionSqlMode"]), [...defaultSqlMode].sort());
  assert.deepEqual(
    modeSet(row["characterSetCollations"]),
    [...defaultCharacterSetCollations].sort(),
  );
  assert.deepEqual(
    {
      characterSetServer: row["characterSetServer"],
      collationServer: row["collationServer"],
      defaultStorageEngine: row["defaultStorageEngine"],
      explicitDefaultsForTimestamp: row["explicitDefaultsForTimestamp"],
    },
    {
      characterSetServer: "utf8mb4",
      collationServer: "utf8mb4_uca1400_ai_ci",
      defaultStorageEngine: "InnoDB",
      explicitDefaultsForTimestamp: "ON",
    },
  );
});

native("the embedded server listens on its socket only", async (t) => {
  const cluster = await server.cluster();
  if (server.config.kind !== "embedded") {
    return;
  }
  assert.ok(cluster.directory !== undefined && existsSync(cluster.directory));
  const row = await server.withDatabase(async (client) => {
    const [rows] = await client.query<RowDataPacket[]>(
      "SELECT @@skip_networking AS skipNetworking, @@socket AS socket",
    );
    return rows[0];
  });
  assert.equal(Number(row?.["skipNetworking"]), 1);
  assert.equal(row?.["socket"], cluster.socket);
  t.diagnostic(`embedded MariaDB startup: ${Math.round(cluster.startupMs)} ms`);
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

// ---------------------------------------------------------------------------
// 2. Word lists (ADR 0012, Decision 7): KEYWORDS has no RESERVED column, so reserved-ness is
// checked per word.

const nameLike = /^[A-Za-z_][A-Za-z0-9_]*$/;

native("INFORMATION_SCHEMA.KEYWORDS without operators equals the grammar's words", async () => {
  const words = await server.withDatabase(async (client) => {
    const [rows] = await client.query<RowDataPacket[]>(
      "SELECT WORD AS word FROM INFORMATION_SCHEMA.KEYWORDS",
    );
    return rows.map((row) => String(row["word"]).toUpperCase()).filter((w) => nameLike.test(w));
  });
  assert.deepEqual([...new Set(words)].sort(), [...grammar.lexicon.keywords].sort());
});

native("a keyword is reserved iff CREATE TEMPORARY TABLE t (<word> INT) fails", async () => {
  const refused = await server.withDatabase(async (client) => {
    const result: string[] = [];
    for (const word of grammar.lexicon.keywords) {
      try {
        // A temporary table has the same grammar as CREATE TABLE and creates no file (P4).
        await client.query(`CREATE TEMPORARY TABLE t (${word} INT)`);
        await client.query("DROP TEMPORARY TABLE t");
      } catch {
        result.push(word);
      }
    }
    return result;
  });
  assert.deepEqual(refused.sort(), [...grammar.lexicon.reserved].sort());
});

// ---------------------------------------------------------------------------
// Probes P2–P20 (ADR 0012, Decision 7), each in a fresh database. The expected values are the
// observations of the "Probe results (DIA-11-3)" amendment, so a server change fails here.

const probe = (
  name: string,
  body: (client: Connection) => Promise<unknown>,
  expected: unknown,
): void => {
  native(name, async () => {
    assert.deepEqual(await server.withDatabase(body), expected);
  });
};

const cases = (statements: Readonly<Record<string, string>>) => (client: Connection) =>
  outcomes(client, Object.keys(statements));

probe("P2: the session settings are accepted and read back", sessionProbe, expectedSession);
probe("P3: /*M! and /*! execute, /*+ and nesting", cases(commentCases), commentCases);
probe("P4: the reserved words among INFORMATION_SCHEMA.KEYWORDS", keywordProbe, expectedKeywords);
probe("P5: strings, double quotes, names and numbers", cases(lexicalCases), lexicalCases);
probe("P6: COLUMN_TYPE of every type of the closed list", columnTypeProbe, columnTypes);
probe("P7: the cast types of the subset", castProbe, castTypes);
probe("P8: operator precedence", cases(precedenceCases), precedenceCases);
probe("P8: set operators, LIMIT and OFFSET", setOperationProbe, setOperationCases);
probe(
  "P9: charsets, collations, aliases and charset-only declarations",
  charsetProbe,
  expectedCharsets,
);
probe(
  "P10: inline REFERENCES creates a foreign key",
  inlineReferencesProbe,
  expectedInlineReferences,
);
probe("P11: generated columns", generatedProbe, expectedGenerated);
probe(
  "P12: derived CHECK and foreign-key names, and their scope",
  checkNameProbe,
  expectedCheckNames,
);
probe("P14: renames", renameProbe, expectedRenames);
probe("P15: catalog columns, VIEW_DEFINITION and COLUMN_DEFAULT", catalogProbe, expectedCatalog);
probe("P16: implicit commits and statement atomicity", atomicityProbe, expectedAtomicity);
probe("P17: GET_LOCK across DDL and the name length", lockProbe, expectedLock);
probe("P20: ADR 0011's probes 2–14", semanticProbe, expectedSemantic);

native("P13: foreign-key keys and names against ADR 0010 fact 5", async () => {
  const observed = await server.withDatabase(foreignKeyProbe);
  assert.deepEqual(
    observed.naming.map((item) => item.foreignKeys),
    expectedForeignKeyNames,
  );
  // Every index name is the one `@uncutsql/mysql` derives, except the DESC-covered ones.
  assert.deepEqual(
    observed.naming.map((item) => item.indexes),
    foreignKeyNamingCases.map((sql, i) =>
      mysqlNames(sql).indexes.filter((name) => !descCoveredIndexes[i]!.includes(name)),
    ),
  );
  assert.deepEqual(observed.refusals, foreignKeyRefusalCases);
  assert.deepEqual(observed.formDependent, expectedFormDependence);
  assert.deepEqual(observed.examples, foreignKeyExamples);
  assert.deepEqual(observed.alterations, foreignKeyAlterations);
});

native("P18: mysql2 authentication, the charset option and -IGNORE_SPACE", async () => {
  const cluster = await server.cluster();
  const observed = await server.withDatabase(async (client) => {
    const [rows] = await client.query<RowDataPacket[]>("SELECT DATABASE() AS name");
    return clientProbe(cluster.connection(String(rows[0]?.["name"])));
  });
  // An external server's account may use another plugin.
  const { plugin, ...settings } = observed;
  const { plugin: expectedPlugin, ...expectedSettings } = expectedClient;
  assert.deepEqual(settings, expectedSettings);
  if (server.config.kind === "embedded") {
    assert.equal(plugin, expectedPlugin);
  }
});

native("P19: the system databases", async () => {
  const databases = await server.withDatabase(databaseProbe);
  for (const name of systemDatabases) {
    assert.ok(databases.includes(name), name);
  }
  if (server.config.kind === "embedded") {
    assert.deepEqual(databases, embeddedDatabases);
  }
});

// ---------------------------------------------------------------------------
// Configuration: the environment switches and the errors of a missing server.

test("configuration: the embedded server is the default", () => {
  assert.deepEqual(resolveServerConfig({}), { kind: "embedded" });
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MARIADB: "", UNCUTSQL_MARIADB_URL: " " }), {
    kind: "embedded",
  });
  // The MySQL variables do not select a MariaDB server.
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MYSQL: "off" }), { kind: "embedded" });
});

test("configuration: UNCUTSQL_MARIADB=off skips with a visible reason", () => {
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MARIADB: "off" }), {
    kind: "off",
    reason: "UNCUTSQL_MARIADB=off: native MariaDB tests are disabled (unset it to run them)",
  });
  assert.equal(
    resolveServerConfig({ UNCUTSQL_MARIADB: "off", UNCUTSQL_MARIADB_URL: "mariadb://u@h" }).kind,
    "off",
  );
  for (const bad of ["no", "on", "OFF"]) {
    assert.throws(
      () => resolveServerConfig({ UNCUTSQL_MARIADB: bad }),
      /UNCUTSQL_MARIADB must be "off" or unset/,
      bad,
    );
  }
  const off = nativeServer({ UNCUTSQL_MARIADB: "off" });
  assert.equal(off.skip, offReason);
  assert.equal(server.skip, process.env["UNCUTSQL_MARIADB"] === "off" ? offReason : false);
  return assert.rejects(off.cluster(), { message: offReason });
});

test("configuration: UNCUTSQL_MARIADB_URL selects an external server", () => {
  const url = "mariadb://user:se%40cret@db.example:3307";
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MARIADB_URL: url }), { kind: "external", url });
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MARIADB_URL: "mariadb://root@localhost/" }), {
    kind: "external",
    url: "mariadb://root@localhost/",
  });
  for (const bad of [
    "mysql://user@h",
    "postgres://user@h",
    "mariadb://h:3306",
    "mariadb://user@h/db",
    "mariadb://user@h?ssl=true",
    "not a url",
  ]) {
    assert.throws(
      () => resolveServerConfig({ UNCUTSQL_MARIADB_URL: bad }),
      /UNCUTSQL_MARIADB_URL must be mariadb:\/\/user\[:password\]@host\[:port\]/,
      bad,
    );
  }
  const cluster = externalCluster(url);
  assert.deepEqual(cluster.connection("uncutsql_1"), {
    database: "uncutsql_1",
    flags: ["-IGNORE_SPACE"],
    host: "db.example",
    multipleStatements: true,
    password: "se@cret",
    port: 3307,
    user: "user",
  });
  assert.equal(cluster.target("uncutsql_1"), "mariadb://user:se%40cret@db.example:3307/uncutsql_1");
  assert.equal(externalCluster("mariadb://root@localhost").connection().port, 3306);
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
      assert.match(
        error.message,
        /embedded MariaDB 12\.3\.4 server could not start: network unreachable/,
      );
      assert.match(error.message, /network access/);
      assert.match(error.message, /Xcode command-line tools and CMake/);
      assert.match(error.message, /UNCUTSQL_MARIADB_URL/);
      assert.match(error.message, /UNCUTSQL_MARIADB=off/);
      return true;
    },
  );
  assert.match(serverUnavailable(undefined, ["[ERROR] mariadbd: boom"]).message, /mariadbd: boom/);
});

// ---------------------------------------------------------------------------
// Downloader and source build: pinned archives, checksum, build failures and cache, without network
// access.

test("download: linux-x64 and darwin-arm64 are pinned by the SHA-256 of an official archive", () => {
  const linux = mariadb.archives["linux-x64"];
  const darwin = mariadb.archives["darwin-arm64"];
  assert.ok(linux !== undefined && darwin !== undefined);
  assert.equal(linux.file, "mariadb-12.3.4-linux-systemd-x86_64.tar.gz");
  assert.equal(linux.sha256, "26868ab54e3fffa822ffe433537e9c6dde0bdaa45f45a83ef43bd72e29b58baa");
  assert.equal(linux.build, undefined);
  assert.equal(darwin.file, "mariadb-12.3.4.tar.gz");
  assert.equal(darwin.sha256, "75aae4d48df905734e24a85b955bbcdc43f4b122b450bc4ad2bc92f5d1ac578d");
  assert.equal(darwin.build, buildFromSource);
  for (const archive of [linux, darwin]) {
    assert.match(archive.baseUrl ?? "", /^https:\/\/archive\.mariadb\.org\/mariadb-12\.3\.4\//);
  }
});

test("download: an unpinned platform fails with the remedy", async () => {
  await assert.rejects(ensureServer({ platform: "plan9-mips" }), (error: Error) => {
    assert.match(error.message, /No MariaDB 12\.3\.4 archive is pinned for platform plan9-mips/);
    assert.match(error.message, /UNCUTSQL_MARIADB_URL/);
    assert.match(error.message, /UNCUTSQL_MARIADB=off/);
    return true;
  });
});

const fakeFetch =
  (body: Uint8Array<ArrayBuffer>, calls: string[]): typeof fetch =>
  async (input) => {
    calls.push(String(input));
    return new Response(body);
  };

const failingFetch: typeof fetch = async () => {
  throw new TypeError("fetch failed");
};

/** A gzipped tarball holding one top-level directory with `files`. */
const tarball = async (
  root: string,
  files: readonly string[],
): Promise<Uint8Array<ArrayBuffer>> => {
  const source = join(root, "tar-source");
  for (const file of files) {
    mkdirSync(join(source, "mariadb-test", file, ".."), { recursive: true });
    writeFileSync(join(source, "mariadb-test", file), "");
  }
  const archive = join(root, "archive.tar.gz");
  const tar = spawnSync("tar", ["-czf", archive, "-C", source, "mariadb-test"]);
  assert.equal(tar.status, 0, String(tar.stderr));
  const body = new Uint8Array(readFileSync(archive));
  await rm(source, { recursive: true });
  await rm(archive);
  return body;
};

const withRoot = async (body: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "uncutsql-mariadb-test-"));
  try {
    await body(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
};

test("download: a failed download fails with the remedy", () =>
  withRoot(async (root) => {
    await assert.rejects(
      ensureServer({ fetch: failingFetch, platform: "darwin-arm64", root }),
      (error: Error) => {
        assert.match(
          error.message,
          /Could not download https:\/\/archive\.mariadb\.org\/mariadb-12\.3\.4\/source\/mariadb-12\.3\.4\.tar\.gz: TypeError: fetch failed/,
        );
        assert.match(error.message, /UNCUTSQL_MARIADB=off/);
        return true;
      },
    );
    assert.deepEqual(await readdir(root), []);
  }));

test("download: a checksum mismatch deletes the archive and fails", () =>
  withRoot(async (root) => {
    const calls: string[] = [];
    await assert.rejects(
      ensureServer({
        fetch: fakeFetch(new TextEncoder().encode("not a server"), calls),
        platform: "linux-x64",
        root,
      }),
      (error: Error) => {
        assert.match(error.message, /SHA-256 mismatch for mariadb-12\.3\.4-linux-systemd-x86_64/);
        assert.match(error.message, /UNCUTSQL_MARIADB_URL/);
        return true;
      },
    );
    assert.deepEqual(calls, [
      "https://archive.mariadb.org/mariadb-12.3.4/bintar-linux-systemd-x86_64/mariadb-12.3.4-linux-systemd-x86_64.tar.gz",
    ]);
    assert.deepEqual(await readdir(root), []);
  }));

test("download: a failing source build fails with the build output and the remedy", () =>
  withRoot(async (root) => {
    // A verified source archive without CMakeLists.txt: CMake configuration fails.
    const body = await tarball(root, ["README"]);
    const sha256 = createHash("sha256").update(body).digest("hex");
    const archives = { "test-x": { build: buildFromSource, file: "source.tar.gz", sha256 } };
    await assert.rejects(
      ensureServer({ archives, fetch: fakeFetch(body, []), platform: "test-x", root }),
      (error: Error) => {
        assert.match(error.message, /^Could not build MariaDB 12\.3\.4 from source\.tar\.gz: /);
        assert.match(error.message, /cmake/);
        assert.match(error.message, /Xcode command-line tools and CMake/);
        assert.match(error.message, /UNCUTSQL_MARIADB=off/);
        return true;
      },
    );
    assert.deepEqual(await readdir(root), []);
  }));

test("download: a build that produces no server fails with the remedy", () =>
  withRoot(async (root) => {
    const body = await tarball(root, ["README"]);
    const sha256 = createHash("sha256").update(body).digest("hex");
    const archives = { "test-x": { build: async () => {}, file: "source.tar.gz", sha256 } };
    await assert.rejects(
      ensureServer({ archives, fetch: fakeFetch(body, []), platform: "test-x", root }),
      /The build of source\.tar\.gz did not produce bin\/mariadbd\.[\s\S]*UNCUTSQL_MARIADB=off/,
    );
    assert.deepEqual(await readdir(root), []);
  }));

test("download: a built server tree is cached and reused without a new build", () =>
  withRoot(async (root) => {
    const body = await tarball(root, ["CMakeLists.txt"]);
    const sha256 = createHash("sha256").update(body).digest("hex");
    const builds: string[] = [];
    const build = async (paths: { source: string; target: string; work: string }) => {
      builds.push(paths.source);
      assert.ok(existsSync(join(paths.source, "CMakeLists.txt")));
      assert.deepEqual(await readdir(paths.work), []);
      mkdirSync(join(paths.target, "bin"), { recursive: true });
      writeFileSync(join(paths.target, "bin", "mariadbd"), "");
    };
    const calls: string[] = [];
    const options = {
      archives: { "test-x": { build, file: "source.tar.gz", sha256 } },
      fetch: fakeFetch(body, calls),
      platform: "test-x",
      root,
    };
    const first = await ensureServer(options);
    assert.equal(first, cacheDirectory("test-x", root));
    assert.equal(first, join(root, "12.3.4-test-x"));
    assert.ok(existsSync(join(first, "bin", "mariadbd")));
    assert.equal(await ensureServer(options), first);
    assert.equal(calls.length, 1);
    assert.equal(builds.length, 1);
    assert.deepEqual(await readdir(root), ["12.3.4-test-x"]);
  }));
