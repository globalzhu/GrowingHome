-- A single interaction may complete several milestones. Preserve its original
-- counters even when an acknowledgement arrives long after the interaction.
CREATE TABLE IF NOT EXISTS celebrations (
 id text PRIMARY KEY, user_id text NOT NULL REFERENCES users,
 pet text NOT NULL REFERENCES pets, day text NOT NULL, ts bigint NOT NULL,
 order_id text UNIQUE REFERENCES orders, treat boolean NOT NULL,
 quests boolean NOT NULL, level int, points int NOT NULL, days int NOT NULL,
 hearts int NOT NULL, compact boolean NOT NULL, seen boolean NOT NULL DEFAULT false,
 CHECK (treat = (order_id IS NOT NULL)), CHECK (treat OR quests OR level IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS celebration_day ON celebrations(user_id,day,ts);
CREATE UNIQUE INDEX IF NOT EXISTS daily_quest_celebration ON celebrations(user_id,day) WHERE quests;
