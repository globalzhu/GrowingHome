-- This is the complete list of species with built-in simulator portions.
-- A field attestation removes that fallback even when a resident later moves.
-- Both the rolling calendar and old persisted slots use the same allowlist.
CREATE OR REPLACE VIEW demo_feeding_residents AS
 SELECT p.id FROM pets p
 WHERE p.species IN ('turtle','rabbit','dog')
   AND NOT EXISTS (SELECT 1 FROM farm_verified_residents v WHERE v.pet=p.id);

-- Keep 053's column names, order and types so all migrations can be replayed.
-- Do not delete old jobs, witnesses or signed reports. This view controls new
-- reservations, job allocation, online dispatch and offline plan installation.
CREATE OR REPLACE VIEW species_slot_access AS
SELECT id, permitted AND listed AS can_reserve, permitted AS can_dispatch FROM (
 SELECT s.id,coalesce(
    NOT s.retired AND p.health<>'departed'
    AND coalesce(p.policy->>'onboarding_hold','false')<>'true'
    AND (v.pet IS NULL OR (v.habitat_id=p.habitat AND v.verified_ms<=s.due_ms))
    AND s.kind IN ('meal','snack')
    AND CASE WHEN s.grams IS NULL THEN demo.id IS NOT NULL AND s.product_id IS NULL
             ELSE s.grams BETWEEN 1 AND CASE WHEN s.kind='meal' THEN 200 ELSE 50 END
               AND s.day=to_char(dt.due,'YYYY-MM-DD') END
    AND CASE WHEN s.product_id IS NULL THEN
          s.plan_id IS NULL AND b.id IS NULL
          AND (demo.id IS NOT NULL OR (s.kind='meal' AND s.grams IS NOT NULL AND s.product_name IS NULL))
        ELSE s.plan_id=b.id AND g.allowed AND f.species=p.species AND f.kind=s.kind
          AND t.species=p.species AND s.grams IS NOT NULL
          AND CASE WHEN s.kind='meal' THEN
             t.meals @> jsonb_build_array(jsonb_build_object(
                 'product_id',s.product_id,'grams',s.grams,'time',to_char(dt.due,'HH24:MI')))
             AND s.due_ms%60000=0
          ELSE t.snacks @> jsonb_build_array(jsonb_build_object('product_id',s.product_id,'grams',s.grams))
          END
        END, false) permitted,
    coalesce(f.listed,s.product_id IS NULL) listed
 FROM slots s JOIN pets p ON p.id=s.pet
 LEFT JOIN demo_feeding_residents demo ON demo.id=p.id
 LEFT JOIN farm_verified_residents v ON v.pet=p.id
 CROSS JOIN LATERAL (SELECT CASE WHEN s.due_ms BETWEEN 0 AND 253402300799999
   THEN to_timestamp(s.due_ms/1000.0) AT TIME ZONE 'UTC' END AS due) dt
 LEFT JOIN LATERAL (SELECT mb.id,mb.template_id FROM meal_bindings mb
   WHERE mb.pet=s.pet AND mb.effective_day<=s.day ORDER BY effective_day DESC LIMIT 1) b ON true
 LEFT JOIN meal_templates t ON t.id=b.template_id
 LEFT JOIN feed_products f ON f.id=s.product_id
 LEFT JOIN feed_grants g ON g.pet=s.pet AND g.product_id=s.product_id
) access;

CREATE OR REPLACE VIEW feeding_slot_access AS SELECT * FROM species_slot_access;
