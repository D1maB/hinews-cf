import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { ingestNews } from '../src/ingest.ts';
import {
  getLastSync,
  getLastSyncItemCount,
  getLastSyncStatus,
} from '../src/store.ts';
import { createFakeDb } from './fake-db.ts';
import type { Env } from '../src/types.ts';

const RSS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>PC Hardware News</title>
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

function mockRssFetch(t: TestContext, body = RSS_XML, status = 200): void {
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
      status,
      headers: { 'content-type': 'application/rss+xml' },
    });
  });
}

function envWith(db: Env['DB']): Env {
  return {
    DB: db,
    AI_PROVIDER: 'google',
    GEMINI_API_KEY: 'test-key',
    GEMINI_MODEL: 'gemini-2.5-flash',
  };
}

test('stores RSS feed items with AI-scored values', async (t) => {
  t.mock.method(console, 'log', () => {});
  mockRssFetch(t);
  const db = createFakeDb();

  const { inserted } = await ingestNews(envWith(db));

  assert.equal(inserted, 2);
  assert.equal(db.rows.size, 2);

  const row = db.rows.get('https://wccftech.com/reviews/rtx-5090');
  assert.equal(row?.feed_id, 'wccftech');
  assert.equal(row?.feed_name, 'Wccftech');
  assert.equal(row?.score, 80);
  assert.equal(row?.description, 'A deep dive into the new flagship GPU.');
  assert.equal(row?.status, 'scheduled');
});

test('stores the added item count with the last sync', async (t) => {
  t.mock.method(console, 'log', () => {});
  mockRssFetch(t);
  const db = createFakeDb();

  await ingestNews(envWith(db));

  assert.ok(db.meta.get('last_sync_at') != null);
  assert.equal(db.meta.get('last_sync_item_count'), '2');
});

test('stores the same news URL only once', async (t) => {
  t.mock.method(console, 'log', () => {});
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <rss version="2.0"><channel>
    <item>
      <title>RTX 5090 review</title>
      <link>https://wccftech.com/reviews/rtx-5090</link>
      <description>A deep dive into the new flagship GPU.</description>
      <pubDate>${new Date().toUTCString()}</pubDate>
    </item>
    <item>
      <title>Duplicate coverage</title>
      <link>https://wccftech.com/reviews/rtx-5090</link>
      <description>Same link, different headline.</description>
      <pubDate>${new Date().toUTCString()}</pubDate>
    </item>
  </channel></rss>`;
  mockRssFetch(t, xml);
  const db = createFakeDb();

  const { inserted } = await ingestNews(envWith(db));

  assert.equal(inserted, 1);
  assert.equal(db.rows.size, 1);
});

test('does not store the same news twice across runs', async (t) => {
  t.mock.method(console, 'log', () => {});
  mockRssFetch(t);
  const db = createFakeDb();
  const env = envWith(db);

  await ingestNews(env);
  const { inserted } = await ingestNews(env);

  assert.equal(inserted, 0);
  assert.equal(db.rows.size, 2);
});

test('stores nothing when RSS feeds fail to respond', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  mockRssFetch(t, 'unavailable', 503);
  const db = createFakeDb();

  const { inserted } = await ingestNews(envWith(db));

  assert.equal(inserted, 0);
  assert.equal(db.rows.size, 0);
});

test('schedules ingested items within one 2 hour window', async (t) => {
  t.mock.method(console, 'log', () => {});
  mockRssFetch(t);
  const db = createFakeDb();

  await ingestNews(envWith(db));

  const times = [...db.rows.values()].map((row) =>
    new Date(String(row.scheduled_at)).getTime(),
  );
  assert.equal(times.length, 2);
  const spread = Math.max(...times) - Math.min(...times);
  assert.ok(spread < 2 * 60 * 60 * 1000);
});

test('schedules new items no earlier than their added time', async (t) => {
  t.mock.method(console, 'log', () => {});
  mockRssFetch(t);
  const db = createFakeDb([
    {
      title: 'Old scheduled story',
      url: 'https://example.com/old',
      status: 'scheduled',
      scheduled_at: '2020-01-01T00:00:00.000Z',
    },
  ]);

  await ingestNews(envWith(db));

  for (const row of db.rows.values()) {
    if (row.status !== 'scheduled' || row.scheduled_at == null) continue;
    if (row.created_at == null) continue;
    assert.ok(
      new Date(String(row.scheduled_at)).getTime() >=
        new Date(String(row.created_at)).getTime(),
      `scheduled_at ${row.scheduled_at} is before created_at ${row.created_at} for ${row.url}`,
    );
  }
});

test('skips sponsored results', async (t) => {
  t.mock.method(console, 'log', () => {});
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <rss version="2.0"><channel>
    <item>
      <title>RTX 5090 review</title>
      <link>https://wccftech.com/reviews/rtx-5090</link>
      <description>A deep dive into the new flagship GPU.</description>
      <pubDate>${new Date().toUTCString()}</pubDate>
    </item>
    <item>
      <title>Sponsored: Ryzen 9950X benchmarks</title>
      <link>https://www.techpowerup.com/review/ryzen-9950x</link>
      <description>The new CPU in our test bench.</description>
      <pubDate>${new Date().toUTCString()}</pubDate>
    </item>
  </channel></rss>`;
  mockRssFetch(t, xml);
  const db = createFakeDb();

  const { inserted } = await ingestNews(envWith(db));

  assert.equal(inserted, 1);
  assert.equal(db.rows.size, 1);
});

test('scores new items with configured AI provider before scheduling', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      {
                        url: 'https://wccftech.com/reviews/rtx-5090',
                        score: 95,
                      },
                      {
                        url: 'https://www.techpowerup.com/review/ryzen-9950x',
                        score: 77,
                      },
                    ]),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(RSS_XML, { status: 200 });
  });
  const db = createFakeDb();

  await ingestNews({
    DB: db,
    AI_PROVIDER: 'google',
    GEMINI_API_KEY: 'k',
    GEMINI_MODEL: 'gemini-2.5-flash',
  });

  assert.equal(db.rows.get('https://wccftech.com/reviews/rtx-5090')?.score, 95);
  assert.equal(
    db.rows.get('https://www.techpowerup.com/review/ryzen-9950x')?.score,
    77,
  );
  assert.equal(
    db.rows.get('https://wccftech.com/reviews/rtx-5090')?.status,
    'scheduled',
  );
});

test('does not save items when AI scoring fails', async (t) => {
  const errors: string[] = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', (...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      return new Response('unavailable', { status: 503 });
    }
    return new Response(RSS_XML, { status: 200 });
  });
  const db = createFakeDb();

  await assert.rejects(
    () =>
      ingestNews({
        DB: db,
        AI_PROVIDER: 'google',
        GEMINI_API_KEY: 'k',
        GEMINI_MODEL: 'gemini-2.5-flash',
        AI_SCORE_RETRIES: '0',
      }),
    /AI scoring request failed/,
  );

  assert.equal(db.rows.size, 0);
  assert.ok(
    errors.some((line) =>
      line.includes("Sync aborted, can't score/dedupe items"),
    ),
  );
  assert.equal(await getLastSyncStatus(db), 'failed');
  assert.equal(await getLastSyncItemCount(db), null);
});

test('saves items when the first AI scoring request fails and the retry succeeds', async (t) => {
  t.mock.method(console, 'log', () => {});
  let geminiCalls = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      geminiCalls += 1;
      if (geminiCalls === 1) {
        return new Response('unavailable', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      {
                        url: 'https://wccftech.com/reviews/rtx-5090',
                        score: 80,
                      },
                      {
                        url: 'https://www.techpowerup.com/review/ryzen-9950x',
                        score: 85,
                      },
                    ]),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(RSS_XML, { status: 200 });
  });
  const db = createFakeDb();

  const { inserted } = await ingestNews({
    DB: db,
    AI_PROVIDER: 'google',
    GEMINI_API_KEY: 'k',
    GEMINI_MODEL: 'gemini-2.5-flash',
    AI_SCORE_RETRIES: '1',
    AI_SCORE_RETRY_DELAY_MS: '0',
  });

  assert.equal(geminiCalls, 2);
  assert.equal(inserted, 2);
  assert.equal(db.rows.size, 2);
});

test('skips deals and promo items', async (t) => {
  t.mock.method(console, 'log', () => {});
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <rss version="2.0"><channel>
    <item>
      <title>RTX 5090 review</title>
      <link>https://wccftech.com/reviews/rtx-5090</link>
      <description>A deep dive into the new flagship GPU.</description>
      <pubDate>${new Date().toUTCString()}</pubDate>
    </item>
    <item>
      <title>Best GPU deals this week</title>
      <link>https://www.techpowerup.com/review/gpu-deals</link>
      <description>Discounted cards.</description>
      <pubDate>${new Date().toUTCString()}</pubDate>
    </item>
  </channel></rss>`;
  mockRssFetch(t, xml);
  const db = createFakeDb();

  const { inserted } = await ingestNews(envWith(db));

  assert.equal(inserted, 1);
  assert.equal(db.rows.size, 1);
});

test('skips items below MIN_SCORE_THRESHOLD', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      {
                        url: 'https://wccftech.com/reviews/rtx-5090',
                        score: 90,
                      },
                      {
                        url: 'https://www.techpowerup.com/review/ryzen-9950x',
                        score: 40,
                      },
                    ]),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(RSS_XML, { status: 200 });
  });
  const db = createFakeDb();

  const { inserted } = await ingestNews({
    DB: db,
    AI_PROVIDER: 'google',
    GEMINI_API_KEY: 'k',
    GEMINI_MODEL: 'gemini-2.5-flash',
    MIN_SCORE_THRESHOLD: '70',
  });

  assert.equal(inserted, 1);
  assert.equal(db.rows.size, 1);
  assert.ok(db.rows.has('https://wccftech.com/reviews/rtx-5090'));
  assert.ok(!db.rows.has('https://www.techpowerup.com/review/ryzen-9950x'));
});

test('skips near-duplicate items when embedding dedupe is enabled', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes(':embedContent')) {
      return new Response(
        JSON.stringify({ embedding: { values: [1, 0, 0] } }),
        { status: 200 },
      );
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      {
                        url: 'https://wccftech.com/reviews/rtx-5090',
                        score: 90,
                      },
                      {
                        url: 'https://www.techpowerup.com/review/ryzen-9950x',
                        score: 90,
                      },
                    ]),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(RSS_XML, { status: 200 });
  });

  const db = createFakeDb();
  const env = {
    DB: db,
    AI_PROVIDER: 'google',
    GEMINI_API_KEY: 'k',
    GEMINI_MODEL: 'gemini-2.5-flash',
    DUPLICATE_PREVENTION_ENABLED: 'true',
    EMBEDDING_MODEL: 'text-embedding-004',
    DUPLICATE_SIMILARITY_THRESHOLD: '0.9',
  } as Env;

  const { inserted } = await ingestNews(env);

  assert.equal(inserted, 1);
  assert.equal(db.rows.size, 1);
});

test('embeds items concurrently when embedding dedupe is enabled', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  let embedCalls = 0;
  let resolveFirstEmbed: ((response: Response) => void) | undefined;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes(':embedContent')) {
      embedCalls += 1;
      if (embedCalls === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstEmbed = resolve;
        });
      }
      return new Response(
        JSON.stringify({ embedding: { values: [0, 1, 0] } }),
        { status: 200 },
      );
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      {
                        url: 'https://wccftech.com/reviews/rtx-5090',
                        score: 90,
                      },
                      {
                        url: 'https://www.techpowerup.com/review/ryzen-9950x',
                        score: 90,
                      },
                    ]),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(RSS_XML, { status: 200 });
  });

  const db = createFakeDb();
  const env = {
    DB: db,
    AI_PROVIDER: 'google',
    GEMINI_API_KEY: 'k',
    GEMINI_MODEL: 'gemini-2.5-flash',
    FEEDS: JSON.stringify([
      { id: 'feed1', name: 'Feed 1', url: 'https://example.com/feed' },
    ]),
    DUPLICATE_PREVENTION_ENABLED: 'true',
    EMBEDDING_MODEL: 'text-embedding-004',
    DUPLICATE_SIMILARITY_THRESHOLD: '0.9',
  } as Env;

  const pending = ingestNews(env);
  // The first embedding request is held pending; with concurrent
  // embedding the second request must already have been sent.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(embedCalls, 2);

  resolveFirstEmbed?.(
    new Response(JSON.stringify({ embedding: { values: [1, 0, 0] } }), {
      status: 200,
    }),
  );

  const { inserted } = await pending;
  assert.equal(inserted, 2);
  assert.equal(db.rows.size, 2);
});

test('ingestNews marks the sync as failed when ingest config is invalid', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb();
  const env = {
    DB: db,
    MIN_SCORE_THRESHOLD: 'not-a-number',
  } as Env;

  await assert.rejects(() => ingestNews(env), /MIN_SCORE_THRESHOLD/);

  assert.equal(await getLastSyncStatus(db), 'failed');
  assert.ok((await getLastSync(db)) != null);
  assert.equal(await getLastSyncItemCount(db), null);
});
