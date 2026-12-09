import { lowercaseAscii } from "@uncutsql/core/utils";

import {
  columnNameKeywords,
  reservedKeywords,
  typeFunctionKeywords,
  unreservedKeywords,
} from "./keywords.ts";

/** DuckDB's keywords, one Set of lower-case words per `duckdb_keywords()` category. */
export interface DuckdbLexicon {
  /** `column_name`: bare column names, not bare function or type names. */
  readonly columnName: ReadonlySet<string>;
  /** `reserved`: bare only as labels. */
  readonly reserved: ReadonlySet<string>;
  /** `type_function`: bare function or type names, not bare column names. */
  readonly typeFunction: ReadonlySet<string>;
  /** `unreserved`: bare everywhere. */
  readonly unreserved: ReadonlySet<string>;
}

const rejectMutation = (): never => {
  // oxlint-disable-next-line workspace/no-throw -- a Set mutator can only refuse by throwing; a silent no-op would hide the bug
  throw new TypeError("A frozen lexicon cannot be modified");
};

const folded = (words: Iterable<string>): string[] => {
  const result: string[] = [];
  for (const word of words) {
    result.push(lowercaseAscii(word));
  }
  return result;
};

const frozenSet = (words: Iterable<string>): ReadonlySet<string> => {
  const set = new Set<string>(folded(words));
  set.add = rejectMutation;
  set.clear = rejectMutation;
  set.delete = rejectMutation;
  return Object.freeze(set);
};

/** Copies a lexicon into private Sets of lower-case words, so later changes to its Sets have no effect. */
export const copyLexicon = (lexicon: DuckdbLexicon): DuckdbLexicon => ({
  columnName: new Set<string>(folded(lexicon.columnName)),
  reserved: new Set<string>(folded(lexicon.reserved)),
  typeFunction: new Set<string>(folded(lexicon.typeFunction)),
  unreserved: new Set<string>(folded(lexicon.unreserved)),
});

/** A folded, frozen copy whose Sets reject mutation. */
export const freezeLexicon = (lexicon: DuckdbLexicon): DuckdbLexicon =>
  Object.freeze({
    columnName: frozenSet(lexicon.columnName),
    reserved: frozenSet(lexicon.reserved),
    typeFunction: frozenSet(lexicon.typeFunction),
    unreserved: frozenSet(lexicon.unreserved),
  });

/** DuckDB 2.0.1's keywords. */
export const duckdbLexicon: DuckdbLexicon = freezeLexicon({
  columnName: new Set(columnNameKeywords),
  reserved: new Set(reservedKeywords),
  typeFunction: new Set(typeFunctionKeywords),
  unreserved: new Set(unreservedKeywords),
});

/** The words a name is quoted for when written: every `reserved`, `column_name` or `type_function` keyword. */
export const quotedOnEncode = (lexicon: DuckdbLexicon): ReadonlySet<string> =>
  new Set([...lexicon.reserved, ...lexicon.columnName, ...lexicon.typeFunction]);
