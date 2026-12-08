import assert from 'node:assert/strict';
import test from 'node:test';

import { publishScheduled } from '../src/publish.ts';
import { createFakeDb } from './fake-db.ts';
import type { Env } from '../src/types.ts';

const TEST_ITEM = {
  feed_id: 'kitguru',
  feed_name: 'KitGuru',
  title: 'Test story',
  url: 'https://example.com/test',
  published_at: '2024-01-01T00:00:00.000Z',
  status: 'scheduled',
  scheduled_at: new Date().toISOString(),
  score: 60,
};

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function testEnv(): Env {
  return {
    DB: createFakeDb([TEST_ITEM]),
    BSKY_ENABLED: true,
    BSKY_HANDLE: 'hinews.bsky.social',
    BSKY_APP_PASSWORD: 'app-password',
  };
}

test('includes rate-limit headers when session creation keeps failing', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const error = t.mock.method(console, 'error', () => {});
  const env = testEnv();

  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('com.atproto.server.createSession')) {
      return jsonResponse(
        { error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' },
        429,
        {
          'retry-after': '0',
          'ratelimit-limit': '100',
          'ratelimit-remaining': '0',
        },
      );
    }
    return new Response('', { status: 404 });
  });

  const result = await publishScheduled(env);

  assert.equal(result.published, 0);
  const message = String(error.mock.calls[0]?.arguments[1]);
  assert.match(message, /Bluesky session creation failed \(429\)/);
  assert.match(message, /ratelimit-limit=100/);
  assert.match(message, /ratelimit-remaining=0/);
});

test('retries Bluesky session creation after a 429', async (t) => {
  t.mock.method(console, 'log', () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  const env = testEnv();

  let sessionCalls = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('com.atproto.server.createSession')) {
      sessionCalls += 1;
      if (sessionCalls === 1) {
        return jsonResponse(
          { error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' },
          429,
          {
            'retry-after': '0',
            'ratelimit-limit': '100',
            'ratelimit-remaining': '0',
            'ratelimit-reset': '1700000000',
          },
        );
      }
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

  const result = await publishScheduled(env);

  assert.equal(result.published, 1);
  assert.equal(sessionCalls, 2);
  const item = (env.DB as ReturnType<typeof createFakeDb>).rows.get(
    'https://example.com/test',
  );
  assert.equal(item?.status, 'published');
  assert.equal(item?.bsky_published, 1);

  const message = String(warn.mock.calls[0]?.arguments[0]);
  assert.match(message, /retry-after=0/);
  assert.match(message, /ratelimit-limit=100/);
  assert.match(message, /ratelimit-remaining=0/);
  assert.match(message, /ratelimit-reset=1700000000/);
});
