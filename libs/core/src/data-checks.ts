import type { CostLine } from "./cost-preview.ts";
/**
 * The checks on a file's net flow (ADR 0048 Decision 7): removed data is carried, kept columns hold
 * their expected source (Decision 5), authored copies keep the rows and no write is of values that
 * never fit. Reads only data flows, never SQL text.
 */
import {
  backedUpdateOf,
  classifyFlows,
  columnsRead,
  conditionHasNonInputRead,
  findColumn,
  findTable,
  flowDiagnostic,
  flowHasNonInputRead,
  generatedColumns,
  hasNonInputRead,
  isExpected,
  isVirtualRelation,
  label,
  latestPriorOrdinal,
  normalizedShape,
  relations,
  sameTable,
  sourceColumn,
  sourceTable,
  statementGroups,
  structureSteps,
  traceBack,
  traceForward,
  valueReads,
  versionClass,
} from "./data-flow.ts";
import type {
  ClassifyFlowsInput,
  ColumnRef,
  Condition,
  DataFlow,
  StatementFlow,
  StructureStep,
  ValueExpression,
  VersionedColumnRef,
} from "./data-flow.ts";
import type { MigrationDecision, TypeMigrationDecision } from "./decisions.ts";
import type { Dialect, TypeChange, TypeChangeSupport } from "./dialect.ts";
import { virtualTableAnswers } from "./diff.ts";
import type { DiffDiagnostic } from "./diff.ts";
import { schemaValueEqual, tableKey } from "./model.ts";
import type {
  DatabaseColumn,
  DatabaseSchema,
  DatabaseTable,
  DatabaseVirtualTable,
  SchemaValue,
  TableIdentity,
} from "./model.ts";
import { composeFlows, foldFlows } from "./net-flow.ts";
import type { FoldState } from "./net-flow.ts";
import { domainOf, fitsInto } from "./value-domain.ts";
import type { ValueDomain } from "./value-domain.ts";
import { isRecord } from "./values.ts";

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

/** An enum entry of a decisions line; a removed label when `value` is set. */
export interface EnumAnswer {
  readonly enum: TableIdentity;
  readonly resolution: { readonly action?: string; readonly target?: string };
  readonly value?: string;
}

export interface DataChecksInput {
  /** The schema the file ends with. */
  readonly after: DatabaseSchema;
  readonly answers: readonly (EnumAnswer | LossAnswer | MigrationDecision)[];
  /** The flows of the files before this one, in order: they say which columns are generated. */
  readonly before?: readonly StatementFlow[];
  /** The dialect's; without it a write that may not fit is ignored. */
  readonly fitGuard?: Dialect<unknown, unknown>["fitGuard"];
  /** The flows of one file, in order; undefined when the dialect derives none. */
  readonly flows: readonly StatementFlow[] | undefined;
  /** The schema the file starts from. */
  readonly schema: DatabaseSchema;
  /** The dialect's; without it no conversion is expected. */
  readonly typeChange?: TypeChangeSupport | undefined;
}

/** Something an authored data statement does that the user has to accept. */
export interface StatementRisk {
  readonly document?: number;
  readonly statement: number;
  readonly text: string;
}

/** The columns a data statement writes without destroying anything (ADR 0048 Decision 7). */
export interface HarmlessWrites {
  readonly columns: "every column" | readonly string[];
  readonly statement: number;
}

export interface DataChecks {
  /**
   * Writes of NULL into `NOT NULL` that succeed only if they write no row, for the cost preview.
   */
  readonly emptyOnly: readonly CostLine[];
  /** The guard statements to write after each statement, in statement order. */
  readonly fitGuards: readonly {
    readonly document?: number;
    readonly statement: number;
    readonly statements: readonly string[];
  }[];
  /**
   * One entry per statement that writes a known target or has a flow without steps: what every one
   * of its writes is harmless on.
   */
  readonly harmlessWrites: readonly HarmlessWrites[];
  /** In statement order. */
  readonly refusals: readonly DiffDiagnostic[];
  readonly risks: readonly StatementRisk[];
}

const columnKey = (table: DatabaseTable, column: DatabaseColumn) =>
  JSON.stringify([tableKey(table.identity), column.key]);

const namesColumn = (answer: LossAnswer, column: DatabaseColumn) =>
  answer.column === column.key || answer.column === column.name;

/** The answers about a starting table (no `column`) or one of its columns. */
const answersFor = (
  answers: readonly LossAnswer[],
  table: Pick<DatabaseTable, "identity">,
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

const isMigrate = (answer: { readonly resolution: { readonly action?: string } }) =>
  answer.resolution.action === "migrate";

const answerText = (answers: readonly LossAnswer[]) => {
  const action = answers
    .map((answer) => answer.resolution.action)
    .find((item) => item === "copy" || item === "migrate" || item === "rebuild");
  return action === undefined ? "no answer" : `answered ${action}`;
};

/** The table and column answers; enum entries name no table. */
const tableAnswers = (answers: DataChecksInput["answers"]) =>
  answers.filter((answer): answer is LossAnswer => "table" in answer);

const uncheckedMigrations = (answers: DataChecksInput["answers"]) =>
  answers
    .filter(
      (answer): answer is Exclude<(typeof answers)[number], TypeMigrationDecision> =>
        !("type" in answer) && isMigrate(answer),
    )
    .map((answer): DiffDiagnostic => {
      const table = "enum" in answer ? answer.enum : answer.table;
      const column = "enum" in answer ? undefined : answer.column;
      const subject =
        "enum" in answer ? `${label(table)} value '${answer.value}'` : label(table, column);
      return {
        code: "StructuralLossUnchecked",
        ...(column === undefined ? {} : { column }),
        message: `${subject} is answered migrate, but this dialect cannot check that its data is carried`,
        side: "after",
        table,
      };
    });

/** What names refer to after the steps in `earlier`, which the caller grows while it walks. */
const startingNames = (
  schema: DatabaseSchema,
  before: readonly StatementFlow[],
  earlier: readonly StructureStep[],
) => {
  /** The starting column a name refers to now; undefined for one the file created. */
  const startingColumn = (ref: ColumnRef) => {
    const traced = traceBack(earlier, ref);
    if ("content" in traced) {
      return undefined;
    }
    const table = findTable(schema, traced.table);
    const column = table && findColumn(table, traced.column);
    return column && { column, table };
  };
  const startingTable = (identity: TableIdentity) => {
    // No column has an empty name, so only the table steps apply.
    const traced = traceBack(earlier, { column: "", table: identity });
    return "content" in traced ? undefined : findTable(schema, traced.table);
  };
  /** The generated columns of a table at this point, by their current names. */
  const generatedOf = (table: TableIdentity) => [
    ...(generatedColumns([...before, { _tag: "StructureFlow", statement: 0, steps: earlier }])
      .get(tableKey(table))
      ?.keys() ?? []),
  ];
  return { generatedOf, startingColumn, startingTable };
};

/**
 * A conversion after which the column still holds its own values. Input-only proof: any positive
 * or malformed read version in the value, nested reads included, reads statement-local content,
 * never the column's own input values — so the entire proof, a lossless classification included,
 * is gated on every read being input-class.
 */
const keepsValues = (step: Extract<StructureStep, { _tag: "ColumnConverted" }>) =>
  !hasNonInputRead(step.value) &&
  (step.classification === "lossless" ||
    // Only the collation changes.
    (step.value._tag === "Column" && step.value.column === step.column));

/**
 * The decisions a generated down is classified with: up's table and column renames, inverted. Type
 * changes are not carried, and classification reads no enum decision.
 */
export const invertRenameDecisions = (
  decisions: readonly MigrationDecision[],
): readonly MigrationDecision[] =>
  decisions.flatMap((decision) => {
    if (
      "enum" in decision ||
      "type" in decision ||
      "kind" in decision ||
      decision.resolution.action !== "rename"
    ) {
      return [];
    }
    const { column, resolution, table } = decision;
    return [
      column === undefined
        ? {
            ...decision,
            resolution: { action: "rename" as const, target: table.name },
            table: { ...table, name: resolution.target },
          }
        : {
            ...decision,
            column: resolution.target,
            resolution: { action: "rename" as const, target: column },
          },
    ];
  });

/**
 * The answers as `classifyFlows` reads them: a column answer other than a rename is a type-change
 * one. A removed column has no conversion, so marking its answer the same way changes nothing.
 */
const classifiable = (answers: readonly LossAnswer[]) =>
  answers.map(({ column, resolution, table }) => ({
    ...(column === undefined ? {} : { column }),
    ...(column === undefined || resolution.action === "rename" ? {} : { kind: "type_change_loss" }),
    // A down's line is not validated.
    resolution:
      "fallback" in resolution && !isRecord(resolution.fallback)
        ? { action: resolution.action }
        : resolution,
    table,
  })) as unknown as readonly MigrationDecision[];

/** A column of `after` and the starting column it comes from. */
interface Successor {
  readonly change: TypeChange;
  /** Whether the net content must be the expected source (ADR 0048 Decision 5). */
  readonly expected: boolean;
}

const successors = (
  input: DataChecksInput,
  classification: ClassifyFlowsInput,
  answers: readonly LossAnswer[],
): readonly Successor[] => {
  const rebuilt = new Set(
    input.answers.flatMap((answer) =>
      "enum" in answer && answer.value !== undefined && isMigrate(answer)
        ? [tableKey(answer.enum)]
        : [],
    ),
  );
  /** A model type that refers to an enum, or to an array of one, names it. */
  const isRebuilt = (type: SchemaValue) => {
    if (!isRecord(type) || type["kind"] !== "enum") {
      return false;
    }
    return rebuilt.has(tableKey(type as unknown as TableIdentity));
  };
  const generatedBefore = generatedColumns(input.before ?? []);
  const generatedAfter = generatedColumns([...(input.before ?? []), ...(input.flows ?? [])]);
  const isGenerated = (
    generated: ReturnType<typeof generatedColumns>,
    table: DatabaseTable,
    column: DatabaseColumn,
  ) => {
    const columns = generated.get(tableKey(table.identity));
    return columns?.has(column.key) === true || columns?.has(column.name) === true;
  };
  return relations(input.after).flatMap((target) => {
    const source = sourceTable(classification, target);
    if (!source) {
      return [];
    }
    return target.columns.flatMap((column): Successor[] => {
      const previous = sourceColumn(classification, source, target, column);
      if (!previous) {
        return [];
      }
      return [
        {
          change: {
            after: { column, schema: input.after, table: target },
            before: { column: previous, schema: input.schema, table: source },
          },
          expected:
            !isGenerated(generatedAfter, target, column) &&
            !isGenerated(generatedBefore, source, previous) &&
            !isRebuilt(previous.dataType) &&
            !answersFor(answers, source, previous).some(isMigrate),
        },
      ];
    });
  });
};

const location = ({ document, statement }: { document?: number; statement: number }) =>
  JSON.stringify([document ?? null, statement]);

/** A starting column read on the value side of what the file leaves in `into`. */
interface Carrier {
  readonly into: ColumnRef;
  readonly read: ColumnRef;
}

const carriersOf = (
  net: ReturnType<typeof composeFlows>,
  generated: ReturnType<typeof generatedColumns>,
): readonly Carrier[] =>
  net.flatMap(({ added, columns, table }) =>
    [
      ...columns.map(({ column, content }) => ({ column, value: content })),
      ...added.flatMap((row) => row.assignments),
    ].flatMap(({ column, value }) =>
      generated.get(tableKey(table))?.has(column)
        ? []
        : valueReads(value).map((read) => ({ into: { column, table }, read })),
    ),
  );

const isColumnOf = (ref: ColumnRef, table: DatabaseTable, column: DatabaseColumn) =>
  sameTable(ref.table, table.identity) && (ref.column === column.key || ref.column === column.name);

/** The refusals of destroyed data that nothing carries, and of unmodeled structure. */
const carriedRefusals = (
  input: DataChecksInput,
  flows: readonly StatementFlow[],
  answers: readonly LossAnswer[],
  columns: readonly Successor[],
): readonly DiffDiagnostic[] => {
  const carriers = carriersOf(
    composeFlows({ flows, schema: input.schema }),
    generatedColumns([...(input.before ?? []), ...flows]),
  );
  const findings: DiffDiagnostic[] = [];
  /** Starting columns an assignment has read so far: a later read comes too late. */
  const read = new Set<string>();
  const dropGuarded = new Set<string>();
  const typeGuarded = new Set<string>();
  const dropped = new Set<string>();
  const earlier: StructureStep[] = [];
  const { generatedOf, startingColumn, startingTable } = startingNames(
    input.schema,
    input.before ?? [],
    earlier,
  );

  const successorsOf = (table: DatabaseTable, column: DatabaseColumn) =>
    columns.filter(
      ({ change }) => change.before.table === table && change.before.column === column,
    );
  const carried = (
    table: DatabaseTable,
    column: DatabaseColumn,
    excluded: readonly Successor[] = [],
  ) =>
    read.has(columnKey(table, column)) &&
    carriers.some(
      (carrier) =>
        isColumnOf(carrier.read, table, column) &&
        !excluded.some(({ change: { after } }) =>
          isColumnOf(carrier.into, after.table, after.column),
        ),
    );
  /** Whether dropping the starting column needs nothing more. */
  const dropPasses = (table: DatabaseTable, column: DatabaseColumn) => {
    const survivors = successorsOf(table, column);
    return (
      // The correspondence checks what the surviving column holds.
      survivors.some((successor) => successor.expected) ||
      dropGuarded.has(tableKey(table.identity)) ||
      dropGuarded.has(columnKey(table, column)) ||
      answersFor(answers, table, column).some(
        (answer) =>
          accepts(answer) && !(survivors.length > 0 && answer.resolution.action === "rename"),
      ) ||
      carried(table, column)
    );
  };
  /** The starting virtual table a name refers to now, with or without known columns. */
  const startingVirtual = (identity: TableIdentity) => {
    const traced = traceBack(earlier, { column: "", table: identity });
    return "content" in traced
      ? undefined
      : input.schema.virtualTables?.find((item) => sameTable(item.identity, traced.table));
  };
  const guard = ({ guard }: DataFlow) => {
    // Fit and integrity guards protect no data a step destroys.
    if (!guard || guard.kind === "integrity" || guard.kind === "fit") {
      return;
    }
    const guarded = guard.kind === "drop" ? dropGuarded : typeGuarded;
    if (guard.column === undefined) {
      const table = startingTable(guard.table) ?? startingVirtual(guard.table);
      if (table) {
        guarded.add(tableKey(table.identity));
      }
      return;
    }
    const found = startingColumn({ column: guard.column, table: guard.table });
    if (found) {
      guarded.add(columnKey(found.table, found.column));
    }
  };

  const readBy = (flow: DataFlow) => {
    if (flow.guard) {
      guard(flow);
      return;
    }
    for (const { value } of flow.assignments) {
      for (const ref of columnsRead(value)) {
        // Input-only proof: a positive or malformed read version reads statement-local content and
        // carries no input data, so it marks nothing.
        if (versionClass(ref) !== "input") {
          continue;
        }
        const found = startingColumn(ref);
        if (found) {
          read.add(columnKey(found.table, found.column));
        }
      }
    }
  };

  // A statement reads before any of its steps destroys anything.
  // Also the order in which the flows after a drop are searched.
  const ordered = statementGroups(flows).flatMap((group) =>
    group.toSorted((a, b) => Number(a._tag !== "DataFlow") - Number(b._tag !== "DataFlow")),
  );
  /** The names a flow of `ordered` sees: what came before it and what follows. */
  const around = (at: number) => ({
    after: structureSteps(ordered.slice(at + 1)),
    before: structureSteps(ordered.slice(0, at)),
  });
  /** Whether a command re-reads the source of the table once the file has created it again. */
  const rebuilt = ({ identity }: DatabaseVirtualTable) =>
    ordered.some((flow, at) => {
      if (flow._tag !== "DataFlow" || flow.guard || flow.write !== "none" || !flow.target) {
        return false;
      }
      const { after, before } = around(at);
      const table = { column: "", table: flow.target };
      const kept = traceForward(after, table);
      return "content" in traceBack(before, table) && !!kept && sameTable(kept.table, identity);
    });
  /** Whether a write whose table survives takes rows from the table, whose columns are unknown. */
  const readByWrite = ({ identity }: DatabaseVirtualTable) =>
    ordered.some((flow, at) => {
      if (
        flow._tag !== "DataFlow" ||
        flow.guard ||
        !flow.target ||
        (flow.write !== "insert" && flow.write !== "update")
      ) {
        return false;
      }
      const { after, before } = around(at);
      return (
        traceForward(after, { column: "", table: flow.target }) !== undefined &&
        flow.rows.sources.some((source) => {
          const traced = traceBack(before, { column: "", table: source });
          return !("content" in traced) && sameTable(traced.table, identity);
        })
      );
    });
  /** Why dropping a starting virtual table loses data; `undefined` when it does not. */
  const virtualLoss = (virtual: DatabaseVirtualTable): string | undefined => {
    const replacement = input.after.virtualTables?.find((item) =>
      sameTable(item.identity, virtual.identity),
    );
    const offered = virtualTableAnswers(input.typeChange?.virtualTables, virtual, replacement);
    if (offered.length === 0 || dropGuarded.has(tableKey(virtual.identity))) {
      return undefined;
    }
    const given = answersFor(answers, virtual);
    const is = (action: string) => given.some((answer) => answer.resolution.action === action);
    const name = label(virtual.identity);
    const subject = `drops table ${name} (${answerText(given)})`;
    if (is("rebuild")) {
      return rebuilt(virtual)
        ? undefined
        : `${subject}, but nothing rebuilds it after it is created again: write the rebuild command, or answer drop`;
    }
    if (!is("copy") && given.some(accepts)) {
      return undefined;
    }
    const table = findTable(input.schema, virtual.identity);
    if (!table) {
      return readByWrite(virtual)
        ? undefined
        : `${subject}, but no surviving write reads ${name}: write the fill, or answer drop`;
    }
    const lost = table.columns.find((column) =>
      is("copy")
        ? !(
            read.has(columnKey(table, column)) &&
            carriers.some(
              (carrier) =>
                isColumnOf(carrier.read, table, column) &&
                sameTable(carrier.into.table, virtual.identity),
            )
          )
        : !carried(table, column),
    );
    return lost
      ? `${subject}, but no surviving column's content reads ${name}.${lost.name}: write the fill, or answer drop`
      : undefined;
  };

  for (const flow of ordered) {
    if (flow._tag === "DataFlow") {
      readBy(flow);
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
          const virtual = startingVirtual(step.table);
          if (virtual) {
            const message = virtualLoss(virtual);
            if (message) {
              refuse("UncarriedTable", message, { table: virtual.identity });
            }
            break;
          }
          const table = startingTable(step.table);
          if (
            !table ||
            answersFor(answers, table).some(
              (answer) => accepts(answer) && answer.resolution.action !== "rename",
            )
          ) {
            break;
          }
          const computed = new Set(
            generatedOf(step.table).map(
              (column) => startingColumn({ column, table: step.table })?.column,
            ),
          );
          const lost = table.columns.find(
            (column) =>
              !dropped.has(columnKey(table, column)) &&
              !computed.has(column) &&
              !dropPasses(table, column),
          );
          if (lost) {
            const name = label(table.identity);
            refuse(
              "UncarriedTable",
              `drops table ${name} (${answerText(answersFor(answers, table))}), but no surviving column's content reads ${name}.${lost.name}: write the fill, or answer drop`,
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
          let passes: boolean;
          if (converted) {
            passes =
              keepsValues(step) ||
              typeGuarded.has(tableKey(table.identity)) ||
              typeGuarded.has(columnKey(table, column)) ||
              // Under `migrate` the conversion is the column's fill (ADR 0050 encoding i (7)).
              answersFor(answers, table, column).some(
                (answer) => accepts(answer) || isMigrate(answer),
              ) ||
              // Its own converted content does not count.
              carried(table, column, successorsOf(table, column));
          } else {
            dropped.add(columnKey(table, column));
            passes = dropPasses(table, column);
          }
          if (!passes && !generatedOf(step.table).includes(step.column)) {
            refuse(
              converted ? "UncarriedConversion" : "UncarriedColumn",
              `${converted ? "converts" : "drops"} ${label(table.identity, column.name)} (${answerText(answersFor(answers, table, column))}), but no surviving column's content reads it: write the fill, or answer ${converted ? "the type change another way" : "drop"}`,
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

const unexpected = (
  at: { readonly document?: number; readonly statement?: number } | undefined,
  { after, before }: TypeChange,
  source: string,
): DiffDiagnostic => ({
  code: "UnexpectedContent",
  column: after.column.name,
  ...(at?.document === undefined ? {} : { document: at.document }),
  message: `changes ${label(after.table.identity, after.column.name)}, which the schema change keeps as ${source}: write the change as a data statement, or answer the type change of ${label(before.table.identity, before.column.name)} migrate`,
  side: "after",
  ...(at?.statement === undefined ? {} : { statement: at.statement }),
  table: after.table.identity,
});

/** The expected source of a surviving column, as messages name it. */
const expectedSource = (change: TypeChange, typeChange: TypeChangeSupport | undefined) => {
  const source = `\`${label(change.before.table.identity, change.before.column.name)}\``;
  if (isVirtualRelation(change.before.table) || typeChange?.classify(change) === undefined) {
    return source;
  }
  const types = typeChange.displayTypes(change);
  return `${source} converted from ${types.source} to ${types.target}`;
};

/** The kept columns whose content is not their expected source, and the authored conversions. */
const correspondence = (
  input: DataChecksInput,
  classification: ClassifyFlowsInput,
  columns: readonly Successor[],
  authored: ReadonlySet<string>,
  unmodeled: ReadonlySet<string>,
  /** The keys of the dropped tables already refused. */
  uncarried: ReadonlySet<string>,
): Pick<DataChecks, "refusals" | "risks"> => {
  const refusals: DiffDiagnostic[] = [];
  const risks: StatementRisk[] = [];
  const { flows } = classification;
  /** Starting columns already refused at the conversion that changes them. */
  const refused = new Set<string>();
  const classes = classifyFlows(classification).values();
  const earlier: StructureStep[] = [];
  const { startingColumn } = startingNames(input.schema, input.before ?? [], earlier);
  for (const flow of flows) {
    // `classifyFlows` lists one entry per data flow and per conversion, in this order.
    if (flow._tag === "DataFlow") {
      classes.next();
      continue;
    }
    for (const step of flow.steps) {
      if (step._tag === "ColumnConverted" && classes.next().value!.class === "authored") {
        const found = startingColumn(step);
        const successor = columns.find(
          ({ change }) =>
            change.before.table === found?.table && change.before.column === found?.column,
        );
        const migrated =
          found &&
          answersFor(tableAnswers(input.answers), found.table, found.column).some(isMigrate);
        if (!migrated) {
          if (found) {
            refused.add(columnKey(found.table, found.column));
          }
          refusals.push(
            successor
              ? unexpected(
                  flow,
                  successor.change,
                  expectedSource(successor.change, input.typeChange),
                )
              : flowDiagnostic(flow, {
                  code: "UnexpectedContent",
                  column: step.column,
                  message: `converts ${label(step.table, step.column)} in a way the schema change does not expect: write the change as a data statement, or answer the type change migrate`,
                  table: step.table,
                }),
          );
        }
      }
      earlier.push(step);
    }
  }

  const dataFlows = new Set(
    flows.flatMap((flow) => (flow._tag === "DataFlow" ? [location(flow)] : [])),
  );
  const net = composeFlows({ flows, schema: input.schema });
  for (const { change, expected } of columns) {
    const { after, before } = change;
    // A virtual table that is not copied is refused once, as a table.
    if (isVirtualRelation(before.table) && uncarried.has(tableKey(before.table.identity))) {
      continue;
    }
    const content = expected
      ? net
          .find((table) => sameTable(table.table, after.table.identity))
          ?.columns.find(
            ({ column }) => column === after.column.key || column === after.column.name,
          )
      : undefined;
    if (
      !content ||
      isExpected(classification, change, content.content, {
        column: before.column.key,
        table: before.table.identity,
      })
    ) {
      continue;
    }
    const source = expectedSource(change, input.typeChange);
    const writers = content.writers.filter(
      (writer) => dataFlows.has(location(writer)) && authored.has(location(writer)),
    );
    for (const writer of writers) {
      risks.push({
        ...writer,
        text: `changes \`${label(after.table.identity, after.column.name)}\`, which the schema change keeps as ${source}`,
      });
    }
    if (
      writers.length === 0 &&
      !refused.has(columnKey(before.table, before.column)) &&
      !content.writers.some((writer) => unmodeled.has(location(writer)))
    ) {
      refusals.push(unexpected(content.writers.at(-1), change, source));
    }
  }
  return { refusals, risks };
};

const tableNames = (tables: readonly TableIdentity[]) =>
  tables.map((table) => `\`${label(table)}\``).join(", ");

const rowRisk = ({ rows: { shape, sources }, target, write }: DataFlow): string | undefined => {
  if (write === "update" && target && shape._tag === "MayMultiply") {
    const others = sources.filter((table) => !sameTable(table, target));
    return `may update a row of ${tableNames([target])} from more than one row of ${tableNames(others.length ? others : [target])}, keeping an arbitrary one`;
  }
  if (write !== "insert" || sources.length === 0) {
    return undefined;
  }
  const source = tableNames(sources);
  switch (shape._tag) {
    case "Filtered": {
      return `copies only the rows of ${source} matching its condition`;
    }
    case "MayMultiply": {
      return `may copy a row of ${source} more than once`;
    }
    case "Opaque": {
      return `copies an unmodeled selection of the rows of ${source}`;
    }
    case "Total": {
      return undefined;
    }
  }
};

/** A set of values of one column: whether it holds NULL, and which non-null values. */
interface ColumnValues {
  readonly null: boolean;
  readonly values: "any" | readonly SchemaValue[];
}

/** The values of a column for which a condition may be TRUE, and may be FALSE. */
interface TruthSets {
  readonly whenFalse: ColumnValues;
  readonly whenTrue: ColumnValues;
}

const noValue: ColumnValues = { null: false, values: [] };
const onlyNull: ColumnValues = { null: true, values: [] };
const nonNull: ColumnValues = { null: false, values: "any" };
const anyValue: ColumnValues = { null: true, values: "any" };
const unconstrained: TruthSets = { whenFalse: anyValue, whenTrue: anyValue };

const includesValue = (values: readonly SchemaValue[], value: SchemaValue) =>
  values.some((item) => schemaValueEqual(item, value));

const union = (a: ColumnValues, b: ColumnValues): ColumnValues => ({
  null: a.null || b.null,
  values: a.values === "any" || b.values === "any" ? "any" : [...a.values, ...b.values],
});

const intersection = (a: ColumnValues, b: ColumnValues): ColumnValues => {
  const first = a.values;
  const second = b.values;
  return {
    null: a.null && b.null,
    values:
      first === "any"
        ? second
        : second === "any"
          ? first
          : first.filter((value) => includesValue(second, value)),
  };
};

/** SQL's three-valued logic over the one column `isColumn` accepts (ADR 0048 Decision 7). */
const truthSets = (
  condition: Condition,
  isColumn: (value: ValueExpression) => boolean,
): TruthSets => {
  switch (condition._tag) {
    case "IsNull": {
      if (!isColumn(condition.value)) {
        return unconstrained;
      }
      return condition.negated
        ? { whenFalse: onlyNull, whenTrue: nonNull }
        : { whenFalse: nonNull, whenTrue: onlyNull };
    }
    case "Compare": {
      const { left, op, right } = condition;
      const other = isColumn(left) ? right : isColumn(right) ? left : undefined;
      if (other?._tag !== "Literal" || (op !== "=" && op !== "!=")) {
        return unconstrained;
      }
      const literal: ColumnValues = { null: false, values: [other.value] };
      return op === "="
        ? { whenFalse: nonNull, whenTrue: literal }
        : { whenFalse: literal, whenTrue: nonNull };
    }
    case "And":
    case "Or": {
      const parts = condition.conditions.map((item) => truthSets(item, isColumn));
      const whenTrue = parts.map((item) => item.whenTrue);
      const whenFalse = parts.map((item) => item.whenFalse);
      return condition._tag === "And"
        ? {
            whenFalse: whenFalse.reduce(union, noValue),
            whenTrue: whenTrue.reduce(intersection, anyValue),
          }
        : {
            whenFalse: whenFalse.reduce(intersection, anyValue),
            whenTrue: whenTrue.reduce(union, noValue),
          };
    }
    case "Not": {
      const { whenFalse, whenTrue } = truthSets(condition.condition, isColumn);
      return { whenFalse: whenTrue, whenTrue: whenFalse };
    }
    case "OpaqueCondition": {
      return unconstrained;
    }
  }
};

/** Whether the condition only selects rows whose column is NULL or holds one of `defaults`. */
const selectsUnset = (
  condition: Condition,
  isColumn: (value: ValueExpression) => boolean,
  defaults: readonly ValueExpression[],
): boolean => {
  const literals = defaults.flatMap((item) => (item._tag === "Literal" ? [item.value] : []));
  const { values } = truthSets(condition, isColumn).whenTrue;
  return values !== "any" && values.every((value) => includesValue(literals, value));
};

/** What `flow` writes without destroying anything, `tables` being the content before it. */
const harmlessColumns = (flow: DataFlow, tables: FoldState): HarmlessWrites["columns"] => {
  const { assignments, defaults, rows, target, write } = flow;
  const state = tables.get(tableKey(target!));
  if (!state) {
    return [];
  }
  // An unmodeled effect leaves the rows `Opaque` and may have added some.
  if (!state.origin && state.added.length === 0 && state.rows._tag !== "Opaque") {
    return "every column";
  }
  const { shape, sources } = rows;
  const condition =
    write === "update" &&
    shape._tag === "Filtered" &&
    // Input-only proof: a positive or malformed read version anywhere in the condition, nested
    // conjuncts included, selects statement-local content, so no unset-row selection is proven.
    !conditionHasNonInputRead(shape.condition) &&
    sources.length === 1 &&
    sameTable(sources[0]!, target!)
      ? shape.condition
      : undefined;
  return assignments.flatMap(({ column }) => {
    const content = state.columns.get(column);
    if (content?.fresh && !state.inserted) {
      return [column];
    }
    // A default holds only where no earlier statement of the file wrote the column or inserted into its table.
    const unwritten =
      !state.inserted && (content === undefined || content.fresh || content.writers.length === 0);
    const known = unwritten
      ? [
          ...(defaults?.filter((item) => item.column === column).map((item) => item.value) ?? []),
          ...(content?.fresh ? [content.content] : []),
        ]
      : [];
    // Input-only proof: a positive or malformed read version reads statement-local content.
    const isColumn = (value: ValueExpression) =>
      value._tag === "Column" &&
      versionClass(value) === "input" &&
      value.column === column &&
      sameTable(value.table, target!);
    return condition && selectsUnset(condition, isColumn, known) ? [column] : [];
  });
};

/** The columns harmless in both. */
const commonColumns = (
  a: HarmlessWrites["columns"],
  b: HarmlessWrites["columns"],
): HarmlessWrites["columns"] => {
  if (a === "every column") {
    return b;
  }
  return b === "every column" ? a : a.filter((column) => b.includes(column));
};

/**
 * What each write of a statement is harmless on, `tables` being the content before the statement;
 * `undefined` for a write without a known target.
 */
const harmlessOf = (
  group: readonly StatementFlow[],
  tables: FoldState,
): readonly (HarmlessWrites["columns"] | undefined)[] => {
  const created = new Set(
    group.flatMap((flow) =>
      flow._tag === "StructureFlow"
        ? flow.steps.flatMap((step) => (step._tag === "TableCreated" ? [tableKey(step.table)] : []))
        : [],
    ),
  );
  return group.flatMap((flow): (HarmlessWrites["columns"] | undefined)[] => {
    if (flow._tag === "StructureFlow") {
      // A data statement the dialect lowers this way, as SQLite's sequence carry, changes no content.
      return flow.steps.length === 0 ? ["every column"] : [];
    }
    if (flow.write === "none") {
      return [];
    }
    if (!flow.target) {
      return [undefined];
    }
    return [created.has(tableKey(flow.target)) ? "every column" : harmlessColumns(flow, tables)];
  });
};

const harmlessWritesOf = (
  schema: DatabaseSchema,
  flows: readonly StatementFlow[],
): readonly HarmlessWrites[] => {
  const found: HarmlessWrites[] = [];
  // A write to a virtual table that holds rows is never proven harmless.
  foldFlows({ flows, schema: { ...schema, virtualTables: [] } }, (group, tables) => {
    const writes = harmlessOf(group, tables);
    if (writes.some((columns) => columns !== undefined)) {
      const columns = writes
        .map((item) => item ?? [])
        .reduce<HarmlessWrites["columns"]>(commonColumns, "every column");
      found.push({ columns, statement: group[0]!.statement });
    }
  });
  return found;
};

const at = ({ document, statement }: StatementFlow) => ({
  ...(document === undefined ? {} : { document }),
  statement,
});

const lineAt = (flow: StatementFlow, text: string) => ({ ...at(flow), text });

/** The altered literal the assigned value is, or may be through a `CASE`. */
const alteredIn = (
  value: ValueExpression,
): Extract<ValueExpression, { _tag: "Literal" }>["altered"] => {
  if (value._tag === "Literal") {
    return value.altered;
  }
  if (value._tag !== "Case") {
    return undefined;
  }
  return [...value.branches.map((branch) => branch.then), value.else]
    .map(alteredIn)
    .find((altered) => altered !== undefined);
};

/**
 * The condition on which a write of NULL into `NOT NULL` still succeeds; `undefined` when the
 * statement writes rows whatever the data, as `INSERT … VALUES` does.
 */
const emptyOnlyReason = ({ rows: { shape, sources }, target, write }: DataFlow) => {
  const from = write === "update" ? [target!] : write === "insert" ? sources : [];
  if (from.length === 0) {
    return undefined;
  }
  const tables = from.map((table) => label(table)).join(" and ");
  return shape._tag === "Total" && (write === "update" || from.length === 1)
    ? `succeeds only if ${tables} is empty`
    : `succeeds only if no row of ${tables} is written`;
};

/** Updates `empty`, the tables the file created that no data flow wrote since. */
const trackEmpty = (empty: Set<string>, flow: StatementFlow) => {
  if (flow._tag === "StructureFlow") {
    for (const step of flow.steps) {
      if (step._tag === "TableCreated") {
        empty.add(tableKey(step.table));
      } else if (step._tag === "TableDropped") {
        empty.delete(tableKey(step.table));
      } else if (step._tag === "TableRenamed" && empty.delete(tableKey(step.from))) {
        empty.add(tableKey(step.to));
      }
    }
    return;
  }
  const { guard, sideWrites, target, write } = flow;
  if (guard) {
    return;
  }
  // A write without a known target may write any table.
  if (sideWrites === "every table" || (write !== "none" && !target)) {
    empty.clear();
    return;
  }
  for (const table of [...sideWrites, ...(write === "none" ? [] : [target!])]) {
    empty.delete(tableKey(table));
  }
};

/**
 * The assignments the column would store altered, and those whose value can never be valid in it,
 * apart from the NULLs that only fail on a written row (ADR 0048 Decision 7). With `fitGuard`, the
 * dialect's answer for each authored one that may not fit (ADR 0049 Decision 2).
 */
const fitVerdicts = (
  flows: readonly StatementFlow[],
  authored: ReadonlySet<string>,
  fitGuard: DataChecksInput["fitGuard"],
): Pick<DataChecks, "emptyOnly" | "fitGuards" | "refusals"> => {
  const emptyOnly: CostLine[] = [];
  const fitGuards: DataChecks["fitGuards"][number][] = [];
  const refusals: DiffDiagnostic[] = [];
  const empty = new Set<string>();
  const check = (
    flow: DataFlow,
    first: boolean,
    backed: DataFlow | undefined,
  ): readonly string[] => {
    if (flow.guard || !flow.domains || !flow.target) {
      return [];
    }
    const guards: string[] = [];
    const asked = authored.has(location(flow)) ? fitGuard : undefined;
    // Input-only proof: with a positive or malformed read version the written rows are not proven,
    // so the guard may not claim to select every row.
    const select =
      !flowHasNonInputRead(flow) &&
      (first || (flow.write === "update" && flow.rows.shape._tag === "Total"))
        ? "all"
        : "none";
    const { assignments, domains, target } = flow;
    // The hook sees the shape the flow composes as: a versioned top-level condition is exactly
    // Opaque for every consumer (ADR 0065 Decision 3.5).
    const rows = { ...flow.rows, shape: normalizedShape(flow.rows.shape) };
    for (const [at, { column, value }] of assignments.entries()) {
      // Exact per-read-point domain lookup (ADR 0065 Decision 3.5). Core never synthesizes a
      // stored or coerced domain from the target's accepts or the right-hand side's domain.
      const lookup = (ref: VersionedColumnRef): ValueDomain | undefined => {
        switch (versionClass(ref)) {
          case "input": {
            // Absent and 0 share the input key; the first matching entry holds, as before versions.
            return domains.reads.find(
              ({ column }) =>
                versionClass(column) === "input" &&
                column.column === ref.column &&
                sameTable(column.table, ref.table),
            )?.holds;
          }
          case "malformed": {
            return undefined;
          }
          case "positive": {
            // Backed only at the column's latest prior ordinal in this flow, with exactly one
            // matching entry; duplicate, missing, future, older, filtered, cross-flow and unbacked
            // reads are unknown, with no input-version fallback.
            if (
              backed !== flow ||
              !sameTable(ref.table, target) ||
              latestPriorOrdinal(flow, ref.column, at) !== ref.version
            ) {
              return undefined;
            }
            const matches = domains.reads.filter(
              ({ column }) =>
                versionClass(column) === "positive" &&
                column.version === ref.version &&
                column.column === ref.column &&
                sameTable(column.table, ref.table),
            );
            return matches.length === 1 ? matches[0]!.holds : undefined;
          }
        }
      };
      const altered = alteredIn(value);
      if (altered) {
        const { stored, written } = altered;
        const message = `writes ${written} into ${label(target, column)}, which would store ${stored}, not ${written}. Write the value as the column stores it.`;
        refusals.push(flowDiagnostic(flow, { code: "AlteredLiteral", column, message }));
        continue;
      }
      const into = domains.targets.find((item) => item.column === column);
      if (!into) {
        continue;
      }
      const domain = domainOf(value, lookup);
      const outcome = fitsInto(domain, into.accepts);
      if (outcome._tag === "Fits") {
        continue;
      }
      if (outcome._tag === "MayNotFit") {
        // An explicit conversion is the author's.
        if (!asked || (value._tag === "Convert" && value.kind === "explicit")) {
          continue;
        }
        const answer = asked({
          column,
          ...(domains.table ? { model: domains.table } : {}),
          reason: outcome.reason,
          rows,
          select,
          source: domain,
          table: target,
          target: into.accepts,
          write: flow.write,
        });
        if (answer._tag === "Guard") {
          guards.push(...answer.statements);
        } else if (answer._tag === "NoGuardPossible") {
          const message = `writes a value into ${label(target, column)} that the engine may alter without a trace: ${outcome.reason}; ${answer.coercion}. Write the conversion explicitly, for example with CAST.`;
          refusals.push(flowDiagnostic(flow, { code: "NoFitGuard", column, message }));
        }
        continue;
      }
      const onlyNull = domain.null === "always" || domain.values.length === 0;
      const reason = onlyNull && !into.accepts.nullable ? emptyOnlyReason(flow) : undefined;
      if (reason === undefined) {
        const message = `writes a value that never fits ${label(target, column)}: ${outcome.reason}`;
        refusals.push(flowDiagnostic(flow, { code: "NeverFits", column, message }));
      } else {
        emptyOnly.push(lineAt(flow, reason));
      }
    }
    return guards;
  };
  for (const group of statementGroups(flows)) {
    // Positive read versions are backed only by the group's single eligible update.
    const backed = backedUpdateOf(group);
    // The tables the statement creates count; its own writes do not.
    for (const flow of group.filter((flow) => flow._tag === "StructureFlow")) {
      trackEmpty(empty, flow);
    }
    const writes = group
      .filter((flow) => flow._tag === "DataFlow")
      .map((flow) => ({
        first: flow.target !== undefined && empty.has(tableKey(flow.target)),
        flow,
      }));
    for (const { flow } of writes) {
      trackEmpty(empty, flow);
    }
    const statements = writes.flatMap(({ first, flow }) => check(flow, first, backed));
    if (statements.length > 0) {
      fitGuards.push({ ...at(group[0]!), statements });
    }
  }
  return { emptyOnly, fitGuards, refusals };
};

const byStatement = (a: { statement?: number }, b: { statement?: number }) =>
  (a.statement ?? Number.MAX_SAFE_INTEGER) - (b.statement ?? Number.MAX_SAFE_INTEGER);

/** The checks of one file. */
export const checkDataFlows = (input: DataChecksInput): DataChecks => {
  if (!input.flows) {
    const refusals = uncheckedMigrations(input.answers);
    return { emptyOnly: [], fitGuards: [], harmlessWrites: [], refusals, risks: [] };
  }
  const flows = statementGroups(input.flows).flat();
  const answers = tableAnswers(input.answers);
  const classification: ClassifyFlowsInput = {
    after: input.after,
    before: input.schema,
    decisions: classifiable(answers),
    flows,
    typeChange: input.typeChange,
  };
  const columns = successors(input, classification, answers);
  const authored = new Set(
    classifyFlows(classification)
      .filter((item) => item.class === "authored")
      .map(location),
  );
  const carried = carriedRefusals(input, flows, answers, columns);
  const unmodeled = new Set(
    carried.flatMap((finding) =>
      finding.code === "UnmodeledStructure" ? [location(finding as { statement: number })] : [],
    ),
  );
  const uncarried = new Set(
    carried.flatMap((finding) =>
      finding.code === "UncarriedTable" ? [tableKey(finding.table!)] : [],
    ),
  );
  const kept = correspondence(input, classification, columns, authored, unmodeled, uncarried);
  const rows = flows.flatMap((flow): StatementRisk[] => {
    const text =
      flow._tag === "DataFlow" && authored.has(location(flow)) ? rowRisk(flow) : undefined;
    return text === undefined ? [] : [lineAt(flow, text)];
  });
  const fit = fitVerdicts(flows, authored, input.fitGuard);
  return {
    emptyOnly: fit.emptyOnly,
    fitGuards: fit.fitGuards,
    harmlessWrites: harmlessWritesOf(input.schema, flows),
    refusals: [...carried, ...kept.refusals, ...fit.refusals].toSorted(byStatement),
    risks: [...kept.risks, ...rows].toSorted(byStatement),
  };
};
