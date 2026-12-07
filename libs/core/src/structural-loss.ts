/**
 * The interim structural loss check (ADR 0047 Decision 5): every destructive structural step of a
 * file is answered, guarded, or preceded by an assignment that reads the data. A presence check:
 * it does not prove the data was carried. Reads only data flows, never SQL text.
 */
import {
  accepts,
  answersFor,
  answerText,
  columnKey,
  keepsValues,
  label,
  startingNames,
  tableAnswers,
  uncheckedMigrations,
} from "./data-checks.ts";
import type { LossAnswer } from "./data-checks.ts";
import { columnsRead, flowDiagnostic } from "./data-flow.ts";
import type { ColumnRef, StatementFlow, StructureStep } from "./data-flow.ts";
import type { MigrationDecision } from "./decisions.ts";
import type { DiffDiagnostic } from "./diff.ts";
import { tableKey } from "./model.ts";
import type { DatabaseColumn, DatabaseSchema, DatabaseTable, TableIdentity } from "./model.ts";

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

/** The findings of one file, in statement order. */
export const checkStructuralLoss = (input: StructuralLossInput): readonly DiffDiagnostic[] => {
  const answers = tableAnswers(input.answers);
  if (!input.flows) {
    return uncheckedMigrations(answers);
  }
  const findings: DiffDiagnostic[] = [];
  /** Starting columns and tables whose data a guard or an assignment already covers. */
  const covered = new Set<string>();
  const dropped = new Set<string>();
  const earlier: StructureStep[] = [];
  const { generatedOf, startingColumn, startingTable } = startingNames(
    input.schema,
    input.before ?? [],
    earlier,
  );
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
          const keeps = converted && keepsValues(step);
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
