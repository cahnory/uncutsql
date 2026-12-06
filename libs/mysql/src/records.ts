/** Whether `value` is an object that is neither `null` nor an array: an AST node or model record. */
export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
