-- A scheduled item must not be scheduled before it is added.
UPDATE items
SET scheduled_at = created_at
WHERE scheduled_at IS NOT NULL
  AND created_at IS NOT NULL
  AND datetime(scheduled_at) < datetime(created_at);
