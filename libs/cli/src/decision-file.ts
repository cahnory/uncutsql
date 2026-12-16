import { link, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import { Effect } from "effect";

import { mergeMigrationDecisions } from "@uncutsql/core";
import type { MigrationDecisions, TypeChangeSupport } from "@uncutsql/core";

import type { DecisionWriterFlag } from "./config.ts";
import { FileSystemError, hasCode, tryFileSystem } from "./file-system.ts";
import { keepComments, parseExactJsonc } from "./json.ts";
import type { Identity } from "./json.ts";
import { InputError } from "./schema-input.ts";

/**
 * The `kind` field of the decision files `generate` and `finalize` read (ADR 0045 Decision 5). It
 * lives in the files only: the core decision types do not carry it.
 */
type DecisionKind = "finalize" | "generate";

/** What distinguishes one kind of decision document from another. */
interface DecisionFile<D, E extends Error = Error, R = never> {
  /**
   * What identifies an entry of the file's arrays across a merge, so that the comments written
   * about it follow it; by default its `id`. Entries it gives no identity are matched by value.
   */
  readonly identity?: Identity;
  /** The `kind` the file is written with and refused without; absent for a format with none. */
  readonly kind?: DecisionKind;
  /** Keeps the answers of `previous`, the parsed file, that still apply to `fresh`. */
  readonly merge: (fresh: D, previous: unknown) => Effect.Effect<D, E, R>;
  /** The file name of the document's JSON schema in `@uncutsql/cli/schemas`. */
  readonly schema: string;
  /** The file's text for the document, `$schema` and `kind` included; two-space JSON by default. */
  readonly serialize?: (document: object) => string;
  /** What to tell the user once the file is written. */
  readonly written: (document: D, path: string, flag: DecisionWriterFlag) => string;
}

/** The `id` of a decision entry, which migration and rebase decisions carry. */
const entryId: Identity = (entry) =>
  typeof entry === "object" && entry !== null && typeof (entry as { id?: unknown }).id === "string"
    ? (entry as { id: string }).id
    : undefined;

/** Refuses a parsed decision file at `path` that is not of `kind`, naming what it expected and found. */
const checkDecisionKind = (document: unknown, kind: DecisionKind, path: string) => {
  const found =
    typeof document === "object" && document !== null
      ? (document as { kind?: unknown }).kind
      : undefined;
  return found === kind
    ? Effect.void
    : Effect.fail(
        new InputError({
          message: `${path}: not a ${kind} decision file: expected "kind": "${kind}", found ${typeof found === "string" ? `"kind": ${JSON.stringify(found)}` : "no kind"}`,
        }),
      );
};

export const migrationDecisionFile = (
  typeChange?: TypeChangeSupport,
  generated?: Parameters<typeof mergeMigrationDecisions>[3],
) => ({
  kind: "generate" as const,
  merge: (fresh: MigrationDecisions, previous: unknown) =>
    mergeMigrationDecisions(fresh, previous, typeChange, generated),
  schema: "decisions.schema.json",
  written: (document: MigrationDecisions, path: string, flag: DecisionWriterFlag) => {
    const hint = (parent: string, nested: string) =>
      ` After choosing ${parent} rename, run --merge-decisions with the same path to review its ${nested}.`;
    const tableHint = document.decisions.some(
      (item) =>
        !("enum" in item) &&
        !("type" in item) &&
        !("kind" in item) &&
        item.column === undefined &&
        item.candidates.length,
    )
      ? hint("a table", "columns")
      : "";
    const enumHint = document.decisions.some((item) => "enum" in item && item.value === undefined)
      ? hint("an enum", "values")
      : "";
    const typeHint = document.decisions.some(
      (item) => "type" in item && item.attribute === undefined,
    )
      ? hint("a type", "attributes")
      : "";
    return `Wrote ${path}. Review pending resolutions.${tableHint}${enumHint}${typeHint} When all choices are complete, rerun without ${flag} (use --decisions with this path if it differs from the configured/default file).\n`;
  },
});

export const decisionDocument = <D extends object>(
  document: D,
  schemaFile: string,
  output?: string,
  kind?: DecisionKind,
) =>
  Effect.gen(function* () {
    const directory = yield* tryFileSystem(() =>
      realpath(output === undefined ? process.cwd() : dirname(resolve(output))),
    );
    const schemaPath = `node_modules/@uncutsql/cli/schemas/${schemaFile}`;
    let root = directory;
    let schema = resolve(process.cwd(), schemaPath);
    // Keep the node_modules path instead of resolving the package's symlink.
    while (true) {
      const candidate = join(root, schemaPath);
      const info = yield* tryFileSystem(() => stat(candidate)).pipe(
        Effect.catchIf(hasCode("ENOENT"), () => Effect.succeed(undefined)),
      );
      if (info?.isFile()) {
        schema = candidate;
        break;
      }
      const parent = dirname(root);
      if (parent === root) {
        break;
      }
      root = parent;
    }
    const path = relative(directory, schema).split(sep).join("/");
    return {
      $schema: path.startsWith(".") ? path : `./${path}`,
      ...(kind && { kind }),
      ...document,
    };
  });

/** The file's text, or `undefined` when it does not exist. */
const readOptional = (path: string) =>
  tryFileSystem(() => readFile(path, "utf8")).pipe(
    Effect.catchIf(hasCode("ENOENT"), () => Effect.succeed(undefined)),
  );

/**
 * Reads a decision file; with a `kind`, refuses a file of another kind (or none) and returns the
 * document without its `kind`, which core does not know.
 */
export const readDecisions = (
  selected: { decisions: string; decisionsRequired: boolean },
  kind?: DecisionKind,
) =>
  Effect.gen(function* () {
    const cannotRead = (cause: unknown) =>
      new InputError({ message: `Cannot read decisions ${selected.decisions}: ${String(cause)}` });
    const source = yield* (
      selected.decisionsRequired
        ? tryFileSystem(() => readFile(selected.decisions, "utf8"))
        : readOptional(selected.decisions)
    ).pipe(Effect.mapError((error) => cannotRead(error.cause)));
    if (source === undefined) {
      return undefined;
    }
    const document = yield* parseExactJsonc(source).pipe(Effect.mapError(cannotRead));
    if (kind === undefined) {
      return document;
    }
    yield* checkDecisionKind(document, kind, selected.decisions);
    const { kind: _kind, ...rest } = document as { kind: unknown };
    return rest;
  });

export const writeDecisions = <D extends object, E extends Error, R>(
  fresh: D,
  path: string,
  flag: DecisionWriterFlag,
  file: DecisionFile<D, E, R>,
) => {
  const failed = (message: string) => new InputError({ message: `${path}: ${message}` });
  const labelled = Effect.mapError((error: { readonly message: string }) => failed(error.message));
  const stage = join(dirname(path), `.${basename(path)}.tmp`);
  return Effect.acquireUseRelease(
    tryFileSystem(() => open(stage, "wx", 0o600)).pipe(
      Effect.map((handle) => ({ handle, published: false })),
      labelled,
    ),
    (writer) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const { handle } = writer;
          let document = fresh;
          // The merged file's previous text, whose comments the new one keeps.
          let source: string | undefined;
          if (flag === "--merge-decisions") {
            source = yield* readOptional(path).pipe(labelled);
            const previous =
              source === undefined
                ? undefined
                : yield* parseExactJsonc(source).pipe(
                    Effect.mapError((cause) => failed(cause.message)),
                  );
            if (previous !== undefined) {
              if (file.kind !== undefined) {
                yield* checkDecisionKind(previous, file.kind, path);
              }
              document = yield* file
                .merge(fresh, previous)
                .pipe(Effect.mapError((cause) => failed(cause.message)));
            }
          }
          yield* Effect.gen(function* () {
            const mode =
              flag === "--write-decisions"
                ? undefined
                : yield* tryFileSystem(() => stat(path)).pipe(
                    Effect.catchIf(hasCode("ENOENT"), () => Effect.succeed(undefined)),
                  );
            yield* tryFileSystem(() =>
              handle.chmod(mode ? mode.mode & 0o777 : 0o666 & ~process.umask()),
            );
            const full = yield* decisionDocument(document, file.schema, path, file.kind);
            const rendered = file.serialize
              ? file.serialize(full)
              : JSON.stringify(full, null, 2) + "\n";
            const text =
              source === undefined
                ? rendered
                : yield* keepComments(source, rendered, file.identity ?? entryId);
            yield* tryFileSystem(() => handle.writeFile(text));
            if (flag === "--write-decisions") {
              yield* tryFileSystem(() => link(stage, path)).pipe(
                Effect.catchIf(hasCode("EEXIST"), () =>
                  Effect.fail(
                    new FileSystemError({
                      message:
                        "Decision file already exists. Replace --write-decisions with --merge-decisions to keep applicable choices or --rewrite-decisions to reset every choice.",
                    }),
                  ),
                ),
              );
            } else {
              yield* tryFileSystem(() => rename(stage, path));
              writer.published = true;
            }
          }).pipe(labelled);
          return file.written(document, path, flag);
        }),
      ),
    ({ handle, published }) =>
      tryFileSystem(() => handle.close()).pipe(
        // A successful rename releases the staging path for the next writer.
        Effect.onExit(() => (published ? Effect.void : tryFileSystem(() => unlink(stage)))),
        labelled,
      ),
  );
};
