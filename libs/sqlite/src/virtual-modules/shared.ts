// What the readers and writers of the module arguments share (ADR 0077 Decisions 6.2 and 7).
import { Effect, Result } from "effect";

import type { NotModelledYet } from "@uncutsql/core";

import { tokenizeArguments } from "../codecs/create-virtual-table.ts";
import type { ModuleArgument } from "../codecs/create-virtual-table.ts";
import { grammar } from "../grammar.ts";

export interface ModuleColumn {
  readonly hidden?: true;
  readonly name: string;
  /** The declared type that SQLite reports, empty for none. */
  readonly type: string;
}

export interface ModuleRefusal {
  readonly code: "IncompatibleChange" | typeof NotModelledYet;
  /** SQLite's message, unless the code is `NotModelledYet`. */
  readonly refusal: string;
}

/**
 * The visible columns of the relation `name` of the virtual table's schema; `undefined` when
 * replay does not know them.
 */
export type ColumnsOf = (name: string) => readonly string[] | "missing" | undefined;

export interface ModuleContext {
  /** Whether a folded schema name is `main`, `temp` or attached. */
  readonly attached: (schema: string) => boolean;
  /** Absent where there is no structure, as for a snapshot. */
  readonly columnsOf?: ColumnsOf;
  /** The virtual table's name as written. */
  readonly name: string;
  /** The folded schema of the virtual table. */
  readonly schema: string;
}

/** A module whose arguments the dialect reads into a definition of its own shape. */
export interface KnownModule<Definition> {
  /**
   * `table` is the virtual table's name. `undefined` when the columns follow from a relation that
   * `columnsOf` does not tell.
   */
  readonly columns: (
    definition: Definition,
    table: string,
    columnsOf?: ColumnsOf,
  ) => readonly ModuleColumn[] | undefined;
  readonly read: (
    args: readonly ModuleArgument[],
    context: ModuleContext,
  ) => Definition | ModuleRefusal;
  readonly readOnly: boolean;
  /** Whether a read of the table may read any other table. */
  readonly readsAnyTable: (definition: Definition) => boolean;
  readonly rowid: boolean;
  /** The canonical arguments, which `read` gives the same definition for. */
  readonly write: (definition: Definition) => readonly ModuleArgument[];
}

export const refuse = (refusal: string): ModuleRefusal => ({
  code: "IncompatibleChange",
  refusal,
});

export const isModuleRefusal = (value: unknown): value is ModuleRefusal =>
  typeof value === "object" && value !== null && "refusal" in value;

/** SQLite does not pass an empty argument to the module. */
export const passed = (args: readonly ModuleArgument[]) =>
  args.filter((argument) => argument.length > 0);

/** The text that the module reads: the tokens, with one space where they were apart. */
export const argumentText = (argument: ModuleArgument) =>
  argument.map(({ spaced, text }) => (spaced ? ` ${text}` : text)).join("");

/**
 * A text as SQLite dequotes a name or a value: what follows the closing quote is dropped, and a
 * text that does not start with a quote is kept whole.
 */
export const dequoted = (text: string): string => {
  const open = text[0];
  if (open !== "[" && open !== "'" && open !== '"' && open !== "`") {
    return text;
  }
  const close = open === "[" ? "]" : open;
  let value = "";
  for (let at = 1; at < text.length; at += 1) {
    if (text[at] === close) {
      if (open === "[" || text[at + 1] !== close) {
        break;
      }
      at += 1;
    }
    value += text[at]!;
  }
  return value;
};

/**
 * A name as the grammar writes it: bare when it can be, otherwise quoted. A name that cannot be
 * written stays as it is, which the reread of a snapshot refuses.
 */
export const writtenName = (name: string): string =>
  Result.getOrElse(
    Effect.runSync(Effect.result(grammar.lexical.names.nameIdentifier.encode(name))),
    () => name,
  );

export const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** A column name as both SQLite and the FTS modules read it. */
export const columnName = (name: string) =>
  /^[A-Za-z0-9_\u0080-￿]+$/.test(name) ? writtenName(name) : `"${name.replaceAll('"', '""')}"`;

/** SQL text as the tokens of arguments; none for text that is not one. */
export const argumentsOf = (texts: readonly string[]): readonly ModuleArgument[] =>
  texts.length
    ? Result.getOrElse(
        Effect.runSync(Effect.result(tokenizeArguments(`(${texts.join(", ")})`))),
        () => [],
      )
    : [];

/** SQLite's message for a repeated column, which names the second one. */
export const repeatedColumn = (names: readonly string[], fold: (name: string) => string) => {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(fold(name))) {
      return refuse(`duplicate column name: ${name}`);
    }
    seen.add(fold(name));
  }
  return undefined;
};

export const untyped = (name: string, hidden?: true): ModuleColumn => ({
  ...(hidden ? { hidden } : {}),
  name,
  type: "",
});
