/**
 * Definition keys that name a collation, shared by domains, range types and the collation users
 * check. They live in a module without imports so model/collations.ts can read them without an
 * import cycle.
 */
export const domainCollationKey = "postgresql:collation";
export const domainCollationSchemaKey = "postgresql:collationSchema";
export const rangeCollationKey = "postgresql:collation";
