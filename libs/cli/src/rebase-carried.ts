// The authored statements of a branch migration, and their analysis (ADR 0050 Decision 3): the
// findings of each over its original parent and in the rebased pair, which is the pair `regenerate`
// writes or a kept migration.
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
  DatabaseDiff,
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
  TableAlteration,
  TableIdentity,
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
  /** A finalize question, which only a recorded answer settles. */
  readonly question?: true;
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

/** The authored statements of one file of a branch migration. */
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
  /**
   * The regenerated statements that are removed for a kept statement: those a fill statement
   * overlaps, or the rest of the `migrate` group that a conversion replaces.
   */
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

export type ConversionKey = StructuralKey & { readonly kind: "convert" };

/**
 * Whether a regenerated file's decisions line, `json`, answers the type change of the converted
 * column `migrate`, so it holds no conversion to replace. Up names the column as before the
 * migration and down's statements may too, so both names of a renamed one match.
 */
export const answersMigrate = (json: string | undefined, key: ConversionKey) => {
  const answers = lineEntries(json).flatMap((answer) => ("table" in answer ? [answer] : []));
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

/** The column or object that an alteration of the table `name` changes, besides `column`'s type. */
const alteredBesides = (item: TableAlteration, name: string, column: string) => {
  switch (item._tag) {
    case "ColumnAdded":
    case "ColumnRemoved": {
      return `${name}.${item.column.name}`;
    }
    case "ColumnChanged":
    case "ColumnRenamed": {
      const typeOnly =
        item._tag === "ColumnChanged" &&
        item.after.name === column &&
        item.fields.every((field) => field === "dataType");
      return typeOnly ? undefined : `${name}.${item.after.name}`;
    }
    case "IndexAdded":
    case "IndexRemoved": {
      return item.index.name;
    }
    case "IndexChanged": {
      return item.after.name;
    }
    case "TableConstraintsChanged": {
      return `a constraint of ${name}`;
    }
    default: {
      return name;
    }
  }
};

/**
 * What `diff` changes on the table of the conversion `key` besides the column's type (ADR 0050
 * encoding i (7)), as messages name it. Core does not know what a view reads, so any view counts.
 */
export const otherChange = ({ changes }: DatabaseDiff, { column, table }: ConversionKey) => {
  const name = tableLabel(table);
  const on = (other: TableIdentity | undefined) =>
    other !== undefined && tableLabel(other) === name;
  for (const change of changes) {
    switch (change._tag) {
      case "TableAdded":
      case "TableRemoved": {
        if (on(change.table)) {
          return name;
        }
        break;
      }
      case "TableChanged":
      case "TableRenamed": {
        if (on(change.before.identity) || on(change.after.identity)) {
          const found = change.changes
            .map((item) => alteredBesides(item, name, column))
            .find((item) => item !== undefined);
          if (found !== undefined || change._tag === "TableRenamed") {
            return found ?? name;
          }
        }
        break;
      }
      case "ViewAdded":
      case "ViewRemoved": {
        return tableLabel(change.view.identity);
      }
      case "ViewChanged": {
        return tableLabel(change.after.identity);
      }
      case "VirtualTableAdded":
      case "VirtualTableRemoved": {
        return tableLabel(change.virtualTable.identity);
      }
      case "VirtualTableChanged":
      case "VirtualTableRenamed": {
        return tableLabel(change.after.identity);
      }
      case "TriggerAdded":
      case "TriggerRemoved": {
        if (on(change.trigger.target)) {
          return change.trigger.name;
        }
        break;
      }
      case "TriggerChanged": {
        if (on(change.after.target)) {
          return change.after.name;
        }
        break;
      }
      case "SequenceAdded":
      case "SequenceRemoved": {
        if (on(change.sequence.owner?.table)) {
          return tableLabel(change.sequence.identity);
        }
        break;
      }
      case "SequenceChanged":
      case "SequenceRenamed": {
        if (on(change.before.owner?.table) || on(change.after.owner?.table)) {
          return tableLabel(change.after.identity);
        }
        break;
      }
      case "CommentChanged": {
        const { target } = change;
        if (target.kind === "trigger" && on(target.target)) {
          return target.name;
        }
        if ("table" in target && on(target.table)) {
          return target.kind === "column" ? `${name}.${target.column}` : name;
        }
        if (target.kind === "table" && on(target.identity)) {
          return name;
        }
        break;
      }
    }
  }
  return undefined;
};

// The placeholder line of ADR 0050 encoding a.
const fillPoint = "-- Fill: write the data step here.";

/** Whether `sql` holds a statement at `index`; a failed removal of it says so. */
const withoutStatement = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  sql: string,
  statement: number,
) =>
  Effect.gen(function* () {
    const shorter = yield* Effect.result(
      dialect.editStatements!(sql, [{ action: "skip", statement }]),
    );
    if (Result.isSuccess(shorter)) {
      return shorter.success;
    }
    const error: Error = shorter.failure;
    if (error instanceof StatementEditError && error.reason === "OutOfRange") {
      return undefined;
    }
    return yield* Effect.fail(shorter.failure);
  });

/** How many statements of the regenerated file `sql` come before its fill point. */
export const statementsBeforeFill = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  sql: string,
) =>
  Effect.gen(function* () {
    const lines = sql.split("\n");
    const before = lines.slice(0, lines.indexOf(fillPoint)).join("\n");
    let count = 0;
    while ((yield* withoutStatement(dialect, before, count)) !== undefined) {
      count++;
    }
    return count;
  });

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
    ...(question === undefined ? [] : [{ key: question, question: true as const, text: question }]),
  ];
};

/**
 * The data statements of a pair replayed over `chain`, from `before` to `after`, with the findings
 * of `checkDataFlows` and the finalize questions for each; `refusals` are all of `checkDataFlows`,
 * those about no statement included.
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
    const down = pair.down && Result.getOrUndefined(parseDown(pair.down.sql));
    const checked = checkPairFlows(flows, {
      ...schemas,
      dialect,
      down: pair.down !== undefined,
      downAnswers: lineEntries(
        down && "sql" in down && down.decisions ? down.decisions : undefined,
      ),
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
    const refusals = checked.flatMap(({ file, found }) =>
      found.refusals.map((refusal) => ({ ...refusal, file })),
    );
    return { down: of("down"), flows, refusals, up: of("up") };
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
      const shorter = yield* withoutStatement(dialect, sql, statement);
      if (shorter === undefined) {
        break;
      }
      sql = shorter;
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

/** A carried data statement in the rebased pair. */
type Analyzed =
  /** It replays there: `print` is the statement's, as that pair holds it. */
  | { readonly findings: readonly Finding[]; readonly print: string }
  /** It does not replay: `diagnostics` say why. */
  | { readonly diagnostics: readonly DiffDiagnostic[]; readonly findings: readonly Finding[] };

/**
 * The pair the statements are analyzed in, and what it is checked against: the regenerated one, its
 * fill points still empty, or with `kept` a branch migration that holds them in place.
 */
export interface Rebased {
  readonly after: DatabaseSchema;
  readonly before: DatabaseSchema;
  readonly chain: readonly ReplayFile[];
  /** Absent for the unavailable record, which holds no statement. */
  readonly down: ReplayFile | undefined;
  readonly kept?: true;
  readonly up: ReplayFile;
}

/**
 * Each carried data statement of `sides` but the `skipped` ones in the rebased pair, by
 * `statementId`. Undefined when the up file does not replay even without them: writing it reports
 * why. So does a regenerated down; a kept one that does not is the finding of its statements.
 */
export const analyzeCarried = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  sides: readonly CarriedSide[],
  { after, before, chain, down, kept, up }: Rebased,
  placement: Placement,
  skipped: ReadonlySet<string>,
) =>
  Effect.gen(function* () {
    const externals = dialect.supportsExternals ? after.externals : undefined;
    const analyzed = new Map<string, Analyzed>();

    /** One file's carried statements, each tried alone, and the file holding those that replay. */
    const fill = (file: StatementFile, target: ReplayFile, parent: readonly ReplayFile[]) =>
      Effect.gen(function* () {
        // A structural statement is regenerated only in place of its step.
        const placed = (id: string, structural: StructuralKey | undefined) =>
          kept === true || !structural || placement.inPlace.has(id);
        /** The kept file without the data statements that are not `included`. */
        const keeping = (included: (id: string) => boolean) => {
          const side = sides.find((item) => item.file === file);
          const removed = (side?.statements ?? []).flatMap(({ data, index, key }) => {
            const id = statementId(side!, key);
            return data && (skipped.has(id) || !included(id))
              ? [{ action: "skip" as const, statement: index }]
              : [];
          });
          return removed.length
            ? dialect.editStatements!(side!.source, removed)
            : Effect.succeed(side?.source ?? target.sql);
        };
        const carry = (included: (id: string) => boolean) =>
          Effect.map(
            kept
              ? keeping(included)
              : carryInto(
                  dialect,
                  target.sql,
                  carriedFile(
                    sides,
                    file,
                    placement,
                    (id, { data, structural }) => placed(id, structural) && (!data || included(id)),
                  ),
                ),
            (sql) => ({ path: target.path, sql }),
          );
        /** The data statements of the file that are analyzed, in order. */
        const analyzable = carriedOrder(sides, file).flatMap((side) =>
          side.statements.flatMap(({ data, key, structural }) => {
            const id = statementId(side, key);
            return data && !skipped.has(id) && placed(id, structural) ? [id] : [];
          }),
        );
        const unreplayable = (id: string, error: SchemaDiffError) => {
          analyzed.set(id, {
            diagnostics: error.diagnostics,
            findings: error.diagnostics.map((item) => diagnosticFinding(item, item.message)),
          });
        };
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
        const replaying = new Map<string, string>();
        if (Result.isFailure(base.result)) {
          const error: Error = base.result.failure;
          if (!(kept && file === "down" && error instanceof SchemaDiffError)) {
            return undefined;
          }
          // A retarget answers a failure of the statement itself, which this is not.
          for (const id of analyzable) {
            analyzed.set(id, {
              diagnostics: [],
              findings: error.diagnostics.map((item) => diagnosticFinding(item, item.message)),
            });
          }
          return { bare, joint: undefined, replaying };
        }
        for (const id of analyzable) {
          const probe = yield* replay(yield* carry((other) => other === id));
          if (Result.isFailure(probe.result)) {
            const error: Error = probe.result.failure;
            if (!(error instanceof SchemaDiffError)) {
              return yield* Effect.fail(error);
            }
            unreplayable(id, error);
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
          // A statement the file already holds prints as that one does: the one it replaces, when
          // carried in place.
          const replaced = base.uses.find(
            ({ statement }) => statement === placement.inPlace.get(id),
          );
          replaying.set(id, (added ?? replaced ?? probe.uses[0]!).print);
        }
        const joint = yield* carry((id) => replaying.has(id));
        return { bare, joint, replaying };
      });

    const filledUp = yield* fill("up", up, chain);
    if (!filledUp?.joint) {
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
        const now = yield* statementAt(dialect, parent, filled!.joint!, match!, externals);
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
