import { Data, Effect } from "effect";

import type { HarmlessWrites } from "./data-checks.ts";
import { sameTable } from "./data-flow.ts";
import type { DataStatementUse, TypeChange } from "./dialect.ts";
import { sha256Hex } from "./migration-checksum.ts";
import { schemaValueEqual } from "./model.ts";
import type { DatabaseColumn, DatabaseSchema, DatabaseTable, TableIdentity } from "./model.ts";

/** A data statement and the schema just before it runs. */
export interface StatementAt {
  readonly schema: DatabaseSchema;
  readonly use: Pick<DataStatementUse, "reads" | "writes">;
}

/** An unresolved set touches every column. */
const touches = (
  { reads, writes }: StatementAt["use"],
  table: DatabaseTable,
  column: DatabaseColumn,
) =>
  [reads, writes].some(
    (set) =>
      set === "every table" ||
      set.columns.some(
        (ref) =>
          sameTable(ref.table, table.identity) &&
          (ref.column === column.key || ref.column === column.name),
      ),
  );

/**
 * The columns that one statement reads or writes in two places and whose type differs between them
 * (ADR 0050 encoding e, "Retyped columns"). Columns are matched by table identity and name; one that
 * only one side has is left to the name findings.
 */
export const retypedColumns = (original: StatementAt, current: StatementAt): TypeChange[] =>
  current.schema.tables.flatMap((table) => {
    const previous = original.schema.tables.find((item) =>
      sameTable(item.identity, table.identity),
    );
    return table.columns.flatMap((column) => {
      const old = previous?.columns.find((item) => item.key === column.key);
      return old &&
        !schemaValueEqual(old.dataType, column.dataType) &&
        touches(original.use, previous!, old) &&
        touches(current.use, table, column)
        ? [
            {
              after: { column, schema: current.schema, table },
              before: { column: old, schema: original.schema, table: previous! },
            },
          ]
        : [];
    });
  });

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

export interface StatementQuestionInput {
  readonly file: StatementFile;
  /** From `checkDataFlows`; without it every overwrite asks. */
  readonly harmlessWrites?: readonly HarmlessWrites[];
  /** What `checkDataFlows` found risky, matched to a use by its statement. */
  readonly risks?: readonly { readonly statement: number; readonly text: string }[];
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
 * the risky ones become questions, in file order. A risk naming none of `uses` is ignored here;
 * `prepareStatementDecisions` refuses it.
 */
export function statementQuestions(input: StatementQuestionInput): StatementDecision[] {
  const { file, harmlessWrites = [], risks = [], uses } = input;
  const keys = dataStatementKeys(uses);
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
    } else if (target) {
      const harmless = harmlessWrites.find((item) => item.statement === use.statement)?.columns;
      if (harmless !== "every column") {
        if (use.overwrites === "every column") {
          question = `${head} replaces existing rows of \`${qualified(target)}\` ${where}`;
        } else {
          const risky = use.overwrites.filter((column) => !harmless?.includes(column));
          if (risky.length) {
            question = `${head} overwrites ${list(risky.map((column) => `${qualified(target)}.${column}`))} ${where}`;
          }
        }
      }
    }
    // A part of a `WITH` asks for itself, whatever the statement's harmless writes (sound before exact).
    const partQuestions = (use.parts ?? []).flatMap((part) => {
      const name = part.target ? qualified(part.target) : "?";
      if (part.kind === "delete" || part.kind === "truncate") {
        return [`deletes rows of \`${name}\``];
      }
      if (part.overwrites === "every column") {
        return [`replaces existing rows of \`${name}\``];
      }
      return part.overwrites.length
        ? [`overwrites ${list(part.overwrites.map((column) => `${name}.${column}`))}`]
        : [];
    });
    if (partQuestions.length) {
      const texts = partQuestions.join("; ");
      question = question === undefined ? `${head} ${texts}` : `${question}; it also ${texts}`;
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
  });
  return result;
}

const compareDecisions = (a: StatementDecision, b: StatementDecision) =>
  a.file === b.file ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) : a.file < b.file ? -1 : 1;

/**
 * The finalize document for the given files: pending questions sorted by file then key. Fails when
 * a risk names a statement that is not one of its file's data statements, a caller bug.
 */
export function prepareStatementDecisions(
  files: readonly StatementQuestionInput[],
): Effect.Effect<StatementDecisions, StatementDecisionError> {
  const pending: StatementDecisions = {
    decisions: files.flatMap(statementQuestions).sort(compareDecisions),
    version: 1,
  };
  for (const { file, risks = [], uses } of files) {
    const unmatched = risks.find((risk) => !uses.some((use) => use.statement === risk.statement));
    if (unmatched) {
      return Effect.fail(
        new StatementDecisionError({
          message: `A risk names statement ${unmatched.statement + 1} of draft.${file}.sql, which is not one of its data statements`,
          pending,
        }),
      );
    }
  }
  return Effect.succeed(pending);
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
