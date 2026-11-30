import { lazy } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { castTypeRule, mysqlCastTypes } from "./codecs/expression/cast-type.ts";
import type { CastType } from "./codecs/expression/cast-type.ts";
import { expressionFamily } from "./codecs/expression/expression-family.ts";
import type { ExpressionFamily } from "./codecs/expression/expression-family.ts";
import { mysqlExpressionMembers, rejectedSubqueries } from "./codecs/expression/mysql-members.ts";
import type { Expression } from "./codecs/expression/types.ts";
import { mysqlNames } from "./codecs/lexical.ts";
import { typeName as typeNameRule } from "./codecs/type-name.ts";
import type { TypeName } from "./codecs/type-name.ts";
import { copyLexicon, freezeLexicon, mysqlLexicon } from "./lexer/lexicon.ts";
import type { MysqlLexicon } from "./lexer/lexicon.ts";

/** The codecs of one MySQL grammar. Each `mysqlGrammar()` call builds its own. */
export interface MysqlGrammar {
  /** The cast types of `CAST(expr AS type)`. */
  readonly castType: Codec<CastType>;
  /** The expression of ADR 0009 Decision 4. */
  readonly expression: Codec<Expression>;
  /** A frozen copy of the grammar's keywords. */
  readonly lexicon: MysqlLexicon;
  /** A column type. */
  readonly typeName: Codec<TypeName>;
}

/** The factories an assembly calls. Internal: tests instrument them; there is no override. */
export interface MysqlGrammarRules {
  readonly castType: typeof castTypeRule;
  readonly expressionFamily: typeof expressionFamily;
  readonly expressionMembers: typeof mysqlExpressionMembers;
  readonly mysqlNames: typeof mysqlNames;
  readonly typeName: typeof typeNameRule;
}

export const mysqlGrammarRules: MysqlGrammarRules = Object.freeze({
  castType: castTypeRule,
  expressionFamily,
  expressionMembers: mysqlExpressionMembers,
  mysqlNames,
  typeName: typeNameRule,
});

/**
 * Assembles a grammar from its factories: the composition root of the dialect. It copies the
 * lexicon, builds the names, the type name and the cast type once, then the expression. Member
 * records are plain frozen records built here. The expression's self-reference is tied once with
 * `lazy`; decoding and encoding build nothing.
 */
export const assembleMysqlGrammar = (rules: MysqlGrammarRules): MysqlGrammar => {
  const lexicon = copyLexicon(mysqlLexicon);
  const names = rules.mysqlNames(lexicon);
  const type = rules.typeName();
  const castType = rules.castType(Object.freeze(mysqlCastTypes()));
  const expression: Codec<Expression> = lazy(() => family.expression);
  // No subquery in the subset: the record rejects them, and a later task ties a query knot here.
  const subqueries = Object.freeze(rejectedSubqueries());
  const lexical = { castType, lexicon, names };
  const family: ExpressionFamily<Expression> = rules.expressionFamily({
    expression,
    members: (context) => Object.freeze(rules.expressionMembers(context, lexical, subqueries)),
  });
  return Object.freeze({
    castType,
    expression,
    lexicon: freezeLexicon(lexicon),
    typeName: type,
  });
};

/**
 * Builds an independent MySQL grammar: a frozen record of codecs, built once per call. It takes
 * no argument and has no override hook (ADR 0009 Decision 9). Nothing is registered or shared,
 * so grammars coexist.
 */
export const mysqlGrammar = (): MysqlGrammar => assembleMysqlGrammar(mysqlGrammarRules);

/** The default grammar. The published codecs are its fields. */
export const grammar: MysqlGrammar = mysqlGrammar();

/** The MySQL expression of the default grammar. */
export const expression: Codec<Expression> = grammar.expression;
