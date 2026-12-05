import type { Option } from "@clack/prompts";
import { select } from "@clack/prompts";
import { Effect } from "effect";

import { mergeMigrationDecisions, tableKey } from "@uncutsql/core";
import type {
  EnumMigrationDecision,
  ExternalChange,
  MigrationDecision,
  MigrationDecisions,
  TableMigrationDecision,
} from "@uncutsql/core";

import { describeExternalChange } from "../generate.ts";
import { style } from "../terminal.ts";
import { promptIO } from "./conversation.ts";
import type { Conversation } from "./conversation.ts";

type RemovalDecision = TableMigrationDecision | EnumMigrationDecision;

export const chooseResolution = async (
  item: RemovalDecision,
  candidates: readonly string[],
  supportsDropGuards: boolean,
  ui: Conversation,
) => {
  const choices: Option<RemovalDecision["resolution"]>[] = [];
  // Enums hold no rows, so there is nothing to guard.
  const guarded = supportsDropGuards && !("enum" in item);
  if ("enum" in item) {
    choices.push({
      label: style("red", item.value === undefined ? "Drop the type" : "Remove the value"),
      value: { action: "drop" },
    });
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

  if (!ui.line) {
    const cancel = { action: "cancel" } as const;
    const selected = ui.answer(
      await select<RemovalDecision["resolution"] | typeof cancel>({
        initialValue: guarded ? choices[0]!.value : cancel,
        message: item.question,
        options: [...choices, { label: "Cancel generation", value: cancel }],
        output: ui.output,
      }),
    );
    if (selected.action === "cancel") {
      throw new Error("Generation cancelled.");
    }
    return selected;
  }
  ui.output.write(`\n${item.question}\n`);
  choices.forEach(({ label }, index) => ui.output.write(`  ${index + 1}) ${label}\n`));
  while (true) {
    const answer = ui.answer(await ui.line(`Choose 1-${choices.length} (q to cancel): `));
    if (answer.toLowerCase() === "q") {
      throw new Error("Generation cancelled.");
    }
    const choice = /^\d+$/.test(answer) ? choices[Number(answer) - 1] : undefined;
    if (choice) {
      return choice.value;
    }
    ui.output.write("Enter one of the listed numbers.\n");
  }
};

// Two sources of one kind and scope cannot take the same name.
const claimKey = (item: MigrationDecision, name: string) => {
  if ("enum" in item) {
    return item.value === undefined
      ? JSON.stringify(["enum", tableKey({ ...item.enum, name })])
      : JSON.stringify(["value", tableKey(item.enum), name]);
  }
  return item.column === undefined
    ? JSON.stringify(["table", tableKey({ ...item.table, name })])
    : JSON.stringify(["column", tableKey(item.table), name]);
};

export const promptDecisions = (
  fresh: MigrationDecisions,
  supportsDropGuards: boolean,
  ui: Conversation,
) =>
  Effect.gen(function* () {
    const claimed = new Set<string>();
    let review = fresh;
    while (review.decisions.some((item) => item.resolution.action === "pending")) {
      const decisions: MigrationDecision[] = [];
      // This prompt currently prepares and merges decisions without a type-change hook.
      for (const item of review.decisions as readonly RemovalDecision[]) {
        if (item.resolution.action !== "pending") {
          decisions.push(item);
          continue;
        }
        const candidates = item.candidates.filter((name) => !claimed.has(claimKey(item, name)));
        const resolution = yield* promptIO(() =>
          chooseResolution(item, candidates, supportsDropGuards, ui),
        );
        if (resolution.action === "rename") {
          claimed.add(claimKey(item, resolution.target));
        }
        decisions.push({ ...item, resolution });
      }
      review = yield* mergeMigrationDecisions(fresh, { ...review, decisions });
    }
    return review;
  });

/** Lists the new or changed externals; declining or ending the input answers no. */
export const confirmExternals = (changes: readonly ExternalChange[], ui: Conversation) =>
  promptIO(() => {
    ui.output.write("\nExternals to write to the lock:\n");
    for (const item of changes) {
      ui.output.write(`  ${describeExternalChange(item)}\n`);
    }
    return ui.confirm("Do they match the database?", true);
  });
