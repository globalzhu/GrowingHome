-- Editorial trial animals are never linked to livestock, inventory, gateways or orders.
CREATE TABLE IF NOT EXISTS gh_trial_pets (
 id text PRIMARY KEY, species text NOT NULL, sort_order int NOT NULL,
 revision int NOT NULL DEFAULT 1, published boolean NOT NULL DEFAULT true,
 content jsonb NOT NULL
);
INSERT INTO gh_trial_pets(id,species,sort_order,content)
SELECT id,species,n,jsonb_build_object('name',name,'title',title,'intro',intro,
 'format',fmt,'clip',CASE WHEN id='painted-3' THEN 'bloom.mp4' ELSE '' END,'pages',jsonb_build_array(
 jsonb_build_object('image','dawn','text','清晨的水纹'),
 jsonb_build_object('image','dusk','text','暮色里的小屋')),
 'liveNote','下次见面时间待公布','binding',binding)
FROM (VALUES
 ('razor','剃刀龟',1,'栗子','在水边慢慢醒来','跟栗子一起，听水面安静片刻。','video','feeder'),
 ('painted-1','东部锦龟',2,'小锦','小锦的光影手记','左右翻页，看水色从清晨到傍晚。','album','lamp'),
 ('painted-2','东部锦龟',3,'青团','等青团开播','在这里查看下一场见面预告。','live','none'),
 ('painted-3','东部锦龟',4,'豆沙','漂浮的午后','一起看今天的流动色彩。','video','none'),
 ('guppy','孔雀鱼',5,'星点','游过一片晚霞','翻开星点的水色相册。','album','feeder')
) AS s(id,species,n,name,title,intro,fmt,binding)
ON CONFLICT (id) DO NOTHING;
CREATE TABLE IF NOT EXISTS gh_trial_invites (
 digest text PRIMARY KEY, expires_ms bigint NOT NULL, remaining int NOT NULL CHECK(remaining>=0)
);
CREATE TABLE IF NOT EXISTS gh_trial_marks (
 user_id text REFERENCES users(id) ON DELETE CASCADE,
 pet_id text REFERENCES gh_trial_pets(id), kind text CHECK(kind IN ('heart','save','follow')),
 PRIMARY KEY(user_id,pet_id,kind)
);
CREATE TABLE IF NOT EXISTS gh_trial_messages (
 id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 pet_id text NOT NULL REFERENCES gh_trial_pets(id), body text NOT NULL, created_ms bigint NOT NULL,
 seen boolean NOT NULL DEFAULT false, request_id text, action text, day date,
 UNIQUE(user_id,request_id)
);
CREATE INDEX IF NOT EXISTS gh_trial_inbox ON gh_trial_messages(user_id,created_ms DESC);
