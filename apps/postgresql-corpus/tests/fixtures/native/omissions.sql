-- Self-written fixture: objects that extract omits, one of them outside `public`.
CREATE SCHEMA other;

CREATE TYPE other.code AS (name text);

CREATE TYPE public.positive AS (value integer);

CREATE TABLE public.accounts (id integer PRIMARY KEY);

CREATE POLICY everyone ON public.accounts USING (true);
