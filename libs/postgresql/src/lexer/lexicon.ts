import { lowercaseAscii } from "@uncutsql/core/utils";

import {
  columnNameKeywords,
  reservedKeywords,
  typeFunctionNameKeywords,
  unreservedKeywords,
} from "./keywords.ts";

/** PostgreSQL's key words, one Set of lower-case words per kwlist.h category. */
export interface PostgresLexicon {
  /** COL_NAME_KEYWORD: bare column names, not bare function or type names. */
  readonly columnName: ReadonlySet<string>;
  /** RESERVED_KEYWORD: bare only as labels after AS. */
  readonly reserved: ReadonlySet<string>;
  /** TYPE_FUNC_NAME_KEYWORD: bare function or type names, not bare column names. */
  readonly typeFunctionName: ReadonlySet<string>;
  /** UNRESERVED_KEYWORD: bare everywhere. */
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
export const copyLexicon = (lexicon: PostgresLexicon): PostgresLexicon => ({
  columnName: new Set<string>(folded(lexicon.columnName)),
  reserved: new Set<string>(folded(lexicon.reserved)),
  typeFunctionName: new Set<string>(folded(lexicon.typeFunctionName)),
  unreserved: new Set<string>(folded(lexicon.unreserved)),
});

/** A folded, frozen copy whose Sets reject mutation. */
export const freezeLexicon = (lexicon: PostgresLexicon): PostgresLexicon =>
  Object.freeze({
    columnName: frozenSet(lexicon.columnName),
    reserved: frozenSet(lexicon.reserved),
    typeFunctionName: frozenSet(lexicon.typeFunctionName),
    unreserved: frozenSet(lexicon.unreserved),
  });

/** PostgreSQL 18's key words. */
export const postgresLexicon: PostgresLexicon = freezeLexicon({
  columnName: new Set(columnNameKeywords),
  reserved: new Set(reservedKeywords),
  typeFunctionName: new Set(typeFunctionNameKeywords),
  unreserved: new Set(unreservedKeywords),
});

/** The words that a bare name cannot spell when it is written: every keyword except unreserved ones. */
export const quotedOnEncode = (lexicon: PostgresLexicon): ReadonlySet<string> =>
  new Set([...lexicon.reserved, ...lexicon.columnName, ...lexicon.typeFunctionName]);
