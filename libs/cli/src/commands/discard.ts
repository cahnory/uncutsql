import { Console, Effect } from "effect";
import { Command } from "effect/cli";

import { discardDraft } from "../draft.ts";
import { migrationDirectory, outputDirectory } from "./shared.ts";

export const discard = Command.make("discard", { outputDirectory }, ({ outputDirectory }) =>
  Effect.gen(function* () {
    const { directory } = yield* migrationDirectory(
      outputDirectory,
      "discard accepts an optional migration directory.",
    );
    const removed = yield* discardDraft(directory);
    yield* Console.log(
      removed.length ? removed.map((path) => `Removed ${path}`).join("\n") : "No draft.",
    );
  }),
).pipe(
  Command.withDescription("Remove the draft files."),
  Command.withExamples([{ command: "uncutsql discard migrations" }]),
);
