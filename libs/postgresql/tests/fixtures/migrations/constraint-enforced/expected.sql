-- WARNING: Validating constraint child_parent_fkey of public.child fails if a row violates it.
BEGIN;
ALTER TABLE public.child DROP CONSTRAINT child_amount_check;
ALTER TABLE public.child ADD CONSTRAINT child_amount_check CHECK (amount > 0);
ALTER TABLE public.child ALTER CONSTRAINT child_parent_fkey ENFORCED;
COMMIT;
