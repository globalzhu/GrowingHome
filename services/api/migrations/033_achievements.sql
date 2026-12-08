CREATE TABLE IF NOT EXISTS achievement_definitions (
 id text PRIMARY KEY,
 target integer NOT NULL CHECK (target BETWEEN 1 AND 100000),
 position integer NOT NULL CHECK (position BETWEEN 1 AND 999),
 enabled boolean NOT NULL DEFAULT true,
 configurable boolean NOT NULL DEFAULT false,
 CHECK (configurable OR enabled)
);
CREATE TABLE IF NOT EXISTS growth_quest_days (
 user_id text NOT NULL REFERENCES users ON DELETE CASCADE,
 day text NOT NULL,
 completed_ms bigint NOT NULL,
 PRIMARY KEY(user_id,day)
);
ALTER TABLE growth_badges ADD COLUMN IF NOT EXISTS target_at_unlock integer;
CREATE INDEX IF NOT EXISTS growth_by_kind_day ON bond_events(user_id,kind,day);
CREATE INDEX IF NOT EXISTS earned_by_kind ON growth_badges(kind);

-- On upgrade, rebuild previously unclaimed completions from the same three
-- SHA-256 ranked quests. Never replay old notifications or celebrations.
DO $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM achievement_definitions WHERE id='all_quests') THEN
   INSERT INTO achievement_definitions(id,target,position,configurable) VALUES
     ('first_treat',1,10,false),('ten_hours',36000,20,false),('night_owl',1,30,false),
     ('wish_fulfilled',1,40,false),('all_quests',3,50,false),('team_pats',1,60,false),
     ('team_treats',1,70,false),('care_days',7,80,true),('snapshot_collection',10,90,true)
   ON CONFLICT DO NOTHING;
   WITH ranked AS (
     SELECT user_id,day,kind,ts,row_number() OVER (PARTITION BY user_id,day,kind ORDER BY ts,ref) AS n
     FROM bond_events WHERE kind IN ('visit','pat','diary','snapshot','chat')
   ), eligible AS (
     SELECT user_id,day FROM ranked GROUP BY user_id,day HAVING count(DISTINCT kind)>=3
   )
   INSERT INTO growth_quest_days(user_id,day,completed_ms)
   SELECT e.user_id,e.day,max(r.ts) FROM eligible e CROSS JOIN LATERAL (
     SELECT kind,goal FROM (VALUES ('visit',1),('pat',10),('diary',1),('snapshot',1),('chat',1)) k(kind,goal)
     ORDER BY encode(sha256(convert_to(e.user_id||':'||e.day||':'||kind,'UTF8')),'hex') COLLATE "C" LIMIT 3
   ) q JOIN ranked r ON r.user_id=e.user_id AND r.day=e.day AND r.kind=q.kind AND r.n=q.goal
   GROUP BY e.user_id,e.day HAVING count(*)=3 ON CONFLICT DO NOTHING;
   INSERT INTO growth_badges(user_id,kind,ts,target_at_unlock)
     SELECT user_id,'all_quests',min(completed_ms),3 FROM growth_quest_days GROUP BY user_id
     ON CONFLICT DO NOTHING;
   WITH first_days AS (
     SELECT user_id,day,min(ts) AS ts FROM bond_events WHERE kind IN ('visit','pat','treat') GROUP BY user_id,day
   ), milestones AS (
     SELECT user_id,'care_days' AS kind,ts,row_number() OVER (PARTITION BY user_id ORDER BY ts) AS n FROM first_days
     UNION ALL
     SELECT user_id,'snapshot_collection',ts,row_number() OVER (PARTITION BY user_id ORDER BY ts,ref)
       FROM bond_events WHERE kind='snapshot'
   )
   INSERT INTO growth_badges(user_id,kind,ts,target_at_unlock)
     SELECT m.user_id,m.kind,m.ts,d.target FROM milestones m JOIN achievement_definitions d ON d.id=m.kind AND d.target=m.n
     ON CONFLICT DO NOTHING;
   UPDATE growth_badges b SET target_at_unlock=d.target FROM achievement_definitions d
     WHERE d.id=b.kind AND b.target_at_unlock IS NULL;
 END IF;
END $$;
