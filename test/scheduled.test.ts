import assert from 'node:assert/strict';
import test from 'node:test';

import worker from '../src/index.ts';
import { createFakeDb } from './fake-db.ts';
import type { Env } from '../src/types.ts';

test('skips social publishing outside production', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('publishing should not run outside production');
  });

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
    ENVIRONMENT: 'development',
    BSKY_ENABLED: true,
    BSKY_HANDLE: 'hinews.bsky.social',
    BSKY_APP_PASSWORD: 'app-password',
  };

  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;

  await worker.scheduled(
    {
      cron: '* * * * *',
      scheduledTime: Date.now(),
      noRetry: () => {},
    } as unknown as ScheduledController,
    env,
    ctx,
  );
  await Promise.all(pending);

  assert.equal(fetchMock.mock.calls.length, 0);
  assert.match(
    String(log.mock.calls[0]?.arguments[0]),
    /Skipping social publishing outside production/,
  );
  assert.equal(db.rows.get('https://example.com/test')?.bsky_published, 0);
});
