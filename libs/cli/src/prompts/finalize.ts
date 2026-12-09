import { Effect } from "effect";

import type { StatementDecision, StatementDecisions } from "@uncutsql/core";

import { promptIO } from "./conversation.ts";
import type { Conversation } from "./conversation.ts";
import { selectResolution } from "./generate.ts";

/** Asks each pending question: accept, or cancel to edit the draft (ADR 0046 Decision 4.3). */
export const promptStatementDecisions = (fresh: StatementDecisions, ui: Conversation) =>
  Effect.gen(function* () {
    const decisions: StatementDecision[] = [];
    for (const item of fresh.decisions) {
      if (item.resolution) {
        decisions.push(item);
        continue;
      }
      const resolution = yield* promptIO(() =>
        selectResolution(
          item.question,
          [{ label: "Accept", value: { action: "accept" as const } }],
          false,
          ui,
          { label: "Cancel to edit the draft", message: "Finalize cancelled." },
        ),
      );
      decisions.push({ ...item, resolution });
    }
    return { ...fresh, decisions } satisfies StatementDecisions;
  });
