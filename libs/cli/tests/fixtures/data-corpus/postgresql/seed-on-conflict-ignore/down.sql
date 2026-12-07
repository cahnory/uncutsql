BEGIN;
DELETE FROM feature_flags WHERE name IN ('new_checkout', 'dark_mode');
COMMIT;
