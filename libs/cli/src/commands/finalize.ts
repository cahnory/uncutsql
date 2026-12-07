import { Console, Effect } from "effect";
import { Command } from "effect/cli";

import { finalizeDraft } from "../draft.ts";
import { loadConfiguredDialect } from "../schema-input.ts";
import { style } from "../terminal.ts";
import { migrationDirectory, outputDirectory } from "./shared.ts";

export const finalize = Command.make("finalize", { outputDirectory }, ({ outputDirectory }) =>
  Effect.gen(function* () {
    const { config, directory } = yield* migrationDirectory(
      outputDirectory,
      "finalize accepts an optional migration directory.",
    );
    const dialect = yield* loadConfiguredDialect(config);
    const { lockPath, migrationPath } = yield* finalizeDraft(dialect, directory);
    yield* Console.log(
      `${style("green", "Finalized", process.stdout)} ${migrationPath}\n${style("cyan", "Updated", process.stdout)} ${lockPath}`,
    );
  }),
).pipe(
  Command.withDescription("Check the draft, publish it as the next migration and update the lock."),
  Command.withExamples([{ command: "uncutsql finalize migrations" }]),
);
