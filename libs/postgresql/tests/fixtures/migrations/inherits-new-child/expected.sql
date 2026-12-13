BEGIN;
CREATE TABLE public.child (
  extra INTEGER,
  note TEXT DEFAULT 'x'
) INHERITS (public.parent);
CREATE TABLE public.grandchild (
  tag TEXT
) INHERITS (public.child);
COMMIT;
