/**
 * The interim structural loss check (ADR 0047 Decision 5): every destructive structural step of a
 * file is answered, guarded, or preceded by an assignment that reads the data. A presence check:
 * it does not prove the data was carried. Reads only data flows, never SQL text.
 */
import {
  columnsRead,
  findColumn,
  findTable,
  flowDiagnostic,
  generatedColumns,
  traceBack,
} from "./data-flow.ts";
import type { ColumnRef, StatementFlow, StructureStep } from "./data-flow.ts";
import type { MigrationDecision } from "./decisions.ts";
import type { DiffDiagnostic } from "./diff.ts";
import { tableKey } from "./model.ts";
import type { DatabaseColumn, DatabaseSchema, DatabaseTable, TableIdentity } from "./model.ts";

/** An entry of a decisions line: the resolved decisions of up, or what a down's line holds. */
export interface LossAnswer {
  readonly column?: string;
  readonly resolution: {
    readonly action?: string;
    readonly fallback?: unknown;
    readonly target?: string;
  };
  readonly table: TableIdentity;
}

export interface StructuralLossInput {
  /** Enum answers name no table and are ignored: a type drop is checked through its columns. */
  readonly answers: readonly (LossAnswer | MigrationDecision)[];
  /** The flows of the files before this one, in order: they say which columns are generated. */
  readonly before?: readonly StatementFlow[];
  /** The flows of one file, in order; undefined when the dialect derives none. */
  readonly flows: readonly StatementFlow[] | undefined;
  /** The schema the file starts from. */
  readonly schema: DatabaseSchema;
}

const sameTable = (a: TableIdentity, b: TableIdentity) => tableKey(a) === tableKey(b);

const label = (table: TableIdentity, column?: string) =>
  [table.catalog, table.schema, table.name, column].filter((part) => part !== undefined).join(".");

const columnKey = (table: DatabaseTable, column: DatabaseColumn) =>
  JSON.stringify([tableKey(table.identity), column.key]);

const namesColumn = (answer: LossAnswer, column: DatabaseColumn) =>
  answer.column === column.key || answer.column === column.name;

/** The answers about a starting table (no `column`) or one of its columns. */
const answersFor = (
  answers: readonly LossAnswer[],
  table: DatabaseTable,
  column?: DatabaseColumn,
) => {
  // A column question of a renamed table names it by either identity.
  const renamed = answers.flatMap((answer) =>
    answer.column === undefined &&
    answer.resolution.action === "rename" &&
    sameTable(answer.table, table.identity)
      ? [{ ...answer.table, name: answer.resolution.target! }]
      : [],
  );
  return answers.filter(
    (answer) =>
      (column ? namesColumn(answer, column) : answer.column === undefined) &&
      [table.identity, ...renamed].some((identity) => sameTable(answer.table, identity)),
  );
};

/** Accept loss, guard and rename. A down's line is not validated, so anything else is no answer. */
const acceptedActions: ReadonlySet<string> = new Set([
  "accept_failure",
  "accept_loss",
  "drop",
  "drop_if_empty",
  "guard",
  "rename",
]);

const accepts = ({ resolution }: LossAnswer) =>
  resolution.action === undefined
    ? resolution.fallback !== undefined
    : acceptedActions.has(resolution.action);

const answerText = (answers: readonly LossAnswer[]) =>
  answers.some((answer) => answer.resolution.action === "migrate")
    ? "answered migrate"
    : "no answer";

/** The findings of one file, in statement order. */
export const checkStructuralLoss = (input: StructuralLossInput): readonly DiffDiagnostic[] => {
  const answers = input.answers.filter((answer): answer is LossAnswer => "table" in answer);
  if (!input.flows) {
    return answers
      .filter((answer) => answer.resolution.action === "migrate")
      .map((answer) => ({
        code: "StructuralLossUnchecked",
        ...(answer.column === undefined ? {} : { column: answer.column }),
        message: `${label(answer.table, answer.column)} is answered migrate, but this dialect cannot check that its data is carried`,
        side: "after" as const,
        table: answer.table,
      }));
  }
  const findings: DiffDiagnostic[] = [];
  /** Starting columns and tables whose data a guard or an assignment already covers. */
  const covered = new Set<string>();
  const dropped = new Set<string>();
  const earlier: StructureStep[] = [];

  /** The starting column a name refers to now; undefined for one the file created. */
  const startingColumn = (ref: ColumnRef) => {
    const traced = traceBack(earlier, ref);
    if ("content" in traced) {
      return undefined;
    }
    const table = findTable(input.schema, traced.table);
    const column = table && findColumn(table, traced.column);
    return column && { column, table };
  };
  const startingTable = (identity: TableIdentity) => {
    // No column has an empty name, so only the table steps apply.
    const traced = traceBack(earlier, { column: "", table: identity });
    return "content" in traced ? undefined : findTable(input.schema, traced.table);
  };
  const cover = (ref: ColumnRef) => {
    const found = startingColumn(ref);
    if (found) {
      covered.add(columnKey(found.table, found.column));
    }
  };
  const passes = (table: DatabaseTable, column: DatabaseColumn) =>
    covered.has(tableKey(table.identity)) ||
    covered.has(columnKey(table, column)) ||
    answersFor(answers, table, column).some(accepts);
  /** The generated columns of a table at this point, by their current names. */
  const generatedOf = (table: TableIdentity) => [
    ...(generatedColumns([
      ...(input.before ?? []),
      { _tag: "StructureFlow", statement: 0, steps: earlier },
    ])
      .get(tableKey(table))
      ?.keys() ?? []),
  ];

  for (const flow of input.flows) {
    if (flow._tag === "DataFlow") {
      if (!flow.guard) {
        for (const { value } of flow.assignments) {
          for (const read of columnsRead(value)) {
            cover(read);
          }
        }
      } else if (flow.guard.kind !== "integrity") {
        const { column, table } = flow.guard;
        if (column === undefined) {
          const found = startingTable(table);
          if (found) {
            covered.add(tableKey(found.identity));
          }
        } else {
          cover({ column, table });
        }
      }
      continue;
    }
    for (const step of flow.steps) {
      const refuse = (
        code: string,
        message: string,
        subject?: { column?: string; table: TableIdentity },
      ) => findings.push(flowDiagnostic(flow, { code, message, ...subject }));
      switch (step._tag) {
        case "Opaque": {
          refuse(
            "UnmodeledStructure",
            "changes the structure in a way whose effect on data is not modeled",
          );
          break;
        }
        case "TableDropped": {
          const table = startingTable(step.table);
          if (!table || answersFor(answers, table).some(accepts)) {
            break;
          }
          const unpassed = table.columns.filter(
            (column) => !dropped.has(columnKey(table, column)) && !passes(table, column),
          );
          if (unpassed.length === 0) {
            break;
          }
          const computed = new Set(
            generatedOf(step.table).map(
              (column) => startingColumn({ column, table: step.table })?.column,
            ),
          );
          const lost = unpassed.find((column) => !computed.has(column));
          if (lost) {
            const name = label(table.identity);
            refuse(
              "UncarriedTable",
              `drops table ${name} (${answerText(answersFor(answers, table))}), but no earlier statement assigns a value read from ${name}.${lost.name}: write the fill, or answer drop`,
              { table: table.identity },
            );
          }
          break;
        }
        case "ColumnDropped":
        case "ColumnConverted": {
          const found = startingColumn(step);
          if (!found) {
            break;
          }
          const { column, table } = found;
          const converted = step._tag === "ColumnConverted";
          if (!converted) {
            dropped.add(columnKey(table, column));
          }
          const keeps =
            converted &&
            (step.classification === "lossless" ||
              // Only the collation changes: the column keeps its own values.
              (step.value._tag === "Column" && step.value.column === step.column));
          if (!keeps && !passes(table, column) && !generatedOf(step.table).includes(step.column)) {
            refuse(
              converted ? "UncarriedConversion" : "UncarriedColumn",
              `${converted ? "converts" : "drops"} ${label(table.identity, column.name)} (${answerText(answersFor(answers, table, column))}), but no earlier statement assigns a value read from it: write the fill, or answer ${converted ? "the type change another way" : "drop"}`,
              { column: column.name, table: table.identity },
            );
          }
          break;
        }
        default: {
          break;
        }
      }
      earlier.push(step);
    }
  }
  return findings;
};
