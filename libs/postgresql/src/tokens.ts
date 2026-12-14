export { skipPostgresTrivia, trivia } from "./lexer/trivia.ts";
export {
  bitStringValue,
  functionBodyValue,
  identifier,
  keyword,
  lexeme,
  numberValue,
  operator,
  operatorOf,
  parameterValue,
  postgresNames,
  punctuation,
  stringValue,
} from "./codecs/lexical.ts";
export type { PostgresNames } from "./codecs/lexical.ts";
export { copyLexicon, freezeLexicon, postgresLexicon } from "./lexer/lexicon.ts";
export type { PostgresLexicon } from "./lexer/lexicon.ts";
export { scanOperator } from "./lexer/operators.ts";
