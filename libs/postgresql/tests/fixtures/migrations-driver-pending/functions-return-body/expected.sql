BEGIN;
CREATE TYPE public.pair AS (a INTEGER, b TEXT);
CREATE FUNCTION public.add_up(VARIADIC nums INTEGER[]) RETURNS INTEGER LANGUAGE sql RETURN cardinality(nums);
CREATE FUNCTION public.make_pair() RETURNS public.pair LANGUAGE sql RETURN ROW(1, 'a')::public.pair;
CREATE FUNCTION public.counted() RETURNS INTEGER LANGUAGE sql RETURN public.add_up(1, 2, 3);
CREATE FUNCTION public.total_with(extra INTEGER DEFAULT 0) RETURNS BIGINT LANGUAGE sql RETURN (SELECT sum(price) FROM public.items) + extra;
COMMIT;
