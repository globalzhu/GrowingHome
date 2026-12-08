CREATE OR REPLACE FUNCTION gh_habitat_state_event() RETURNS trigger AS $$
BEGIN
  INSERT INTO event_outbox(channel,kind,detail,ts)
  VALUES('habitat:'||NEW.habitat,'state',jsonb_build_object('pet',NEW.id,'health',NEW.health,'available',NEW.health='active' AND NEW.fault='none'),(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS habitat_state_changed ON pets;
CREATE TRIGGER habitat_state_changed AFTER UPDATE OF health,fault,policy ON pets FOR EACH ROW
WHEN (OLD.health IS DISTINCT FROM NEW.health OR OLD.fault IS DISTINCT FROM NEW.fault OR OLD.policy IS DISTINCT FROM NEW.policy)
EXECUTE FUNCTION gh_habitat_state_event();
