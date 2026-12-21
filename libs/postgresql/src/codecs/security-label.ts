import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { commentTargetCodecs } from "./comment.ts";
import type { CommentOnRules, CommentTarget } from "./comment.ts";
import { finish, need, reader, take } from "./create-table/clauses.ts";
import { keyword, stringValue } from "./lexical.ts";

/**
 * `SECURITY LABEL [FOR provider] ON kind target IS 'label' | NULL` (PostgreSQL `SecLabelStmt`,
 * ADR 0073 Decision 13). `label` is absent for `IS NULL`, which removes the label of the target and
 * provider. `provider` is absent when `FOR` is not written. The target is a `CommentTarget` of one
 * of the kinds `SECURITY LABEL` names.
 */
export interface SecurityLabel {
  readonly _tag: "SecurityLabel";
  readonly label?: string;
  readonly provider?: string;
  readonly target: CommentTarget;
}

const words = {
  for: keyword("FOR"),
  is: keyword("IS"),
  label: keyword("LABEL"),
  null: keyword("NULL"),
  on: keyword("ON"),
  security: keyword("SECURITY"),
};

/** The kinds `SecLabelStmt` of PostgreSQL 18 names. */
const labelKinds: ReadonlySet<string> = new Set([
  "AGGREGATE",
  "COLUMN",
  "DATABASE",
  "DOMAIN",
  "EVENT TRIGGER",
  "FOREIGN TABLE",
  "FUNCTION",
  "LANGUAGE",
  "LARGE OBJECT",
  "MATERIALIZED VIEW",
  "PROCEDURAL LANGUAGE",
  "PROCEDURE",
  "PUBLICATION",
  "ROLE",
  "ROUTINE",
  "SCHEMA",
  "SEQUENCE",
  "SUBSCRIPTION",
  "TABLE",
  "TABLESPACE",
  "TYPE",
  "VIEW",
]);

const allowed = {
  expected:
    "AGGREGATE, COLUMN, DATABASE, DOMAIN, EVENT TRIGGER, FOREIGN TABLE, FUNCTION, LANGUAGE, LARGE OBJECT, MATERIALIZED VIEW, PROCEDURE, PUBLICATION, ROLE, ROUTINE, SCHEMA, SEQUENCE, SUBSCRIPTION, TABLE, TABLESPACE, TYPE or VIEW",
  kinds: labelKinds,
};

/**
 * Builds `SECURITY LABEL`. The provider is a non-reserved word or a string; it is written as a
 * string. An empty label is a label: PostgreSQL's `SetSecurityLabel` removes the label only for
 * `NULL`.
 */
export const securityLabelRule = ({ names, typeName }: CommentOnRules): Codec<SecurityLabel> => {
  const { decodeTarget, encodeTarget } = commentTargetCodecs({ names, typeName });
  return located(
    "SecurityLabel",
    make<SecurityLabel>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.security)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "SECURITY LABEL"));
          }
          yield* need(state, words.label);
          let provider: string | undefined;
          if ((yield* take(state, words.for)) !== undefined) {
            const written =
              (yield* take(state, stringValue)) ?? (yield* take(state, names.columnId));
            provider =
              written === undefined ? yield* need(state, names.typeFunctionName) : written.value;
          }
          yield* need(state, words.on);
          const target = yield* decodeTarget(state, allowed);
          yield* need(state, words.is);
          const base = { _tag: "SecurityLabel" as const, target };
          const scope = provider === undefined ? base : { ...base, provider };
          if ((yield* take(state, words.null)) !== undefined) {
            return finish(state, scope);
          }
          return finish(state, { ...scope, label: yield* need(state, stringValue) });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!labelKinds.has(value.target?.kind)) {
            return yield* encodeError("SECURITY LABEL does not label this kind of object");
          }
          const provider =
            value.provider === undefined ? "" : ` FOR ${yield* stringValue.encode(value.provider)}`;
          const target = yield* encodeTarget(value.target);
          const label = value.label === undefined ? "NULL" : yield* stringValue.encode(value.label);
          return `SECURITY LABEL${provider} ON ${target} IS ${label}`;
        }),
    }),
  );
};
