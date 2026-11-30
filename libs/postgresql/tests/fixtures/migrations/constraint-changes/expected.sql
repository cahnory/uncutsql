-- WARNING: Setting NOT NULL on public.child.other fails if a row holds NULL.
BEGIN;
ALTER TABLE public.child DROP CONSTRAINT child_parent_fkey;
ALTER TABLE public.child DROP CONSTRAINT child_code_fkey;
ALTER TABLE public.parent DROP CONSTRAINT parent_code_unique;
ALTER TABLE public.child DROP CONSTRAINT child_amount_check;
ALTER TABLE public.child DROP CONSTRAINT child_pk;
ALTER TABLE public.child DROP CONSTRAINT child_tag_key;
ALTER TABLE public.parent RENAME CONSTRAINT parent_label_check TO label_not_empty;
ALTER TABLE public.child RENAME CONSTRAINT child_amount_tag TO child_amount_tag_key;
ALTER TABLE public.child ALTER COLUMN other SET NOT NULL;
ALTER TABLE public.parent ADD CONSTRAINT parent_code_key UNIQUE NULLS NOT DISTINCT (code);
ALTER TABLE public.child ADD CONSTRAINT child_amount_check CHECK (amount >= 0);
ALTER TABLE public.child ADD CONSTRAINT child_other_check CHECK (other > 0);
ALTER TABLE public.child ADD CONSTRAINT child_other_key UNIQUE (other);
ALTER TABLE public.child ADD CONSTRAINT child_pkey PRIMARY KEY (id, other);
ALTER TABLE public.child ADD CONSTRAINT child_parent_fkey FOREIGN KEY (parent) REFERENCES public.parent (id) ON DELETE SET NULL;
ALTER TABLE public.child ADD CONSTRAINT child_code_fkey FOREIGN KEY (code) REFERENCES public.parent (code);
COMMIT;
