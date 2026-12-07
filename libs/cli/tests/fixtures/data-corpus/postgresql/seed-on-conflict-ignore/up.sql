BEGIN;
INSERT INTO feature_flags (name, enabled) VALUES ('new_checkout', false) ON CONFLICT (name) DO NOTHING;
INSERT INTO feature_flags (name, enabled) VALUES ('dark_mode', true) ON CONFLICT (name) DO NOTHING;
COMMIT;
