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

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  lt: '<',
  gt: '>',
  quot: '"',
  nbsp: ' ',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201D',
  ldquo: '\u201C',
};

/** Decode common HTML entities and numeric character references. */
export function decodeHtmlEntities(value: string): string {
  if (!value || !value.includes('&')) return value;
  return value.replace(
    /&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g,
    (match, entity: string) => {
      if (entity[0] === '#') {
        const code =
          entity[1]?.toLowerCase() === 'x'
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? match;
    },
  );
}

/** Cut text at the last sentence boundary that fits within `maxLength`, or at the last word boundary when none fits. */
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
  if (lastIndex > 0) return sliced.slice(0, lastIndex + 1).trim();
  // No sentence boundary fits; cut at the last word boundary so a word
  // is not left half included.
  const lastSpace = sliced.lastIndexOf(' ');
  if (lastSpace > 0) return sliced.slice(0, lastSpace).trim();
  return sliced.trim();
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
