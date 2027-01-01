import { Cause, Exit, Option } from "effect";

/**
 * The message of the error that failed `exit`, as a sentence followed by a space, to put before the
 * message of a later cleanup failure; empty when `exit` holds no error.
 */
export const earlierFailure = <A, E>(
  exit: Exit.Exit<A, E>,
  describe: (error: E) => string,
): string => {
  const earlier = Exit.isFailure(exit)
    ? Option.map(Cause.findErrorOption(exit.cause), describe)
    : Option.none<string>();
  return Option.match(earlier, {
    onNone: () => "",
    onSome: (message) => `${message.replace(/\.$/, "")}. `,
  });
};
