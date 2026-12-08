import assert from 'node:assert/strict';
import test from 'node:test';

import { parseItemQueryResult } from '../scripts/post-item.ts';

test('parseItemQueryResult extracts the first item from a wrangler d1 response', () => {
  const payload = [
    {
      results: [
        {
          feed_id: 'kitguru',
          feed_name: 'KitGuru',
          title: 'Test story',
          url: 'https://example.com/test',
          published_at: '2024-01-01T00:00:00.000Z',
          score: 60,
          status: 'scheduled',
          scheduled_at: '2020-01-01T00:00:00.000Z',
          description: null,
          embedding: null,
          telegram_published: 0,
          bsky_published: 0,
        },
      ],
      success: true,
      meta: { duration: 1 },
    },
  ];

  const item = parseItemQueryResult(payload);

  assert.ok(item);
  assert.equal(item.feed_id, 'kitguru');
  assert.equal(item.title, 'Test story');
  assert.equal(item.url, 'https://example.com/test');
});

test('parseItemQueryResult handles a single query result object', () => {
  const item = parseItemQueryResult({
    results: [
      {
        feed_id: 'kitguru',
        feed_name: 'KitGuru',
        title: 'Test story',
        url: 'https://example.com/test',
        published_at: null,
        score: 60,
        status: 'new',
        scheduled_at: null,
        description: null,
        embedding: null,
        telegram_published: 0,
        bsky_published: 0,
      },
    ],
    success: true,
  });

  assert.ok(item);
  assert.equal(item.status, 'new');
});

test('parseItemQueryResult returns null when no item is found', () => {
  assert.equal(parseItemQueryResult({ results: [], success: true }), null);
  assert.equal(parseItemQueryResult([]), null);
});
