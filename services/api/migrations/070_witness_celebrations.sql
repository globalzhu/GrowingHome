-- Legacy celebrations keep their exact order. Free witnesses share a job,
-- with at most one celebration per member and execution.
ALTER TABLE celebrations ADD COLUMN IF NOT EXISTS witness_job text REFERENCES jobs(id);
DO $$
DECLARE old_check text;
BEGIN
  SELECT conname INTO old_check FROM pg_constraint
    WHERE conrelid='celebrations'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%order_id IS NOT NULL%'
      AND pg_get_constraintdef(oid) NOT LIKE '%witness_job%';
  IF old_check IS NOT NULL THEN
    EXECUTE format('ALTER TABLE celebrations DROP CONSTRAINT %I', old_check);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='celebrations'::regclass
    AND conname='celebration_source') THEN
    ALTER TABLE celebrations ADD CONSTRAINT celebration_source CHECK (
      num_nonnulls(order_id,witness_job) = (CASE WHEN treat THEN 1 ELSE 0 END)
    );
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS celebration_per_witness ON celebrations(user_id,witness_job)
 WHERE witness_job IS NOT NULL;
