import { nonReservedKeywords, reservedKeywords } from "./keywords.ts";

/** MySQL's keywords as Sets of upper-case words. */
export interface MysqlLexicon {
  /** Every keyword, reserved or not: a name equal to one is written quoted. */
  readonly keywords: ReadonlySet<string>;
  /** Reserved keywords: a bare name only after `.` in a qualified name. */
  readonly reserved: ReadonlySet<string>;
}

const rejectMutation = (): never => {
  // oxlint-disable-next-line workspace/no-throw -- a Set mutator can only refuse by throwing; a silent no-op would hide the bug
  throw new TypeError("A frozen lexicon cannot be modified");
};

const upperCase = (words: Iterable<string>): Set<string> => {
  const result = new Set<string>();
  for (const word of words) {
    result.add(word.toUpperCase());
  }
  return result;
};

const frozenSet = (words: Iterable<string>): ReadonlySet<string> => {
  const set = upperCase(words);
  set.add = rejectMutation;
  set.clear = rejectMutation;
  set.delete = rejectMutation;
  return Object.freeze(set);
};

/** Copies a lexicon into private Sets of upper-case words, so later changes to its Sets have no effect. */
export const copyLexicon = (lexicon: MysqlLexicon): MysqlLexicon => ({
  keywords: upperCase(lexicon.keywords),
  reserved: upperCase(lexicon.reserved),
});

/** An upper-case, frozen copy whose Sets reject mutation. */
export const freezeLexicon = (lexicon: MysqlLexicon): MysqlLexicon =>
  Object.freeze({
    keywords: frozenSet(lexicon.keywords),
    reserved: frozenSet(lexicon.reserved),
  });

/** MySQL 8.4's keywords. */
export const mysqlLexicon: MysqlLexicon = freezeLexicon({
  keywords: new Set([...reservedKeywords, ...nonReservedKeywords]),
  reserved: new Set(reservedKeywords),
});
