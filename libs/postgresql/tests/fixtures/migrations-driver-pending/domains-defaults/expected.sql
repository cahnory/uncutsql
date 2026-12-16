BEGIN;
ALTER DOMAIN public.changed_default SET DEFAULT 10;
ALTER DOMAIN public.dropped_default DROP DEFAULT;
ALTER DOMAIN public.added_default SET DEFAULT 3;
ALTER DOMAIN public.added_not_null ADD CONSTRAINT added_not_null_nn NOT NULL;
ALTER DOMAIN public.dropped_not_null DROP NOT NULL;
ALTER DOMAIN public.renamed_not_null RENAME CONSTRAINT old_name TO new_name;
COMMIT;
