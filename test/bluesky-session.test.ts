import assert from 'node:assert/strict';
import test from 'node:test';

import { publishScheduled } from '../src/publish.ts';
import { createFakeDb } from './fake-db.ts';
import type { Env } from '../src/types.ts';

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

test('retries Bluesky session creation after a 429', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const db = createFakeDb([
    {
      feed_id: 'kitguru',
      feed_name: 'KitGuru',
      title: 'Test story',
      url: 'https://example.com/test',
      published_at: '2024-01-01T00:00:00.000Z',
      status: 'scheduled',
      scheduled_at: new Date().toISOString(),
      score: 60,
    },
  ]);
  const env: Env = {
    DB: db,
    BSKY_ENABLED: true,
    BSKY_HANDLE: 'hinews.bsky.social',
    BSKY_APP_PASSWORD: 'app-password',
  };

  let sessionCalls = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('com.atproto.server.createSession')) {
      sessionCalls += 1;
      if (sessionCalls === 1) {
        return jsonResponse(
          { error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' },
          429,
          { 'retry-after': '0' },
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
  const item = db.rows.get('https://example.com/test');
  assert.equal(item?.status, 'published');
  assert.equal(item?.bsky_published, 1);
});
