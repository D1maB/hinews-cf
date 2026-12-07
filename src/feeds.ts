import sites from '../sites.json';
import type { Env, FeedConfig } from './types.js';

export const MAX_DESCRIPTION_LENGTH = 500;

const sitesFromJson: unknown = sites;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function isFeedConfig(value: unknown): value is FeedConfig {
  const record = asRecord(value);
  if (
    record === null ||
    typeof record.id !== 'string' ||
    typeof record.name !== 'string' ||
    typeof record.url !== 'string'
  ) {
    return false;
  }
  return record.enabled === undefined || typeof record.enabled === 'boolean';
}

function isEnabledFeed(feed: FeedConfig): boolean {
  return feed.enabled !== false;
}

/** Built-in sources loaded from `sites.json`. */
export const DEFAULT_FEEDS: FeedConfig[] = Array.isArray(sitesFromJson)
  ? sitesFromJson.filter(isFeedConfig).filter(isEnabledFeed)
  : [];

function applyLocalFeedsUrl(
  feeds: FeedConfig[],
  localFeedsUrl: string | undefined,
): FeedConfig[] {
  const base = localFeedsUrl?.trim().replace(/\/+$/, '');
  if (!base) return feeds;
  return feeds.map((feed) => ({
    ...feed,
    url: `${base}/${feed.id}.xml`,
  }));
}

/** Read the source list, falling back to the built-in feeds for invalid overrides. */
export function getFeeds(
  env: Pick<Env, 'FEEDS' | 'LOCAL_FEEDS_URL'> = {},
): FeedConfig[] {
  const raw = env.FEEDS;
  if (Array.isArray(raw)) {
    const feeds = raw.filter(isFeedConfig).filter(isEnabledFeed);
    if (feeds.length > 0) return applyLocalFeedsUrl(feeds, env.LOCAL_FEEDS_URL);
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const feeds = parsed.filter(isFeedConfig).filter(isEnabledFeed);
        if (feeds.length > 0)
          return applyLocalFeedsUrl(feeds, env.LOCAL_FEEDS_URL);
      }
    } catch {
      // Fall back to the built-in feed list.
    }
  }
  return applyLocalFeedsUrl(DEFAULT_FEEDS, env.LOCAL_FEEDS_URL);
}

/** Cut text at the last sentence boundary that fits within `maxLength`. */
export function truncateToSentence(
  text: string,
  maxLength = MAX_DESCRIPTION_LENGTH,
): string {
  if (!text) return '';
  if (text.length <= maxLength) return text;
  const sliced = text.slice(0, maxLength);
  const lastIndex = Math.max(
    sliced.lastIndexOf('.'),
    sliced.lastIndexOf('!'),
    sliced.lastIndexOf('?'),
  );
  return (lastIndex > 0 ? sliced.slice(0, lastIndex + 1) : sliced).trim();
}

/** Check if a URL is accessible by making a HEAD request. */
export async function isUrlValid(
  urlString: string,
  timeoutMs = 8000,
): Promise<boolean> {
  async function check(method: 'HEAD' | 'GET'): Promise<Response> {
    const abort = new AbortController();
    const timeoutId = setTimeout(() => abort.abort(), timeoutMs);
    try {
      return await fetch(urlString, {
        method,
        signal: abort.signal,
        headers: { 'User-Agent': 'hinews-cf/1.0' },
      });
    } finally {
      clearTimeout(timeoutId);
    }
  }

  try {
    let response = await check('HEAD');
    if (response.status === 405 || response.status === 501) {
      response = await check('GET');
    }
    return response.ok;
  } catch {
    return false;
  }
}
