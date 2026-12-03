import { select, text } from "@clack/prompts";

import { retargetable } from "../rebase-decisions.ts";
import type { RebaseDecision, RebaseResolution } from "../rebase-decisions.ts";
import { style } from "../terminal.ts";
import { promptIO } from "./conversation.ts";
import type { Conversation } from "./conversation.ts";

const cancelled = "Rebase cancelled.";

const chooseAction = async (failure: RebaseDecision, question: string, ui: Conversation) => {
  const choices: { label: string; value: "skip" | "retarget" }[] = [
    { label: style("red", "Skip: remove the statement from the migration"), value: "skip" },
    ...(retargetable(failure.code)
      ? [{ label: "Retarget: use an existing name instead", value: "retarget" as const }]
      : []),
  ];
  if (!ui.line) {
    const selected = ui.answer(
      await select<"skip" | "retarget" | "cancel">({
        initialValue: "cancel",
        message: question,
        options: [...choices, { label: "Cancel rebase", value: "cancel" }],
        output: ui.output,
      }),
    );
    if (selected === "cancel") {
      throw new Error(cancelled);
    }
    return selected;
  }
  ui.output.write(`\n${question}\n`);
  choices.forEach(({ label }, index) => ui.output.write(`  ${index + 1}) ${label}\n`));
  while (true) {
    const answer = ui.answer(await ui.line(`Choose 1-${choices.length} (q to cancel): `));
    if (answer.toLowerCase() === "q") {
      throw new Error(cancelled);
    }
    const choice = /^\d+$/.test(answer) ? choices[Number(answer) - 1] : undefined;
    if (choice) {
      return choice.value;
    }
    ui.output.write("Enter one of the listed numbers.\n");
  }
};

// No name is listed or suggested: the replay checks what is typed.
const askName = async (ui: Conversation) => {
  const question = "Name to use instead";
  while (true) {
    const answer = ui.answer(
      ui.line
        ? await ui.line(`${question}: `)
        : await text({ message: question, output: ui.output }),
    );
    if (typeof answer === "string" && answer.trim()) {
      return answer.trim();
    }
    ui.output.write("Enter a name.\n");
  }
};

export const promptRebaseDecision = (failure: RebaseDecision, ui: Conversation) =>
  promptIO(async (): Promise<RebaseResolution> => {
    const action = await chooseAction(
      failure,
      `${failure.migration} statement ${failure.statement}: ${failure.message}`,
      ui,
    );
    return action === "skip" ? { action } : { action, target: await askName(ui) };
  });
