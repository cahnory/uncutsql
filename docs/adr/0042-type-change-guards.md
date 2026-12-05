# ADR 0042 — Type change guards

**Proposed (2026-12-05).** Column type changes that may lose or fail on data become explicit decisions guarded at apply time. The [type change guards roadmap](../roadmaps/type-change-guards.md) tracks implementation.

## Inventory

To be completed by TCG-01.

## Decisions

### Exact round trip when the reverse conversion is not faithful

The loss check on a generated conversion is type and round trip (roadmap, Decided). Round trip means the original value is recovered exactly. A reverse conversion that saturates, clamps or rounds back onto the original value does not prove that the value survived.

Fact: bundled SQLite 3.54.1 was probed with 9223372036854775807 in a STRICT INTEGER column. `CAST(v AS REAL)` gives a REAL (2^63) that compares unequal to the source, because SQLite compares INTEGER and REAL values exactly. `CAST(CAST(v AS REAL) AS INTEGER)` saturates back to 9223372036854775807. So a predicate made only of a type check and a round trip passed a lossy value, and a user who answered "guard" would have lost precision silently.

Choice: for SQLite INTEGER → REAL, the loss predicate also requires an exact comparison of the converted value with the original. A non-NULL value converts without loss only when `typeof(CAST(v AS REAL)) = 'real' AND CAST(CAST(v AS REAL) AS INTEGER) = v AND CAST(v AS REAL) = v`. NULL is never a loss. The same rule applies to every other type pair of either dialect whose reverse conversion is not faithful (it saturates, clamps or rounds). Such pairs are found by probing both bounds of the source type. For each of them, the loss predicate adds an exact comparison of the converted value with the original, in a domain where the engine compares them exactly. This rule does not change the classification of a pair: STRICT INTEGER → REAL stays "may lose"; the non-STRICT pair follows the decision "Non-STRICT source columns hold any storage class".

Reason: invariant 1 (no silent coercion) and the Decided definition of round trip (converting back gives the original) require the guard to flag every lossy value. The exact comparison only adds guards. It adds no question, no answer, no refusal at generate and no new failure at apply.

Rejected: refusing INTEGER → REAL at generate. That would be a new refusal, which only the user may decide.

If a pair has neither a faithful round trip nor an exact comparison, TCG-01 stops and reports the probe facts instead of choosing a predicate.

### Non-STRICT source columns hold any storage class

Choice: in SQLite, the classification of a type change (lossless, may lose, may fail, both), its convertibility predicate and its loss predicate cover every storage class the source column can hold, not only the one its declared type suggests. Any column of a non-STRICT table, whatever its declared type, can hold NULL, INTEGER, REAL, TEXT and BLOB values, because affinity converts only the values it can and stores the others unchanged. An `ANY` column of a STRICT table can also hold all five. A typed column of a STRICT table holds only NULL and the storage class its declared type admits. The source table's mode decides which storage classes the source can hold. The target column's declared type decides the `CAST`. A pair is "may fail" or "both" whenever some storage class the source can hold does not convert to the target, that is, whenever the `CAST` would invent a value. So non-STRICT INTEGER → REAL is "both" and asks the loss question and the failure question, while STRICT INTEGER → REAL stays "may lose". The ADR lists STRICT and non-STRICT sources as separate rows wherever their classification or predicates differ.

Fact: on bundled SQLite 3.54.1 (2026-12-05), `CREATE TABLE old(v INTEGER); INSERT INTO old VALUES (12), (9223372036854775807), ('abc'), ('12abc'); SELECT typeof(v), quote(v), quote(CAST(v AS REAL)) FROM old;` keeps 'abc' and '12abc' as TEXT in the INTEGER column, and `CAST(v AS REAL)` turns them into `0.0` and `12.0`. The integer bound converts to `9.2233720368547758e+18`, and the exact loss predicate flags it.

Reason: invariants 2 and 3 say that accepting loss never covers values that can't be converted, and that no answer lets the engine invent a value. If the non-STRICT pair offered only "accept loss", the copy would turn 'abc' into 0.0. Classifying it "both" uses the two existing question kinds and the Decided rule that a conversion with both possibilities asks both questions. Its failure guard is the one the roadmap describes. It adds no question kind, no answer, no refusal at generate and no new kind of failure at apply.

Rejected: keeping "may lose" for both table modes. That would need either a refusal at generate or a failure guard on a pair that asks no failure question, and the roadmap describes neither.
