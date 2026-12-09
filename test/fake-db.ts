import type { Database, DbRunResult, DbStatement } from '../src/types.js';

const INSERT_SQL = 'insert or ignore into items';

export interface FakeRow {
  id?: number;
  feed_id?: string;
  feed_name?: string;
  title: string;
  url: string;
  published_at?: string | null;
  first_seen_at?: string | null;
  created_at?: string | null;
  score?: number | null;
  status?: string;
  scheduled_at?: string | null;
  description?: string | null;
  embedding?: string | null;
  telegram_published?: number;
  bsky_published?: number;
  telegram_post_id?: string | null;
  bsky_post_uri?: string | null;
}

export interface FakeDatabase extends Database {
  rows: Map<string, FakeRow>;
  meta: Map<string, string>;
  writes: number;
  reads: number;
  scans: number;
}

class FakeStatement implements DbStatement {
  private args: unknown[] = [];

  constructor(
    private readonly database: FakeDatabase,
    private readonly sql: string,
  ) {}

  bind(...args: unknown[]): DbStatement {
    this.args = args;
    return this;
  }

  async first<T = unknown>(): Promise<T | null> {
    const sql = this.sql.toLowerCase();
    this.database.reads += 1;

    if (sql.includes('meta')) {
      const key = String(this.args[0]);
      const value = this.database.meta.get(key);
      if (value == null) return null;
      this.database.scans += 1;
      return { value } as T;
    }

    if (sql.includes('from items') && sql.includes('where')) {
      const key = String(this.args[0]);
      const row =
        this.database.rows.get(key) ??
        [...this.database.rows.values()].find(
          (candidate) => String(candidate.id) === key,
        ) ??
        null;
      if (row) this.database.scans += 1;
      return row as T | null;
    }

    throw new Error(`Unexpected SQL: ${this.sql}`);
  }

  async all<T = unknown>(): Promise<{ results: T[] }> {
    const sql = this.sql.toLowerCase();
    this.database.reads += 1;

    if (sql.includes('meta')) {
      const results = [...this.database.meta.entries()].map(([key, value]) => ({
        key,
        value,
      }));
      this.database.scans += results.length;
      return { results: results as unknown as T[] };
    }

    let rows = [...this.database.rows.values()];
    if (sql.includes("status = 'new'")) {
      rows = rows.filter((row) => row.status === 'new');
    }
    const results = rows.sort(
      (left, right) =>
        String(left.feed_id ?? '').localeCompare(String(right.feed_id ?? '')) ||
        String(right.published_at ?? '').localeCompare(
          String(left.published_at ?? ''),
        ),
    );
    this.database.scans += results.length;
    return { results: results as unknown as T[] };
  }

  async run(): Promise<DbRunResult> {
    const sql = this.sql.toLowerCase();

    if (sql.includes('meta')) {
      const [key, value] = this.args;
      this.database.writes += 1;
      this.database.meta.set(String(key), String(value));
      return { meta: { changes: 1 } };
    }

    if (
      sql.includes('update') &&
      (sql.includes('telegram_published') || sql.includes('bsky_published'))
    ) {
      const postId = String(this.args[0]);
      const url = String(this.args[1] ?? this.args[0]);
      const row = this.database.rows.get(url);
      if (!row) return { meta: { changes: 0 } };
      if (sql.includes('telegram_published')) {
        row.telegram_published = 1;
        row.telegram_post_id = postId;
      } else {
        row.bsky_published = 1;
        row.bsky_post_uri = postId;
      }
      this.database.writes += 1;
      return { meta: { changes: 1 } };
    }

    if (sql.includes('delete')) {
      if (sql === 'delete from items') {
        const changes = this.database.rows.size;
        this.database.rows.clear();
        this.database.writes += 1;
        return { meta: { changes } };
      }
      if (sql.includes('created_at < ?')) {
        const cutoff = String(this.args[0]);
        let changes = 0;
        for (const [url, row] of [...this.database.rows.entries()]) {
          const createdAt = row.created_at ?? row.first_seen_at ?? null;
          if (createdAt !== null && createdAt < cutoff) {
            this.database.rows.delete(url);
            changes += 1;
          }
        }
        this.database.writes += 1;
        return { meta: { changes } };
      }
      if (sql.includes("status = 'published'")) {
        let changes = 0;
        for (const [url, row] of [...this.database.rows.entries()]) {
          if (row.status === 'published') {
            this.database.rows.delete(url);
            changes += 1;
          }
        }
        this.database.writes += 1;
        return { meta: { changes } };
      }
      if (sql.includes('where url = ?')) {
        const url = String(this.args[0]);
        const existed = this.database.rows.delete(url);
        this.database.writes += 1;
        return { meta: { changes: existed ? 1 : 0 } };
      }
      throw new Error(`Unexpected SQL: ${this.sql}`);
    }

    if (
      sql.includes('update') &&
      sql.includes('score = ?') &&
      sql.includes("status = 'scheduled'") &&
      sql.includes("status = 'new'")
    ) {
      const [score, scheduledAt, url] = this.args;
      const row = this.database.rows.get(String(url));
      if (!row || row.status !== 'new') {
        return { meta: { changes: 0 } };
      }
      row.score = typeof score === 'number' ? score : Number(score);
      row.scheduled_at = scheduledAt == null ? null : String(scheduledAt);
      row.status = 'scheduled';
      this.database.writes += 1;
      return { meta: { changes: 1 } };
    }

    if (sql.includes('update') && sql.includes("status = 'published'")) {
      const url = String(this.args[0]);
      const row = this.database.rows.get(url);
      if (!row || row.status !== 'scheduled') {
        return { meta: { changes: 0 } };
      }
      row.status = 'published';
      this.database.writes += 1;
      return { meta: { changes: 1 } };
    }

    if (!sql.includes(INSERT_SQL)) {
      throw new Error(`Unexpected SQL: ${this.sql}`);
    }

    const [
      feedId,
      feedName,
      title,
      url,
      publishedAt,
      score,
      status,
      scheduledAt,
      description,
      embedding,
      createdAt,
    ] = this.args;
    const rowUrl = String(url);
    const rowTitle = String(title);

    if (this.database.rows.has(rowUrl)) {
      return { meta: { changes: 0 } };
    }

    for (const row of this.database.rows.values()) {
      if (
        String(row.title ?? '')
          .trim()
          .toLowerCase() === rowTitle.trim().toLowerCase()
      ) {
        return { meta: { changes: 0 } };
      }
    }

    this.database.writes += 1;
    const now = new Date().toISOString();
    this.database.rows.set(rowUrl, {
      id: this.database.rows.size + 1,
      feed_id: String(feedId),
      feed_name: String(feedName),
      title: rowTitle,
      url: rowUrl,
      published_at: publishedAt == null ? null : String(publishedAt),
      first_seen_at: now,
      created_at: createdAt == null ? now : String(createdAt),
      score: typeof score === 'number' ? score : null,
      status: String(status ?? 'new'),
      scheduled_at: scheduledAt == null ? null : String(scheduledAt),
      description: description == null ? null : String(description),
      embedding: embedding == null ? null : String(embedding),
      telegram_published: 0,
      bsky_published: 0,
      telegram_post_id: null,
      bsky_post_uri: null,
    });

    return { meta: { changes: 1 } };
  }
}

/**
 * Minimal in-memory D1 stand-in that implements the statements the store uses.
 */
export function createFakeDb(rows: FakeRow[] = []): FakeDatabase {
  const db: FakeDatabase = {
    rows: new Map(
      rows.map((row) => [
        row.url,
        {
          ...row,
          embedding: row.embedding ?? null,
          telegram_published: row.telegram_published ?? 0,
          bsky_published: row.bsky_published ?? 0,
          telegram_post_id: row.telegram_post_id ?? null,
          bsky_post_uri: row.bsky_post_uri ?? null,
        },
      ]),
    ),
    meta: new Map(),
    writes: 0,
    reads: 0,
    scans: 0,
    prepare: (sql) => new FakeStatement(db, sql),
    batch: (statements) =>
      Promise.all(statements.map((statement) => statement.run())),
  };

  return db;
}
