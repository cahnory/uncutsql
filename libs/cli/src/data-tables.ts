import { Effect } from "effect";

import { classifyFlows, diffStructures, invertRenameDecisions, tableKey } from "@uncutsql/core";
import type {
  DatabaseSchema,
  DataStatementSet,
  DataStatementUse,
  Dialect,
  MigrationDecision,
  StatementFlow,
  TableIdentity,
} from "@uncutsql/core";

import { ApplicationError, parseDocuments, replayDocuments } from "./chain.ts";
import type { ReplayFile } from "./chain.ts";
import { lineEntries, upDecisionsJson } from "./migration-pair.ts";

/** ADR 0045 Decision 7: the interim disjoint-tables rule, computed from name resolution alone. */

/** A data statement use with its file and 0-based statement. */
export interface LocatedUse {
  readonly path: string;
  readonly statement: number;
  readonly use: DataStatementUse;
}

/** Tables by key, with their names for messages; `unresolved` lists `file: statement N`. */
interface TableSet {
  readonly tables: ReadonlyMap<string, string>;
  /** Not empty: the set is "every table". */
  readonly unresolved: readonly string[];
}

const dataKinds: ReadonlySet<string> = new Set(["delete", "insert", "truncate", "update"]);

/** Decision 7.4: any `INSERT`, `UPDATE`, `DELETE` or `TRUNCATE`, generated ones included. */
export const holdsDataStatements = (uses: readonly LocatedUse[]) =>
  uses.some(({ use }) => dataKinds.has(use.kind));

/** The data statements (not queries or locks), as `file: statement N`. */
export const describeDataStatements = (uses: readonly LocatedUse[]) =>
  uses
    .filter(({ use }) => dataKinds.has(use.kind))
    .map(({ path, statement }) => `${path}: statement ${statement + 1}`);

export const tableLabel = (table: TableIdentity) =>
  [table.catalog, table.schema, table.name].filter((part) => part !== undefined).join(".");

const addTable = (tables: Map<string, string>, table: TableIdentity) => {
  tables.set(tableKey(table), tableLabel(table));
};

const addSet = (
  tables: Map<string, string>,
  unresolved: string[],
  set: DataStatementSet,
  located: LocatedUse,
) => {
  if (set === "every table") {
    const text = `${located.path}: statement ${located.statement + 1}`;
    if (!unresolved.includes(text)) {
      unresolved.push(text);
    }
    return;
  }
  for (const table of set.tables) {
    addTable(tables, table);
  }
};

/**
 * Decision 7.3: the union of the read and write tables of `uses`; "every table" (a nonempty
 * `unresolved`) if any use is unresolved.
 */
export const dataTables = (uses: readonly LocatedUse[]): TableSet => {
  const tables = new Map<string, string>();
  const unresolved: string[] = [];
  for (const located of uses) {
    addSet(tables, unresolved, located.use.reads, located);
    addSet(tables, unresolved, located.use.writes, located);
  }
  return { tables, unresolved };
};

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
    typeChange,
  }: Omit<Parameters<typeof classifyFlows>[0], "decisions" | "flows"> & {
    readonly decisions: readonly MigrationDecision[];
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
      decisions: invertRenameDecisions(decisions),
      flows: flows.down,
      typeChange,
    }),
    up: authored({ after, before, decisions, flows: flows.up, typeChange }),
  };
};

/**
 * Decision 7: the tables the migrations `files[fork:]` touched: those whose structure differs
 * between the replay of `files[:fork]` (the empty schema when `fork` is 0) and of all `files`
 * (created, dropped, altered, both names of a rename), plus their data tables.
 */
export const rangeTouchedTables = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  files: readonly ReplayFile[],
  fork: number,
  externals: DatabaseSchema["externals"],
) =>
  Effect.gen(function* () {
    const wrap = (error: Error) => new ApplicationError({ message: error.message });
    const all = yield* collectDataUses(dialect, files, externals, {
      from: fork,
    });
    const start: DatabaseSchema =
      fork > 0
        ? (yield* collectDataUses(dialect, files.slice(0, fork), externals)).schema!
        : (dialect.emptyDatabaseSchema ?? { tables: [] });
    const diff = yield* diffStructures(dialect, start, all.schema!).pipe(Effect.mapError(wrap));
    const set = dataTables(all.uses);
    const tables = new Map(set.tables);
    for (const change of diff.changes) {
      switch (change._tag) {
        case "TableAdded":
        case "TableRemoved":
        case "TableChanged":
          addTable(tables, change.table);
          break;
        case "TableRenamed":
          addTable(tables, change.before.identity);
          addTable(tables, change.after.identity);
          break;
        default:
      }
    }
    return { tables, unresolved: set.unresolved } satisfies TableSet;
  });

/**
 * Why `own` (the data tables of a migration) cannot be carried over `touched` (what the other
 * side changed), or undefined when they are disjoint. Unresolved on either side stops.
 */
export const dataConflict = (own: TableSet, touched: TableSet) => {
  const shared = [...own.tables].flatMap(([key, label]) =>
    touched.tables.has(key) ? [label] : [],
  );
  const unresolved = [...own.unresolved, ...touched.unresolved];
  if (shared.length === 0 && unresolved.length === 0) {
    return undefined;
  }
  return [
    ...(shared.length ? [`shared tables: ${shared.join(", ")}`] : []),
    ...(unresolved.length
      ? [`unresolved statements (count as every table): ${unresolved.join("; ")}`]
      : []),
  ].join("; ");
};
