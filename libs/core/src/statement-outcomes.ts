/**
 * Diagnostic codes for statements that parse but that replay does not apply (ADR 0053 Decisions 3,
 * 4.2 and 6). Dialects set them on `DiffDiagnostic`, located with `statement` and `document` as
 * every replay diagnostic is (ADR 0036 Decision 3.3).
 */

/**
 * The model does not handle the statement yet: a limit of UncutSQL, not a mistake of the author.
 * The message ends with "not supported yet", e.g.
 * `CREATE DOMAIN public.email: domains are not supported yet`.
 */
export const NotModelledYet = "NotModelledYet";

/**
 * The statement's effect cannot be read from its text. The message says what to write instead
 * ("write the statements directly").
 */
export const OpaqueStatement = "OpaqueStatement";

/** A precondition failure: the statement ends a transaction or savepoint that is not open. */
export const UnmatchedTransaction = "UnmatchedTransaction";

export type StatementOutcomeCode =
  | typeof NotModelledYet
  | typeof OpaqueStatement
  | typeof UnmatchedTransaction;
