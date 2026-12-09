---
"@uncutsql/core": major
---

Dialect type changes and migration decisions have changed contracts:

- `TypeChangeSupport.conversionKind` is required and returns `"explicit"` or `"implicit"`. Dialect plugins that implement `typeChange`, including plugins loaded with `loadDialectModule`, must provide it.
- `TypeChangeAnswer.classification` is optional and may be `"lossless"`. Up answers are always classified and never `lossless`; a down answer takes the inverted change's classification, which is absent when none was computed.
- Migration decision resolutions include `{ action: "migrate" }`, for table, column and enum label removals and both type-change questions. Exhaustive consumers of the resolution union must handle it.
