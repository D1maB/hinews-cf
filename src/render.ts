import { decodeHtmlEntities } from './feeds.js';
import type { FeedConfig, StoredItem, SyncStatus } from './types.js';

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

export function safeUrl(value: unknown): string {
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url.href
      : '#';
  } catch {
    return '#';
  }
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleDateString('en-US', {
        timeZone: 'UTC',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
}

export function formatSyncDate(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const monthName = date.toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'long',
  });
  const pad = (num: number) => String(num).padStart(2, '0');
  return `${date.getUTCDate()} ${monthName} ${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}

export function renderItem(item: StoredItem, isNextToPost = false): string {
  const title = decodeHtmlEntities(item.title);
  const description = item.description
    ? decodeHtmlEntities(item.description)
    : null;
  const published = formatDate(item.published_at);
  const scoreValue = item.score != null ? Number(item.score) : null;
  const scoreClass =
    scoreValue == null
      ? ''
      : scoreValue >= 80
        ? ' high'
        : scoreValue >= 60
          ? ' mid'
          : '';
  const score =
    scoreValue != null
      ? `<span class="score${scoreClass}">${escapeHtml(String(scoreValue))}</span>`
      : '';
  const time = published ? `<time>${escapeHtml(published)}</time>` : '';
  const createdAt = formatSyncDate(item.created_at);
  const created = createdAt
    ? `<time class="created">Added: ${escapeHtml(createdAt)}</time>`
    : '';
  const scheduledAt = formatSyncDate(item.scheduled_at);
  const scheduled = scheduledAt
    ? `<time class="scheduled">Scheduled: ${escapeHtml(scheduledAt)}</time>`
    : '';
  const nextBadge = isNextToPost
    ? '<span class="next-post">Next to post</span>'
    : '';

  const source = item.feed_name
    ? `<div class="source">Source: ${escapeHtml(item.feed_name)}</div>`
    : '';
  const status = item.status
    ? `<div class="status">Status: ${escapeHtml(item.status)}</div>`
    : '';
  const excerpt = description
    ? `<div class="excerpt">${escapeHtml(description)}</div>`
    : '';

  return `<li${isNextToPost ? ' class="next"' : ''}>
  <a href="${escapeHtml(safeUrl(item.url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(title)}</a>
  ${excerpt}
  <div class="meta">${nextBadge}${score}${time}${created}${scheduled}</div>
  ${source}
  ${status}
</li>`;
}

/** Suffix describing how many items the last sync added, if known. */
function lastSyncItemCountSuffix(lastSyncItemCount: number | null): string {
  if (lastSyncItemCount == null) return '';
  return ` (${lastSyncItemCount} post${lastSyncItemCount === 1 ? '' : 's'} added)`;
}

/** Suffix describing the outcome of the last sync. */
function lastSyncStatusSuffix(
  lastSyncStatus: SyncStatus | null,
  lastSyncItemCount: number | null,
): string {
  if (lastSyncStatus === 'failed') return ' - failed';
  const countSuffix = lastSyncItemCountSuffix(lastSyncItemCount);
  return `${countSuffix} - success`;
}

const STATUS_LABELS: Record<string, string> = {
  new: 'New',
  scheduled: 'Scheduled',
  published: 'Published',
};

interface StatusSection {
  label: string;
  items: StoredItem[];
}

/** Group items into status sections: New, Scheduled, Published. */
function groupItemsByStatus(items: StoredItem[]): StatusSection[] {
  const buckets = new Map<string, StoredItem[]>();
  for (const item of items) {
    const status = item.status || 'new';
    const bucket = buckets.get(status);
    if (bucket) {
      bucket.push(item);
    } else {
      buckets.set(status, [item]);
    }
  }

  const sections: StatusSection[] = [];
  for (const [status, label] of Object.entries(STATUS_LABELS)) {
    const bucket = buckets.get(status);
    if (bucket) {
      sections.push({ label, items: bucket });
    }
  }
  for (const [status, bucket] of buckets) {
    if (!(status in STATUS_LABELS)) {
      sections.push({ label: status, items: bucket });
    }
  }
  return sections;
}

/** Render the item list, grouped into status sections with headings. */
function renderItemList(
  items: StoredItem[],
  nextToPostUrl: string | null,
): string {
  if (items.length === 0) {
    return '<p class="empty">No stored items yet.</p>';
  }
  return groupItemsByStatus(items)
    .map((section) => {
      const list = `<ul class="items">${section.items
        .map((item) => renderItem(item, item.url === nextToPostUrl))
        .join('')}</ul>`;
      const title = `${section.label} (${section.items.length})`;
      return `<section class="status-section"><h2 class="section-title">${escapeHtml(title)}</h2>${list}</section>`;
    })
    .join('');
}

export function renderPage(
  feeds: FeedConfig[],
  total: number,
  lastSync: string | null = null,
  lastSyncItemCount: number | null = null,
  lastSyncStatus: SyncStatus | null = null,
  items: StoredItem[] = [],
  nextToPostUrl: string | null = null,
): string {
  const sourceLabel = 'RSS feeds';
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.feed_id, (counts.get(item.feed_id) ?? 0) + 1);
  }

  const sourceStats = feeds
    .map((feed) => {
      const count = counts.get(feed.id) ?? 0;
      return `<li class="source-stat"><span class="source-name">${escapeHtml(feed.name)}</span><span class="source-count">${count} item${count === 1 ? '' : 's'}</span></li>`;
    })
    .join('');

  const syncSuffix = lastSync
    ? lastSyncStatusSuffix(lastSyncStatus, lastSyncItemCount)
    : '';
  const list = renderItemList(items, nextToPostUrl);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>News</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --card: #ffffff;
      --text: #1f2937;
      --muted: #6b7280;
      --border: #d1d5db;
      --accent: #2563eb;
      --score-bg: #e0e7ff;
      --score-text: #1e3a8a;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f172a;
        --card: #1e293b;
        --text: #e2e8f0;
        --muted: #94a3b8;
        --border: #475569;
        --accent: #60a5fa;
        --score-bg: #1e3a8a;
        --score-text: #bfdbfe;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background: var(--bg);
      color: var(--text);
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    .container { max-width: 72rem; margin: 0 auto; padding: 2.5rem 1.25rem 4rem; }
    header { margin-bottom: 15px; }
    h1 { margin: 0 0 0.25rem; font-size: 2rem; font-weight: 700; letter-spacing: -0.02em; }
    .subtitle { margin: 0; color: var(--muted); font-size: 0.95rem; }
    .sync { margin: 0.5rem 0 0; color: var(--muted); font-size: 0.8rem; }
    .source-stats { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 1rem 0 0; padding: 0; list-style: none; }
    .source-stat { display: inline-flex; align-items: center; gap: 0.5rem; padding: 0.35rem 0.65rem; border: 1px solid var(--border); border-radius: 999px; font-size: 0.8rem; }
    .source-name { font-weight: 500; }
    .source-count { color: var(--muted); }
    .list { display: flex; flex-direction: column; gap: 0.75rem; }
    ul { list-style: none; padding: 0; margin: 0; }
    .items li {
      padding: 0.6rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: 0.5rem;
      margin-bottom: 0.75rem;
    }
    .items li.next { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
    .items li a { color: var(--text); text-decoration: none; font-weight: 500; }
    .items li a:hover { color: var(--accent); }
    .meta { display: flex; align-items: center; gap: 0.5rem; margin-top: 0.25rem; flex-wrap: wrap; }
    .source { margin-top: 0.25rem; color: var(--muted); font-size: 0.75rem; }
    .status { margin-top: 0.25rem; color: var(--muted); font-size: 0.75rem; }
    .section-title {
      margin: 0 0 15px 0;
      font-size: 0.9rem;
      font-weight: 600;
      color: #1d4ed8;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .excerpt { margin: 0.2rem 0; color: var(--muted); font-size: 0.85rem; }
    .score {
      display: inline-block;
      padding: 0.15rem 0.55rem;
      border-radius: 999px;
      background: var(--score-bg);
      color: var(--score-text);
      font-size: 0.75rem;
      font-weight: 600;
    }
    .next-post {
      display: inline-block;
      padding: 0.15rem 0.55rem;
      border-radius: 999px;
      background: #dbeafe;
      color: #1d4ed8;
      font-size: 0.75rem;
      font-weight: 600;
    }
    @media (prefers-color-scheme: dark) {
      .next-post { background: #1e3a8a; color: #bfdbfe; }
    }
    .score.high { background: #dcfce7; color: #166534; }
    .score.mid { background: #fef9c3; color: #854d0e; }
    @media (prefers-color-scheme: dark) {
      .score.high { background: #14532d; color: #bbf7d0; }
      .score.mid { background: #713f12; color: #fef08a; }
    }
    time { color: var(--muted); font-size: 0.8rem; }
    .empty { color: var(--muted); font-style: italic; margin: 0; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>News</h1>
      <p class="subtitle">${total} stored headline${total === 1 ? '' : 's'} from ${feeds.length} sources via ${sourceLabel}.</p>
      <p class="sync">Last sync: ${escapeHtml(formatSyncDate(lastSync) || 'never')}${syncSuffix}</p>
      <ul class="source-stats">${sourceStats}</ul>
    </header>
    <main class="list">
      ${list}
    </main>
  </div>
</body>
</html>`;
}
