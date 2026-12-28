// `rtree`, `rtree_i32` and `geopoly`, which declare their columns with a CREATE TABLE that SQLite
// builds from the argument text.
import { Effect, Result } from "effect";

import { NotModelledYet } from "@uncutsql/core";
import { uppercaseAscii } from "@uncutsql/core/utils";

import type { ModuleArgument } from "../codecs/create-virtual-table.ts";
import { grammar } from "../grammar.ts";
import { foldIdentifier } from "../schema-identity.ts";
import {
  argumentsOf,
  argumentText,
  dequoted,
  passed,
  refuse,
  repeatedColumn,
  untyped,
  writtenName,
} from "./shared.ts";
import type { KnownModule, ModuleRefusal } from "./shared.ts";

const syntaxError = (near: string) => refuse(`near "${near}": syntax error`);

/** Reads the column definition at the start of `source`. */
const decodeColumn = (source: string) =>
  Effect.runSync(Effect.result(grammar.columnDefinition.decode({ offset: 0, source })));

export interface RtreeDefinition {
  /** The auxiliary columns, without their type, which SQLite ignores. */
  readonly auxiliary: readonly string[];
  /** `id` and the coordinates. */
  readonly columns: readonly string[];
}

/** The most arguments SQLite takes: three more than its 100 auxiliary columns, less the names. */
const maxArguments = 100;

const readRtree = (args: readonly ModuleArgument[]): ModuleRefusal | RtreeDefinition => {
  const list = passed(args);
  if (list.length < 3 || list.length > maxArguments) {
    return refuse(`Too ${list.length < 3 ? "few" : "many"} columns for an rtree table`);
  }
  const columns: string[] = [];
  const auxiliary: string[] = [];
  let misplaced = false;
  const names: string[] = [];
  for (const [index, argument] of list.entries()) {
    const added = argument[0]!.text === "+";
    if (!added && auxiliary.length) {
      misplaced = true;
      break;
    }
    // Only the first token counts; that of an auxiliary column touches its `+`.
    const token = added ? argument[1] : argument[0]!;
    if (token === undefined || (added && token.spaced)) {
      return syntaxError(index === list.length - 1 ? ")" : ",");
    }
    const read = decodeColumn(token.text);
    if (Result.isFailure(read) || read.success.next.offset !== token.text.length) {
      return syntaxError(token.text);
    }
    const { name } = read.success.value;
    (added ? auxiliary : columns).push(name);
    names.push(name);
  }
  if (misplaced) {
    return refuse("Auxiliary rtree columns must be last");
  }
  const repeated = repeatedColumn(names, foldIdentifier);
  if (repeated) {
    return repeated;
  }
  const coordinates = columns.length - 1;
  if (coordinates < 2) {
    return refuse("Too few columns for an rtree table");
  }
  if (coordinates > 10) {
    return refuse("Too many columns for an rtree table");
  }
  return coordinates % 2
    ? refuse("Wrong number of columns for an rtree table")
    : { auxiliary, columns };
};

const rtreeModule = (coordinate: "INT" | "REAL"): KnownModule<RtreeDefinition> => ({
  columns: ({ auxiliary, columns }) => [
    ...columns.map((name, index) => ({ name, type: index ? coordinate : "INT" })),
    ...auxiliary.map((name) => untyped(name)),
  ],
  read: readRtree,
  readOnly: false,
  readsAnyTable: () => false,
  rowid: true,
  write: ({ auxiliary, columns }) =>
    argumentsOf([...columns.map(writtenName), ...auxiliary.map((name) => `+${writtenName(name)}`)]),
});

export const rtree = rtreeModule("REAL");
export const rtreeInteger = rtreeModule("INT");

export interface GeopolyColumn {
  readonly collation?: string;
  readonly hidden?: true;
  readonly name: string;
  readonly type?: string;
}

export interface GeopolyDefinition {
  /** The auxiliary columns, after `_shape`. */
  readonly columns: readonly GeopolyColumn[];
}

const collations: ReadonlySet<string> = new Set(["binary", "nocase", "rtrim"]);
const tableConstraints: ReadonlySet<string> = new Set([
  "check",
  "constraint",
  "foreign",
  "primary",
  "unique",
]);

/** The word `hidden` in the declared type of a virtual table's column hides the column. */
const typeOf = (typeName: string) => {
  const words = typeName.split(" ").map(dequoted).join(" ").split(" ");
  const kept = words.filter((word) => foldIdentifier(word) !== "hidden");
  return {
    ...(kept.length === words.length ? {} : { hidden: true as const }),
    ...(kept.length ? { type: uppercaseAscii(kept.join(" ")) } : {}),
  };
};

/**
 * SQLite enforces no constraint or default of a virtual table, so only the name, the type and the
 * collation are kept.
 */
const readGeopoly = (args: readonly ModuleArgument[]): GeopolyDefinition | ModuleRefusal => {
  const columns: GeopolyColumn[] = [];
  let primaryKeys = 0;
  for (const argument of passed(args)) {
    if (tableConstraints.has(foldIdentifier(argument[0]!.text))) {
      return {
        code: NotModelledYet,
        refusal: "a table constraint in the arguments of geopoly is not supported yet",
      };
    }
    const source = argumentText(argument);
    const read = decodeColumn(source);
    if (Result.isFailure(read)) {
      return syntaxError(argument[0]!.text);
    }
    const rest = source.slice(read.success.next.offset).trim();
    if (rest) {
      return syntaxError(/^(?:\w+|.)/.exec(rest)![0]);
    }
    const { constraints, name, typeName } = read.success.value;
    if (constraints.some((item) => item._tag === "Generated")) {
      return refuse("virtual tables cannot use computed columns");
    }
    primaryKeys += constraints.filter((item) => item._tag === "PrimaryKey").length;
    if (primaryKeys > 1) {
      return refuse('table "x" has more than one primary key');
    }
    const collate = constraints.findLast((item) => item._tag === "Collate");
    const collation = collate && foldIdentifier(collate.collation);
    if (collation !== undefined && !collations.has(collation)) {
      return refuse(`no such collation sequence: ${collate!.collation}`);
    }
    columns.push({
      name,
      ...(typeName === undefined ? {} : typeOf(typeName)),
      ...(collation === undefined || collation === "binary" ? {} : { collation }),
    });
  }
  const repeated = repeatedColumn(["_shape", ...columns.map((item) => item.name)], foldIdentifier);
  return repeated ?? { columns };
};

export const geopoly: KnownModule<GeopolyDefinition> = {
  columns: ({ columns }) => [
    untyped("_shape"),
    ...columns.map(({ hidden, name, type }) => ({
      ...(hidden ? { hidden } : {}),
      name,
      type: type ?? "",
    })),
  ],
  read: readGeopoly,
  readOnly: false,
  readsAnyTable: () => false,
  rowid: true,
  write: ({ columns }) =>
    argumentsOf(
      columns.map(({ collation, hidden, name, type }) =>
        [writtenName(name), type, hidden && "HIDDEN", collation && `COLLATE ${collation}`]
          .filter(Boolean)
          .join(" "),
      ),
    ),
};
