-- Self-written fixture: objects that extract omits, one of them outside `public`.
CREATE SCHEMA other;

CREATE DOMAIN other.code AS text;

CREATE DOMAIN public.positive AS integer CHECK (VALUE > 0);

CREATE TABLE public.accounts (id integer PRIMARY KEY);

CREATE POLICY everyone ON public.accounts USING (true);
