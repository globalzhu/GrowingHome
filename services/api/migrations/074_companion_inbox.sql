-- Keep archived events intact. Current inbox, unread count and the local
-- delivery preview must agree on the same set, including after a restart.
CREATE OR REPLACE VIEW companion_inbox AS
SELECT n.* FROM notices n
WHERE split_part(n.kind,'.',1) NOT IN ('order','shop','subscription','wish','spending','visit','refund','stay','placement','application')
 AND NOT (n.kind='badge.earned' AND n.ref='wish_fulfilled')
 AND (n.kind NOT LIKE 'poll.%' OR EXISTS (
   SELECT 1 FROM polls p WHERE p.id=n.ref AND p.kind IN ('naming','birthday')
 ))
 AND NOT (n.kind IN ('meal.soon','resident.appeared') AND EXISTS (
   SELECT 1 FROM pets p WHERE p.id=n.pet AND p.health='departed'
 ));
