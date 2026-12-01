import { lazy } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { duckdbNames } from "./codecs/lexical.ts";
import type { DuckdbNames } from "./codecs/lexical.ts";
import { typeNameRule } from "./codecs/type-name.ts";
import type { TypeName } from "./codecs/type-name.ts";
import { copyLexicon, duckdbLexicon, freezeLexicon } from "./lexer/lexicon.ts";
import type { DuckdbLexicon } from "./lexer/lexicon.ts";

/** The codecs of one DuckDB grammar. Each `duckdbGrammar()` call builds its own. */
export interface DuckdbGrammar {
  /** The name codecs, one per grammar position, built from the grammar's lexicon. */
  readonly lexical: DuckdbNames;
  /** A frozen copy of the grammar's keywords. */
  readonly lexicon: DuckdbLexicon;
  /** A column type of ADR 0013 Decision 4, nested types included. */
  readonly typeName: Codec<TypeName>;
}

/**
 * Builds an independent DuckDB grammar: a frozen record of codecs, built once per call. The
 * lexicon is copied first, and the type-name knot is tied once here with `lazy`; decoding and
 * encoding build nothing. Nothing is registered or shared, so grammars coexist.
 */
export const duckdbGrammar = (): DuckdbGrammar => {
  const lexicon = copyLexicon(duckdbLexicon);
  const lexical = duckdbNames(lexicon);
  // STRUCT, MAP, UNION and the [] suffixes contain types: the rule reads itself through the knot.
  const typeName: Codec<TypeName> = lazy(() => type);
  const type = typeNameRule({ lexicon, typeName });
  return Object.freeze({
    lexical,
    lexicon: freezeLexicon(lexicon),
    typeName: type,
  });
};

/** The default grammar. The published codecs are its fields. */
export const grammar: DuckdbGrammar = duckdbGrammar();

/** The column type codec of the default grammar. */
export const typeName: Codec<TypeName> = grammar.typeName;
