// ADR 0076: the platform-neutral part of continuous integration. `runCi` runs the selected checks
// and builds a report; the renderers print it. GitHub, GitLab and git hooks only adapt the report.

import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { Data, Effect, Result } from "effect";

import {
  decodeDatabaseSchema,
  describeChange,
  diffDatabases,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type {
  DatabaseDiff,
  DatabaseSchema,
  DataStatementUse,
  Dialect,
  TableAlteration,
  TableIdentity,
} from "@uncutsql/core";

import { verifyGenerated } from "./apply.ts";
import { loadRange, replayChain, replayFile } from "./chain.ts";
import type { ReplayFile } from "./chain.ts";
import { publishCodegen } from "./codegen-output.ts";
import { generateConfiguredCode } from "./codegen.ts";
import type { resolveConfig } from "./config.ts";
import { refuseDraft } from "./draft.ts";
import { compareGeneratedSchema, readMigrationLock } from "./generate.ts";
import { lineJson, upDecisionsJson } from "./migration-pair.ts";
import { checkSchema } from "./schema-check.ts";
import { loadConfiguredDialect, readSchemaWith } from "./schema-input.ts";
import { renderMigration } from "./workflow.ts";

type Settings = Effect.Success<ReturnType<typeof resolveConfig>>;

export const ciChecks = ["check", "verify", "drift", "codegen", "rebase"] as const;
export type CiCheckName = (typeof ciChecks)[number];
export const defaultCiChecks: readonly CiCheckName[] = ["check", "verify", "drift"];

/** What a pull request does, named so each platform can map it to a label (ADR 0076 Decision 4). */
export const ciSituations = [
  "schema-change",
  "destructive",
  "data-migration",
  "codegen-stale",
  "needs-rebase",
] as const;
export type CiSituation = (typeof ciSituations)[number];

export const failOnValues = ["error", "warning", ...ciSituations] as const;
export type FailOn = (typeof failOnValues)[number];

export interface CiMessage {
  readonly file?: string;
  readonly line?: number;
  readonly message: string;
  readonly severity: "error" | "warning";
}

export interface CiCheckResult {
  readonly messages: readonly CiMessage[];
  /** `base` reports a base revision that could not be read when `rebase` is not selected. */
  readonly name: CiCheckName | "base";
  /** `skip` carries the reason as a warning-free message in `reason`. */
  readonly reason?: string;
  readonly status: "fail" | "pass" | "skip" | "warn";
}

/** One effect of a migration on data, from its resolved diff (ADR 0076 Decision 3). */
export interface CiRisk {
  readonly kind:
    | "column-removed"
    | "data-statement"
    | "migrated"
    | "table-removed"
    | "type-change-may-fail"
    | "type-change-may-lose";
  /** `destructive` may lose data; `guarded` refuses to run on data it would lose; `notice` is neither. */
  readonly level: "destructive" | "guarded" | "notice";
  readonly subject: string;
}

export interface CiMigration {
  readonly changes: readonly string[];
  readonly file: string;
  readonly id: number;
  readonly risks: readonly CiRisk[];
  /** Why the migration could not be classified; its `changes` and `risks` are then empty. */
  readonly unclassified?: string;
}

export interface CiReport {
  readonly base?: string;
  readonly checks: readonly CiCheckResult[];
  /** The migrations the branch adds over `base`; absent without `base`. */
  readonly migrations?: readonly CiMigration[];
  readonly situations: readonly CiSituation[];
  readonly status: "fail" | "pass";
  readonly version: 1;
}

export interface CiOptions {
  readonly base?: string;
  readonly checks: readonly CiCheckName[];
  readonly cwd: string;
  readonly directory: string;
  readonly failOn: readonly FailOn[];
}

export class CiFailure extends Data.TaggedError("CiFailure")<{ readonly message: string }> {}

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : typeof error === "string" ? error : String(error);

/**
 * Messages of a failure, one per line. A line starting with a `.sql` path, with or without a line
 * number, is located there, which is how the CLI's own messages name a file.
 */
const toMessages = (text: string, severity: CiMessage["severity"], cwd: string): CiMessage[] =>
  text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      const match = /^([^\s:]+\.sql)(?::(\d+))?: (.*)$/.exec(line);
      if (!match) {
        return { message: line, severity };
      }
      const [, path, number, rest] = match;
      return {
        file: relative(cwd, resolve(cwd, path!)),
        ...(number !== undefined && { line: Number(number) }),
        message: rest!,
        severity,
      };
    });

const result = (name: CiCheckResult["name"], messages: readonly CiMessage[]): CiCheckResult => ({
  messages,
  name,
  status: messages.some((item) => item.severity === "error")
    ? "fail"
    : messages.length
      ? "warn"
      : "pass",
});

const skipped = (name: CiCheckName, reason: string): CiCheckResult => ({
  messages: [],
  name,
  reason,
  status: "skip",
});

/** Runs one check; a failure of its effect becomes its error messages. */
const run = <E, R>(
  name: CiCheckName,
  cwd: string,
  effect: Effect.Effect<readonly CiMessage[] | CiCheckResult, E, R>,
) =>
  Effect.map(Effect.result(effect), (outcome) =>
    Result.isSuccess(outcome)
      ? "status" in outcome.success
        ? outcome.success
        : result(name, outcome.success)
      : result(name, toMessages(errorMessage(outcome.failure), "error", cwd)),
  );

type AnyDialect = Dialect<unknown, unknown, Error, never>;

const schemaAst = (dialect: AnyDialect, path: string) =>
  readSchemaWith(dialect, path, process.stdin);

const checkStep = (config: Settings, cwd: string) =>
  config.schema === undefined
    ? Effect.succeed(skipped("check", "No schema is configured."))
    : run("check", cwd, Effect.as(checkSchema(config, config.schema), []));

const verifyStep = (config: Settings, dialect: AnyDialect, directory: string, cwd: string) =>
  run(
    "verify",
    cwd,
    Effect.gen(function* () {
      yield* refuseDraft(directory);
      const schema =
        dialect.supportsExternals && config.schema !== undefined
          ? yield* schemaAst(dialect, config.schema)
          : undefined;
      const { warning } = yield* verifyGenerated(directory, dialect, schema);
      return warning === undefined ? [] : toMessages(warning, "warning", cwd);
    }),
  );

const driftStep = (config: Settings, dialect: AnyDialect, directory: string, cwd: string) =>
  config.schema === undefined
    ? Effect.succeed(skipped("drift", "No schema is configured."))
    : run(
        "drift",
        cwd,
        Effect.gen(function* () {
          const ast = yield* schemaAst(dialect, config.schema!);
          const { diff } = yield* compareGeneratedSchema(
            dialect,
            ast,
            directory,
            config.config.managedSchemas,
          );
          return diff.changes.length
            ? [
                {
                  file: relative(cwd, resolve(cwd, config.schema!)),
                  message: `The schema has changes no migration holds: ${diff.changes.flatMap(describeSchemaChange).join("; ")}. Run uncutsql generate.`,
                  severity: "error" as const,
                },
              ]
            : [];
        }),
      );

const codegenStep = (config: Settings, cwd: string) =>
  Object.keys(config.generators).length === 0
    ? Effect.succeed(skipped("codegen", "No generator is configured."))
    : run(
        "codegen",
        cwd,
        Effect.gen(function* () {
          const generated = yield* generateConfiguredCode(config);
          const warnings = generated.diagnostics
            .filter((item) => item.severity === "warning")
            .map((item) => ({ message: item.message, severity: "warning" as const }));
          yield* publishCodegen(generated.outputs, config, true, cwd);
          return warnings;
        }),
      );

const execFileAsync = promisify(execFile);

const git = (cwd: string, ...args: string[]) =>
  Effect.tryPromise({
    catch: (cause) => new CiFailure({ message: `git ${args[0]}: ${errorMessage(cause)}` }),
    try: () => execFileAsync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 }),
  }).pipe(Effect.map(({ stdout }) => stdout));

/**
 * The migrations directory as `ref` holds it, in a temporary directory removed after `use`;
 * `undefined` when `ref` has no such directory (the branch adds the first migration).
 */
const withBaseDirectory = <A, E, R>(
  cwd: string,
  directory: string,
  ref: string,
  use: (path: string | undefined) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const top = (yield* git(cwd, "rev-parse", "--show-toplevel")).trim();
    const path = relative(top, resolve(cwd, directory)).split("\\").join("/");
    yield* git(cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`).pipe(
      Effect.mapError(() => new CiFailure({ message: `Unknown base revision: ${ref}` })),
    );
    const listed = yield* git(top, "ls-tree", "-r", "--name-only", ref, "--", path);
    const names = listed.split("\n").filter((name) => name);
    if (!names.length) {
      return yield* use(undefined);
    }
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        catch: (cause) => new CiFailure({ message: errorMessage(cause) }),
        try: () => mkdtemp(join(tmpdir(), "uncutsql-ci-")),
      }),
      (root) =>
        Effect.gen(function* () {
          // `git archive` keeps the bytes as committed: line endings are not converted.
          yield* Effect.tryPromise({
            catch: (cause) => new CiFailure({ message: errorMessage(cause) }),
            try: () =>
              new Promise<void>((done, failed) => {
                const archive = spawn("git", ["archive", "--format=tar", ref, "--", path], {
                  cwd: top,
                  stdio: ["ignore", "pipe", "pipe"],
                });
                const extract = spawn("tar", ["-x", "-C", root], {
                  stdio: ["pipe", "ignore", "pipe"],
                });
                archive.stdout.pipe(extract.stdin);
                // Both processes must end, in either order, before the directory is read.
                const ended = (child: ChildProcess, name: string) =>
                  new Promise<string | undefined>((settle) => {
                    let stderr = "";
                    child.stderr?.on("data", (chunk: Buffer) => (stderr += String(chunk)));
                    child.on("error", (error) => settle(`${name}: ${error.message}`));
                    child.on("close", (code) =>
                      settle(
                        code === 0 ? undefined : `${name} exited with ${code}: ${stderr.trim()}`,
                      ),
                    );
                  });
                void Promise.all([ended(archive, "git archive"), ended(extract, "tar")]).then(
                  (failures) => {
                    const failure = failures.find((item) => item !== undefined);
                    return failure === undefined ? done() : failed(new Error(failure));
                  },
                );
              }),
          });
          return yield* use(join(root, path));
        }),
      (root) => Effect.promise(() => rm(root, { force: true, recursive: true })),
    );
  });

interface ChainEntry {
  readonly id: number;
  /** A compacted baseline stands for its prefix with its checkpoint (ADR 0037 Decision 1). */
  readonly key: string;
}

const chainOf = (dialect: AnyDialect, directory: string | undefined) =>
  Effect.gen(function* () {
    if (directory === undefined) {
      return { entries: [] as ChainEntry[], files: [], lock: undefined };
    }
    const lock = yield* readMigrationLock(directory, dialect.name);
    if (lock === undefined) {
      return { entries: [] as ChainEntry[], files: [], lock };
    }
    const files = yield* loadRange(directory, lock, { id: 0, sha256: null }, "verify");
    const entries = files.map((file) => ({
      id: file.id,
      key: file.baselineCheckpoint ?? file.sha256,
    }));
    return { entries, files, lock };
  });

/**
 * The last ID both chains hold with the same bytes; 0 when they share nothing. As `rebase` does
 * (ADR 0037 Decision 1), below the first comparable position one chain only has a compacted range.
 */
const commonPrefix = (branch: readonly ChainEntry[], base: readonly ChainEntry[]) => {
  const keys = (entries: readonly ChainEntry[]) =>
    new Map(entries.map((entry) => [entry.id, entry.key]));
  const branchKeys = keys(branch);
  const baseKeys = keys(base);
  const first = Math.max(branch[0]?.id ?? 1, base[0]?.id ?? 1);
  const end = Math.min(branch.at(-1)?.id ?? 0, base.at(-1)?.id ?? 0);
  let common = 0;
  for (let id = first; id <= end && branchKeys.get(id) === baseKeys.get(id); id++) {
    common = id;
  }
  return common;
};

const identity = (table: { catalog?: string; name: string; schema?: string }) =>
  [table.catalog, table.schema, table.name].filter((part) => part !== undefined).join(".");

const sameTable = (
  a: { catalog?: string; name: string; schema?: string },
  b: { catalog?: string; name: string; schema?: string },
) => identity(a) === identity(b);

/** The risks of a resolved diff (ADR 0076 Decision 3): the changes that touch stored rows. */
export const diffRisks = (diff: DatabaseDiff): CiRisk[] => {
  const risks: CiRisk[] = [];
  const guarded = (table: { name: string }, column?: string) =>
    (diff.dropGuards ?? []).some(
      (guard) => sameTable(guard.table, table) && guard.column === column,
    );
  const migrated = (table: { name: string }, column?: string) =>
    (diff.migrations ?? []).some(
      (subject) =>
        !("enum" in subject) && sameTable(subject.table, table) && subject.column === column,
    );
  for (const change of diff.changes) {
    if (change._tag === "TableRemoved" && !migrated(change.table)) {
      risks.push({
        kind: "table-removed",
        level: guarded(change.table) ? "guarded" : "destructive",
        subject: identity(change.table),
      });
    }
    if (change._tag === "TableChanged" || change._tag === "TableRenamed") {
      for (const alteration of change.changes) {
        if (
          alteration._tag === "ColumnRemoved" &&
          !migrated(change.table, alteration.column.name)
        ) {
          risks.push({
            kind: "column-removed",
            level: guarded(change.table, alteration.column.name) ? "guarded" : "destructive",
            subject: `${identity(change.table)}.${alteration.column.name}`,
          });
        }
      }
    }
  }
  for (const answer of diff.typeChanges ?? []) {
    const subject = `${identity(answer.table)}.${answer.column}`;
    if (answer.migrate) {
      continue;
    }
    const classification = answer.classification;
    if (classification === "may_lose" || classification === "both") {
      risks.push({
        kind: "type-change-may-lose",
        level: answer.loss === "guard" ? "guarded" : "destructive",
        subject,
      });
    }
    if (classification === "may_fail" || classification === "both") {
      risks.push({
        kind: "type-change-may-fail",
        // A fallback replaces the values that do not convert; failing refuses to run instead.
        level:
          answer.failure !== undefined && "fallback" in answer.failure ? "destructive" : "guarded",
        subject,
      });
    }
  }
  for (const subject of diff.migrations ?? []) {
    risks.push({
      kind: "migrated",
      level: "notice",
      subject:
        "enum" in subject
          ? `${identity(subject.enum)} value ${JSON.stringify(subject.value)}`
          : subject.column === undefined
            ? identity(subject.table)
            : `${identity(subject.table)}.${subject.column}`,
    });
  }
  return risks;
};

const isWrite = (use: DataStatementUse) => use.kind !== "query" && use.kind !== "lock";

/**
 * The data statements of a migration that its author wrote: those the generator does not write
 * itself for the same change (a table rebuild, a guard), found by rendering the change again and
 * removing its statements, compared by their encoding, once each.
 */
const authoredData = (
  dialect: AnyDialect,
  directory: string,
  parents: readonly ReplayFile[],
  comparison: { after: DatabaseSchema; before: DatabaseSchema; diff: DatabaseDiff },
  decisions: unknown,
  found: readonly DataStatementUse[],
) =>
  Effect.gen(function* () {
    if (!found.length) {
      return [];
    }
    const rendered = yield* Effect.result(renderMigration(dialect, comparison, decisions));
    if (Result.isFailure(rendered) || !rendered.success.trim()) {
      return found;
    }
    const generated: string[] = [];
    yield* Effect.result(
      replayChain(
        directory,
        [...parents, { path: join(directory, "generated.up.sql"), sql: rendered.success }],
        dialect,
        undefined,
        false,
        (use) => {
          const own =
            use.document === undefined ? parents.length === 0 : use.document === parents.length;
          if (own && isWrite(use)) {
            generated.push(use.print);
          }
        },
      ),
    );
    return found.filter((use) => {
      const at = generated.indexOf(use.print);
      if (at === -1) {
        return true;
      }
      generated.splice(at, 1);
      return false;
    });
  });

const tableName = (table: { identity: TableIdentity }) => identity(table.identity);

const describeAlteration = (table: string, alteration: TableAlteration): string => {
  switch (alteration._tag) {
    case "ColumnAdded":
      return `column ${table}.${alteration.column.name} added (${alteration.column.dataType})`;
    case "ColumnRemoved":
      return `column ${table}.${alteration.column.name} removed`;
    case "ColumnRenamed":
      return `column ${table}.${alteration.before.name} renamed to ${alteration.after.name}${
        alteration.fields.length ? ` (${alteration.fields.join(", ")} changed)` : ""
      }`;
    case "ColumnChanged":
      return alteration.fields.includes("dataType")
        ? `column ${table}.${alteration.after.name} type ${alteration.before.dataType} -> ${alteration.after.dataType}${
            alteration.fields.includes("constraints") ? ", constraints changed" : ""
          }`
        : `column ${table}.${alteration.after.name} constraints changed`;
    case "ColumnOrderChanged":
      return `column order of ${table} changed`;
    case "IndexAdded":
      return `index ${alteration.index.name} on ${table} added`;
    case "IndexRemoved":
      return `index ${alteration.index.name} on ${table} removed`;
    case "IndexChanged":
      return `index ${alteration.after.name} on ${table} changed`;
    case "TableConstraintsChanged":
      return `constraints of ${table} changed`;
    case "TableOptionsChanged":
      return `options of ${table} changed`;
  }
};

/** Readable lines of one change: tables and columns in words, other objects as core words them. */
const describeSchemaChange = (change: DatabaseDiff["changes"][number]): string[] => {
  switch (change._tag) {
    case "TableAdded":
      return [`table ${identity(change.table)} added`];
    case "TableRemoved":
      return [`table ${identity(change.table)} removed`];
    case "TableRenamed":
      return [
        `table ${tableName(change.before)} renamed to ${tableName(change.after)}`,
        ...change.changes.map((item) => describeAlteration(tableName(change.after), item)),
      ];
    case "TableChanged":
      return change.changes.map((item) => describeAlteration(tableName(change.after), item));
    default:
      return [describeChange(change)];
  }
};

/** The decisions an up file recorded, without the finalize answers core does not read. */
const recordedDecisions = (sql: string) => {
  const parsed = lineJson(upDecisionsJson(sql) ?? "");
  if (parsed === null || typeof parsed !== "object" || !("decisions" in parsed)) {
    return undefined;
  }
  const { statements: _statements, ...decisions } = parsed as Record<string, unknown>;
  return decisions;
};

/** The `before` and `after` schemas recorded decisions hold, when both decode. */
const recordedSides = (decisions: Record<string, unknown> | undefined) =>
  Effect.gen(function* () {
    if (decisions?.before === undefined || decisions.after === undefined) {
      return undefined;
    }
    const before = yield* Effect.result(decodeDatabaseSchema(decisions.before));
    const after = yield* Effect.result(decodeDatabaseSchema(decisions.after));
    return Result.isSuccess(before) && Result.isSuccess(after)
      ? { after: after.success, before: before.success }
      : undefined;
  });

const describeData = (use: DataStatementUse) =>
  use.target === undefined ? use.kind : `${use.kind} ${identity(use.target)}`;

/**
 * The migrations of `directory` after `common`, each classified against the schema its parent
 * reaches: the diff the generator resolved, with the decisions the up file recorded.
 */
const classifyMigrations = (
  dialect: AnyDialect,
  directory: string,
  chain: Effect.Success<ReturnType<typeof chainOf>>,
  common: number,
  cwd: string,
) =>
  Effect.gen(function* () {
    const migrations: CiMigration[] = [];
    if (chain.lock === undefined) {
      return migrations;
    }
    const replayFiles = chain.files.map((file) => replayFile(directory, file));
    const empty: DatabaseSchema =
      dialect.emptyDatabaseSchema === undefined
        ? { tables: [] }
        : yield* decodeDatabaseSchema(dialect.emptyDatabaseSchema);
    const schemaAt = (count: number, onData?: (use: DataStatementUse) => void) =>
      count === 0
        ? Effect.succeed({ replayed: empty as DatabaseSchema | undefined, stopped: undefined })
        : Effect.map(
            replayChain(directory, replayFiles.slice(0, count), dialect, undefined, false, onData),
            ({ replayed, unmodelled, unparsed }) => ({ replayed, stopped: unmodelled ?? unparsed }),
          );
    for (let index = 0; index < chain.files.length; index++) {
      const file = chain.files[index]!;
      if (file.id <= common) {
        continue;
      }
      const path = relative(cwd, replayFiles[index]!.path);
      const entry = { file: path, id: file.id };
      const before = yield* Effect.result(schemaAt(index));
      const data: DataStatementUse[] = [];
      const after = yield* Effect.result(
        schemaAt(index + 1, (use) => {
          // A single document has no index; with several, the last one is this file.
          const own = use.document === undefined ? index === 0 : use.document === index;
          if (own && isWrite(use)) {
            data.push(use);
          }
        }),
      );
      if (Result.isFailure(before) || Result.isFailure(after)) {
        const failure = Result.isFailure(after)
          ? after.failure
          : (before as Result.Failure<never, unknown>).failure;
        migrations.push({ ...entry, changes: [], risks: [], unclassified: errorMessage(failure) });
        continue;
      }
      const stopped = before.success.stopped ?? after.success.stopped;
      if (stopped !== undefined || !before.success.replayed || !after.success.replayed) {
        migrations.push({
          ...entry,
          changes: [],
          risks: [],
          unclassified: stopped ?? "The replay stopped before this migration.",
        });
        continue;
      }
      // The generator resolved the decisions against the schemas they record, which a replay
      // reaches structurally but not byte for byte: classify against those when present.
      const decisions = recordedDecisions(file.sql);
      const sides = yield* recordedSides(decisions);
      const comparison = sides ?? {
        after: after.success.replayed,
        before: before.success.replayed,
      };
      const resolved = yield* Effect.result(
        resolveMigrationDecisions(
          comparison.before,
          comparison.after,
          decisions,
          dialect.typeChange,
        ),
      );
      // A migration written by hand records no decisions: its raw diff is all there is.
      const diff = Result.isSuccess(resolved)
        ? resolved.success.diff
        : yield* diffDatabases(comparison.before, comparison.after);
      const authored = yield* authoredData(
        dialect,
        directory,
        replayFiles.slice(0, index),
        { ...comparison, diff },
        decisions,
        data,
      );
      migrations.push({
        ...entry,
        changes: diff.changes.flatMap(describeSchemaChange),
        risks: [
          ...diffRisks(diff),
          ...authored.map((use) => ({
            kind: "data-statement" as const,
            level: "notice" as const,
            subject: describeData(use),
          })),
        ],
      });
    }
    return migrations;
  });

const situationsOf = (
  checks: readonly CiCheckResult[],
  migrations: readonly CiMigration[] | undefined,
): CiSituation[] => {
  const found = new Set<CiSituation>();
  const risks = (migrations ?? []).flatMap((migration) => migration.risks);
  if (migrations?.length) {
    found.add("schema-change");
  }
  if (risks.some((risk) => risk.level === "destructive")) {
    found.add("destructive");
  }
  if (risks.some((risk) => risk.kind === "data-statement" || risk.kind === "migrated")) {
    found.add("data-migration");
  }
  for (const check of checks) {
    if (check.name === "codegen" && check.status === "fail") {
      found.add("codegen-stale");
    }
    if (check.name === "rebase" && check.status === "fail") {
      found.add("needs-rebase");
    }
  }
  return ciSituations.filter((situation) => found.has(situation));
};

/** Whether the report meets one of the `--fail-on` conditions. */
const failsOn = (report: Omit<CiReport, "status">, failOn: readonly FailOn[]) =>
  failOn.some((condition) =>
    condition === "error"
      ? report.checks.some((check) => check.status === "fail")
      : condition === "warning"
        ? report.checks.some((check) => check.status === "fail" || check.status === "warn")
        : report.situations.includes(condition),
  );

export const runCi = (config: Settings, options: CiOptions) =>
  Effect.gen(function* () {
    const { cwd, directory } = options;
    const selected = new Set(options.checks);
    const dialect = (yield* loadConfiguredDialect(config)) as AnyDialect;
    const checks: CiCheckResult[] = [];
    if (selected.has("check")) {
      checks.push(yield* checkStep(config, cwd));
    }
    if (selected.has("verify")) {
      checks.push(yield* verifyStep(config, dialect, directory, cwd));
    }
    if (selected.has("drift")) {
      checks.push(yield* driftStep(config, dialect, directory, cwd));
    }
    if (selected.has("codegen")) {
      checks.push(yield* codegenStep(config, cwd));
    }
    let migrations: CiMigration[] | undefined;
    if (options.base === undefined) {
      if (selected.has("rebase")) {
        checks.push(skipped("rebase", "No base revision is given (--base)."));
      }
    } else {
      const base = options.base;
      const outcome = yield* Effect.result(
        withBaseDirectory(cwd, directory, base, (baseDirectory) =>
          Effect.gen(function* () {
            const branch = yield* chainOf(dialect, directory);
            const target = yield* chainOf(dialect, baseDirectory);
            const common = commonPrefix(branch.entries, target.entries);
            const behind = target.entries.filter((entry) => entry.id > common).length;
            const classified = yield* classifyMigrations(dialect, directory, branch, common, cwd);
            return { behind, classified, common };
          }),
        ),
      );
      if (Result.isSuccess(outcome)) {
        migrations = outcome.success.classified;
        if (selected.has("rebase")) {
          const { behind, common } = outcome.success;
          checks.push(
            result(
              "rebase",
              behind
                ? [
                    {
                      message: `${base} has ${behind} migration(s) after migration ${common} that this branch does not hold. Run uncutsql rebase --onto <the base's migrations directory>.`,
                      severity: "error",
                    },
                  ]
                : [],
            ),
          );
        }
      } else if (selected.has("rebase")) {
        checks.push(result("rebase", toMessages(errorMessage(outcome.failure), "error", cwd)));
      } else {
        checks.push({
          messages: toMessages(errorMessage(outcome.failure), "error", cwd),
          name: "base",
          status: "fail",
        });
      }
    }
    const situations = situationsOf(checks, migrations);
    const partial = {
      ...(options.base !== undefined && { base: options.base }),
      checks,
      ...(migrations !== undefined && { migrations }),
      situations,
      version: 1 as const,
    };
    return {
      ...partial,
      status: failsOn(partial, options.failOn) ? "fail" : "pass",
    } satisfies CiReport;
  });

const riskWords: Record<CiRisk["kind"], string> = {
  "column-removed": "column removed",
  "data-statement": "data statement",
  migrated: "data carried by the migration",
  "table-removed": "table removed",
  "type-change-may-fail": "type change may fail",
  "type-change-may-lose": "type change may lose data",
};

const statusWords: Record<CiCheckResult["status"], string> = {
  fail: "failed",
  pass: "passed",
  skip: "skipped",
  warn: "passed with warnings",
};

const located = (message: CiMessage) =>
  message.file === undefined
    ? message.message
    : `${message.file}${message.line === undefined ? "" : `:${message.line}`}: ${message.message}`;

/** For a terminal or a git hook: one line per check, then its messages. */
export const renderText = (report: CiReport) => {
  const lines: string[] = [];
  for (const check of report.checks) {
    lines.push(
      `${check.name}: ${statusWords[check.status]}${check.reason ? ` (${check.reason})` : ""}`,
    );
    for (const message of check.messages) {
      lines.push(`  ${message.severity}: ${located(message)}`);
    }
  }
  for (const migration of report.migrations ?? []) {
    lines.push(`migration ${migration.file}:`);
    if (migration.unclassified !== undefined) {
      lines.push(`  not classified: ${migration.unclassified}`);
    }
    for (const risk of migration.risks) {
      lines.push(`  ${risk.level}: ${riskWords[risk.kind]}: ${risk.subject}`);
    }
    for (const change of migration.changes) {
      lines.push(`  change: ${change}`);
    }
  }
  if (report.situations.length) {
    lines.push(`situations: ${report.situations.join(", ")}`);
  }
  lines.push(`status: ${report.status}`);
  return lines.join("\n");
};

/** The marker a platform finds its previous comment by. */
const markdownMarker = "<!-- uncutsql-ci -->";

const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");

/** For a pull request comment, a merge request note or a job summary. */
export const renderMarkdown = (report: CiReport) => {
  const lines = [markdownMarker, "## uncutsql", ""];
  lines.push("| Check | Result |", "| --- | --- |");
  for (const check of report.checks) {
    lines.push(
      `| ${check.name} | ${statusWords[check.status]}${check.reason ? ` (${cell(check.reason)})` : ""} |`,
    );
  }
  const messages = report.checks.flatMap((check) =>
    check.messages.map(
      (message) => `- **${check.name}** (${message.severity}): ${located(message)}`,
    ),
  );
  if (messages.length) {
    lines.push("", ...messages);
  }
  if (report.migrations !== undefined) {
    lines.push("", `### Migrations added over \`${report.base}\``, "");
    if (!report.migrations.length) {
      lines.push("None.");
    }
    for (const migration of report.migrations) {
      const flagged = migration.risks.filter((risk) => risk.level !== "notice");
      lines.push(`**\`${migration.file}\`**`, "");
      if (migration.unclassified !== undefined) {
        lines.push(`Not classified: ${migration.unclassified}`, "");
      }
      for (const risk of flagged) {
        lines.push(`- **${risk.level}**: ${riskWords[risk.kind]}: \`${risk.subject}\``);
      }
      for (const risk of migration.risks.filter((item) => item.level === "notice")) {
        lines.push(`- ${riskWords[risk.kind]}: \`${risk.subject}\``);
      }
      if (migration.changes.length) {
        lines.push(
          "",
          `<details><summary>${migration.changes.length} change(s)</summary>`,
          "",
          ...migration.changes.map((change) => `- ${change}`),
          "",
          "</details>",
        );
      }
      lines.push("");
    }
  }
  if (report.situations.length) {
    lines.push("", `Situations: ${report.situations.map((item) => `\`${item}\``).join(", ")}`);
  }
  lines.push("", `Status: **${report.status}**`);
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n")}\n`;
};
