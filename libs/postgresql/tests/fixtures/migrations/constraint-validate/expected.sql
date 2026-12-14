-- WARNING: Validating NOT NULL on public.child.tag fails if a row holds NULL.
-- WARNING: Validating constraint child_amount_check of public.child fails if a row violates it.
-- WARNING: Validating constraint child_parent_fkey of public.child fails if a row violates it.
BEGIN;
ALTER TABLE public.child VALIDATE CONSTRAINT child_tag_not_null;
ALTER TABLE public.child VALIDATE CONSTRAINT child_amount_check;
ALTER TABLE public.child VALIDATE CONSTRAINT child_parent_fkey;
COMMIT;
