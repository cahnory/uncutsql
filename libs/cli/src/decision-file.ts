import { link, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import { Effect } from "effect";

import { mergeMigrationDecisions } from "@uncutsql/core";
import type { MigrationDecisions, TypeChangeSupport } from "@uncutsql/core";

import type { DecisionWriterFlag } from "./config.ts";
import { parseExactJson } from "./json.ts";
import { InputError } from "./schema-input.ts";

/**
 * The `kind` field of the decision files `generate` and `finalize` read (ADR 0045 Decision 5). It
 * lives in the files only: the core decision types do not carry it.
 */
type DecisionKind = "finalize" | "generate";

/** What distinguishes one kind of decision document from another. */
interface DecisionFile<D, E extends Error = Error, R = never> {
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

class DecisionKindError extends Error {}

/** Refuses a parsed decision file that is not of `kind`, naming what it expected and found. */
const checkDecisionKind = (document: unknown, kind: DecisionKind) => {
  const found =
    typeof document === "object" && document !== null
      ? (document as { kind?: unknown }).kind
      : undefined;
  if (found !== kind) {
    throw new DecisionKindError(
      `not a ${kind} decision file: expected "kind": "${kind}", found ${typeof found === "string" ? `"kind": ${JSON.stringify(found)}` : "no kind"}`,
    );
  }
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
        !("kind" in item) &&
        item.column === undefined &&
        item.candidates.length,
    )
      ? hint("a table", "columns")
      : "";
    const enumHint = document.decisions.some((item) => "enum" in item && item.value === undefined)
      ? hint("an enum", "values")
      : "";
    return `Wrote ${path}. Review pending resolutions.${tableHint}${enumHint} When all choices are complete, rerun without ${flag} (use --decisions with this path if it differs from the configured/default file).\n`;
  },
});

export const decisionDocument = async <D extends object>(
  document: D,
  schemaFile: string,
  output?: string,
  kind?: DecisionKind,
) => {
  const directory = await realpath(output === undefined ? process.cwd() : dirname(resolve(output)));
  const schemaPath = `node_modules/@uncutsql/cli/schemas/${schemaFile}`;
  let root = directory;
  let schema = resolve(process.cwd(), schemaPath);
  // Keep the node_modules path instead of resolving the package's symlink.
  while (true) {
    const candidate = join(root, schemaPath);
    try {
      if ((await stat(candidate)).isFile()) {
        schema = candidate;
        break;
      }
    } catch (cause) {
      if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) {
        throw cause;
      }
    }
    const parent = dirname(root);
    if (parent === root) {
      break;
    }
    root = parent;
  }
  const path = relative(directory, schema).split(sep).join("/");
  return { $schema: path.startsWith(".") ? path : `./${path}`, ...(kind && { kind }), ...document };
};

const hasCode = (cause: unknown, code: string) =>
  cause instanceof Error && "code" in cause && cause.code === code;

/**
 * Reads a decision file; with a `kind`, refuses a file of another kind (or none) and returns the
 * document without its `kind`, which core does not know.
 */
export const readDecisions = (
  selected: { decisions: string; decisionsRequired: boolean },
  kind?: DecisionKind,
) =>
  Effect.tryPromise({
    catch: (cause) =>
      new InputError({
        message:
          cause instanceof DecisionKindError
            ? `${selected.decisions}: ${cause.message}`
            : `Cannot read decisions ${selected.decisions}: ${String(cause)}`,
      }),
    try: async () => {
      let source: string;
      try {
        source = await readFile(selected.decisions, "utf8");
      } catch (cause) {
        if (!selected.decisionsRequired && hasCode(cause, "ENOENT")) {
          return undefined;
        }
        throw cause;
      }
      const document = parseExactJson(source);
      if (kind === undefined) {
        return document;
      }
      checkDecisionKind(document, kind);
      const { kind: _kind, ...rest } = document as { kind: unknown };
      return rest;
    },
  });

export const writeDecisions = <D extends object, E extends Error, R>(
  fresh: D,
  path: string,
  flag: DecisionWriterFlag,
  file: DecisionFile<D, E, R>,
) => {
  const io = <A>(operation: () => Promise<A>) =>
    Effect.tryPromise({
      catch: (cause) =>
        new InputError({
          message: `${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
      try: operation,
    });
  const stage = join(dirname(path), `.${basename(path)}.tmp`);
  return Effect.acquireUseRelease(
    io(async () => ({ handle: await open(stage, "wx", 0o600), published: false })),
    (writer) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const { handle } = writer;
          let document = fresh;
          if (flag === "--merge-decisions") {
            const previous = yield* io(async () => {
              try {
                return parseExactJson(await readFile(path, "utf8"));
              } catch (cause) {
                if (hasCode(cause, "ENOENT")) {
                  return undefined;
                }
                throw cause;
              }
            });
            if (previous !== undefined) {
              if (file.kind !== undefined) {
                yield* io(async () => checkDecisionKind(previous, file.kind!));
              }
              document = yield* file
                .merge(fresh, previous)
                .pipe(
                  Effect.mapError(
                    (cause) => new InputError({ message: `${path}: ${cause.message}` }),
                  ),
                );
            }
          }
          yield* io(async () => {
            const mode =
              flag === "--write-decisions"
                ? undefined
                : await stat(path).catch((cause: unknown) => {
                    if (hasCode(cause, "ENOENT")) {
                      return undefined;
                    }
                    throw cause;
                  });
            await handle.chmod(mode ? mode.mode & 0o777 : 0o666 & ~process.umask());
            const full = await decisionDocument(document, file.schema, path, file.kind);
            await handle.writeFile(
              file.serialize ? file.serialize(full) : JSON.stringify(full, null, 2) + "\n",
            );
            if (flag === "--write-decisions") {
              try {
                await link(stage, path);
              } catch (cause) {
                if (hasCode(cause, "EEXIST")) {
                  throw new Error(
                    "Decision file already exists. Replace --write-decisions with --merge-decisions to keep applicable choices or --rewrite-decisions to reset every choice.",
                  );
                }
                throw cause;
              }
            } else {
              await rename(stage, path);
              writer.published = true;
            }
          });
          return file.written(document, path, flag);
        }),
      ),
    ({ handle, published }) =>
      io(async () => {
        try {
          await handle.close();
        } finally {
          // A successful rename releases the staging path for the next writer.
          if (!published) {
            await unlink(stage);
          }
        }
      }),
  );
};
