// `@uncutsql/core/utils`: small dialect-independent helpers that are not part of the schema model.
export {
  compareCodePoints,
  compareCodeUnits,
  escapeRegExp,
  isRecord,
  stableJson,
  stringList,
} from "./values.ts";
export { redactUrlMessage, redactUrlTarget } from "./redaction.ts";
export type { UrlRedaction } from "./redaction.ts";
