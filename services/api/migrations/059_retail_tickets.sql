-- A support case refers either to one physical line or to one feeding order.
-- Existing unrelated tickets may continue to have no order at all.
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS retail_id text REFERENCES retail(id);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='tickets'::regclass AND conname='ticket_one_order'
  ) THEN
    ALTER TABLE tickets ADD CONSTRAINT ticket_one_order
      CHECK (retail_id IS NULL OR order_id IS NULL);
  END IF;
END $$;
