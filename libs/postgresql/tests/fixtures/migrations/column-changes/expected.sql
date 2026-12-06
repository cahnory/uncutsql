-- WARNING: Dropping column public.account.legacy removes its data.
-- WARNING: Setting NOT NULL on public.account.score fails if a row holds NULL.
-- WARNING: Changing public.account.note from text to character varying(200) may round, truncate or reject existing values.
BEGIN;
DROP VIEW public.account_emails;
DROP INDEX public.account_legacy;
ALTER TABLE public.login DROP CONSTRAINT login_account_fkey;
ALTER TABLE public.account DROP CONSTRAINT account_legacy_check;
ALTER TABLE public.account RENAME COLUMN nickname TO handle;
ALTER TABLE public.account RENAME CONSTRAINT account_nickname_key TO account_handle_key;
ALTER TABLE public.account DROP COLUMN legacy;
ALTER TABLE public.account ADD COLUMN created INTEGER CONSTRAINT account_created_not_null NOT NULL DEFAULT 0;
ALTER TABLE public.account ADD COLUMN owner INTEGER;
ALTER TABLE public.account ALTER COLUMN id TYPE BIGINT USING id::BIGINT;
ALTER TABLE public.account ALTER COLUMN email TYPE CHARACTER VARYING(100);
ALTER TABLE public.account ALTER COLUMN score TYPE BIGINT USING score::BIGINT;
ALTER TABLE public.account ALTER COLUMN note TYPE CHARACTER VARYING(200);
ALTER TABLE public.account ALTER COLUMN score SET NOT NULL;
ALTER TABLE public.account ALTER COLUMN note DROP NOT NULL;
ALTER TABLE public.account ALTER COLUMN score SET DEFAULT 1;
ALTER TABLE public.account ADD CONSTRAINT account_owner_fkey FOREIGN KEY (owner) REFERENCES public.account (id);
ALTER TABLE public.login ADD CONSTRAINT login_account_fkey FOREIGN KEY (account) REFERENCES public.account (id);
CREATE VIEW public.account_emails AS SELECT email FROM public.account;
COMMIT;
