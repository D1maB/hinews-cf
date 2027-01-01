import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_FEEDS,
  getFeeds,
  isUrlValid,
  truncateToSentence,
} from '../src/feeds.ts';

test('returns the built-in sources when no override is configured', () => {
  assert.deepEqual(getFeeds({}), DEFAULT_FEEDS);
});

test('built-in sources exclude feeds disabled in sites.json', () => {
  assert.deepEqual(
    DEFAULT_FEEDS.map((feed) => feed.id),
    ['wccftech', 'digitaltrends', 'pcgamer'],
  );
});

test('parses a JSON source list from the environment', () => {
  const feeds = getFeeds({
    FEEDS: JSON.stringify([
      { id: 'example', name: 'Example', url: 'https://example.com/feed' },
    ]),
  });

  assert.deepEqual(feeds, [
    { id: 'example', name: 'Example', url: 'https://example.com/feed' },
  ]);
});

test('falls back to the built-in sources for invalid overrides', () => {
  assert.deepEqual(getFeeds({ FEEDS: 'not json' }), DEFAULT_FEEDS);
  assert.deepEqual(getFeeds({ FEEDS: '[{"id":"broken"}]' }), DEFAULT_FEEDS);
  assert.deepEqual(getFeeds({ FEEDS: '[]' }), DEFAULT_FEEDS);
});

test('truncateToSentence cuts at the last sentence boundary', () => {
  assert.equal(
    truncateToSentence('First sentence. Second sentence is too long.', 30),
    'First sentence.',
  );
  assert.equal(truncateToSentence('Short text.', 30), 'Short text.');
  assert.equal(truncateToSentence('', 30), '');
});

test('truncateToSentence cuts at a word boundary when no sentence boundary fits', () => {
  assert.equal(truncateToSentence('One two three four five', 12), 'One two');
  assert.equal(
    truncateToSentence(
      'Hackers Are Mass-Exploiting A Critical Windows Vulnerability Discovered With AI, Forcing Microsoft To Issue Another Emergency Security Update',
      136,
    ),
    'Hackers Are Mass-Exploiting A Critical Windows Vulnerability Discovered With AI, Forcing Microsoft To Issue Another Emergency Security',
  );
});

test('rewrites feed URLs to local files when LOCAL_FEEDS_URL is set', () => {
  const feeds = getFeeds({
    FEEDS: JSON.stringify([
      { id: 'example', name: 'Example', url: 'https://example.com/feed' },
    ]),
    LOCAL_FEEDS_URL: 'http://feeds:8080/',
  });

  assert.deepEqual(feeds, [
    {
      id: 'example',
      name: 'Example',
      url: 'http://feeds:8080/example.xml',
    },
  ]);
});

test('skips feeds disabled with enabled: false', () => {
  const feeds = getFeeds({
    FEEDS: JSON.stringify([
      { id: 'on', name: 'On', url: 'https://on.example/feed', enabled: true },
      {
        id: 'off',
        name: 'Off',
        url: 'https://off.example/feed',
        enabled: false,
      },
      { id: 'default', name: 'Default', url: 'https://default.example/feed' },
    ]),
  });

  assert.deepEqual(feeds, [
    { id: 'on', name: 'On', url: 'https://on.example/feed', enabled: true },
    { id: 'default', name: 'Default', url: 'https://default.example/feed' },
  ]);
});

test('falls back to built-in feeds when override has only disabled entries', () => {
  assert.deepEqual(
    getFeeds({
      FEEDS: JSON.stringify([
        {
          id: 'off',
          name: 'Off',
          url: 'https://off.example/feed',
          enabled: false,
        },
      ]),
    }),
    DEFAULT_FEEDS,
  );
});

test('isUrlValid falls back to GET when HEAD is not allowed', async (t) => {
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (_input: unknown, init?: RequestInit) => {
      calls.push(String(init?.method ?? 'GET'));
      if (init?.method === 'HEAD') {
        return new Response('', { status: 405 });
      }
      return new Response('', { status: 200 });
    },
  );

  assert.equal(await isUrlValid('https://example.com/story'), true);
  assert.deepEqual(calls, ['HEAD', 'GET']);
});
