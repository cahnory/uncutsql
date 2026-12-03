import { Data, Effect } from "effect";

import { decodeDatabaseSchema } from "./decode.ts";
import {
  compareTable,
  constraintsEqual,
  diffComments,
  diffDatabases,
  diffEnums,
  diffSequences,
  diffTriggers,
  sequenceRenames,
} from "./diff.ts";
import type {
  DatabaseDiff,
  DropGuard,
  EnumChange,
  EnumRenames,
  TableAlteration,
  TableChange,
} from "./diff.ts";
import { schemaValueEqual, tableKey } from "./model.ts";
import type { DatabaseSchema, SchemaValue, TableIdentity } from "./model.ts";

interface DecisionQuestion {
  /** Added names, column keys or enum labels, not guesses: none is selected automatically. */
  readonly candidates: readonly string[];
  readonly id: string;
  readonly question: string;
  readonly resolution:
    | { readonly action: "pending" }
    | { readonly action: "drop_if_empty" | "drop" }
    | { readonly action: "rename"; readonly target: string };
}
/** A removed table, or a removed column when `column` is set. */
export interface TableMigrationDecision extends DecisionQuestion {
  readonly column?: string;
  readonly table: TableIdentity;
}
/** A removed enum, or a removed label when `value` is set. `drop_if_empty` does not apply. */
export interface EnumMigrationDecision extends DecisionQuestion {
  /** The enum's identity before the migration. */
  readonly enum: TableIdentity;
  readonly value?: string;
}
export type MigrationDecision = TableMigrationDecision | EnumMigrationDecision;
export interface MigrationDecisions {
  readonly after: DatabaseSchema;
  readonly before: DatabaseSchema;
  readonly decisions: readonly MigrationDecision[];
  readonly version: 1;
}
export class MigrationDecisionError extends Data.TaggedError("MigrationDecisionError")<{
  readonly message: string;
  readonly pending: MigrationDecisions;
}> {}
const equal = (a: unknown, b: unknown) => schemaValueEqual(a as SchemaValue, b as SchemaValue);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const idFor = (table: TableIdentity, column?: string) =>
  JSON.stringify([tableKey(table), column ?? null]);
const renamedColumnId = (source: TableIdentity, target: TableIdentity, column: string) =>
  JSON.stringify([tableKey(source), tableKey(target), column]);
const columnId = (change: Extract<TableChange, { before: unknown }>, column: string) =>
  change._tag === "TableRenamed"
    ? renamedColumnId(change.before.identity, change.after.identity, column)
    : idFor(change.table, column);
const enumId = (identity: TableIdentity) => JSON.stringify(["enum", tableKey(identity)]);
// A kept enum has the same source and target.
const valueId = (source: TableIdentity, target: TableIdentity, value: string) =>
  JSON.stringify(["enum", tableKey(source), tableKey(target), value]);
const enumLabel = (identity: TableIdentity) =>
  [identity.catalog, identity.schema, identity.name].filter((part) => part !== undefined).join(".");
const quoted = (value: string) => `'${JSON.stringify(value).slice(1, -1)}'`;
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
            question: `Drop type ${enumLabel(identity)}, or rename it to an added type?`,
            resolution: { action: "pending" },
          },
        ]
      : [];
  }
  const { after, before } = change;
  const candidates = missingFrom(after.values, before.values);
  return candidates.length
    ? missingFrom(before.values, after.values).map((value) => ({
        candidates,
        enum: before.identity,
        id: valueId(before.identity, after.identity, value),
        question: `Rename value ${quoted(value)} of ${enumLabel(before.identity)} to an added value?`,
        resolution: { action: "pending" },
        value,
      }))
    : [];
};
const questions = (diff: DatabaseDiff): readonly MigrationDecision[] =>
  diff.changes.flatMap<MigrationDecision>((change) => {
    if (
      change._tag === "EnumAdded" ||
      change._tag === "EnumRemoved" ||
      change._tag === "EnumRenamed" ||
      change._tag === "EnumChanged"
    ) {
      return enumQuestions(change, diff);
    }
    if (change._tag === "TableRemoved") {
      const candidates = diff.changes.flatMap((item) =>
        item._tag === "TableAdded" &&
        item.table.catalog === change.table.catalog &&
        item.table.schema === change.table.schema
          ? [item.table.name]
          : [],
      );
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
    return change.changes
      .filter((item) => item._tag === "ColumnRemoved")
      .map((item) => ({
        candidates,
        column: item.column.key,
        id: columnId(change, item.column.key),
        question: candidates.length
          ? `Drop column ${JSON.stringify(item.column.name)} in ${tableKey(change.table)}, or rename it to an added column?`
          : `Drop column ${JSON.stringify(item.column.name)} in ${tableKey(change.table)}?`,
        resolution: { action: "pending" },
        table: change.table,
      }));
  });
export const prepareMigrationDecisions = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.map(diffDatabases(before, after), (diff) => ({
    after,
    before,
    decisions: questions(diff),
    version: 1 as const,
  }));

const readAnswers = (
  pending: MigrationDecisions,
  inputs: readonly unknown[],
  allowPending: boolean,
) =>
  Effect.gen(function* () {
    const fail = (message: string) => Effect.fail(new MigrationDecisionError({ message, pending }));
    const expected = new Map(pending.decisions.map((item) => [item.id, item]));
    const answers = new Map<string, MigrationDecision>();
    const targets = new Set<string>();
    for (const input of inputs) {
      if (!record(input) || typeof input.id !== "string") {
        return yield* fail("Each decision needs its original id.");
      }
      const question = expected.get(input.id);
      if (!question || answers.has(input.id)) {
        return yield* fail(`Unknown or duplicate decision: ${input.id}`);
      }
      const sameSubject =
        "enum" in question
          ? input.table === undefined &&
            input.column === undefined &&
            equal(input.enum, question.enum) &&
            input.value === question.value
          : input.enum === undefined &&
            input.value === undefined &&
            equal(input.table, question.table) &&
            input.column === question.column;
      if (!sameSubject) {
        return yield* fail(`Decision identity changed: ${input.id}`);
      }
      const resolution = input.resolution;
      if (
        allowPending &&
        record(resolution) &&
        resolution.action === "pending" &&
        Object.keys(resolution).length === 1
      ) {
        answers.set(input.id, question);
        continue;
      }
      if (!record(resolution) || resolution.action === "pending") {
        return yield* fail(`Unresolved decision: ${question.question}`);
      }
      if (
        (resolution.action === "drop" ||
          (resolution.action === "drop_if_empty" && !("enum" in question))) &&
        Object.keys(resolution).length === 1
      ) {
        answers.set(input.id, { ...question, resolution: { action: resolution.action } });
      } else if (
        resolution.action === "rename" &&
        Object.keys(resolution).length === 2 &&
        typeof resolution.target === "string" &&
        question.candidates.includes(resolution.target)
      ) {
        const [kind, target] =
          "enum" in question
            ? question.value === undefined
              ? ["enums", enumId({ ...question.enum, name: resolution.target })]
              : ["values", valueId(question.enum, question.enum, resolution.target)]
            : question.column === undefined
              ? ["tables", idFor({ ...question.table, name: resolution.target })]
              : ["columns", idFor(question.table, resolution.target)];
        if (targets.has(target)) {
          return yield* fail(`Multiple source ${kind} map to ${resolution.target}.`);
        }
        targets.add(target);
        answers.set(input.id, {
          ...question,
          resolution: { action: "rename", target: resolution.target },
        });
      } else {
        return yield* fail(`Invalid resolution for ${question.question}`);
      }
    }
    if (answers.size !== expected.size) {
      return yield* fail(
        "Missing migration decisions: every removal requires an explicit resolution.",
      );
    }
    return answers;
  });

// Pair tables and enums first. Only then can their removed columns and labels become questions.
const expandRenames = (diff: DatabaseDiff, answers: ReadonlyMap<string, MigrationDecision>) => {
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
  const renames: (TableChange | EnumChange)[] = [];
  const consumed = new Set<DatabaseDiff["changes"][number]>();
  for (const source of diff.changes) {
    if (source._tag === "TableRemoved") {
      const choice = answers.get(idFor(source.table))?.resolution;
      if (choice?.action !== "rename") {
        continue;
      }
      const target = tables.get(tableKey({ ...source.table, name: choice.target }))!;
      consumed.add(source).add(target);
      renames.push({
        _tag: "TableRenamed",
        after: target.definition,
        before: source.definition,
        changes: compareTable(source.definition, target.definition),
        table: source.table,
      });
    } else if (source._tag === "EnumRemoved") {
      const identity = source.enum.identity;
      const choice = answers.get(enumId(identity))?.resolution;
      if (choice?.action !== "rename") {
        continue;
      }
      const target = enums.get(tableKey({ ...identity, name: choice.target }))!;
      consumed.add(source).add(target);
      renames.push({ _tag: "EnumRenamed", after: target.enum, before: source.enum, values: [] });
    }
  }
  const changes = diff.changes.filter((item) => !consumed.has(item));
  return { diff: { changes: [...changes, ...renames] }, nested: questions({ changes: renames }) };
};

// Whether a nested question was issued for another pairing that the same root question offers.
const issuedForPairing = (pending: MigrationDecisions, input: Record<string, unknown>) =>
  pending.decisions.some((parent) => {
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
    const column = input.column;
    return (
      parent.column === undefined &&
      typeof column === "string" &&
      equal(parent.table, input.table) &&
      parent.candidates.some(
        (name) => input.id === renamedColumnId(parent.table, { ...parent.table, name }, column),
      )
    );
  });

const reviewAnswers = (
  pending: MigrationDecisions,
  diff: DatabaseDiff,
  inputs: readonly unknown[],
  merging: boolean,
) =>
  Effect.gen(function* () {
    const rootIds = new Set(pending.decisions.map((item) => item.id));
    const roots = inputs.filter(
      (input) => record(input) && typeof input.id === "string" && rootIds.has(input.id),
    );
    const rootAnswers = yield* readAnswers(pending, roots, merging);
    const expanded = expandRenames(diff, rootAnswers);
    const review = { ...pending, decisions: [...rootAnswers.values(), ...expanded.nested] };
    const expected = new Set(review.decisions.map((item) => item.id));
    // Drop questions issued for an earlier pairing when a reviewer edits the parent.
    const current = inputs.filter(
      (input) =>
        !merging ||
        !record(input) ||
        typeof input.id !== "string" ||
        expected.has(input.id) ||
        !issuedForPairing(pending, input),
    );
    const ids = new Set(current.flatMap((input) => (record(input) ? [input.id] : [])));
    const missing = expanded.nested.filter((item) => !ids.has(item.id));
    if (!merging && missing.length) {
      const required = missing.some((item) => "enum" in item)
        ? "Enum rename requires value decisions"
        : "Table rename requires column decisions";
      return yield* Effect.fail(
        new MigrationDecisionError({
          message: `${required}. Run --merge-decisions to review them.`,
          pending: review,
        }),
      );
    }
    const answers = yield* readAnswers(review, [...current, ...missing], merging);
    return { answers, diff: expanded.diff };
  });

/** The enum and value renames that the reviewer accepted. */
const enumRenames = (
  diff: DatabaseDiff,
  answers: ReadonlyMap<string, MigrationDecision>,
): EnumRenames => {
  const enums = new Map<string, TableIdentity>();
  const values = new Map<string, ReadonlyMap<string, string>>();
  for (const change of diff.changes) {
    if (change._tag !== "EnumRenamed" && change._tag !== "EnumChanged") {
      continue;
    }
    const { after, before } = change;
    const key = tableKey(before.identity);
    if (change._tag === "EnumRenamed") {
      enums.set(key, after.identity);
    }
    values.set(
      key,
      new Map(
        before.values.flatMap((value) => {
          const choice = answers.get(valueId(before.identity, after.identity, value))?.resolution;
          return choice?.action === "rename" ? [[value, choice.target] as const] : [];
        }),
      ),
    );
  }
  return { enums, values };
};

/** Refresh the questions and snapshots, carrying forward applicable reviewed choices. */
export const mergeMigrationDecisions = (fresh: MigrationDecisions, previous: unknown) =>
  Effect.gen(function* () {
    if (!record(previous) || previous.version !== 1 || !Array.isArray(previous.decisions)) {
      return yield* Effect.fail(
        new MigrationDecisionError({
          message: "Expected a version 1 migration decision document.",
          pending: fresh,
        }),
      );
    }
    const before = yield* decodeDatabaseSchema(previous.before);
    const after = yield* decodeDatabaseSchema(previous.after);
    const originalDiff = yield* diffDatabases(before, after);
    const original = { after, before, decisions: questions(originalDiff), version: 1 as const };
    const { answers } = yield* reviewAnswers(original, originalDiff, previous.decisions, true);
    const carry = (question: MigrationDecision) => {
      const resolution = answers.get(question.id)?.resolution;
      if (
        !resolution ||
        (resolution.action === "rename" && !question.candidates.includes(resolution.target))
      ) {
        return question;
      }
      return { ...question, resolution };
    };
    const freshDiff = yield* diffDatabases(fresh.before, fresh.after);
    const roots = questions(freshDiff).map(carry);
    const expanded = expandRenames(freshDiff, new Map(roots.map((item) => [item.id, item])));
    return { ...fresh, decisions: [...roots, ...expanded.nested.map(carry)] };
  });

/** Validate untrusted JSON and resolve intent against fresh comparison results. */
export const resolveMigrationDecisions = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  supplied?: unknown,
) =>
  Effect.gen(function* () {
    const diff = yield* diffDatabases(before, after);
    const pending: MigrationDecisions = { after, before, decisions: questions(diff), version: 1 };
    const fail = (message: string) => Effect.fail(new MigrationDecisionError({ message, pending }));
    if (supplied === undefined) {
      if (pending.decisions.length) {
        return yield* fail(
          "Unresolved migration decisions. Prepare a decision file and resolve each removal before planning.",
        );
      }
      return { decisions: pending, diff };
    }
    if (!record(supplied) || supplied.version !== 1 || !Array.isArray(supplied.decisions)) {
      return yield* fail("Expected a version 1 migration decision document.");
    }
    if (!equal(supplied.before, before) || !equal(supplied.after, after)) {
      return yield* fail(
        "Stale migration decisions: source or target schema changed. Prepare a new decision file.",
      );
    }
    const reviewed = yield* reviewAnswers(pending, diff, supplied.decisions, false);
    const answers = reviewed.answers;
    const dropGuards: DropGuard[] = [];
    const changes = reviewed.diff.changes.map((change) => {
      if (!("changes" in change)) {
        if (
          change._tag === "TableRemoved" &&
          answers.get(idFor(change.table))?.resolution.action === "drop_if_empty"
        ) {
          dropGuards.push({ table: change.table });
        }
        return change;
      }
      const renamedTargets = new Set<string>();
      const changes: TableAlteration[] = [];
      for (const item of change.changes) {
        if (item._tag !== "ColumnRemoved") {
          continue;
        }
        const answer = answers.get(columnId(change, item.column.key))!;
        if (answer.resolution.action === "drop_if_empty") {
          dropGuards.push({ column: item.column.name, table: change.table });
        }
        if (answer.resolution.action !== "rename") {
          continue;
        }
        const targetKey = answer.resolution.target;
        const afterColumn = change.after.columns.find((column) => column.key === targetKey)!;
        renamedTargets.add(afterColumn.key);
        const fields: ("dataType" | "constraints")[] = [];
        if (!equal(item.column.dataType, afterColumn.dataType)) {
          fields.push("dataType");
        }
        if (!constraintsEqual(item.column.constraints, afterColumn.constraints)) {
          fields.push("constraints");
        }
        changes.push({ _tag: "ColumnRenamed", after: afterColumn, before: item.column, fields });
      }
      return {
        ...change,
        changes: [
          ...changes,
          ...change.changes.filter(
            (item) =>
              !(item._tag === "ColumnAdded" && renamedTargets.has(item.column.key)) &&
              !(
                item._tag === "ColumnRemoved" &&
                answers.get(columnId(change, item.column.key))?.resolution.action === "rename"
              ),
          ),
        ],
      };
    });
    // Enum, trigger, sequence and comment changes depend on the renames the reviewer just decided.
    const renames = sequenceRenames(changes);
    const kept = changes.filter((change) => !/^(Comment|Enum|Sequence|Trigger)/.test(change._tag));
    const leading = (change: (typeof kept)[number]) => /^(Namespace|Extension)/.test(change._tag);
    const withRenames = [
      ...kept.filter(leading),
      ...diffEnums(before, after, enumRenames(reviewed.diff, answers)),
      ...kept.filter((change) => !leading(change)),
      ...diffTriggers(before, after, renames),
      ...diffSequences(before, after, renames),
    ];
    const resolved: DatabaseDiff = {
      changes: [...withRenames, ...diffComments(before, after, withRenames)],
      ...(dropGuards.length ? { dropGuards } : {}),
    };
    return { decisions: { ...pending, decisions: [...answers.values()] }, diff: resolved };
  });
