// What `regenerate` carries, and the analysis of its statements (ADR 0050 Decision 3): the findings
// of each carried data statement over its original parent and in the regenerated pair.
import { Effect, Result } from "effect";

import {
  overlappingWrites,
  retypedColumns,
  sameStructuralKey,
  SchemaDiffError,
  StatementEditError,
  statementQuestions,
  structuralKey,
} from "@uncutsql/core";
import type {
  CarriedSource,
  DatabaseSchema,
  DataChecks,
  DataFlow,
  DataStatementUse,
  Dialect,
  DiffDiagnostic,
  InPlaceCarry,
  StatementAt,
  StatementFile,
  StatementFlow,
  StatementRecord,
  StructuralKey,
} from "@uncutsql/core";

import { parseDocuments, replayDocuments } from "./chain.ts";
import type { ReplayFile } from "./chain.ts";
import { collectDataUses, collectPairFlows, tableLabel } from "./data-tables.ts";
import type { LocatedUse } from "./data-tables.ts";
import { checkPairFlows } from "./finalize.ts";
import { lineEntries, lineJson, parseDown, upDecisionsJson } from "./migration-pair.ts";

/** `key` identifies the finding; `text` is how messages name it. */
interface Finding {
  readonly key: string;
  readonly text: string;
}

export interface CarriedStatement {
  /** In the original migration; absent for a column conversion. */
  readonly at: StatementAt | undefined;
  /** False for a column conversion, which is not a data statement. */
  readonly data: boolean;
  /** Over the original parent; empty for a column conversion. */
  readonly findings: readonly Finding[];
  readonly flows: readonly DataFlow[];
  /** 0-based, in the side's `source`. */
  readonly index: number;
  /** The statement key in the original file. */
  readonly key: string;
  /** 1-based, in the original file. */
  readonly number: number;
  /** The structural step it edits; it is then carried in place of that step, never at the fill. */
  readonly structural: StructuralKey | undefined;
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

/** What the overlap pass settled, by `statementId` (ADR 0050 encodings f and i). */
export interface Placement {
  /** The regenerated statement that a structural carried statement replaces. */
  readonly inPlace: ReadonlyMap<string, number>;
  /** The regenerated statements that a kept fill statement overlaps, which are removed. */
  readonly overlapped: ReadonlyMap<string, readonly number[]>;
}

/** What one regenerated file takes: statements removed from it, then those carried into it. */
export interface CarriedFile {
  /** Numbered once `removed` is gone. */
  readonly inPlace: readonly InPlaceCarry[];
  readonly removed: readonly number[];
  readonly sources: readonly CarriedSource[];
}

export const carriedFile = (
  sides: readonly CarriedSide[],
  file: StatementFile,
  { inPlace, overlapped }: Placement,
  included: (id: string, statement: CarriedStatement) => boolean = () => true,
): CarriedFile => {
  const own = carriedOrder(sides, file).map((side) => ({
    source: side.source,
    statements: side.statements.flatMap((statement) => {
      const id = statementId(side, statement.key);
      return included(id, statement) ? [{ id, statement }] : [];
    }),
  }));
  const replacing = own.flatMap(({ source, statements }) =>
    statements.flatMap(({ id, statement }) => {
      const replaces = inPlace.get(id);
      return replaces === undefined ? [] : [{ replaces, source, statement: statement.index }];
    }),
  );
  // A step that a carried statement replaces holds no regenerated statement to remove.
  const removed = [
    ...new Set(
      own.flatMap(({ statements }) => statements.flatMap(({ id }) => overlapped.get(id) ?? [])),
    ),
  ].filter((index) => !replacing.some(({ replaces }) => replaces === index));
  return {
    inPlace: replacing.map((item) => ({
      ...item,
      replaces: item.replaces - removed.filter((index) => index < item.replaces).length,
    })),
    removed,
    sources: own.map(({ source, statements }) => ({
      source,
      statements: statements.flatMap(({ statement }) =>
        statement.structural ? [] : [statement.index],
      ),
    })),
  };
};

/** The regenerated file `sql` with what it takes. */
export const carryInto = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  sql: string,
  { inPlace, removed, sources }: CarriedFile,
) =>
  Effect.gen(function* () {
    const trimmed = removed.length
      ? yield* dialect.editStatements!(
          sql,
          removed.map((statement) => ({ action: "skip", statement })),
        )
      : sql;
    return yield* dialect.carryStatements!(trimmed, sources, inPlace);
  });

/** The statement of the regenerated file `flows` that is the step `key`. */
export const regeneratedStep = (flows: readonly StatementFlow[], key: StructuralKey) =>
  flows.find(({ statement }) => {
    const other = structuralKey(flows, statement);
    return other !== undefined && sameStructuralKey(other, key);
  })?.statement;

/**
 * The statements of the regenerated file `flows`, whose data statements are all plumbing, that
 * write what a carried statement writes (ADR 0050 Decision 2). A guard writes nothing.
 */
export const overlappedStatements = (
  flows: readonly StatementFlow[],
  carried: CarriedStatement,
) => [
  ...new Set(
    flows.flatMap((flow) =>
      flow._tag === "DataFlow" &&
      flow.write !== "none" &&
      !flow.guard &&
      carried.flows.some((own) => overlappingWrites(own, flow))
        ? [flow.statement]
        : [],
    ),
  ),
];

/** How messages name a structural step, and what the regenerated migration does to have it. */
export const describeStep = (key: StructuralKey) =>
  key.kind === "rebuild"
    ? { name: `the rebuild copy of ${tableLabel(key.table)}`, verb: "rebuilds" }
    : { name: `the conversion of ${tableLabel(key.table)}.${key.column}`, verb: "converts" };

/**
 * Whether the regenerated up file `up` answers the type change of the converted column `migrate`,
 * so it holds no conversion to replace. Up names the column as before the migration and down's
 * statements may too, so both names of a renamed one match.
 */
export const expandsColumn = (up: string, key: StructuralKey & { readonly kind: "convert" }) => {
  const answers = lineEntries(upDecisionsJson(up)).flatMap((answer) =>
    "table" in answer ? [answer] : [],
  );
  const renamed = (table: string, column?: string) =>
    answers.find(
      (answer) =>
        answer.resolution.action === "rename" &&
        tableLabel(answer.table) === table &&
        answer.column === column,
    )?.resolution.target;
  return answers.some((answer) => {
    if (
      !("kind" in answer) ||
      answer.resolution.action !== "migrate" ||
      answer.column === undefined
    ) {
      return false;
    }
    const before = tableLabel(answer.table);
    const name = renamed(before);
    const after = name === undefined ? before : tableLabel({ ...answer.table, name });
    return (
      [before, after].includes(tableLabel(key.table)) &&
      [answer.column, renamed(before, answer.column)].includes(key.column)
    );
  });
};

// The placeholder line of ADR 0050 encoding a.
const fillPoint = "-- Fill: write the data step here.";

/** The dialect's encoding of the statement at `index` of `source`, which its key hashes. */
export const statementPrint = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  source: string,
  index: number,
) =>
  Effect.flatMap(dialect.carryStatements!(fillPoint, [{ source, statements: [index] }]), (text) =>
    Effect.flatMap(dialect.parse(text), dialect.format),
  );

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

/**
 * The data statement `use` at `statement` of `file`, with the schema `parent` and the statements
 * before it give. Undefined for a dialect that cannot cut a file there.
 */
export const statementAt = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  parent: readonly ReplayFile[],
  file: ReplayFile,
  { statement, use }: Pick<LocatedUse, "statement" | "use">,
  externals: DatabaseSchema["externals"],
) =>
  Effect.gen(function* () {
    if (!dialect.editStatements) {
      return undefined;
    }
    // Removes the statement at `statement` until the file holds none there.
    let sql = file.sql;
    for (;;) {
      const shorter = yield* Effect.result(
        dialect.editStatements(sql, [{ action: "skip", statement }]),
      );
      if (Result.isSuccess(shorter)) {
        sql = shorter.success;
        continue;
      }
      const error: Error = shorter.failure;
      if (error instanceof StatementEditError && error.reason === "OutOfRange") {
        break;
      }
      return yield* Effect.fail(shorter.failure);
    }
    const { parts } = yield* parseDocuments(dialect, [...parent, { path: file.path, sql }], true);
    const schema = yield* replayDocuments(dialect, parts, externals);
    return { schema, use } satisfies StatementAt;
  });

/** The columns a statement uses that have another type `now` than in its original migration. */
const retypedFindings = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  original: StatementAt | undefined,
  now: StatementAt | undefined,
): readonly Finding[] =>
  (original && now ? retypedColumns(original, now) : []).map((change) => {
    const { source, target } = dialect.typeChange?.displayTypes(change) ?? {
      source: JSON.stringify(change.before.column.dataType),
      target: JSON.stringify(change.after.column.dataType),
    };
    const column = `${tableLabel(change.after.table.identity)}.${change.after.column.name}`;
    const text = `retyped ${column} from ${source} to ${target}`;
    return { key: text, text };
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
  placement: Placement,
) =>
  Effect.gen(function* () {
    const externals = dialect.supportsExternals ? after.externals : undefined;
    const analyzed = new Map<string, Analyzed>();

    /** One file's carried statements, each tried alone, and the file holding those that replay. */
    const fill = (file: StatementFile, target: ReplayFile, parent: readonly ReplayFile[]) =>
      Effect.gen(function* () {
        const carry = (included: (id: string) => boolean) =>
          Effect.map(
            carryInto(
              dialect,
              target.sql,
              // A structural statement is carried only in place of its step.
              carriedFile(
                sides,
                file,
                placement,
                (id, { data, structural }) =>
                  (!structural || placement.inPlace.has(id)) && (!data || included(id)),
              ),
            ),
            (sql) => ({ path: target.path, sql }),
          );
        const replay = (own: ReplayFile) =>
          Effect.gen(function* () {
            const uses: DataStatementUse[] = [];
            const { parts } = yield* parseDocuments(dialect, [...parent, own], true);
            const result = yield* Effect.result(
              replayDocuments(dialect, parts, externals, undefined, (use) => {
                if (use.document === parent.length) {
                  uses.push(use);
                }
              }),
            );
            return { result, uses };
          });

        // Column conversions stay in every probe.
        const bare = yield* carry(() => false);
        const base = yield* replay(bare);
        if (Result.isFailure(base.result)) {
          return undefined;
        }
        const replaying = new Map<string, string>();
        for (const side of carriedOrder(sides, file)) {
          for (const { data, key, structural } of side.statements) {
            const id = statementId(side, key);
            if (!data || (structural && !placement.inPlace.has(id))) {
              continue;
            }
            const probe = yield* replay(yield* carry((other) => other === id));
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
            const others = base.uses.map(({ print }) => print);
            const added = probe.uses.find(({ print }) => {
              const at = others.indexOf(print);
              if (at < 0) {
                return true;
              }
              others.splice(at, 1);
              return false;
            });
            // A statement the generated file already holds prints as that one does: the one it
            // replaces, when carried in place.
            const replaced = base.uses.find(
              ({ statement }) => statement === placement.inPlace.get(id),
            );
            replaying.set(id, (added ?? replaced ?? probe.uses[0]!).print);
          }
        }
        const joint = yield* carry((id) => replaying.has(id));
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
    const originals = new Map(
      sides.flatMap((side) =>
        side.statements.map(({ at, key }) => [statementId(side, key), at] as const),
      ),
    );
    for (const [file, filled, parent] of [
      ["up", filledUp, chain],
      ["down", filledDown, [...chain, filledUp.joint]],
    ] as const) {
      const left = [...found[file]];
      for (const [id, print] of filled?.replaying ?? []) {
        // Equal statements are matched in the order they are carried.
        const at = left.findIndex((item) => item.print === print);
        const [match] = left.splice(at, 1);
        const now = yield* statementAt(dialect, parent, filled!.joint, match!, externals);
        analyzed.set(id, {
          findings: [...match!.findings, ...retypedFindings(dialect, originals.get(id), now)],
          print,
        });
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
