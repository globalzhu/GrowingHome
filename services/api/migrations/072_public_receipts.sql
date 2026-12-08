-- Revalidate shared video on every request, including pre-migration posts
-- with cached URLs. A private on-site recording has no public derivative.
CREATE OR REPLACE VIEW authorized_post_receipts AS
SELECT c.id post_id FROM contributions c JOIN receipts r ON r.id=c.receipt_id
 JOIN jobs j ON j.id=r.job AND j.pet=c.pet AND j.state='served'
 JOIN slots s ON s.id=j.slot AND s.pet=j.pet
 JOIN ledger l ON l.job=j.id AND l.kind='served' AND l.units=1
WHERE r.kind='video' AND j.served_ms IS NOT NULL AND j.cause IS DISTINCT FROM 'manual-evidence'
 AND r.sponsors IN ('[]'::jsonb,'["GrowingHome"]'::jsonb) AND r.media->>'landscape' IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM manual_proofs m WHERE m.job=j.id)
 AND (EXISTS(SELECT 1 FROM meal_witnesses w WHERE s.kind='meal' AND w.slot=j.slot AND w.user_id=c.owner_id AND w.joined_ms<=j.served_ms)
 OR EXISTS(SELECT 1 FROM job_orders jo JOIN orders o ON o.id=jo.order_id
            WHERE jo.job=j.id AND o.slot=j.slot AND o.user_id=c.owner_id AND o.state='served'));
CREATE OR REPLACE VIEW available_highlights AS
 SELECT h.*,p.name, r.media->>'landscape' AS receipt_file
 FROM highlight_clips h JOIN pets p ON p.id=h.pet
 LEFT JOIN visible_contributions c ON h.post_id=c.id AND c.channel='post' AND c.pet=h.pet
 LEFT JOIN receipts r ON r.id=c.receipt_id AND r.kind='video'
 WHERE h.post_id IS NULL OR EXISTS (SELECT 1 FROM authorized_post_receipts a WHERE a.post_id=c.id);
