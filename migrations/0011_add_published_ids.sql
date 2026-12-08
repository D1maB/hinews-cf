-- Store the identifier returned by each destination as proof of publication.
ALTER TABLE items ADD COLUMN telegram_post_id TEXT;
ALTER TABLE items ADD COLUMN bsky_post_uri TEXT;
