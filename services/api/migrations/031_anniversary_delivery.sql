ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS retry_ms bigint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS due_notification_work ON notification_deliveries(retry_ms,notice_id) WHERE state='pending';
