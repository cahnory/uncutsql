-- Self-written fixture: objects that extract omits, one of them outside `public`.
CREATE SCHEMA other;

CREATE UNLOGGED TABLE other.code (id integer);

CREATE UNLOGGED TABLE public.positive (id integer);

CREATE TABLE public.accounts (id integer PRIMARY KEY);

CREATE POLICY everyone ON public.accounts USING (true);
