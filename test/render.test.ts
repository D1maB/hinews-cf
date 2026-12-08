import assert from 'node:assert/strict';
import test from 'node:test';

import { formatDate, formatSyncDate } from '../src/render.ts';

test('formatDate renders dates in UTC', () => {
  assert.equal(formatDate('2026-11-02T23:30:00.000Z'), 'Nov 2, 2026');
});

test('formatSyncDate renders date and time in UTC', () => {
  assert.equal(
    formatSyncDate('2026-11-02T23:30:00.000Z'),
    '2 November 2026 23:30',
  );
});

test('date formatters return an empty string for invalid input', () => {
  assert.equal(formatDate(null), '');
  assert.equal(formatDate('not-a-date'), '');
  assert.equal(formatSyncDate(undefined), '');
  assert.equal(formatSyncDate('not-a-date'), '');
});
