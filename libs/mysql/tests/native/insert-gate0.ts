// MYF-05 Gate0 test-only probe. Registered conditionally by native.test.ts; this module never
// constructs a server, imports the MySQL driver, calls apply, or uses withDatabase.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import mysql from "mysql2/promise";
import type {
  Connection,
  ConnectionOptions,
  QueryResult,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise";

import { quoteName, serverVersion } from "./server.ts";
import type { Cluster, NativeServer } from "./server.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const CODE_HEAD = "2b920402bbc1dc1f5892d3be6162c20130411b9d";
const BASELINE_HEAD = "c8e0846888af05f6cc689861226321c7b4b4086f";
const INPUT_FILES = [
  "cases.mjs",
  "capture-replay.mts",
  "input-checks.mts",
  "run-gate0.sh",
] as const;

/** Values accepted by the existing mysql2 query API and used by the Gate0 evidence queries. */
export type SqlValue =
  | bigint
  | boolean
  | Buffer
  | Date
  | null
  | number
  | string
  | Uint8Array
  | undefined;

/** One labeled error, retained in primary-first order. */
export interface Failure {
  readonly error: unknown;
  readonly label: string;
}

/** The durable state of one exact run-owned database name. */
export interface OwnedRecord {
  readonly name: string;
  readonly quoted: string;
  readonly state: "absent-verified" | "cleanup-required" | "created" | "intended";
}

/** Injected connection operations, allowing pure failure-injection tests of the actual helper. */
export interface OwnedDatabaseAdapter<C> {
  connect: (database: string | undefined) => Promise<C>;
  destroy: (client: C) => void;
  end: (client: C) => Promise<void>;
  query: (client: C, sql: string, values: readonly SqlValue[] | undefined) => Promise<unknown>;
  record: (record: OwnedRecord) => unknown | Promise<unknown>;
  verifyAbsent: (client: C, exactRecordedName: string) => Promise<void>;
}

interface Diagnostic {
  readonly code: string;
  readonly column?: string;
  readonly message: string;
  readonly missing?: { readonly column: string; readonly table: { readonly name: string } };
  readonly side: "after";
  readonly statement: number;
  readonly table: { readonly name: string };
}

interface Expected {
  readonly callbacks: { readonly onDataStatement: number; readonly onExternalUse: number };
  readonly diagnostics: readonly Diagnostic[];
  readonly expectedPrints: readonly string[];
  readonly flowCount: number;
  readonly ok: {
    readonly affectedRows: number;
    readonly warnings: readonly {
      readonly code: number;
      readonly level: string;
      readonly message: string;
    }[];
    readonly warningStatus: number;
  } | null;
  readonly printCount: number;
  readonly rawError: { readonly code: string; readonly errno: number } | null;
  readonly readback: {
    readonly columns: readonly string[];
    readonly nullColumns: readonly string[];
    readonly values: readonly (string | null)[];
  } | null;
  readonly rowCount: number;
  readonly status: "raw-only" | "refused" | "success";
  readonly useCount: number;
}

interface Gate0Case {
  readonly captureLane: "callback-control" | "producer" | "producer-refusal" | null;
  readonly columnTypes?: readonly { readonly name: string; readonly type: string }[];
  readonly controlTable: string | null;
  readonly databaseRole?: "later-ddl-failure" | "later-ddl-prefix";
  readonly ddl: string;
  readonly expected: Expected;
  readonly id: string;
  readonly literal: string | null;
  readonly nativeLanes: readonly string[];
  readonly prefixSource: string | null;
  readonly rawSql: string | null;
  readonly signedness: "signed" | "unsigned" | null;
  readonly source: string | null;
  readonly table: string;
  readonly type: string | null;
  readonly value: string | null;
}

interface CaptureCase {
  readonly callbacks: { readonly onDataStatement: number; readonly onExternalUse: number };
  readonly canonicalCaseSha256: string;
  readonly canonicalReparse: readonly {
    readonly byteIdentical: boolean;
    readonly fullInputConsumed: boolean;
    readonly print: string;
    readonly reprint: string;
  }[];
  readonly ddlSha256: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly expected: Expected;
  readonly flows: readonly unknown[];
  readonly id: string;
  readonly lane: "callback-control" | "producer" | "producer-refusal";
  readonly prints: readonly string[];
  readonly schema: unknown;
  readonly source: string;
  readonly sourceSha256: string;
  readonly status: "refused" | "success";
  readonly uses: readonly {
    readonly kind: string;
    readonly print: string;
    readonly target?: { readonly name?: string };
  }[];
}

interface CaptureFile {
  readonly algorithm: string;
  readonly baselineHead: string;
  readonly canonicalAlgorithm: string;
  readonly caseIdentities: readonly {
    readonly canonicalCaseSha256: string;
    readonly captureLane: Gate0Case["captureLane"];
    readonly ddlSha256: string;
    readonly id: string;
    readonly nativeLanes: readonly string[];
    readonly rawSqlSha256: string | null;
    readonly sourceSha256: string | null;
    readonly status: Expected["status"];
  }[];
  readonly cases: readonly CaptureCase[];
  readonly codeHead: string;
  readonly defectCount: number;
  readonly executionHead: string;
  readonly executionTreeId: string;
  readonly inputManifestSha256: string;
  readonly laterDdl: {
    readonly byteIdenticalPrefix: boolean;
    readonly failureId: string;
    readonly failurePrefixSha256: string;
    readonly prefixId: string;
    readonly prefixSha256: string;
    readonly suffixSha256: string;
  };
  readonly printOracleSources: Readonly<Record<string, string>>;
  readonly status: "complete";
}

export interface RunDatabases {
  readonly laterDdlFailure: string;
  readonly laterDdlPrefix: string;
  readonly main: string;
}

interface RunOwner {
  readonly captureSha256: string;
  readonly databases: RunDatabases;
  readonly evidenceDir: string;
  readonly head: string;
  readonly inputManifestPath: string;
  readonly nativeRunAuthorized: boolean;
  readonly remoteRoot: string;
  readonly runId: string;
  readonly tree: string;
  readonly workDir: string;
}

interface VerifiedInputs {
  readonly capture: CaptureFile;
  readonly cases: readonly Gate0Case[];
}

interface VerifyOptions {
  readonly capturePath: string;
  readonly captureSha256: string;
  readonly evidenceDir: string;
  readonly executionHead: string;
  readonly executionTreeId: string;
  readonly inputManifestPath: string;
  readonly phaseAReviewPath: string;
  readonly workDir: string;
}

interface InputChecksModule {
  readonly verifyCaptureFile: (options: VerifyOptions) => Promise<unknown>;
}

interface NativeRun {
  readonly capture: CaptureFile;
  readonly captureSha256: string;
  readonly cases: readonly Gate0Case[];
  readonly databases: RunDatabases;
  readonly evidenceDir: string;
  readonly head: string;
  readonly inputManifestPath: string;
  readonly runId: string;
  readonly tree: string;
  readonly workDir: string;
}

interface CaseObservation {
  capturedPrints?: readonly string[];
  readonly caseId: string;
  readonly database: string;
  readonly databaseRole: string;
  readonly lanes: string[];
  readonly outcomes: unknown[];
  readback?: unknown;
  unchangedControl?: unknown;
}

const env = (name: string): string => {
  const value = process.env[name];
  assert.ok(value !== undefined && value !== "", `${name} is required`);
  return value;
};

const sha256 = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

/** Complete exact DB set derived independently from the 24-hex run token. */
export const databasesForRunToken = (runToken: string): RunDatabases => {
  assert.match(runToken, /^[0-9a-f]{24}$/);
  const main = `myf05_gate0_${runToken}`;
  return {
    laterDdlFailure: `${main}_failure`,
    laterDdlPrefix: `${main}_prefix`,
    main,
  };
};

/** Stable primary-first execution/cleanup order: main, later-DDL prefix, later-DDL failure. */
export const runDatabaseEntries = (
  databases: RunDatabases,
): readonly { readonly name: string; readonly role: string }[] => [
  { name: databases.main, role: "main" },
  { name: databases.laterDdlPrefix, role: "later-ddl-prefix" },
  { name: databases.laterDdlFailure, role: "later-ddl-failure" },
];

/** Written only after every exact name in the complete set has verified absent. */
export const dbCleanedEvidence = (
  databases: RunDatabases,
  head: string,
  runId: string,
): unknown => ({
  absentVerified: true,
  databases: {
    laterDdlFailure: databases.laterDdlFailure,
    laterDdlPrefix: databases.laterDdlPrefix,
    main: databases.main,
  },
  head,
  runId,
});

const readJson = (path: string): unknown => {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  return value;
};

const git = (args: readonly string[]): string =>
  execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8" }).trim();

/** Serialize evidence without JSON's bigint/Buffer/undefined/nonfinite-number information loss. */
export const serializeEvidence = (value: unknown, ancestors = new Set<object>()): unknown => {
  if (value === undefined) {
    return { $type: "undefined" };
  }
  if (typeof value === "bigint") {
    return { $type: "bigint", value: value.toString() };
  }
  if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0))) {
    return { $type: "number", value: String(value) };
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return { $type: "Buffer", value: value.toString("base64") };
  }
  if (value instanceof Date) {
    return { $type: "Date", value: value.toISOString() };
  }
  if (ancestors.has(value)) {
    return { $type: "circular-reference" };
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => serializeEvidence(item, ancestors));
    }
    if (value instanceof Error) {
      const error = value as Error & Record<string, unknown>;
      const output: Record<string, unknown> = {
        message: serializeEvidence(error.message, ancestors),
        name: serializeEvidence(error.name, ancestors),
        stack: serializeEvidence(error.stack, ancestors),
      };
      for (const key of ["code", "errno", "sql", "sqlMessage", "sqlState"]) {
        output[key] = serializeEvidence(error[key], ancestors);
      }
      for (const [key, item] of Object.entries(error)) {
        output[key] = serializeEvidence(item, ancestors);
      }
      return output;
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, serializeEvidence(item, ancestors)]),
    );
  } finally {
    ancestors.delete(value);
  }
};

const writeJsonExclusive = (path: string, value: unknown): void => {
  writeFileSync(path, `${JSON.stringify(serializeEvidence(value), null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
  });
};

const appendJsonLine = (path: string, value: unknown): void => {
  appendFileSync(path, `${JSON.stringify(serializeEvidence(value))}\n`, "utf8");
};

const captureInto = async (
  failures: Failure[],
  label: string,
  operation: () => unknown | Promise<unknown>,
): Promise<boolean> => {
  try {
    await operation();
    return true;
  } catch (error) {
    failures.push({ error, label });
    return false;
  }
};

const throwFailures = (name: string, failures: readonly Failure[]): never | void => {
  if (failures.length === 1) {
    throw failures[0]!.error;
  }
  if (failures.length > 1) {
    throw new AggregateError(
      failures.map(({ error }) => error),
      `${name}: ${failures.map(({ label }) => label).join(", ")}`,
    );
  }
};

/**
 * Run a body against one exact owned name. Intended ownership is recorded before admin connect or
 * CREATE; uncertain CREATE is cleaned by exact name; all primary/cleanup failures are aggregated;
 * a body result is returned only after setup, body, and every cleanup step succeed.
 */
export const withExactOwnedDatabase = async <C, A>(
  name: string,
  adapter: OwnedDatabaseAdapter<C>,
  body: (client: C, database: string) => Promise<A>,
): Promise<A> => {
  assert.match(name, /^[a-z0-9_]{1,64}$/);
  const quoted = quoteName(name);
  const owned = { name, quoted, state: "intended" } as {
    name: string;
    quoted: string;
    state: OwnedRecord["state"];
  };
  const primary: Failure[] = [];
  const cleanup: Failure[] = [];
  let admin: C | undefined;
  let client: C | undefined;
  let bodyResult: A | undefined;
  let bodySucceeded = false;

  const primaryStep = async (
    label: string,
    operation: () => unknown | Promise<unknown>,
  ): Promise<boolean> => captureInto(primary, label, operation);

  try {
    const intended = await primaryStep("intended-log", () => adapter.record({ ...owned }));
    if (intended) {
      const connected = await primaryStep("admin-connect", async () => {
        admin = await adapter.connect(undefined);
      });
      if (connected && admin !== undefined) {
        const created = await primaryStep("create+record", async () => {
          await adapter.query(admin!, `CREATE DATABASE ${quoted}`, undefined);
          owned.state = "created";
          await adapter.record({ ...owned });
        });
        if (created) {
          const clientConnected = await primaryStep("client-connect", async () => {
            client = await adapter.connect(name);
          });
          if (clientConnected && client !== undefined) {
            await primaryStep("body", async () => {
              bodyResult = await body(client!, name);
              bodySucceeded = true;
            });
          }
        }
      }
    }
  } catch (error) {
    primary.push({ error, label: "primary/setup" });
  } finally {
    if (client !== undefined) {
      const ended = await captureInto(cleanup, "client-end", () => adapter.end(client!));
      if (!ended) {
        await captureInto(cleanup, "client-destroy", () => adapter.destroy(client!));
      }
    }
    if (admin !== undefined) {
      await captureInto(cleanup, "drop-exact-owned-name", () =>
        adapter.query(admin!, `DROP DATABASE IF EXISTS ${quoted}`, undefined),
      );
      let absent = false;
      await captureInto(cleanup, "absence-verification", async () => {
        await adapter.verifyAbsent(admin!, name);
        absent = true;
      });
      owned.state = absent ? "absent-verified" : "cleanup-required";
      const ended = await captureInto(cleanup, "admin-end", () => adapter.end(admin!));
      if (!ended) {
        await captureInto(cleanup, "admin-destroy", () => adapter.destroy(admin!));
      }
    } else {
      owned.state = "cleanup-required";
    }
    await captureInto(cleanup, "ownership-final-log", () => adapter.record({ ...owned }));
  }

  const failures = [...primary, ...cleanup];
  throwFailures(name, failures);
  if (!bodySucceeded) {
    throw new Error(`${name}: body did not complete`);
  }
  return bodyResult as A;
};

/** Idempotent exact-name cleanup used by the separately selected cleanup-only native test. */
export const cleanupExactOwnedDatabase = async <C>(
  name: string,
  adapter: OwnedDatabaseAdapter<C>,
): Promise<void> => {
  assert.match(name, /^[a-z0-9_]{1,64}$/);
  const quoted = quoteName(name);
  const owned = { name, quoted, state: "cleanup-required" } as {
    name: string;
    quoted: string;
    state: OwnedRecord["state"];
  };
  const primary: Failure[] = [];
  const cleanup: Failure[] = [];
  let admin: C | undefined;

  const connected = await captureInto(primary, "cleanup-intended-log", () =>
    adapter.record({ ...owned }),
  );
  if (connected) {
    const opened = await captureInto(primary, "cleanup-admin-connect", async () => {
      admin = await adapter.connect(undefined);
    });
    if (opened && admin !== undefined) {
      await captureInto(cleanup, "drop-exact-owned-name", () =>
        adapter.query(admin!, `DROP DATABASE IF EXISTS ${quoted}`, undefined),
      );
      let absent = false;
      await captureInto(cleanup, "absence-verification", async () => {
        await adapter.verifyAbsent(admin!, name);
        absent = true;
      });
      owned.state = absent ? "absent-verified" : "cleanup-required";
      const ended = await captureInto(cleanup, "admin-end", () => adapter.end(admin!));
      if (!ended) {
        await captureInto(cleanup, "admin-destroy", () => adapter.destroy(admin!));
      }
    }
  }
  await captureInto(cleanup, "ownership-final-log", () => adapter.record({ ...owned }));
  throwFailures(name, [...primary, ...cleanup]);
};

/**
 * Attempt every exact DB even after a failure. The AggregateError retains complete-set role labels
 * in primary-first main/prefix/failure order; callers write db-cleaned.json only after this returns.
 */
export const cleanupOwnedDatabaseSet = async <C>(
  databases: RunDatabases,
  adapter: OwnedDatabaseAdapter<C>,
): Promise<void> => {
  const failures: Failure[] = [];
  for (const { name, role } of runDatabaseEntries(databases)) {
    try {
      await cleanupExactOwnedDatabase(name, adapter);
    } catch (error) {
      failures.push({ error, label: role });
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map(({ error }) => error),
      `run-owned-database-set: ${failures.map(({ label }) => label).join(", ")}`,
    );
  }
};

const queryLogged = async <T extends QueryResult>(
  client: Connection,
  logPath: string,
  caseId: string,
  lane: string,
  sql: string,
  values: readonly SqlValue[] | undefined,
): Promise<T> => {
  try {
    const [result, fields] = await client.query<T>(
      sql,
      values === undefined ? undefined : [...values],
    );
    appendJsonLine(logPath, {
      caseId,
      fields,
      lane,
      result,
      sql,
      status: "success",
      values,
    });
    return result;
  } catch (error) {
    appendJsonLine(logPath, { caseId, error, lane, sql, status: "error", values });
    throw error;
  }
};

const verifyGit = (expectedHead: string): string => {
  assert.equal(git(["rev-parse", "HEAD"]), expectedHead);
  assert.equal(git(["rev-parse", `${expectedHead}^`]), BASELINE_HEAD);
  assert.equal(git(["rev-parse", `${BASELINE_HEAD}^`]), CODE_HEAD);
  assert.equal(git(["status", "--porcelain=v1", "--untracked-files=all"]), "");
  assert.equal(
    git(["diff", "--name-status", `${CODE_HEAD}..${BASELINE_HEAD}`]),
    "M\tdocs/roadmaps/mysql-foundations.md",
  );
  const delta = git(["diff", "--name-status", `${BASELINE_HEAD}..${expectedHead}`])
    .split("\n")
    .filter(Boolean)
    .sort();
  assert.deepEqual(delta, [
    "A\tlibs/mysql/tests/native/insert-gate0.ts",
    "M\tlibs/mysql/tests/native.test.ts",
  ]);
  assert.equal(
    git([
      "diff",
      "--exit-code",
      `${CODE_HEAD}..${expectedHead}`,
      "--",
      "libs/codec/src",
      "libs/core/src",
      "libs/mysql-driver/src",
      "libs/mysql/src",
    ]),
    "",
  );
  return git(["rev-parse", "HEAD^{tree}"]);
};

/** All configuration, Git, owner, capture, input, and case checks precede server.cluster()/SQL. */
const verifyNativeRun = async (server: NativeServer): Promise<NativeRun> => {
  const runId = env("GATE0_RUN_ID");
  const workDir = env("GATE0_WORK");
  const scratch = dirname(workDir);
  const evidenceDir = env("GATE0_EVIDENCE");
  const head = env("GATE0_HEAD");
  const expectedTree = env("GATE0_TREE");
  const captureSha256 = env("GATE0_CAPTURE_SHA256");
  const hostPort = env("GATE0_HOST_PORT");
  assert.match(runId, /^[a-z0-9][a-z0-9-]*$/);
  assert.match(head, /^[0-9a-f]{40}$/);
  assert.match(expectedTree, /^[0-9a-f]{40}$/);
  assert.match(captureSha256, /^[0-9a-f]{64}$/);
  assert.match(hostPort, /^[0-9]+$/);
  assert.equal(workDir, join(scratch, runId));
  assert.equal(evidenceDir, join(scratch, "myf05-gate0-evidence", runId));

  const capturePath = join(evidenceDir, "replay-capture.json");
  const inputManifestPath = join(workDir, "input-SHA256SUMS");
  const inputChecksPath = join(workDir, "input-checks.mts");
  const phaseAReviewPath = join(evidenceDir, "phase-A-review.json");
  const lockPath = join(scratch, "myf05-gate0-c8e08468.lock");
  assert.equal(env("GATE0_CAPTURE"), capturePath);
  assert.equal(env("GATE0_INPUT_MANIFEST"), inputManifestPath);
  assert.equal(env("GATE0_INPUT_CHECKS"), inputChecksPath);
  assert.equal(env("GATE0_PHASE_A_REVIEW"), phaseAReviewPath);
  assert.equal(env("GATE0_LOCK"), lockPath);
  assert.equal(env("GATE0_NATIVE_RUN_AUTHORIZED"), "1");
  assert.equal(process.env["UNCUTSQL_MYSQL"], "");
  assert.equal(process.env["UNCUTSQL_MYSQL_EXTERNAL_DEDICATED"], "1");

  const expectedUrl = `mysql://root@127.0.0.1:${hostPort}`;
  assert.equal(env("GATE0_EXPECTED_URL"), expectedUrl);
  assert.equal(process.env["UNCUTSQL_MYSQL_URL"], expectedUrl);
  assert.deepEqual(server.config, { kind: "external", url: expectedUrl });
  assert.equal(server.skip, false);

  const lockOwner = readJson(join(lockPath, "owner.json")) as {
    readonly head?: unknown;
    readonly runId?: unknown;
  };
  assert.equal(lockOwner.runId, runId);
  assert.equal(lockOwner.head, head);

  const runToken = sha256(runId).slice(0, 24);
  const databases = databasesForRunToken(runToken);
  const owner = readJson(join(evidenceDir, "run-owner.json")) as RunOwner;
  assert.deepEqual(owner, {
    captureSha256,
    databases,
    evidenceDir,
    head,
    inputManifestPath,
    nativeRunAuthorized: true,
    remoteRoot: `/home/francoisgermain.guest/myf05-gate0-${runId}`,
    runId,
    tree: expectedTree,
    workDir,
  });

  const tree = verifyGit(head);
  assert.equal(tree, expectedTree);
  const checks = (await import(pathToFileURL(inputChecksPath).href)) as InputChecksModule;
  const verified = (await checks.verifyCaptureFile({
    capturePath,
    captureSha256,
    evidenceDir,
    executionHead: head,
    executionTreeId: tree,
    inputManifestPath,
    phaseAReviewPath,
    workDir,
  })) as VerifiedInputs;
  assert.ok(Array.isArray(verified.cases));
  assert.equal(verified.capture.executionHead, head);
  assert.equal(verified.capture.executionTreeId, tree);
  assert.equal(verified.capture.status, "complete");
  assert.equal(verified.capture.defectCount, 0);
  return {
    capture: verified.capture,
    captureSha256,
    cases: verified.cases,
    databases,
    evidenceDir,
    head,
    inputManifestPath,
    runId,
    tree,
    workDir,
  };
};

const warningsOf = (
  rows: readonly RowDataPacket[],
): { code: number; level: string; message: string }[] =>
  rows.map((row) => ({
    code: Number(row["Code"]),
    level: String(row["Level"]),
    message: String(row["Message"]),
  }));

const setupStrictSession = async (
  client: Connection,
  logPath: string,
  defaultSqlMode: string,
): Promise<unknown> => {
  assert.match(defaultSqlMode, /^[A-Z0-9_,]+$/);
  const beforeRows = await queryLogged<RowDataPacket[]>(
    client,
    logPath,
    "strict-session",
    "session-before",
    "SELECT CAST(@@SESSION.lock_wait_timeout AS CHAR) AS lockWait",
    undefined,
  );
  const beforeLockWait = String(beforeRows[0]?.["lockWait"] ?? "");
  assert.notEqual(beforeLockWait, "");
  await queryLogged<ResultSetHeader>(
    client,
    logPath,
    "strict-session",
    "session-set",
    `SET SESSION sql_mode = '${defaultSqlMode}'`,
    undefined,
  );
  await queryLogged<ResultSetHeader>(
    client,
    logPath,
    "strict-session",
    "session-set",
    "SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci",
    undefined,
  );
  await queryLogged<ResultSetHeader>(
    client,
    logPath,
    "strict-session",
    "session-set",
    "SET SESSION foreign_key_checks = 1",
    undefined,
  );
  const conditionalLockWait = beforeLockWait.trim() === "31536000";
  if (conditionalLockWait) {
    await queryLogged<ResultSetHeader>(
      client,
      logPath,
      "strict-session",
      "session-set",
      "SET SESSION lock_wait_timeout = 5",
      undefined,
    );
  }
  const expectedLockWait = conditionalLockWait ? "5" : beforeLockWait;
  const rows = await queryLogged<RowDataPacket[]>(
    client,
    logPath,
    "strict-session",
    "session-independent-readback",
    `SELECT
      CAST(@@SESSION.sql_mode AS CHAR) AS sqlMode,
      CAST(@@SESSION.character_set_client AS CHAR) AS clientCharset,
      CAST(@@SESSION.character_set_connection AS CHAR) AS connectionCharset,
      CAST(@@SESSION.character_set_results AS CHAR) AS resultsCharset,
      CAST(@@SESSION.collation_connection AS CHAR) AS collation,
      CAST(@@SESSION.foreign_key_checks AS CHAR) AS foreignKeyChecks,
      CAST(@@SESSION.lock_wait_timeout AS CHAR) AS lockWait,
      CAST(@@SESSION.default_storage_engine AS CHAR) AS defaultEngine,
      CAST(VERSION() AS CHAR) AS version`,
    undefined,
  );
  const row = rows[0];
  assert.ok(row !== undefined);
  const readback = {
    clientCharset: String(row["clientCharset"]),
    collation: String(row["collation"]),
    connectionCharset: String(row["connectionCharset"]),
    defaultEngine: String(row["defaultEngine"]),
    foreignKeyChecks: String(row["foreignKeyChecks"]),
    lockWait: String(row["lockWait"]),
    resultsCharset: String(row["resultsCharset"]),
    sqlMode: String(row["sqlMode"]),
    version: String(row["version"]),
  };
  assert.deepEqual(readback, {
    clientCharset: "utf8mb4",
    collation: "utf8mb4_0900_ai_ci",
    connectionCharset: "utf8mb4",
    defaultEngine: "InnoDB",
    foreignKeyChecks: "1",
    lockWait: expectedLockWait,
    resultsCharset: "utf8mb4",
    sqlMode: defaultSqlMode,
    version: serverVersion,
  });
  return { beforeLockWait, conditionalLockWait, expectedLockWait, readback };
};

const catalogOf = async (
  client: Connection,
  logPath: string,
  caseId: string,
  table: string,
): Promise<unknown> => {
  const tables = await queryLogged<RowDataPacket[]>(
    client,
    logPath,
    caseId,
    "catalog",
    `SELECT TABLE_NAME, ENGINE, TABLE_COLLATION FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY TABLE_NAME`,
    [table],
  );
  const columns = await queryLogged<RowDataPacket[]>(
    client,
    logPath,
    caseId,
    "catalog",
    `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, ORDINAL_POSITION
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
      ORDER BY ORDINAL_POSITION`,
    [table],
  );
  return { columns, table: tables };
};

const verifyFixture = async (
  client: Connection,
  logPath: string,
  item: Gate0Case,
): Promise<void> => {
  const readback = item.expected.readback;
  assert.ok(readback !== null, `${item.id}: native case lacks independent column declarations`);
  const expectedType = item.type?.toLowerCase();
  assert.ok(expectedType !== undefined && expectedType !== "");
  const expectedColumns =
    item.columnTypes ?? readback.columns.map((name) => ({ name, type: expectedType }));
  const catalog = (await catalogOf(client, logPath, item.id, item.table)) as {
    readonly columns: readonly RowDataPacket[];
    readonly table: readonly RowDataPacket[];
  };
  assert.equal(catalog.table.length, 1);
  assert.equal(String(catalog.table[0]?.["ENGINE"]), "InnoDB");
  assert.deepEqual(
    catalog.columns.map((row) => ({
      name: String(row["COLUMN_NAME"]),
      type: String(row["COLUMN_TYPE"]).toLowerCase(),
    })),
    expectedColumns,
  );
  for (const column of readback.nullColumns) {
    const found = catalog.columns.find((row) => row["COLUMN_NAME"] === column);
    assert.equal(String(found?.["IS_NULLABLE"]), "YES", `${item.id}.${column}`);
  }
  if (item.controlTable !== null) {
    const control = (await catalogOf(client, logPath, item.id, item.controlTable)) as {
      readonly columns: readonly RowDataPacket[];
      readonly table: readonly RowDataPacket[];
    };
    assert.equal(String(control.table[0]?.["ENGINE"]), "InnoDB");
    assert.deepEqual(
      control.columns.map((row) => ({
        name: String(row["COLUMN_NAME"]),
        type: String(row["COLUMN_TYPE"]).toLowerCase(),
      })),
      [{ name: "marker", type: "int" }],
    );
  }
};

const countRows = async (
  client: Connection,
  logPath: string,
  caseId: string,
  lane: string,
  table: string,
): Promise<number> => {
  const rows = await queryLogged<RowDataPacket[]>(
    client,
    logPath,
    caseId,
    lane,
    `SELECT COUNT(*) AS count FROM ${quoteName(table)}`,
    undefined,
  );
  return Number(rows[0]?.["count"]);
};

const controlRows = async (
  client: Connection,
  logPath: string,
  caseId: string,
  table: string,
): Promise<unknown> =>
  queryLogged<RowDataPacket[]>(
    client,
    logPath,
    caseId,
    "unchanged-control",
    `SELECT CAST(marker AS CHAR) AS marker FROM ${quoteName(table)} ORDER BY marker`,
    undefined,
  );

const runSuccessfulInsert = async (
  client: Connection,
  logPath: string,
  item: Gate0Case,
  lane: string,
  sql: string,
): Promise<unknown> => {
  const expected = item.expected.ok;
  assert.ok(expected !== null, `${item.id}: missing OK expectation`);
  const header = await queryLogged<ResultSetHeader>(client, logPath, item.id, lane, sql, undefined);
  const warningRows = await queryLogged<RowDataPacket[]>(
    client,
    logPath,
    item.id,
    `${lane}-warnings`,
    "SHOW WARNINGS",
    undefined,
  );
  const warnings = warningsOf(warningRows);
  assert.equal(header.affectedRows, expected.affectedRows, sql);
  assert.equal(header.warningStatus, expected.warningStatus, sql);
  assert.deepEqual(warnings, expected.warnings, sql);
  return { header, lane, sql, warnings };
};

const runExpectedError = async (
  client: Connection,
  logPath: string,
  item: Gate0Case,
  sql: string,
): Promise<unknown> => {
  const expected = item.expected.rawError;
  assert.ok(expected !== null);
  let caught: unknown;
  try {
    await queryLogged<ResultSetHeader>(
      client,
      logPath,
      item.id,
      "raw-strict-outside-domain",
      sql,
      undefined,
    );
  } catch (error) {
    caught = error;
  }
  assert.ok(caught !== undefined, `${item.id}: strict outside-domain INSERT succeeded`);
  const packet = caught as Error & {
    readonly code?: unknown;
    readonly errno?: unknown;
    readonly sql?: unknown;
    readonly sqlMessage?: unknown;
    readonly sqlState?: unknown;
  };
  assert.equal(packet.code, expected.code);
  assert.equal(packet.errno, expected.errno);
  assert.equal(packet.sql, sql);
  assert.equal(typeof packet.sqlMessage, "string");
  assert.equal(typeof packet.sqlState, "string");
  assert.equal(typeof packet.message, "string");
  const warningRows = await queryLogged<RowDataPacket[]>(
    client,
    logPath,
    item.id,
    "raw-strict-outside-domain-warnings",
    "SHOW WARNINGS",
    undefined,
  );
  return {
    error: serializeEvidence(caught),
    lane: "raw-strict-outside-domain",
    sql,
    warnings: warningsOf(warningRows),
  };
};

const readbackRows = async (
  client: Connection,
  logPath: string,
  item: Gate0Case,
): Promise<unknown> => {
  const expected = item.expected.readback;
  assert.ok(expected !== null);
  if (item.expected.rowCount === 0) {
    assert.deepEqual(expected.values, []);
    assert.equal(await countRows(client, logPath, item.id, "readback", item.table), 0);
    return [];
  }
  assert.equal(expected.values.length, expected.columns.length);
  const selections = expected.columns.flatMap((column, index) => [
    `CAST(${quoteName(column)} AS CHAR) AS c${index}`,
    `(${quoteName(column)} IS NULL) AS n${index}`,
  ]);
  const rows = await queryLogged<RowDataPacket[]>(
    client,
    logPath,
    item.id,
    "readback",
    `SELECT ${selections.join(", ")} FROM ${quoteName(item.table)}`,
    undefined,
  );
  assert.equal(rows.length, item.expected.rowCount);
  if (rows.length === 0) {
    assert.equal(item.expected.rowCount, 0);
    assert.deepEqual(expected.values, []);
    return rows;
  }
  const row = rows[0];
  assert.ok(row !== undefined);
  for (const [index, column] of expected.columns.entries()) {
    const value: string | null | undefined = expected.values[index];
    assert.ok(value !== undefined, `${item.id}.${column}: missing expected value`);
    const actual: unknown = row[`c${index}`];
    const isNull: number = Number(row[`n${index}`]);
    if (value === null) {
      assert.ok(expected.nullColumns.includes(column), `${item.id}.${column}: undeclared NULL`);
      assert.equal(actual, null);
      assert.equal(isNull, 1);
    } else {
      assert.ok(!expected.nullColumns.includes(column), `${item.id}.${column}: unexpected NULL`);
      assert.equal(String(actual), value);
      assert.equal(isNull, 0);
    }
  }
  return rows;
};

const executeCase = async (
  client: Connection,
  logPath: string,
  run: NativeRun,
  database: string,
  databaseRole: string,
  item: Gate0Case,
): Promise<CaseObservation> => {
  const observation: CaseObservation = {
    caseId: item.id,
    database,
    databaseRole,
    lanes: [],
    outcomes: [],
  };
  const outcomes = observation.outcomes;
  assert.equal(item.databaseRole ?? "main", databaseRole);
  for (const ddl of item.ddl.split("; ")) {
    await queryLogged<ResultSetHeader>(client, logPath, item.id, "fixture-ddl", ddl, undefined);
  }
  assert.equal(item.ddl.split("; ").join("; "), item.ddl);
  await verifyFixture(client, logPath, item);

  let beforeControl: unknown;
  let beforeCatalog: unknown;
  if (item.controlTable !== null) {
    const seedSql = `INSERT INTO ${quoteName(item.controlTable)} (marker) VALUES (41)`;
    const seedHeader = await queryLogged<ResultSetHeader>(
      client,
      logPath,
      item.id,
      "fixture-seed",
      seedSql,
      undefined,
    );
    const seedWarningRows = await queryLogged<RowDataPacket[]>(
      client,
      logPath,
      item.id,
      "fixture-seed-warnings",
      "SHOW WARNINGS",
      undefined,
    );
    const seedWarnings = warningsOf(seedWarningRows);
    assert.equal(seedHeader.affectedRows, 1);
    assert.equal(seedHeader.warningStatus, 0);
    assert.deepEqual(seedWarnings, []);
    outcomes.push({
      header: seedHeader,
      lane: "fixture-seed",
      sql: seedSql,
      warnings: seedWarnings,
    });
    beforeControl = await controlRows(client, logPath, item.id, item.controlTable);
    beforeCatalog = {
      control: await catalogOf(client, logPath, item.id, item.controlTable),
      target: await catalogOf(client, logPath, item.id, item.table),
    };
  }
  assert.equal(await countRows(client, logPath, item.id, "pre-producer", item.table), 0);

  if (
    item.nativeLanes.includes("producer-replay-print") ||
    item.nativeLanes.includes("producer-refusal")
  ) {
    const captured = run.capture.cases.find((entry) => entry.id === item.id);
    assert.ok(captured !== undefined, `${item.id}: missing capture entry`);
    const prints =
      captured.status === "success"
        ? captured.uses.map((use) => {
            assert.equal(use.kind, "insert");
            return use.print;
          })
        : captured.status === "refused"
          ? []
          : assert.fail(`${item.id}: defect capture reached SQL`);
    assert.deepEqual(prints, item.expected.expectedPrints);
    assert.deepEqual(prints, captured.prints);
    assert.equal(prints.length, item.expected.printCount);
    observation.capturedPrints = prints;
    observation.lanes.push(
      captured.status === "success" ? "producer-replay-print" : "producer-refusal",
    );
    for (const print of prints) {
      // The only producer-lane DML is the exact successful capture uses[].print string.
      outcomes.push(
        await runSuccessfulInsert(client, logPath, item, "producer-replay-print", print),
      );
    }
  }

  if (item.nativeLanes.includes("raw-strict-outside-domain")) {
    assert.ok(item.rawSql !== null);
    observation.lanes.push("raw-strict-outside-domain");
    outcomes.push(await runExpectedError(client, logPath, item, item.rawSql));
  } else if (
    item.nativeLanes.some((lane) =>
      ["raw-valid-bigint", "raw-boolean", "raw-integer-control", "raw-warning-control"].includes(
        lane,
      ),
    )
  ) {
    assert.ok(item.rawSql !== null);
    const lane = item.nativeLanes.find((candidate) => candidate.startsWith("raw-"))!;
    observation.lanes.push(lane);
    outcomes.push(await runSuccessfulInsert(client, logPath, item, lane, item.rawSql));
  }

  observation.readback = await readbackRows(client, logPath, item);
  if (item.controlTable !== null) {
    const afterControl = await controlRows(client, logPath, item.id, item.controlTable);
    const afterCatalog = {
      control: await catalogOf(client, logPath, item.id, item.controlTable),
      target: await catalogOf(client, logPath, item.id, item.table),
    };
    assert.deepEqual(afterControl, beforeControl, `${item.id}: control rows changed`);
    assert.deepEqual(afterCatalog, beforeCatalog, `${item.id}: case-owned catalog changed`);
    observation.unchangedControl = { after: afterControl, before: beforeControl };
  }
  return observation;
};

const executeBody = async (
  client: Connection,
  database: string,
  databaseRole: string,
  run: NativeRun,
  defaultSqlMode: string,
  items: readonly Gate0Case[],
  observations: CaseObservation[],
  sessions: unknown[],
): Promise<void> => {
  const logPath = join(run.evidenceDir, "native-statements.jsonl");
  const current = await queryLogged<RowDataPacket[]>(
    client,
    logPath,
    "run",
    "identity",
    "SELECT DATABASE() AS name, CAST(VERSION() AS CHAR) AS version",
    undefined,
  );
  assert.equal(String(current[0]?.["name"]), database);
  assert.equal(String(current[0]?.["version"]), serverVersion);
  const session = await setupStrictSession(client, logPath, defaultSqlMode);
  sessions.push({ database, databaseRole, session });
  for (const item of items) {
    observations.push(await executeCase(client, logPath, run, database, databaseRole, item));
  }
};

const finalizeNativeObservations = (
  run: NativeRun,
  observations: readonly CaseObservation[],
  sessions: readonly unknown[],
): unknown => {
  const countLane = (lane: string): number =>
    observations.filter((observation) => observation.lanes.includes(lane)).length;
  const summary = {
    booleanControls: countLane("raw-boolean"),
    defectCount: 0,
    executedCaseCount: observations.length,
    integerControls: countLane("raw-integer-control"),
    outsideDomainControls: countLane("raw-strict-outside-domain"),
    producerCases: countLane("producer-replay-print"),
    producerRefusalCases: countLane("producer-refusal"),
    rawValidBigintControls: countLane("raw-valid-bigint"),
    status: "complete",
    warningControls: countLane("raw-warning-control"),
  };
  assert.deepEqual(summary, {
    booleanControls: 20,
    defectCount: 0,
    executedCaseCount: 86,
    integerControls: 20,
    outsideDomainControls: 20,
    producerCases: 15,
    producerRefusalCases: 30,
    rawValidBigintControls: 9,
    status: "complete",
    warningControls: 1,
  });
  assert.equal(observations.length, run.cases.filter((item) => item.nativeLanes.length > 0).length);
  assert.deepEqual(
    observations
      .filter((observation) => observation.databaseRole !== "main")
      .map((observation) => observation.databaseRole)
      .sort(),
    ["later-ddl-failure", "later-ddl-prefix"],
  );
  const result = { databases: run.databases, observations, sessions, summary };
  writeJsonExclusive(join(run.evidenceDir, "native-observations.json"), result);
  return result;
};

const connectionOptions = (cluster: Cluster, database: string | undefined): ConnectionOptions => {
  const options = cluster.connection(database);
  assert.deepEqual(options.flags, ["-IGNORE_SPACE"]);
  assert.equal(options.multipleStatements, true);
  return options;
};

const runProbe = async (
  server: NativeServer,
  defaultSqlMode: string,
  cleanupOnly: boolean,
): Promise<void> => {
  const run = await verifyNativeRun(server);
  const cleanedPath = join(run.evidenceDir, "db-cleaned.json");
  const cleanedEvidence = () => dbCleanedEvidence(run.databases, run.head, run.runId);
  const cleanedExists = existsSync(cleanedPath);
  if (cleanedExists) {
    assert.equal(cleanupOnly, true, "normal execution rejects a preexisting cleaned marker");
    assert.deepEqual(readJson(cleanedPath), cleanedEvidence());
  }
  const verificationPath = join(
    run.evidenceDir,
    cleanupOnly ? "verification-cleanup.json" : "verification.json",
  );
  const verification = {
    captureCaseCount: run.capture.cases.length,
    captureSha256: run.captureSha256,
    caseCount: run.cases.length,
    databases: run.databases,
    head: run.head,
    inputFiles: INPUT_FILES,
    inputManifestPath: run.inputManifestPath,
    runId: run.runId,
    status: "verified-before-cluster",
    tree: run.tree,
    workDir: run.workDir,
  };
  if (existsSync(verificationPath)) {
    assert.equal(cleanupOnly, true, "normal execution rejects preexisting verification");
    assert.deepEqual(readJson(verificationPath), verification);
  } else {
    writeJsonExclusive(verificationPath, verification);
  }

  // No cluster call or SQL occurs before every assertion and verification above has completed.
  const cluster = await server.cluster();
  const logPath = join(run.evidenceDir, "native-statements.jsonl");
  const ownershipLog = join(run.evidenceDir, "db-ownership.jsonl");
  const query = (
    client: Connection,
    sql: string,
    values: readonly SqlValue[] | undefined,
  ): Promise<unknown> =>
    queryLogged<QueryResult>(client, logPath, "run-owned-db", "ownership", sql, values);
  const adapter: OwnedDatabaseAdapter<Connection> = {
    connect: (database) => mysql.createConnection(connectionOptions(cluster, database)),
    destroy: (client) => client.destroy(),
    end: (client) => client.end(),
    query,
    record: (record) => appendJsonLine(ownershipLog, record),
    verifyAbsent: async (client, exactRecordedName) => {
      const rows = (await query(
        client,
        `SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA
          WHERE SCHEMA_NAME = ?`,
        [exactRecordedName],
      )) as RowDataPacket[];
      assert.equal(rows.length, 0, `${exactRecordedName}: database remains after exact DROP`);
    },
  };

  if (cleanupOnly) {
    await cleanupOwnedDatabaseSet(run.databases, adapter);
  } else {
    const observations: CaseObservation[] = [];
    const sessions: unknown[] = [];
    let finalWritten = false;
    const itemsFor = (role: string): readonly Gate0Case[] =>
      run.cases.filter(
        (item) => item.nativeLanes.length > 0 && (item.databaseRole ?? "main") === role,
      );
    assert.deepEqual(
      ["main", "later-ddl-prefix", "later-ddl-failure"].map((role) => itemsFor(role).length),
      [84, 1, 1],
    );
    try {
      for (const { name, role } of runDatabaseEntries(run.databases)) {
        const items = itemsFor(role);
        await withExactOwnedDatabase(name, adapter, async (client, database) => {
          assert.equal(database, name);
          await executeBody(
            client,
            database,
            role,
            run,
            defaultSqlMode,
            items,
            observations,
            sessions,
          );
        });
      }
      finalizeNativeObservations(run, observations, sessions);
      finalWritten = true;
    } catch (error) {
      if (!finalWritten) {
        writeJsonExclusive(join(run.evidenceDir, "native-observations.partial.json"), {
          databases: run.databases,
          error,
          observations,
          sessions,
          status: "incomplete",
        });
      }
      throw error;
    }
  }
  // Every helper above has verified its own exact name absent before marker validation/creation.
  if (cleanedExists) {
    assert.deepEqual(readJson(cleanedPath), cleanedEvidence());
  } else {
    writeJsonExclusive(cleanedPath, cleanedEvidence());
  }
};

/** Conditional registration is also guarded at the call site in native.test.ts. */
export const registerInsertGate0Probes = (server: NativeServer, defaultSqlMode: string): void => {
  const enabled = process.env["UNCUTSQL_MYF05_GATE0"] === "1";
  const cleanup = process.env["UNCUTSQL_MYF05_GATE0_CLEANUP"] === "1";
  if (enabled) {
    test("MYF-05 Gate0", { skip: server.skip }, () => runProbe(server, defaultSqlMode, false));
  }
  if (cleanup) {
    test("MYF-05 Gate0 cleanup", { skip: server.skip }, () =>
      runProbe(server, defaultSqlMode, true),
    );
  }
};
