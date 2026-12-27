import type {
  Database,
  NewItem,
  PublishTarget,
  StoredItem,
  SyncStatus,
} from './types.js';

const SCHEDULE_WINDOW_MINUTES = 4 * 60;

const INSERT_ITEM = `
  INSERT OR IGNORE INTO items (feed_id, feed_name, title, url, published_at, score, status, scheduled_at, description, embedding, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

const LIST_ITEMS = `
  SELECT feed_id, feed_name, title, url, published_at, created_at, score, status, scheduled_at, description, embedding, telegram_published, bsky_published, telegram_post_id, bsky_post_uri
  FROM items
  ORDER BY id
`;

const LIST_NEW_ITEMS = `
  SELECT feed_id, feed_name, title, url, published_at, created_at, score, status, scheduled_at, description, embedding, telegram_published, bsky_published, telegram_post_id, bsky_post_uri
  FROM items
  WHERE status = 'new'
  ORDER BY id
`;

const SELECT_URLS = `SELECT url FROM items`;

const LIST_EMBEDDINGS = `
  SELECT url, title, embedding
  FROM items
  WHERE embedding IS NOT NULL
  ORDER BY id DESC
  LIMIT ?
`;

export async function getExistingUrls(db: Database): Promise<Set<string>> {
  const { results } = await db.prepare(SELECT_URLS).all<{ url: string }>();
  return new Set(results.map((row) => row.url));
}

export interface StoredEmbedding {
  url: string;
  title: string;
  embedding: string | null;
}

export async function listStoredEmbeddings(
  db: Database,
  limit = 200,
): Promise<StoredEmbedding[]> {
  const { results } = await db
    .prepare(LIST_EMBEDDINGS)
    .bind(limit)
    .all<StoredEmbedding>();
  return results;
}

const GET_META = `SELECT value FROM meta WHERE key = ?`;
const SET_META = `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`;

const SELECT_SCHEDULED_AT = `SELECT scheduled_at FROM items`;
const DELETE_OLD_ITEMS = `DELETE FROM items WHERE created_at < ?`;
const DELETE_ITEM_BY_URL = 'DELETE FROM items WHERE url = ?';
const MARK_ITEM_PUBLISHED =
  "UPDATE items SET status = 'published' WHERE url = ? AND status = 'scheduled'";

const MARK_TARGET_PUBLISHED: Record<PublishTarget, string> = {
  telegram: `UPDATE items SET telegram_published = 1, telegram_post_id = ? WHERE url = ?`,
  bluesky: `UPDATE items SET bsky_published = 1, bsky_post_uri = ? WHERE url = ?`,
};

const SCORE_AND_SCHEDULE_ITEM = `
  UPDATE items
  SET score = ?, scheduled_at = ?, status = 'scheduled'
  WHERE url = ? AND status = 'new'
`;

/** A scheduled time must never be earlier than the item's creation time. */
function scheduledAtNotBeforeCreatedAt(
  scheduledAt: string | null | undefined,
  createdAt: string,
): string | null {
  if (scheduledAt == null) return null;
  const scheduledTime = Date.parse(scheduledAt);
  const createdTime = Date.parse(createdAt);
  if (Number.isNaN(scheduledTime) || Number.isNaN(createdTime)) {
    return scheduledAt;
  }
  return scheduledTime < createdTime ? createdAt : scheduledAt;
}

/**
 * Store new items, skipping URLs that already exist in the database.
 * Duplicate titles are still ignored by the database's unique constraint.
 * Returns the number of rows actually inserted.
 */
export async function saveItems(
  db: Database,
  items: NewItem[],
): Promise<number> {
  if (items.length === 0) return 0;

  const { results } = await db.prepare(SELECT_URLS).all<{ url: string }>();
  const seenUrls = new Set(results.map((row) => row.url));
  const newItems = items.filter((item) => {
    if (seenUrls.has(item.url)) return false;
    seenUrls.add(item.url);
    return true;
  });

  if (newItems.length === 0) return 0;

  const createdAt = new Date().toISOString();
  const statements = newItems.map((item) => {
    const scheduledAt = scheduledAtNotBeforeCreatedAt(
      item.scheduledAt,
      createdAt,
    );
    const status = scheduledAt ? 'scheduled' : 'new';
    return db
      .prepare(INSERT_ITEM)
      .bind(
        item.feedId,
        item.feedName,
        item.title,
        item.url,
        item.publishedAt,
        item.score,
        status,
        scheduledAt,
        item.description ?? null,
        item.embedding ?? null,
        createdAt,
      );
  });

  const results2 = await db.batch(statements);
  return results2.reduce(
    (total, result) => total + (result.meta.changes ?? 0),
    0,
  );
}

export async function getItemById(
  db: Database,
  id: number,
): Promise<StoredItem | null> {
  const { results } = await db
    .prepare(
      `
      SELECT feed_id, feed_name, title, url, published_at, created_at, score, status, scheduled_at, description, embedding, telegram_published, bsky_published, telegram_post_id, bsky_post_uri
      FROM items
      WHERE id = ?
      `,
    )
    .bind(id)
    .all<StoredItem>();
  return results[0] ?? null;
}

export async function listItems(db: Database): Promise<StoredItem[]> {
  const { results } = await db.prepare(LIST_ITEMS).all<StoredItem>();
  return results;
}

export async function listNewItems(db: Database): Promise<StoredItem[]> {
  const { results } = await db.prepare(LIST_NEW_ITEMS).all<StoredItem>();
  return results;
}

export async function getMeta(
  db: Database,
  key: string,
): Promise<string | null> {
  const row = await db.prepare(GET_META).bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setMeta(
  db: Database,
  key: string,
  value: string,
): Promise<void> {
  await db.prepare(SET_META).bind(key, value).run();
}

export async function getLastSync(db: Database): Promise<string | null> {
  return getMeta(db, 'last_sync_at');
}

export async function getLastSyncItemCount(
  db: Database,
): Promise<number | null> {
  const value = await getMeta(db, 'last_sync_item_count');
  if (value == null) return null;
  const count = Number.parseInt(value, 10);
  return Number.isInteger(count) && count >= 0 ? count : null;
}

export async function setLastSync(
  db: Database,
  value: string,
  itemCount: number,
): Promise<void> {
  await setMeta(db, 'last_sync_at', value);
  await setMeta(db, 'last_sync_item_count', String(itemCount));
  await setLastSyncStatus(db, 'success');
}

export async function getLastSyncStatus(
  db: Database,
): Promise<SyncStatus | null> {
  const value = await getMeta(db, 'last_sync_status');
  return value === 'success' || value === 'failed' ? value : null;
}

export async function setLastSyncStatus(
  db: Database,
  status: SyncStatus,
): Promise<void> {
  await setMeta(db, 'last_sync_status', status);
}

/** Record a failed sync: timestamp now, status 'failed', no item count. */
export async function setLastSyncFailed(db: Database): Promise<void> {
  await setLastSyncStatus(db, 'failed');
  await setMeta(db, 'last_sync_at', new Date().toISOString());
}

export async function getLastScheduledAt(db: Database): Promise<string | null> {
  const { results } = await db
    .prepare(SELECT_SCHEDULED_AT)
    .all<{ scheduled_at: string | null }>();
  const values = results
    .map((row) => row.scheduled_at)
    .filter((value): value is string => Boolean(value));
  if (values.length === 0) return null;
  return values.reduce((latest, value) => (value > latest ? value : latest));
}

function minuteKey(value: string): string | null {
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? null : time.toISOString().slice(0, 16);
}

function minuteValue(key: string): number {
  return new Date(`${key}:00.000Z`).getTime();
}

/**
 * The next item scheduled for the current minute, if any.
 *
 * Items are due when their scheduled UTC minute matches the current minute, or
 * the previous minute to tolerate cron delay. At most one item is returned per
 * run to keep social posts paced.
 */
export async function getDueItems(
  db: Database,
  now: Date = new Date(),
): Promise<StoredItem[]> {
  const items = await listItems(db);
  const nowMinute = minuteKey(now.toISOString());
  if (nowMinute === null) return [];
  const nowMs = minuteValue(nowMinute);

  return items
    .filter((item) => {
      if (item.status !== 'scheduled' || item.scheduled_at === null)
        return false;
      const scheduledMinute = minuteKey(item.scheduled_at);
      if (scheduledMinute === null) return false;
      const ageMs = nowMs - minuteValue(scheduledMinute);
      return ageMs === 0 || ageMs === 60_000;
    })
    .sort((a, b) =>
      String(a.scheduled_at ?? '').localeCompare(String(b.scheduled_at ?? '')),
    )
    .slice(0, 1);
}

export async function markPublished(
  db: Database,
  url: string,
): Promise<number> {
  const result = await db.prepare(MARK_ITEM_PUBLISHED).bind(url).run();
  return result.meta.changes ?? 0;
}

/** Record the destination's post id as proof that it accepted an item. */
export async function markTargetPublished(
  db: Database,
  url: string,
  target: PublishTarget,
  postId: string,
): Promise<number> {
  const result = await db
    .prepare(MARK_TARGET_PUBLISHED[target])
    .bind(postId, url)
    .run();
  return result.meta.changes ?? 0;
}

export interface ScoredScheduleUpdate {
  url: string;
  score: number;
  scheduledAt: string;
}

/** Save AI scores and move new items into the scheduled state. */
export async function scheduleScoredItems(
  db: Database,
  updates: ScoredScheduleUpdate[],
): Promise<number> {
  if (updates.length === 0) return 0;

  const statements = updates.map((update) =>
    db
      .prepare(SCORE_AND_SCHEDULE_ITEM)
      .bind(update.score, update.scheduledAt, update.url),
  );
  const results = await db.batch(statements);
  return results.reduce(
    (total, result) => total + (result.meta.changes ?? 0),
    0,
  );
}

/** Spread `itemCount` items randomly across the next 4-hour window. */
export function buildScheduledAt(baseTime: number, itemCount: number): string {
  const offsetMinutes =
    itemCount > 0 ? Math.random() * SCHEDULE_WINDOW_MINUTES : 0;
  const scheduledTime = new Date(baseTime + offsetMinutes * 60 * 1000);
  return scheduledTime.toISOString();
}

/**
 * Base time for new schedules: the latest existing schedule, or now,
 * whichever is later. Prevents new schedules from landing in the past.
 */
export function nextScheduleBaseTime(
  lastScheduledAt: string | null,
  now: number = Date.now(),
): number {
  if (lastScheduledAt == null) return now;
  const last = new Date(lastScheduledAt).getTime();
  if (Number.isNaN(last)) return now;
  return Math.max(last, now);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Delete items created more than 24 hours ago. */
export async function deleteOldItems(
  db: Database,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - DAY_MS).toISOString();
  const result = await db.prepare(DELETE_OLD_ITEMS).bind(cutoff).run();
  return result.meta.changes ?? 0;
}

export async function deleteItemsByUrls(
  db: Database,
  urls: string[],
): Promise<number> {
  if (urls.length === 0) return 0;
  const statements = urls.map((url) =>
    db.prepare(DELETE_ITEM_BY_URL).bind(url),
  );
  const results = await db.batch(statements);
  return results.reduce(
    (total, result) => total + (result.meta.changes ?? 0),
    0,
  );
}

function statusRank(status: string): number {
  return status === 'published' ? 1 : 0;
}

function timeValue(value: string | null | undefined): number {
  if (!value) return 0;
  const time = Date.parse(value);
  return Number.isNaN(time) ? 0 : time;
}

/** Sort items for the index page: next to post first, scheduled older to newer, published last. */
export function sortByScheduled(items: StoredItem[]): StoredItem[] {
  return [...items].sort((a, b) => {
    const rank = statusRank(a.status) - statusRank(b.status);
    if (rank !== 0) return rank;

    if (a.status === 'published') {
      return timeValue(b.scheduled_at) - timeValue(a.scheduled_at);
    }

    const aTime = timeValue(a.scheduled_at);
    const bTime = timeValue(b.scheduled_at);
    const aMissing = aTime === 0 ? 1 : 0;
    const bMissing = bTime === 0 ? 1 : 0;
    if (aMissing !== bMissing) return aMissing - bMissing;
    if (aTime !== bTime) return aTime - bTime;

    return timeValue(a.created_at) - timeValue(b.created_at);
  });
}

/** The next scheduled item that will be posted to socials. */
export function getNextToPublish(items: StoredItem[]): StoredItem | null {
  const scheduled = items.filter(
    (item) => item.status === 'scheduled' && item.scheduled_at,
  );
  if (scheduled.length === 0) return null;
  return scheduled.reduce((next, item) =>
    String(item.scheduled_at).localeCompare(String(next.scheduled_at)) < 0
      ? item
      : next,
  );
}
