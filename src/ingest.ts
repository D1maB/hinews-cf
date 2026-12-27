import {
  cosineSimilarity,
  embedText,
  getEmbeddingConfig,
  parseEmbedding,
} from './embedding.js';
import { getFeeds, isUrlValid } from './feeds.js';
import { fetchRssItems, parseFeedItemLimit } from './rss.js';
import { scoreItems } from './score.js';
import {
  buildScheduledAt,
  deleteItemsByUrls,
  getExistingUrls,
  getLastScheduledAt,
  listNewItems,
  listStoredEmbeddings,
  nextScheduleBaseTime,
  saveItems,
  scheduleScoredItems,
  setLastSync,
  setLastSyncFailed,
} from './store.js';
import type { Env, FeedConfig, NewItem } from './types.js';

const SPONSORED_REGEX =
  /\b(pr|ad|ads|collab|sponsored|sponsor|deal|deals|promo|promotion|promotions|giveaway|affiliate|discount|sale)\b/i;

const DEFAULT_MIN_SCORE_THRESHOLD = 70;

function parseMinScoreThreshold(value: string | undefined): number {
  if (value == null || value.trim() === '') return DEFAULT_MIN_SCORE_THRESHOLD;
  const threshold = Number(value);
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > 100) {
    throw new Error('MIN_SCORE_THRESHOLD must be an integer between 0 and 100');
  }
  return threshold;
}

export interface IngestResult {
  inserted: number;
  sources: FeedConfig[];
  items: Array<{
    feed_id: string;
    feed_name: string;
    title: string;
    url: string;
    published_at: string;
    score: number | null;
    description?: string;
  }>;
}

function hostOf(value: string): string {
  try {
    return new URL(value).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'unknown'
  );
}

/** Match an AI result to one of the configured source sites. */
function resolveSource(
  name: string,
  url: string,
  sources: FeedConfig[],
): FeedConfig {
  const lowerName = name.toLowerCase();
  const byName = sources.find(
    (source) => source.name.toLowerCase() === lowerName,
  );
  if (byName) return byName;

  const host = hostOf(url);
  const byHost = sources.find((source) => hostOf(source.url) === host);
  if (byHost) return byHost;

  const fallbackName = name || host || 'Unknown';
  return { id: slugify(fallbackName), name: fallbackName, url };
}

function logAppEnv(env: Env): void {
  const safeEnv = {
    LOCAL_FEEDS_URL: env.LOCAL_FEEDS_URL?.trim() || '',
    FEED_ITEM_LIMIT: env.FEED_ITEM_LIMIT?.trim() || '',
    FEEDS: env.FEEDS ? '[configured]' : '',
    TELEGRAM_ENABLED: String(env.TELEGRAM_ENABLED ?? ''),
    TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN ? '[set]' : '',
    TELEGRAM_CHAT_ID: env.TELEGRAM_CHAT_ID ? '[set]' : '',
    BSKY_ENABLED: String(env.BSKY_ENABLED ?? ''),
    BSKY_HANDLE: env.BSKY_HANDLE ? '[set]' : '',
    BSKY_APP_PASSWORD: env.BSKY_APP_PASSWORD ? '[set]' : '',
    DB: env.DB ? '[bound]' : '',
  };
  console.log('App env:', safeEnv);
}

/** Fetch the latest news from RSS feeds and store new headlines. */
async function performIngest(env: Env): Promise<IngestResult> {
  logAppEnv(env);
  const sources = getFeeds(env);
  const feedItemLimit = parseFeedItemLimit(env.FEED_ITEM_LIMIT);
  const minScoreThreshold = parseMinScoreThreshold(env.MIN_SCORE_THRESHOLD);
  console.log(
    env.LOCAL_FEEDS_URL?.trim()
      ? `Using local feeds: ${env.LOCAL_FEEDS_URL}`
      : 'Using online feeds',
  );
  console.log(`Feed item limit: ${feedItemLimit}`);
  console.log(`Minimum score threshold: ${minScoreThreshold}`);
  const found = await fetchRssItems(sources, feedItemLimit);
  console.log(`Fetched ${found.length} feed item(s) total`);

  const items: NewItem[] = found.map((item) => {
    const source = resolveSource(item.source, item.url, sources);
    return {
      feedId: source.id,
      feedName: source.name,
      title: item.title,
      url: item.url,
      publishedAt: item.publishedAt ?? new Date().toISOString(),
      score: item.score,
      description: item.description || undefined,
    };
  });

  const candidates = items.filter((item) => {
    const textToCheck = `${item.title} ${item.description ?? ''}`;
    return !SPONSORED_REGEX.test(textToCheck);
  });

  const existingUrls = await getExistingUrls(env.DB);
  const newCandidates = candidates.filter(
    (item) => !existingUrls.has(item.url),
  );
  console.log(
    `Skipped ${candidates.length - newCandidates.length} already-stored item(s)`,
  );

  // Filter out items with inaccessible URLs (e.g. 404 pages).
  const urlValidity = await Promise.all(
    newCandidates.map((item) => isUrlValid(item.url)),
  );
  const freshCandidates = newCandidates.filter(
    (_, index) => urlValidity[index],
  );

  let prepared: Array<NewItem & { scheduledAt: string }> = [];
  let inserted = 0;

  if (freshCandidates.length > 0) {
    try {
      const scores = await scoreItems(
        env,
        freshCandidates.map((item) => ({ title: item.title, url: item.url })),
      );
      const baseTime = nextScheduleBaseTime(await getLastScheduledAt(env.DB));

      prepared = freshCandidates
        .map((item) => ({
          ...item,
          score: scores.get(item.url) ?? 0,
          scheduledAt: '',
        }))
        .filter((item) => item.score >= minScoreThreshold)
        .map((item, _index, list) => ({
          ...item,
          scheduledAt: buildScheduledAt(baseTime, list.length),
        }));

      console.log(
        `Skipped ${freshCandidates.length - prepared.length} item(s) below score threshold ${minScoreThreshold}`,
      );

      const embeddingConfig = getEmbeddingConfig(env);
      console.log(
        `Embedding dedupe: ${embeddingConfig.enabled ? 'enabled' : 'disabled'}`,
      );
      if (embeddingConfig.enabled && prepared.length > 0) {
        console.log(
          `Embedding dedupe config: provider=${embeddingConfig.provider} model=${embeddingConfig.model} threshold=${embeddingConfig.threshold}`,
        );
        const stored = await listStoredEmbeddings(env.DB);
        console.log(
          `Loaded ${stored.length} stored embedding(s) for duplicate check`,
        );
        const knownEmbeddings = stored
          .map((row) => ({
            url: row.url,
            embedding: parseEmbedding(row.embedding),
          }))
          .filter(
            (row): row is { url: string; embedding: number[] } =>
              row.embedding !== null,
          );

        // Embed all items concurrently; results are processed in input
        // order afterwards so duplicate detection stays deterministic.
        const embeddings = await Promise.all(
          prepared.map(async (item) => {
            const text = `${item.title}\n${item.description ?? ''}`.trim();
            return { item, embedding: await embedText(embeddingConfig, text) };
          }),
        );

        const uniquePrepared: typeof prepared = [];
        let duplicateCount = 0;
        for (const [index, { item, embedding }] of embeddings.entries()) {
          console.log(
            `Embedding item ${index + 1}/${prepared.length}: ${item.url}`,
          );
          if (!embedding) {
            console.warn(`Embedding failed, keeping item: ${item.url}`);
            uniquePrepared.push({ ...item, embedding: null });
            continue;
          }

          const duplicate = knownEmbeddings.find(
            (known) =>
              cosineSimilarity(known.embedding, embedding) >=
              embeddingConfig.threshold,
          );
          if (duplicate) {
            duplicateCount += 1;
            console.log(
              `Skipped duplicate by embedding (${duplicate.url}): ${item.url}`,
            );
            continue;
          }

          knownEmbeddings.push({ url: item.url, embedding });
          uniquePrepared.push({
            ...item,
            embedding: JSON.stringify(embedding),
          });
        }
        console.log(`Embedding dedupe duplicates: ${duplicateCount}`);
        console.log(
          `Embedding dedupe kept ${uniquePrepared.length}/${prepared.length} item(s)`,
        );
        prepared = uniquePrepared;
      }

      inserted = await saveItems(env.DB, prepared);
      console.log(`Saved ${inserted} new item(s) to DB`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Sync aborted, can't score/dedupe items: ${message}`);
      throw error;
    }
  }

  const pendingNewItems = await listNewItems(env.DB);
  if (pendingNewItems.length > 0) {
    try {
      const scores = await scoreItems(env, pendingNewItems);
      const baseTime = nextScheduleBaseTime(await getLastScheduledAt(env.DB));
      const scoredPending = pendingNewItems.map((item) => ({
        url: item.url,
        score: scores.get(item.url) ?? 0,
      }));
      const accepted = scoredPending.filter(
        (item) => item.score >= minScoreThreshold,
      );
      const rejected = scoredPending.filter(
        (item) => item.score < minScoreThreshold,
      );

      if (rejected.length > 0) {
        await deleteItemsByUrls(
          env.DB,
          rejected.map((item) => item.url),
        );
        console.log(
          `Removed ${rejected.length} pending item(s) below score threshold ${minScoreThreshold}`,
        );
      }

      const updates = accepted.map((item, _index, list) => ({
        url: item.url,
        score: item.score,
        scheduledAt: buildScheduledAt(baseTime, list.length),
      }));
      const scheduled = await scheduleScoredItems(env.DB, updates);
      console.log(`Scored and scheduled ${scheduled} pending item(s)`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Sync aborted, can't score pending items: ${message}`);
      throw error;
    }
  }

  await setLastSync(env.DB, new Date().toISOString(), inserted);

  return {
    inserted,
    sources,
    items: prepared.map((item) => ({
      feed_id: item.feedId,
      feed_name: item.feedName,
      title: item.title,
      url: item.url,
      published_at: item.publishedAt,
      score: item.score,
      description: item.description,
    })),
  };
}

/**
 * Fetch the latest news from RSS feeds and store new headlines.
 *
 * On failure the last sync is marked as failed so the index can report it.
 */
export async function ingestNews(env: Env): Promise<IngestResult> {
  try {
    return await performIngest(env);
  } catch (error) {
    if (env.DB) {
      await setLastSyncFailed(env.DB);
    }
    throw error;
  }
}
