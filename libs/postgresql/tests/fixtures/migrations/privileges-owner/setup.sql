-- Roles are cluster objects: one test database creates them for all.
DO $$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['uncutsql_priv_r', 'uncutsql_priv_s', 'uncutsql_priv_o'] LOOP
    BEGIN
      EXECUTE format('CREATE ROLE %I', name);
    EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
    END;
  END LOOP;
END $$;
