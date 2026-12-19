-- WARNING: Operator public.~~~(integer,integer) is dropped and created, so its dependents are rebuilt: CHECK constraint ordered of public.t
BEGIN;
DROP VIEW public.v;
ALTER TABLE public.t DROP CONSTRAINT ordered;
DROP OPERATOR public.~~~(INTEGER, INTEGER);
CREATE OPERATOR public.~~~ (FUNCTION = public.le, LEFTARG = INTEGER, RIGHTARG = INTEGER);
ALTER OPERATOR public.!==(INTEGER, INTEGER) SET (NEGATOR = OPERATOR(public.===));
ALTER OPERATOR public.<<<(INTEGER, BIGINT) SET (RESTRICT = pg_catalog.scalargtsel, JOIN = pg_catalog.scalarltjoinsel, COMMUTATOR = OPERATOR(public.>>>));
ALTER OPERATOR public.<=>(INTEGER, INTEGER) SET (RESTRICT = NONE, JOIN = NONE);
ALTER OPERATOR public.<=>(INTEGER, INTEGER) OWNER TO pg_read_all_data;
ALTER OPERATOR public.===(INTEGER, INTEGER) SET (HASHES, MERGES);
ALTER TABLE public.t ADD CONSTRAINT ordered CHECK (a ~~~ b);
CREATE VIEW public.v AS SELECT a FROM public.t WHERE a ~~~ b;
COMMIT;
