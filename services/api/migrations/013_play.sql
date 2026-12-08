ALTER TABLE controls ADD COLUMN IF NOT EXISTS queue_seq bigserial;
ALTER TABLE controls ADD COLUMN IF NOT EXISTS deadline_ms bigint;
ALTER TABLE controls ADD COLUMN IF NOT EXISTS end_reason text;
ALTER TABLE pets ADD COLUMN IF NOT EXISTS interaction_pause_until bigint not null default 0;
ALTER TABLE toy_commands ADD COLUMN IF NOT EXISTS ack jsonb;
UPDATE controls SET deadline_ms=started_ms+60000 WHERE started_ms IS NOT NULL AND deadline_ms IS NULL;
CREATE INDEX IF NOT EXISTS control_budget ON controls(pet,started_ms);
CREATE INDEX IF NOT EXISTS control_fifo ON controls(pet,state,queue_seq);
DROP TRIGGER IF EXISTS play_pause_changed ON pets;
CREATE TRIGGER play_pause_changed AFTER UPDATE OF interaction_pause_until ON pets FOR EACH ROW
WHEN (OLD.interaction_pause_until IS DISTINCT FROM NEW.interaction_pause_until)
EXECUTE FUNCTION gh_habitat_state_event();
