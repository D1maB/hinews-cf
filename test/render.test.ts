import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatDate,
  formatSyncDate,
  renderItem,
  renderPage,
} from '../src/render.ts';
import type { StoredItem } from '../src/types.ts';

function storedItem(overrides: Partial<StoredItem> = {}): StoredItem {
  return {
    feed_id: 'kitguru',
    feed_name: 'KitGuru',
    title: 'Story',
    url: 'https://example.com/story',
    published_at: null,
    created_at: null,
    score: null,
    status: 'new',
    scheduled_at: null,
    description: null,
    embedding: null,
    telegram_published: 0,
    bsky_published: 0,
    telegram_post_id: null,
    bsky_post_uri: null,
    ...overrides,
  };
}

test('formatDate renders dates in UTC', () => {
  assert.equal(formatDate('2026-11-02T23:30:00.000Z'), 'Nov 2, 2026');
});

test('formatSyncDate renders date and time in UTC', () => {
  assert.equal(
    formatSyncDate('2026-11-02T23:30:00.000Z'),
    '2 November 2026 23:30',
  );
});

test('date formatters return an empty string for invalid input', () => {
  assert.equal(formatDate(null), '');
  assert.equal(formatDate('not-a-date'), '');
  assert.equal(formatSyncDate(undefined), '');
  assert.equal(formatSyncDate('not-a-date'), '');
});

test('renderItem shows created date before scheduled date', () => {
  const html = renderItem({
    feed_id: 'kitguru',
    feed_name: 'KitGuru',
    title: 'Story',
    url: 'https://example.com/story',
    published_at: '2026-11-01T00:00:00.000Z',
    created_at: '2026-11-02T10:00:00.000Z',
    score: 80,
    status: 'scheduled',
    scheduled_at: '2026-11-02T12:30:00.000Z',
    description: null,
    embedding: null,
    telegram_published: 0,
    bsky_published: 0,
    telegram_post_id: null,
    bsky_post_uri: null,
  } satisfies StoredItem);

  assert.match(html, /Added: 2 November 2026 10:00/);
  assert.match(html, /Scheduled: 2 November 2026 12:30/);
  assert.ok(
    html.indexOf('Added: 2 November 2026 10:00') <
      html.indexOf('Scheduled: 2 November 2026 12:30'),
  );
});

test('renderItem decodes HTML entities in titles and descriptions', () => {
  const html = renderItem({
    feed_id: 'kitguru',
    feed_name: 'KitGuru',
    title: 'Rocky&#039;s big GPU &amp; CPU launch',
    url: 'https://example.com/story',
    published_at: '2026-11-01T00:00:00.000Z',
    created_at: '2026-11-02T10:00:00.000Z',
    score: 80,
    status: 'scheduled',
    scheduled_at: '2026-11-02T12:30:00.000Z',
    description: 'It&#39;s a &quot;great&quot; day.',
    embedding: null,
    telegram_published: 0,
    bsky_published: 0,
    telegram_post_id: null,
    bsky_post_uri: null,
  } satisfies StoredItem);

  assert.match(html, /Rocky&#39;s big GPU &amp; CPU launch/);
  assert.match(html, /It&#39;s a &quot;great&quot; day\./);
  assert.doesNotMatch(html, /&amp;#039;|&amp;#39;|&amp;quot;|&amp;amp;/);
});

test('renderPage groups items into New, Scheduled, and Published sections', () => {
  const html = renderPage([], 3, null, null, null, [
    storedItem({
      title: 'Pending story',
      url: 'https://example.com/pending',
      status: 'new',
    }),
    storedItem({
      title: 'Scheduled story',
      url: 'https://example.com/scheduled',
      status: 'scheduled',
      scheduled_at: '2026-11-02T10:00:00.000Z',
    }),
    storedItem({
      title: 'Published story',
      url: 'https://example.com/published',
      status: 'published',
    }),
  ]);

  assert.match(html, /<h2 class="section-title">New \(1\)<\/h2>/);
  assert.match(html, /<h2 class="section-title">Scheduled \(1\)<\/h2>/);
  assert.match(html, /<h2 class="section-title">Published \(1\)<\/h2>/);
  assert.ok(html.indexOf('Pending story') < html.indexOf('Scheduled story'));
  assert.ok(html.indexOf('Scheduled story') < html.indexOf('Published story'));
});

test('renderPage appends the sync status to the last sync line', () => {
  const html = renderPage([], 1, '2026-12-13T12:02:00.000Z', 10, 'success');

  assert.match(
    html,
    /Last sync: 13 December 2026 12:02 \(10 posts added\) - success/,
  );
});

test('renderPage shows a failed sync without a post count', () => {
  const html = renderPage([], 1, '2026-12-13T12:02:00.000Z', null, 'failed');

  assert.match(html, /Last sync: 13 December 2026 12:02 - failed/);
  assert.doesNotMatch(html, /posts added/);
});
