-- Self-written fixture: every object is extracted, and the first migration replays.
CREATE SCHEMA app;

CREATE TYPE public.mood AS ENUM ('sad', 'happy');

CREATE TABLE app.authors (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  mood public.mood DEFAULT 'happy',
  CHECK (name <> '')
);

CREATE TABLE public.books (
  id serial PRIMARY KEY,
  author integer NOT NULL REFERENCES app.authors
);

CREATE INDEX books_author ON public.books (author);

CREATE VIEW public.names AS SELECT name FROM app.authors;
