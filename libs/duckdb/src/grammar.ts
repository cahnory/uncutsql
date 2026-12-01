import { lazy } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { duckdbExpressionMembers, rejectedSubqueries } from "./codecs/expression/duckdb-members.ts";
import { expressionFamily } from "./codecs/expression/expression-family.ts";
import type { ExpressionFamily } from "./codecs/expression/expression-family.ts";
import { tokenPositions } from "./codecs/expression/members.ts";
import type { Expression } from "./codecs/expression/types.ts";
import { duckdbNames } from "./codecs/lexical.ts";
import type { DuckdbNames } from "./codecs/lexical.ts";
import { typeNameRule } from "./codecs/type-name.ts";
import type { TypeName } from "./codecs/type-name.ts";
import { copyLexicon, duckdbLexicon, freezeLexicon } from "./lexer/lexicon.ts";
import type { DuckdbLexicon } from "./lexer/lexicon.ts";
import { trivia } from "./lexer/trivia.ts";

/** The codecs of one DuckDB grammar. Each `duckdbGrammar()` call builds its own. */
export interface DuckdbGrammar {
  /** The expression of ADR 0013 Decision 4. */
  readonly expression: Codec<Expression>;
  /** The name codecs, one per grammar position, built from the grammar's lexicon. */
  readonly lexical: DuckdbNames;
  /** A frozen copy of the grammar's keywords. */
  readonly lexicon: DuckdbLexicon;
  /** A column type of ADR 0013 Decision 4, nested types included. */
  readonly typeName: Codec<TypeName>;
}

/** The factories an assembly calls. Internal: tests instrument them. */
export interface DuckdbGrammarRules {
  readonly duckdbNames: typeof duckdbNames;
  readonly expressionFamily: typeof expressionFamily;
  readonly expressionMembers: typeof duckdbExpressionMembers;
  readonly typeName: typeof typeNameRule;
}

export const duckdbGrammarRules: DuckdbGrammarRules = Object.freeze({
  duckdbNames,
  expressionFamily,
  expressionMembers: duckdbExpressionMembers,
  typeName: typeNameRule,
});

/**
 * Assembles a grammar from its factories: the composition root of the dialect. The lexicon is
 * copied first. The type-name knot and the expression knot are each tied once here with `lazy`;
 * casts and typed literals receive the type name as a parameter, and types never contain
 * expressions, so the knots do not cross. Member records are plain frozen records built here;
 * decoding and encoding build nothing. Nothing is registered or shared, so grammars coexist.
 */
export const assembleDuckdbGrammar = (rules: DuckdbGrammarRules): DuckdbGrammar => {
  const lexicon = copyLexicon(duckdbLexicon);
  const lexical = rules.duckdbNames(lexicon);
  // STRUCT, MAP, UNION and the [] suffixes contain types: the rule reads itself through the knot.
  const typeName: Codec<TypeName> = lazy(() => type);
  const type = rules.typeName({ lexicon, typeName });
  const tokens = tokenPositions(trivia);
  const expression: Codec<Expression> = lazy(() => family.expression);
  // No subquery in the subset: the record rejects them, and a later task ties a query knot here.
  const subqueries = Object.freeze(rejectedSubqueries(tokens));
  const expressionLexical = { lexicon, names: lexical, tokens, typeName: type };
  const family: ExpressionFamily<Expression> = rules.expressionFamily({
    expression,
    members: (context) =>
      Object.freeze(rules.expressionMembers(context, expressionLexical, subqueries)),
    trivia,
  });
  return Object.freeze({
    expression,
    lexical,
    lexicon: freezeLexicon(lexicon),
    typeName: type,
  });
};

/**
 * Builds an independent DuckDB grammar: a frozen record of codecs, built once per call. Nothing
 * is registered or shared, so grammars coexist.
 */
export const duckdbGrammar = (): DuckdbGrammar => assembleDuckdbGrammar(duckdbGrammarRules);

/** The default grammar. The published codecs are its fields. */
export const grammar: DuckdbGrammar = duckdbGrammar();

/** The column type codec of the default grammar. */
export const typeName: Codec<TypeName> = grammar.typeName;

/** The expression of the default grammar. */
export const expression: Codec<Expression> = grammar.expression;
