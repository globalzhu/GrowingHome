CREATE TABLE IF NOT EXISTS gh_care_model_settings (
 provider text PRIMARY KEY, model text NOT NULL, revision integer NOT NULL CHECK (revision > 0)
);
