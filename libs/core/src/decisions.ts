import { Data, Effect, Result, Schema } from "effect";

import type { generatedColumns } from "./data-flow.ts";
import { decodeDatabaseSchema } from "./decode.ts";
import type { SchemaModelError } from "./decode.ts";
import type {
  TypeChange,
  TypeChangeLiteral,
  TypeChangeSupport,
  VirtualTableAnswer,
} from "./dialect.ts";
import {
  compareTable,
  constraintsEqual,
  diffComments,
  diffDatabases,
  diffEnums,
  diffPolicies,
  diffPrivileges,
  diffPublicationMembers,
  diffRules,
  diffSecurityLabels,
  diffSequences,
  diffStatistics,
  diffTriggers,
  diffTypeObjects,
  downOnlyRows,
  invertedEnumRenames,
  invertedTypeRenames,
  pairedColumns,
  recreatedVirtualTables,
  sequenceRenames,
  virtualTableAnswers,
} from "./diff.ts";
import type {
  DatabaseDiff,
  DropGuard,
  EnumChange,
  EnumRenames,
  MigratedSubject,
  SchemaDiffError,
  TableAlteration,
  TableChange,
  TypeChangeAnswer,
  TypeObjectChange,
  VirtualTableChange,
} from "./diff.ts";
import { schemaValueEqual, tableKey } from "./model.ts";
import type {
  DatabaseColumn,
  DatabaseSchema,
  DatabaseTable,
  DatabaseVirtualTable,
  SchemaValue,
  TableIdentity,
} from "./model.ts";
import { isRecord } from "./values.ts";

interface DecisionQuestion<Action extends string = "drop_if_empty" | "drop" | "migrate"> {
  /** Added names, column keys or enum labels, not guesses: none is selected automatically. */
  readonly candidates: readonly string[];
  readonly id: string;
  readonly question: string;
  /** `migrate` applies to tables, columns and enum labels. */
  readonly resolution:
    | { readonly action: "pending" }
    | { readonly action: Action }
    | { readonly action: "rename"; readonly target: string };
}
/** A removed table, a removed column when `column` is set, or a virtual table. */
export interface TableMigrationDecision extends DecisionQuestion<VirtualTableAnswer> {
  /**
   * Virtual tables only: the actions this question accepts besides `rename`. `copy` and `rebuild`
   * are never accepted without it.
   */
  readonly answers?: readonly VirtualTableAnswer[];
  readonly column?: string;
  readonly table: TableIdentity;
}
/**
 * A removed enum, or a removed label when `value` is set. `drop_if_empty` never applies; `migrate`
 * applies to labels only.
 */
export interface EnumMigrationDecision extends DecisionQuestion {
  /** The enum's identity before the migration. */
  readonly enum: TableIdentity;
  readonly value?: string;
}
/**
 * A removed type of the `types` list, or a removed attribute of a kept composite type when
 * `attribute` is set (ADR 0057 Decision 6.2). A type holds no data: `drop_if_empty` and
 * `migrate` never apply.
 */
export interface TypeMigrationDecision extends DecisionQuestion {
  readonly attribute?: string;
  /** The type's identity before the migration. */
  readonly type: TableIdentity;
}
export interface TypeChangeDecision {
  /** Type-change questions have no rename candidates. */
  readonly candidates?: never;
  readonly column: string;
  readonly id: string;
  readonly kind: "type_change_loss" | "type_change_failure";
  readonly question: string;
  readonly resolution:
    | { readonly action: "pending" }
    | { readonly action: "accept_loss" }
    | { readonly action: "guard" }
    | { readonly action: "accept_failure" }
    | { readonly action: "migrate" }
    | { readonly action?: never; readonly fallback: { readonly literal: TypeChangeLiteral } };
  readonly table: TableIdentity;
}
type RemovalDecision = TableMigrationDecision | EnumMigrationDecision | TypeMigrationDecision;
export type MigrationDecision = RemovalDecision | TypeChangeDecision;
export interface MigrationDecisions {
  readonly after: DatabaseSchema;
  readonly before: DatabaseSchema;
  readonly decisions: readonly MigrationDecision[];
  readonly version: 1;
}
type RemovalDecisions = Omit<MigrationDecisions, "decisions"> & {
  readonly decisions: readonly RemovalDecision[];
};
export class MigrationDecisionError extends Data.TaggedError("MigrationDecisionError")<{
  readonly message: string;
  readonly pending: MigrationDecisions;
}> {}
const equal = (a: unknown, b: unknown) => schemaValueEqual(a as SchemaValue, b as SchemaValue);
const isJson = Schema.is(Schema.Json);
const idFor = (table: TableIdentity, column?: string) =>
  JSON.stringify([tableKey(table), column ?? null]);
const renamedColumnId = (source: TableIdentity, target: TableIdentity, column: string) =>
  JSON.stringify([tableKey(source), tableKey(target), column]);
const columnId = (change: Extract<TableChange, { before: unknown }>, column: string) =>
  change._tag === "TableRenamed"
    ? renamedColumnId(change.before.identity, change.after.identity, column)
    : idFor(change.table, column);
const enumId = (identity: TableIdentity) => JSON.stringify(["enum", tableKey(identity)]);
const typeId = (identity: TableIdentity) => JSON.stringify(["type", tableKey(identity)]);
// A kept type has the same source and target.
const attributeId = (source: TableIdentity, target: TableIdentity, attribute: string) =>
  tableKey(source) === tableKey(target)
    ? JSON.stringify(["type", tableKey(source), attribute])
    : JSON.stringify(["type", tableKey(source), tableKey(target), attribute]);
// A kept enum has the same source and target.
const valueId = (source: TableIdentity, target: TableIdentity, value: string) =>
  JSON.stringify(["enum", tableKey(source), tableKey(target), value]);
const qualifiedName = (identity: TableIdentity) =>
  [identity.catalog, identity.schema, identity.name].filter((part) => part !== undefined).join(".");
/** A rename candidate of a removed table: the bare name in its schema, `schema.name` in another. */
const candidateName = (source: TableIdentity, added: TableIdentity) =>
  added.schema === source.schema ? added.name : `${added.schema}.${added.name}`;
/** The added identities whose candidate name for `source` is `candidate`, by string comparison. */
const matchingCandidates = (
  source: TableIdentity,
  candidate: string,
  added: readonly TableIdentity[],
) =>
  added.filter(
    (identity) =>
      identity.catalog === source.catalog && candidateName(source, identity) === candidate,
  );
const relationIdentities = (schema: DatabaseSchema) =>
  [...schema.tables, ...(schema.virtualTables ?? [])].map((item) => item.identity);
/** The identities of the tables and virtual tables the target schema adds. */
const addedIdentities = (pending: MigrationDecisions) => {
  const existing = new Set(relationIdentities(pending.before).map(tableKey));
  return relationIdentities(pending.after).filter((identity) => !existing.has(tableKey(identity)));
};
const quoted = (value: string) => `'${JSON.stringify(value).slice(1, -1)}'`;
const isTypeChangeKind = (kind: unknown): kind is TypeChangeDecision["kind"] =>
  kind === "type_change_loss" || kind === "type_change_failure";
// The ID names the conversion as well as the columns: an answer about one conversion is not
// carried to another one of the same column.
const typeChangeId = (
  kind: TypeChangeDecision["kind"],
  change: TypeChange,
  support: TypeChangeSupport,
) => {
  const { source, target } = support.displayTypes(change);
  return JSON.stringify([
    kind,
    tableKey(change.before.table.identity),
    tableKey(change.after.table.identity),
    change.before.column.key,
    change.after.column.key,
    source,
    target,
  ]);
};
const typeChangePair = (
  document: Pick<MigrationDecisions, "before" | "after">,
  id: string,
  kind: unknown,
  support: TypeChangeSupport,
  renames?: EnumRenames,
): TypeChange | undefined => {
  if (!isTypeChangeKind(kind)) {
    return undefined;
  }
  let parts: unknown;
  try {
    parts = JSON.parse(id);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parts) || parts.length !== 7 || parts[0] !== kind) {
    return undefined;
  }
  const [, source, target, sourceColumn, targetColumn] = parts;
  const side = (schema: DatabaseSchema, tableId: unknown, columnKey: unknown) => {
    const table = schema.tables.find((item) => tableKey(item.identity) === tableId);
    const column = table?.columns.find((item) => item.key === columnKey);
    return table && column ? { column, schema, table } : undefined;
  };
  const before = side(document.before, source, sourceColumn);
  const after = side(document.after, target, targetColumn);
  if (before && after && id === typeChangeId(kind, { after, before }, support)) {
    return { after, before, ...(renames ? { enumRenames: renames } : {}) };
  }
  return undefined;
};

const validateFallback = (
  document: Pick<MigrationDecisions, "before" | "after">,
  decision: TypeChangeDecision,
  literal: TypeChangeLiteral,
  typeChange: TypeChangeSupport,
  renames?: EnumRenames,
): string | undefined => {
  const pair = typeChangePair(document, decision.id, decision.kind, typeChange, renames);
  return pair
    ? typeChange.validateFallback(pair, literal)
    : "The type-change decision does not identify a column pair in the snapshots.";
};

interface TypeChangeReview {
  readonly change: TypeChange;
  readonly classification: NonNullable<TypeChangeAnswer["classification"]>;
  readonly questions: readonly TypeChangeDecision[];
}

const typeChangeReviews = (
  diff: DatabaseDiff,
  schemas: Pick<MigrationDecisions, "before" | "after">,
  support: TypeChangeSupport | undefined,
  scope: "root" | "nested" | "all",
  renames?: EnumRenames,
): TypeChangeReview[] => {
  if (!support) {
    return [];
  }
  const reviews: TypeChangeReview[] = [];
  const review = (
    tableBefore: DatabaseTable,
    tableAfter: DatabaseTable,
    column: { readonly after: DatabaseColumn; readonly before: DatabaseColumn },
  ) => {
    const change: TypeChange = {
      after: { column: column.after, schema: schemas.after, table: tableAfter },
      before: { column: column.before, schema: schemas.before, table: tableBefore },
      ...(renames ? { enumRenames: renames } : {}),
      ...(renames?.attributes ? { attributeRenames: renames.attributes } : {}),
      ...(renames?.types ? { typeRenames: renames.types } : {}),
    };
    const classification = support.classify(change);
    if (
      classification === undefined ||
      classification === "lossless" ||
      support.holdsNoData?.(tableBefore) === true
    ) {
      return;
    }
    const { source, target } = support.displayTypes(change);
    const label = `${qualifiedName(tableAfter.identity)}.${column.after.name}`;
    const question = (kind: TypeChangeDecision["kind"], text: string): TypeChangeDecision => ({
      column: column.before.key,
      id: typeChangeId(kind, change, support),
      kind,
      question: text,
      resolution: { action: "pending" },
      table: tableBefore.identity,
    });
    const questions = [];
    if (classification !== "may_lose") {
      questions.push(
        question(
          "type_change_failure",
          `How should the migration handle values that cannot convert when changing ${label} from ${source} to ${target}?`,
        ),
      );
    }
    if (classification !== "may_fail") {
      questions.push(
        question(
          "type_change_loss",
          `How should the migration handle values that would lose information when converting ${label} from ${source} to ${target}?`,
        ),
      );
    }
    reviews.push({ change, classification, questions });
  };
  for (const table of diff.changes) {
    if (!("changes" in table)) {
      continue;
    }
    for (const column of pairedColumns(table.before, table.after, table.changes)) {
      if (
        scope !== "all" &&
        (scope === "nested") !== (table._tag === "TableRenamed" || column.renamed)
      ) {
        continue;
      }
      review(table.before, table.after, column);
    }
  }
  // A table without changes holds a changed type in an unchanged column: a dropped attribute still
  // converts it (ADR 0057 Decision 6.3). Such a table is never renamed, so it is a root question.
  const types = diff.changes.filter(
    (item): item is Extract<TypeObjectChange, { before: unknown }> =>
      item._tag === "TypeChanged" || item._tag === "TypeRenamed",
  );
  if (support.usesType && types.length > 0 && scope !== "nested") {
    const { usesType } = support;
    const changed = new Set(
      diff.changes.flatMap((item) =>
        item._tag === "TableChanged" || item._tag === "TableRenamed"
          ? [tableKey(item.before.identity)]
          : [],
      ),
    );
    const after = new Map(schemas.after.tables.map((item) => [tableKey(item.identity), item]));
    for (const before of schemas.before.tables) {
      const key = tableKey(before.identity);
      const kept = after.get(key);
      if (kept === undefined || changed.has(key)) {
        continue;
      }
      for (const column of pairedColumns(before, kept, [])) {
        if (types.some((item) => usesType(column.before, item.before, schemas.before))) {
          review(before, kept, column);
        }
      }
    }
  }
  return reviews;
};
const missingFrom = (values: readonly string[], other: readonly string[]) => {
  const present = new Set(other);
  return values.filter((value) => !present.has(value));
};
const enumQuestions = (change: EnumChange, diff: DatabaseDiff): EnumMigrationDecision[] => {
  if ("enum" in change) {
    if (change._tag === "EnumAdded") {
      return [];
    }
    const identity = change.enum.identity;
    const candidates = diff.changes.flatMap((item) =>
      item._tag === "EnumAdded" &&
      item.enum.identity.catalog === identity.catalog &&
      item.enum.identity.schema === identity.schema
        ? [item.enum.identity.name]
        : [],
    );
    // A type holds no data: without a rename to choose there is nothing to ask.
    return candidates.length
      ? [
          {
            candidates,
            enum: identity,
            id: enumId(identity),
            question: `Drop type ${qualifiedName(identity)}, or rename it to an added type?`,
            resolution: { action: "pending" },
          },
        ]
      : [];
  }
  const { after, before } = change;
  const candidates = missingFrom(after.values, before.values);
  const name = qualifiedName(before.identity);
  return missingFrom(before.values, after.values).map((value) => ({
    candidates,
    enum: before.identity,
    id: valueId(before.identity, after.identity, value),
    question: candidates.length
      ? `Rename value ${quoted(value)} of ${name} to an added value?`
      : `Remove value ${quoted(value)} of ${name}?`,
    resolution: { action: "pending" },
    value,
  }));
};
/**
 * A removed type with the added types of its kind and schema as candidates, or each removed
 * attribute of a kept composite type when attributes were added too (ADR 0057 Decision 6.2). A type
 * holds no data: without a rename to choose there is nothing to ask.
 */
const typeQuestions = (
  change: TypeObjectChange,
  diff: DatabaseDiff,
  support?: TypeChangeSupport,
): TypeMigrationDecision[] => {
  if ("type" in change && change._tag === "TypeAdded") {
    return [];
  }
  if ("type" in change) {
    const { identity, kind } = change.type;
    const candidates = diff.changes.flatMap((item) =>
      item._tag === "TypeAdded" &&
      item.type.kind === kind &&
      item.type.identity.catalog === identity.catalog &&
      item.type.identity.schema === identity.schema
        ? [item.type.identity.name]
        : [],
    );
    return candidates.length
      ? [
          {
            candidates,
            id: typeId(identity),
            question: `Drop type ${qualifiedName(identity)}, or rename it to an added type?`,
            resolution: { action: "pending" },
            type: identity,
          },
        ]
      : [];
  }
  const { after, before } = change;
  const was = support?.typeAttributes?.(before);
  const will = support?.typeAttributes?.(after);
  if (!was || !will) {
    return [];
  }
  const candidates = missingFrom(will, was);
  const name = qualifiedName(before.identity);
  return candidates.length
    ? missingFrom(was, will).map((attribute) => ({
        attribute,
        candidates,
        id: attributeId(before.identity, after.identity, attribute),
        question: `Drop attribute ${JSON.stringify(attribute)} of type ${name}, or rename it to an added attribute?`,
        resolution: { action: "pending" },
        type: before.identity,
      }))
    : [];
};
/** The parent schema and its generated columns, as `generatedColumns` returns them. */
interface GeneratedParent {
  readonly generated: ReturnType<typeof generatedColumns> | undefined;
  readonly schema: DatabaseSchema;
}

/** ADR 0047 Decision 5 (9): names the generated columns that read a dropped column. */
const readersSentence = (table: TableIdentity, column: string, parent?: GeneratedParent) => {
  const key = tableKey(table);
  const columns = parent?.schema.tables.find((item) => tableKey(item.identity) === key)?.columns;
  const names = [...(parent?.generated?.get(key) ?? [])]
    .filter(([, reads]) => reads.includes(column))
    // The flows may spell a column by its key; questions show the declared name.
    .map(([reader]) => columns?.find((item) => item.key === reader)?.name ?? reader)
    .toSorted()
    .map((name) => JSON.stringify(name));
  if (!names.length) {
    return "";
  }
  return names.length === 1
    ? ` Generated column ${names[0]} reads it.`
    : ` Generated columns ${names.join(", ")} read it.`;
};

/**
 * A table that holds data and becomes one that holds none (a local table made foreign) loses its
 * rows: for the decisions it is a removed table and an added one, not a changed table.
 */
const splitDataLoss = (diff: DatabaseDiff, support?: TypeChangeSupport): DatabaseDiff => {
  const holdsNoData = support?.holdsNoData;
  if (!holdsNoData) {
    return diff;
  }
  return {
    ...diff,
    changes: diff.changes.flatMap((change): DatabaseDiff["changes"] =>
      change._tag === "TableChanged" &&
      holdsNoData(change.before) !== true &&
      holdsNoData(change.after) === true
        ? [
            { _tag: "TableRemoved", definition: change.before, table: change.before.identity },
            { _tag: "TableAdded", definition: change.after, table: change.after.identity },
          ]
        : [change],
    ),
  };
};

/** The changes the reviewer is asked about: the diff, and what it alone does not show. */
const reviewedDiff = (
  diff: DatabaseDiff,
  before: DatabaseSchema,
  after: DatabaseSchema,
  support?: TypeChangeSupport,
): DatabaseDiff => {
  const split = splitDataLoss(diff, support);
  const recreated = recreatedVirtualTables(support?.virtualTables, before, after, split.changes);
  return recreated.length
    ? {
        ...split,
        changes: [
          ...split.changes,
          ...recreated.map((pair) => ({ _tag: "VirtualTableChanged" as const, ...pair })),
        ],
      }
    : split;
};

/** The added virtual tables a removed one may have been renamed to (decision B). */
const virtualRenameTargets = (
  removed: DatabaseVirtualTable,
  diff: DatabaseDiff,
  support?: TypeChangeSupport,
) =>
  support?.virtualTables?.renames(removed) === true
    ? diff.changes.flatMap((item) =>
        item._tag === "VirtualTableAdded" &&
        item.virtualTable.identity.catalog === removed.identity.catalog &&
        item.virtualTable.module === removed.module &&
        equal(item.virtualTable.definition, removed.definition)
          ? [item]
          : [],
      )
    : [];

/** A string two added tables produce names neither of them. */
const unambiguous = (names: readonly string[]) =>
  names.filter((name) => names.indexOf(name) === names.lastIndexOf(name));

const virtualTableQuestions = (
  change: VirtualTableChange,
  diff: DatabaseDiff,
  support?: TypeChangeSupport,
): TableMigrationDecision[] => {
  if (change._tag === "VirtualTableAdded" || change._tag === "VirtualTableRenamed") {
    return [];
  }
  const removal = "virtualTable" in change;
  const before = "virtualTable" in change ? change.virtualTable : change.before;
  const offered = virtualTableAnswers(
    support?.virtualTables,
    before,
    "virtualTable" in change ? undefined : change.after,
  );
  const table = before.identity;
  const candidates = removal
    ? unambiguous(
        virtualRenameTargets(before, diff, support).map((item) =>
          candidateName(table, item.virtualTable.identity),
        ),
      )
    : [];
  if (offered.length === 0 && candidates.length === 0) {
    return [];
  }
  const name = tableKey(table);
  return [
    {
      // A table with no rows of its own is still dropped when it is not renamed.
      answers: offered.length ? offered : ["drop"],
      candidates,
      id: idFor(table),
      question: candidates.length
        ? `Drop virtual table ${name}, or rename it to an added virtual table?`
        : removal
          ? `Drop virtual table ${name} and its data?`
          : `Recreate virtual table ${name}? It is dropped with its data and created again.`,
      resolution: { action: "pending" },
      table,
    },
  ];
};

const questions = (
  diff: DatabaseDiff,
  parent?: GeneratedParent,
  support?: TypeChangeSupport,
): readonly RemovalDecision[] =>
  diff.changes.flatMap<RemovalDecision>((change) => {
    if (
      change._tag === "TypeAdded" ||
      change._tag === "TypeRemoved" ||
      change._tag === "TypeChanged" ||
      change._tag === "TypeRenamed"
    ) {
      return typeQuestions(change, diff, support);
    }
    if (
      change._tag === "EnumAdded" ||
      change._tag === "EnumRemoved" ||
      change._tag === "EnumRenamed" ||
      change._tag === "EnumChanged"
    ) {
      return enumQuestions(change, diff);
    }
    if (
      change._tag === "VirtualTableAdded" ||
      change._tag === "VirtualTableRemoved" ||
      change._tag === "VirtualTableChanged" ||
      change._tag === "VirtualTableRenamed"
    ) {
      return virtualTableQuestions(change, diff, support);
    }
    if (change._tag === "TableRemoved") {
      const holdsNoData = (table: DatabaseTable) => support?.holdsNoData?.(table) === true;
      // A table that holds data is never renamed to one that holds none, nor the reverse.
      const names = diff.changes.flatMap((item) =>
        item._tag === "TableAdded" &&
        item.table.catalog === change.table.catalog &&
        holdsNoData(item.definition) === holdsNoData(change.definition)
          ? [candidateName(change.table, item.table)]
          : [],
      );
      const candidates = unambiguous(names);
      // A table with no data of its own has nothing to lose: no rename to choose, no question.
      if (candidates.length === 0 && holdsNoData(change.definition)) {
        return [];
      }
      return [
        {
          candidates,
          id: idFor(change.table),
          question: candidates.length
            ? `Drop table ${tableKey(change.table)}, or rename it to an added table?`
            : `Drop table ${tableKey(change.table)} and its data?`,
          resolution: { action: "pending" },
          table: change.table,
        },
      ];
    }
    if (!("changes" in change)) {
      return [];
    }
    const candidates = change.changes
      .filter((item) => item._tag === "ColumnAdded")
      .map((item) => item.column.key);
    if (candidates.length === 0 && support?.holdsNoData?.(change.before) === true) {
      return [];
    }
    return change.changes
      .filter((item) => item._tag === "ColumnRemoved")
      .map((item) => ({
        candidates,
        column: item.column.key,
        id: columnId(change, item.column.key),
        question:
          (candidates.length
            ? `Drop column ${JSON.stringify(item.column.name)} in ${tableKey(change.table)}, or rename it to an added column?`
            : `Drop column ${JSON.stringify(item.column.name)} in ${tableKey(change.table)}?`) +
          readersSentence(change.table, item.column.key, parent),
        resolution: { action: "pending" },
        table: change.table,
      }));
  });
const defersTypeChanges = (decisions: readonly MigrationDecision[]) =>
  decisions.some((item) => ("enum" in item || "type" in item) && item.candidates.length > 0);

const rootReview = (
  diff: DatabaseDiff,
  before: DatabaseSchema,
  after: DatabaseSchema,
  typeChange?: TypeChangeSupport,
  generated?: ReturnType<typeof generatedColumns>,
) => {
  const removals = questions(diff, { generated, schema: before }, typeChange);
  const typeChanges = defersTypeChanges(removals)
    ? []
    : typeChangeReviews(diff, { after, before }, typeChange, "root");
  const document: MigrationDecisions = {
    after,
    before,
    decisions: [...removals, ...typeChanges.flatMap((review) => review.questions)],
    version: 1,
  };
  return { document, typeChanges };
};

export function prepareMigrationDecisions(
  before: DatabaseSchema,
  after: DatabaseSchema,
): Effect.Effect<RemovalDecisions, SchemaDiffError>;
export function prepareMigrationDecisions(
  before: DatabaseSchema,
  after: DatabaseSchema,
  typeChange?: TypeChangeSupport,
  /** `before`'s generated columns, named by the drop-column questions that they read. */
  generated?: ReturnType<typeof generatedColumns>,
): Effect.Effect<MigrationDecisions, SchemaDiffError>;
export function prepareMigrationDecisions(
  before: DatabaseSchema,
  after: DatabaseSchema,
  typeChange?: TypeChangeSupport,
  generated?: ReturnType<typeof generatedColumns>,
) {
  return Effect.map(
    diffDatabases(before, after),
    (diff) =>
      rootReview(
        reviewedDiff(diff, before, after, typeChange),
        before,
        after,
        typeChange,
        generated,
      ).document,
  );
}

/** Whether an untrusted resolution is that action and nothing else. */
const isOnlyAction = (resolution: unknown, action: "migrate" | "pending") =>
  isRecord(resolution) && resolution.action === action && Object.keys(resolution).length === 1;

/**
 * The type-change questions answered by a supplied `migrate`, which covers both questions of its
 * column. Each maps to the id of a question that carries it.
 */
const migratedTypeChanges = (
  decisions: readonly MigrationDecision[],
  inputs: readonly unknown[],
): ReadonlyMap<string, string> => {
  const supplied = new Set(
    inputs.flatMap((input) =>
      isRecord(input) && isOnlyAction(input.resolution, "migrate") ? [input.id] : [],
    ),
  );
  const typeChanges = decisions.filter((item) => "kind" in item);
  const carriers = typeChanges.filter((item) => supplied.has(item.id));
  return new Map(
    typeChanges.flatMap((question) => {
      const carrier = carriers.find(
        (item) => item.column === question.column && equal(item.table, question.table),
      );
      return carrier ? [[question.id, carrier.id] as const] : [];
    }),
  );
};

const readAnswers = (
  pending: MigrationDecisions,
  inputs: readonly unknown[],
  allowPending: boolean,
  typeChange?: TypeChangeSupport,
  renames?: EnumRenames,
  /** Starts the refusal of one entry with its id, for a file the author edits by hand. */
  namesEntries = false,
) =>
  Effect.gen(function* () {
    const fail = (message: string) => Effect.fail(new MigrationDecisionError({ message, pending }));
    const refuse = (id: string, message: string) =>
      fail(namesEntries && !message.includes(id) ? `${id}: ${message}` : message);
    const expected = new Map(pending.decisions.map((item) => [item.id, item]));
    const answers = new Map<string, MigrationDecision>();
    const targets = new Set<string>();
    const migrated = migratedTypeChanges(pending.decisions, inputs);
    for (const input of inputs) {
      if (!isRecord(input) || typeof input.id !== "string") {
        return yield* fail("Each decision needs its original id.");
      }
      const question = expected.get(input.id);
      if (!question || answers.has(input.id)) {
        return yield* fail(`Unknown or duplicate decision: ${input.id}`);
      }
      const sameSubject =
        "type" in question
          ? input.table === undefined &&
            input.column === undefined &&
            input.enum === undefined &&
            input.value === undefined &&
            equal(input.type, question.type) &&
            input.attribute === question.attribute
          : "enum" in question
            ? input.table === undefined &&
              input.column === undefined &&
              equal(input.enum, question.enum) &&
              input.value === question.value
            : input.enum === undefined &&
              input.value === undefined &&
              equal(input.table, question.table) &&
              input.column === question.column;
      if (!sameSubject || ("kind" in question && input.kind !== question.kind)) {
        return yield* refuse(input.id, `Decision identity changed: ${input.id}`);
      }
      const resolution = input.resolution;
      const carrier = migrated.get(input.id);
      if ("kind" in question && carrier !== undefined) {
        if (!isOnlyAction(resolution, "migrate") && !isOnlyAction(resolution, "pending")) {
          return yield* refuse(
            input.id,
            `Conflicting type-change decisions: ${carrier} is migrate, which also answers ${input.id}.`,
          );
        }
        answers.set(input.id, { ...question, resolution: { action: "migrate" } });
        continue;
      }
      if (allowPending && isOnlyAction(resolution, "pending")) {
        answers.set(input.id, question);
        continue;
      }
      if (!isRecord(resolution) || resolution.action === "pending") {
        return yield* refuse(input.id, `Unresolved decision: ${question.question}`);
      }
      if ("kind" in question) {
        const action = resolution.action;
        if (
          Object.keys(resolution).length === 1 &&
          (((action === "accept_loss" || action === "guard") &&
            question.kind === "type_change_loss") ||
            (action === "accept_failure" && question.kind === "type_change_failure"))
        ) {
          answers.set(input.id, { ...question, resolution: { action } });
          continue;
        }
        const fallback = resolution.fallback;
        if (
          question.kind === "type_change_failure" &&
          Object.keys(resolution).length === 1 &&
          isRecord(fallback) &&
          Object.keys(fallback).length === 1 &&
          isJson(fallback.literal)
        ) {
          const literal = fallback.literal;
          if (!allowPending && typeChange) {
            const reason = validateFallback(pending, question, literal, typeChange, renames);
            if (reason !== undefined) {
              return yield* refuse(
                input.id,
                `Invalid fallback for ${question.question} ${quoted(reason)}`,
              );
            }
          }
          answers.set(input.id, { ...question, resolution: { fallback: { literal } } });
          continue;
        }
        return yield* refuse(input.id, `Invalid resolution for ${question.question}`);
      }
      // A virtual table accepts the actions its question lists, any other subject a fixed set.
      const virtual = "answers" in question ? question.answers : undefined;
      const accepted = virtual
        ? virtual.some((action) => action === resolution.action)
        : resolution.action === "drop" ||
          (resolution.action === "drop_if_empty" && !("enum" in question || "type" in question)) ||
          // An enum or composite type holds no data to carry; its labels are held by rows.
          (resolution.action === "migrate" &&
            !("type" in question) &&
            (!("enum" in question) || question.value !== undefined));
      if (accepted && Object.keys(resolution).length === 1) {
        answers.set(input.id, {
          ...question,
          resolution: { action: resolution.action },
        } as MigrationDecision);
      } else if (
        resolution.action === "rename" &&
        Object.keys(resolution).length === 2 &&
        typeof resolution.target === "string" &&
        question.candidates.includes(resolution.target)
      ) {
        const [kind, target] =
          "type" in question
            ? question.attribute === undefined
              ? ["types", typeId({ ...question.type, name: resolution.target })]
              : ["attributes", attributeId(question.type, question.type, resolution.target)]
            : "enum" in question
              ? question.value === undefined
                ? ["enums", enumId({ ...question.enum, name: resolution.target })]
                : ["values", valueId(question.enum, question.enum, resolution.target)]
              : question.column === undefined
                ? [
                    "tables",
                    idFor(
                      matchingCandidates(
                        question.table,
                        resolution.target,
                        addedIdentities(pending),
                      )[0] ?? { ...question.table, name: resolution.target },
                    ),
                  ]
                : ["columns", idFor(question.table, resolution.target)];
        if (targets.has(target)) {
          return yield* refuse(input.id, `Multiple source ${kind} map to ${resolution.target}.`);
        }
        targets.add(target);
        answers.set(input.id, {
          ...question,
          resolution: { action: "rename", target: resolution.target },
        });
      } else {
        return yield* refuse(input.id, `Invalid resolution for ${question.question}`);
      }
    }
    // The other question of a migrated column may be absent.
    for (const question of pending.decisions) {
      if ("kind" in question && migrated.has(question.id)) {
        answers.set(question.id, { ...question, resolution: { action: "migrate" } });
      }
    }
    if (answers.size !== expected.size) {
      return yield* fail(
        pending.decisions.some((item) => "kind" in item && !answers.has(item.id))
          ? "Missing migration decisions: every type-change question requires an explicit resolution."
          : "Missing migration decisions: every removal requires an explicit resolution.",
      );
    }
    return answers;
  });

// Pair tables and enums first. Only then can their removed columns and labels become questions.
const expandRenames = (
  diff: DatabaseDiff,
  answers: ReadonlyMap<string, MigrationDecision>,
  parent?: GeneratedParent,
  support?: TypeChangeSupport,
) => {
  const tables = new Map(
    diff.changes
      .filter((item) => item._tag === "TableAdded")
      .map((item) => [tableKey(item.table), item]),
  );
  const enums = new Map(
    diff.changes.flatMap((item) =>
      "enum" in item && item._tag === "EnumAdded"
        ? [[tableKey(item.enum.identity), item] as const]
        : [],
    ),
  );
  const types = new Map(
    diff.changes.flatMap((item) =>
      item._tag === "TypeAdded" ? [[tableKey(item.type.identity), item] as const] : [],
    ),
  );
  const renames: (TableChange | EnumChange | TypeObjectChange | VirtualTableChange)[] = [];
  const consumed = new Set<DatabaseDiff["changes"][number]>();
  for (const source of diff.changes) {
    if (source._tag === "TableRemoved") {
      const choice = answers.get(idFor(source.table))?.resolution;
      if (choice?.action !== "rename") {
        continue;
      }
      const target = [...tables.values()].find(
        (item) =>
          item.table.catalog === source.table.catalog &&
          candidateName(source.table, item.table) === choice.target,
      );
      if (!target) {
        continue;
      }
      consumed.add(source).add(target);
      renames.push({
        _tag: "TableRenamed",
        after: target.definition,
        before: source.definition,
        changes: compareTable(source.definition, target.definition),
        table: source.table,
      });
    } else if (source._tag === "VirtualTableRemoved") {
      const before = source.virtualTable;
      const choice = answers.get(idFor(before.identity))?.resolution;
      if (choice?.action !== "rename") {
        continue;
      }
      const target = virtualRenameTargets(before, diff, support).find(
        (item) => candidateName(before.identity, item.virtualTable.identity) === choice.target,
      );
      if (!target) {
        continue;
      }
      consumed.add(source).add(target);
      renames.push({ _tag: "VirtualTableRenamed", after: target.virtualTable, before });
    } else if (source._tag === "EnumRemoved") {
      const identity = source.enum.identity;
      const choice = answers.get(enumId(identity))?.resolution;
      if (choice?.action !== "rename") {
        continue;
      }
      const target = enums.get(tableKey({ ...identity, name: choice.target }))!;
      consumed.add(source).add(target);
      renames.push({ _tag: "EnumRenamed", after: target.enum, before: source.enum, values: [] });
    } else if (source._tag === "TypeRemoved") {
      const identity = source.type.identity;
      const choice = answers.get(typeId(identity))?.resolution;
      if (choice?.action !== "rename") {
        continue;
      }
      const target = types.get(tableKey({ ...identity, name: choice.target }))!;
      consumed.add(source).add(target);
      renames.push({ _tag: "TypeRenamed", after: target.type, before: source.type });
    }
  }
  const changes = diff.changes.filter((item) => !consumed.has(item));
  return {
    diff: { changes: [...changes, ...renames] },
    nested: questions({ changes: renames }, parent, support),
  };
};

const pairColumns = (diff: DatabaseDiff, resolutionFor: (id: string) => unknown): DatabaseDiff => ({
  changes: diff.changes.map((change) => {
    if (!("changes" in change)) {
      return change;
    }
    const renamedSources = new Set<string>();
    const renamedTargets = new Set<string>();
    const renames: TableAlteration[] = [];
    for (const item of change.changes) {
      if (item._tag !== "ColumnRemoved") {
        continue;
      }
      const resolution = resolutionFor(columnId(change, item.column.key));
      if (!isRecord(resolution) || resolution.action !== "rename") {
        continue;
      }
      const target = change.changes.find(
        (candidate) =>
          candidate._tag === "ColumnAdded" && candidate.column.key === resolution.target,
      );
      if (target?._tag !== "ColumnAdded") {
        continue;
      }
      renamedSources.add(item.column.key);
      renamedTargets.add(target.column.key);
      const fields: ("dataType" | "constraints")[] = [];
      if (!equal(item.column.dataType, target.column.dataType)) {
        fields.push("dataType");
      }
      if (!constraintsEqual(item.column.constraints, target.column.constraints)) {
        fields.push("constraints");
      }
      renames.push({ _tag: "ColumnRenamed", after: target.column, before: item.column, fields });
    }
    return {
      ...change,
      changes: [
        ...renames,
        ...change.changes.filter(
          (item) =>
            !(item._tag === "ColumnAdded" && renamedTargets.has(item.column.key)) &&
            !(item._tag === "ColumnRemoved" && renamedSources.has(item.column.key)),
        ),
      ],
    };
  }),
});

const issuedForTypeChangePairing = (
  pending: MigrationDecisions,
  input: Record<string, unknown>,
  deferred: boolean,
  typeChange: TypeChangeSupport,
) => {
  const pair =
    typeof input.id === "string" && typeChangePair(pending, input.id, input.kind, typeChange);
  if (
    !pair ||
    !equal(input.table, pair.before.table.identity) ||
    input.column !== pair.before.column.key ||
    // An unchanged declaration converts only when the dialect says so (SQLite STRICT).
    (equal(pair.before.column.dataType, pair.after.column.dataType) &&
      typeChange.classify(pair) === undefined)
  ) {
    return false;
  }
  const { after, before } = pair;
  const renamedTable = tableKey(before.table.identity) !== tableKey(after.table.identity);
  if (
    renamedTable &&
    !pending.decisions.some(
      (parent) =>
        !("enum" in parent) &&
        !("type" in parent) &&
        !("kind" in parent) &&
        parent.column === undefined &&
        equal(parent.table, before.table.identity) &&
        parent.table.catalog === after.table.identity.catalog &&
        parent.candidates.includes(candidateName(parent.table, after.table.identity)),
    )
  ) {
    return false;
  }
  return before.column.key === after.column.key
    ? renamedTable || deferred
    : !before.table.columns.some((column) => column.key === after.column.key) &&
        !after.table.columns.some((column) => column.key === before.column.key);
};

// Whether a nested question was issued for another pairing that the same root question offers.
const issuedForPairing = (pending: MigrationDecisions, input: Record<string, unknown>) =>
  pending.decisions.some((parent) => {
    if ("kind" in parent) {
      return false;
    }
    if ("enum" in parent) {
      const value = input.value;
      return (
        parent.value === undefined &&
        typeof value === "string" &&
        equal(parent.enum, input.enum) &&
        parent.candidates.some(
          (name) => input.id === valueId(parent.enum, { ...parent.enum, name }, value),
        )
      );
    }
    if ("type" in parent) {
      const attribute = input.attribute;
      return (
        parent.attribute === undefined &&
        typeof attribute === "string" &&
        equal(parent.type, input.type) &&
        parent.candidates.some(
          (name) => input.id === attributeId(parent.type, { ...parent.type, name }, attribute),
        )
      );
    }
    const column = input.column;
    return (
      parent.column === undefined &&
      typeof column === "string" &&
      equal(parent.table, input.table) &&
      parent.candidates.some((name) =>
        matchingCandidates(parent.table, name, addedIdentities(pending)).some(
          (identity) => input.id === renamedColumnId(parent.table, identity, column),
        ),
      )
    );
  });

const readEnumAnswers = (
  document: MigrationDecisions,
  questions: readonly RemovalDecision[],
  inputs: readonly unknown[],
) => {
  const enums = questions.filter((item) => "enum" in item || "type" in item);
  const expected = new Set(enums.map((item) => item.id));
  const supplied = inputs.filter(
    (input): input is { id: string } =>
      isRecord(input) && typeof input.id === "string" && expected.has(input.id),
  );
  const ids = new Set(supplied.map((input) => input.id));
  return readAnswers(
    { ...document, decisions: enums },
    [...supplied, ...enums.filter((item) => !ids.has(item.id))],
    true,
  );
};

const enumsAnswered = (decisions: Iterable<MigrationDecision>) =>
  !Array.from(decisions).some(
    (item) => ("enum" in item || "type" in item) && item.resolution.action === "pending",
  );

const reviewAnswers = (
  pending: MigrationDecisions,
  diff: DatabaseDiff,
  inputs: readonly unknown[],
  merging: boolean,
  typeChange?: TypeChangeSupport,
) =>
  Effect.gen(function* () {
    const rootIds = new Set(pending.decisions.map((item) => item.id));
    const roots = inputs.filter(
      (input) => isRecord(input) && typeof input.id === "string" && rootIds.has(input.id),
    );
    const rootAnswers = yield* readAnswers(pending, roots, merging);
    const expanded = expandRenames(diff, rootAnswers, undefined, typeChange);
    // Preview the column pairings to discover dependent questions. readAnswers validates
    // these choices and rejects conflicting pairings before the paired diff is returned.
    const resolutions = new Map(
      inputs.flatMap((input) =>
        isRecord(input) && typeof input.id === "string"
          ? [[input.id, input.resolution] as const]
          : [],
      ),
    );
    const paired = pairColumns(expanded.diff, (id) => resolutions.get(id));
    const deferred = defersTypeChanges(pending.decisions);
    let renames: EnumRenames | undefined;
    let nestedTypeChanges: TypeChangeReview[] = [];
    if (typeChange && deferred && enumsAnswered(rootAnswers.values())) {
      // Invalid label answers are reported below with the full review document.
      const labels = yield* Effect.result(readEnumAnswers(pending, expanded.nested, inputs));
      if (Result.isSuccess(labels) && enumsAnswered(labels.success.values())) {
        renames = acceptedEnumRenames(expanded.diff, new Map([...rootAnswers, ...labels.success]));
        nestedTypeChanges = typeChangeReviews(paired, pending, typeChange, "all", renames);
      }
    } else if (!deferred) {
      nestedTypeChanges = typeChangeReviews(paired, pending, typeChange, "nested");
    }
    const nested = [...expanded.nested, ...nestedTypeChanges.flatMap((item) => item.questions)];
    const review = { ...pending, decisions: [...rootAnswers.values(), ...nested] };
    const expected = new Set(review.decisions.map((item) => item.id));
    // Drop questions issued for an earlier pairing when a reviewer edits the parent.
    const current = inputs.filter(
      (input) =>
        !merging ||
        !isRecord(input) ||
        typeof input.id !== "string" ||
        expected.has(input.id) ||
        !(
          issuedForPairing(pending, input) ||
          (typeChange && issuedForTypeChangePairing(pending, input, deferred, typeChange))
        ),
    );
    const ids = new Set(current.flatMap((input) => (isRecord(input) ? [input.id] : [])));
    const migrated = migratedTypeChanges(review.decisions, current);
    const missing = nested.filter((item) => !ids.has(item.id) && !migrated.has(item.id));
    if (!merging && missing.length) {
      const required = missing.some((item) => "enum" in item)
        ? "Enum rename requires value decisions"
        : missing.some((item) => "type" in item)
          ? "Type rename requires attribute decisions"
          : missing.some((item) => !("kind" in item))
            ? "Table rename requires column decisions"
            : "Rename requires type-change decisions";
      return yield* Effect.fail(
        new MigrationDecisionError({
          message: `${required}. Run --merge-decisions to review them.`,
          pending: review,
        }),
      );
    }
    const answers = yield* readAnswers(
      review,
      [...current, ...missing],
      merging,
      typeChange,
      renames,
    );
    return { answers, diff: expanded.diff, nestedTypeChanges, paired };
  });

/** The enum and value renames that the reviewer accepted. */
const enumRenames = (
  diff: DatabaseDiff,
  answers: ReadonlyMap<string, MigrationDecision>,
): EnumRenames => {
  const enums = new Map<string, TableIdentity>();
  const values = new Map<string, ReadonlyMap<string, string>>();
  const types = new Map<string, TableIdentity>();
  const attributes = new Map<string, Map<string, string>>();
  for (const answer of answers.values()) {
    if ("type" in answer && answer.attribute !== undefined) {
      if (answer.resolution.action === "rename") {
        const key = tableKey(answer.type);
        attributes.set(
          key,
          (attributes.get(key) ?? new Map()).set(answer.attribute, answer.resolution.target),
        );
      }
    }
  }
  for (const change of diff.changes) {
    if (change._tag === "TypeRenamed") {
      types.set(tableKey(change.before.identity), change.after.identity);
    }
    if (change._tag !== "EnumRenamed" && change._tag !== "EnumChanged") {
      continue;
    }
    const { after, before } = change;
    const key = tableKey(before.identity);
    if (change._tag === "EnumRenamed") {
      enums.set(key, after.identity);
    }
    const labels = new Map(
      before.values.flatMap((value) => {
        const choice = answers.get(valueId(before.identity, after.identity, value))?.resolution;
        return choice?.action === "rename" ? [[value, choice.target] as const] : [];
      }),
    );
    if (labels.size) {
      values.set(key, labels);
    }
  }
  return {
    enums,
    values,
    ...(attributes.size ? { attributes } : {}),
    ...(types.size ? { types } : {}),
  };
};

const acceptedEnumRenames = (
  diff: DatabaseDiff,
  answers: ReadonlyMap<string, MigrationDecision>,
): EnumRenames | undefined => {
  const renames = enumRenames(diff, answers);
  return renames.enums.size || renames.values.size || renames.attributes || renames.types
    ? renames
    : undefined;
};

/** Rebuild the column pair and accepted enum renames to validate a proposed fallback. */
export const validateTypeChangeFallback = (
  document: MigrationDecisions,
  decision: TypeChangeDecision,
  literal: TypeChangeLiteral,
  typeChange: TypeChangeSupport,
): string | undefined => {
  let renames: EnumRenames | undefined;
  if (defersTypeChanges(document.decisions)) {
    const diff = {
      changes: [
        ...diffEnums(document.before, document.after),
        ...diffTypeObjects(document.before, document.after),
      ],
    };
    const answers = Effect.runSync(
      Effect.result(
        Effect.gen(function* () {
          const roots = yield* readEnumAnswers(
            document,
            questions(diff, undefined, typeChange),
            document.decisions,
          );
          const expanded = expandRenames(diff, roots, undefined, typeChange);
          const labels = yield* readEnumAnswers(document, expanded.nested, document.decisions);
          return acceptedEnumRenames(expanded.diff, new Map([...roots, ...labels]));
        }),
      ),
    );
    if (Result.isFailure(answers)) {
      return answers.failure.message;
    }
    renames = answers.success;
  }
  return validateFallback(document, decision, literal, typeChange, renames);
};

/** Refresh the questions and snapshots, carrying forward applicable reviewed choices. */
export function mergeMigrationDecisions(
  fresh: MigrationDecisions,
  previous: unknown,
): Effect.Effect<RemovalDecisions, MigrationDecisionError | SchemaDiffError | SchemaModelError>;
export function mergeMigrationDecisions(
  fresh: MigrationDecisions,
  previous: unknown,
  typeChange?: TypeChangeSupport,
  generated?: ReturnType<typeof generatedColumns>,
): Effect.Effect<MigrationDecisions, MigrationDecisionError | SchemaDiffError | SchemaModelError>;
export function mergeMigrationDecisions(
  fresh: MigrationDecisions,
  previous: unknown,
  typeChange?: TypeChangeSupport,
  generated?: ReturnType<typeof generatedColumns>,
): Effect.Effect<MigrationDecisions, MigrationDecisionError | SchemaDiffError | SchemaModelError> {
  return Effect.gen(function* () {
    if (!isRecord(previous) || previous.version !== 1 || !Array.isArray(previous.decisions)) {
      return yield* Effect.fail(
        new MigrationDecisionError({
          message: "Expected a version 1 migration decision document.",
          pending: fresh,
        }),
      );
    }
    const before = yield* decodeDatabaseSchema(previous.before);
    const after = yield* decodeDatabaseSchema(previous.after);
    const originalDiff = reviewedDiff(
      yield* diffDatabases(before, after),
      before,
      after,
      typeChange,
    );
    const original = rootReview(originalDiff, before, after, typeChange).document;
    const { answers } = yield* reviewAnswers(
      original,
      originalDiff,
      previous.decisions,
      true,
      typeChange,
    );
    const carry = (question: MigrationDecision, renames?: EnumRenames): MigrationDecision => {
      const answer = answers.get(question.id);
      if (!answer) {
        return question;
      }
      if ("kind" in question) {
        if (!("kind" in answer)) {
          return question;
        }
        const resolution = answer.resolution;
        if (
          "fallback" in resolution &&
          typeChange &&
          validateFallback(fresh, question, resolution.fallback.literal, typeChange, renames) !==
            undefined
        ) {
          return question;
        }
        return { ...question, resolution };
      }
      if ("kind" in answer) {
        return question;
      }
      const resolution = answer.resolution;
      const virtual = "answers" in question ? question.answers : undefined;
      const offered =
        resolution.action === "rename"
          ? question.candidates.includes(resolution.target)
          : virtual
            ? virtual.some((action) => action === resolution.action)
            : resolution.action !== "copy" && resolution.action !== "rebuild";
      return offered ? ({ ...question, resolution } as MigrationDecision) : question;
    };
    const freshDiff = reviewedDiff(
      yield* diffDatabases(fresh.before, fresh.after),
      fresh.before,
      fresh.after,
      typeChange,
    );
    const roots = rootReview(
      freshDiff,
      fresh.before,
      fresh.after,
      typeChange,
      generated,
    ).document.decisions.map((question) => carry(question));
    const expanded = expandRenames(
      freshDiff,
      new Map(roots.map((item) => [item.id, item])),
      { generated, schema: fresh.before },
      typeChange,
    );
    const decisions = [...roots, ...expanded.nested.map((question) => carry(question))];
    const deferred = defersTypeChanges(roots);
    if (typeChange && (!deferred || enumsAnswered(decisions))) {
      const carried = new Map(decisions.map((item) => [item.id, item]));
      const paired = pairColumns(expanded.diff, (id) => carried.get(id)?.resolution);
      const renames = deferred ? acceptedEnumRenames(expanded.diff, carried) : undefined;
      const reviews = typeChangeReviews(
        paired,
        fresh,
        typeChange,
        deferred ? "all" : "nested",
        renames,
      );
      for (const review of reviews) {
        decisions.push(...review.questions.map((question) => carry(question, renames)));
      }
    }
    return { ...fresh, decisions };
  });
}

const resolvedTypeChanges = (
  reviews: readonly TypeChangeReview[],
  answers: ReadonlyMap<string, MigrationDecision>,
): TypeChangeAnswer[] =>
  reviews.map(({ change: { before }, classification, questions }) => {
    let loss: TypeChangeAnswer["loss"];
    let failure: TypeChangeAnswer["failure"];
    let migrate = false;
    for (const question of questions) {
      const resolution = answers.get(question.id)?.resolution;
      if (resolution?.action === "migrate") {
        migrate = true;
      } else if (resolution?.action === "accept_loss" || resolution?.action === "guard") {
        loss = resolution.action;
      } else if (resolution?.action === "accept_failure") {
        failure = { action: "accept_failure" };
      } else if (resolution && "fallback" in resolution) {
        failure = { fallback: resolution.fallback };
      }
    }
    return {
      classification,
      column: before.column.name,
      table: before.table.identity,
      ...(loss ? { loss } : {}),
      ...(failure ? { failure } : {}),
      ...(migrate ? { migrate } : {}),
    };
  });

/** Validate untrusted JSON and resolve intent against fresh comparison results. */
export const resolveMigrationDecisions = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  supplied?: unknown,
  typeChange?: TypeChangeSupport,
) =>
  Effect.gen(function* () {
    const diff = reviewedDiff(yield* diffDatabases(before, after), before, after, typeChange);
    const { document: pending, typeChanges: roots } = rootReview(diff, before, after, typeChange);
    const fail = (message: string) => Effect.fail(new MigrationDecisionError({ message, pending }));
    if (supplied === undefined) {
      if (pending.decisions.length) {
        return yield* fail(
          roots.length
            ? "Unresolved migration decisions. Prepare a decision file and resolve each question before planning."
            : "Unresolved migration decisions. Prepare a decision file and resolve each removal before planning.",
        );
      }
      return { decisions: pending, diff };
    }
    if (!isRecord(supplied) || supplied.version !== 1 || !Array.isArray(supplied.decisions)) {
      return yield* fail("Expected a version 1 migration decision document.");
    }
    if (!equal(supplied.before, before) || !equal(supplied.after, after)) {
      return yield* fail(
        "Stale migration decisions: source or target schema changed. Prepare a new decision file.",
      );
    }
    const reviewed = yield* reviewAnswers(pending, diff, supplied.decisions, false, typeChange);
    const answers = reviewed.answers;
    const typeChanges = resolvedTypeChanges([...roots, ...reviewed.nestedTypeChanges], answers);
    const dropGuards: DropGuard[] = [];
    const migrations: MigratedSubject[] = [];
    // A drop guard and a migrated subject name a table or column removal the same way.
    const recordRemoval = (id: string, subject: DropGuard) => {
      const action = answers.get(id)?.resolution.action;
      if (action === "drop_if_empty") {
        dropGuards.push(subject);
      } else if (action === "migrate") {
        migrations.push(subject);
      }
    };
    for (const change of reviewed.diff.changes) {
      if (change._tag === "TableRemoved") {
        recordRemoval(idFor(change.table), { table: change.table });
      } else if (change._tag === "VirtualTableRemoved") {
        const table = change.virtualTable.identity;
        recordRemoval(idFor(table), { table });
      } else if (change._tag === "VirtualTableChanged") {
        const table = change.before.identity;
        recordRemoval(idFor(table), { table });
      }
      if (!("changes" in change)) {
        continue;
      }
      for (const item of change.changes) {
        if (item._tag === "ColumnRemoved") {
          recordRemoval(columnId(change, item.column.key), {
            column: item.column.name,
            table: change.table,
          });
        }
      }
    }
    for (const answer of answers.values()) {
      if (
        "enum" in answer &&
        answer.value !== undefined &&
        answer.resolution.action === "migrate"
      ) {
        migrations.push({ enum: answer.enum, value: answer.value });
      }
    }
    const changes = reviewed.paired.changes.map((change) => {
      if (change._tag !== "VirtualTableChanged") {
        return change;
      }
      const action = answers.get(idFor(change.before.identity))?.resolution.action;
      return action === "copy" || action === "rebuild" ? { ...change, rows: action } : change;
    });
    // Enum, trigger, sequence and comment changes depend on the renames the reviewer just decided.
    const renames = sequenceRenames(changes);
    const kept = changes.filter(
      (change) =>
        !/^(Comment|Enum|Policy|Privileges|PublicationMember|Rule|SecurityLabel|Sequence|Statistics|Trigger|Type)/.test(
          change._tag,
        ),
    );
    const leading = (change: (typeof kept)[number]) => /^(Namespace|Extension)/.test(change._tag);
    const accepted = enumRenames(reviewed.diff, answers);
    const collation = (change: (typeof kept)[number]) => change._tag.startsWith("Collation");
    const withRenames = [
      ...kept.filter(leading),
      ...diffEnums(before, after, accepted),
      ...kept.filter(collation),
      ...diffTypeObjects(before, after, {
        ...(accepted.attributes ? { attributes: accepted.attributes } : {}),
        ...(accepted.types ? { types: accepted.types } : {}),
      }),
      ...kept.filter((change) => !leading(change) && !collation(change)),
      ...diffRules(before, after, renames),
      ...diffPolicies(before, after, renames),
      ...diffStatistics(before, after, renames),
      ...diffTriggers(before, after, renames),
      ...diffSequences(before, after, renames),
    ];
    const resolved: DatabaseDiff = {
      changes: [
        ...withRenames,
        ...diffComments(before, after, withRenames),
        ...diffSecurityLabels(before, after, withRenames),
        ...diffPrivileges(before, after, withRenames),
        ...diffPublicationMembers(before, after, withRenames),
      ],
      ...(dropGuards.length ? { dropGuards } : {}),
      ...(migrations.length ? { migrations } : {}),
      ...(typeChanges.length ? { typeChanges } : {}),
    };
    return { decisions: { ...pending, decisions: [...answers.values()] }, diff: resolved };
  });

/** An entry of down's decisions line: up's format without the schema snapshots. */
export type DownDecision = (
  | Pick<TableMigrationDecision, "column" | "id" | "resolution" | "table">
  | Pick<EnumMigrationDecision, "enum" | "id" | "resolution" | "value">
  | Pick<TypeMigrationDecision, "attribute" | "id" | "resolution" | "type">
  | Pick<TypeChangeDecision, "column" | "id" | "kind" | "resolution" | "table">
) & { readonly kind?: TypeChangeDecision["kind"] };

const invertAlteration = (item: TableAlteration): TableAlteration => {
  if (item._tag === "ColumnAdded" || item._tag === "ColumnRemoved") {
    return { ...item, _tag: item._tag === "ColumnAdded" ? "ColumnRemoved" : "ColumnAdded" };
  }
  if (item._tag === "IndexAdded" || item._tag === "IndexRemoved") {
    return { ...item, _tag: item._tag === "IndexAdded" ? "IndexRemoved" : "IndexAdded" };
  }
  return { ...item, after: item.before, before: item.after } as TableAlteration;
};

/** The table and enum changes that undo a resolved diff, renames kept as renames. */
const invertDiff = (diff: DatabaseDiff): DatabaseDiff => ({
  changes: diff.changes.flatMap((change): DatabaseDiff["changes"] => {
    switch (change._tag) {
      case "TableAdded":
        return [{ ...change, _tag: "TableRemoved" }];
      case "TableRemoved":
        return [{ ...change, _tag: "TableAdded" }];
      case "TableChanged":
      case "TableRenamed":
        return [
          {
            ...change,
            after: change.before,
            before: change.after,
            changes: change.changes.map(invertAlteration),
            table: change.after.identity,
          },
        ];
      case "EnumAdded":
        return [{ ...change, _tag: "EnumRemoved" }];
      case "EnumRemoved":
        return [{ ...change, _tag: "EnumAdded" }];
      case "EnumRenamed":
      case "EnumChanged":
        return [
          {
            ...change,
            after: change.before,
            before: change.after,
            values: change.values.map((label) => ({ after: label.before, before: label.after })),
          },
        ];
      case "VirtualTableAdded":
        return [{ ...change, _tag: "VirtualTableRemoved" }];
      case "VirtualTableRemoved":
        return [{ ...change, _tag: "VirtualTableAdded" }];
      case "VirtualTableChanged":
      case "VirtualTableRenamed":
        // Up's `rows` is not down's answer.
        return [{ _tag: change._tag, after: change.before, before: change.after }];
      case "TypeAdded":
        return [{ ...change, _tag: "TypeRemoved" }];
      case "TypeRemoved":
        return [{ ...change, _tag: "TypeAdded" }];
      case "TypeRenamed":
      case "TypeChanged": {
        const { attributeRenames, ...rest } = change;
        return [
          {
            ...rest,
            after: change.before,
            before: change.after,
            ...(attributeRenames
              ? {
                  attributeRenames: new Map(
                    [...attributeRenames].map(([from, to]) => [to, from] as const),
                  ),
                }
              : {}),
          },
        ];
      }
      default:
        return [];
    }
  }),
});

/**
 * Down's label questions: a renamed label is neither a removal nor a candidate. An enum type holds
 * no data, so down does not ask about it.
 */
const downEnumQuestions = (
  question: EnumMigrationDecision,
  diff: DatabaseDiff,
): EnumMigrationDecision[] => {
  const { value } = question;
  if (value === undefined) {
    return [];
  }
  const change = diff.changes.find(
    (item) =>
      (item._tag === "EnumRenamed" || item._tag === "EnumChanged") &&
      equal(item.before.identity, question.enum),
  );
  const renames = change && "values" in change ? change.values : [];
  return renames.some((label) => label.before === value)
    ? []
    : [
        {
          ...question,
          candidates: question.candidates.filter(
            (candidate) => !renames.some((label) => label.after === candidate),
          ),
        },
      ];
};

/**
 * Down's attribute questions: a renamed attribute is neither a removal nor a candidate, and a type
 * holds no data, so down does not ask about the type itself.
 */
const downTypeQuestions = (
  question: TypeMigrationDecision,
  diff: DatabaseDiff,
): TypeMigrationDecision[] => {
  const { attribute } = question;
  if (attribute === undefined) {
    return [];
  }
  const change = diff.changes.find(
    (item) =>
      (item._tag === "TypeRenamed" || item._tag === "TypeChanged") &&
      equal(item.before.identity, question.type),
  );
  const renames = change && "attributeRenames" in change ? change.attributeRenames : undefined;
  const targets = new Set(renames?.values());
  return renames?.has(attribute)
    ? []
    : [
        {
          ...question,
          candidates: question.candidates.filter((candidate) => !targets.has(candidate)),
        },
      ];
};

/**
 * Down's pre-filled answer about a virtual table (decision F): up's `copy` or `rebuild` reversed,
 * the guard when offered, `drop` otherwise. `up` is up's resolved diff.
 */
const virtualDefault = (question: TableMigrationDecision, up: DatabaseDiff) => {
  const offered = question.answers ?? [];
  const change = up.changes.find((item) => {
    if (item._tag === "VirtualTableAdded" || item._tag === "VirtualTableRemoved") {
      return equal(item.virtualTable.identity, question.table);
    }
    return (
      (item._tag === "VirtualTableChanged" || item._tag === "VirtualTableRenamed") &&
      equal(item.before.identity, question.table)
    );
  });
  // No change of up's names a table that only down recreates.
  const rows =
    change === undefined
      ? downOnlyRows(offered)
      : change._tag === "VirtualTableChanged"
        ? change.rows
        : undefined;
  return rows && offered.includes(rows)
    ? rows
    : (["drop_if_empty", "drop"] as const).find((action) => offered.includes(action));
};

/**
 * Resolves up, then asks about its diff inverted (ADR 0047 Decision 6). `defaults` holds the entries
 * `generate` pre-fills.
 */
const reviewDown = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  up: unknown,
  typeChange?: TypeChangeSupport,
) =>
  Effect.map(
    resolveMigrationDecisions(before, after, up, typeChange),
    ({ decisions: resolved, diff }) => {
      const inverted = reviewedDiff(invertDiff(diff), after, before, typeChange);
      const schemas = { after: before, before: after };
      const enumPart = invertedEnumRenames(
        diff.changes.flatMap((change) =>
          change._tag === "EnumRenamed" || change._tag === "EnumChanged" ? [change] : [],
        ),
      );
      const typePart = invertedTypeRenames(
        diff.changes.filter(
          (change): change is TypeObjectChange =>
            change._tag === "TypeRenamed" || change._tag === "TypeChanged",
        ),
      );
      const renames: EnumRenames | undefined =
        enumPart || typePart
          ? { enums: new Map(), values: new Map(), ...enumPart, ...typePart }
          : undefined;
      const removals = questions(inverted, undefined, typeChange).flatMap<RemovalDecision>(
        (question) =>
          "enum" in question
            ? downEnumQuestions(question, inverted)
            : "type" in question
              ? downTypeQuestions(question, inverted)
              : [question],
      );
      const reviews = typeChangeReviews(inverted, schemas, typeChange, "all", renames);
      const defaults: DownDecision[] = removals.flatMap((question): DownDecision[] => {
        if ("enum" in question || "type" in question) {
          return [];
        }
        const action = question.answers ? virtualDefault(question, diff) : "drop_if_empty";
        return action
          ? [
              {
                ...(question.column === undefined ? {} : { column: question.column }),
                id: question.id,
                resolution: { action },
                table: question.table,
              },
            ]
          : [];
      });
      for (const { change, questions: asked } of reviews) {
        // `change.after` is the parent's column, which up's answer names.
        const migrated = diff.typeChanges?.some(
          (answer) =>
            answer.migrate &&
            answer.column === change.after.column.name &&
            equal(answer.table, change.after.table.identity),
        );
        if (migrated) {
          defaults.push(
            ...asked.map(({ column, id, kind, table }): DownDecision => ({
              column,
              id,
              kind,
              resolution: { action: "migrate" },
              table,
            })),
          );
        }
      }
      const pending: MigrationDecisions = {
        ...schemas,
        decisions: [...removals, ...reviews.flatMap((review) => review.questions)],
        version: 1,
      };
      return { defaults, pending, renames, up: resolved.decisions };
    },
  );

/**
 * The entries `generate` pre-fills on down's decisions line: `drop_if_empty` for what up added and
 * `migrate` for the columns up retyped with `migrate`. Questions without a default are left out.
 */
export const prepareDownDecisions = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  up?: unknown,
  typeChange?: TypeChangeSupport,
) => Effect.map(reviewDown(before, after, up, typeChange), (review) => review.defaults);

const downSubject = (question: MigrationDecision) => {
  if ("type" in question) {
    return `attribute ${JSON.stringify(question.attribute)} of ${qualifiedName(question.type)}`;
  }
  if ("enum" in question) {
    return `value ${quoted(question.value!)} of ${qualifiedName(question.enum)}`;
  }
  const table = qualifiedName(question.table);
  if (question.column === undefined) {
    return `table ${table}`;
  }
  const column = `column ${table}.${question.column}`;
  return "kind" in question ? `${column}, ${question.kind}` : column;
};

const renameName = (decision: MigrationDecision) => {
  if ("kind" in decision || decision.resolution.action !== "rename") {
    return [];
  }
  const { target } = decision.resolution;
  if ("type" in decision) {
    const name = qualifiedName(decision.type);
    return [
      decision.attribute === undefined
        ? `type ${name} to ${target}`
        : `attribute ${JSON.stringify(decision.attribute)} of ${name} to ${JSON.stringify(target)}`,
    ];
  }
  if ("enum" in decision) {
    const name = qualifiedName(decision.enum);
    return [
      decision.value === undefined
        ? `type ${name} to ${target}`
        : `value ${quoted(decision.value)} of ${name} to ${quoted(target)}`,
    ];
  }
  const table = qualifiedName(decision.table);
  return [
    decision.column === undefined
      ? `table ${table} to ${target}`
      : `column ${table}.${decision.column} to ${target}`,
  ];
};

/** What an author needs to correct an id: down's questions, and the renames they follow. */
const downIdHelp = (pending: MigrationDecisions, up: readonly MigrationDecision[]): string => {
  const listed = pending.decisions.length
    ? `Down's decision ids are: ${pending.decisions
        .map((question) => `${question.id} (${downSubject(question)})`)
        .join(", ")}.`
    : "Down has no decision questions.";
  const renames = up.flatMap(renameName);
  return renames.length
    ? `${listed} Down's ids follow up's renames: ${renames.join(", ")}.`
    : listed;
};

/**
 * Validates down's untrusted decisions document against down's questions and returns its entries.
 * An absent entry is not an error; a `migrate` on a type change also answers the column's other
 * question.
 */
export const resolveDownDecisions = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  up: unknown,
  supplied: unknown,
  typeChange?: TypeChangeSupport,
) =>
  Effect.gen(function* () {
    const review = yield* reviewDown(before, after, up, typeChange);
    const { pending } = review;
    const fail = (message: string) => Effect.fail(new MigrationDecisionError({ message, pending }));
    if (!isRecord(supplied) || supplied.version !== 1 || !Array.isArray(supplied.decisions)) {
      return yield* fail("Expected a version 1 migration decision document.");
    }
    const expected = new Map(pending.decisions.map((item) => [item.id, item]));
    const ids = new Set<string>();
    for (const input of supplied.decisions) {
      if (!isRecord(input) || typeof input.id !== "string") {
        return yield* fail(`Each down decision needs an id. ${downIdHelp(pending, review.up)}`);
      }
      const question = expected.get(input.id);
      if (!question) {
        return yield* fail(`Unknown down decision: ${input.id}. ${downIdHelp(pending, review.up)}`);
      }
      if (ids.has(input.id)) {
        return yield* fail(`Duplicate down decision: ${input.id}`);
      }
      // `readAnswers` compares the rest of the subject.
      if (!("kind" in question) && input.kind !== undefined) {
        return yield* fail(`Decision identity changed: ${input.id}`);
      }
      ids.add(input.id);
    }
    const migrated = migratedTypeChanges(pending.decisions, supplied.decisions);
    const answers = yield* readAnswers(
      {
        ...pending,
        decisions: pending.decisions.filter((item) => ids.has(item.id) || migrated.has(item.id)),
      },
      supplied.decisions,
      false,
      typeChange,
      review.renames,
      true,
    );
    return [...answers.values()].map((answer): DownDecision => {
      const { candidates: _, question: __, ...rest } = answer;
      if ("answers" in rest) {
        const { answers: ___, ...entry } = rest;
        return entry;
      }
      return rest;
    });
  });
