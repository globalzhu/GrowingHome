-- A public identity follows one stock object. It is never a room, an operator's
-- stock tag, or a quantity. An empty or reassigned room cannot inherit consent.
CREATE OR REPLACE FUNCTION gh_subject(kind text, key text) RETURNS text
 LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT encode(sha256(convert_to('gh-subject/v1/' || kind || '/' || key,'UTF8')),'hex')
$$;
CREATE OR REPLACE VIEW aquatic_subjects AS
 WITH objs AS (
  SELECT gh_subject('fish',g.id) id,g.tank_id,
    CASE WHEN g.tag IS NULL THEN 'fish_group' ELSE 'fish' END kind,
    g.state='active' AND g.quantity>0 alive FROM aquatic_groups g
  UNION ALL
  SELECT gh_subject('turtle',a.id),x.tank_id,'turtle',a.state='active'
   FROM aquatic_turtles x JOIN farm_animals a ON a.id=x.animal_id
 )
 SELECT o.id,o.kind,p.id pet FROM objs o JOIN aquatic_tanks t ON t.id=o.tank_id
 JOIN pets p ON p.habitat=t.habitat_id AND p.species=t.kind
 WHERE o.alive AND t.quantity>0 AND p.health<>'departed'
 AND ((o.kind='turtle')=(t.kind='turtle'));
CREATE OR REPLACE VIEW aquatic_public_rooms AS
 SELECT p.id pet,CASE WHEN p.species='turtle' THEN 'turtle' ELSE 'fish_group' END kind,
 EXISTS(SELECT FROM aquatic_subjects a WHERE a.pet=p.id) active
 FROM pets p JOIN aquatic_guarded g ON g.habitat_id=p.habitat;
CREATE TABLE IF NOT EXISTS aquatic_follows(
 user_id text NOT NULL REFERENCES users ON DELETE CASCADE,
 subject_id text NOT NULL,kind text NOT NULL,pet text NOT NULL,
 joined_ms bigint NOT NULL,suspended boolean NOT NULL DEFAULT false,
 fingerprint text NOT NULL,PRIMARY KEY(user_id,subject_id)
);
CREATE OR REPLACE VIEW companionship_reminders AS
 SELECT a.user_id,a.pet FROM adoptions a WHERE a.active AND NOT EXISTS
  (SELECT FROM aquatic_public_rooms r WHERE r.pet=a.pet)
 UNION
 SELECT f.user_id,f.pet FROM aquatic_follows f JOIN aquatic_subjects s
   ON s.id=f.subject_id AND s.pet=f.pet WHERE NOT f.suspended;
-- Early installations named the OUT parameter and the review FK "authorization".
-- PostgreSQL cannot rename an OUT column with CREATE OR REPLACE. Rebuild only
-- that old function signature, and rename the FK in place to keep all reviews.
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_proc WHERE oid=to_regprocedure('gh_fish_meals(bigint)')
            AND 'authorization'=ANY(proargnames)) THEN
   DROP FUNCTION gh_fish_meals(bigint);
 END IF;
 IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('aquatic_meal_reviews')
            AND attname='authorization' AND NOT attisdropped) THEN
   ALTER TABLE aquatic_meal_reviews RENAME COLUMN "authorization" TO authorization_id;
 END IF;
END $$;
-- Fish appointments are *observation only*. Nothing in this schema can
-- enqueue an actuator, reserve a portion or create a delivery ledger row.
CREATE OR REPLACE FUNCTION gh_fish_meals(asof_ms bigint)
 RETURNS TABLE(id text,pet text,tank text,"authorization_id" text,due_ms bigint,eligible boolean,simulation boolean)
 LANGUAGE sql STABLE AS $$
 SELECT 'fg-'||gh_subject('meal',a.id||'/'||x.due::text),a.pet,a.tank,a.id,x.due,
   p.health='active' AND NOT p.maintenance AND p.fault='none' AND NOT p.stream_paused
   AND coalesce((p.policy->>'allow_meal')::boolean,true)
   AND NOT EXISTS(SELECT FROM environment_locks e WHERE e.habitat_id=p.habitat AND (e.leak OR e.low_water OR e.interlock))
   AND NOT EXISTS(SELECT FROM aquatic_observations ob WHERE ob.id=(
      SELECT o.id FROM aquatic_observations o WHERE o.tank=a.tank AND o.revision=a.revision
      ORDER BY o.observed_ms DESC,o.recorded_ms DESC,o.id DESC LIMIT 1) AND ob.unsafe)
   AND NOT EXISTS(SELECT FROM (VALUES (asof_ms),(x.due)) h(ms)
    WHERE CASE WHEN (p.policy->>'quiet_start')::int < (p.policy->>'quiet_end')::int
      THEN (h.ms/3600000%24) >= (p.policy->>'quiet_start')::int AND (h.ms/3600000%24)<(p.policy->>'quiet_end')::int
      WHEN (p.policy->>'quiet_start')::int > (p.policy->>'quiet_end')::int
      THEN (h.ms/3600000%24) >= (p.policy->>'quiet_start')::int OR (h.ms/3600000%24)<(p.policy->>'quiet_end')::int
      ELSE false END),
   t.mode='simulation'
 FROM aquatic_current a JOIN aquatic_tanks t ON t.id=a.tank
 JOIN aquatic_public_rooms r ON r.pet=a.pet AND r.active
 JOIN pets p ON p.id=a.pet
 CROSS JOIN LATERAL jsonb_array_elements(a.menu) m
 CROSS JOIN generate_series(-1,7) d
 CROSS JOIN LATERAL (SELECT (asof_ms/86400000+d)*86400000+
   split_part(m->>'time',':',1)::bigint*3600000+split_part(m->>'time',':',2)::bigint*60000 due) x
 WHERE a.kind='fish' AND m->>'manual'='true' AND (m->>'amount_mg')::bigint>0
 AND (a.valid_until_ms IS NULL OR greatest(asof_ms,x.due+1799999)<a.valid_until_ms)
 AND x.due>=a.approved_ms AND x.due BETWEEN asof_ms-86400000 AND asof_ms+604800000
$$;
CREATE TABLE IF NOT EXISTS aquatic_watches(
 plan text NOT NULL,user_id text NOT NULL REFERENCES users ON DELETE CASCADE,
 pet text NOT NULL,due_ms bigint NOT NULL,joined_ms bigint NOT NULL CHECK(joined_ms<due_ms),
 simulation boolean NOT NULL,PRIMARY KEY(plan,user_id)
);
CREATE INDEX IF NOT EXISTS aquatic_watch_library ON aquatic_watches(user_id,pet,due_ms DESC);
CREATE TABLE IF NOT EXISTS aquatic_meal_reviews(
 plan text PRIMARY KEY,pet text NOT NULL,"authorization_id" text NOT NULL REFERENCES aquatic_authorizations,
 due_ms bigint NOT NULL,observed_ms bigint NOT NULL,reviewed_ms bigint NOT NULL,
 actor text NOT NULL,evidence_ref text UNIQUE NOT NULL,request_id text UNIQUE NOT NULL,
 simulation boolean NOT NULL,
 CHECK(observed_ms>=due_ms AND observed_ms<due_ms+1800000 AND observed_ms<=reviewed_ms)
);
CREATE TABLE IF NOT EXISTS aquatic_receipt_links(
 token text PRIMARY KEY,plan text NOT NULL REFERENCES aquatic_meal_reviews,user_id text NOT NULL,
 FOREIGN KEY(plan,user_id) REFERENCES aquatic_watches(plan,user_id) ON DELETE CASCADE
);

-- Preserve inbox history while removing stale links to the current occupants
-- of an old room. A subsequent re-follow cannot revive an earlier reminder.
CREATE OR REPLACE VIEW current_companion_inbox AS
 SELECT n.* FROM companion_inbox n
 WHERE n.kind NOT IN ('meal.soon','resident.appeared','meal.changed')
 OR NOT EXISTS (SELECT FROM aquatic_public_rooms r WHERE r.pet=n.pet)
 OR EXISTS (SELECT FROM aquatic_follows f JOIN aquatic_subjects s
            ON s.id=f.subject_id AND s.pet=f.pet
            WHERE f.pet=n.pet AND f.user_id=n.user_id AND f.joined_ms<=n.ts AND NOT f.suspended);
