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
export const parseExactJson = (text: string): unknown =>
  JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    const source = context?.source;
    if (typeof value === "number" && source !== undefined && !sameDecimal(source, String(value))) {
      throw new SyntaxError(
        `The number ${source} cannot be represented exactly; it would be read as ${String(value)}.`,
      );
    }
    return value;
  });
