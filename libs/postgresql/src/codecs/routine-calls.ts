// `DO` and `CALL` (ADR 0075 Decision 12), as PostgreSQL 18's `DoStmt` and `CallStmt`.
import { Effect } from "effect";

import { parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import type { FunctionBody } from "../lexer/strings.ts";
import { need, statementCodec, take, takeWordOrString } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { functionBodyValue, keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** `DO [LANGUAGE language] code`; the clauses are read in either order. */
export interface Do {
  readonly _tag: "Do";
  readonly code: FunctionBody;
  /** `plpgsql` when absent. */
  readonly language?: string;
}

/** `CALL [schema.]name(arguments)`: the arguments are those of a function call. */
export interface Call {
  readonly _tag: "Call";
  readonly arguments: readonly Expression[];
  readonly name: string;
  readonly schema?: string;
}

const words = {
  call: keyword("CALL"),
  do: keyword("DO"),
  language: keyword("LANGUAGE"),
};

export const doRule = (names: PostgresNames): Codec<Do> =>
  statementCodec<Do>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.do)) === undefined) {
          return yield* Effect.fail(parseError(start, "DO"));
        }
        let code: FunctionBody | undefined;
        let language: string | undefined;
        while (true) {
          const at = state.cursor;
          if ((yield* take(state, words.language)) !== undefined) {
            if (language !== undefined) {
              return yield* rejectAt(at, "conflicting or redundant options");
            }
            const found = yield* takeWordOrString(names, state);
            if (found === undefined) {
              return yield* rejectAt(state.cursor, "a language name");
            }
            language = found.value;
            continue;
          }
          const body = yield* take(state, functionBodyValue);
          if (body === undefined) {
            break;
          }
          if (code !== undefined) {
            return yield* rejectAt(at, "conflicting or redundant options");
          }
          code = body.value;
        }
        if (code === undefined) {
          return yield* rejectAt(
            state.cursor,
            language === undefined ? "a string constant" : "no inline code specified",
          );
        }
        return { _tag: "Do" as const, code, ...(language === undefined ? {} : { language }) };
      }),
    (value) =>
      Effect.gen(function* () {
        const language =
          value.language === undefined
            ? ""
            : ` LANGUAGE ${yield* names.columnId.encode(value.language)}`;
        return `DO${language} ${yield* functionBodyValue.encode(value.code)}`;
      }),
  );

/** `call` is the codec of the expression a `CALL` names: only a plain function call is one. */
export const callRule = (call: Codec<Expression>): Codec<Call> =>
  statementCodec<Call>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.call)) === undefined) {
          return yield* Effect.fail(parseError(start, "CALL"));
        }
        const at = state.cursor;
        const found = yield* need(state, call);
        // `*`, `DISTINCT`, `ORDER BY`, `FILTER`, `OVER` and `WITHIN GROUP` are of aggregates.
        if (
          found._tag !== "FunctionCall" ||
          found.arguments === "*" ||
          Object.keys(found).some((key) => !["_tag", "arguments", "name", "schema"].includes(key))
        ) {
          return yield* rejectAt(at, "a procedure name and its arguments in parentheses");
        }
        return {
          _tag: "Call" as const,
          arguments: found.arguments,
          name: found.name,
          ...(found.schema === undefined ? {} : { schema: found.schema }),
        };
      }),
    (value) =>
      Effect.map(call.encode({ ...value, _tag: "FunctionCall" }), (encoded) => `CALL ${encoded}`),
  );
