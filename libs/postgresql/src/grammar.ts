import { lazy } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { expressionFamily } from "./codecs/expression/expression-family.ts";
import type { ExpressionFamily } from "./codecs/expression/expression-family.ts";
import {
  postgresqlExpressionMembers,
  rejectedSubqueries,
} from "./codecs/expression/postgresql-members.ts";
import type { Expression } from "./codecs/expression/types.ts";
import { postgresNames } from "./codecs/lexical.ts";
import type { PostgresNames } from "./codecs/lexical.ts";
import { typeName } from "./codecs/type-name.ts";
import type { TypeName } from "./codecs/type-name.ts";
import { copyLexicon, freezeLexicon, postgresLexicon } from "./lexer/lexicon.ts";
import type { PostgresLexicon } from "./lexer/lexicon.ts";

/** The codecs of one PostgreSQL grammar. Each `postgresqlGrammar()` call builds its own. */
export interface PostgresqlGrammar {
  /**
   * The restricted expression (`b_expr`) that column `DEFAULT` reads: `AND`, `OR`, `NOT`, `IS`,
   * `IN`, `BETWEEN`, `LIKE` and `COLLATE` need parentheses, so `1 NOT NULL` stops before
   * `NOT NULL`. Its encoder parenthesizes any node outside `b_expr`.
   */
  readonly defaultExpression: Codec<Expression>;
  /** The full expression of ADR 0003 Decision 4. */
  readonly expression: Codec<Expression>;
  /** A frozen copy of the grammar's key words. */
  readonly lexicon: PostgresLexicon;
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

/** The factories an assembly calls. Internal: tests instrument them; there is no override. */
export interface PostgresqlGrammarRules {
  readonly expressionFamily: typeof expressionFamily;
  readonly expressionMembers: typeof postgresqlExpressionMembers;
  readonly postgresNames: typeof postgresNames;
  readonly typeName: typeof typeName;
}

export const postgresqlGrammarRules: PostgresqlGrammarRules = Object.freeze({
  expressionFamily,
  expressionMembers: postgresqlExpressionMembers,
  postgresNames,
  typeName,
});

/**
 * Assembles a grammar from its factories: the composition root of the dialect. It copies the
 * lexicon, builds the names and the type name once, then the expression. The expression's
 * self-reference is tied once here with `lazy`; decoding and encoding build nothing.
 */
export const assemblePostgresqlGrammar = (rules: PostgresqlGrammarRules): PostgresqlGrammar => {
  const lexicon = copyLexicon(postgresLexicon);
  const names = rules.postgresNames(lexicon);
  const type = rules.typeName();
  const expression: Codec<Expression> = lazy(() => family.expression);
  const subqueries = rejectedSubqueries();
  const lexical = { columnNameKeywords: lexicon.columnName, names, typeName: type };
  const family: ExpressionFamily<Expression> = rules.expressionFamily({
    expression,
    members: (context) => rules.expressionMembers(context, lexical, subqueries),
  });
  return Object.freeze({
    defaultExpression: family.defaultExpression,
    expression,
    lexicon: freezeLexicon(lexicon),
    names,
    typeName: type,
  });
};

/**
 * Builds an independent PostgreSQL grammar: a frozen record of codecs, built once per call.
 * Nothing is registered or shared, so grammars coexist.
 */
export const postgresqlGrammar = (): PostgresqlGrammar =>
  assemblePostgresqlGrammar(postgresqlGrammarRules);

/** The default grammar. The published codecs are its fields. */
export const grammar: PostgresqlGrammar = postgresqlGrammar();

/** The full PostgreSQL expression of the default grammar. */
export const expression: Codec<Expression> = grammar.expression;
