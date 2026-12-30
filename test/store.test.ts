import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildScheduledAt,
  deleteOldItems,
  getDueItems,
  getLastSync,
  getLastSyncItemCount,
  getLastSyncStatus,
  listNewItems,
  nextScheduleBaseTime,
  saveItems,
  scheduleScoredItems,
  setLastSync,
  setLastSyncFailed,
} from '../src/store.ts';
import { createFakeDb } from './fake-db.ts';
import type { NewItem } from '../src/types.ts';

function makeItem(overrides: Partial<NewItem> = {}): NewItem {
  return {
    feedId: 'kitguru',
    feedName: 'KitGuru',
    title: 'KitGuru PC GPU benchmark',
    url: 'https://example.com/kitguru',
    publishedAt: '2024-01-01T00:00:00.000Z',
    score: 80,
    ...overrides,
  };
}

test('setLastSync stores the sync time and added item count', async () => {
  const db = createFakeDb();

  await setLastSync(db, '2026-12-13T12:02:00.000Z', 10);

  assert.equal(await getLastSync(db), '2026-12-13T12:02:00.000Z');
  assert.equal(await getLastSyncItemCount(db), 10);
  assert.equal(await getLastSyncStatus(db), 'success');
});

test('setLastSyncFailed records a failed status with a sync time', async () => {
  const db = createFakeDb();

  await setLastSyncFailed(db);

  assert.equal(await getLastSyncStatus(db), 'failed');
  assert.ok((await getLastSync(db)) != null);
  assert.equal(await getLastSyncItemCount(db), null);
});

test('saveItems persists the description, target flags, and created_at', async () => {
  const db = createFakeDb();

  const inserted = await saveItems(db, [
    makeItem({ description: 'A short excerpt.' }),
  ]);

  assert.equal(inserted, 1);
  const row = db.rows.get('https://example.com/kitguru');
  assert.equal(row?.description, 'A short excerpt.');
  assert.equal(row?.status, 'new');
  assert.equal(row?.telegram_published, 0);
  assert.equal(row?.bsky_published, 0);
  assert.equal(typeof row?.created_at, 'string');
  assert.ok(!Number.isNaN(Date.parse(row?.created_at ?? '')));
});

test('saveItems skips duplicate URLs and titles', async () => {
  const db = createFakeDb();

  const inserted = await saveItems(db, [
    makeItem(),
    makeItem({ title: 'Different title, same URL' }),
    makeItem({
      url: 'https://example.com/other',
      title: '  KitGuru PC GPU benchmark  ',
    }),
  ]);

  assert.equal(inserted, 1);
  assert.equal(db.rows.size, 1);
});

test('saveItems keeps scheduled_at not before created_at', async () => {
  const db = createFakeDb();

  const inserted = await saveItems(db, [
    makeItem({ scheduledAt: '2020-01-01T00:00:00.000Z' }),
  ]);

  assert.equal(inserted, 1);
  const row = db.rows.get('https://example.com/kitguru');
  assert.equal(row?.status, 'scheduled');
  assert.ok(row?.scheduled_at != null);
  assert.ok(row?.created_at != null);
  assert.equal(row.scheduled_at, row.created_at);
});

test('saveItems skips URLs that already exist in the database', async () => {
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Old story',
      url: 'https://example.com/kitguru',
      published_at: '2024-01-01T00:00:00.000Z',
      status: 'new',
      score: 80,
    },
  ]);

  const inserted = await saveItems(db, [
    makeItem(),
    makeItem({
      title: 'Fresh story',
      url: 'https://example.com/fresh',
    }),
  ]);

  assert.equal(inserted, 1);
  assert.equal(db.rows.size, 2);
  assert.equal(db.rows.get('https://example.com/kitguru')?.title, 'Old story');
  assert.ok(db.rows.has('https://example.com/fresh'));
});

test('buildScheduledAt schedules items randomly within the 2 hour window', () => {
  const base = new Date('2026-11-24T17:00:00.000Z').getTime();

  const first = new Date(buildScheduledAt(base, 1)).getTime();
  const second = new Date(buildScheduledAt(base, 2)).getTime();

  assert.ok(first >= base);
  assert.ok(second >= base);
  assert.ok(second - base < 2 * 60 * 60 * 1000);
});

test('nextScheduleBaseTime uses now when the latest schedule is in the past', () => {
  const now = new Date('2026-12-16T12:00:00.000Z').getTime();

  assert.equal(nextScheduleBaseTime(null, now), now);
  assert.equal(nextScheduleBaseTime('2026-12-16T10:00:00.000Z', now), now);
});

test('nextScheduleBaseTime keeps a future latest schedule as the base', () => {
  const now = new Date('2026-12-16T12:00:00.000Z').getTime();
  const future = new Date('2026-12-16T14:00:00.000Z').getTime();

  assert.equal(nextScheduleBaseTime('2026-12-16T14:00:00.000Z', now), future);
});

test('getDueItems allows a 1-minute grace for cron delay', async () => {
  const now = new Date('2026-12-08T12:34:45.000Z');
  const db = createFakeDb([
    {
      title: 'Current minute, later',
      url: 'https://example.com/current-later',
      status: 'scheduled',
      scheduled_at: '2026-12-08T12:34:30.000Z',
    },
    {
      title: 'Current minute, earlier',
      url: 'https://example.com/current-earlier',
      status: 'scheduled',
      scheduled_at: '2026-12-08T12:34:00.000Z',
    },
    {
      title: 'One minute late',
      url: 'https://example.com/one-minute-late',
      status: 'scheduled',
      scheduled_at: '2026-12-08T12:33:59.000Z',
    },
    {
      title: 'Two minutes late',
      url: 'https://example.com/two-minutes-late',
      status: 'scheduled',
      scheduled_at: '2026-12-08T12:32:59.000Z',
    },
    {
      title: 'Later minute',
      url: 'https://example.com/later',
      status: 'scheduled',
      scheduled_at: '2026-12-08T12:35:00.000Z',
    },
    {
      title: 'Not scheduled',
      url: 'https://example.com/new',
      status: 'new',
      scheduled_at: '2026-12-08T12:34:30.000Z',
    },
  ]);

  const due = await getDueItems(db, now);

  assert.deepEqual(
    due.map((item) => item.url),
    ['https://example.com/one-minute-late'],
  );
});

test('deleteOldItems removes items created more than 24 hours ago', async () => {
  const now = new Date('2026-11-03T12:00:00.000Z');
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Old story',
      url: 'https://example.com/old',
      published_at: '2024-01-01T00:00:00.000Z',
      created_at: '2026-11-02T11:59:59.000Z',
      status: 'published',
      scheduled_at: '2026-11-02T12:00:00.000Z',
      score: 60,
    },
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Exactly 24h old story',
      url: 'https://example.com/exact',
      published_at: '2024-01-02T00:00:00.000Z',
      created_at: '2026-11-02T12:00:00.000Z',
      status: 'scheduled',
      scheduled_at: '2026-11-03T12:00:00.000Z',
      score: 70,
    },
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Fresh story',
      url: 'https://example.com/fresh',
      published_at: '2024-01-03T00:00:00.000Z',
      created_at: '2026-11-02T12:00:01.000Z',
      status: 'new',
      score: 80,
    },
  ]);

  const deleted = await deleteOldItems(db, now);

  assert.equal(deleted, 1);
  assert.equal(db.rows.size, 2);
  assert.ok(!db.rows.has('https://example.com/old'));
  assert.ok(db.rows.has('https://example.com/exact'));
  assert.ok(db.rows.has('https://example.com/fresh'));
});

test('deleteOldItems returns 0 when there are no old items', async () => {
  const now = new Date('2026-11-03T12:00:00.000Z');
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Fresh story',
      url: 'https://example.com/fresh',
      published_at: '2024-01-02T00:00:00.000Z',
      created_at: '2026-11-03T11:00:00.000Z',
      status: 'new',
      score: 70,
    },
  ]);

  const deleted = await deleteOldItems(db, now);

  assert.equal(deleted, 0);
  assert.equal(db.rows.size, 1);
});

test('listNewItems returns only new items and scheduleScoredItems schedules them', async () => {
  const db = createFakeDb([
    {
      feed_id: 'a',
      feed_name: 'A',
      title: 'New story',
      url: 'https://example.com/new',
      published_at: '2026-11-01T00:00:00.000Z',
      status: 'new',
      score: 0,
    },
    {
      feed_id: 'a',
      feed_name: 'A',
      title: 'Scheduled story',
      url: 'https://example.com/scheduled',
      published_at: '2026-11-01T00:00:00.000Z',
      status: 'scheduled',
      scheduled_at: '2026-11-02T00:00:00.000Z',
      score: 50,
    },
  ]);

  const newItems = await listNewItems(db);
  assert.equal(newItems.length, 1);
  assert.equal(newItems[0]?.url, 'https://example.com/new');

  const updated = await scheduleScoredItems(db, [
    {
      url: 'https://example.com/new',
      score: 88,
      scheduledAt: '2026-11-03T00:00:00.000Z',
    },
  ]);

  assert.equal(updated, 1);
  const row = db.rows.get('https://example.com/new');
  assert.equal(row?.status, 'scheduled');
  assert.equal(row?.score, 88);
  assert.equal(row?.scheduled_at, '2026-11-03T00:00:00.000Z');
});
