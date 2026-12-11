import { Effect, Result } from "effect";

import {
  checkDataFlows,
  costPreview,
  diffStructures,
  invertRenameDecisions,
  MigrationDecisionError,
  prepareStatementDecisions,
  resolveDownDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type {
  CostLine,
  DatabaseDiff,
  DatabaseSchema,
  DataChecksInput,
  DataStatementUse,
  Dialect,
  DiffDiagnostic,
  DownDecision,
  HarmlessWrites,
  MigrationDecision,
  StatementFile,
  StatementRecord,
  StatementRisk,
} from "@uncutsql/core";

import { ApplicationError, describeChanges, loadRange, replayChain, replayFile } from "./chain.ts";
import type { ReplayFile } from "./chain.ts";
import {
  collectDataUses,
  collectPairFlows,
  holdsDataStatements,
  tableLabel,
} from "./data-tables.ts";
import type { PairFlows } from "./data-tables.ts";
import { chainHeaderPattern, schemaDigest } from "./lock.ts";
import type { SchemaLock } from "./lock.ts";
import {
  decisionsLine,
  decisionsPrefix,
  lineEntries,
  lineJson,
  parseDown,
  upDecisionsJson,
} from "./migration-pair.ts";

/** The parent state, as `readBaseline` returns it: the lock, or the dialect's empty baseline. */
type ParentState =
  | SchemaLock
  | {
      /** The migrations before the pair when the directory does not hold them yet (rebase). */
      readonly chain?: readonly ReplayFile[];
      readonly database: DatabaseSchema;
      readonly lastMigrationId: number;
      readonly lastMigrationSha256: undefined;
    };

interface ValidatedPair {
  readonly harmlessWrites: Record<StatementFile, readonly HarmlessWrites[]>;
  /** The cost preview of up (ADR 0049 Decision 7). */
  readonly preview: readonly CostLine[];
  readonly risks: Record<StatementFile, readonly StatementRisk[]>;
  readonly target: DatabaseSchema;
}

export interface MigrationPairText {
  readonly down: string;
  readonly downPath: string;
  readonly up: string;
  readonly upPath: string;
}

const chainPrefix = "-- uncutsql-chain";
const rerun = "delete them and rerun `finalize --write-decisions`";

export const fail = (message: string) => Effect.fail(new ApplicationError({ message }));

/** 1-based numbers of the lines starting with `prefix`. */
const lineNumbers = (text: string, prefix: string) =>
  text.split("\n").flatMap((line, index) => (line.startsWith(prefix) ? [index + 1] : []));

/** ADR 0045 Decision 3: one chain header on line 1 of up, at most one decisions line, at its fixed line. */
export const checkMetadata = ({ down, downPath, up, upPath }: MigrationPairText) => {
  const headers = lineNumbers(up, chainPrefix);
  if (headers.length > 1) {
    return `${upPath}: chain header on lines ${headers.join(" and ")}; a migration has one, on line 1`;
  }
  if (!chainHeaderPattern.test(up.split("\n", 1)[0]!)) {
    return `${upPath}: invalid migration chain header on line 1`;
  }
  for (const [path, text, line] of [
    [upPath, up, 2],
    [downPath, down, 1],
  ] as const) {
    const found = lineNumbers(text, decisionsPrefix.trimEnd());
    if (found.length > 1) {
      return `${path}: decisions lines ${found.join(" and ")}; ${rerun}`;
    }
    if (found.length === 1 && found[0] !== line) {
      return `${path}: decisions line on line ${found[0]}, expected on line ${line}; ${rerun}`;
    }
  }
  return undefined;
};

/** ADR 0045 Decision 3.4: finalize records statement answers; a draft holds none. */
export const holdsStatements = (line: unknown) =>
  typeof line === "object" && line !== null && "statements" in line;

export const noStatements = "a draft's decisions line holds no `statements`; finalize records them";

/**
 * A draft generated on `parentHash`, which is in the chain but is not the tip (ADR 0050 encoding i
 * (6)). Without data statements it is re-parented: the chain header names `tip` and the schema the
 * up reaches over the current chain. With some, `regenerate` rewrites it (ADR 0050 Decision 5.2),
 * or, without it, finalize stops. Returns the rewritten pair; `validateMigrationPair` then runs
 * every check.
 */
export const reparentDraft = <Ast, Plan, E extends Error, R, E2 = never, R2 = never>(
  dialect: Dialect<Ast, Plan, E, R>,
  directory: string,
  parent: ParentState,
  pair: MigrationPairText,
  parentHash: string,
  tip: string,
  /** Given the whole chain, whose first `position` migrations are the draft's parent. */
  regenerate?: (stale: {
    readonly files: readonly ReplayFile[];
    readonly position: number;
  }) => Effect.Effect<MigrationPairText, E2, R2>,
) =>
  Effect.gen(function* () {
    const unknown = () =>
      fail(
        `${pair.upPath}: stale draft: its parent ${parentHash.slice(0, 12)} is not in the migration history. Regenerate the draft.`,
      );
    if (!("formatVersion" in parent)) {
      return yield* unknown();
    }
    const sources = yield* loadRange(directory, parent, { id: 0, sha256: null }, "verify");
    const files = sources.map((file) => replayFile(directory, file));
    const found = sources.findIndex(
      (file) => file.sha256 === parentHash || file.baselineCheckpoint === parentHash,
    );
    const position = parentHash === "root" && !parent.baseline ? 0 : found + 1;
    if (position === 0 && parentHash !== "root") {
      return yield* unknown();
    }
    const down = Result.getOrUndefined(parseDown(pair.down));
    const draft: ReplayFile[] = [
      { path: pair.upPath, sql: pair.up },
      ...(down !== undefined && "sql" in down ? [{ path: pair.downPath, sql: pair.down }] : []),
    ];
    const externals = parent.database.externals;
    const prefix = files.slice(0, position);
    const { uses } = yield* collectDataUses(dialect, [...prefix, ...draft], externals, {
      from: prefix.length,
    });
    if (holdsDataStatements(uses)) {
      if (regenerate) {
        return yield* regenerate({ files, position });
      }
      return yield* fail(
        `${pair.upPath}: stale draft holding data statements. Regenerate the draft and carry its data statements over by hand.`,
      );
    }
    const { replayed } = yield* replayChain(
      directory,
      [...files, draft[0]!],
      dialect,
      externals,
      true,
    );
    const rest = pair.up.slice(pair.up.indexOf("\n"));
    return {
      ...pair,
      up: `-- uncutsql-chain v1 ${tip} ${schemaDigest(replayed!)}${rest}`,
    } satisfies MigrationPairText;
  });

/** The finalized migrations up to `parent`, as the documents a replay starts from. */
export const parentChain = (directory: string, parent: ParentState) =>
  "formatVersion" in parent
    ? loadRange(directory, parent, { id: 0, sha256: null }, "verify").pipe(
        Effect.map((files) => files.map((file) => replayFile(directory, file))),
      )
    : Effect.succeed<ReplayFile[]>([...(parent.chain ?? [])]);

/**
 * ADR 0045 Decisions 3 and 4: the one definition of a valid migration, used by `generate`'s direct
 * path and by `finalize`. The checks stop at the first failure, which names the file and, where
 * there is one, the statement:
 *
 * 1. the metadata lines are single and at their places;
 * 2. strict replay of the chain and up reaches the schema digest of up's chain header;
 * 3. up's decisions line, if any, validates against the parent and that schema, with no pending
 *    question; down's line, if any, validates against down's questions (ADR 0047 Decision 6);
 * 4. unless down is the unavailable record, strict replay of chain, up and down returns to the
 *    parent schema;
 * 5. with `checkLoss`, up and down each pass the checks on their net flow (ADR 0048 Decision 7).
 *
 * The replay is seeded with the parent's externals. Returns the replayed target schema and the
 * risks of each file, which finalize asks about, with its harmless writes.
 */
export const validateMigrationPair = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  directory: string,
  parent: ParentState,
  pair: MigrationPairText,
  /**
   * For a caller that holds the schema it generated the pair for (the direct `generate` path):
   * the header's digest is then that schema's, and the replay is compared with it as structures
   * (after the dialect's normal form, as `verify` does), because a replay yields the normal form
   * and the schema files may not. `externals` are the ones the caller confirmed, which the replay
   * resolves against instead of the parent's. Finalize passes neither: it holds no schema file.
   */
  generated?: DatabaseSchema,
  /** Told each data statement of up and down, once each (ADR 0046 Decision 2.3). */
  onDataStatement?: (found: {
    readonly path: string;
    readonly statement: number;
    readonly use: DataStatementUse;
  }) => void,
  /**
   * `false` for a draft being written, which fails the check by design until it is filled: its
   * refusals and risks are ignored.
   */
  checkLoss = true,
): Effect.Effect<ValidatedPair, ApplicationError, R> =>
  Effect.gen(function* () {
    const metadata = checkMetadata(pair);
    if (metadata !== undefined) {
      return yield* fail(metadata);
    }
    const header = chainHeaderPattern.exec(pair.up.split("\n", 1)[0]!)!;
    const structureDiff = (a: DatabaseSchema, b: DatabaseSchema) =>
      diffStructures(dialect, a, b).pipe(
        Effect.mapError((error) => new ApplicationError({ message: error.message })),
      );
    const externals = (generated ?? parent.database).externals;
    const chain = yield* parentChain(directory, parent);
    // Only the documents of `files` from `told` on are told; the chain's are finalized migrations.
    const replay = (told: number, ...files: ReplayFile[]) =>
      replayChain(
        directory,
        [...chain, ...files],
        dialect,
        externals,
        true,
        onDataStatement &&
          ((use) => {
            const index = (use.document ?? 0) - chain.length;
            if (index >= told) {
              onDataStatement({ path: files[index]!.path, statement: use.statement, use });
            }
          }),
      ).pipe(Effect.map(({ replayed }) => replayed!));
    const upFile = { path: pair.upPath, sql: pair.up };
    const target = yield* replay(0, upFile);
    const reached = (diff: DatabaseDiff) =>
      fail(
        `${pair.upPath}: the up does not reach the schema of its chain header (${header[2]!.slice(0, 12)}): ${describeChanges(diff) || "no structural change"}`,
      );
    if (generated === undefined) {
      if (schemaDigest(target) !== header[2]) {
        return yield* reached(yield* structureDiff(parent.database, target));
      }
    } else {
      const diff = yield* structureDiff(generated, target);
      if (diff.changes.length || schemaDigest(generated) !== header[2]) {
        return yield* reached(diff);
      }
    }
    const decisionLine = pair.up.split("\n")[1];
    let supplied: unknown;
    if (decisionLine?.startsWith(decisionsPrefix)) {
      try {
        supplied = JSON.parse(decisionLine.slice(decisionsPrefix.length));
      } catch {
        return yield* fail(`${pair.upPath}: line 2: the decisions line is not valid JSON`);
      }
    }
    if (holdsStatements(supplied)) {
      return yield* fail(`${pair.upPath}: line 2: ${noStatements}`);
    }
    yield* resolveMigrationDecisions(
      parent.database,
      generated ?? target,
      supplied,
      dialect.typeChange,
    ).pipe(
      Effect.mapError((error) =>
        error instanceof MigrationDecisionError
          ? new ApplicationError({
              message: `${pair.upPath}: ${decisionLine?.startsWith(decisionsPrefix) ? "line 2: " : ""}${error.message}`,
            })
          : new ApplicationError({ message: `${pair.upPath}: ${error.message}` }),
      ),
    );
    const parsedDown = parseDown(pair.down);
    if (Result.isFailure(parsedDown)) {
      return yield* fail(`${pair.downPath}: ${parsedDown.failure}`);
    }
    const down = parsedDown.success;
    const downFile = "sql" in down ? { path: pair.downPath, sql: pair.down } : undefined;
    let downAnswers: readonly DownDecision[] = [];
    if ("sql" in down && down.decisions) {
      const document = lineJson(down.decisions);
      if (document === undefined) {
        return yield* fail(`${pair.downPath}: line 1: the decisions line is not valid JSON`);
      }
      if (holdsStatements(document)) {
        return yield* fail(`${pair.downPath}: line 1: ${noStatements}`);
      }
      downAnswers = yield* resolveDownDecisions(
        parent.database,
        generated ?? target,
        supplied,
        document,
        dialect.typeChange,
      ).pipe(
        Effect.mapError(
          (error) =>
            new ApplicationError({ message: `${pair.downPath}: line 1: ${error.message}` }),
        ),
      );
    }
    if (downFile) {
      const returned = yield* replay(1, upFile, downFile);
      const diff = yield* structureDiff(parent.database, returned);
      if (diff.changes.length) {
        return yield* fail(
          `${pair.downPath}: the down does not return to the parent schema: ${describeChanges(diff)}`,
        );
      }
    }
    const risks: Record<StatementFile, readonly StatementRisk[]> = { down: [], up: [] };
    const harmlessWrites: Record<StatementFile, readonly HarmlessWrites[]> = { down: [], up: [] };
    let emptyOnly: readonly CostLine[] = [];
    const flows = yield* collectPairFlows(
      dialect,
      chain,
      { down: downFile, up: upFile },
      externals,
    ).pipe(Effect.mapError((error) => new ApplicationError({ message: error.message })));
    const checked = checkPairFlows(flows, {
      after: target,
      before: parent.database,
      dialect,
      down: downFile !== undefined,
      downAnswers: downAnswers as unknown as ReturnType<typeof lineEntries>,
      upAnswers: lineEntries(decisionLines(pair).up),
    });
    for (const { file, found } of checked) {
      const path = file === "up" ? pair.upPath : pair.downPath;
      harmlessWrites[file] = found.harmlessWrites;
      if (file === "up") {
        emptyOnly = found.emptyOnly;
      }
      if (!checkLoss) {
        continue;
      }
      const [refusal] = found.refusals;
      if (refusal) {
        const at = refusal.statement === undefined ? "" : `statement ${refusal.statement + 1} `;
        return yield* fail(`${path}: ${at}${refusal.message}`);
      }
      risks[file] = found.risks;
    }
    return { harmlessWrites, preview: costPreview(flows?.up ?? [], emptyOnly), risks, target };
  });

const byStatement = (a: { statement?: number }, b: { statement?: number }) =>
  (a.statement ?? Number.MAX_SAFE_INTEGER) - (b.statement ?? Number.MAX_SAFE_INTEGER);

/**
 * A `Guard` answer is refused: fit guards are not written yet (ADR 0049 Decision 4), so the
 * author writes the conversion. Core still returns the statements; the refusal is here.
 */
const unwrittenFitGuards = (
  name: string,
  fitGuards: ReturnType<typeof checkDataFlows>["fitGuards"],
  flows: DataChecksInput["flows"],
): DiffDiagnostic[] =>
  fitGuards.map(({ document, statement }) => {
    const targets = (flows ?? []).flatMap((flow) =>
      flow._tag === "DataFlow" &&
      flow.domains &&
      flow.target &&
      flow.statement === statement &&
      flow.document === document
        ? [flow.target]
        : [],
    );
    // Several tables of one statement: the entry does not say which asked.
    const [target] = new Set(targets.map(tableLabel)).size === 1 ? targets : [];
    return {
      code: "UnwrittenFitGuard",
      ...(document === undefined ? {} : { document }),
      message: `${name} answers a fit guard for this write, but fit guards are not written yet (ADR 0049 Decision 4). Write the conversion explicitly, for example with CAST.`,
      side: "after",
      statement,
      table: target ?? { name: "" },
    };
  });

/**
 * `checkDataFlows` on up, from `before` to `after`, and on down back, when the pair has one (`down`).
 * Up's renames hold in reverse for down (ADR 0048 Decision 8).
 */
export const checkPairFlows = (
  flows: PairFlows,
  {
    after,
    before,
    dialect,
    down,
    downAnswers,
    upAnswers,
  }: {
    readonly after: DatabaseSchema;
    readonly before: DatabaseSchema;
    readonly dialect: Pick<Dialect<unknown, unknown>, "fitGuard" | "name" | "typeChange">;
    readonly down: boolean;
    readonly downAnswers: ReturnType<typeof lineEntries>;
    readonly upAnswers: ReturnType<typeof lineEntries>;
  },
) => {
  const { name, typeChange } = dialect;
  const fitGuard =
    dialect.fitGuard ??
    (() => ({ _tag: "NoGuardPossible" as const, coercion: `${name} writes no fit guards` }));
  const check = (file: StatementFile, input: Omit<DataChecksInput, "fitGuard" | "typeChange">) => {
    const found = checkDataFlows({ ...input, fitGuard, typeChange });
    const refusals = [
      ...found.refusals,
      ...unwrittenFitGuards(name, found.fitGuards, input.flows),
    ].toSorted(byStatement);
    return { file, found: { ...found, refusals } };
  };
  const up = check("up", {
    after,
    answers: upAnswers,
    before: flows?.chain ?? [],
    flows: flows?.up,
    schema: before,
  });
  return down
    ? [
        up,
        check("down", {
          after: before,
          answers: [
            ...downAnswers,
            ...invertRenameDecisions(upAnswers as unknown as readonly MigrationDecision[]),
          ],
          before: flows ? [...flows.chain, ...flows.up] : [],
          flows: flows?.down,
          schema: after,
        }),
      ]
    : [up];
};

/** The JSON of each file's decisions line. */
const decisionLines = (pair: MigrationPairText) => {
  const down = Result.getOrUndefined(parseDown(pair.down));
  return {
    down: down && "sql" in down ? down.decisions : undefined,
    up: upDecisionsJson(pair.up),
  };
};

/**
 * `validateMigrationPair`, then the finalize questions of up and down (ADR 0046 Decision 4) from
 * the data statements it told and the risks and harmless writes it returned. `found` lists the data
 * statements of both files.
 */
export const validatePairWithQuestions = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  directory: string,
  parent: ParentState,
  pair: MigrationPairText,
  generated?: DatabaseSchema,
  checkLoss?: boolean,
) =>
  Effect.gen(function* () {
    const found: { path: string; statement: number; use: DataStatementUse }[] = [];
    const { harmlessWrites, preview, risks, target } = yield* validateMigrationPair(
      dialect,
      directory,
      parent,
      pair,
      generated,
      (use) => {
        found.push(use);
      },
      checkLoss,
    );
    // An experimental dialect resolves no data statement: finalize refuses its drafts' data
    // statements (ADR 0046 Decision 2.3), and the ones its generator writes are not asked about.
    const asked = (file: StatementFile, path: string) =>
      dialect.experimental === true
        ? { risks: [], uses: [] }
        : {
            harmlessWrites: harmlessWrites[file],
            risks: risks[file],
            uses: found.filter((item) => item.path === path).map((item) => item.use),
          };
    // Fails on a risk at a statement that is not a data statement.
    const questions = yield* prepareStatementDecisions([
      { ...asked("up", pair.upPath), file: "up" },
      { ...asked("down", pair.downPath), file: "down" },
    ]).pipe(Effect.mapError(({ message }) => new ApplicationError({ message })));
    return { found, preview, questions, target };
  });

/**
 * ADR 0045 Decision 5: records finalize's answers as `statements` on the decisions line of each
 * file that has some, before hashing. Up keeps what generate recorded; down gets a line 1 if it
 * has none.
 */
export const recordStatementDecisions = (
  pair: MigrationPairText,
  records: Record<StatementFile, readonly StatementRecord[]>,
): MigrationPairText => {
  const record = (text: string, at: 0 | 1, statements: readonly StatementRecord[]) => {
    if (!statements.length) {
      return text;
    }
    const lines = text.split("\n");
    const present = lines[at]?.startsWith(decisionsPrefix) === true;
    const existing = present
      ? (lineJson(lines[at]!.slice(decisionsPrefix.length)) as object)
      : { decisions: [], version: 1 };
    lines.splice(at, present ? 1 : 0, decisionsLine({ ...existing, statements }).slice(0, -1));
    return lines.join("\n");
  };
  return { ...pair, down: record(pair.down, 0, records.down), up: record(pair.up, 1, records.up) };
};
