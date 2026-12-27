import { getFeeds } from './feeds.js';
import {
  listItems,
  getLastSync,
  getLastSyncItemCount,
  getLastSyncStatus,
  deleteOldItems,
  getNextToPublish,
  sortByScheduled,
} from './store.js';
import { ingestNews } from './ingest.js';
import { renderPage } from './render.js';
import { publishScheduled } from './publish.js';
import type { Env } from './types.js';

async function handleRequest(env: Env): Promise<Response> {
  try {
    const feeds = getFeeds(env);
    const items = await listItems(env.DB);
    const lastSync = await getLastSync(env.DB);
    const lastSyncItemCount = await getLastSyncItemCount(env.DB);
    const lastSyncStatus = await getLastSyncStatus(env.DB);
    const allItems = sortByScheduled(items);
    const nextToPostUrl = getNextToPublish(items)?.url ?? null;
    return new Response(
      renderPage(
        feeds,
        items.length,
        lastSync,
        lastSyncItemCount,
        lastSyncStatus,
        allItems,
        nextToPostUrl,
      ),
      {
        headers: { 'content-type': 'text/html;charset=UTF-8' },
      },
    );
  } catch (error) {
    console.error('Request handling failed', error);
    return new Response('Internal Server Error', { status: 500 });
  }
}

async function runScheduledIngestion(env: Env) {
  return ingestNews(env);
}

/** Temporary endpoint that triggers the same ingestion run as the default cron. */
const TEMP_INGEST_PATH = '/tmp/ingest';

function handleScheduled(
  controller: ScheduledController,
  env: Env,
  ctx: ExecutionContext,
) {
  switch (controller.cron) {
    case '* * * * *':
      if (env.ENVIRONMENT !== 'production') {
        console.log('Skipping social publishing outside production');
        break;
      }
      ctx.waitUntil(publishScheduled(env));
      break;
    case '0 0 * * *':
      ctx.waitUntil(deleteOldItems(env.DB));
      break;
    default:
      ctx.waitUntil(
        runScheduledIngestion(env).catch((error: unknown) => {
          console.error('Scheduled ingestion failed', error);
          throw error;
        }),
      );
      break;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === TEMP_INGEST_PATH) {
      const result = await runScheduledIngestion(env);
      return new Response(JSON.stringify(result), {
        headers: { 'content-type': 'application/json' },
      });
    }
    return handleRequest(env);
  },
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    handleScheduled(controller, env, ctx);
  },
} satisfies ExportedHandler<Env>;
