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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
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
  assert.match(html, /7 stored headlines from 9 sources via RSS feeds/);

  for (const row of rows) {
    assert.ok(html.includes(row.title), `missing ${row.title}`);
  }
});

test('renders all stored items in a single list with source notes sorted by scheduled time', async () => {
  const db = createFakeDb([
    {
      feed_id: 'wccftech',
      feed_name: 'Wccftech',
      title: '<script>alert(1)</script>',
      url: 'https://example.com/unsafe',
      published_at: '2024-01-02T00:00:00.000Z',
      scheduled_at: '2026-11-02T10:00:00.000Z',
      status: 'scheduled',
    },
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'KitGuru story',
      url: 'https://example.com/kitguru',
      published_at: '2024-01-01T00:00:00.000Z',
      scheduled_at: '2026-11-02T12:34:00.000Z',
      status: 'scheduled',
    },
  ]);

  const html = await (await worker.fetch(REQUEST, { DB: db })).text();

  assert.doesNotMatch(html, /<section class="feed">/);

  const items = [...html.matchAll(/<li>[\s\S]*?<\/li>/g)].map(
    (match) => match[0],
  );
  assert.equal(items.length, 2);
  assert.match(items[0] ?? '', /Source: Wccftech/);
  assert.match(items[0] ?? '', /Status: scheduled/);
  assert.match(items[0] ?? '', /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.match(items[1] ?? '', /KitGuru story/);
  assert.match(items[1] ?? '', /Source: KitGuru/);
  assert.match(items[1] ?? '', /Status: scheduled/);
  assert.match(
    html,
    /Wccftech<\/span><span class="source-count">1 item<\/span>/,
  );
  assert.match(
    html,
    /TechPowerUp<\/span><span class="source-count">0 items<\/span>/,
  );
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
    '0 */12 * * *',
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
    '0 */12 * * *',
  );

  assert.equal(db.rows.size, 3);
});

test('scheduled cleanup removes published items every 7 days', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Published story',
      url: 'https://example.com/published',
      published_at: '2024-01-01T00:00:00.000Z',
      status: 'published',
      scheduled_at: '2026-11-01T10:00:00.000Z',
      score: 0,
    },
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Scheduled story',
      url: 'https://example.com/scheduled',
      published_at: '2024-01-02T00:00:00.000Z',
      status: 'scheduled',
      scheduled_at: '2026-11-02T10:00:00.000Z',
      score: 0,
    },
  ]);

  await runScheduled({ DB: db }, '0 0 */7 * *');

  assert.equal(db.rows.size, 1);
  assert.ok(!db.rows.has('https://example.com/published'));
  assert.ok(db.rows.has('https://example.com/scheduled'));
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

test('temporary publish endpoint publishes a stored item by id', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Test story',
      url: 'https://example.com/test',
      status: 'scheduled',
      scheduled_at: '2020-01-01T00:00:00.000Z',
      score: 60,
    },
  ]);
  const env: Env = {
    DB: db,
    BSKY_ENABLED: true,
    BSKY_HANDLE: 'hinews.bsky.social',
    BSKY_APP_PASSWORD: 'app-password',
  };

  const calls: Array<{ url: string; init?: RequestInit }> = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });

      if (url.includes('app.bsky.actor.createSession')) {
        return jsonResponse({
          accessJwt: 'bsky-access-token',
          refreshJwt: 'bsky-refresh-token',
        });
      }
      if (url.includes('app.bsky.feed.post')) {
        return jsonResponse({
          ok: true,
          result: {
            message: { uri: 'at://did:plc:test/app.bsky.feed.post/1' },
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
  );

  const response = await worker.fetch(
    new Request('https://example.com/tmp/publish?id=1', { method: 'POST' }),
    env,
  );
  const result = (await response.json()) as { published: number };

  assert.equal(response.status, 200);
  assert.equal(result.published, 1);
  assert.equal(calls.length, 2);
  const item = db.rows.get('https://example.com/test');
  assert.equal(item?.status, 'published');
  assert.equal(item?.bsky_published, 1);
});
