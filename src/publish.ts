import { getDueItems, markPublished, markTargetPublished } from './store.js';
import { truncateToSentence } from './feeds.js';
import type { Env, PublishTarget, StoredItem } from './types.js';

const TELEGRAM_API = 'https://api.telegram.org';
const BSKY_API = 'https://bsky.social';
const BSKY_POST_TEXT_LIMIT = 300;
const BSKY_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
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
  return target === 'telegram'
    ? Number(item.telegram_published) === 1
    : Number(item.bsky_published) === 1;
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
  return item.description
    ? `${item.title}\n\n${item.description}\n\n${item.url}`
    : `${item.title}\n\n${item.url}`;
}

async function postToTelegram(env: Env, item: StoredItem): Promise<void> {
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

  console.log(`Published to Telegram: ${item.title} (${item.url})`);
}

function buildBlueskyText(item: StoredItem, includeUrl = true): string {
  const base = item.description
    ? `${item.title}\n\n${item.description}`
    : item.title;
  const withSource = `${base}\n\nsource: ${item.feed_name}`;
  const text = includeUrl ? `${withSource}\n\n${item.url}` : withSource;
  return truncateToSentence(text, BSKY_POST_TEXT_LIMIT);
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
      title: title || url,
      description,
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

async function getBlueskySession(env: Env): Promise<BskySession> {
  if (bskSession && bskSession.expiresAt > Date.now()) {
    return bskSession;
  }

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

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `Bluesky session creation failed (${response.status}): ${body}`,
    );
  }

  const created = (await response.json()) as {
    accessJwt?: string;
    refreshJwt?: string;
    did?: string;
  };
  if (!created.accessJwt || !created.refreshJwt || !created.did) {
    throw new Error('Bluesky session response did not include required fields');
  }

  bskSession = {
    accessJwt: created.accessJwt,
    refreshJwt: created.refreshJwt,
    did: created.did,
    expiresAt: Date.now() + BSKY_SESSION_TTL_MS,
  };
  return bskSession;
}

async function postToBluesky(env: Env, item: StoredItem): Promise<void> {
  const session = await getBlueskySession(env);

  const preview = await fetchLinkPreview(item.url);
  let thumb: unknown | null = null;
  if (preview?.thumbUrl) {
    thumb = await uploadBlueskyBlob(session, preview.thumbUrl);
  }

  const record: Record<string, unknown> = {
    $type: 'app.bsky.feed.post',
    text: buildBlueskyText(item, !preview),
    createdAt: new Date().toISOString(),
  };

  if (preview) {
    record.embed = {
      $type: 'app.bsky.embed.external',
      external: {
        uri: item.url,
        title: preview.title || item.title,
        description: preview.description || item.description || '',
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
    throw new Error(`Bluesky post failed (${response.status}): ${body}`);
  }

  console.log(`Published to Bluesky: ${item.title} (${item.url})`);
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

    try {
      if (target === 'telegram') {
        await postToTelegram(env, item);
      } else {
        await postToBluesky(env, item);
      }
      await markTargetPublished(env.DB, item.url, target);
      if (target === 'telegram') {
        item.telegram_published = 1;
      } else {
        item.bsky_published = 1;
      }
    } catch (error) {
      allSucceeded = false;
      console.error(
        `Failed to publish ${item.url} to ${target}:`,
        error instanceof Error ? error.message : error,
      );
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
 * one item to keep social posts paced.
 */
export async function publishScheduled(
  env: Env,
): Promise<{ published: number }> {
  const due = await getDueItems(env.DB);

  if (due.length === 0) {
    console.log('Published 0 item(s) to social');
    return { published: 0 };
  }

  const result = await publishItem(env, due[0]);
  console.log(`Published ${result.published} item(s) to social`);

  return result;
}
