import { Effect } from "effect";

import { classifyFlows, invertRenameDecisions } from "@uncutsql/core";
import type {
  DatabaseSchema,
  DataStatementUse,
  Dialect,
  MigrationDecision,
  StatementFlow,
  TableIdentity,
} from "@uncutsql/core";

import { ApplicationError, parseDocuments, replayDocuments } from "./chain.ts";
import type { ReplayFile } from "./chain.ts";
import { lineEntries, upDecisionsJson } from "./migration-pair.ts";

/** A data statement use with its file and 0-based statement. */
export interface LocatedUse {
  readonly path: string;
  readonly statement: number;
  readonly use: DataStatementUse;
}

const dataKinds: ReadonlySet<string> = new Set(["delete", "insert", "truncate", "update"]);

/** The statement itself or one of its `WITH` parts writes. */
const writesData = (use: DataStatementUse) =>
  dataKinds.has(use.kind) || (use.parts?.length ?? 0) > 0;

/** Any `INSERT`, `UPDATE`, `DELETE` or `TRUNCATE`, also in a `WITH`, generated ones included. */
export const holdsDataStatements = (uses: readonly LocatedUse[]) =>
  uses.some(({ use }) => writesData(use));

/** The data statements (not queries or locks), as `file: statement N`. */
export const describeDataStatements = (uses: readonly LocatedUse[]) =>
  uses
    .filter(({ use }) => writesData(use))
    .map(({ path, statement }) => `${path}: statement ${statement + 1}`);

export const tableLabel = (table: TableIdentity) =>
  [table.catalog, table.schema, table.name].filter((part) => part !== undefined).join(".");

/**
 * Parses each file on its own: `parts[i]` comes from `files[indices[i]]`. Strict, the first file
 * that does not parse fails; tolerant, it is left out and listed in `unparsed`.
 */
const parseForUses = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  files: readonly ReplayFile[],
  tolerant: boolean,
) =>
  Effect.gen(function* () {
    const parts: Ast[] = [];
    const indices: number[] = [];
    const unparsed: string[] = [];
    for (const [index, file] of files.entries()) {
      const parsed = yield* parseDocuments(dialect, [file], !tolerant);
      if (parsed.unparsed === undefined) {
        parts.push(...parsed.parts);
        indices.push(index);
      } else {
        unparsed.push(file.path);
      }
    }
    return { indices, parts, unparsed };
  });

/** Replays `files`, telling the uses of the documents from index `from` on. */
export const collectDataUses = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  files: readonly ReplayFile[],
  externals: DatabaseSchema["externals"],
  options: {
    readonly from?: number;
    /**
     * Instead of failing, a file that does not parse is left out of the replay and a replay that
     * fails ends the collection.
     */
    readonly tolerant?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const { indices, parts, unparsed } = yield* parseForUses(
      dialect,
      files,
      options.tolerant === true,
    );
    const uses: LocatedUse[] = [];
    const replay = replayDocuments(dialect, parts, externals, undefined, (use) => {
      const index = indices[use.document ?? 0]!;
      if (index >= (options.from ?? 0)) {
        uses.push({
          path: files[index]!.path,
          statement: use.statement,
          use,
        });
      }
    });
    if (parts.length === 0) {
      return { schema: undefined, unparsed, uses };
    }
    if (options.tolerant === true) {
      const result = yield* Effect.result(replay);
      return {
        schema: result._tag === "Success" ? result.success : undefined,
        unparsed,
        uses,
      };
    }
    const schema = yield* replay.pipe(
      Effect.mapError((error) =>
        error instanceof ApplicationError
          ? error
          : new ApplicationError({
              message: `${files[0]!.path}: ${error.message}`,
            }),
      ),
    );
    return { schema, unparsed, uses };
  });

/**
 * The data flows of `files` replayed in order (ADR 0048 Decision 3). Undefined when the dialect
 * has no `toDataFlow`.
 */
export const collectFlows = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  files: readonly ReplayFile[],
  externals: DatabaseSchema["externals"],
) =>
  Effect.gen(function* () {
    if (!dialect.toDataFlow) {
      return undefined;
    }
    if (files.length === 0) {
      return [];
    }
    const { parts } = yield* parseDocuments(dialect, files, true);
    return yield* partFlows(dialect, parts, externals);
  });

const partFlows = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  parts: readonly Ast[],
  externals: DatabaseSchema["externals"],
) =>
  Effect.gen(function* () {
    if (parts.length > 1 && !dialect.combineSchemas) {
      return yield* Effect.fail(
        new ApplicationError({
          message: `Dialect ${dialect.name} does not support multipart schemas`,
        }),
      );
    }
    return yield* dialect.toDataFlow!(
      parts.length > 1 ? dialect.combineSchemas!([...parts]) : parts[0]!,
      externals && { externals },
    );
  });

/**
 * ADR 0046 Decision 7: the files of an adopted range whose data effects the user has to confirm.
 * With `toDataFlow`, those with a data flow or conversion classified authored; without it, those
 * holding any data statement.
 */
export const filesToConfirm = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  files: readonly ReplayFile[],
  externals: DatabaseSchema["externals"],
) =>
  Effect.gen(function* () {
    if (!dialect.toDataFlow) {
      const { uses } = yield* collectDataUses(dialect, files, externals);
      return files.filter((file) =>
        holdsDataStatements(uses.filter((use) => use.path === file.path)),
      );
    }
    if (files.length === 0) {
      return [];
    }
    const { parts } = yield* parseDocuments(dialect, files, true);
    const flows = yield* partFlows(dialect, parts, externals);
    const schemaThrough = (count: number) =>
      count === 0
        ? Effect.succeed<DatabaseSchema>(dialect.emptyDatabaseSchema ?? { tables: [] })
        : replayDocuments(dialect, parts.slice(0, count), externals);
    const found: ReplayFile[] = [];
    for (const [index, file] of files.entries()) {
      const own = flows.filter((flow) => (flow.document ?? 0) === index);
      // Nothing else is classified, so the schemas are not needed.
      const classified = own.some(
        (flow) =>
          flow._tag === "DataFlow" || flow.steps.some((step) => step._tag === "ColumnConverted"),
      );
      if (!classified) {
        continue;
      }
      const classes = classifyFlows({
        after: yield* schemaThrough(index + 1),
        before: yield* schemaThrough(index),
        // The line of a finalized migration holds its resolved decisions.
        decisions: lineEntries(upDecisionsJson(file.sql)) as unknown as MigrationDecision[],
        flows: own,
        typeChange: dialect.typeChange,
      });
      if (classes.some((item) => item.class === "authored")) {
        found.push(file);
      }
    }
    return found;
  }).pipe(
    Effect.mapError((error) =>
      error instanceof ApplicationError
        ? error
        : new ApplicationError({ message: `${files[0]!.path}: ${error.message}` }),
    ),
  );

/** What `collectPairFlows` gives. */
export type PairFlows =
  | Readonly<Record<"chain" | "down" | "up", readonly StatementFlow[]>>
  | undefined;

/**
 * The data flows of a pair, replayed over `chain`, whose own flows are returned as `chain`.
 * `down` is omitted when it is the unavailable record. Undefined when the dialect has no
 * `toDataFlow`.
 */
export const collectPairFlows = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  chain: readonly ReplayFile[],
  pair: { readonly down?: ReplayFile | undefined; readonly up: ReplayFile },
  externals: DatabaseSchema["externals"],
) =>
  Effect.gen(function* () {
    const files = [...chain, pair.up, ...(pair.down ? [pair.down] : [])];
    const flows = yield* collectFlows(dialect, files, externals);
    if (!flows) {
      return undefined;
    }
    const of = (document: number): readonly StatementFlow[] =>
      flows.filter((flow) => (flow.document ?? 0) === document);
    return {
      chain: flows.filter((flow) => (flow.document ?? 0) < chain.length),
      down: pair.down ? of(chain.length + 1) : [],
      up: of(chain.length),
    };
  });

/**
 * The 0-based statements of each file of a pair whose data flows are not plumbing (ADR 0048
 * Decision 6), in order. Up is read from `before` to `after` with its decisions, down back with its
 * renames inverted.
 */
export const authoredPairStatements = (
  flows: { readonly down: readonly StatementFlow[]; readonly up: readonly StatementFlow[] },
  {
    after,
    before,
    decisions,
    downAnswers = [],
    typeChange,
  }: Omit<Parameters<typeof classifyFlows>[0], "decisions" | "flows"> & {
    readonly decisions: readonly MigrationDecision[];
    /** The entries of down's own line. */
    readonly downAnswers?: readonly { readonly resolution: { readonly action?: string } }[];
  },
) => {
  const authored = (input: Parameters<typeof classifyFlows>[0]) => [
    ...new Set(
      classifyFlows(input).flatMap((item) => (item.class === "authored" ? [item.statement] : [])),
    ),
  ];
  return {
    down: authored({
      after: before,
      before: after,
      // Down may rebuild a virtual table that up did not: its own line says so (ADR 0077, SQV-07 F).
      decisions: [
        ...invertRenameDecisions(decisions),
        ...(downAnswers.filter(
          ({ resolution }) => resolution.action === "copy" || resolution.action === "rebuild",
        ) as unknown as MigrationDecision[]),
      ],
      flows: flows.down,
      typeChange,
    }),
    up: authored({ after, before, decisions, flows: flows.up, typeChange }),
  };
};
