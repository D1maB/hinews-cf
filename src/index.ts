import { getFeeds } from './feeds.js';
import {
  listItems,
  getLastSync,
  deletePublished,
  sortByScheduled,
  getItemById,
} from './store.js';
import { ingestNews } from './ingest.js';
import { renderPage } from './render.js';
import { publishScheduled, publishItem } from './publish.js';
import type { Env } from './types.js';

async function handleRequest(env: Env): Promise<Response> {
  try {
    const feeds = getFeeds(env);
    const items = await listItems(env.DB);
    const lastSync = await getLastSync(env.DB);
    const allItems = sortByScheduled(items);
    return new Response(renderPage(feeds, items.length, lastSync, allItems), {
      headers: { 'content-type': 'text/html;charset=UTF-8' },
    });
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

/** Temporary endpoint that publishes a stored item by id to the socials. */
const TEMP_PUBLISH_PATH = '/tmp/publish';

function handleScheduled(
  controller: ScheduledController,
  env: Env,
  ctx: ExecutionContext,
) {
  switch (controller.cron) {
    case '* * * * *':
      ctx.waitUntil(publishScheduled(env));
      break;
    case '0 0 */7 * *':
      ctx.waitUntil(deletePublished(env.DB));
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
    if (url.pathname === TEMP_PUBLISH_PATH) {
      const itemId = Number(url.searchParams.get('id') ?? '');
      const item = await getItemById(env.DB, itemId);
      if (!item) {
        return new Response(
          JSON.stringify({ error: `Item ${itemId} not found` }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        );
      }
      const result = await publishItem(env, item);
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
