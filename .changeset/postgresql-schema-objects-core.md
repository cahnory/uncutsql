---
"@uncutsql/core": major
---

`DatabaseSchema` gains the lists `eventTriggers`, `rules`, `policies` and `statistics`, with `validateDatabase` checks for a repeated name or key (`DuplicateEventTrigger`, `DuplicateRule`, `DuplicatePolicy`, `DuplicateStatistics`), `diffDatabases` changes for each, procedures (`CreateEventTrigger`, `DropEventTrigger`, `AlterEventTrigger`, `CreateRule`, `DropRule`, `ReplaceRule`, `CreatePolicy`, `DropPolicy`, `AlterPolicy`, `CreateStatistics`, `DropStatistics`, `AlterStatistics`) and the comment kinds `eventTrigger`, `rule`, `policy` and `statistics` of `CommentTarget`. `replayProbesAfter` replays a setup once through the optional `Dialect.replayAfter`, which gives the flows and failures of the combined replay.

Breaking: `DatabaseDiff["changes"]`, `MigrationProcedure` and `CommentTarget` gain the variants above, and the decoder accepts the four keys. Breaking for exhaustive consumers.
