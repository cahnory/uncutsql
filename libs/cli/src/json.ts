import { Effect } from "effect";

const decimal = (spelling: string) => {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(spelling);
  if (!match) {
    return undefined;
  }
  const [, sign, integer, fraction = "", exponent = "0"] = match;
  const digits = `${integer}${fraction}`.replace(/^0+/, "");
  const trimmed = digits.replace(/0+$/, "");
  return trimmed === ""
    ? { digits: "0", exponent: 0, sign }
    : {
        digits: trimmed,
        exponent: Number(exponent) - fraction.length + (digits.length - trimmed.length),
        sign,
      };
};

/** Whether two decimal spellings denote the same number, signed zero included. */
const sameDecimal = (left: string, right: string) => {
  const a = decimal(left);
  const b = decimal(right);
  return (
    a !== undefined &&
    b !== undefined &&
    a.sign === b.sign &&
    a.digits === b.digits &&
    a.exponent === b.exponent
  );
};

/**
 * Parse JSON, refusing a number the parser cannot keep as written: generated SQL spells a number
 * from its parsed value, so `0.10000000000000001` or `9007199254740993` would silently become
 * another value (ADR 0042, "Core question flow", point 8).
 */
export const parseExactJson = (text: string): Effect.Effect<unknown, SyntaxError> =>
  Effect.gen(function* () {
    let inexact: { readonly source: string; readonly value: number } | undefined;
    const parsed = yield* Effect.try({
      catch: (cause) => (cause instanceof SyntaxError ? cause : new SyntaxError(String(cause))),
      try: () =>
        JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
          const source = context?.source;
          if (
            inexact === undefined &&
            typeof value === "number" &&
            source !== undefined &&
            !sameDecimal(source, String(value))
          ) {
            inexact = { source, value };
          }
          return value;
        }) as unknown,
    });
    if (inexact !== undefined) {
      return yield* Effect.fail(
        new SyntaxError(
          `The number ${inexact.source} cannot be represented exactly; it would be read as ${String(inexact.value)}.`,
        ),
      );
    }
    return parsed;
  });
