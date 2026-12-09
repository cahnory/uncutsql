import { select, text } from "@clack/prompts";
import { Effect } from "effect";

import { decisionKind, decisionSubject, retargetable } from "../rebase-decisions.ts";
import type { RebaseDecision, RebaseResolution } from "../rebase-decisions.ts";
import { style } from "../terminal.ts";
import { PromptError, promptIO } from "./conversation.ts";
import type { Conversation } from "./conversation.ts";

const cancelled = () => new PromptError({ message: "Rebase cancelled." });

type Action = "keep" | "keep_carried" | "keep_regenerated" | "skip" | "retarget" | "regenerate";

const chooseAction = (
  failure: RebaseDecision,
  question: string,
  edits: boolean,
  ui: Conversation,
  finding: string,
) =>
  Effect.gen(function* () {
    const kind = decisionKind(failure.id);
    const statement = kind === "statement" && edits;
    const carried: { label: string; value: Action }[] = [
      { label: "Keep: carry the statement as is", value: "keep" },
      { label: style("red", "Skip: drop the statement"), value: "skip" },
      ...(kind === "analysis" && edits && retargetable(finding)
        ? [{ label: "Retarget: use an existing name instead", value: "retarget" as const }]
        : []),
    ];
    const replayed: { label: string; value: Action }[] = [
      ...(statement
        ? [
            {
              label: style("red", "Skip: remove the statement from the migration"),
              value: "skip" as const,
            },
          ]
        : []),
      ...(statement && retargetable(failure.code)
        ? [{ label: "Retarget: use an existing name instead", value: "retarget" as const }]
        : []),
      {
        label: style(
          "red",
          kind === "final"
            ? "Regenerate a migration and the later ones from the schema"
            : "Regenerate this migration and the later ones from the schema",
        ),
        value: "regenerate",
      },
    ];
    const overlap: { label: string; value: Action }[] = [
      { label: "Keep carried: use the branch's statement", value: "keep_carried" },
      {
        label: style("red", "Keep regenerated: drop the branch's statement"),
        value: "keep_regenerated",
      },
    ];
    const choices =
      kind === "overlap"
        ? overlap
        : kind === "concurrent" || kind === "analysis"
          ? carried
          : replayed;
    if (!ui.line) {
      const selected = yield* ui.answer(
        yield* promptIO(() =>
          select<Action | "cancel">({
            initialValue: "cancel",
            message: question,
            options: [...choices, { label: "Cancel rebase", value: "cancel" }],
            output: ui.output,
          }),
        ),
      );
      if (selected === "cancel") {
        return yield* cancelled();
      }
      return selected;
    }
    ui.output.write(`\n${question}\n`);
    choices.forEach(({ label }, index) => ui.output.write(`  ${index + 1}) ${label}\n`));
    while (true) {
      const answer = yield* ui.answer(yield* ui.line(`Choose 1-${choices.length} (q to cancel): `));
      if (answer.toLowerCase() === "q") {
        return yield* cancelled();
      }
      const choice = /^\d+$/.test(answer) ? choices[Number(answer) - 1] : undefined;
      if (choice) {
        return choice.value;
      }
      ui.output.write("Enter one of the listed numbers.\n");
    }
  });

// No name is listed or suggested: the replay checks what is typed.
const askName = (question: string, ui: Conversation) =>
  Effect.gen(function* () {
    while (true) {
      const answer = yield* ui.answer(
        ui.line
          ? yield* ui.line(`${question}: `)
          : yield* promptIO(() => text({ message: question, output: ui.output })),
      );
      if (typeof answer === "string" && answer.trim()) {
        return answer.trim();
      }
      ui.output.write("Enter a name.\n");
    }
  });

/**
 * `edits` is false when the dialect cannot skip or retarget a statement. `finding` is the code a
 * `retarget` of an `analysis` decision answers.
 */
export const promptRebaseDecision = (
  failure: RebaseDecision,
  edits: boolean,
  ui: Conversation,
  finding = failure.code,
): Effect.Effect<RebaseResolution, PromptError> =>
  Effect.gen(function* () {
    const action = yield* chooseAction(
      failure,
      `${decisionSubject(failure)}: ${failure.message}`,
      edits,
      ui,
      finding,
    );
    if (action === "retarget") {
      return { action, target: yield* askName("Name to use instead", ui) };
    }
    if (action === "regenerate" && decisionKind(failure.id) === "final") {
      return { action, from: yield* askName("First branch migration to regenerate", ui) };
    }
    return { action };
  });
