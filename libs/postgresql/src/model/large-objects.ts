// Large objects are data (ADR 0074 Decision 10): every statement on one is refused.

/** Why replay refuses a statement on a large object, after the words that name the statement. */
export const largeObjectRefusal =
  "large objects are data: change them from the application, not from a migration";
