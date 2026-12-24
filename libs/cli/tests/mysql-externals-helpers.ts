import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect, Result } from "effect";

import type {
  DatabaseExternals,
  DatabaseSchema,
  DatabaseTable,
  Dialect,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { applyGenerated } from "../src/apply.ts";
import { schemaDigest } from "../src/lock.ts";

// Shared MySQL external fixtures for the CLI tests (MYF-03 G2). Positive fixtures come from real
// CLI `generate` runs of the unwrapped production dialect; the real dialect computes models and
// digests; deliberate post-generation edits construct only the folded-union, ordered-key and
// unreplayable-fallback edge cases. The capability wrapper below exists for the verify/apply-gated
// paths only and is removed at final enablement: production code and the production dialect never
// see it.
export const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
// The CLI does not depend on @uncutsql/mysql, so the dialect is loaded from its source.
export const mysqlUrl = new URL("../../mysql/src/index.ts", import.meta.url).href;

export interface CharsetDefaults {
  readonly connection: { readonly charset: string; readonly collation: string };
  readonly server: { readonly charset: string; readonly collation: string };
}

export const mysql = (await import(mysqlUrl)) as {
  canonicalDatabaseSchema: (
    model: DatabaseSchema,
    defaults: CharsetDefaults,
  ) => Effect.Effect<DatabaseSchema, Error>;
  dialect: Dialect<unknown, unknown>;
};

export const mysqlDialect = mysql.dialect;
export const dialect: Dialect<unknown, unknown> = { ...mysqlDialect, supportsExternals: true };

export const run = <A, E>(effect: Effect.Effect<A, E>): A => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? String(result.failure) : "");
  return result.success;
};

export const parse = (sql: string): unknown => run(mysqlDialect.parse(sql));

/** The real dialect's model of a schema text, JSON-round-tripped as a lock write reads it. */
export const modelOf = (sql: string): DatabaseSchema =>
  JSON.parse(
    JSON.stringify(run(mysqlDialect.toDatabaseSchema(parse(sql), "after"))),
  ) as DatabaseSchema;

/** The model after replaying `ups` as one combined document, seeded with `externals` — the same
 * replay verifyChain and deriveExternals run, so recomputed locks stay verifiable. */
export const replayModel = (
  ups: readonly string[],
  externals: DatabaseExternals | undefined,
): DatabaseSchema => {
  const parts = ups.map(parse);
  const combined = parts.length > 1 ? mysqlDialect.combineSchemas!(parts) : parts[0]!;
  const options = externals === undefined ? undefined : { externals };
  return JSON.parse(
    JSON.stringify(run(mysqlDialect.toDatabaseSchema(combined, "after", options))),
  ) as DatabaseSchema;
};

/** Generated SQL with the dialect's identifier quoting normalized away. */
export const flat = (sql: string): string => sql.replaceAll("`", "");

export const defaults: CharsetDefaults = {
  connection: { charset: "latin1", collation: "latin1_swedish_ci" },
  server: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
};

// The connection database that holds history and progress is separate from the managed databases:
// the schema never creates it, it is always managed, and managedSchemas lists only what the schema
// files create (config.ts: "MySQL's connection database is always managed and unlisted").
export const preamble = `CREATE DATABASE app;
CREATE DATABASE audit;
`;

export interface LockFile {
  readonly baseline?: { readonly checkpoint: string; readonly id: number; readonly sha256: string };
  readonly database: DatabaseSchema;
  readonly dialect: string;
  readonly formatVersion: number;
  readonly lastMigrationId: number;
  readonly lastMigrationSha256: string;
}

export interface GenerateResult {
  readonly status: number | null;
  readonly stderr: string;
  readonly stdout: string;
}

export interface Project {
  /**
   * Deliberate post-generation edit: appends a statement to a migration's up file and recomputes
   * every chain hash and the lock's tip hash. By default the edit stays COHERENT: the post-edit
   * chain is replayed with the real dialect, every affected header schema digest and the lock's
   * database model are recomputed, so wrapped verifyGenerated still accepts the edited chain. The
   * declared external seed is captured before the edit and preserved explicitly in the lock and
   * digests — diffDatabases compares managed structure only, so verify stays clean while the
   * folded-union edge keeps its two spellings of one column key. Pass `coherent: false` only for
   * the deliberately unreplayable fallback fixture, the documented exception where no post-edit
   * model exists; its lock model and digests intentionally stay at the pre-edit state.
   *
   * Coherent append is UNSUPPORTED after compaction: the replay prefix omits the compacted
   * baseline document, so post-edit digests cannot be recomputed. When the lock has a baseline,
   * append throws before any edit, replay or write; use a non-compacted chain instead.
   */
  readonly append: (
    id: number,
    statement: string,
    options?: { readonly coherent?: boolean },
  ) => void;
  readonly at: (id: number) => MigrationCheckpoint;
  /** Rewrites the config, optionally pointing the dialect at the test-only wrapper module. */
  readonly configure: (options?: { readonly wrapper?: boolean }) => void;
  readonly directory: string;
  readonly down: (id: number) => string;
  /** The lock's canonical subset of the named external table a use reports. */
  readonly expectTable: (
    name: string,
    columnKeys: readonly string[],
    key: { readonly columns: readonly string[]; readonly kind: string },
  ) => DatabaseTable;
  /** One real CLI `generate` run of `sql`; confirmation is opt-in per call. */
  readonly generate: (sql: string, options?: { readonly confirm?: boolean }) => GenerateResult;
  readonly lock: () => LockFile;
  /** The lock's canonical shape of the named external table, whole. */
  readonly lockTable: (name: string) => DatabaseTable;
  /** Runs `applyGenerated` with an executor that records the sources it receives. */
  readonly record: (
    direction: "up" | "down",
    checkpoint: MigrationCheckpoint,
    selected?: Dialect<unknown, unknown>,
  ) => Promise<{
    readonly sources: readonly MigrationSource[];
    readonly warnings: readonly string[];
  }>;
  readonly up: (id: number) => string;
}

export const project = (
  t: TestContext,
  managedSchemas: readonly string[] = ["app", "audit"],
): Project => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-mysql-externals-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const put = (name: string, content: string) => writeFileSync(join(cwd, name), content);
  const runCli = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  const directory = join(cwd, "migrations");

  const configure = (options: { readonly wrapper?: boolean } = {}) => {
    const selected = options.wrapper ? writeWrapper() : mysqlUrl;
    put(
      "uncutsql.config.json",
      JSON.stringify({
        dialect: selected,
        experimentalDialect: "mysql",
        managedSchemas,
        schema: "schema.sql",
      }),
    );
  };
  /** The test-only capability wrapper as a module inside the project, for spawned commands. */
  const writeWrapper = () => {
    put(
      "dialect-wrapper.mjs",
      `import { dialect as base } from ${JSON.stringify(mysqlUrl)};\n` +
        `export * from ${JSON.stringify(mysqlUrl)};\n` +
        "export const dialect = { ...base, supportsExternals: true };\n",
    );
    return "./dialect-wrapper.mjs";
  };
  configure();

  const generate = (sql: string, options: { readonly confirm?: boolean } = {}): GenerateResult => {
    put("schema.sql", sql);
    const args = ["generate", ...(options.confirm ? ["--confirm-externals"] : [])];
    const result = runCli(...args);
    return { status: result.status, stderr: result.stderr, stdout: result.stdout };
  };

  const up = (id: number) => readFileSync(join(directory, `00000${id}.up.sql`), "utf8");
  const down = (id: number) => readFileSync(join(directory, `00000${id}.down.sql`), "utf8");
  const lock = () =>
    JSON.parse(readFileSync(join(directory, "uncutsql.lock.json"), "utf8")) as LockFile;
  const lockPath = join(directory, "uncutsql.lock.json");
  const hashes = new Map<number, string>();
  /** Pair hashes of the migration files present on disk; compacted prefixes live in the baseline. */
  const remember = () => {
    hashes.clear();
    const tip = lock().lastMigrationId;
    for (let id = 1; id <= tip; id += 1) {
      try {
        hashes.set(id, hashMigrationPair(up(id), down(id)));
      } catch {
        // A compacted prefix file is gone; its checkpoint lives in the lock's baseline.
      }
    }
  };

  const append = (id: number, statement: string, options: { readonly coherent?: boolean } = {}) => {
    const coherent = options.coherent ?? true;
    const before = lock();
    // Reject coherent append on a compacted chain BEFORE any edit, replay or write: the replay
    // prefix omits the compacted baseline document (its CREATE DATABASE statements live only in
    // the baseline file), so the post-edit models and digests cannot be recomputed. Baseline-
    // inclusive replay is deliberately out of scope for this test helper.
    if (coherent && before.baseline !== undefined) {
      throw new Error(
        "coherent append is unsupported after compaction: " +
          `the lock has a baseline at migration ${before.baseline.id} whose document the replay ` +
          "prefix omits, so post-edit schema digests cannot be recomputed. " +
          "Append on a non-compacted chain instead.",
      );
    }
    // The declared external seed, captured before the edit and preserved explicitly in the lock
    // and every recomputed digest (see the append doc above).
    const seed = before.database.externals;
    remember();
    assert.ok(hashes.has(id), `no migration ${id} to edit`);
    const tip = before.lastMigrationId;

    // 1. Edit the statement into the migration's up file body.
    const edited = new Map<number, string>();
    for (let current = 1; current <= tip; current += 1) {
      if (!hashes.has(current)) {
        continue;
      }
      const upText = up(current);
      edited.set(current, current === id ? `${upText.trimEnd()}\n${statement}\n` : upText);
    }

    // 2. Recompute the post-edit models, digests and lock database when the chain must stay
    // verifiable. The replay fails loudly on an unmodelled edit: pass coherent: false only for
    // the documented unreplayable exception.
    let database = before.database;
    const digests = new Map<number, string>();
    if (coherent) {
      const withSeed = (model: DatabaseSchema): DatabaseSchema => {
        const { externals: _natural, ...managed } = model;
        return seed === undefined ? managed : { ...managed, externals: seed };
      };
      for (let current = id; current <= tip; current += 1) {
        if (!hashes.has(current)) {
          continue;
        }
        const prefix: string[] = [];
        for (let k = 1; k <= current; k += 1) {
          const text = edited.get(k);
          if (text !== undefined) {
            prefix.push(text);
          }
        }
        const model = withSeed(replayModel(prefix, seed));
        digests.set(current, schemaDigest(model));
        if (current === tip) {
          database = model;
        }
      }
    }

    // 3. Rewrite every header (parent pair hash and schema digest) in chain order, recomputing
    // pair hashes over the final bytes, then update the lock.
    let parent = before.baseline?.checkpoint ?? "root";
    for (let current = 1; current <= tip; current += 1) {
      const upText = edited.get(current);
      if (upText === undefined) {
        continue;
      }
      const header = upText.split("\n")[0]!;
      const digest = digests.get(current) ?? header.split(" ")[4]!;
      const text = `-- uncutsql-chain v1 ${parent} ${digest}${upText.slice(header.length)}`;
      writeFileSync(join(directory, `00000${current}.up.sql`), text);
      parent = hashMigrationPair(text, down(current));
      hashes.set(current, parent);
    }
    const current = JSON.parse(readFileSync(lockPath, "utf8")) as LockFile;
    writeFileSync(lockPath, JSON.stringify({ ...current, database, lastMigrationSha256: parent }));
  };

  const at = (id: number): MigrationCheckpoint => {
    if (id === 0) {
      return { id: 0, sha256: null };
    }
    remember();
    const sha256 = hashes.get(id);
    assert.ok(sha256 !== undefined, `no migration file ${id} on disk (compacted?)`);
    return { id, sha256 };
  };

  const lockTable = (name: string): DatabaseTable => {
    const table = lock().database.externals!.tables!.find((item) => item.name === name);
    assert.ok(table, `no external table ${name} in the lock`);
    return table;
  };

  const expectTable = (
    name: string,
    columnKeys: readonly string[],
    key: { readonly columns: readonly string[]; readonly kind: string },
  ): DatabaseTable => {
    const table = lockTable(name);
    const constraint = table.constraints.find(
      (item) =>
        item.kind === key.kind &&
        JSON.stringify(item.properties["columns"]) === JSON.stringify(key.columns),
    );
    assert.ok(constraint, `no ${key.kind} (${key.columns.join(", ")}) on ${name}`);
    return {
      ...table,
      columns: table.columns.filter((column) => columnKeys.includes(column.key)),
      constraints: [constraint],
    };
  };

  const record = async (
    direction: "up" | "down",
    checkpoint: MigrationCheckpoint,
    selected: Dialect<unknown, unknown> = dialect,
  ) => {
    let sources: readonly MigrationSource[] = [];
    const warnings: string[] = [];
    const execute: MigrationExecutor["apply"] = (_target, received) =>
      Effect.sync(() => {
        sources = received;
        return { appliedIds: [], lastAppliedId: checkpoint.id };
      });
    await Effect.runPromise(
      applyGenerated(
        {
          apply: execute,
          checkpoint: () => Effect.succeed(checkpoint),
          dialect: "mysql",
          rollback: execute,
        },
        "target",
        directory,
        direction,
        {
          dialect: Effect.succeed(selected),
          onWarning: (warning) => Effect.sync(() => void warnings.push(warning)),
        },
      ),
    );
    return { sources, warnings };
  };

  return {
    append,
    at,
    configure,
    directory,
    down,
    expectTable,
    generate,
    lock,
    lockTable,
    record,
    up,
  };
};
