---
"@uncutsql/core": major
---

The package entry no longer exports internal diff and data-flow helpers that no other package used: `compareTable`, `composeFlows`, `constraintsEqual`, `diffComments`, `diffEnums`, `diffFunctions`, `diffSequences`, `diffTriggers`, `flowDiagnostic`, `invertedEnumRenames`, `nameSpan`, `namespaceKey`, `namespaceOf`, `sequenceRenames`, `superficiallyEqual` and `valueReads`, with the `NetFlow`, `NetTable` and `SequenceRenames` types. Every type reachable from the remaining exports is still exported.

`ParsedScript` and `SourceTree`, which `followingScript` and `followingDiagnostics` return, are now exported, so a consumer's declaration emit can name them.
