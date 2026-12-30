import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import worker from '../src/index.ts';
import { createFakeDb } from './fake-db.ts';
import type { Env } from '../src/types.ts';

const REQUEST = new Request('https://example.com/');

const RSS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <item>
      <title>RTX 5090 review</title>
      <link>https://wccftech.com/reviews/rtx-5090</link>
      <description>A deep dive into the new flagship GPU.</description>
      <pubDate>${new Date(Date.now() - 60 * 60 * 1000).toUTCString()}</pubDate>
    </item>
    <item>
      <title>Ryzen 9950X benchmarks</title>
      <link>https://www.techpowerup.com/review/ryzen-9950x</link>
      <description>The new CPU in our test bench.</description>
      <pubDate>${new Date(Date.now() - 90 * 60 * 1000).toUTCString()}</pubDate>
    </item>
  </channel>
</rss>`;

function mockRssFetch(t: TestContext, body = RSS_XML): void {
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      const urls = [...body.matchAll(/<link>([^<]+)<\/link>/g)].map(
        (m) => m[1],
      );
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify(
                      urls.map((u) => ({ url: u, score: 80 })),
                    ),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/rss+xml' },
    });
  });
}

function runScheduled(env: Env, cron: string): Promise<unknown> {
  let pending: Promise<unknown> | undefined;
  worker.scheduled({ cron } as ScheduledController, env, {
    waitUntil: (promise) => {
      pending = Promise.resolve(promise);
    },
    passThroughOnException: () => {},
  } as ExecutionContext);
  assert.ok(pending, 'scheduled handler did not call waitUntil');
  return pending;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('renders every stored item from the database', async () => {
  const rows = Array.from({ length: 7 }, (_, index) => ({
    feed_id: 'kitguru',
    feed_name: 'KitGuru',
    title: `Stored story ${index + 1} PC GPU benchmark`,
    url: `https://example.com/story-${index + 1}`,
    published_at: '2024-01-01T00:00:00.000Z',
  }));

  const response = await worker.fetch(REQUEST, {
    DB: createFakeDb(rows),
  });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(html, /7 stored headlines from 4 sources via RSS feeds/);

  for (const row of rows) {
    assert.ok(html.includes(row.title), `missing ${row.title}`);
  }
});

test('renders items grouped with next to post first, scheduled older to newer, published last', async () => {
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Newest scheduled',
      url: 'https://example.com/newest',
      published_at: '2024-01-01T00:00:00.000Z',
      scheduled_at: '2026-11-02T12:34:00.000Z',
      status: 'scheduled',
      score: 80,
    },
    {
      feed_id: 'wccftech',
      feed_name: 'Wccftech',
      title: 'Older scheduled',
      url: 'https://example.com/older',
      published_at: '2024-01-02T00:00:00.000Z',
      scheduled_at: '2026-11-02T10:00:00.000Z',
      status: 'scheduled',
      score: 70,
    },
    {
      feed_id: 'techpowerup',
      feed_name: 'TechPowerUp',
      title: 'Published story',
      url: 'https://example.com/published',
      published_at: '2024-01-03T00:00:00.000Z',
      scheduled_at: '2026-11-03T09:00:00.000Z',
      status: 'published',
      score: 90,
    },
  ]);

  const html = await (await worker.fetch(REQUEST, { DB: db })).text();

  assert.match(html, /<h2 class="section-title">Scheduled \(2\)<\/h2>/);
  assert.match(html, /<h2 class="section-title">Published \(1\)<\/h2>/);
  assert.doesNotMatch(html, /<h2 class="section-title">New \(/);

  const sections = [
    ...html.matchAll(/<section class="status-section">[\s\S]*?<\/section>/g),
  ];
  assert.equal(sections.length, 2);
  const items = sections.flatMap((section) =>
    [...section[0].matchAll(/<li[\s\S]*?<\/li>/g)].map((match) => match[0]),
  );
  assert.equal(items.length, 3);
  assert.match(items[0] ?? '', /Older scheduled/);
  assert.match(items[0] ?? '', /Next to post/);
  assert.match(items[0] ?? '', /class="next"/);
  assert.match(items[1] ?? '', /Newest scheduled/);
  assert.match(items[2] ?? '', /Published story/);
  assert.doesNotMatch(items[1] ?? '', /Next to post/);
  assert.doesNotMatch(items[2] ?? '', /Next to post/);
});

test('renders items grouped into New, Scheduled, and Published sections', async () => {
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Pending new item',
      url: 'https://example.com/pending',
      published_at: '2024-01-01T00:00:00.000Z',
      status: 'new',
      score: null,
    },
    {
      feed_id: 'wccftech',
      feed_name: 'Wccftech',
      title: 'Scheduled item',
      url: 'https://example.com/scheduled-item',
      published_at: '2024-01-02T00:00:00.000Z',
      scheduled_at: '2026-11-02T10:00:00.000Z',
      status: 'scheduled',
      score: 70,
    },
    {
      feed_id: 'techpowerup',
      feed_name: 'TechPowerUp',
      title: 'Published item',
      url: 'https://example.com/published-item',
      published_at: '2024-01-03T00:00:00.000Z',
      scheduled_at: '2026-11-03T09:00:00.000Z',
      status: 'published',
      score: 90,
    },
  ]);

  const html = await (await worker.fetch(REQUEST, { DB: db })).text();

  assert.match(html, /<h2 class="section-title">New \(1\)<\/h2>/);
  assert.match(html, /<h2 class="section-title">Scheduled \(1\)<\/h2>/);
  assert.match(html, /<h2 class="section-title">Published \(1\)<\/h2>/);
  assert.ok(
    html.indexOf('<h2 class="section-title">New (1)</h2>') <
      html.indexOf('<h2 class="section-title">Scheduled (1)</h2>'),
  );
  assert.ok(
    html.indexOf('<h2 class="section-title">Scheduled (1)</h2>') <
      html.indexOf('<h2 class="section-title">Published (1)</h2>'),
  );

  assert.ok(html.includes('Pending new item'));
  assert.ok(html.includes('Scheduled item'));
  assert.ok(html.includes('Published item'));
  assert.ok(html.indexOf('Pending new item') < html.indexOf('Scheduled item'));
  assert.ok(html.indexOf('Scheduled item') < html.indexOf('Published item'));
});

test('renders an empty page when the database has no items yet', async () => {
  const db = createFakeDb();

  const first = await (await worker.fetch(REQUEST, { DB: db })).text();

  assert.equal(db.rows.size, 0);
  assert.match(first, /0 stored headlines/);
  assert.match(first, /Last sync: never/);
});

test('scheduled runs store fresh items from RSS feeds', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb();
  mockRssFetch(t);

  await runScheduled(
    {
      DB: db,
      AI_PROVIDER: 'google',
      GEMINI_API_KEY: 'test-key',
      GEMINI_MODEL: 'gemini-2.5-flash',
    },
    '0 */2 * * *',
  );

  assert.equal(db.rows.size, 2);
});

test('scheduled runs append fresh items without clearing existing ones', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Old story',
      url: 'https://example.com/old',
      published_at: '2024-01-01T00:00:00.000Z',
      status: 'published',
      scheduled_at: '2026-11-01T10:00:00.000Z',
      score: 0,
    },
  ]);
  mockRssFetch(t);

  await runScheduled(
    {
      DB: db,
      AI_PROVIDER: 'google',
      GEMINI_API_KEY: 'test-key',
      GEMINI_MODEL: 'gemini-2.5-flash',
    },
    '0 */2 * * *',
  );

  assert.equal(db.rows.size, 3);
});

test('scheduled cleanup removes items older than 24 hours every day', async (t) => {
  t.mock.method(console, 'log', () => {});
  const now = Date.now();
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Old story',
      url: 'https://example.com/old',
      published_at: '2024-01-01T00:00:00.000Z',
      created_at: new Date(now - 25 * 60 * 60 * 1000).toISOString(),
      status: 'published',
      scheduled_at: '2026-11-01T10:00:00.000Z',
      score: 0,
    },
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Fresh story',
      url: 'https://example.com/fresh',
      published_at: '2024-01-02T00:00:00.000Z',
      created_at: new Date(now - 1 * 60 * 60 * 1000).toISOString(),
      status: 'scheduled',
      scheduled_at: '2026-11-02T10:00:00.000Z',
      score: 0,
    },
  ]);

  await runScheduled({ DB: db }, '0 0 * * *');

  assert.equal(db.rows.size, 1);
  assert.ok(!db.rows.has('https://example.com/old'));
  assert.ok(db.rows.has('https://example.com/fresh'));
});

test('scheduled runs publish due items on the every-minute cron', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Scheduled story',
      url: 'https://example.com/scheduled',
      published_at: '2024-01-01T00:00:00.000Z',
      status: 'scheduled',
      scheduled_at: new Date().toISOString(),
      score: 60,
    },
  ]);
  const env: Env = {
    DB: db,
    ENVIRONMENT: 'production',
    BSKY_ENABLED: true,
    BSKY_HANDLE: 'hinews.bsky.social',
    BSKY_APP_PASSWORD: 'app-password',
  };

  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('com.atproto.server.createSession')) {
      return jsonResponse({
        accessJwt: 'bsky-access-token',
        refreshJwt: 'bsky-refresh-token',
        did: 'did:plc:test',
      });
    }
    if (url.includes('com.atproto.repo.createRecord')) {
      return jsonResponse({
        uri: 'at://did:plc:test/app.bsky.feed.post/1',
        cid: 'bafytest',
      });
    }
    return new Response('', { status: 404 });
  });

  const result = (await runScheduled(env, '* * * * *')) as {
    published: number;
  };

  assert.equal(result.published, 1);
  const item = db.rows.get('https://example.com/scheduled');
  assert.equal(item?.status, 'published');
  assert.equal(item?.bsky_published, 1);
});

test('temporary ingest endpoint runs the same ingestion as the scheduled default cron', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb();
  mockRssFetch(t);

  const response = await worker.fetch(
    new Request('https://example.com/tmp/ingest', { method: 'POST' }),
    {
      DB: db,
      AI_PROVIDER: 'google',
      GEMINI_API_KEY: 'test-key',
      GEMINI_MODEL: 'gemini-2.5-flash',
    },
  );
  const result = (await response.json()) as { inserted: number };

  assert.equal(response.status, 200);
  assert.equal(db.rows.size, 2);
  assert.equal(result.inserted, 2);
});

test('index page shows the last sync item count', async () => {
  const db = createFakeDb([]);
  db.meta.set('last_sync_at', '2026-12-13T12:02:00.000Z');
  db.meta.set('last_sync_item_count', '10');

  const response = await worker.fetch(REQUEST, { DB: db });
  const html = await response.text();

  assert.match(
    html,
    /Last sync: 13 December 2026 12:02 \(10 posts added\) - success/,
  );
});

test('renders stored item titles and descriptions with HTML entities decoded', async () => {
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Rocky&#039;s big GPU &amp; CPU launch',
      url: 'https://example.com/story',
      published_at: '2024-01-01T00:00:00.000Z',
      description: 'It&#39;s a &quot;great&quot; day.',
    },
  ]);

  const response = await worker.fetch(REQUEST, { DB: db });
  const html = await response.text();

  assert.ok(html.includes('Rocky&#39;s big GPU &amp; CPU launch'));
  assert.ok(html.includes('It&#39;s a &quot;great&quot; day.'));
  assert.ok(!html.includes('&#039;'));
});
