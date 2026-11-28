import { Console, Effect } from "effect";
import { Argument, Command } from "effect/cli";

import type { CodegenDiagnostic } from "@uncutsql/core";

import { describe as describeCodegenSource, generateCode } from "../codegen.ts";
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

export const codegen = Command.make("codegen", { generator }, ({ generator }) =>
  Effect.gen(function* () {
    const { config, dialect, schema } = yield* root;
    const result = yield* generateCode({ config, dialect, generator, schema });
    for (const diagnostic of result.diagnostics) {
      yield* Console.error(formatCodegenDiagnostic(diagnostic, describeCodegenSource(diagnostic)));
    }
  }),
).pipe(
  Command.withDescription("Run configured code generators against the desired schema."),
  Command.withExamples([
    { command: "uncutsql codegen" },
    { command: "uncutsql codegen kysely --schema -" },
  ]),
);
