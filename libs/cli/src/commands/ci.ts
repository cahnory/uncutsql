import { writeFile } from "node:fs/promises";

import { Console, Effect } from "effect";
import { Command, Flag } from "effect/cli";

import {
  ciChecks,
  CiFailure,
  defaultCiChecks,
  failOnValues,
  renderMarkdown,
  renderText,
  runCi,
} from "../ci.ts";
import type { CiCheckName, FailOn } from "../ci.ts";
import { UsageError } from "../config.ts";
import { tryFileSystem } from "../file-system.ts";
import { migrationDirectory, outputDirectory } from "./shared.ts";

const formats = ["text", "json", "markdown"] as const;

/** A comma-separated list of known names; `none` alone is the empty list. */
const list = <T extends string>(flag: string, value: string, known: readonly T[]) =>
  Effect.gen(function* () {
    const names = value
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name);
    if (names.length === 1 && names[0] === "none") {
      return [] as T[];
    }
    const unknown = names.filter((name) => !known.includes(name as T));
    if (unknown.length) {
      return yield* new UsageError({
        message: `--${flag}: unknown ${unknown.map((name) => JSON.stringify(name)).join(", ")}. Expected a comma-separated list of ${known.join(", ")}, or none.`,
      });
    }
    return names as T[];
  });

export const ci = Command.make(
  "ci",
  {
    base: Flag.String("base").pipe(
      Flag.withDescription(
        "Git revision the branch is compared to: lists and classifies the migrations it adds, and enables the rebase check.",
      ),
      Flag.withDefault(undefined),
    ),
    checks: Flag.String("checks").pipe(
      Flag.withDescription(`Checks to run, comma-separated: ${ciChecks.join(", ")}.`),
      Flag.withDefault(defaultCiChecks.join(",")),
    ),
    failOn: Flag.String("fail-on").pipe(
      Flag.withDescription(
        `Exit with status 1 when any of these hold, comma-separated: ${failOnValues.join(", ")}; or none.`,
      ),
      Flag.withDefault("error"),
    ),
    format: Flag.Literals("format", formats).pipe(
      Flag.withDescription("Report format printed to stdout."),
      Flag.withDefault("text" as const),
    ),
    output: Flag.String("output").pipe(
      Flag.withDescription("Also write the JSON report to this file."),
      Flag.withDefault(undefined),
    ),
    outputDirectory,
  },
  (input) =>
    Effect.gen(function* () {
      const { config, directory } = yield* migrationDirectory(
        input.outputDirectory,
        "ci accepts an optional migration directory.",
      );
      const checks = yield* list<CiCheckName>("checks", input.checks, ciChecks);
      const failOn = yield* list<FailOn>("fail-on", input.failOn, failOnValues);
      const report = yield* runCi(config, {
        ...(input.base !== undefined && { base: input.base }),
        checks,
        cwd: process.cwd(),
        directory,
        failOn,
      });
      const json = `${JSON.stringify(report, null, 2)}\n`;
      if (input.output !== undefined) {
        const path = input.output;
        yield* tryFileSystem(() => writeFile(path, json));
      }
      yield* Console.log(
        input.format === "json"
          ? json.trimEnd()
          : input.format === "markdown"
            ? renderMarkdown(report).trimEnd()
            : renderText(report),
      );
      if (report.status === "fail") {
        return yield* new CiFailure({ message: `uncutsql ci failed (--fail-on ${input.failOn}).` });
      }
    }),
).pipe(
  Command.withDescription(
    "Run the continuous integration checks and print one report; GitHub, GitLab and git hooks adapt it.",
  ),
  Command.withExamples([
    { command: "uncutsql ci" },
    {
      command:
        "uncutsql ci --base origin/main --checks check,verify,drift,rebase --format markdown",
    },
  ]),
);
