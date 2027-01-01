// `@uncutsql/core/utils`: small dialect-independent helpers that are not part of the schema model.
export {
  compareCodePoints,
  escapeRegExp,
  isRecord,
  lowercaseAscii,
  stableJson,
  stringList,
  taggedNodes,
  uniqueSorted,
  uppercaseAscii,
} from "./values.ts";
export { redactUrlMessage, redactUrlTarget } from "./redaction.ts";
export type { UrlRedaction } from "./redaction.ts";
export { urlWithDatabase } from "./url.ts";
export { earlierFailure } from "./failure.ts";
