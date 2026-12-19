import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Connection } from "mysql2/promise";

import { resolveServerConfig } from "@uncutsql/mysql/native-testing";
import type { MysqlCluster } from "@uncutsql/mysql/native-testing";

import {
  connectionOrError,
  embeddedCheck,
  ownProbeProblems,
  transactionProblem,
} from "../src/mysql-native.ts";
import { snapshotServer, stateDifferences } from "../src/mysql-state.ts";
import positiveCatalog from "./fixtures/mysql-catalog.ts";
import { cloneCatalog } from "./fixtures/mysql-clone.ts";
import mutationCatalog from "./fixtures/mysql-mutation.ts";
import nativeCatalog from "./fixtures/mysql-native.ts";
import ownRejectionCatalog from "./fixtures/mysql-own-rejection.ts";
import rejectionTransportCatalog from "./fixtures/mysql-rejection-transport.ts";
import restartCatalog from "./fixtures/mysql-restart.ts";
import xaCatalog from "./fixtures/mysql-xa.ts";

const cli = new URL("../src/validate.ts", import.meta.url).pathname;
const fixture = new URL("./fixtures/mysql-catalog.ts", import.meta.url).pathname;

test("openTransaction checks bit 0 of serverStatus", () => {
  assert.equal(transactionProblem(true, 3), undefined);
  assert.equal(transactionProblem(true, 16_387), undefined);
  assert.equal(transactionProblem(false, 2), undefined);
  assert.equal(
    transactionProblem(false, 3),
    "the setup leaves a transaction open but openTransaction is not set",
  );
  assert.equal(
    transactionProblem(true, 2),
    "openTransaction is set but the setup leaves no transaction open",
  );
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
