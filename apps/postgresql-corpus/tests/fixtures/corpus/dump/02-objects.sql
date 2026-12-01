CREATE FUNCTION public.touch() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at := now(); -- ; inside the body
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.touch() OWNER TO app;

CREATE TABLE public.items (
    id integer NOT NULL,
    name text
);

CREATE TABLE public.items (
    id integer NOT NULL
);

ALTER TABLE ONLY public.items
    ADD CONSTRAINT items_pkey PRIMARY KEY (id);

\unrestrict abc123
