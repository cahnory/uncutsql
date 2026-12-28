import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";

import { Effect, Result } from "effect";

import { ParseError } from "@uncutsql/codec";
import {
  changedExternals,
  dataStatementKeys,
  decodeDatabaseSchema,
  diffDatabases,
  diffStructures,
  mergeMigrationDecisions,
  mergeStatementDecisions,
  MigrationDecisionError,
  overlappingWrites,
  prepareMigrationDecisions,
  readsAfterWrite,
  SchemaDiffError,
  statementDecisionsRecord,
  structuralKey,
  tableStatements,
} from "@uncutsql/core";
import type {
  DatabaseSchema,
  DataFlow,
  Dialect,
  DiffDiagnostic,
  ExternalChange,
  MigrationDecision,
  MigrationDecisions,
  MigrationSource,
  StatementEdit,
  StatementFile,
  StatementFlow,
  StatementRecord,
  StructuralKey,
} from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import {
  ApplicationError,
  describeChanges,
  loadRange,
  parseDocuments,
  preconditionMessage,
  replayDocuments,
} from "./chain.ts";
import {
  authoredPairStatements,
  collectDataUses,
  collectFlows,
  collectPairFlows,
  describeDataStatements,
  holdsDataStatements,
  tableLabel,
} from "./data-tables.ts";
import { recordStatementDecisions, validatePairWithQuestions } from "./finalize.ts";
import type { MigrationPairText } from "./finalize.ts";
import {
  checkMigrationFiles,
  describeExternalChange,
  readMigrationLock,
  withMigrationDirectoryLock,
} from "./generate.ts";
import type { ConfirmExternals } from "./generate.ts";
import { schemaDigest } from "./lock.ts";
import type { SchemaLock } from "./lock.ts";
import {
  baselinePairNames,
  lineEntries,
  pairNames,
  parseDown,
  unavailableDown,
  upDecisionsJson,
} from "./migration-pair.ts";
import { publishMigrationPairsOrReport } from "./publication.ts";
import {
  analyzeCarried,
  answersMigrate,
  carriedFile,
  carriedOrder,
  carryInto,
  changedFindings,
  describeStep,
  otherChange,
  overlappedStatements,
  pairFindings,
  recordedStatements,
  regeneratedStep,
  statementAt,
  statementId,
  statementPrint,
  statementsBeforeFill,
} from "./rebase-carried.ts";
import type {
  CarriedFile,
  CarriedSide,
  CarriedStatement,
  ConversionKey,
  Placement,
  Rebased,
} from "./rebase-carried.ts";
import {
  decisionKind,
  decisionSubject,
  decodeRebaseDecisions,
  keptResolution,
  retargetable,
} from "./rebase-decisions.ts";
import type { RebaseDecision, RebaseDecisions, RebaseResolution } from "./rebase-decisions.ts";
import { toDesiredSchema } from "./schema-input.ts";
import { renderMigrationFile } from "./workflow.ts";

const lockName = "uncutsql.lock.json";
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const fail = (text: string) => Effect.fail(new ApplicationError({ message: text }));
const io = <A>(label: string, operation: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) => new ApplicationError({ message: `${label}: ${message(cause)}` }),
    try: operation,
  });

interface ChainFile {
  readonly baseline: boolean;
  readonly down: string;
  readonly id: number;
  readonly name: string;
  readonly sha256: string;
  readonly sql: string;
}

interface Chain {
  readonly directory: string;
  readonly files: readonly ChainFile[];
  readonly lock: SchemaLock;
  readonly lockSource: string;
}

/** The checks `verify` runs first; call under the directory writer lock. */
const readChain = (directory: string, dialect: string) =>
  Effect.gen(function* () {
    const lock = yield* readMigrationLock(directory, dialect).pipe(
      Effect.mapError(
        (error) => new ApplicationError({ message: `${directory}: ${error.message}` }),
      ),
    );
    yield* checkMigrationFiles(directory, lock);
    const loaded = yield* loadRange(directory, lock, { id: 0, sha256: null }, "verify");
    const lockPath = join(directory, lockName);
    return {
      directory,
      files: loaded.map(({ baselineCheckpoint, down, id, sha256, sql }: MigrationSource) => {
        const baseline = baselineCheckpoint !== undefined;
        return {
          baseline,
          down: "sql" in down ? down.sql : down.text,
          id,
          name: (baseline ? baselinePairNames(id) : pairNames(id)).up,
          sha256,
          sql,
        };
      }),
      lock,
      lockSource: yield* io(lockPath, () => readFile(lockPath, "utf8")),
    } satisfies Chain;
  });

/** The hash at a position: a compacted baseline stands for its prefix with its checkpoint. */
const hashAt = ({ files, lock }: Chain, id: number) =>
  lock.baseline?.id === id
    ? lock.baseline.checkpoint
    : files.find((file) => file.id === id)?.sha256;

/** The last migration ID of the longest common prefix (ADR 0037 Decision 1). */
const commonPrefix = (branch: Chain, target: Chain) =>
  Effect.gen(function* () {
    // Below the first comparable position one chain only has a compacted range.
    const first = Math.max(branch.lock.baseline?.id ?? 1, target.lock.baseline?.id ?? 1);
    const end = Math.min(branch.lock.lastMigrationId, target.lock.lastMigrationId);
    let common = 0;
    for (let id = first; id <= end && hashAt(branch, id) === hashAt(target, id); id++) {
      common = id;
    }
    if (common) {
      return common;
    }
    return yield* fail(
      first === 1
        ? `${branch.directory} and ${target.directory} share no migration`
        : `The migrations of ${branch.directory} and ${target.directory} do not match at migration ${first}: the branch's own migrations would start inside a compacted range, or the chains share no migration`,
    );
  });

/**
 * Parses each file as one document. Parsing stops at the first file that does not parse, whose
 * message is returned with the documents before it.
 */
const parseFiles = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  directory: string,
  files: readonly ChainFile[],
) =>
  Effect.gen(function* () {
    const parts: Ast[] = [];
    for (const file of files) {
      const parsed = yield* Effect.result(dialect.parse(file.sql));
      if (Result.isFailure(parsed)) {
        const path = join(directory, file.name);
        const error: Error = parsed.failure;
        const line = error instanceof ParseError ? error.line : undefined;
        return {
          failure: `${line === undefined ? path : `${path}:${line}`}: ${error.message}`,
          message: line === undefined ? error.message : `line ${line}: ${error.message}`,
          parts,
        };
      }
      parts.push(parsed.success);
    }
    return { failure: undefined, message: "", parts };
  });

interface ReplayFile {
  readonly directory: string;
  readonly file: ChainFile;
}

/** `<file> statement <n>: <message>` per failure, numbered as `verify` numbers statements. */
const describeFailures = (
  files: readonly ReplayFile[],
  diagnostics: readonly DiffDiagnostic[],
  fallback: string,
) =>
  diagnostics
    .map(({ document, message: text, statement }) => {
      if (statement === undefined) {
        return `${fallback}: ${text}`;
      }
      const { directory, file } = files[document ?? 0]!;
      return `${join(directory, file.name)} statement ${statement + 1}: ${text}`;
    })
    .join("\n");

const replayFailure = (files: readonly ReplayFile[], error: Error, fallback: string) =>
  error instanceof SchemaDiffError
    ? describeFailures(files, error.diagnostics, fallback)
    : `${fallback}: ${error.message}`;

/** The original index of the statement at `index` once the skipped statements are removed. */
const originalIndex = (edits: ReadonlyMap<number, StatementEdit>, index: number) => {
  let original = index;
  for (const edit of [...edits.values()].sort((a, b) => a.statement - b.statement)) {
    if (edit.action === "skip" && edit.statement <= original) {
      original++;
    }
  }
  return original;
};

/** The source of `file` with `edits` applied, parsed again. A refusal is a message. */
const editFile = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  file: Pick<ChainFile, "sql">,
  edits: ReadonlyMap<number, StatementEdit>,
) =>
  Effect.gen(function* () {
    if (!dialect.editStatements) {
      return yield* fail(unsupportedEdits(dialect.name));
    }
    const sql = yield* dialect.editStatements(file.sql, [...edits.values()]);
    return { ast: yield* dialect.parse(sql), sql };
  });

const unsupportedEdits = (dialect: string) =>
  `skip and retarget are not supported yet for the ${dialect} dialect`;

/**
 * Answers one failure; `pending` leaves it unanswered. `finding` is the `Undeclared<Kind>` code of an
 * `analysis` decision that `retarget` can answer.
 */
type Answer<E, R> = (
  failure: RebaseDecision,
  finding?: string,
) => Effect.Effect<RebaseResolution, E, R>;

interface BranchFile {
  /** The down file of a kept migration whose statements the answers edited. */
  readonly down?: { readonly edits: readonly StatementEdit[]; readonly sql: string } | undefined;
  /** Empty when the migration keeps its SQL. */
  readonly edits: readonly StatementEdit[];
  readonly file: ChainFile;
  readonly sql: string;
}

/**
 * Replays the target chain, then the branch's own migrations on it. Failures are answered in
 * chain order: failing statements, then a file that does not parse, then the final check against
 * `after`. Each answer is applied before a later failure is asked, so a statement fails here only
 * if it fails with the earlier answers. A `regenerate` ends the replay before its migration:
 * `regenerate` in the result is the index of that migration in `own`, and `tip` the structure
 * before it. With `strict`, an answer that cannot be applied, or a retargeted statement that
 * still fails, fails the replay; otherwise the answer is returned and has no effect. `rewrites`
 * is false when the target is a prefix of the branch: nothing is written then, so neither a parse
 * nor a final decision is made.
 */
const replayRebased = <Ast, Plan, E extends Error, R, E2, R2>(
  dialect: Dialect<Ast, Plan, E, R>,
  target: Chain,
  branch: string,
  own: readonly ChainFile[],
  rewrites: boolean,
  after: DatabaseSchema,
  answer: Answer<E2, R2>,
  strict: boolean,
) =>
  Effect.gen(function* () {
    const externals = dialect.supportsExternals ? after.externals : undefined;
    const files: ReplayFile[] = [
      ...target.files.map((file) => ({ directory: target.directory, file })),
      ...own.map((file) => ({ directory: branch, file })),
    ];
    const replay = (parts: readonly Ast[], fallback: string) =>
      replayDocuments(dialect, parts, externals).pipe(
        Effect.mapError(
          (error) => new ApplicationError({ message: replayFailure(files, error, fallback) }),
        ),
      );

    const base = yield* parseFiles(dialect, target.directory, target.files);
    // The statements before a file that does not parse are reported first.
    const baseStructure = base.parts.length
      ? yield* replay(base.parts, target.directory)
      : undefined;
    if (base.failure !== undefined) {
      return yield* fail(base.failure);
    }

    const added = yield* parseFiles(dialect, branch, own);
    const parts = [...base.parts, ...added.parts];
    const rebased: BranchFile[] = own.map((file) => ({ edits: [], file, sql: file.sql }));
    const edits = own.map(() => new Map<number, StatementEdit>());
    let decisions: RebaseDecision[] = [];
    const seen = new Set<string>();
    let regenerate: number | undefined;
    let tip = baseStructure!;
    let failure: string | undefined;

    /** Replaces the migration at `index` and the later ones. */
    const cut = (index: number) => {
      regenerate = index;
      parts.length = base.parts.length + index;
      // A pending decision of a replaced migration no longer needs an answer.
      const replaced = new Set(own.slice(index).map((file) => file.name));
      decisions = decisions.filter(
        ({ migration, resolution }) => resolution.action !== "pending" || !replaced.has(migration!),
      );
    };

    while (parts.length > base.parts.length) {
      const result = yield* Effect.result(replayDocuments(dialect, parts, externals));
      if (Result.isSuccess(result)) {
        tip = result.success;
        failure = undefined;
        break;
      }
      const error: Error = result.failure;
      if (!(error instanceof SchemaDiffError)) {
        return yield* fail(`${branch}: ${error.message}`);
      }
      // Located in the branch's original files.
      const diagnostics = error.diagnostics.map((diagnostic) => {
        const index = (diagnostic.document ?? 0) - base.parts.length;
        return diagnostic.statement === undefined || index < 0
          ? diagnostic
          : { ...diagnostic, statement: originalIndex(edits[index]!, diagnostic.statement) };
      });
      const failing = diagnostics.flatMap((diagnostic) => {
        const index = (diagnostic.document ?? 0) - base.parts.length;
        const { statement } = diagnostic;
        return statement === undefined || index < 0 ? [] : [{ diagnostic, index, statement }];
      });
      failure = describeFailures(files, diagnostics, branch);
      if (
        strict &&
        failing.some(({ index, statement }) => edits[index]!.get(statement)?.action === "retarget")
      ) {
        return yield* fail(`${failure}\nA retargeted statement still fails. Nothing was written.`);
      }

      let applied = false;
      for (const { diagnostic, index, statement } of failing.sort(
        (a, b) => a.index - b.index || a.statement - b.statement,
      )) {
        const { file } = rebased[index]!;
        const id = `${file.sha256}/${statement + 1}`;
        if (seen.has(id)) {
          continue;
        }
        seen.add(id);
        const pending: RebaseDecision = {
          code: diagnostic.code,
          id,
          message: diagnostic.message,
          migration: file.name,
          resolution: { action: "pending" },
          statement: statement + 1,
        };
        const resolution = yield* answer(pending);
        decisions.push({ ...pending, resolution });
        // The `keep` actions answer only a question about a carried statement.
        if (
          resolution.action === "pending" ||
          resolution.action === "keep" ||
          resolution.action === "keep_carried" ||
          resolution.action === "keep_regenerated"
        ) {
          continue;
        }
        if (resolution.action === "regenerate") {
          cut(index);
          failure = undefined;
          applied = true;
          break;
        }
        const next = new Map(edits[index]).set(
          statement,
          resolution.action === "skip"
            ? { action: "skip", statement }
            : { action: "retarget", diagnostic, statement, target: resolution.target },
        );
        const edited = yield* Effect.result(
          resolution.action === "retarget" && !retargetable(diagnostic.code)
            ? fail(`retarget does not answer ${diagnostic.code}, only Undeclared<Kind> failures`)
            : editFile(dialect, file, next),
        );
        if (Result.isFailure(edited)) {
          if (strict) {
            const error: Error = edited.failure;
            return yield* fail(
              `${join(branch, file.name)} statement ${statement + 1}: ${error.message}`,
            );
          }
          continue;
        }
        edits[index] = next;
        parts[base.parts.length + index] = edited.success.ast;
        rebased[index] = { edits: [...next.values()], file, sql: edited.success.sql };
        applied = true;
        break;
      }
      if (!applied) {
        break;
      }
      failure = undefined;
    }

    // Only the first file that does not parse is reached: the later ones cannot be replayed.
    const unparsed = added.parts.length;
    if (added.failure !== undefined && (regenerate === undefined || regenerate > unparsed)) {
      const file = own[unparsed]!;
      let resolution: RebaseResolution = { action: "pending" };
      if (rewrites) {
        const pending: RebaseDecision = {
          code: "ParseError",
          id: `${file.sha256}/parse`,
          message: added.message,
          migration: file.name,
          resolution,
        };
        resolution = yield* answer(pending);
        decisions.push({ ...pending, resolution });
      }
      if (resolution.action === "regenerate") {
        cut(unparsed);
      } else {
        failure = [...(failure === undefined ? [] : [failure]), added.failure].join("\n");
      }
    }

    if (failure !== undefined) {
      return { decisions, failure };
    }

    if (regenerate === undefined) {
      const diff = yield* diffStructures(dialect, tip, after);
      if (diff.changes.length) {
        const changes = describeChanges(diff);
        const differs = `Replayed migrations differ from the schema sources: ${changes}`;
        if (!rewrites || !own.length) {
          return { decisions, failure: differs };
        }
        const pending: RebaseDecision = {
          code: "FinalCheck",
          id: "final",
          message: changes,
          resolution: { action: "pending" },
        };
        const resolution = yield* answer(pending);
        decisions.push({ ...pending, resolution });
        if (resolution.action !== "regenerate") {
          return { decisions, failure: differs };
        }
        const index = own.findIndex((file) => file.name === resolution.from);
        if (index < 0) {
          return strict
            ? yield* fail(
                `final check: ${resolution.from} is not a migration of this branch; from is one of ${own.map((file) => file.name).join(", ")}`,
              )
            : { decisions, failure: differs };
        }
        cut(index);
        tip = index ? yield* replay(parts, branch) : baseStructure!;
      }
    }

    const kept = parts.length - base.parts.length;
    const structures: DatabaseSchema[] = [];
    for (let count = 1; count < kept; count++) {
      structures.push(yield* replay(parts.slice(0, base.parts.length + count), branch));
    }
    if (kept) {
      structures.push(tip);
    }
    return {
      all: rebased,
      base: baseStructure!,
      decisions,
      failure,
      parts,
      rebased: rebased.slice(0, kept),
      regenerate,
      structures,
      tip,
    };
  });

/** What `replayRebased` returns without a failure, as `settleKept` takes it. */
type Replayed = Parameters<typeof settleKept>[4];

/** The position of the first of the branch's own migrations, `all`, in its original chain. */
const firstOwn = (branch: Pick<Chain, "files">, all: readonly unknown[]) =>
  branch.files.length - all.length;

/** The files of `chain` as replay input. */
const replayFiles = ({ directory, files }: Pick<Chain, "directory" | "files">) =>
  files.map((file) => ({ path: join(directory, file.name), sql: file.sql }));

/** What `regenerate` takes from the migrations it replaces (ADR 0050 Decision 1c). */
interface Carry {
  /** The finalize answers recorded for the carried statements. */
  readonly answers: readonly (StatementRecord & { readonly file: StatementFile })[];
  /** In reverse chain order. */
  readonly down: CarriedFile;
  /** Each original file with carried statements, in chain order; numbers are 1-based. */
  readonly listed: readonly {
    readonly file: StatementFile;
    readonly from: string;
    readonly statements: readonly number[];
  }[];
  /** The carried data statements in the order each regenerated file holds them. */
  readonly named: Record<StatementFile, readonly CarriedName[]>;
  /** The columns the regenerated down converts back plainly (ADR 0050 encoding i (7)). */
  readonly plain: readonly ConversionKey[];
  /** In chain order. */
  readonly up: CarriedFile;
}

interface CarriedName {
  readonly from: string;
  /** 1-based, in the original file. */
  readonly number: number;
  /** As the regenerated file holds it. */
  readonly print: string;
}

const downName = (up: string) => `${up.slice(0, -"up.sql".length)}down.sql`;

/** Whether the down file at `path` holds SQL rather than an unavailable record. */
const reversibleDown = (path: string, text: string) =>
  Result.match(parseDown(text), {
    onFailure: (reason) => fail(`${path}: ${reason}`),
    onSuccess: (down) => Effect.succeed("sql" in down),
  });

/** The chain of a branch as `authoredOf` reads it. */
interface Original {
  readonly directory: string;
  readonly files: readonly Pick<ChainFile, "down" | "name" | "sha256" | "sql">[];
  readonly lock: Pick<SchemaLock, "database">;
}

/** The migration at `position` of the branch's original chain, and what comes before it. */
const originalPair = (dialect: { readonly supportsExternals?: boolean }, branch: Original) => {
  const externals = dialect.supportsExternals ? branch.lock.database.externals : undefined;
  return (position: number) => {
    const file = branch.files[position]!;
    const chain = branch.files.slice(0, position).map((item) => ({
      path: join(branch.directory, item.name),
      sql: item.sql,
    }));
    const down = Result.getOrUndefined(parseDown(file.down));
    const up = { path: join(branch.directory, file.name), sql: file.sql };
    const pair = {
      down: down && "sql" in down ? { path: downName(up.path), sql: file.down } : undefined,
      up,
    };
    return { chain, down, externals, file, pair, up };
  };
};

/**
 * The data statements of the migration at `position` over the branch's original chain, with their
 * findings, and its schemas.
 */
const originalFindings = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  branch: Original,
  position: number,
) =>
  Effect.gen(function* () {
    const original = originalPair(dialect, branch)(position);
    const { chain, externals, pair, up } = original;
    const schema = (files: readonly { readonly path: string; readonly sql: string }[]) =>
      Effect.flatMap(parseDocuments(dialect, files, true), ({ parts }) =>
        replayDocuments(dialect, parts, externals),
      );
    const schemas = {
      after: yield* schema([...chain, up]),
      before: chain.length ? yield* schema(chain) : (dialect.emptyDatabaseSchema ?? { tables: [] }),
    };
    const found = yield* pairFindings(dialect, chain, pair, externals, schemas);
    return { ...original, found, schemas };
  });

/**
 * The authored statements of the branch migration at `position` of the branch's original chain,
 * classified there, with their finalize answers. `source` of up is the text after the earlier
 * `skip` and `retarget` edits; the numbers stay those of the original file.
 */
export const authoredOf = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  branch: Original,
  position: number,
  { edits, sql }: Pick<BranchFile, "edits" | "sql">,
) =>
  Effect.gen(function* () {
    const { chain, down, externals, file, found, pair, schemas, up } = yield* originalFindings(
      dialect,
      branch,
      position,
    );
    const flows = found.flows!;
    const authored = authoredPairStatements(flows, {
      ...schemas,
      // The line of a finalized migration holds its resolved decisions.
      decisions: lineEntries(upDecisionsJson(file.sql)) as unknown as MigrationDecision[],
      downAnswers: lineEntries(down && "sql" in down ? down.decisions : undefined),
      typeChange: dialect.typeChange,
    });
    const skipped = edits.flatMap((edit) => (edit.action === "skip" ? [edit.statement] : []));
    const side = (
      name: StatementFile,
      source: string,
      records: readonly StatementRecord[],
      removed: readonly number[],
    ) =>
      Effect.gen(function* () {
        const own = found[name];
        const keys = dataStatementKeys(own);
        const at = (statement: number) => own.findIndex((item) => item.statement === statement);
        // A column conversion is no data statement: its key is made from its own encoding.
        const conversions = [
          ...new Set(
            flows[name].flatMap(({ statement }) =>
              at(statement) < 0 && structuralKey(flows[name], statement) ? [statement] : [],
            ),
          ),
        ];
        const prints: { print: string }[] = [];
        for (const statement of conversions) {
          const original = name === "up" ? file.sql : file.down;
          prints.push({ print: yield* statementPrint(dialect, original, statement) });
        }
        const conversionKeys = dataStatementKeys(prints);
        const keyOf = (statement: number) =>
          keys[at(statement)] ?? conversionKeys[conversions.indexOf(statement)]!;
        const carried = new Set(authored[name].map(keyOf));
        const statements: CarriedStatement[] = [];
        for (const statement of authored[name].filter((index) => !removed.includes(index))) {
          const data = own[at(statement)];
          statements.push({
            at:
              data &&
              (yield* statementAt(
                dialect,
                name === "up" ? chain : [...chain, up],
                pair[name]!,
                data,
                externals,
              )),
            data: data !== undefined,
            findings: own[at(statement)]?.findings ?? [],
            flows: flows[name].filter(
              (flow): flow is DataFlow => flow._tag === "DataFlow" && flow.statement === statement,
            ),
            // The index once the skipped statements before it are removed.
            index: statement - removed.filter((index) => index < statement).length,
            key: keyOf(statement),
            number: statement + 1,
            structural: structuralKey(flows[name], statement),
          });
        }
        return statements.length
          ? [
              {
                answers: records.flatMap((record) =>
                  carried.has(record.key) ? [{ ...record, file: name }] : [],
                ),
                file: name,
                from: name === "up" ? file.name : downName(file.name),
                migration: file.name,
                sha256: file.sha256,
                source,
                statements,
              } satisfies CarriedSide,
            ]
          : [];
      });
    return [
      ...(yield* side("up", sql, recordedStatements(upDecisionsJson(file.sql)), skipped)),
      ...(pair.down
        ? yield* side(
            "down",
            file.down,
            recordedStatements(down && "sql" in down ? down.decisions : undefined),
            [],
          )
        : []),
    ];
  });

/** The carried statements without those that `skipped` names, and without their answers. */
const remainingSides = (
  sides: readonly CarriedSide[],
  skipped: ReadonlySet<string>,
): CarriedSide[] =>
  sides.flatMap((side) => {
    const dropped = new Set(
      side.statements.flatMap(({ key }) => (skipped.has(statementId(side, key)) ? [key] : [])),
    );
    const statements = side.statements.filter(({ key }) => !dropped.has(key));
    return statements.length
      ? [{ ...side, answers: side.answers.filter(({ key }) => !dropped.has(key)), statements }]
      : [];
  });

const carryOf = (
  left: readonly CarriedSide[],
  placement: Placement,
  named: Carry["named"],
  plain: Carry["plain"],
): Carry => ({
  answers: left.flatMap((side) => side.answers),
  down: carriedFile(left, "down", placement),
  listed: left.map(({ file, from, statements }) => ({
    file,
    from,
    statements: statements.map(({ number }) => number),
  })),
  named,
  plain,
  up: carriedFile(left, "up", placement),
});

/**
 * The questions about authored statements (ADR 0050 Decisions 2 and 3), repeated until a round has
 * none left to ask: those `regenerate` carries, or those of a kept migration (`rebased.kept`).
 * Concurrent: a statement writes, or reads, what a data statement of a target migration after the
 * fork writes. Overlap, for a regenerated pair only: it holds the structural step the statement
 * edits, or writes what it writes; a structural statement whose step is gone fails. Analysis: its
 * findings in the rebased pair differ from those over its original parent. `skip` and
 * `keep_regenerated` drop the statement; `retarget` edits its source. With `strict`, as in
 * `replayRebased`, a `retarget` that cannot be applied or still fails stops. `analyzed` is false
 * when there is no regenerated pair to analyze yet. `unsettled` lists the finalize questions that
 * a kept or retargeted statement gained and no recorded answer settles.
 */
export const settleCarried = <Ast, Plan, E extends Error, R, E2, R2, E3, R3>(
  dialect: Dialect<Ast, Plan, E, R>,
  directory: string,
  /** The target chain, whose first `fork` migrations are those before the fork. */
  target: Readonly<ReturnType<typeof replayFiles>>,
  fork: number,
  externals: DatabaseSchema["externals"],
  sides: readonly CarriedSide[],
  /** The rebased pair; its down converts the `plain` columns back plainly. */
  rebased: (plain: readonly ConversionKey[]) => Effect.Effect<Rebased | undefined, E3, R3>,
  answer: Answer<E2, R2>,
  strict: boolean,
) =>
  Effect.gen(function* () {
    const later = (yield* collectFlows(dialect, target, externals))!.filter(
      (flow): flow is DataFlow => flow._tag === "DataFlow" && (flow.document ?? 0) >= fork,
    );
    /** The target migrations that a carried statement's flows run concurrently with. */
    const concurrent = ({ flows }: CarriedStatement) => {
      const documents = later
        .filter((earlier) =>
          flows.some((flow) => overlappingWrites(earlier, flow) || readsAfterWrite(earlier, flow)),
        )
        .map((flow) => flow.document ?? 0);
      return [...new Set(documents)].map((document) => target[document]!.path);
    };
    const current = [...sides];
    const decisions: RebaseDecision[] = [];
    const asked = new Set<string>();
    const skipped = new Set<string>();
    const retargeted = new Map<string, StatementEdit & { readonly action: "retarget" }>();
    const inPlace = new Map<string, number>();
    const overlapped = new Map<string, readonly number[]>();
    const placement: Placement = { inPlace, overlapped };
    /** The columns whose `migrate` group in up a carried conversion replaces. */
    const plain: ConversionKey[] = [];
    // One rendering per set of plain columns, which only grows.
    const rendered = new Map<number, Rebased | undefined>();
    const currentPair = Effect.suspend(() => {
      const count = plain.length;
      return rendered.has(count)
        ? Effect.succeed(rendered.get(count))
        : Effect.tap(rebased([...plain]), (pair) => Effect.sync(() => rendered.set(count, pair)));
    });

    /** The carried statements not skipped. */
    const statements = () =>
      remainingSides(current, skipped).flatMap((side) =>
        side.statements.map((statement) => ({
          of: statementId(side, statement.key),
          side,
          statement,
        })),
      );
    const dataStatements = () => statements().filter(({ statement }) => statement.data);
    const codes = { analysis: "Analysis", concurrent: "Concurrent", overlap: "Overlap" };
    const ask = (
      { side, statement }: ReturnType<typeof statements>[number],
      kind: keyof typeof codes,
      id: string,
      text: string,
      finding?: string,
    ) =>
      Effect.gen(function* () {
        const pending: RebaseDecision = {
          code: codes[kind],
          id,
          message: `carried statement ${statement.number} of ${side.from} ${text}`,
          migration: side.migration,
          resolution: { action: "pending" },
          statement: statement.number,
        };
        asked.add(id);
        const resolution: RebaseResolution = yield* answer(pending, finding);
        decisions.push({ ...pending, resolution });
        return resolution;
      });
    /** Edits the source of the statement's side; statement numbers stay. */
    const retarget = (
      { of, side, statement }: ReturnType<typeof dataStatements>[number],
      diagnostic: DiffDiagnostic | undefined,
      name: string,
    ) =>
      Effect.gen(function* () {
        const at = current.findIndex(
          (item) => item.file === side.file && item.sha256 === side.sha256,
        );
        const edit = diagnostic && {
          action: "retarget" as const,
          diagnostic,
          statement: statement.index,
          target: name,
        };
        const edited = yield* Effect.result(
          edit === undefined
            ? fail("retarget answers only an Undeclared<Kind> finding")
            : editFile(dialect, { sql: current[at]!.source }, new Map([[statement.index, edit]])),
        );
        if (Result.isSuccess(edited)) {
          current[at] = { ...current[at]!, source: edited.success.sql };
          retargeted.set(of, edit!);
        } else if (strict) {
          const error: Error = edited.failure;
          return yield* fail(
            `${join(directory, side.from)} statement ${statement.number}: ${error.message}`,
          );
        }
      });

    /**
     * The `migrate` group of the file `name` that the carried conversion `key` replaces, as the
     * statement it is written in place of and the others (ADR 0050 encoding i (7)). Undefined when
     * that file does not answer the column `migrate`; fails when the group changes something else.
     */
    const migrateGroup = (
      pair: Rebased,
      name: StatementFile,
      flows: readonly StatementFlow[],
      key: StructuralKey,
      where: string,
    ) =>
      Effect.gen(function* () {
        if (key.kind !== "convert") {
          return undefined;
        }
        const file = pair[name]!;
        const down = name === "down" ? Result.getOrUndefined(parseDown(file.sql)) : undefined;
        const line =
          name === "down"
            ? down && "sql" in down
              ? down.decisions
              : undefined
            : upDecisionsJson(file.sql);
        const group = answersMigrate(line, key) ? tableStatements(flows, key.table) : [];
        if (!group.length) {
          return undefined;
        }
        // Both schemas are already in the dialect's normal form (`regeneration`).
        const diff = yield* name === "up"
          ? diffDatabases(pair.before, pair.after)
          : diffDatabases(pair.after, pair.before);
        const also = otherChange(diff, key);
        if (also !== undefined) {
          return yield* fail(
            `${where}: the regenerated migration's statements for ${describeStep(key).name} also change ${also}; rewrite the conversion as a fill\nNothing was written.`,
          );
        }
        const fill = yield* statementsBeforeFill(dialect, file.sql);
        const at = group.find((index) => index >= fill) ?? group.at(-1)!;
        return { at, others: group.filter((index) => index !== at) };
      });

    /** Asks about a carried statement that the file `side.file` of the regenerated pair overlaps. */
    const overlap = (
      item: ReturnType<typeof statements>[number],
      flows: readonly StatementFlow[],
      pair: Rebased,
    ) =>
      Effect.gen(function* () {
        const { of, side, statement } = item;
        const { structural } = statement;
        const id = `${of}/overlap`;
        const step = structural && describeStep(structural);
        let at = structural && regeneratedStep(flows, structural);
        let others: readonly number[] = step ? [] : overlappedStatements(flows, statement);
        let group = false;
        const where = `${join(directory, side.from)} statement ${statement.number}`;
        if (step && at === undefined) {
          const found = yield* migrateGroup(pair, side.file, flows, structural, where);
          if (!found) {
            return yield* fail(
              `${where}: the carried statement edits ${step.name}, which the regenerated migration no longer ${step.verb}\nNothing was written.`,
            );
          }
          ({ at, others } = found);
          group = true;
        }
        if (asked.has(id) || (!step && !others.length)) {
          return;
        }
        const text = step
          ? `edits ${step.name}, which the regenerated migration ${step.verb} too`
          : "writes what the regenerated migration writes too";
        const { action } = yield* ask(item, "overlap", id, text);
        if (action === "keep_regenerated") {
          skipped.add(of);
        } else if (action !== "keep_carried") {
          return;
        } else if (at === undefined) {
          overlapped.set(of, others);
        } else if (
          ![...inPlace].some(([other, index]) => index === at && other.split("/")[1] === side.file)
        ) {
          inPlace.set(of, at);
          overlapped.set(of, others);
          if (group && side.file === "up" && structural!.kind === "convert") {
            plain.push(structural!);
            if (pair.down && !(yield* currentPair)?.down) {
              return yield* fail(
                `${where}: the regenerated down cannot convert ${tableLabel(structural!.table)}.${structural!.column} back plainly; rewrite the conversion as a fill\nNothing was written.`,
              );
            }
          }
        } else if (strict) {
          return yield* fail(
            `${where}: another carried statement already replaces ${step!.name}; answer keep_regenerated for one of them. Nothing was written.`,
          );
        }
      });

    for (;;) {
      const count = decisions.length;
      for (const item of dataStatements()) {
        const id = `${item.of}/concurrent`;
        const others = asked.has(id) ? [] : concurrent(item.statement);
        if (!others.length) {
          continue;
        }
        const text = `writes or reads what ${others.join(", ")} writes`;
        if ((yield* ask(item, "concurrent", id, text)).action === "skip") {
          skipped.add(item.of);
        }
      }

      let pair: Rebased | undefined;
      let flows: Record<StatementFile, readonly StatementFlow[]> | undefined;
      // Every up first: a conversion it keeps changes the down that the others are matched in.
      for (const file of ["up", "down"] as const) {
        pair = statements().length ? yield* currentPair : undefined;
        flows =
          pair && !pair.kept
            ? Result.getOrUndefined(
                yield* Effect.result(collectPairFlows(dialect, pair.chain, pair, externals)),
              )
            : undefined;
        for (const item of flows ? statements() : []) {
          // The unavailable down record takes no statement.
          if (item.side.file === file && (file === "up" || pair!.down)) {
            yield* overlap(item, flows![file], pair!);
          }
        }
      }

      const items = dataStatements();
      // A kept file holds the skipped statements until they are removed.
      const found =
        (flows || pair?.kept) && items.length
          ? yield* analyzeCarried(
              dialect,
              pair!.kept ? current : remainingSides(current, skipped),
              pair!,
              placement,
              skipped,
            )
          : undefined;
      for (const item of found ? items : []) {
        const result = found!.get(item.of);
        if (!result) {
          continue;
        }
        const diagnostics = "diagnostics" in result ? result.diagnostics : [];
        if (strict && diagnostics.length && retargeted.has(item.of)) {
          return yield* fail(
            `${join(directory, item.side.from)} statement ${item.statement.number}: ${diagnostics.map(({ message: text }) => text).join("; ")}\nA retargeted statement still fails. Nothing was written.`,
          );
        }
        const id = `${item.of}/analysis`;
        const changed = !asked.has(id) && changedFindings(item.statement.findings, result.findings);
        if (!changed) {
          continue;
        }
        const diagnostic = diagnostics.find(({ code }) => retargetable(code));
        const listed = (findings: readonly string[]) => findings.join("; ") || "none";
        const where = pair!.kept ? "rebased" : "regenerated";
        const text = `has other findings in the ${where} migration. Added: ${listed(changed.added)}. Removed: ${listed(changed.removed)}`;
        const resolution = yield* ask(item, "analysis", id, text, diagnostic?.code);
        if (resolution.action === "skip") {
          skipped.add(item.of);
        } else if (resolution.action === "retarget") {
          yield* retarget(item, diagnostic, resolution.target);
        }
      }

      if (decisions.length === count) {
        const left = remainingSides(current, skipped);
        const names = (file: StatementFile) =>
          carriedOrder(left, file).flatMap((side) =>
            side.statements.flatMap(({ key, number }) => {
              const result = found?.get(statementId(side, key));
              return result && "print" in result
                ? [{ from: side.from, number, print: result.print }]
                : [];
            }),
          );
        const unsettled = items.flatMap(({ of, side, statement }) =>
          asked.has(`${of}/analysis`) && !side.answers.some(({ key }) => key === statement.key)
            ? (found?.get(of)?.findings ?? [])
                .filter(
                  ({ key, question }) =>
                    question && !statement.findings.some((item) => item.key === key),
                )
                .map(({ text }) => ({ from: side.from, number: statement.number, text }))
            : [],
        );
        return {
          analyzed: !left.length || (items.length ? found !== undefined : flows !== undefined),
          carry: carryOf(left, placement, { down: names("down"), up: names("up") }, plain),
          decisions,
          dropped: skipped,
          retargeted,
          sides: current,
          skipped: skipped.size > 0,
          unsettled,
        };
      }
    }
  });

/**
 * The pair that `regenerate` writes, its fill points still empty, for the analysis pass. Undefined
 * when it cannot be rendered yet, as with an unanswered migration decision: writing it reports why.
 */
const regeneratedPair = <Ast, Plan, E extends Error, R, E2, R2>(
  dialect: Dialect<Ast, Plan, E, R>,
  directory: string,
  target: Chain,
  rebased: readonly BranchFile[],
  schemas: Effect.Success<ReturnType<typeof regeneration<Ast, Plan, E, R>>>,
  supplied: Effect.Effect<unknown, E2, R2>,
  plain: readonly ConversionKey[],
) =>
  Effect.gen(function* () {
    const rendered = yield* Effect.result(
      renderMigrationFile(
        dialect,
        schemas,
        target.lock.lastMigrationSha256,
        yield* supplied,
        true,
        plain,
      ),
    );
    if (Result.isFailure(rendered)) {
      return undefined;
    }
    const { down, up } = rendered.success;
    const names = pairNames(target.lock.lastMigrationId + rebased.length + 1);
    return {
      after: schemas.after,
      before: schemas.before,
      chain: [
        ...replayFiles(target),
        ...rebased.map(({ file, sql }) => ({ path: join(directory, file.name), sql })),
      ],
      down: (yield* reversibleDown(join(directory, names.down), down))
        ? { path: join(directory, names.down), sql: down }
        : undefined,
      up: { path: join(directory, names.up), sql: up },
    } satisfies Rebased;
  });

/** The authored statements of one kept branch migration, at `index` of the branch's own. */
interface Kept {
  readonly index: number;
  readonly sides: readonly CarriedSide[];
}

/** What the concurrent and analysis passes settled for one kept migration. */
type SettledKept = Kept & {
  readonly settled: Effect.Success<ReturnType<typeof settleCarried>>;
};

/**
 * The concurrent and analysis passes on each kept branch migration, in place (ADR 0050 encoding i
 * (5)). An edited migration has no down file left to ask about.
 */
const settleKept = <Ast, Plan, E extends Error, R, E2, R2>(
  dialect: Dialect<Ast, Plan, E, R>,
  directory: string,
  target: Chain,
  common: number,
  replayed: {
    readonly base: DatabaseSchema;
    readonly rebased: readonly BranchFile[];
    readonly structures: readonly DatabaseSchema[];
  },
  kept: readonly Kept[],
  externals: DatabaseSchema["externals"],
  answer: Answer<E2, R2>,
  strict: boolean,
) =>
  Effect.forEach(kept, ({ index, sides }) =>
    Effect.gen(function* () {
      const { edits, file, sql } = replayed.rebased[index]!;
      const path = join(directory, file.name);
      const reversible = !edits.length && (yield* reversibleDown(downName(path), file.down));
      const settled = yield* settleCarried(
        dialect,
        directory,
        replayFiles(target),
        target.files.filter((item) => item.id <= common).length,
        externals,
        sides.filter((side) => side.file === "up" || reversible),
        () =>
          Effect.succeed({
            after: replayed.structures[index]!,
            before: index ? replayed.structures[index - 1]! : replayed.base,
            chain: [
              ...replayFiles(target),
              ...replayed.rebased
                .slice(0, index)
                .map((item) => ({ path: join(directory, item.file.name), sql: item.sql })),
            ],
            down: reversible ? { path: downName(path), sql: file.down } : undefined,
            kept: true as const,
            up: { path, sql },
          }),
        answer,
        strict,
      );
      return { index, settled, sides } satisfies SettledKept;
    }),
  );

/** A kept migration with the answers applied: `skip` removes a statement, `retarget` edits it. */
const editKept = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  migration: BranchFile,
  { settled }: SettledKept,
) =>
  Effect.gen(function* () {
    let { edits, sql } = migration;
    let down: BranchFile["down"];
    for (const side of settled.sides) {
      const changes = side.statements.flatMap(({ index, key, number }) => {
        const id = statementId(side, key);
        const skip = settled.dropped.has(id);
        const edit = settled.retargeted.get(id);
        return skip || edit ? [{ edit, index, number, skip }] : [];
      });
      if (!changes.length) {
        continue;
      }
      const skips = changes.flatMap(({ index, skip }) =>
        skip ? [{ action: "skip" as const, statement: index }] : [],
      );
      const source = skips.length
        ? yield* dialect.editStatements!(side.source, skips)
        : side.source;
      // By statement of the original file.
      const applied = changes.map(({ edit, number, skip }): StatementEdit =>
        skip ? { action: "skip", statement: number - 1 } : { ...edit!, statement: number - 1 },
      );
      if (side.file === "up") {
        sql = source;
        edits = [...new Map([...edits, ...applied].map((item) => [item.statement, item])).values()];
      } else {
        down = { edits: applied, sql: source };
      }
    }
    return { ...migration, down, edits, sql } satisfies BranchFile;
  });

/**
 * The rules of finalize on the kept migrations that were asked about (ADR 0050 Decision 4): a
 * statement may gain no finalize question without a recorded answer, and the edited pair may fail
 * no check that the original one passed.
 */
const checkKept = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  branch: Chain,
  directory: string,
  target: Chain,
  files: readonly BranchFile[],
  /** The position of `files[0]` in the branch's original chain. */
  first: number,
  structures: { readonly base: DatabaseSchema; readonly rebased: readonly DatabaseSchema[] },
  asked: readonly SettledKept[],
  externals: DatabaseSchema["externals"],
) =>
  Effect.gen(function* () {
    for (const { index, settled } of asked) {
      if (!settled.decisions.length) {
        continue;
      }
      const migration = files[index]!;
      const path = join(directory, migration.file.name);
      const refused = (lines: readonly string[]) =>
        fail(
          [`The kept migration ${path} is refused:`, ...lines, "Nothing was written."].join("\n"),
        );
      if (settled.unsettled.length) {
        return yield* refused(
          settled.unsettled.map(
            ({ from, number, text }) =>
              `${join(directory, from)} statement ${number} ${text}; answer skip or retarget`,
          ),
        );
      }
      const original = yield* originalFindings(dialect, branch, first + index);
      const up = { path, sql: migration.sql };
      const sql = migration.down?.sql ?? migration.file.down;
      const down =
        !migration.edits.length && (yield* reversibleDown(downName(path), sql))
          ? { path: downName(path), sql }
          : undefined;
      const chain = [
        ...replayFiles(target),
        ...files
          .slice(0, index)
          .map((item) => ({ path: join(directory, item.file.name), sql: item.sql })),
      ];
      const schemas = {
        after: structures.rebased[index]!,
        before: index ? structures.rebased[index - 1]! : structures.base,
      };
      const check = (pair: Parameters<typeof pairFindings>[2]) =>
        pairFindings(dialect, chain, pair, externals, schemas);
      // A down file that no longer replays was asked about by the analysis pass.
      const both = yield* Effect.result(check({ down, up }));
      const found = Result.isSuccess(both) ? both.success : yield* check({ up });
      const key = ({ code, column, file }: (typeof found.refusals)[number]) =>
        JSON.stringify([file, code, column]);
      const passed = new Set(original.found.refusals.map(key));
      const added = found.refusals.filter((item) => !passed.has(key(item)));
      if (added.length) {
        return yield* refused(
          added.map(({ file, message: text, statement }) => {
            const of = file === "up" ? path : downName(path);
            return `${of}: ${statement === undefined ? "" : `statement ${statement + 1} `}${text}`;
          }),
        );
      }
    }
  });

/**
 * The authored statements that the passes and `regenerate` take from the branch's migrations. Of
 * the kept ones (ADR 0050 encoding i (5)), those holding data statements; a dialect without
 * `toDataFlow` cannot check them and fails. Of those `regenerate` replaces (ADR 0050 Decision 5.1);
 * it never drops a data statement, so one that cannot be carried fails.
 */
const checkDataStatements = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  target: Chain,
  branch: Chain,
  replayed: {
    readonly all: readonly BranchFile[];
    readonly regenerate: number | undefined;
  },
  externals: DatabaseSchema["externals"],
) =>
  Effect.gen(function* () {
    const targetFiles = replayFiles(target);
    const ownFiles = replayed.all.map(({ file, sql }) => ({
      path: join(branch.directory, file.name),
      sql,
    }));
    const { uses } = yield* collectDataUses(dialect, [...targetFiles, ...ownFiles], externals, {
      from: targetFiles.length,
      tolerant: true,
    });
    const held = ownFiles.flatMap(({ path }, index) => {
      const own = uses.filter((use) => use.path === path);
      return holdsDataStatements(own) ? [{ index, own, path }] : [];
    });
    const regenerate = replayed.regenerate ?? Infinity;
    const dropped = held.filter(({ index }) => index >= regenerate);
    const carries = dialect.carryStatements !== undefined && dialect.toDataFlow !== undefined;
    if (!carries && dropped.length) {
      return yield* fail(
        `regenerate would drop data statements: ${dropped
          .flatMap(({ own }) => describeDataStatements(own))
          .join(", ")}. Skip them first to drop them knowingly. Nothing was written.`,
      );
    }
    const first = firstOwn(branch, replayed.all);
    const originalOf = originalPair(dialect, branch);

    // Read after the decisions: a skipped statement no longer counts. An edited migration loses its
    // down file.
    const kept: Kept[] = [];
    const unchecked: string[] = [];
    for (let index = 0; index < Math.min(regenerate, replayed.all.length); index++) {
      const migration = replayed.all[index]!;
      const { chain, externals: own, pair } = originalOf(first + index);
      const down =
        pair.down && !migration.edits.length
          ? (yield* collectDataUses(dialect, [...chain, pair.up, pair.down], own, {
              from: chain.length + 1,
              tolerant: true,
            })).uses
          : [];
      // As for `regenerate`, only the up statements make a migration one that cannot go unchecked:
      // a generated down holds guards.
      const found = describeDataStatements(held.find((item) => item.index === index)?.own ?? []);
      if (!found.length && !holdsDataStatements(down)) {
        continue;
      }
      if (!dialect.toDataFlow) {
        unchecked.push(...found);
        continue;
      }
      const result = yield* Effect.result(authoredOf(dialect, branch, first + index, migration));
      if (Result.isSuccess(result)) {
        kept.push({ index, sides: result.success });
      } else if (found.length) {
        const error: Error = result.failure;
        return yield* fail(
          `Data statements of kept migrations cannot be checked: ${found.join(", ")}. The branch's own chain does not replay: ${error.message}\nNothing was written.`,
        );
      }
    }
    if (unchecked.length) {
      return yield* fail(
        `Data statements of kept migrations cannot be checked for the ${dialect.name} dialect: ${unchecked.join(", ")}. Skip them first. Nothing was written.`,
      );
    }
    if (!carries || replayed.regenerate === undefined) {
      return { kept, sources: undefined };
    }
    // Found on the branch's own chain too: the replay over the target may end before them.
    const original = yield* collectDataUses(
      dialect,
      replayFiles(branch),
      dialect.supportsExternals ? branch.lock.database.externals : undefined,
      { from: first + replayed.regenerate, tolerant: true },
    );
    const sources: CarriedSide[] = [];
    for (let index = replayed.regenerate; index < replayed.all.length; index++) {
      const result = yield* Effect.result(
        authoredOf(dialect, branch, first + index, replayed.all[index]!),
      );
      if (Result.isSuccess(result)) {
        sources.push(...result.success);
        continue;
      }
      const { path } = ownFiles[index]!;
      const found = [original.uses, uses]
        .map((items) => describeDataStatements(items.filter((use) => use.path === path)))
        .find((items) => items.length);
      if (found) {
        const error: Error = result.failure;
        return yield* fail(
          `regenerate would drop data statements: ${found.join(", ")}. They cannot be carried, since the branch's own chain does not replay: ${error.message}\nNothing was written.`,
        );
      }
    }
    return { kept, sources };
  });

/**
 * Inserts the carried statements into the regenerated pair, which is then checked as finalize
 * checks a draft, loss checks included, over `chain` and `before`. The carried finalize answers
 * are recorded for the questions that keep their file and statement key; a question without one
 * fails (ADR 0050 Decision 1c).
 */
const checkCarried = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  directory: string,
  sides: { readonly after: DatabaseSchema; readonly before: DatabaseSchema },
  chain: readonly { readonly path: string; readonly sql: string }[],
  pair: MigrationPairText,
  carry: Carry,
) =>
  Effect.gen(function* () {
    const refused = (text: string) => {
      const from = carry.listed
        .map((item) => `${join(directory, item.from)} (${item.statements.join(", ")})`)
        .join(", ");
      const holds = from ? `carrying statements of ${from}` : "without the skipped statements";
      return fail(
        `The regenerated migration, ${holds}, is refused:\n${text}\nNothing was written.`,
      );
    };
    const checked = yield* Effect.result(
      validatePairWithQuestions(
        dialect,
        directory,
        {
          chain,
          database: sides.before,
          lastMigrationId: 0,
          lastMigrationSha256: undefined,
        },
        pair,
        sides.after,
      ),
    );
    if (Result.isFailure(checked)) {
      const error: Error = checked.failure;
      return yield* refused(error.message);
    }
    const { found, questions } = checked.success;
    const { decisions } = mergeStatementDecisions(questions, { decisions: carry.answers });
    const pending = decisions.filter((item) => !item.resolution);
    if (pending.length) {
      return yield* refused(
        pending
          .map(({ file, key, question }) => {
            const path = file === "up" ? pair.upPath : pair.downPath;
            const own = found.filter((item) => item.path === path);
            const at =
              own[dataStatementKeys(own.map((item) => item.use)).indexOf(key)]!.statement + 1;
            const named = carry.named[file];
            const source = named[dataStatementKeys(named).indexOf(key)];
            const of = source
              ? ` (carried statement ${source.number} of ${join(directory, source.from)})`
              : "";
            return `${path}: ${question.replace(`statement ${at} of draft.${file}.sql`, `statement ${at}`)}${of}`;
          })
          .join("\n"),
      );
    }
    return recordStatementDecisions(pair, {
      down: statementDecisionsRecord(decisions, "down"),
      up: statementDecisionsRecord(decisions, "up"),
    });
  });

/**
 * Both sides of a regenerated migration (ADR 0037 Decision 5): in the dialect's normal form, so
 * the migration holds only the changes that the engine stores.
 */
export const regeneration = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  before: DatabaseSchema,
  after: DatabaseSchema,
) =>
  Effect.gen(function* () {
    const normal = (schema: DatabaseSchema): Effect.Effect<DatabaseSchema, E, R> =>
      dialect.normalizeSchema?.(schema) ?? Effect.succeed(schema);
    const sides = { after: yield* normal(after), before: yield* normal(before) };
    return { ...sides, diff: yield* diffDatabases(sides.before, sides.after) };
  });

/** Externals that neither lock declares the same way, described against the target's lock. */
const unconfirmedExternals = (
  branch: SchemaLock,
  target: SchemaLock,
  after: DatabaseSchema,
): readonly ExternalChange[] => {
  const key = (item: ExternalChange) => JSON.stringify([item.kind, item.key]);
  const unknown = new Set(changedExternals(branch.database.externals, after.externals).map(key));
  return changedExternals(target.database.externals, after.externals).filter((item) =>
    unknown.has(key(item)),
  );
};

/** Reads both chains under their directory writer locks and hands them to `use`. */
const withChains = <Ast, Plan, E extends Error, R, A, E2, R2>(
  dialect: Dialect<Ast, Plan, E, R>,
  ast: Ast,
  directory: string,
  onto: string,
  managedSchemas: readonly string[] | undefined,
  use: (chains: {
    readonly after: DatabaseSchema;
    readonly branch: Chain;
    readonly common: number;
    readonly own: readonly ChainFile[];
    readonly target: Chain;
  }) => Effect.Effect<A, E2, R2>,
) =>
  Effect.gen(function* () {
    const after = yield* toDesiredSchema(dialect, ast, managedSchemas);
    yield* decodeDatabaseSchema(after).pipe(
      Effect.mapError((error) => new ApplicationError({ message: error.message })),
    );
    const paths = yield* Effect.forEach([directory, onto], (path) =>
      io(path, () => realpath(path)),
    );
    if (paths[0] === paths[1]) {
      return yield* fail("--onto must be another directory than the migrations directory");
    }
    const run = Effect.gen(function* () {
      const branch = yield* readChain(directory, dialect.name);
      const target = yield* readChain(onto, dialect.name);
      const common = yield* commonPrefix(branch, target);
      const own = branch.files.filter((file) => file.id > common);
      return yield* use({ after, branch, common, own, target });
    });
    return yield* withMigrationDirectoryLock(
      directory,
      false,
      withMigrationDirectoryLock(onto, false, run),
    );
  });

/**
 * The rebase decision document of the current failures, every one pending, or, with the parsed
 * content of an existing file, with the answers of the ids that still fail (ADR 0037 Decision 4).
 * Writes no migration.
 */
export const prepareRebaseDecisions = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  ast: Ast,
  directory: string,
  onto: string,
  managedSchemas?: readonly string[],
  previous?: unknown,
) =>
  Effect.gen(function* () {
    const answered = previous === undefined ? undefined : yield* decodeRebaseDecisions(previous);
    return yield* withChains(
      dialect,
      ast,
      directory,
      onto,
      managedSchemas,
      ({ after, branch, common, own, target }) =>
        Effect.gen(function* () {
          const replayed = yield* replayRebased(
            dialect,
            target,
            directory,
            own,
            common !== target.lock.lastMigrationId,
            after,
            (failure) =>
              Effect.succeed(answered ? keptResolution(answered, failure) : failure.resolution),
            false,
          );
          let migration: MigrationDecisions | undefined;
          const decisions = [...replayed.decisions];
          const regenerated =
            replayed.failure === undefined && replayed.regenerate !== undefined
              ? yield* regeneration(dialect, replayed.tip!, after)
              : undefined;
          if (regenerated) {
            const fresh = yield* prepareMigrationDecisions(
              regenerated.before,
              regenerated.after,
              dialect.typeChange,
            );
            if (fresh.decisions.length) {
              migration = answered?.migration
                ? yield* mergeMigrationDecisions(fresh, answered.migration, dialect.typeChange)
                : fresh;
            }
          }
          if (replayed.failure === undefined && common !== target.lock.lastMigrationId) {
            const externals = dialect.supportsExternals ? after.externals : undefined;
            const data = yield* checkDataStatements(dialect, target, branch, replayed, externals);
            const keep: Answer<never, never> = (failure, finding) =>
              Effect.succeed(
                answered ? keptResolution(answered, failure, finding) : failure.resolution,
              );
            const asked = yield* settleKept(
              dialect,
              directory,
              target,
              common,
              replayed as Replayed,
              data.kept,
              externals,
              keep,
              false,
            );
            decisions.push(...asked.flatMap(({ settled }) => settled.decisions));
            if (data.sources) {
              const files = [...replayed.rebased!];
              for (const item of asked) {
                files[item.index] = yield* editKept(dialect, files[item.index]!, item);
              }
              const settled = yield* settleCarried(
                dialect,
                directory,
                replayFiles(target),
                target.files.filter((file) => file.id <= common).length,
                externals,
                data.sources,
                (plain) =>
                  regeneratedPair(
                    dialect,
                    directory,
                    target,
                    files,
                    regenerated!,
                    Effect.succeed(migration),
                    plain,
                  ),
                keep,
                false,
              );
              decisions.push(...settled.decisions);
            }
          }
          return {
            decisions,
            ...(migration && { migration }),
            onto: target.lock.lastMigrationSha256!,
            version: 1,
          } satisfies RebaseDecisions;
        }),
    );
  });

/** How failures are answered; without it every failure is final. */
export type RebaseAnswers<E, R> =
  /** The parsed content of the decision file at `path`. */
  | { readonly decisions: unknown; readonly path: string }
  | {
      /** Asked for each failure, in chain order. */
      readonly ask: Answer<E, R>;
      /** Asked for the migration decisions of a `regenerate` that has questions. */
      readonly askMigration: (fresh: MigrationDecisions) => Effect.Effect<unknown, E, R>;
    };

/** Why a decision file does not answer exactly the current failures. */
const mismatches = (file: RebaseDecisions, failures: readonly RebaseDecision[]) => {
  const listed = new Set(file.decisions.map(({ id }) => id));
  const failing = new Set(failures.map(({ id }) => id));
  const line = (item: RebaseDecision, text: string) => `${decisionSubject(item)}: ${text}`;
  return [
    ...failures
      .filter(({ resolution }) => resolution.action === "pending")
      .map((item) =>
        line(
          item,
          `${listed.has(item.id) ? "the decision is pending" : "no decision"}: ${item.message}`,
        ),
      ),
    ...file.decisions
      .filter(({ id }) => !failing.has(id))
      .map((item) =>
        line(
          item,
          `the decision no longer applies${decisionKind(item.id) === "statement" ? "; the statement does not fail" : ""}`,
        ),
      ),
  ];
};

export interface RebaseResult {
  /** Files copied from the target, in chain order. */
  readonly copied: readonly string[];
  /** The branch migrations whose statements rebase decisions changed, with their new names. */
  readonly edited: readonly {
    readonly from: string;
    /** 1-based statement numbers of the original file. */
    readonly retargeted: readonly number[];
    readonly skipped: readonly number[];
    readonly to: string;
  }[];
  /** The branch migrations that keep their SQL, with their new names. */
  readonly kept: readonly { readonly from: string; readonly to: string }[];
  /** Absent when nothing was written because the target is a prefix of the branch. */
  readonly lockPath?: string;
  /**
   * The branch migrations that `regenerate` replaced, and the name of the generated one; `to` is
   * absent when no change was left to generate.
   */
  readonly regenerated?: {
    /** The original files whose statements the generated one holds; 1-based numbers in them. */
    readonly carried: readonly { readonly from: string; readonly statements: readonly number[] }[];
    readonly from: readonly string[];
    readonly to?: string;
  };
}

/**
 * `uncutsql rebase` (ADR 0037 Decisions 1 to 5 and 7): replays the migrations of `directory` that
 * `onto` lacks on top of the `onto` chain, applies the answers to failures, then writes
 * the result into `directory`. Any unanswered failure writes nothing. No database is opened.
 */
export const rebaseGenerated = <
  Ast,
  Plan,
  E extends Error,
  R,
  E2 = never,
  R2 = never,
  E3 = never,
  R3 = never,
>(
  dialect: Dialect<Ast, Plan, E, R>,
  ast: Ast,
  directory: string,
  onto: string,
  managedSchemas?: readonly string[],
  confirmExternals?: ConfirmExternals<E2, R2>,
  answers?: RebaseAnswers<E3, R3>,
) =>
  Effect.gen(function* () {
    const reviewed =
      answers && "path" in answers
        ? yield* decodeRebaseDecisions(answers.decisions).pipe(
            Effect.mapError(
              (error) => new ApplicationError({ message: `${answers.path}: ${error.message}` }),
            ),
          )
        : undefined;
    const refresh =
      answers && "path" in answers
        ? `Run rebase --merge-decisions=${answers.path} to refresh the file. Nothing was written.`
        : "";
    const answer: Answer<E3, R3> = (failure, finding) => {
      if (reviewed) {
        return Effect.succeed(
          reviewed.decisions.find(({ id }) => id === failure.id)?.resolution ?? failure.resolution,
        );
      }
      return answers && "ask" in answers
        ? answers.ask(failure, finding)
        : Effect.succeed(failure.resolution);
    };

    return yield* withChains(
      dialect,
      ast,
      directory,
      onto,
      managedSchemas,
      ({ after, branch, common, own, target }) =>
        Effect.gen(function* () {
          if (reviewed && reviewed.onto !== target.lock.lastMigrationSha256) {
            return yield* fail(
              `${answers && "path" in answers ? answers.path : ""}: the decisions were written for another tip of ${onto}. ${refresh}`,
            );
          }
          const rewrites = common !== target.lock.lastMigrationId;
          const replayed = yield* replayRebased(
            dialect,
            target,
            directory,
            own,
            rewrites,
            after,
            answer,
            true,
          );
          const externalsOfSources = dialect.supportsExternals ? after.externals : undefined;
          const data =
            replayed.failure === undefined && rewrites
              ? yield* checkDataStatements(dialect, target, branch, replayed, externalsOfSources)
              : undefined;
          const asked = data
            ? yield* settleKept(
                dialect,
                directory,
                target,
                common,
                replayed as Replayed,
                data.kept,
                externalsOfSources,
                answer,
                true,
              )
            : [];
          const keptFiles = replayed.failure === undefined ? [...replayed.rebased!] : [];
          for (const item of asked) {
            keptFiles[item.index] = yield* editKept(dialect, keptFiles[item.index]!, item);
          }
          const keptDecisions = asked.flatMap((item) => item.settled.decisions);
          const regenerated =
            replayed.failure === undefined && replayed.regenerate !== undefined
              ? yield* regeneration(dialect, replayed.tip!, after)
              : undefined;
          // The migration decisions of the regenerated pair, asked once.
          const supplied = yield* Effect.cached(
            Effect.gen(function* () {
              if (!(answers && "ask" in answers)) {
                return reviewed?.migration as unknown;
              }
              const fresh = yield* prepareMigrationDecisions(
                regenerated!.before,
                regenerated!.after,
                dialect.typeChange,
              );
              return fresh.decisions.length ? yield* answers.askMigration(fresh) : undefined;
            }),
          );
          const settled = data?.sources
            ? yield* settleCarried(
                dialect,
                directory,
                replayFiles(target),
                target.files.filter((file) => file.id <= common).length,
                externalsOfSources,
                data.sources,
                (plain) =>
                  regeneratedPair(
                    dialect,
                    directory,
                    target,
                    keptFiles,
                    regenerated!,
                    supplied,
                    plain,
                  ),
                answer,
                true,
              )
            : undefined;
          if (reviewed) {
            // Without a pair to analyze, the error of writing it comes before stale answers.
            const applies = ({ id }: RebaseDecision) =>
              settled?.analyzed !== false ||
              !["analysis", "overlap"].includes(decisionKind(id)) ||
              keptDecisions.some((item) => item.id === id);
            const problems = mismatches(
              { ...reviewed, decisions: reviewed.decisions.filter(applies) },
              [
                ...replayed.decisions,
                ...keptDecisions,
                ...(settled?.decisions ?? []).filter(applies),
              ],
            );
            if (problems.length) {
              return yield* fail([...problems, refresh].join("\n"));
            }
          }
          const howToAnswer =
            "Answer with --interactive, or with --write-decisions and then --decisions <file>. Nothing was written.";
          if (replayed.failure !== undefined) {
            if (!replayed.decisions.some(({ resolution }) => resolution.action === "pending")) {
              return yield* fail(`${replayed.failure}\nNothing was written.`);
            }
            return yield* fail(
              `${replayed.failure}\n${
                dialect.editStatements ? "" : `${unsupportedEdits(dialect.name)}.\n`
              }${howToAnswer}`,
            );
          }
          const pending = [...keptDecisions, ...(settled?.decisions ?? [])].filter(
            ({ resolution }) => resolution.action === "pending",
          );
          if (pending.length) {
            return yield* fail(
              [
                ...pending.map((item) => `${decisionSubject(item)}: ${item.message}`),
                howToAnswer,
              ].join("\n"),
            );
          }
          const { parts, regenerate, structures } = replayed;
          const files = keptFiles;
          yield* checkKept(
            dialect,
            branch,
            directory,
            target,
            files,
            firstOwn(branch, replayed.all),
            { base: replayed.base!, rebased: structures! },
            asked,
            externalsOfSources,
          );
          const carry = settled?.carry;
          const carrying = carry !== undefined && carry.listed.length > 0;
          // Statements skipped here leave their loss checks to the regenerated pair.
          const checked = carrying || settled?.skipped === true;

          let generated: { down: string; up: string } | undefined;
          let carried: NonNullable<RebaseResult["regenerated"]>["carried"] = [];
          if (regenerate !== undefined) {
            const sides = regenerated!;
            if (sides.diff.changes.length || carrying) {
              const rendered = yield* renderMigrationFile(
                dialect,
                sides,
                target.lock.lastMigrationSha256,
                yield* supplied,
                carrying,
                carry?.plain,
              ).pipe(
                Effect.mapError((error) =>
                  answers && "path" in answers && error instanceof MigrationDecisionError
                    ? new ApplicationError({
                        message: `${answers.path}: ${error.message}\nRun rebase --merge-decisions=${answers.path} to refresh the migration decisions. Nothing was written.`,
                      })
                    : error,
                ),
              );
              if (!rendered.up.trim()) {
                return yield* fail("The dialect returned empty SQL for a nonempty schema diff");
              }
              let { down, up } = rendered;
              // An unavailable down record has no place for statements.
              const reversible = yield* reversibleDown(
                join(directory, pairNames(target.lock.lastMigrationId + files!.length + 1).down),
                down,
              );
              if (carrying) {
                up = yield* carryInto(dialect, up, carry.up);
                if (reversible) {
                  down = yield* carryInto(dialect, down, carry.down);
                }
              }
              // The chain must still replay statically to the schema sources.
              const id = target.lock.lastMigrationId + files!.length + 1;
              const upPath = join(directory, pairNames(id).up);
              const chain = [
                ...replayFiles(target),
                ...files!.map(({ file, sql }) => ({ path: join(directory, file.name), sql })),
              ];
              const replay = yield* replayDocuments(
                dialect,
                [...parts!, yield* dialect.parse(up)],
                dialect.supportsExternals ? after.externals : undefined,
              ).pipe(
                Effect.mapError(
                  (error) =>
                    new ApplicationError({
                      message: `${preconditionMessage([...chain, { path: upPath, sql: up }], error, directory)}\nNothing was written.`,
                    }),
                ),
              );
              const left = yield* diffStructures(dialect, replay, after);
              if (left.changes.length) {
                return yield* fail(
                  `The regenerated migration does not give the schema sources: ${describeChanges(left)}\nNothing was written.`,
                );
              }
              if (checked) {
                ({ down, up } = yield* checkCarried(
                  dialect,
                  directory,
                  sides,
                  chain,
                  { down, downPath: join(directory, pairNames(id).down), up, upPath },
                  carry!,
                ));
                carried = carry!.listed
                  .filter((item) => item.file === "up" || reversible)
                  .map(({ from, statements }) => ({ from, statements }));
              }
              generated = { down, up };
            }
          }
          if (!rewrites) {
            return { copied: [], edited: [], kept: [] } satisfies RebaseResult;
          }

          const sources = [
            ...files.map(({ down, edits, file, sql }) => {
              const body = sql.slice(sql.indexOf("\n") + 1);
              const numbers = (list: readonly StatementEdit[], action?: StatementEdit["action"]) =>
                list
                  .filter((edit) => action === undefined || edit.action === action)
                  .map((edit) => edit.statement + 1)
                  .sort((a, b) => a - b);
              return {
                body,
                down: edits.length
                  ? unavailableDown(
                      `rebase edited statements ${numbers(edits).join(", ")} of the up SQL.`,
                    )
                  : (down?.sql ?? file.down),
                downEdited:
                  down && !edits.length
                    ? {
                        retargeted: numbers(down.edits, "retarget"),
                        skipped: numbers(down.edits, "skip"),
                      }
                    : undefined,
                from: file.name as string | undefined,
                retargeted: numbers(edits, "retarget"),
                skipped: numbers(edits, "skip"),
              };
            }),
            ...(generated === undefined
              ? []
              : [
                  {
                    body: generated.up.slice(generated.up.indexOf("\n") + 1),
                    down: generated.down,
                    downEdited: undefined,
                    from: undefined,
                    retargeted: [],
                    skipped: [],
                  },
                ]),
          ];
          if (!Number.isSafeInteger(target.lock.lastMigrationId + sources.length)) {
            return yield* fail("Migration ID range exhausted");
          }
          let parent = target.lock.lastMigrationSha256;
          const numbered = sources.map(({ body, ...source }, index) => {
            const id = target.lock.lastMigrationId + index + 1;
            const digest = schemaDigest(index === sources.length - 1 ? after : structures![index]!);
            const contents = `-- uncutsql-chain v1 ${parent} ${digest}\n${body}`;
            parent = hashMigrationPair(contents, source.down);
            return { ...source, contents, id, name: pairNames(id).up };
          });
          const last = numbered.at(-1);

          const externals = last ? unconfirmedExternals(branch.lock, target.lock, after) : [];
          if (externals.length && !(confirmExternals && (yield* confirmExternals(externals)))) {
            return yield* fail(
              [
                "New or changed externals need confirmation before they are written to the lock:",
                ...externals.map((item) => `  ${describeExternalChange(item)}`),
                "Check that they match the database, then run rebase with --confirm-externals.",
              ].join("\n"),
            );
          }

          const lock: SchemaLock | undefined = last && {
            ...(target.lock.baseline && { baseline: target.lock.baseline }),
            database: after,
            dialect: dialect.name,
            formatVersion: 3,
            lastMigrationId: last.id,
            lastMigrationSha256: parent,
          };
          const present = new Map(branch.files.map((file) => [file.name, file]));
          const differs = ({ down, name, sql }: Pick<ChainFile, "down" | "name" | "sql">) => {
            const file = present.get(name);
            return file?.sql !== sql || file.down !== down;
          };
          const result = [
            ...target.files,
            ...numbered.map(({ contents, down, id, name }) => ({
              baseline: false,
              down,
              id,
              name,
              sql: contents,
            })),
          ];
          const names = new Set(result.map(({ name }) => name));
          // Complete publication before releasing the writer locks on interruption.
          yield* Effect.uninterruptible(
            publishMigrationPairsOrReport(directory, {
              lock: lock ? `${JSON.stringify(lock, null, 2)}\n` : target.lockSource,
              mode: "rebase",
              pairs: result
                .filter(differs)
                .map(({ baseline, down, id, sql }) => ({ baseline, down, id, up: sql })),
              remove: branch.files.filter((file) => !names.has(file.name)),
            }).pipe(
              Effect.mapError(
                (error) => new ApplicationError({ message: `${directory}: ${error.message}` }),
              ),
            ),
          );
          // The migrations that come from a branch migration, as opposed to the generated one.
          const retained = numbered.flatMap(({ from, ...item }) =>
            from === undefined ? [] : [{ ...item, from }],
          );
          const changed = ({ retargeted, skipped }: (typeof retained)[number]) =>
            retargeted.length + skipped.length > 0;
          return {
            copied: target.files.filter(differs).map((file) => file.name),
            edited: [
              ...retained.filter(changed).map(({ from, name, retargeted, skipped }) => ({
                from,
                retargeted,
                skipped,
                to: name,
              })),
              ...retained.flatMap(({ downEdited, from, name }) =>
                downEdited ? [{ ...downEdited, from: downName(from), to: downName(name) }] : [],
              ),
            ],
            kept: retained
              .filter((item) => !changed(item))
              .map(({ from, name }) => ({ from, to: name })),
            ...(regenerate !== undefined && {
              regenerated: {
                carried,
                from: own.slice(regenerate).map((file) => file.name),
                ...(generated !== undefined && { to: last!.name }),
              },
            }),
            lockPath: join(directory, lockName),
          } satisfies RebaseResult;
        }),
    );
  });
