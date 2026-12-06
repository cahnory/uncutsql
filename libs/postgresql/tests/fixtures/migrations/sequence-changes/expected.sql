-- WARNING: Dropping table public.old removes all its data.
-- WARNING: Sequence public.old_id_seq is dropped: its current value is lost.
-- WARNING: Sequence public.gone is dropped: its current value is lost.
-- WARNING: Sequence public.counter changes START to 100: this is the value a RESTART would use, not the next value, which stays as it is.
BEGIN;
ALTER TABLE public.u ALTER COLUMN n DROP DEFAULT;
ALTER SEQUENCE public.loose OWNED BY NONE;
DROP TABLE public.old;
DROP SEQUENCE public.gone RESTRICT;
ALTER TABLE public.t RENAME TO item;
ALTER SEQUENCE public.t_id_seq RENAME TO item_id_seq;
ALTER TABLE public.item RENAME CONSTRAINT t_pkey TO item_pkey;
ALTER TABLE public.item RENAME CONSTRAINT t_id_not_null TO item_id_not_null;
CREATE SEQUENCE public.fresh AS SMALLINT START WITH 10;
ALTER SEQUENCE public.counter INCREMENT BY 5 MAXVALUE 1000 START WITH 100 CYCLE;
ALTER SEQUENCE public.item_id_seq AS BIGINT;
ALTER TABLE public.item ALTER COLUMN id TYPE BIGINT USING id::BIGINT;
ALTER SEQUENCE public.fresh OWNED BY public.u.n;
COMMIT;
