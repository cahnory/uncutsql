// ADR 0076 Decision 5: what the action adds to `uncutsql ci` is GitHub's own. Every function here is
// pure; main.ts runs the CLI and talks to GitHub.

import { posix } from "node:path";

import type { CiReport, CiSituation } from "@uncutsql/cli";

/** Kept in step with the CLI's situations; a test checks that they match. */
export const situations: readonly CiSituation[] = [
  "schema-change",
  "destructive",
  "data-migration",
  "codegen-stale",
  "needs-rebase",
];

/** The marker `uncutsql ci --format markdown` starts with, by which the comment is found again. */
export const marker = "<!-- uncutsql-ci -->";

const escapeData = (text: string) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

const escapeProperty = (text: string) =>
  escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

/**
 * One workflow command per message of the report. Files are relative to the directory the CLI ran
 * in; GitHub wants them relative to the repository root.
 */
export const annotations = (report: CiReport, workingDirectory: string) =>
  report.checks.flatMap((check) =>
    check.messages.map((message) => {
      const properties = [
        ...(message.file === undefined
          ? []
          : [
              `file=${escapeProperty(posix.normalize(posix.join(workingDirectory, message.file)))}`,
            ]),
        ...(message.line === undefined ? [] : [`line=${message.line}`]),
        `title=${escapeProperty(`uncutsql ${check.name}`)}`,
      ];
      return `::${message.severity} ${properties.join(",")}::${escapeData(message.message)}`;
    }),
  );

type LabelMapping = ReadonlyMap<CiSituation, string>;

/**
 * The `labels` input: empty or `false` for none, `true` for the default names, or one
 * `situation: label` per line, where an empty label leaves the situation out.
 */
export const parseLabels = (input: string): LabelMapping | { error: string } => {
  const text = input.trim();
  if (text === "" || text === "false") {
    return new Map();
  }
  if (text === "true") {
    return new Map(situations.map((situation) => [situation, `uncutsql:${situation}`]));
  }
  const mapping = new Map<CiSituation, string>();
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) {
      continue;
    }
    const at = line.indexOf(":");
    const name = (at === -1 ? line : line.slice(0, at)).trim();
    if (at === -1 || !situations.includes(name as CiSituation)) {
      return {
        error: `labels: expected "situation: label" lines with a situation among ${situations.join(", ")}; got ${JSON.stringify(line.trim())}`,
      };
    }
    const label = line
      .slice(at + 1)
      .trim()
      .replace(/^(["'])(.*)\1$/, "$2");
    if (label) {
      mapping.set(name as CiSituation, label);
    }
  }
  return mapping;
};

/**
 * The labels to add and remove: those of the report's situations, and those of the mapping no
 * situation holds any more. Labels outside the mapping are never touched.
 */
export const labelPlan = (
  mapping: LabelMapping,
  found: readonly CiSituation[],
  current: readonly string[],
) => {
  const wanted = new Set(found.flatMap((situation) => mapping.get(situation) ?? []));
  const managed = new Set(mapping.values());
  return {
    add: [...wanted].filter((label) => !current.includes(label)),
    remove: current.filter((label) => managed.has(label) && !wanted.has(label)),
  };
};

/** A `name=value` entry of `$GITHUB_OUTPUT`, with a delimiter the value cannot hold. */
export const outputEntry = (name: string, value: string) => {
  let delimiter = "UNCUTSQL_EOF";
  while (value.includes(delimiter)) {
    delimiter += "_";
  }
  return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
};

/** A shell word for POSIX `sh`. */
export const shellQuote = (word: string) =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

const truthy = (value: string | undefined) => value?.trim().toLowerCase() === "true";

interface ActionInputs {
  readonly annotations: boolean;
  readonly base: string;
  readonly checks: string;
  readonly command: string;
  readonly comment: boolean;
  readonly failOn: string;
  readonly labels: string;
  readonly summary: boolean;
  readonly token: string;
  readonly workingDirectory: string;
}

/** The inputs, as action.yml passes them in `UNCUTSQL_*` variables. */
export const readInputs = (env: NodeJS.ProcessEnv): ActionInputs => ({
  annotations: truthy(env.UNCUTSQL_ANNOTATIONS),
  base: env.UNCUTSQL_BASE?.trim() ?? "",
  checks: env.UNCUTSQL_CHECKS?.trim() || "check,verify,drift",
  command: env.UNCUTSQL_COMMAND?.trim() || "npx --no-install uncutsql",
  comment: truthy(env.UNCUTSQL_COMMENT),
  failOn: env.UNCUTSQL_FAIL_ON?.trim() || "error",
  labels: env.UNCUTSQL_LABELS ?? "",
  summary: truthy(env.UNCUTSQL_SUMMARY),
  token: env.UNCUTSQL_TOKEN ?? "",
  workingDirectory: env.UNCUTSQL_WORKING_DIRECTORY?.trim() || ".",
});

/** The `ci` arguments the inputs select; the report goes to `output`, the markdown to stdout. */
export const ciArguments = (inputs: ActionInputs, base: string | undefined, output: string) => [
  "ci",
  "--format",
  "markdown",
  "--output",
  output,
  "--checks",
  inputs.checks,
  "--fail-on",
  inputs.failOn,
  ...(base ? ["--base", base] : []),
];
