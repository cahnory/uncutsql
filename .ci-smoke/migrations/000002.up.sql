-- uncutsql-chain v1 48b2db2a1becc4711a6787a83e2ec11cbd260e54e2ad2f3973f08bea0a66a64d 44eff8f3b9eba225893728edb0f779733a8c77fe78b0242cdc9379ed72d7b70c
BEGIN;
ALTER TABLE "main"."users" ADD COLUMN "created_at" TEXT;
COMMIT;
