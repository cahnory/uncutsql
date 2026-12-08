// What `regenerate` carries, and the analysis of its statements (ADR 0050 Decision 3): the findings
// of each carried data statement over its original parent and in the regenerated pair.
import { Effect, Result } from "effect";

import { SchemaDiffError, statementQuestions } from "@uncutsql/core";
import type {
  DatabaseSchema,
  DataChecks,
  DataFlow,
  Dialect,
  DiffDiagnostic,
  StatementFile,
  StatementRecord,
} from "@uncutsql/core";

import { parseDocuments, replayDocuments } from "./chain.ts";
import type { ReplayFile } from "./chain.ts";
import { collectDataUses, collectPairFlows } from "./data-tables.ts";
import type { LocatedUse } from "./data-tables.ts";
import { checkPairFlows } from "./finalize.ts";
import { lineEntries, lineJson, parseDown, upDecisionsJson } from "./migration-pair.ts";

/** `key` identifies the finding; `text` is how messages name it. */
interface Finding {
  readonly key: string;
  readonly text: string;
}

export interface CarriedStatement {
  /** Over the original parent; empty for a structural statement. */
  readonly findings: readonly Finding[];
  readonly flows: readonly DataFlow[];
  /** 0-based, in the side's `source`. */
  readonly index: number;
  /** The statement key in the original file; undefined for a structural statement. */
  readonly key: string | undefined;
  /** 1-based, in the original file. */
  readonly number: number;
}

/** The authored statements of one file of a replaced branch migration. */
export interface CarriedSide {
  /** The finalize answers recorded for them. */
  readonly answers: readonly (StatementRecord & { readonly file: StatementFile })[];
  readonly file: StatementFile;
  readonly from: string;
  /** The branch migration's up file name. */
  readonly migration: string;
  readonly sha256: string;
  /** The text the statements are taken from. */
  readonly source: string;
  readonly statements: readonly CarriedStatement[];
}

/** How a carried statement is named in decision ids, before the kind of the question. */
export const statementId = ({ file, sha256 }: CarriedSide, key: string) =>
  `${sha256}/${file}/${key}`;

/** The order statements are carried in: chain order for up, reverse chain order for down. */
export const carriedOrder = (sides: readonly CarriedSide[], file: StatementFile) => {
  const own = sides.filter((side) => side.file === file);
  return file === "up" ? own : own.toReversed();
};

const diagnosticFinding = ({ code, column }: DiffDiagnostic, text?: string): Finding => {
  const key = column === undefined ? code : `${code} ${column}`;
  return { key, text: text === undefined ? key : `${code}: ${text}` };
};

/** The refusals and the finalize question of the data statement `found`. */
const findingsOf = (
  file: StatementFile,
  { statement, use }: LocatedUse,
  checks: DataChecks,
): readonly Finding[] => {
  // Without its print the question is the same wherever the statement stands.
  const [asked] = statementQuestions({
    file,
    harmlessWrites: checks.harmlessWrites,
    risks: checks.risks.filter((risk) => risk.statement === statement),
    uses: [{ ...use, print: "" }],
  });
  const question = asked?.question.slice(
    `statement ${statement + 1} of draft.${file}.sql (\`\`) `.length,
  );
  return [
    ...checks.refusals
      .filter((refusal) => refusal.statement === statement)
      .map((refusal) => diagnosticFinding(refusal)),
    ...(question === undefined ? [] : [{ key: question, text: question }]),
  ];
};

/**
 * The data statements of a pair replayed over `chain`, from `before` to `after`, with the findings
 * of `checkDataFlows` and the finalize questions for each.
 */
export const pairFindings = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  chain: readonly ReplayFile[],
  pair: { readonly down?: ReplayFile | undefined; readonly up: ReplayFile },
  externals: DatabaseSchema["externals"],
  schemas: { readonly after: DatabaseSchema; readonly before: DatabaseSchema },
) =>
  Effect.gen(function* () {
    const flows = yield* collectPairFlows(dialect, chain, pair, externals);
    const { uses } = yield* collectDataUses(
      dialect,
      [...chain, pair.up, ...(pair.down ? [pair.down] : [])],
      externals,
      { from: chain.length },
    );
    const down = pair.down && parseDown(pair.down.sql);
    const checked = checkPairFlows(flows, {
      ...schemas,
      down: pair.down !== undefined,
      downAnswers: lineEntries(
        down && "sql" in down && down.decisions ? down.decisions : undefined,
      ),
      typeChange: dialect.typeChange,
      upAnswers: lineEntries(upDecisionsJson(pair.up.sql)),
    });
    const of = (file: StatementFile) => {
      const path = pair[file]?.path;
      const checks = checked.find((item) => item.file === file);
      return uses
        .filter((use) => use.path === path)
        .map((use) => ({
          findings: findingsOf(file, use, checks!.found),
          print: use.use.print,
          statement: use.statement,
          use: use.use,
        }));
    };
    return { down: of("down"), flows, up: of("up") };
  });

/** The `statements` of a decisions line's JSON. */
export const recordedStatements = (json: string | undefined): readonly StatementRecord[] =>
  (lineJson(json ?? "") as { statements?: StatementRecord[] } | undefined)?.statements ?? [];

/** A carried data statement in the regenerated pair. */
type Analyzed =
  /** It replays there: `print` is the statement's, as that pair holds it. */
  | { readonly findings: readonly Finding[]; readonly print: string }
  /** It does not replay: `diagnostics` say why. */
  | { readonly diagnostics: readonly DiffDiagnostic[]; readonly findings: readonly Finding[] };

/** The regenerated pair, its fill points still empty, and what it is checked against. */
export interface Regenerated {
  readonly after: DatabaseSchema;
  readonly before: DatabaseSchema;
  readonly chain: readonly ReplayFile[];
  /** Absent for the unavailable record, which holds no statement. */
  readonly down: ReplayFile | undefined;
  readonly up: ReplayFile;
}

/**
 * Each carried data statement of `sides` in the regenerated pair, by `statementId`. Undefined when
 * the pair does not replay even without them: writing it reports why.
 */
export const analyzeCarried = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  sides: readonly CarriedSide[],
  { after, before, chain, down, up }: Regenerated,
) =>
  Effect.gen(function* () {
    const externals = dialect.supportsExternals ? after.externals : undefined;
    const analyzed = new Map<string, Analyzed>();

    /** One file's carried statements, each tried alone, and the file holding those that replay. */
    const fill = (file: StatementFile, target: ReplayFile, parent: readonly ReplayFile[]) =>
      Effect.gen(function* () {
        const ordered = carriedOrder(sides, file);
        const carry = (included: (id: string | undefined) => boolean) =>
          Effect.map(
            dialect.carryStatements!(
              target.sql,
              ordered.map((side) => ({
                source: side.source,
                statements: side.statements.flatMap(({ index, key }) =>
                  included(key === undefined ? undefined : statementId(side, key)) ? [index] : [],
                ),
              })),
            ),
            (sql) => ({ path: target.path, sql }),
          );
        const replay = (own: ReplayFile) =>
          Effect.gen(function* () {
            const prints: string[] = [];
            const { parts } = yield* parseDocuments(dialect, [...parent, own], true);
            const result = yield* Effect.result(
              replayDocuments(dialect, parts, externals, undefined, (use) => {
                if (use.document === parent.length) {
                  prints.push(use.print);
                }
              }),
            );
            return { prints, result };
          });

        // Structural statements stay in every probe.
        const bare = yield* carry((id) => id === undefined);
        const base = yield* replay(bare);
        if (Result.isFailure(base.result)) {
          return undefined;
        }
        const replaying = new Map<string, string>();
        for (const side of ordered) {
          for (const { key } of side.statements) {
            if (key === undefined) {
              continue;
            }
            const id = statementId(side, key);
            const probe = yield* replay(
              yield* carry((other) => other === undefined || other === id),
            );
            if (Result.isFailure(probe.result)) {
              const error: Error = probe.result.failure;
              if (!(error instanceof SchemaDiffError)) {
                return yield* Effect.fail(error);
              }
              analyzed.set(id, {
                diagnostics: error.diagnostics,
                findings: error.diagnostics.map((item) => diagnosticFinding(item, item.message)),
              });
              continue;
            }
            const others = [...base.prints];
            const print = probe.prints.find((item) => {
              const at = others.indexOf(item);
              if (at < 0) {
                return true;
              }
              others.splice(at, 1);
              return false;
            });
            // A statement the generated file already holds prints as that one does.
            replaying.set(id, print ?? probe.prints[0]!);
          }
        }
        const joint = yield* carry((id) => id === undefined || replaying.has(id));
        return { bare, joint, replaying };
      });

    const filledUp = yield* fill("up", up, chain);
    if (!filledUp) {
      return undefined;
    }
    const filledDown = down && (yield* fill("down", down, [...chain, filledUp.bare]));
    if (down && !filledDown) {
      return undefined;
    }
    const found = yield* pairFindings(
      dialect,
      chain,
      { down: filledDown?.joint, up: filledUp.joint },
      externals,
      { after, before },
    );
    for (const [file, filled] of [
      ["up", filledUp],
      ["down", filledDown],
    ] as const) {
      const left = [...found[file]];
      for (const [id, print] of filled?.replaying ?? []) {
        // Equal statements are matched in the order they are carried.
        const at = left.findIndex((item) => item.print === print);
        const [match] = left.splice(at, 1);
        analyzed.set(id, { findings: match!.findings, print });
      }
    }
    return analyzed;
  });

/** The findings of `now` that `original` lacks, and the reverse; undefined when they are the same. */
export const changedFindings = (original: readonly Finding[], now: readonly Finding[]) => {
  const missing = (from: readonly Finding[], items: readonly Finding[]) => [
    ...new Set(
      items.filter(({ key }) => !from.some((item) => item.key === key)).map(({ text }) => text),
    ),
  ];
  const added = missing(original, now);
  const removed = missing(now, original);
  return added.length || removed.length ? { added, removed } : undefined;
};
