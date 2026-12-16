-- WARNING: Sequence a.counter is dropped: its current value is lost.
-- WARNING: Sequence a.counter moves to b.counter: it is dropped and created, so numbering restarts at START (1); declare START WITH above the current value to continue it.
BEGIN;
DROP SEQUENCE a.counter RESTRICT;
CREATE SEQUENCE b.counter AS BIGINT;
COMMIT;
