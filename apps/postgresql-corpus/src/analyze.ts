import { Effect, Result } from "effect";

// Per-statement analysis of one corpus entry: parse each statement alone, classify rejections,
// model what parsed, then check whether the whole document is accepted unchanged.
import type { Statement } from "@uncutsql/postgresql";
import { dialect } from "@uncutsql/postgresql";

import type { Form, FormCategory } from "./classify.ts";
import { classify } from "./classify.ts";
import type { CorpusEntry, LoadedEntry, LoadedFile } from "./manifest.ts";
import type { SplitStatement } from "./split.ts";
import { splitStatements } from "./split.ts";

export interface Rejection {
  readonly category: FormCategory;
  readonly form: string;
  /** Statement location as `<file>:<line>:<column>`; absent for model failures. */
  readonly location?: string;
  readonly stage: "model" | "parse";
}

export interface EntryAnalysis {
  /** Parse and model succeed on the whole concatenated document. */
  readonly accepted: boolean;
  readonly entry: CorpusEntry;
  readonly rejectedStatements: number;
  readonly rejections: readonly Rejection[];
  readonly statements: number;
}

type Outcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly error: unknown; readonly ok: false };

/** Runs a dialect effect; defects become failures so one bad input cannot stop the report. */
const run = <A, E>(effect: Effect.Effect<A, E>): Outcome<A> => {
  try {
    const result = Effect.runSync(Effect.result(effect));
    return Result.isSuccess(result)
      ? { ok: true, value: result.success }
      : { error: result.failure, ok: false };
  } catch (defect) {
    return { error: defect, ok: false };
  }
};

const errorMessage = (error: unknown) =>
  typeof error === "object" && error !== null && "message" in error
    ? String(error.message)
    : String(error);

/** Model failure forms: one per diagnostic code, or the error tag. */
export const modelForms = (error: unknown): string[] => {
  if (typeof error === "object" && error !== null) {
    if ("diagnostics" in error && Array.isArray(error.diagnostics) && error.diagnostics.length) {
      return error.diagnostics.map(
        (diagnostic: { readonly code?: unknown }) => `model: ${String(diagnostic.code)}`,
      );
    }
    if ("_tag" in error && typeof error._tag === "string") {
      return [`model: ${error._tag}`];
    }
  }
  return ["model: defect"];
};

/** The whole document: files in manifest order, each ending with a newline. */
export const concatenate = (files: readonly LoadedFile[]): string =>
  files.map((file) => (file.text.endsWith("\n") ? file.text : `${file.text}\n`)).join("");

const location = (statement: SplitStatement) =>
  `${statement.file}:${statement.line}:${statement.column}`;

const rejection = (form: Form, stage: Rejection["stage"], at?: string): Rejection => ({
  category: form.category,
  form: form.key,
  stage,
  ...(at === undefined ? {} : { location: at }),
});

/** Analyzes one entry whose files are loaded and verified. */
export const analyzeEntry = ({ entry, files }: LoadedEntry): EntryAnalysis => {
  const statements = files.flatMap((file) =>
    splitStatements(`${entry.id}/${file.path}`, file.text),
  );
  const rejections: Rejection[] = [];
  const parsed: Statement[] = [];
  let rejectedStatements = 0;
  for (const statement of statements) {
    const result =
      statement.kind === "meta"
        ? ({ error: "psql meta-command", ok: false } as const)
        : run(dialect.parse(statement.text));
    if (result.ok) {
      parsed.push(...result.value);
    } else {
      rejectedStatements++;
      rejections.push(
        rejection(classify(statement, errorMessage(result.error)), "parse", location(statement)),
      );
    }
  }
  const model = run(dialect.toDatabaseSchema(parsed));
  if (!model.ok) {
    for (const form of modelForms(model.error)) {
      rejections.push(rejection({ category: "schema", key: form }, "model"));
    }
  }
  const document = run(dialect.parse(concatenate(files)));
  const accepted = document.ok && run(dialect.toDatabaseSchema(document.value)).ok;
  return { accepted, entry, rejectedStatements, rejections, statements: statements.length };
};
