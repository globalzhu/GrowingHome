CREATE TABLE IF NOT EXISTS resident_departures (
  pet text primary key references pets, reason text not null check(reason in ('retired','adopted','died','unknown')),
  departed_ms bigint, tribute text not null, recorded_by text not null
);
-- Earlier sandboxes allowed a bare health change. Do not invent a cause or date.
INSERT INTO resident_departures(pet,reason,tribute,recorded_by)
  SELECT id,'unknown','','legacy' FROM pets WHERE health='departed' ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS meal_gift_choices (
  order_id text primary key references orders, from_slot text not null references slots,
  target_slot text not null references slots, chosen_ms bigint not null,
  transferred_ms bigint, check(from_slot <> target_slot)
);
CREATE INDEX IF NOT EXISTS departure_slots ON slots(pet,kind,due_ms);
CREATE OR REPLACE FUNCTION gh_departed_final() RETURNS trigger AS $$
BEGIN
  IF OLD.health='departed' AND NEW.health<>'departed' THEN
    RAISE EXCEPTION 'Departed residents cannot reopen';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS gh_departed_final_update ON pets;
CREATE TRIGGER gh_departed_final_update BEFORE UPDATE OF health ON pets
  FOR EACH ROW EXECUTE FUNCTION gh_departed_final();
