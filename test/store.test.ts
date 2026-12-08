import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildScheduledAt,
  deletePublished,
  getDueItems,
  listNewItems,
  saveItems,
  scheduleScoredItems,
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

test('saveItems persists the description and target flags', async () => {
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

test('buildScheduledAt schedules items randomly within the 12 hour window', () => {
  const base = new Date('2026-11-24T17:00:00.000Z').getTime();

  const first = new Date(buildScheduledAt(base, 1)).getTime();
  const second = new Date(buildScheduledAt(base, 2)).getTime();

  assert.ok(first >= base);
  assert.ok(second >= base);
  assert.ok(second - base < 12 * 60 * 60 * 1000);
});

test('getDueItems returns the next item whose scheduled minute has arrived', async () => {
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
      title: 'Earlier minute',
      url: 'https://example.com/earlier',
      status: 'scheduled',
      scheduled_at: '2026-12-08T12:33:59.000Z',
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

  // Items scheduled at or before the current minute are due; items scheduled
  // in a later minute are not. The earliest due item wins, so an overdue item
  // that missed its publish window is picked up first.
  assert.deepEqual(
    due.map((item) => item.url),
    ['https://example.com/earlier'],
  );
});

test('deletes only published items', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Published story',
      url: 'https://example.com/published',
      published_at: '2024-01-01T00:00:00.000Z',
      status: 'published',
      scheduled_at: '2026-11-02T12:00:00.000Z',
      score: 60,
    },
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Scheduled story',
      url: 'https://example.com/scheduled',
      published_at: '2024-01-02T00:00:00.000Z',
      status: 'new',
      scheduled_at: '2026-11-03T12:00:00.000Z',
      score: 70,
    },
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'New story',
      url: 'https://example.com/new',
      published_at: '2024-01-03T00:00:00.000Z',
      status: 'new',
      score: 80,
    },
  ]);

  assert.equal(db.rows.size, 3);

  const deleted = await deletePublished(db);

  assert.equal(deleted, 1);
  assert.equal(db.rows.size, 2);
  assert.ok(!db.rows.has('https://example.com/published'));
  assert.ok(db.rows.has('https://example.com/scheduled'));
  assert.ok(db.rows.has('https://example.com/new'));
});

test('deletePublished returns 0 when no published items', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Scheduled story',
      url: 'https://example.com/scheduled',
      published_at: '2024-01-02T00:00:00.000Z',
      status: 'new',
      scheduled_at: '2026-11-03T12:00:00.000Z',
      score: 70,
    },
  ]);

  const deleted = await deletePublished(db);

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
