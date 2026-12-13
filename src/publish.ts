import {
  getDueItems,
  getMeta,
  markPublished,
  markTargetPublished,
  setMeta,
} from './store.js';
import { decodeHtmlEntities, truncateToSentence } from './feeds.js';
import type { Env, PublishTarget, StoredItem } from './types.js';

const TELEGRAM_API = 'https://api.telegram.org';
const BSKY_API = 'https://bsky.social';
const BSKY_POST_TEXT_LIMIT = 300;
const BSKY_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const BSKY_SESSION_META_KEY = 'bluesky_session';
const BSKY_SESSION_RETRY_DELAYS_MS = [1000, 2000, 4000];
const PUBLISH_TIMEOUT_MS = 10_000;
const PREVIEW_TIMEOUT_MS = 10_000;
const MAX_THUMB_BYTES = 1_000_000;

interface BskySession {
  accessJwt: string;
  refreshJwt: string;
  did: string;
  expiresAt: number;
}

let bskSession: BskySession | null = null;

function isPublisherEnabled(
  env: Env,
  key: 'TELEGRAM_ENABLED' | 'BSKY_ENABLED',
): boolean {
  const value = env[key];
  return value === true || value === 'true';
}

function isPublishedTo(item: StoredItem, target: PublishTarget): boolean {
  if (target === 'telegram') {
    return (
      Number(item.telegram_published) === 1 &&
      typeof item.telegram_post_id === 'string' &&
      item.telegram_post_id.length > 0
    );
  }
  return (
    Number(item.bsky_published) === 1 &&
    typeof item.bsky_post_uri === 'string' &&
    item.bsky_post_uri.length > 0
  );
}

/** Destinations that are enabled and fully configured. */
function enabledTargets(env: Env): PublishTarget[] {
  const targets: PublishTarget[] = [];

  if (isPublisherEnabled(env, 'TELEGRAM_ENABLED')) {
    if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
      targets.push('telegram');
    } else {
      console.error(
        'Telegram publishing is enabled but TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing',
      );
    }
  }

  if (isPublisherEnabled(env, 'BSKY_ENABLED')) {
    if (env.BSKY_HANDLE && env.BSKY_APP_PASSWORD) {
      targets.push('bluesky');
    } else {
      console.error(
        'Bluesky publishing is enabled but BSKY_HANDLE or BSKY_APP_PASSWORD is missing',
      );
    }
  }

  return targets;
}

function buildPostText(item: StoredItem): string {
  const title = decodeHtmlEntities(item.title);
  const description = item.description
    ? decodeHtmlEntities(item.description)
    : '';
  return description
    ? `${title}\n\n${description}\n\n${item.url}`
    : `${title}\n\n${item.url}`;
}

async function postToTelegram(env: Env, item: StoredItem): Promise<string> {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    throw new Error('Telegram is not configured');
  }

  const response = await fetch(`${TELEGRAM_API}/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    body: JSON.stringify({
      chat_id: chatId,
      text: buildPostText(item),
      disable_web_page_preview: false,
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `Telegram sendMessage failed (${response.status}): ${body}`,
    );
  }

  const payload = (await response.json()) as {
    ok?: unknown;
    result?: { message_id?: unknown };
  };
  const messageId = payload.result?.message_id;
  if (
    payload.ok !== true ||
    (typeof messageId !== 'number' && typeof messageId !== 'string') ||
    String(messageId).trim() === ''
  ) {
    throw new Error('Telegram response did not confirm the published message');
  }

  const postId = String(messageId);
  const title = decodeHtmlEntities(item.title);
  console.log(
    `Published to Telegram: ${title} (${item.url}) message_id=${postId}`,
  );
  return postId;
}

function buildBlueskyText(item: StoredItem): string {
  const maxTitleLength = Math.max(
    BSKY_POST_TEXT_LIMIT - item.url.length - 2,
    0,
  );
  const title = truncateToSentence(
    decodeHtmlEntities(item.title),
    maxTitleLength,
  );
  return title
    ? `${title}\n\n${item.url}`
    : truncateToSentence(item.url, BSKY_POST_TEXT_LIMIT);
}

interface BlueskyFacet {
  index: { byteStart: number; byteEnd: number };
  features: Array<{ $type: 'app.bsky.richtext.facet#link'; uri: string }>;
}

/** Build a Bluesky rich-text facet so the source URL is clickable. */
function buildLinkFacets(text: string, url: string): BlueskyFacet[] {
  const urlStart = text.lastIndexOf(url);
  if (urlStart === -1) return [];

  const encoder = new TextEncoder();
  const byteStart = encoder.encode(text.slice(0, urlStart)).length;
  return [
    {
      index: { byteStart, byteEnd: byteStart + encoder.encode(url).length },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: url }],
    },
  ];
}

interface LinkPreview {
  uri: string;
  title: string;
  description: string;
  thumbUrl?: string;
}

function readMetaContent(html: string, key: string): string {
  const patterns = [
    new RegExp(
      `<meta[^>]+property=["']${key}["'][^>]+content=["']([^"']+)["'][^>]*>`,
      'i',
    ),
    new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]+property=["']${key}["'][^>]*>`,
      'i',
    ),
    new RegExp(
      `<meta[^>]+name=["']${key}["'][^>]+content=["']([^"']+)["'][^>]*>`,
      'i',
    ),
    new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]+name=["']${key}["'][^>]*>`,
      'i',
    ),
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) return match[1].trim();
  }
  return '';
}

function resolveUrl(value: string, base: string): string {
  try {
    return new URL(value, base).toString();
  } catch {
    return '';
  }
}

async function fetchLinkPreview(url: string): Promise<LinkPreview | null> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(PREVIEW_TIMEOUT_MS),
      headers: { 'user-agent': 'hinews-bot/1.0' },
    });
    if (!response.ok) return null;
    const html = await response.text();
    const title =
      readMetaContent(html, 'og:title') ||
      readMetaContent(html, 'twitter:title') ||
      '';
    const description =
      readMetaContent(html, 'og:description') ||
      readMetaContent(html, 'twitter:description') ||
      readMetaContent(html, 'description') ||
      '';
    const thumbRaw =
      readMetaContent(html, 'og:image') ||
      readMetaContent(html, 'twitter:image') ||
      '';
    const thumbUrl = thumbRaw ? resolveUrl(thumbRaw, url) : '';
    return {
      uri: url,
      title: decodeHtmlEntities(title) || url,
      description: decodeHtmlEntities(description),
      thumbUrl: thumbUrl || undefined,
    };
  } catch {
    return null;
  }
}

async function uploadBlueskyBlob(
  session: BskySession,
  imageUrl: string,
): Promise<unknown | null> {
  try {
    const imageResponse = await fetch(imageUrl, {
      signal: AbortSignal.timeout(PREVIEW_TIMEOUT_MS),
      headers: { 'user-agent': 'hinews-bot/1.0' },
    });
    if (!imageResponse.ok) return null;

    const contentType =
      imageResponse.headers.get('content-type')?.split(';')[0]?.trim() ||
      'image/jpeg';
    if (!contentType.startsWith('image/')) return null;

    const bytes = new Uint8Array(await imageResponse.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_THUMB_BYTES) return null;

    const uploadResponse = await fetch(
      `${BSKY_API}/xrpc/com.atproto.repo.uploadBlob`,
      {
        method: 'POST',
        headers: {
          'content-type': contentType,
          authorization: `Bearer ${session.accessJwt}`,
        },
        signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
        body: bytes,
      },
    );
    if (!uploadResponse.ok) return null;

    const uploaded = (await uploadResponse.json()) as { blob?: unknown };
    return uploaded.blob ?? null;
  } catch {
    return null;
  }
}

function normalizeBlueskyHandle(value: string | undefined): string {
  return (value ?? '').trim().replace(/^@/, '');
}

function parseStoredSession(value: string | null): BskySession | null {
  if (!value) return null;

  try {
    const session = JSON.parse(value) as Partial<BskySession>;
    if (
      typeof session.accessJwt !== 'string' ||
      typeof session.refreshJwt !== 'string' ||
      typeof session.did !== 'string' ||
      typeof session.expiresAt !== 'number'
    ) {
      return null;
    }
    return {
      accessJwt: session.accessJwt,
      refreshJwt: session.refreshJwt,
      did: session.did,
      expiresAt: session.expiresAt,
    };
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jwtExpiryMs(jwt: string): number | null {
  try {
    const payload = jwt.split('.')[1];
    if (!payload) return null;

    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const claims = JSON.parse(atob(padded)) as { exp?: unknown };
    return typeof claims.exp === 'number' ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

function buildSession(payload: Record<string, unknown>): BskySession {
  const { accessJwt, refreshJwt, did } = payload;
  if (
    typeof accessJwt !== 'string' ||
    typeof refreshJwt !== 'string' ||
    typeof did !== 'string'
  ) {
    throw new Error('Bluesky session response did not include required fields');
  }

  const expiry = jwtExpiryMs(accessJwt);
  return {
    accessJwt,
    refreshJwt,
    did,
    expiresAt:
      expiry === null
        ? Date.now() + BSKY_SESSION_TTL_MS
        : Math.min(expiry - 60_000, Date.now() + BSKY_SESSION_TTL_MS),
  };
}

const RATE_LIMIT_HEADERS = [
  'retry-after',
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'ratelimit-policy',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
];

/** Render any rate-limit response headers for logs and error messages. */
function describeRateLimitHeaders(response: Response): string {
  const parts = RATE_LIMIT_HEADERS.flatMap((name) => {
    const value = response.headers.get(name);
    return value === null ? [] : [`${name}=${value}`];
  });
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

function sessionRetryDelayMs(response: Response, attempt: number): number {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 5000);
    }
  }
  return BSKY_SESSION_RETRY_DELAYS_MS[attempt] ?? 4000;
}

async function createBlueskySession(env: Env): Promise<BskySession> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(
      `${BSKY_API}/xrpc/com.atproto.server.createSession`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
        body: JSON.stringify({
          identifier: normalizeBlueskyHandle(env.BSKY_HANDLE),
          password: env.BSKY_APP_PASSWORD,
        }),
      },
    );

    if (response.ok) {
      return buildSession((await response.json()) as Record<string, unknown>);
    }

    const body = await response.text();
    if (
      response.status === 429 &&
      attempt < BSKY_SESSION_RETRY_DELAYS_MS.length
    ) {
      const delay = sessionRetryDelayMs(response, attempt);
      console.warn(
        `Bluesky session creation rate limited; retrying in ${delay}ms${describeRateLimitHeaders(response)}`,
      );
      await sleep(delay);
      continue;
    }

    throw new Error(
      `Bluesky session creation failed (${response.status}): ${body}${describeRateLimitHeaders(response)}`,
    );
  }
}

async function refreshBlueskySession(refreshJwt: string): Promise<BskySession> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(
      `${BSKY_API}/xrpc/com.atproto.server.refreshSession`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${refreshJwt}` },
        signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
      },
    );

    if (response.ok) {
      return buildSession((await response.json()) as Record<string, unknown>);
    }

    const body = await response.text();
    if (
      response.status === 429 &&
      attempt < BSKY_SESSION_RETRY_DELAYS_MS.length
    ) {
      const delay = sessionRetryDelayMs(response, attempt);
      console.warn(
        `Bluesky session refresh rate limited; retrying in ${delay}ms${describeRateLimitHeaders(response)}`,
      );
      await sleep(delay);
      continue;
    }

    throw new Error(
      `Bluesky session refresh failed (${response.status}): ${body}${describeRateLimitHeaders(response)}`,
    );
  }
}

async function getBlueskySession(env: Env): Promise<BskySession> {
  if (bskSession && bskSession.expiresAt > Date.now()) {
    return bskSession;
  }

  const stored = parseStoredSession(
    await getMeta(env.DB, BSKY_SESSION_META_KEY),
  );
  if (stored && stored.expiresAt > Date.now()) {
    bskSession = stored;
    return stored;
  }

  const refreshJwt = stored?.refreshJwt;
  if (refreshJwt) {
    try {
      bskSession = await refreshBlueskySession(refreshJwt);
      await setMeta(env.DB, BSKY_SESSION_META_KEY, JSON.stringify(bskSession));
      return bskSession;
    } catch (error) {
      console.warn(
        'Bluesky session refresh failed; falling back to createSession:',
        error instanceof Error ? error.message : error,
      );
    }
  }

  bskSession = await createBlueskySession(env);
  await setMeta(env.DB, BSKY_SESSION_META_KEY, JSON.stringify(bskSession));
  return bskSession;
}

async function postToBluesky(env: Env, item: StoredItem): Promise<string> {
  const session = await getBlueskySession(env);

  const preview = await fetchLinkPreview(item.url);
  let thumb: unknown | null = null;
  if (preview?.thumbUrl) {
    thumb = await uploadBlueskyBlob(session, preview.thumbUrl);
  }

  const text = buildBlueskyText(item);
  const facets = buildLinkFacets(text, item.url);
  const record: Record<string, unknown> = {
    $type: 'app.bsky.feed.post',
    text,
    ...(facets.length > 0 ? { facets } : {}),
    createdAt: new Date().toISOString(),
  };

  if (preview) {
    record.embed = {
      $type: 'app.bsky.embed.external',
      external: {
        uri: item.url,
        title: preview.title || decodeHtmlEntities(item.title),
        description:
          preview.description ||
          (item.description ? decodeHtmlEntities(item.description) : ''),
        ...(thumb ? { thumb } : {}),
      },
    };
  }

  const response = await fetch(
    `${BSKY_API}/xrpc/com.atproto.repo.createRecord`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${session.accessJwt}`,
      },
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
      body: JSON.stringify({
        repo: session.did,
        collection: 'app.bsky.feed.post',
        record,
      }),
    },
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `Bluesky post failed (${response.status}): ${body}${describeRateLimitHeaders(response)}`,
    );
  }

  const created = (await response.json()) as { uri?: unknown };
  if (typeof created.uri !== 'string' || created.uri.length === 0) {
    throw new Error('Bluesky response did not confirm the published post');
  }

  const title = decodeHtmlEntities(item.title);
  console.log(
    `Published to Bluesky: ${title} (${item.url}) uri=${created.uri}`,
  );
  return created.uri;
}

/**
 * Publish a single stored item to every enabled destination.
 *
 * Each destination is recorded independently, so a retry only reposts to the
 * destinations that have not succeeded yet. An item is marked `published`
 * once every enabled destination has accepted it.
 */
export async function publishItem(
  env: Env,
  item: StoredItem,
): Promise<{ published: number }> {
  const targets = enabledTargets(env);
  if (targets.length === 0) {
    if (item.status === 'scheduled') {
      console.error('No publishing destination is enabled or configured');
    }
    return { published: 0 };
  }

  let allSucceeded = true;

  for (const target of targets) {
    if (isPublishedTo(item, target)) continue;

    let postId: string | null = null;
    try {
      postId =
        target === 'telegram'
          ? await postToTelegram(env, item)
          : await postToBluesky(env, item);

      if (!postId) {
        throw new Error(`Missing ${target} post id after publication`);
      }

      await markTargetPublished(env.DB, item.url, target, postId);
      if (target === 'telegram') {
        item.telegram_published = 1;
        item.telegram_post_id = postId;
      } else {
        item.bsky_published = 1;
        item.bsky_post_uri = postId;
      }
    } catch (error) {
      allSucceeded = false;
      const reason = error instanceof Error ? error.message : String(error);
      const title = decodeHtmlEntities(item.title);
      console.error(
        `Publish attempt failed: target=${target} title="${title}" url=${item.url} postId=${postId ?? 'none'} reason=${reason}`,
        reason,
      );
      console.error(error);
    }
  }

  if (allSucceeded) {
    const changed = await markPublished(env.DB, item.url);
    if (changed > 0) {
      return { published: 1 };
    }
  }

  return { published: 0 };
}

/**
 * Publish the next due item to every enabled destination.
 *
 * The scheduled handler fires once per minute, so each run publishes at most
 * one item to keep social posts paced. Items that fail to publish stay
 * scheduled and become due again on a later run.
 */
export async function publishScheduled(
  env: Env,
): Promise<{ published: number }> {
  const due = await getDueItems(env.DB);

  if (due.length === 0) {
    console.log('No items due for social publishing');
    return { published: 0 };
  }

  const result = await publishItem(env, due[0]);
  if (result.published > 0) {
    console.log(`Published ${result.published} item(s) to social`);
  } else {
    console.log('Social publishing attempt did not complete');
  }

  return result;
}
