import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Connection } from "mysql2/promise";

import { resolveServerConfig } from "@uncutsql/mysql/native-testing";
import type { MysqlCluster } from "@uncutsql/mysql/native-testing";

import { analyzeCatalog } from "../src/analyze.ts";
import { catalogProblems } from "../src/catalog.ts";
import type { Catalog, Item, NativeFiles } from "../src/catalog.ts";
import {
  cloneDirectoryFor,
  connectionOrError,
  embeddedCheck,
  isExpectedRejection,
  ownProbeProblems,
  prepareProbe,
  renderNativeSql,
  spareRoomProblem,
  transactionProblem,
  waitForUndoTruncation,
} from "../src/mysql-native.ts";
import { snapshotServer, stateDifferences } from "../src/mysql-state.ts";
import positiveCatalog from "./fixtures/mysql-catalog.ts";
import { cloneCatalog, cloneTokenCatalog } from "./fixtures/mysql-clone.ts";
import explainConnectionCatalog from "./fixtures/mysql-explain-connection.ts";
import killCatalog from "./fixtures/mysql-kill.ts";
import mutationCatalog from "./fixtures/mysql-mutation.ts";
import nativeCatalog from "./fixtures/mysql-native.ts";
import ownRejectionCatalog from "./fixtures/mysql-own-rejection.ts";
import passwordCatalog from "./fixtures/mysql-password.ts";
import rejectionTransportCatalog from "./fixtures/mysql-rejection-transport.ts";
import restartCatalog from "./fixtures/mysql-restart.ts";
import xaCatalog from "./fixtures/mysql-xa.ts";

const cli = new URL("../src/validate.ts", import.meta.url).pathname;
const fixture = new URL("./fixtures/mysql-catalog.ts", import.meta.url).pathname;

test("oneDocument checks bit 0 of serverStatus", () => {
  assert.equal(transactionProblem(true, 3), undefined);
  assert.equal(transactionProblem(true, 16_387), undefined);
  assert.equal(transactionProblem(false, 2), undefined);
  assert.equal(
    transactionProblem(false, 3),
    "the setup leaves a transaction open but oneDocument is not set",
  );
  assert.equal(
    transactionProblem(true, 2),
    "oneDocument is set but the setup leaves no transaction open",
  );
});

test("waitForUndoTruncation polls until no undo tablespace is inactive, then times out naming them", async () => {
  // A mock connection whose INNODB_TABLESPACES read returns the given names, then the last list.
  const client = (reads: readonly (readonly string[])[]) => {
    let call = 0;
    return {
      query: async (sql: string) => {
        assert.match(sql, /SPACE_TYPE = 'Undo' AND STATE = 'inactive'/);
        const names = reads[Math.min(call++, reads.length - 1)] ?? [];
        return [names.map((NAME) => ({ NAME }))];
      },
    } as unknown as Connection;
  };
  const fast = { pollMs: 1, timeoutMs: 1_000 };
  assert.equal(await waitForUndoTruncation(client([[]]), "s / i", fast), undefined);
  assert.equal(
    await waitForUndoTruncation(
      client([["cov_undo_a"], ["cov_undo_a", "cov_undo_b"], []]),
      "s / i",
      fast,
    ),
    undefined,
    "the barrier clears once the truncation finishes (STATE leaves 'inactive')",
  );
  const problem = await waitForUndoTruncation(client([["cov_undo_stuck"]]), "s / i", {
    pollMs: 1,
    timeoutMs: 20,
  });
  assert.match(problem ?? "", /s \/ i/);
  assert.match(problem ?? "", /20 ms/);
  assert.match(problem ?? "", /cov_undo_stuck/);
});

test("isExpectedRejection accepts unmapped server refusals and still refuses transport errors", () => {
  // errno 6006 / sqlState '0A000' / sqlMessage with no code: mysql2 does not map this refusal
  // yet, but it is a genuine mysqld refusal ("EXPLAIN INTO does not support implicit FORMAT",
  // the 2026-12-19 native EXPLAIN/replication experiment).
  assert.equal(
    isExpectedRejection({
      errno: 6006,
      message: "EXPLAIN INTO does not support implicit FORMAT.",
      sqlMessage: "EXPLAIN INTO does not support implicit FORMAT.",
      sqlState: "0A000",
    }),
    true,
  );
  // The code-absent fallback still requires the server packet fields: errno + sqlState without
  // sqlMessage is not enough.
  assert.equal(isExpectedRejection({ errno: 6006, sqlState: "0A000" }), false);
  // The ER_ code path is retained.
  assert.equal(
    isExpectedRejection({ code: "ER_BAD_FIELD_ERROR", errno: 1054, sqlState: "42S22" }),
    true,
  );
  // A driver or transport error with a numeric errno but no sqlState is not a server refusal.
  assert.equal(isExpectedRejection({ code: "ECONNREFUSED", errno: 2002 }), false);
  assert.equal(isExpectedRejection({ errno: 2002 }), false);
  // A non-ER_ string code stays excluded even with errno and sqlState (disconnect shapes).
  assert.equal(
    isExpectedRejection({ code: "PROTOCOL_CONNECTION_LOST", errno: 2013, sqlState: "08S01" }),
    false,
  );
  // Interrupted or killed sessions are still not expected rejections (KILL handling unchanged).
  assert.equal(
    isExpectedRejection({ code: "ER_QUERY_INTERRUPTED", errno: 1317, sqlState: "70100" }),
    false,
  );
  assert.equal(
    isExpectedRejection({ code: "ER_QUERY_INTERRUPTED", errno: 1317, sqlState: "HY000" }),
    false,
  );
  assert.equal(
    isExpectedRejection({ code: "ER_CONNECTION_KILLED", errno: 1927, sqlState: "HY000" }),
    false,
  );
  // Killed or interrupted sessions stay excluded by numeric errno even when mysql2 leaves the
  // code unmapped, so the code-absent fallback cannot turn them into expected rejections.
  assert.equal(
    isExpectedRejection({
      code: "ER_SESSION_WAS_KILLED",
      errno: 3169,
      sqlMessage: "Session was killed",
      sqlState: "HY000",
    }),
    false,
  );
  assert.equal(
    isExpectedRejection({ errno: 3169, sqlMessage: "Session was killed", sqlState: "HY000" }),
    false,
  );
  assert.equal(
    isExpectedRejection({
      errno: 1317,
      sqlMessage: "Query execution was interrupted",
      sqlState: "HY000",
    }),
    false,
  );
  // A disconnect errno never passes the code-absent fallback, even with server packet fields.
  assert.equal(
    isExpectedRejection({ errno: 2013, sqlMessage: "Lost connection", sqlState: "08S01" }),
    false,
  );
});

test("catalogProblems pins setupStatements and cleanupStatements to their string twins", () => {
  const catalogWith = (extra: Partial<Item>, dialect: Catalog["dialect"] = "mysql"): Catalog => ({
    dialect,
    engine: "engine",
    sections: [
      { items: [{ form: "f", probes: ["SELECT 1;"], reference: "r", ...extra }], title: "s" },
    ],
  });
  // Arrays without their string twin are a mistake, for setup and cleanup alike.
  assert.deepEqual(catalogProblems(catalogWith({ setupStatements: ["SELECT 1"] })), [
    "setupStatements without setup in s / f",
  ]);
  assert.deepEqual(catalogProblems(catalogWith({ cleanupStatements: ["SELECT 1"] })), [
    "cleanupStatements without cleanup in s / f",
  ]);
  // Arrays that do not join back to the string with ";\n" are a mistake.
  assert.deepEqual(
    catalogProblems(catalogWith({ setup: "SELECT 1", setupStatements: ["SELECT 2"] })),
    ["setup does not match setupStatements in s / f"],
  );
  assert.deepEqual(
    catalogProblems(
      catalogWith({ cleanup: "SELECT 1", cleanupStatements: ["SELECT 2", "SELECT 3"] }),
    ),
    ["cleanup does not match cleanupStatements in s / f"],
  );
  // Matching twins are sound: statements carry no trailing semicolon and join with ";\n".
  assert.deepEqual(
    catalogProblems(
      catalogWith({
        cleanup: "SELECT 1",
        cleanupStatements: ["SELECT 1"],
        setup: "SELECT 1;\nSELECT 2",
        setupStatements: ["SELECT 1", "SELECT 2"],
      }),
    ),
    [],
  );
  // The arrays are MySQL-only, like ownServer.
  assert.deepEqual(
    catalogProblems(
      catalogWith({ setup: "SELECT 1", setupStatements: ["SELECT 1"] }, "postgresql"),
    ),
    ["setupStatements outside the MySQL catalog in s / f"],
  );
});

test("catalogProblems validates native workspaces, path tokens and ownServerArgs", () => {
  const catalogWith = (extra: Partial<Item>, dialect: Catalog["dialect"] = "mysql"): Catalog => ({
    dialect,
    engine: "engine",
    sections: [
      { items: [{ form: "f", probes: ["SELECT 1;"], reference: "r", ...extra }], title: "s" },
    ],
  });
  assert.deepEqual(
    catalogProblems(
      catalogWith({
        nativeFiles: { inputs: { "data.tsv": "1\n" }, outputs: ["out.txt"] },
        ownServer: "disposable",
        ownServerArgs: ["--gtid-mode=ON"],
        probes: ["SELECT '{{secureFilePriv}}';"],
      }),
    ),
    [],
  );
  assert.match(
    catalogProblems(catalogWith({ ownServerArgs: ["--gtid-mode=ON"] })).join("\n"),
    /ownServerArgs without ownServer/,
  );
  assert.match(
    catalogProblems(
      catalogWith({ nativeFiles: { inputs: { "data.tsv": "1\n" } } }, "postgresql"),
    ).join("\n"),
    /nativeFiles outside the MySQL catalog/,
  );
  const invalidPaths = catalogProblems(
    catalogWith({
      nativeFiles: {
        inputs: {
          "../escape": "x",
          "/absolute": "x",
          "a//b": "x",
          "a\\b": "x",
          "C:data.tsv": "x",
          "sub/data.tsv": "x",
        },
        outputs: ["../escape"],
      },
    }),
  ).join("\n");
  assert.match(invalidPaths, /invalid native input path/);
  assert.match(invalidPaths, /invalid native input path "sub\/data\.tsv"/);
  assert.match(invalidPaths, /invalid native input path "C:data\.tsv"/);
  assert.match(invalidPaths, /invalid native output path/);
  assert.match(invalidPaths, /duplicates input/);
  assert.match(
    catalogProblems(catalogWith({ probes: ["SELECT '{{cloneDirectory}}';"] })).join("\n"),
    /\{\{cloneDirectory\}\} without ownServer/,
  );
  assert.match(
    catalogProblems(catalogWith({ probes: ["SELECT '{{probeDataDirectory}}';"] })).join("\n"),
    /\{\{probeDataDirectory\}\} without ownServer/,
  );
  assert.match(
    catalogProblems(catalogWith({ setup: "SET @cov_dir = '{{probeDataDirectory}}';" })).join("\n"),
    /\{\{probeDataDirectory\}\} without ownServer/,
  );
  assert.deepEqual(
    catalogProblems(
      catalogWith({ ownServer: "disposable", probes: ["SELECT '{{probeDataDirectory}}';"] }),
    ),
    [],
  );
  assert.match(
    catalogProblems(
      catalogWith({ nativeFiles: { inputs: { "Data.tsv": "upper", "data.tsv": "lower" } } }),
    ).join("\n"),
    /native input path "data\.tsv" duplicates input "Data\.tsv"/,
  );
  const unicodeAliases = catalogProblems(
    catalogWith({
      nativeFiles: {
        inputs: { "Data.tsv": "input", "e\u0301.txt": "decomposed" },
        outputs: ["data.tsv", "\u00e9.txt"],
      },
    }),
  ).join("\n");
  assert.match(unicodeAliases, /native output path "data\.tsv" duplicates input "Data\.tsv"/);
  assert.match(unicodeAliases, /native output path "é\.txt" duplicates input "é\.txt"/);
});

test("native workspaces render paths, restrict LOCAL inputs and verify outputs", async () => {
  const escaped = renderNativeSql("SELECT '{{secureFilePriv}}', '{{secureFilePriv}}'", {
    "{{secureFilePriv}}": "/tmp/a'b\\c",
  });
  assert.equal(escaped.match(/a\\'b\\\\c/g)?.length, 2);
  const secure = await mkdtemp(join(tmpdir(), "uncutsql-native-workspace-test-"));
  try {
    const prepared = await prepareProbe(secure, {
      form: "files",
      nativeFiles: { inputs: { "data.tsv": "1\tone\n" }, outputs: ["out.txt"] },
      probes: ["SELECT 1"],
      reference: "r",
    });
    assert.ok(!(prepared instanceof Error));
    const directory = prepared.directory;
    assert.ok(directory !== undefined);
    assert.equal((await stat(join(directory, "data.tsv"))).isFile(), true);
    assert.equal(prepared.context.render("SELECT '{{secureFilePriv}}'"), `SELECT '${directory}'`);
    assert.match((await prepared.context.verifyOutputs?.()) ?? "", /out\.txt/);
    await writeFile(join(directory, "out.txt"), "one\n");
    assert.equal(await prepared.context.verifyOutputs?.(), undefined);
    const chunks: Buffer[] = [];
    const stream = prepared.context.infileStreamFactory?.(join(directory, "data.tsv"));
    assert.ok(stream !== undefined);
    for await (const chunk of stream) {
      chunks.push(chunk as Buffer);
    }
    assert.equal(Buffer.concat(chunks).toString("utf8"), "1\tone\n");
    const unknown = prepared.context.infileStreamFactory?.(join(directory, "unknown.txt"));
    assert.ok(unknown !== undefined);
    await assert.rejects(async () => {
      for await (const _chunk of unknown) {
        // The stream must fail instead of reading an undeclared host file.
      }
    }, /undeclared LOCAL INFILE path/);
    await prepared.dispose();
    await assert.rejects(stat(directory), { code: "ENOENT" });
  } finally {
    await rm(secure, { force: true, recursive: true });
  }
});

test("native workspaces reject case and Unicode aliases before writing", async () => {
  const secure = await mkdtemp(join(tmpdir(), "uncutsql-native-collision-test-"));
  try {
    const collisions: NativeFiles[] = [
      { inputs: { "Data.tsv": "upper", "data.tsv": "lower" } },
      { inputs: { "Data.tsv": "input" }, outputs: ["data.tsv"] },
      { inputs: { "e\u0301.txt": "decomposed", "\u00e9.txt": "composed" } },
      { inputs: { "e\u0301.txt": "input" }, outputs: ["\u00e9.txt"] },
    ];
    for (const nativeFiles of collisions) {
      const failure = await prepareProbe(secure, {
        form: "collision",
        nativeFiles,
        probes: ["SELECT 1"],
        reference: "r",
      });
      assert.ok(failure instanceof Error);
      assert.match(failure.message, /after case\/Unicode normalization/);
    }
    const escape = await prepareProbe(secure, {
      form: "escape",
      nativeFiles: { inputs: { "../data.tsv": "outside" } },
      probes: ["SELECT 1"],
      reference: "r",
    });
    assert.ok(escape instanceof Error);
    assert.equal(escape.message, 'native file path escapes its workspace: "../data.tsv"');
    assert.deepEqual(await readdir(secure), []);
  } finally {
    await rm(secure, { force: true, recursive: true });
  }
});

test("a second-connection id renders through prepareProbe replacements without a file workspace", async () => {
  const secure = await mkdtemp(join(tmpdir(), "uncutsql-second-connection-test-"));
  try {
    const prepared = await prepareProbe(
      secure,
      {
        form: "kill",
        probes: ["KILL QUERY @cov_kill_id;"],
        reference: "r",
        setup: "SET @cov_kill_id = {{secondConnectionId}};",
      },
      { "{{secondConnectionId}}": "42" },
    );
    assert.ok(!(prepared instanceof Error));
    assert.equal(prepared.directory, undefined);
    assert.equal(
      prepared.context.render("SET @cov_kill_id = {{secondConnectionId}};"),
      "SET @cov_kill_id = 42;",
    );
    assert.equal(prepared.context.render("KILL QUERY @cov_kill_id;"), "KILL QUERY @cov_kill_id;");
    await prepared.dispose();
  } finally {
    await rm(secure, { force: true, recursive: true });
  }
});

test("analyze renders {{secondConnectionId}} to the literal 1 for MySQL parse and replay", () => {
  const analyze = (dialect: Catalog["dialect"], item: Partial<Item> & { probes: string[] }) => {
    const catalog: Catalog = {
      dialect,
      engine: "engine",
      sections: [{ items: [{ form: "f", reference: "r", ...item }], title: "s" }],
    };
    return analyzeCatalog(catalog)[0]?.items[0];
  };
  // The raw token is not parseable SQL — before the render existed this probe measured
  // parsed: [false] — so a parsed token probe proves the render to the literal 1 happened.
  const tokenProbe = analyze("mysql", {
    probes: ["CREATE TABLE cov_{{secondConnectionId}} (a INT);"],
  });
  const literalProbe = analyze("mysql", { probes: ["CREATE TABLE cov_1 (a INT);"] });
  assert.deepEqual(tokenProbe?.parsed, [true]);
  assert.deepEqual(tokenProbe?.parsed, literalProbe?.parsed);
  assert.deepEqual(tokenProbe?.model, literalProbe?.model);
  // Top-level SELECT does not parse in this dialect, so the SELECT example proves render
  // equivalence instead: the token probe must behave exactly like its literal-1 twin.
  const tokenSelect = analyze("mysql", { probes: ["SELECT {{secondConnectionId}};"] });
  const literalSelect = analyze("mysql", { probes: ["SELECT 1;"] });
  assert.deepEqual(tokenSelect?.parsed, literalSelect?.parsed);
  assert.deepEqual(tokenSelect?.model, literalSelect?.model);
  // Rejects render too: the rendered reject parses, so the dialect does not refuse it.
  const tokenReject = analyze("mysql", {
    probes: ["CREATE TABLE cov_u (a INT);"],
    rejects: ["CREATE TABLE cov_{{secondConnectionId}} (a INT);"],
  });
  assert.deepEqual(tokenReject?.refused, [false]);
  // Setup rendering is used for replay: the raw token setup measured "blocked by setup" before the
  // render existed; rendered, the setup parses and the probe replays like the literal twin.
  const tokenSetup = analyze("mysql", {
    probes: ["CREATE TABLE cov_u (a INT);"],
    setup: "CREATE TABLE cov_{{secondConnectionId}} (a INT);",
  });
  const literalSetup = analyze("mysql", {
    probes: ["CREATE TABLE cov_u (a INT);"],
    setup: "CREATE TABLE cov_1 (a INT);",
  });
  assert.equal(tokenSetup?.model[0]?.outcome, "modelled");
  assert.deepEqual(tokenSetup?.model, literalSetup?.model);
  // SQLite and PostgreSQL keep the raw token byte-identical: no render outside MySQL.
  for (const dialect of ["sqlite", "postgresql"] as const) {
    const other = analyze(dialect, { probes: ["SELECT {{secondConnectionId}};", "SELECT 1;"] });
    assert.deepEqual(other?.parsed, [false, true]);
  }
});

test("clone destinations are fresh siblings of the disposable datadir", async () => {
  const work = await mkdtemp(join(tmpdir(), "uncutsql-clone-destination-test-"));
  try {
    const cluster = { datadir: join(work, "data"), directory: work } as MysqlCluster;
    const destination = await cloneDirectoryFor(cluster);
    assert.equal(destination, join(work, "clone"));
    await mkdir(destination);
    const assertFailure = async (target: MysqlCluster, expected: RegExp) => {
      const failure = await cloneDirectoryFor(target);
      assert.ok(failure instanceof Error);
      assert.match(failure.message, expected);
    };
    await assertFailure(cluster, /already exists/);
    await assertFailure(
      { datadir: work, directory: work } as MysqlCluster,
      /outside the source datadir/,
    );
    await assertFailure(
      { datadir: join(work, "data"), directory: join(work, "data", "..sibling") } as MysqlCluster,
      /outside the source datadir/,
    );
  } finally {
    await rm(work, { force: true, recursive: true });
  }
});

test("server-state differences name the source and the changed rows", () => {
  assert.deepEqual(
    stateDifferences(
      { "mysql.user": ["old"], "performance_schema.global_variables": ["same"] },
      { "mysql.user": ["new"], "performance_schema.global_variables": ["same"] },
    ),
    ["mysql.user: removed old", "mysql.user: added new"],
  );
});

test("snapshot hashes authentication secrets and detects same-row mutations", async () => {
  const snapshot = async (password: string) => {
    const client = {
      query: async (sql: string) => {
        if (sql === "SELECT * FROM mysql.user ORDER BY User, Host") {
          return [
            [
              {
                authentication_string: password,
                Host: "localhost",
                Select_priv: "Y",
                User: "root",
              },
            ],
          ];
        }
        return [[]];
      },
    } as unknown as Connection;
    return snapshotServer(client, "/tmp/server");
  };
  const before = await snapshot("cov_before_secret");
  const after = await snapshot("cov_after_secret");
  const differences = stateDifferences(before, after);
  assert.equal(differences.length, 2, differences.join("\n"));
  assert.ok(differences.every((difference) => difference.includes("mysql.user")));
  assert.ok(differences.every((difference) => difference.includes("sha256:")));
  assert.ok(!JSON.stringify(after).includes("cov_after_secret"));
  assert.notDeepEqual(before["mysql.user"], after["mysql.user"]);
});

test("snapshot redacts nested, global and persisted secrets but detects their changes", async () => {
  const snapshot = async (secret: string, theme: string, maxConnections: string) => {
    const client = {
      query: async (sql: string) => {
        if (sql === "SELECT * FROM mysql.user ORDER BY User, Host") {
          return [
            [
              {
                Host: "localhost",
                User: "root",
                User_attributes: JSON.stringify({
                  multifactor_authentication: [
                    { authentication_string: secret, plugin: "cov_plugin", root_pwd: secret },
                  ],
                  theme,
                }),
              },
            ],
          ];
        }
        if (sql.startsWith("SELECT * FROM performance_schema.global_variables")) {
          return [
            [
              {
                VARIABLE_NAME: "authentication_ldap_simple_bind_root_pwd",
                VARIABLE_VALUE: secret,
              },
              { VARIABLE_NAME: "max_connections", VARIABLE_VALUE: maxConnections },
              { VARIABLE_NAME: "report_password", VARIABLE_VALUE: secret },
            ],
          ];
        }
        if (sql.startsWith("SELECT * FROM performance_schema.persisted_variables")) {
          return [
            [
              { VARIABLE_NAME: "replica_pwd", VARIABLE_VALUE: secret },
              { VARIABLE_NAME: "source_password", VARIABLE_VALUE: secret },
            ],
          ];
        }
        return [[]];
      },
    } as unknown as Connection;
    return snapshotServer(client, "/tmp/server");
  };
  const before = await snapshot("cov_before_secret", "dark", "100");
  const after = await snapshot("cov_after_secret", "light", "200");
  const differences = stateDifferences(before, after).join("\n");
  for (const source of [
    "mysql.user",
    "performance_schema.global_variables",
    "performance_schema.persisted_variables",
  ]) {
    assert.match(differences, new RegExp(source.replaceAll(".", "\\.")));
  }
  assert.match(differences, /light/);
  assert.match(differences, /200/);
  assert.doesNotMatch(differences, /cov_before_secret|cov_after_secret/);
  assert.doesNotMatch(JSON.stringify(after), /cov_after_secret/);
  assert.deepEqual(await snapshot("cov_after_secret", "light", "200"), after);
});

test("tablespace allocation noise is ignored without hiding file-size changes", async () => {
  const snapshot = async (allocatedSize: number, fileSize: number) => {
    const client = {
      query: async (sql: string) => {
        if (sql.startsWith("SELECT * FROM INFORMATION_SCHEMA.INNODB_TABLESPACES")) {
          return [
            [
              {
                ALLOCATED_SIZE: allocatedSize,
                FILE_SIZE: fileSize,
                NAME: "mysql",
                SPACE: 1,
                STATE: "normal",
              },
            ],
          ];
        }
        return [[]];
      },
    } as unknown as Connection;
    return snapshotServer(client, "/tmp/server");
  };
  assert.deepEqual(stateDifferences(await snapshot(10, 10), await snapshot(20, 10)), []);
  assert.match(
    stateDifferences(await snapshot(10, 10), await snapshot(10, 20)).join("\n"),
    /information_schema\.INNODB_TABLESPACES/,
  );
});

test("a baseline without spare room in the mysql tablespace is a named problem", async () => {
  const problem = (freeExtents: number) =>
    spareRoomProblem({
      query: async () => [[{ freeExtents }]],
    } as unknown as Connection);
  assert.equal(await problem(8), undefined);
  assert.match((await problem(7)) ?? "", /7 free extents at the baseline, fewer than 8/);
});

test("ownServer probe outcomes do not hide disconnects or abnormal exits", () => {
  const disconnect = Object.assign(new Error("lost connection"), {
    code: "PROTOCOL_CONNECTION_LOST",
  });
  const sqlError = Object.assign(new Error("duplicate key"), {
    code: "ER_DUP_ENTRY",
    errno: 1062,
    sqlState: "23000",
  });
  const interrupted = Object.assign(new Error("Query execution was interrupted"), {
    code: "ER_QUERY_INTERRUPTED",
    errno: 1317,
    sqlState: "70100",
  });
  const base = {
    exitCode: 0,
    live: false,
    rejection: false,
    sql: "DO 0",
    timedOut: false,
    where: "section / item",
  };
  assert.deepEqual(
    ownProbeProblems({ ...base, error: disconnect, sql: "SHUTDOWN" }),
    [],
    "an accepted SHUTDOWN disconnect is a clean expected exit",
  );
  assert.match(
    ownProbeProblems({ ...base, error: disconnect, rejection: true, sql: "SHUTDOWN" }).join("\n"),
    /rejection probe may have executed/,
  );
  assert.match(ownProbeProblems({ ...base, error: new Error("boom") }).join("\n"), /probe: boom/);
  assert.deepEqual(
    ownProbeProblems({
      ...base,
      error: sqlError,
      live: true,
      rejection: true,
    }),
    [],
    "a normal SQL error is the expected rejection while the server remains live",
  );
  assert.match(
    ownProbeProblems({ ...base, error: interrupted, live: true, rejection: true }).join("\n"),
    /Query execution was interrupted/,
  );
  assert.match(
    ownProbeProblems({ ...base, error: disconnect, live: true, rejection: true }).join("\n"),
    /probe: lost connection/,
  );
  assert.deepEqual(
    ownProbeProblems({
      ...base,
      error: disconnect,
      expectedRestart: true,
      live: true,
      sql: "RESTART",
    }),
    [],
    "a supervised RESTART disconnect is expected once the replacement is live",
  );
  assert.match(
    ownProbeProblems({
      ...base,
      error: disconnect,
      expectedRestart: true,
      live: true,
      rejection: true,
      sql: "RESTART",
    }).join("\n"),
    /probe: lost connection/,
    "a restart accepted as a rejection probe is still a failure",
  );
  for (const code of ["PROTOCOL_SEQUENCE_TIMEOUT", "PROTOCOL_PARSER_ERROR"]) {
    const protocolError = Object.assign(new Error(code), { code });
    assert.match(
      ownProbeProblems({ ...base, error: protocolError, live: true, rejection: true }).join("\n"),
      new RegExp(code),
    );
  }
  assert.match(
    ownProbeProblems({ ...base, expectedRestart: true, sql: "RESTART" }).join("\n"),
    /exited with code 0/,
  );
  assert.match(
    ownProbeProblems({ ...base, sql: "CLONE LOCAL DATA DIRECTORY = '/tmp/clone'" }).join("\n"),
    /exited with code 0/,
  );
  assert.match(ownProbeProblems(base).join("\n"), /exited with code 0/);
  assert.match(
    ownProbeProblems({ ...base, rejection: true }).join("\n"),
    /rejection probe did not refuse/,
  );
  assert.deepEqual(ownProbeProblems({ ...base, sql: "SHUTDOWN" }), []);
  assert.match(
    ownProbeProblems({ ...base, live: true, sql: "SHUTDOWN" }).join("\n"),
    /still live after SHUTDOWN/,
  );
  assert.match(ownProbeProblems({ ...base, exitCode: 16 }).join("\n"), /exited with code 16/);
  assert.match(ownProbeProblems({ ...base, exitCode: 1 }).join("\n"), /exited with code 1/);
  const rejectedCrash = ownProbeProblems({
    ...base,
    error: sqlError,
    exitCode: 1,
    rejection: true,
  });
  assert.equal(rejectedCrash.length, 1);
  assert.match(rejectedCrash[0]!, /exited with code 1/);
});

test("connection failures are returned to the caller instead of aborting the check", async () => {
  const socket = join(tmpdir(), `uncutsql-missing-${process.pid}.sock`);
  const cluster = {
    connection: () => ({ socketPath: socket, user: "root" }),
    socket,
  } as unknown as MysqlCluster;
  const result = await connectionOrError(cluster);
  if (result instanceof Error) {
    assert.match(result.message, /ENOENT|ECONNREFUSED/);
  } else {
    result.destroy();
    assert.fail("the missing socket unexpectedly accepted a connection");
  }
});

test("mysql-native refuses off and an external URL before starting a server", () => {
  for (const [variable, value, expected] of [
    ["UNCUTSQL_MYSQL", "off", /UNCUTSQL_MYSQL=off/],
    ["UNCUTSQL_MYSQL_URL", "mysql://root@localhost", /unset UNCUTSQL_MYSQL_URL/],
  ] as const) {
    const env = { ...process.env };
    delete env.UNCUTSQL_MYSQL;
    delete env.UNCUTSQL_MYSQL_URL;
    env[variable] = value;
    const result = spawnSync(process.execPath, [cli, "mysql", fixture], {
      encoding: "utf8",
      env,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /the MySQL probes run only on the embedded server/);
    assert.match(result.stderr, expected);
  }
});

const config = resolveServerConfig(process.env);
const skip = config.kind === "embedded" ? false : "this test requires the embedded MySQL server";

test("the positive MySQL fixture passes natively", { skip, timeout: 180_000 }, async () => {
  const check = await embeddedCheck(positiveCatalog, () => {});
  assert.equal(check.server, "8.4.13.1");
  assert.deepEqual(check.failures, []);
});

test(
  "a sweep leak is named and the template is restored before cleanup and ownServer",
  { skip, timeout: 180_000 },
  async () => {
    const check = await embeddedCheck(nativeCatalog, () => {});
    assert.equal(check.failures.length, 1, check.failures.join("\n"));
    assert.match(check.failures[0]!, /native \/ sweep failure/);
    assert.match(check.failures[0]!, /mysql\.user/);
  },
);

test(
  "a password mutation is detected without exposing the secret and restored",
  { skip, timeout: 180_000 },
  async () => {
    const check = await embeddedCheck(mutationCatalog, () => {});
    assert.equal(check.failures.length, 1, check.failures.join("\n"));
    assert.match(check.failures[0]!, /password mutation/);
    assert.match(check.failures[0]!, /mysql\.user/);
    assert.doesNotMatch(check.failures.join("\n"), /cov_new_password/);
  },
);

test(
  "a prepared XA transaction is detected and the same XID works after restore",
  { skip, timeout: 180_000 },
  async () => {
    const check = await embeddedCheck(xaCatalog, () => {});
    assert.equal(check.failures.length, 1, check.failures.join("\n"));
    assert.match(check.failures[0]!, /prepared XA leak/);
    assert.match(check.failures[0]!, /xa_recover/);
  },
);

test(
  "an ordinary rejection cannot hide a session-killing transport error",
  { skip, timeout: 180_000 },
  async () => {
    const check = await embeddedCheck(rejectionTransportCatalog, () => {});
    assert.equal(check.failures.length, 1, check.failures.join("\n"));
    assert.match(check.failures[0]!, /rejection transport/);
    assert.match(check.failures[0]!, /KILL CONNECTION_ID/);
  },
);

test(
  "CLONE LOCAL DATA DIRECTORY completes on an ownServer and leaves a full datadir",
  { skip, timeout: 180_000 },
  async () => {
    const work = await mkdtemp(join(tmpdir(), "uncutsql-mysql-clone-test-"));
    const cloneDirectory = join(work, "clone");
    try {
      const check = await embeddedCheck(cloneCatalog(cloneDirectory), () => {});
      assert.deepEqual(check.failures, []);
      const entries = await readdir(cloneDirectory);
      for (const expected of ["#clone", "mysql.ibd", "undo_001"]) {
        assert.ok(entries.includes(expected), `${expected} missing from ${entries.join(", ")}`);
      }
    } finally {
      await rm(work, { force: true, recursive: true });
    }
  },
);

test(
  "a failed token-based CLONE setup is not obscured by clone verification failures",
  { skip, timeout: 180_000 },
  async () => {
    const check = await embeddedCheck(
      cloneTokenCatalog("INSTALL PLUGIN clone SONAME 'uncutsql_missing_clone.so';"),
      () => {},
    );
    assert.equal(check.failures.length, 1, check.failures.join("\n"));
    assert.match(check.failures[0]!, /setup:/);
    assert.match(check.failures[0]!, /uncutsql_missing_clone\.so/);
    assert.doesNotMatch(check.failures.join("\n"), /clone_status|clone verification/);
  },
);

test("KILL probes run against a real second session", { skip, timeout: 180_000 }, async () => {
  const check = await embeddedCheck(killCatalog, () => {});
  assert.deepEqual(check.failures, []);
});

test(
  "EXPLAIN FOR CONNECTION explains the second session's live query",
  { skip, timeout: 180_000 },
  async () => {
    const check = await embeddedCheck(explainConnectionCatalog, () => {});
    assert.deepEqual(check.failures, []);
  },
);

test(
  "ownServer password changes keep readiness on the still-authenticated session",
  { skip, timeout: 180_000 },
  async () => {
    const check = await embeddedCheck(passwordCatalog, () => {});
    assert.deepEqual(check.failures, []);
  },
);

test(
  "RESTART exits 16, is supervised and accepts cleanup on the replacement",
  { skip, timeout: 180_000 },
  async () => {
    const check = await embeddedCheck(restartCatalog, () => {});
    assert.deepEqual(check.failures, []);
  },
);

test(
  "an ownServer rejection cannot hide a clean SHUTDOWN exit",
  { skip, timeout: 180_000 },
  async () => {
    const check = await embeddedCheck(ownRejectionCatalog, () => {});
    assert.equal(check.failures.length, 1, check.failures.join("\n"));
    assert.match(check.failures[0]!, /SHUTDOWN rejection/);
    assert.match(check.failures[0]!, /rejection probe|accepts the rejection probe/);
  },
);
