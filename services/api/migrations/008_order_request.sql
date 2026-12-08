ALTER TABLE orders ADD COLUMN IF NOT EXISTS requested_slot text references slots;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason text;
UPDATE orders SET requested_slot=slot WHERE requested_slot IS NULL;
