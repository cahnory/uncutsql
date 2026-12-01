// libSQL's vector column types (ADR 0017 L6), as `vectorIndex.c:536-560` matches them.

/** The vector type names (`vectorIndex.c:379-392`). */
export const vectorTypeNames: readonly string[] = [
  "FLOAT32",
  "F32_BLOB",
  "FLOAT64",
  "F64_BLOB",
  "FLOAT1BIT",
  "F1BIT_BLOB",
  "FLOAT8",
  "F8_BLOB",
  "FLOAT16",
  "F16_BLOB",
  "FLOATB16",
  "FB16_BLOB",
];

// A name in any case, then a parenthesized positive dimension, spaces allowed around each part.
// No name is a prefix of another followed by "(", so the alternation order does not matter.
const vectorType = new RegExp(
  `^(?:${vectorTypeNames.join("|")})\\s*\\(\\s*0*[1-9][0-9]*\\s*\\)\\s*$`,
  "i",
);

/** Whether a declared column type is a vector type, such as `F32_BLOB(3)`. */
export const isVectorType = (type: string | null | undefined): boolean =>
  typeof type === "string" && vectorType.test(type);
