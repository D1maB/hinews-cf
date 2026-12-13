import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { publishScheduled } from '../src/publish.ts';
import { createFakeDb } from './fake-db.ts';
import type { Env } from '../src/types.ts';

type FetchHandler = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

function installFetch(t: TestContext, handler: FetchHandler): void {
  t.mock.method(globalThis, 'fetch', handler);
}

function scheduledItem(overrides: Record<string, unknown> = {}) {
  return {
    feed_id: 'kitguru',
    feed_name: 'KitGuru',
    title: 'Test story',
    url: 'https://example.com/test',
    published_at: '2024-01-01T00:00:00.000Z',
    status: 'scheduled',
    scheduled_at: new Date().toISOString(),
    score: 60,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('publishScheduled posts to Telegram when configured', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb([scheduledItem()]);
  const env: Env = {
    DB: db,
    TELEGRAM_ENABLED: true,
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_CHAT_ID: '123456',
  };

  installFetch(t, async () =>
    jsonResponse({ ok: true, result: { message_id: 1 } }),
  );

  const result = await publishScheduled(env);

  assert.equal(result.published, 1);
  const item = db.rows.get('https://example.com/test');
  assert.equal(item?.status, 'published');
  assert.equal(item?.telegram_published, 1);
  assert.equal(item?.telegram_post_id, '1');
});

test('publishScheduled decodes HTML entities in Telegram post text', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb([
    scheduledItem({
      title: 'Rocky&#039;s big GPU &amp; CPU launch',
      description: 'It&#39;s a &quot;great&quot; day.',
    }),
  ]);
  const env: Env = {
    DB: db,
    TELEGRAM_ENABLED: true,
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_CHAT_ID: '123456',
  };

  const calls: Array<{ url: string; init?: RequestInit }> = [];
  installFetch(t, async (input, init) => {
    calls.push({ url: String(input), init });
    return jsonResponse({ ok: true, result: { message_id: 1 } });
  });

  const result = await publishScheduled(env);

  assert.equal(result.published, 1);
  const body = JSON.parse(String(calls[0]?.init?.body)) as { text: string };
  assert.equal(
    body.text,
    `Rocky's big GPU & CPU launch\n\nIt's a "great" day.\n\nhttps://example.com/test`,
  );
});

test('publishScheduled does nothing when no items are due', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb();
  const env: Env = {
    DB: db,
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_CHAT_ID: '123456',
  };

  const result = await publishScheduled(env);

  assert.equal(result.published, 0);
});

test('publishScheduled posts to Bluesky when configured', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb([
    scheduledItem({
      description: 'A description worth reading.',
    }),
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
    },
  );

  const result = await publishScheduled(env);

  assert.equal(result.published, 1);
  const sessionCall = calls.find((call) =>
    call.url.includes('com.atproto.server.createSession'),
  );
  const postCall = calls.find((call) =>
    call.url.includes('com.atproto.repo.createRecord'),
  );
  assert.ok(sessionCall);
  assert.ok(postCall);
  assert.equal(sessionCall?.init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(sessionCall?.init?.body)), {
    identifier: 'hinews.bsky.social',
    password: 'app-password',
  });
  assert.equal(postCall?.init?.method, 'POST');
  assert.equal(postCall?.init?.method, 'POST');
  assert.equal(
    (postCall?.init?.headers as Record<string, string>).authorization,
    'Bearer bsky-access-token',
  );
  const postBody = JSON.parse(String(postCall?.init?.body)) as {
    repo: string;
    collection: string;
    record: {
      $type: string;
      text: string;
      facets: Array<{
        index: { byteStart: number; byteEnd: number };
        features: Array<{ $type: string; uri: string }>;
      }>;
      createdAt: string;
    };
  };
  assert.equal(postBody.repo, 'did:plc:test');
  assert.equal(postBody.collection, 'app.bsky.feed.post');
  assert.equal(postBody.record.$type, 'app.bsky.feed.post');
  assert.equal(postBody.record.text, 'Test story\n\nhttps://example.com/test');
  assert.deepEqual(postBody.record.facets, [
    {
      index: { byteStart: 12, byteEnd: 36 },
      features: [
        {
          $type: 'app.bsky.richtext.facet#link',
          uri: 'https://example.com/test',
        },
      ],
    },
  ]);
  assert.equal(typeof postBody.record.createdAt, 'string');

  const item = db.rows.get('https://example.com/test');
  assert.equal(item?.status, 'published');
  assert.equal(item?.bsky_published, 1);
  assert.equal(item?.bsky_post_uri, 'at://did:plc:test/app.bsky.feed.post/1');
  const storedSession = JSON.parse(db.meta.get('bluesky_session') ?? '{}') as {
    did?: string;
    expiresAt?: number;
  };
  assert.equal(storedSession.did, 'did:plc:test');
  assert.equal(typeof storedSession.expiresAt, 'number');
});

test('publishScheduled skips Telegram when not enabled', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb([scheduledItem()]);
  const env: Env = {
    DB: db,
    TELEGRAM_ENABLED: false,
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_CHAT_ID: '123456',
  };

  const result = await publishScheduled(env);

  assert.equal(result.published, 0);
  assert.equal(db.rows.get('https://example.com/test')?.status, 'scheduled');
});

test('publishScheduled skips Bluesky when not enabled', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb([scheduledItem()]);
  const env: Env = {
    DB: db,
    BSKY_ENABLED: false,
    BSKY_HANDLE: 'hinews.bsky.social',
    BSKY_APP_PASSWORD: 'app-password',
  };

  const result = await publishScheduled(env);

  assert.equal(result.published, 0);
  assert.equal(db.rows.get('https://example.com/test')?.status, 'scheduled');
});

test('publishScheduled does not mark published when Bluesky post fails', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const db = createFakeDb([
    scheduledItem({ description: 'A description worth reading.' }),
  ]);
  const env: Env = {
    DB: db,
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
    return jsonResponse({ error: 'Bluesky unavailable' }, 503);
  });

  const result = await publishScheduled(env);

  assert.equal(result.published, 0);
  assert.equal(db.rows.get('https://example.com/test')?.status, 'scheduled');
});

test('publishScheduled retries only the destination that failed', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const db = createFakeDb([scheduledItem()]);
  const env: Env = {
    DB: db,
    TELEGRAM_ENABLED: true,
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_CHAT_ID: '123456',
    BSKY_ENABLED: true,
    BSKY_HANDLE: 'hinews.bsky.social',
    BSKY_APP_PASSWORD: 'app-password',
  };

  let telegramCalls = 0;
  let blueskyPostCalls = 0;
  let blueskyAvailable = false;

  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('api.telegram.org')) {
      telegramCalls += 1;
      return jsonResponse({ ok: true, result: { message_id: 42 } });
    }
    if (url.includes('com.atproto.server.createSession')) {
      return jsonResponse({
        accessJwt: 'bsky-access-token',
        refreshJwt: 'bsky-refresh-token',
        did: 'did:plc:test',
      });
    }
    if (url.includes('com.atproto.repo.createRecord')) {
      blueskyPostCalls += 1;
      return blueskyAvailable
        ? jsonResponse({
            uri: 'at://did:plc:test/app.bsky.feed.post/1',
            cid: 'bafytest',
          })
        : jsonResponse({ error: 'unavailable' }, 503);
    }
    return new Response('', { status: 404 });
  });

  const first = await publishScheduled(env);

  assert.equal(first.published, 0);
  assert.equal(telegramCalls, 1);
  assert.equal(blueskyPostCalls, 1);
  let item = db.rows.get('https://example.com/test');
  assert.equal(item?.status, 'scheduled');
  assert.equal(item?.telegram_published, 1);
  assert.equal(item?.telegram_post_id, '42');
  assert.equal(item?.bsky_published, 0);

  blueskyAvailable = true;
  const second = await publishScheduled(env);

  assert.equal(second.published, 1);
  assert.equal(telegramCalls, 1, 'Telegram must not be posted twice');
  assert.equal(blueskyPostCalls, 2);
  item = db.rows.get('https://example.com/test');
  assert.equal(item?.status, 'published');
  assert.equal(item?.bsky_published, 1);
});

test('publishScheduled publishes a single due item at a time', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const db = createFakeDb([
    scheduledItem({
      url: 'https://example.com/first',
      title: 'First story',
    }),
    scheduledItem({
      url: 'https://example.com/second',
      title: 'Second story',
    }),
  ]);
  const env: Env = {
    DB: db,
    BSKY_ENABLED: true,
    BSKY_HANDLE: 'hinews.bsky.social',
    BSKY_APP_PASSWORD: 'app-password',
  };

  let blueskyPostCalls = 0;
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
      blueskyPostCalls += 1;
      return jsonResponse({
        uri: 'at://did:plc:test/app.bsky.feed.post/1',
        cid: 'bafytest',
      });
    }
    return new Response('', { status: 404 });
  });

  const first = await publishScheduled(env);

  assert.equal(first.published, 1);
  assert.equal(blueskyPostCalls, 1);
  assert.equal(db.rows.get('https://example.com/first')?.status, 'published');
  assert.equal(db.rows.get('https://example.com/second')?.status, 'scheduled');

  const second = await publishScheduled(env);

  assert.equal(second.published, 1);
  assert.equal(blueskyPostCalls, 2);
  assert.equal(db.rows.get('https://example.com/second')?.status, 'published');
});

test('does not mark Telegram published without a message id', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const db = createFakeDb([scheduledItem()]);
  const env: Env = {
    DB: db,
    TELEGRAM_ENABLED: true,
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_CHAT_ID: '123456',
  };

  installFetch(t, async () => jsonResponse({ ok: true }));

  const result = await publishScheduled(env);

  assert.equal(result.published, 0);
  const item = db.rows.get('https://example.com/test');
  assert.equal(item?.status, 'scheduled');
  assert.equal(item?.telegram_published, 0);
  assert.equal(item?.telegram_post_id, null);
});

test('does not mark Bluesky published without a post uri', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const db = createFakeDb([scheduledItem()]);
  const env: Env = {
    DB: db,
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
      return jsonResponse({ cid: 'bafytest' });
    }
    return new Response('', { status: 404 });
  });

  const result = await publishScheduled(env);

  assert.equal(result.published, 0);
  const item = db.rows.get('https://example.com/test');
  assert.equal(item?.status, 'scheduled');
  assert.equal(item?.bsky_published, 0);
  assert.equal(item?.bsky_post_uri, null);
});

test('retries Bluesky when marked published but post uri is missing', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const db = createFakeDb([
    scheduledItem({
      telegram_published: 1,
      telegram_post_id: '42',
      bsky_published: 1,
      bsky_post_uri: null,
    }),
  ]);
  const env: Env = {
    DB: db,
    TELEGRAM_ENABLED: true,
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_CHAT_ID: '123456',
    BSKY_ENABLED: true,
    BSKY_HANDLE: 'hinews.bsky.social',
    BSKY_APP_PASSWORD: 'app-password',
  };

  let telegramCalls = 0;
  let blueskyPostCalls = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('api.telegram.org')) {
      telegramCalls += 1;
      return jsonResponse({ ok: true, result: { message_id: 42 } });
    }
    if (url.includes('com.atproto.server.createSession')) {
      return jsonResponse({
        accessJwt: 'bsky-access-token',
        refreshJwt: 'bsky-refresh-token',
        did: 'did:plc:test',
      });
    }
    if (url.includes('com.atproto.repo.createRecord')) {
      blueskyPostCalls += 1;
      return jsonResponse({
        uri: 'at://did:plc:test/app.bsky.feed.post/1',
        cid: 'bafytest',
      });
    }
    return new Response('', { status: 404 });
  });

  const result = await publishScheduled(env);

  assert.equal(result.published, 1);
  assert.equal(telegramCalls, 0, 'Telegram must not be reposted');
  assert.equal(blueskyPostCalls, 1, 'Bluesky must be retried');
  const item = db.rows.get('https://example.com/test');
  assert.equal(item?.status, 'published');
  assert.equal(item?.bsky_published, 1);
  assert.equal(item?.bsky_post_uri, 'at://did:plc:test/app.bsky.feed.post/1');
});

test('publishScheduled decodes HTML entities in Bluesky post text', async (t) => {
  t.mock.method(console, 'log', () => {});
  const db = createFakeDb([
    scheduledItem({
      title: 'Rocky&#039;s big GPU &amp; CPU launch',
      description: 'It&#39;s a &quot;great&quot; day.',
    }),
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
    },
  );

  const result = await publishScheduled(env);

  assert.equal(result.published, 1);
  const postCall = calls.find((call) =>
    call.url.includes('com.atproto.repo.createRecord'),
  );
  assert.ok(postCall);
  const postBody = JSON.parse(String(postCall?.init?.body)) as {
    record: { text: string };
  };
  assert.equal(
    postBody.record.text,
    `Rocky's big GPU & CPU launch\n\nhttps://example.com/test`,
  );
});
