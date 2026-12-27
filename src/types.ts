export interface FeedConfig {
  id: string;
  name: string;
  url: string;
  /** When false, the feed is skipped during ingestion. Defaults to enabled. */
  enabled?: boolean;
}

/** A normalized news item parsed from a feed. */
export interface SearchItem {
  title: string;
  description: string;
  source: string;
  url: string;
  score: number;
  publishedAt?: string;
}

export interface NewItem {
  feedId: string;
  feedName: string;
  title: string;
  url: string;
  publishedAt: string;
  score: number | null;
  description?: string;
  scheduledAt?: string;
  embedding?: string | null;
}

export type PublishTarget = 'telegram' | 'bluesky';

/** Outcome of the last ingestion sync. */
export type SyncStatus = 'success' | 'failed';

export interface StoredItem {
  feed_id: string;
  feed_name: string;
  title: string;
  url: string;
  published_at: string | null;
  created_at: string | null;
  score: number | null;
  status: string;
  scheduled_at: string | null;
  description: string | null;
  embedding: string | null;
  telegram_published: number;
  bsky_published: number;
  telegram_post_id: string | null;
  bsky_post_uri: string | null;
}

/** Result returned by a `run` statement. */
export interface DbRunResult {
  meta: { changes?: number };
}

/** Minimal statement shape shared by D1 and the in-memory test database. */
export interface DbStatement {
  bind(...values: unknown[]): DbStatement;
  first<T = unknown>(columnName?: string): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[] }>;
  run(): Promise<DbRunResult>;
}

/** Minimal database shape shared by D1 and the in-memory test database. */
export interface Database {
  prepare(query: string): DbStatement;
  batch(statements: DbStatement[]): Promise<DbRunResult[]>;
}

export interface Env {
  ENVIRONMENT?: string;
  DB: Database;
  FEEDS?: string;
  LOCAL_FEEDS_URL?: string;
  FEED_ITEM_LIMIT?: string;
  AI_PROVIDER?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;
  AI_SCORE_BATCH_SIZE?: string;
  AI_SCORE_TIMEOUT_MS?: string;
  AI_SCORE_RETRIES?: string;
  AI_SCORE_RETRY_DELAY_MS?: string;
  MIN_SCORE_THRESHOLD?: string;
  DUPLICATE_PREVENTION_ENABLED?: string | boolean;
  EMBEDDING_MODEL?: string;
  DUPLICATE_SIMILARITY_THRESHOLD?: string;
  TELEGRAM_ENABLED?: string | boolean;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  BSKY_ENABLED?: string | boolean;
  BSKY_HANDLE?: string;
  BSKY_APP_PASSWORD?: string;
}
