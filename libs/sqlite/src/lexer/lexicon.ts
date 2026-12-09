import { uppercaseAscii } from "@uncutsql/core/utils";

import { frozen } from "./frozen.ts";
import { contextualNameKeywords, keywords } from "./keywords.ts";

/** The reserved and contextual words that SQLite-family name codecs read. */
export interface SqliteLexicon {
  /** Reserved words that SQLite still accepts as unquoted names. */
  readonly contextualNames: ReadonlySet<string>;
  /** Words that a bare identifier cannot spell (lang_keywords.html). */
  readonly reservedWords: ReadonlySet<string>;
}

const rejectMutation = (): never => {
  // oxlint-disable-next-line workspace/no-throw -- a Set mutator can only refuse by throwing; a silent no-op would hide the bug
  throw new TypeError("A frozen lexicon cannot be modified");
};

const frozenSet = (words: readonly string[]): ReadonlySet<string> => {
  const set = new Set<string>(words);
  set.add = rejectMutation;
  set.clear = rejectMutation;
  set.delete = rejectMutation;
  return frozen(set);
};

const folded = (words: ReadonlySet<string>): string[] => {
  const result: string[] = [];
  for (const word of words) {
    result.push(uppercaseAscii(word));
  }
  return result;
};

/** Copies a lexicon into private Sets of uppercase words, so later changes to its Sets have no effect. */
export const copyLexicon = (lexicon: SqliteLexicon): SqliteLexicon => ({
  contextualNames: new Set<string>(folded(lexicon.contextualNames)),
  reservedWords: new Set<string>(folded(lexicon.reservedWords)),
});

/** A folded, frozen copy whose Sets reject mutation. */
export const freezeLexicon = (lexicon: SqliteLexicon): SqliteLexicon =>
  frozen({
    contextualNames: frozenSet(folded(lexicon.contextualNames)),
    reservedWords: frozenSet(folded(lexicon.reservedWords)),
  });

/** SQLite's own lexicon. */
export const sqliteLexicon: SqliteLexicon = freezeLexicon({
  contextualNames: new Set<string>(contextualNameKeywords),
  reservedWords: new Set<string>(keywords),
});
