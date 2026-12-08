-- Reset items marked published without destination post proof so they can be
-- retried. This repairs rows left by older code that set publish flags without
-- storing the Telegram message id / Bluesky post URI.
UPDATE items
SET
  status = 'scheduled',
  telegram_published = CASE
    WHEN telegram_published = 1 AND (telegram_post_id IS NULL OR TRIM(telegram_post_id) = '') THEN 0
    ELSE telegram_published
  END,
  bsky_published = CASE
    WHEN bsky_published = 1 AND (bsky_post_uri IS NULL OR TRIM(bsky_post_uri) = '') THEN 0
    ELSE bsky_published
  END
WHERE
  status = 'published'
  AND (
    (telegram_published = 1 AND (telegram_post_id IS NULL OR TRIM(telegram_post_id) = ''))
    OR (bsky_published = 1 AND (bsky_post_uri IS NULL OR TRIM(bsky_post_uri) = ''))
  );
