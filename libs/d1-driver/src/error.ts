import { Data } from "effect";

/** Every failure of the D1 driver. `statement` is the statement concerned, when there is one. */
export class D1ExecutionError extends Data.TaggedError("D1ExecutionError")<{
  readonly message: string;
  readonly statement?: string;
}> {}

export const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);
