BEGIN;
CREATE EXTENSION btree_gist SCHEMA public;
ALTER TABLE public.booking ADD CONSTRAINT booking_no_overlap EXCLUDE USING gist (room WITH =, during WITH &&) INCLUDE (note) WITH (fillfactor = '70') WHERE (room > 0) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE public.slot ADD CONSTRAINT slot_a_excl EXCLUDE (a WITH =);
ALTER TABLE public.slot ADD CONSTRAINT slot_b_excl EXCLUDE USING hash (b WITH =);
COMMIT;
