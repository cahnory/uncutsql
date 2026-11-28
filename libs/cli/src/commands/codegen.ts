import { Console, Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import type { CodegenDiagnostic } from "@uncutsql/core";

import { publishCodegen } from "../codegen-output.ts";
import { describe as describeCodegenSource, generateConfiguredCode } from "../codegen.ts";
import { resolveConfig } from "../config.ts";
import { root } from "./shared.ts";

export const formatCodegenDiagnostic = (
  { code, message, severity, subjects }: CodegenDiagnostic,
  source?: string,
) => {
  const locations = subjects.map((subject) => {
    const table = subject.kind === "column" ? subject.identity.table : subject.identity;
    const names = [table.catalog, table.schema, table.name];
    if (subject.kind === "column") {
      names.push(subject.identity.key);
    }
    return names
      .filter((name) => name !== undefined)
      .map((name) => JSON.stringify(name))
      .join(".");
  });
  const label = severity === "warning" ? "Warning" : "Error";
  const context = source === undefined ? "" : `${source}: `;
  const location = locations.length ? ` (${locations.join(", ")})` : "";
  return `${label} [${code}] ${context}${message}${location}`;
};

const generator = Argument.String("generator").pipe(
  Argument.withDescription("Name of a configured generator. Omit to run all generators."),
  Argument.withDefault(undefined),
);

export const codegen = Command.make(
  "codegen",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Report missing or changed generated files without writing."),
    ),
    generator,
  },
  ({ check, generator }) =>
    Effect.gen(function* () {
      const settings = yield* resolveConfig(yield* root, process.cwd());
      const result = yield* generateConfiguredCode(settings, generator);
      for (const diagnostic of result.diagnostics) {
        yield* Console.error(
          formatCodegenDiagnostic(diagnostic, describeCodegenSource(diagnostic)),
        );
      }
      yield* publishCodegen(result.outputs, settings, check);
    }),
).pipe(
  Command.withDescription("Run configured code generators against the desired schema."),
  Command.withExamples([
    { command: "uncutsql codegen" },
    { command: "uncutsql codegen kysely --schema -" },
  ]),
);
