import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { promisify } from 'node:util';

import { publishItem } from '../src/publish.js';
import type {
  Database,
  DbRunResult,
  DbStatement,
  Env,
  StoredItem,
} from '../src/types.js';

const execFileAsync = promisify(execFile);

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const ITEM_COLUMNS = `feed_id, feed_name, title, url, published_at, score, status, scheduled_at, description, embedding, telegram_published, bsky_published, telegram_post_id, bsky_post_uri`;

interface D1QueryResult {
  results?: StoredItem[];
}

/** Normalize the response of `wrangler d1 execute --json` into a stored item. */
export function parseItemQueryResult(payload: unknown): StoredItem | null {
  const queries: unknown[] = Array.isArray(payload)
    ? (payload as unknown[])
    : [payload];
  const query = queries[0] as D1QueryResult | undefined;
  return query?.results?.[0] ?? null;
}

/** Fetch a single stored item by id from the local D1 database. */
async function fetchItemById(id: number): Promise<StoredItem | null> {
  const { stdout } = await execFileAsync(
    'npx',
    [
      'wrangler',
      'd1',
      'execute',
      'DB',
      '--local',
      '--config',
      'wrangler.dev.toml',
      '--json',
      '--command',
      `SELECT ${ITEM_COLUMNS} FROM items WHERE id = ${id}`,
    ],
    { cwd: PROJECT_ROOT },
  );

  const payload: unknown = JSON.parse(stdout);
  return parseItemQueryResult(payload);
}

/**
 * Minimal in-memory database used to record publish markers when running
 * outside the worker. Only the marker writes performed by `publishItem` need
 * to succeed; reads are not required for a manual publish.
 */
class MemoryDatabase implements Database {
  prepare(): DbStatement {
    const statement: DbStatement = {
      bind: () => statement,
      first: async <T = unknown>(): Promise<T | null> => null,
      all: async <T = unknown>(): Promise<{ results: T[] }> => ({
        results: [],
      }),
      run: async (): Promise<DbRunResult> => ({ meta: { changes: 1 } }),
    };
    return statement;
  }

  async batch(statements: DbStatement[]): Promise<DbRunResult[]> {
    return statements.map(() => ({ meta: { changes: 1 } }));
  }
}

/** Build the worker environment from local process credentials. */
function buildEnv(): Env {
  return {
    DB: new MemoryDatabase(),
    TELEGRAM_ENABLED: process.env.TELEGRAM_ENABLED,
    TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
    TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID,
    BSKY_ENABLED: process.env.BSKY_ENABLED,
    BSKY_HANDLE: process.env.BSKY_HANDLE,
    BSKY_APP_PASSWORD: process.env.BSKY_APP_PASSWORD,
  };
}

async function main(): Promise<void> {
  const itemId = Number(process.argv[2]);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    console.error('Usage: npx tsx scripts/post-item.ts <item-id>');
    process.exit(2);
  }

  const item = await fetchItemById(itemId);
  if (!item) {
    console.error(`Item ${itemId} not found`);
    process.exit(1);
    return;
  }

  const result = await publishItem(buildEnv(), item);
  console.log(
    `Published item ${itemId} (${item.url}): ${result.published > 0 ? 'yes' : 'no'}`,
  );
}

const isDirectExecution = process.argv[1]
  ? import.meta.url === pathToFileURL(process.argv[1]).href
  : false;

if (isDirectExecution) {
  void main();
}
