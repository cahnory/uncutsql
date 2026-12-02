-- ALTER SEQUENCE … OWNED BY folds into its sequence; the first table is pg_dump's spelling of a serial column.
CREATE SCHEMA app;
CREATE TABLE public.t (id integer NOT NULL PRIMARY KEY);
CREATE SEQUENCE public.t_id_seq AS integer START WITH 1 INCREMENT BY 1 NO MINVALUE NO MAXVALUE CACHE 1;
ALTER SEQUENCE public.t_id_seq OWNED BY public.t.id;
ALTER TABLE ONLY public.t ALTER COLUMN id SET DEFAULT nextval('public.t_id_seq'::regclass);
CREATE TABLE app.u (n bigint, "Odd" integer);
CREATE SEQUENCE app.u_seq;
CREATE SEQUENCE app."Odd_seq" INCREMENT 2;
alter sequence app.u_seq owned by app.u.n;
ALTER SEQUENCE app."Odd_seq" OWNED BY app.u."Odd";
