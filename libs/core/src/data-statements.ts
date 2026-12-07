import { Data, Effect } from "effect";

import type { DataStatementUse } from "./dialect.ts";
import { sha256Hex } from "./migration-checksum.ts";
import { tableKey } from "./model.ts";
import type { DatabaseSchema, TableIdentity } from "./model.ts";

/**
 * The statement keys of the data statements of one file, in file order (ADR 0046 Decision 3):
 * `<sha256 hex of the print>.<occurrence>`, the occurrence counted from 1 among equal prints.
 * The file (`up` or `down`) is recorded next to the key by the caller.
 */
export function dataStatementKeys(uses: readonly Pick<DataStatementUse, "print">[]): string[] {
  const seen = new Map<string, number>();
  return uses.map(({ print }) => {
    const hash = sha256Hex(print);
    const occurrence = (seen.get(hash) ?? 0) + 1;
    seen.set(hash, occurrence);
    return `${hash}.${occurrence}`;
  });
}

export type StatementFile = "down" | "up";

/** The only answer to a finalize question (ADR 0046 Decision 4.3). */
export interface StatementResolution {
  readonly action: "accept";
}

/** One finalize question; `resolution` is absent while pending (ADR 0045 Decision 5). */
export interface StatementDecision {
  readonly file: StatementFile;
  readonly key: string;
  readonly question: string;
  readonly resolution?: StatementResolution;
}

/** The finalize decision document. `kind` is added by the CLI file layer, not here. */
export interface StatementDecisions {
  readonly decisions: readonly StatementDecision[];
  readonly version: 1;
}

/** One answer on a decisions line: `statements: [{ key, resolution }]` sorted by key. */
export interface StatementRecord {
  readonly key: string;
  readonly resolution: StatementResolution;
}

/** The `rename` answers of a file's decisions line; other answers are ignored. */
export interface StatementRenameAnswer {
  readonly column?: string;
  readonly resolution: { readonly action: string; readonly target?: string };
  readonly table: TableIdentity;
}

export interface StatementQuestionInput {
  readonly file: StatementFile;
  /** The `rename` answers (and any others) of the file's decisions line. */
  readonly renames?: readonly StatementRenameAnswer[];
  /** What `checkDataFlows` found risky, matched to a use by its statement. */
  readonly risks?: readonly { readonly statement: number; readonly text: string }[];
  /** The schema before the file: the parent for `up`, the post-up schema for `down`. */
  readonly schema: DatabaseSchema;
  /** The file's data statements, in order. */
  readonly uses: readonly DataStatementUse[];
}

export class StatementDecisionError extends Data.TaggedError("StatementDecisionError")<{
  readonly message: string;
  readonly pending: StatementDecisions;
}> {}

const qualified = (table: TableIdentity) =>
  [table.catalog, table.schema, table.name].filter((part) => part !== undefined).join(".");

const abbreviate = (print: string) => {
  const flat = print.replace(/\s+/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat;
};

const list = (items: readonly string[]) => items.map((item) => `\`${item}\``).join(", ");

/**
 * The finalize questions of one file (ADR 0046 Decision 4). Every data statement gets a key; only
 * the risky ones become questions, in file order.
 */
export function statementQuestions(input: StatementQuestionInput): StatementDecision[] {
  const { file, renames = [], risks = [], schema, uses } = input;
  const keys = dataStatementKeys(uses);
  const unmatched = risks.find((risk) => !uses.some((use) => use.statement === risk.statement));
  if (unmatched) {
    throw new Error(
      `A risk names statement ${unmatched.statement + 1} of draft.${file}.sql, which is not one of its data statements`,
    );
  }
  const tableRenames = new Map<string, TableIdentity>();
  for (const answer of renames) {
    if (answer.column === undefined && answer.resolution.action === "rename") {
      tableRenames.set(tableKey(answer.table), {
        ...answer.table,
        name: String(answer.resolution.target),
      });
    }
  }
  const renamedTables = new Set([...tableRenames.values()].map(tableKey));
  const renamedColumns = new Set<string>();
  for (const answer of renames) {
    if (answer.column !== undefined && answer.resolution.action === "rename") {
      const table = tableRenames.get(tableKey(answer.table)) ?? answer.table;
      renamedColumns.add(`${tableKey(table)}\0${answer.resolution.target}`);
    }
  }
  const parent = new Map(schema.tables.map((table) => [tableKey(table.identity), table]));
  const inParent = (table: TableIdentity, column: string) =>
    parent
      .get(tableKey(table))
      ?.columns.some((item) => item.key === column || item.name === column) ?? false;
  const created = (table: TableIdentity, column: string) =>
    !inParent(table, column) &&
    !renamedTables.has(tableKey(table)) &&
    !renamedColumns.has(`${tableKey(table)}\0${column}`);

  let everything = false;
  const tablesWithContent = new Set<string>();
  const columnsWithContent = new Set<string>();
  const holdsContent = (table: TableIdentity, column: string) =>
    everything ||
    tablesWithContent.has(tableKey(table)) ||
    columnsWithContent.has(`${tableKey(table)}\0${column}`);

  const result: StatementDecision[] = [];
  uses.forEach((use, index) => {
    const where =
      use.condition === undefined ? "on every row" : `on every row matching ${use.condition}`;
    const head = `statement ${use.statement + 1} of draft.${file}.sql (\`${abbreviate(use.print)}\`)`;
    const target = use.target;
    let question: string | undefined;
    if (use.writes === "every table" || (use.overwrites === "every column" && !target)) {
      question = `${head} could not be resolved and may write or delete anything`;
    } else if (use.kind === "delete" || use.kind === "truncate") {
      question = `${head} deletes rows of \`${target ? qualified(target) : "?"}\` ${where}`;
    } else if (target && use.overwrites === "every column") {
      const asks =
        parent.has(tableKey(target)) || renamedTables.has(tableKey(target))
          ? true
          : tablesWithContent.has(tableKey(target)) || everything;
      if (asks) {
        question = `${head} replaces existing rows of \`${qualified(target)}\` ${where}`;
      }
    } else if (target && use.overwrites !== "every column" && use.overwrites.length) {
      const risky = use.overwrites.filter(
        (column) => !created(target, column) || holdsContent(target, column),
      );
      if (risky.length) {
        question = `${head} overwrites ${list(risky.map((column) => `${qualified(target)}.${column}`))} ${where}`;
      }
    }
    const key = keys[index]!;
    const found = risks.filter((risk) => risk.statement === use.statement);
    if (found.length) {
      const texts = [...new Set(found.map((risk) => risk.text))].join("; ");
      question = question === undefined ? `${head} ${texts}` : `${question}; it also ${texts}`;
    }
    if (question !== undefined) {
      result.push({ file, key, question });
    }
    // Content written by this statement, for the statements after it.
    if (use.writes === "every table") {
      everything = true;
    } else if (target) {
      if (use.kind === "insert" || use.overwrites === "every column") {
        tablesWithContent.add(tableKey(target));
      } else {
        for (const column of use.overwrites) {
          columnsWithContent.add(`${tableKey(target)}\0${column}`);
        }
      }
    }
  });
  return result;
}

const compareDecisions = (a: StatementDecision, b: StatementDecision) =>
  a.file === b.file ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) : a.file < b.file ? -1 : 1;

/** The finalize document for the given files: pending questions sorted by file then key. */
export function prepareStatementDecisions(
  files: readonly StatementQuestionInput[],
): StatementDecisions {
  return {
    decisions: files.flatMap(statementQuestions).sort(compareDecisions),
    version: 1,
  };
}

const isAccept = (value: unknown): value is StatementResolution =>
  typeof value === "object" &&
  value !== null &&
  (value as { action?: unknown }).action === "accept";

const entries = (supplied: unknown): readonly unknown[] | undefined => {
  const list =
    typeof supplied === "object" && supplied !== null
      ? (supplied as { decisions?: unknown }).decisions
      : undefined;
  return Array.isArray(list) ? list : undefined;
};

const entryKey = (entry: unknown) => {
  const { file, key } = (entry ?? {}) as { file?: unknown; key?: unknown };
  return (file === "up" || file === "down") && typeof key === "string"
    ? `${file}\0${key}`
    : undefined;
};

/** Keep the answers whose (file, key) still exist; questions take the fresh wording. */
export function mergeStatementDecisions(
  fresh: StatementDecisions,
  previous: unknown,
): StatementDecisions {
  const answers = new Map<string, StatementResolution>();
  for (const entry of entries(previous) ?? []) {
    const id = entryKey(entry);
    const resolution = (entry as { resolution?: unknown }).resolution;
    if (id !== undefined && isAccept(resolution)) {
      answers.set(id, { action: "accept" });
    }
  }
  return {
    decisions: fresh.decisions.map((item) => {
      const resolution = answers.get(`${item.file}\0${item.key}`);
      return resolution ? { ...item, resolution } : item;
    }),
    version: 1,
  };
}

/**
 * Validate supplied answers against the current questions. Unknown, duplicate, malformed or
 * pending answers fail with the list; success returns the records of each file's decisions line.
 */
export function resolveStatementDecisions(
  fresh: StatementDecisions,
  supplied: unknown,
): Effect.Effect<Record<StatementFile, readonly StatementRecord[]>, StatementDecisionError> {
  const fail = (message: string) =>
    Effect.fail(new StatementDecisionError({ message, pending: fresh }));
  const list = entries(supplied);
  if (!list) {
    return fail("The finalize decisions need a `decisions` list.");
  }
  const expected = new Set(fresh.decisions.map((item) => `${item.file}\0${item.key}`));
  const answered = new Set<string>();
  const problems: string[] = [];
  for (const entry of list) {
    const id = entryKey(entry);
    if (id === undefined) {
      problems.push("an entry without a valid `file` and `key`");
    } else if (!expected.has(id) || answered.has(id)) {
      problems.push(`unknown or duplicate decision ${id.replace("\0", " ")}`);
    } else if (isAccept((entry as { resolution?: unknown }).resolution)) {
      answered.add(id);
    } else {
      problems.push(`decision ${id.replace("\0", " ")} has no valid answer`);
    }
  }
  for (const item of fresh.decisions) {
    if (!answered.has(`${item.file}\0${item.key}`)) {
      problems.push(`pending: ${item.question}`);
    }
  }
  if (problems.length) {
    return fail(`Finalize decisions are not resolved: ${problems.join("; ")}.`);
  }
  const resolved = fresh.decisions.map((item) => ({
    ...item,
    resolution: { action: "accept" } as const,
  }));
  return Effect.succeed({
    down: statementDecisionsRecord(resolved, "down"),
    up: statementDecisionsRecord(resolved, "up"),
  });
}

/** The `statements` of a decisions line: answered entries of one file, sorted by key. */
export function statementDecisionsRecord(
  decisions: readonly StatementDecision[],
  file: StatementFile,
): StatementRecord[] {
  return decisions
    .filter((item) => item.file === file && item.resolution)
    .map((item) => ({ key: item.key, resolution: item.resolution! }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
