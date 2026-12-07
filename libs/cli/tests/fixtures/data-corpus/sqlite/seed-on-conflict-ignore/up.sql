BEGIN;
INSERT INTO feature_flags (name, enabled) VALUES ('new_checkout', 0) ON CONFLICT (name) DO NOTHING;
INSERT INTO feature_flags (name, enabled) VALUES ('dark_mode', 1) ON CONFLICT (name) DO NOTHING;
COMMIT;
