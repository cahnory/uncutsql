import { document, followedBy } from "@uncutsql/codec";

import { grammar } from "./grammar.ts";
import { terminator } from "./operators/terminator.ts";
import { trivia } from "./operators/trivia.ts";

/** A query body without its statement terminator. Supports SELECT cores and VALUES. */
export const queryGrammar = grammar.queries.result;
export const sqlQuery = document(followedBy(queryGrammar, terminator), trivia);
export type {
  CommonTableExpression,
  CompoundOperator,
  CompoundQuery,
  FromClause,
  GroupedSource,
  IndexHint,
  JoinConstraint,
  JoinedSource,
  JoinModifier,
  JoinOperator,
  LimitClause,
  Query,
  QueryBody,
  QueryCore,
  ResultColumn,
  SelectCore,
  SelectQuery,
  SubquerySource,
  TableReferenceSource,
  TableSource,
  ValuesQuery,
  WithClause,
} from "./codecs/query/types.ts";
