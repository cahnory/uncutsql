import { select, text } from "@clack/prompts";
import { Effect, Result, Schema } from "effect";

import { mergeMigrationDecisions, tableKey, validateTypeChangeFallback } from "@uncutsql/core";
import type {
  EnumMigrationDecision,
  ExternalChange,
  MigrationDecision,
  MigrationDecisions,
  TableMigrationDecision,
  TypeChangeDecision,
  TypeChangeSupport,
  TypeMigrationDecision,
} from "@uncutsql/core";

import { describeExternalChange } from "../generate.ts";
import { parseExactJsonc } from "../json.ts";
import { GenerationError } from "../lock.ts";
import { style } from "../terminal.ts";
import { PromptError, promptIO } from "./conversation.ts";
import type { Conversation } from "./conversation.ts";

type RemovalDecision = TableMigrationDecision | EnumMigrationDecision | TypeMigrationDecision;
const isJson = Schema.is(Schema.Json);

const migrateChoice = {
  label: "Migrate: carry the data with statements written in the draft",
  value: { action: "migrate" as const },
};
/** ADR 0047 Decision 1.3. */
const migratePromise =
  "You promise to carry this data. Finalize checks that a statement writes something read from it, not that nothing is lost.";

export const selectResolution = <A>(
  question: string,
  choices: readonly { label: string; value: A }[],
  preselectFirst: boolean,
  ui: Conversation,
  cancelling = { label: "Cancel generation", message: "Generation cancelled." },
): Effect.Effect<A, PromptError> =>
  Effect.gen(function* () {
    const cancel = new PromptError({ message: cancelling.message });
    if (!ui.line) {
      const cancelIndex = choices.length;
      const selected = yield* ui.answer(
        yield* promptIO(() =>
          select({
            initialValue: preselectFirst ? 0 : cancelIndex,
            message: question,
            options: [
              ...choices.map(({ label }, value) => ({ label, value })),
              { label: cancelling.label, value: cancelIndex },
            ],
            output: ui.output,
          }),
        ),
      );
      if (selected === cancelIndex) {
        return yield* cancel;
      }
      return choices[selected]!.value;
    }
    ui.output.write(`\n${question}\n`);
    choices.forEach(({ label }, index) => ui.output.write(`  ${index + 1}) ${label}\n`));
    while (true) {
      const answer = yield* ui.answer(yield* ui.line(`Choose 1-${choices.length} (q to cancel): `));
      if (answer.toLowerCase() === "q") {
        return yield* cancel;
      }
      const choice = /^\d+$/.test(answer) ? choices[Number(answer) - 1] : undefined;
      if (choice) {
        return choice.value;
      }
      ui.output.write("Enter one of the listed numbers.\n");
    }
  });

const chooseTypeChangeResolution = (
  item: TypeChangeDecision,
  review: MigrationDecisions,
  typeChange: TypeChangeSupport,
  ui: Conversation,
): Effect.Effect<TypeChangeDecision["resolution"], PromptError> =>
  Effect.gen(function* () {
    if (item.kind === "type_change_loss") {
      const action = yield* selectResolution<"guard" | "accept_loss" | "migrate">(
        item.question,
        [
          { label: "Guard: abort if any value would lose information", value: "guard" },
          { label: "Accept the loss", value: "accept_loss" },
          { label: migrateChoice.label, value: "migrate" },
        ],
        true,
        ui,
      );
      return { action };
    }
    const action = yield* selectResolution<"accept_failure" | "fallback" | "migrate">(
      item.question,
      [
        { label: "Accept failure: abort if any value cannot convert", value: "accept_failure" },
        { label: "Replace values that cannot convert with a literal", value: "fallback" },
        { label: migrateChoice.label, value: "migrate" },
      ],
      true,
      ui,
    );
    if (action !== "fallback") {
      return { action };
    }
    while (true) {
      const message = "Fallback literal as JSON";
      const input = yield* ui.answer(
        ui.line
          ? yield* ui.line(`${message}: `)
          : yield* promptIO(() => text({ message, output: ui.output })),
      );
      const parsed = yield* Effect.result(parseExactJsonc(input));
      if (Result.isFailure(parsed)) {
        ui.output.write(`Invalid JSON: ${parsed.failure.message}\n`);
        continue;
      }
      const literal = parsed.success;
      if (!isJson(literal)) {
        ui.output.write("Invalid JSON literal. Numbers must be finite.\n");
        continue;
      }
      const reason = validateTypeChangeFallback(review, item, literal, typeChange);
      if (reason === undefined) {
        return { fallback: { literal } };
      }
      ui.output.write(`${reason}\n`);
    }
  });

const virtualChoices = [
  { action: "drop_if_empty", label: "Drop only if the table is empty" },
  { action: "drop", label: style("red", "Drop and discard any data") },
  { action: "copy", label: "Copy the rows into the recreated table" },
  { action: "rebuild", label: "Rebuild the index from the external content source" },
] as const;

const chooseRemovalResolution = (
  item: RemovalDecision,
  candidates: readonly string[],
  supportsDropGuards: boolean,
  ui: Conversation,
) => {
  const choices: { label: string; value: RemovalDecision["resolution"] }[] = [];
  // Enums and composite types hold no rows, so there is nothing to guard.
  const answers = "answers" in item ? item.answers : undefined;
  const guarded =
    supportsDropGuards &&
    !("enum" in item || "type" in item) &&
    answers?.includes("drop_if_empty") !== false;
  if ("type" in item) {
    choices.push({
      label: style("red", item.attribute === undefined ? "Drop the type" : "Drop the attribute"),
      value: { action: "drop" },
    });
  } else if ("enum" in item) {
    choices.push({
      label: style("red", item.value === undefined ? "Drop the type" : "Remove the value"),
      value: { action: "drop" },
    });
  } else if (answers) {
    for (const { action, label } of virtualChoices) {
      if (answers.includes(action) && (action !== "drop_if_empty" || guarded)) {
        choices.push({ label, value: { action } });
      }
    }
  } else {
    if (guarded) {
      choices.push({
        label:
          item.column === undefined
            ? "Drop only if the table is empty"
            : "Drop only if every value is NULL",
        value: { action: "drop_if_empty" },
      });
    }
    choices.push({
      label: style("red", "Drop and discard any data"),
      value: { action: "drop" },
    });
  }
  for (const target of candidates) {
    choices.push({
      label: `Rename to ${JSON.stringify(target)}`,
      value: { action: "rename", target },
    });
  }
  // Last, so that the numbers of the other choices do not depend on it.
  if (
    !("type" in item) &&
    (!("enum" in item) || item.value !== undefined) &&
    answers?.includes("migrate") !== false
  ) {
    choices.push(migrateChoice);
  }

  return selectResolution(item.question, choices, guarded, ui);
};

// Two sources of one kind and scope cannot take the same name.
const claimKey = (item: RemovalDecision, name: string) => {
  if ("type" in item) {
    return item.attribute === undefined
      ? JSON.stringify(["type", tableKey({ ...item.type, name })])
      : JSON.stringify(["attribute", tableKey(item.type), name]);
  }
  if ("enum" in item) {
    return item.value === undefined
      ? JSON.stringify(["enum", tableKey({ ...item.enum, name })])
      : JSON.stringify(["value", tableKey(item.enum), name]);
  }
  return item.column === undefined
    ? JSON.stringify(["table", tableKey({ ...item.table, name })])
    : JSON.stringify(["column", tableKey(item.table), name]);
};

export const chooseResolution = (
  item: MigrationDecision,
  review: MigrationDecisions,
  claimed: Set<string>,
  supportsDropGuards: boolean,
  ui: Conversation,
  typeChange?: TypeChangeSupport,
): Effect.Effect<MigrationDecision, PromptError | GenerationError> =>
  Effect.gen(function* () {
    if ("kind" in item) {
      if (!typeChange) {
        return yield* new GenerationError({
          message: "Type-change decisions require dialect type-change support.",
        });
      }
      const resolution = yield* chooseTypeChangeResolution(item, review, typeChange, ui);
      if (resolution.action === "migrate") {
        ui.output.write(`${migratePromise}\n`);
      }
      return { ...item, resolution };
    }
    const candidates = item.candidates.filter((name) => !claimed.has(claimKey(item, name)));
    const resolution = yield* chooseRemovalResolution(item, candidates, supportsDropGuards, ui);
    if (resolution.action === "rename") {
      claimed.add(claimKey(item, resolution.target));
    } else if (resolution.action === "migrate") {
      ui.output.write(`${migratePromise}\n`);
    }
    // Only a virtual table question offers `copy` and `rebuild`.
    return { ...item, resolution } as MigrationDecision;
  });

// The loss and failure questions of one column share this key.
const columnKey = (item: TypeChangeDecision) => JSON.stringify([tableKey(item.table), item.column]);

export const promptDecisions = (
  fresh: MigrationDecisions,
  supportsDropGuards: boolean,
  ui: Conversation,
  typeChange?: TypeChangeSupport,
  generated?: Parameters<typeof mergeMigrationDecisions>[3],
) =>
  Effect.gen(function* () {
    const claimed = new Set<string>();
    let review = fresh;
    while (review.decisions.some((item) => item.resolution.action === "pending")) {
      const decisions: MigrationDecision[] = [];
      // Columns whose type change is answered `migrate`, which covers both of their questions.
      const migrated = new Set<string>();
      for (const item of review.decisions) {
        if ("kind" in item && item.resolution.action === "migrate") {
          migrated.add(columnKey(item));
        }
      }
      for (const item of review.decisions) {
        if (
          item.resolution.action !== "pending" ||
          ("kind" in item && migrated.has(columnKey(item)))
        ) {
          decisions.push(item);
          continue;
        }
        const answered = yield* chooseResolution(
          item,
          review,
          claimed,
          supportsDropGuards,
          ui,
          typeChange,
        );
        if ("kind" in answered && answered.resolution.action === "migrate") {
          migrated.add(columnKey(answered));
        }
        decisions.push(answered);
      }
      // Replaces the answer already given to the other question of a migrated column.
      const recorded = decisions.map((item) =>
        "kind" in item && migrated.has(columnKey(item))
          ? { ...item, resolution: { action: "migrate" as const } }
          : item,
      );
      review = yield* mergeMigrationDecisions(
        fresh,
        { ...review, decisions: recorded },
        typeChange,
        generated,
      );
    }
    return review;
  });

/** Lists the new or changed externals; declining or ending the input answers no. */
export const confirmExternals = (changes: readonly ExternalChange[], ui: Conversation) =>
  Effect.suspend(() => {
    ui.output.write("\nExternals to write to the lock:\n");
    for (const item of changes) {
      ui.output.write(`  ${describeExternalChange(item)}\n`);
    }
    return ui.confirm("Do they match the database?", true);
  });
