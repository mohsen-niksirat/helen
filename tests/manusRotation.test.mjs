// Tests for the Manus key-pool policy (tgcloud/lib/rotation.js).
// Manus free tier: ~10 image renders per day per ACCOUNT. Keys are used
// SEQUENTIALLY (drain): the first key without an exhaustion mark serves
// every render until Manus refuses with the daily quota message; then the
// next key takes over, the drained one is marked until 00:00 UTC reset
// (= 03:30 Tehran) and the admin gets a direct message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  manusKeyPool,
  isManusQuotaText,
  isManusQuotaError,
  manusTaskHitQuota,
  manusFailoverChain,
  nextQuotaResetSec,
  formatTehranClock,
  usableKeys,
} from '../tgcloud/lib/rotation.js';

test('manus pool: keeps only enabled manus providers with a key, oldest first (drain order)', () => {
  const providers = [
    { id: 'gemini-1', kind: 'gemini', apiKey: 'AIza1234', createdAt: 1 },
    { id: 'manus-b', kind: 'manus', apiKey: 'key-b', createdAt: 20 },
    { id: 'manus-a', kind: 'manus', apiKey: 'key-a', createdAt: 10 },
    { id: 'manus-disabled', kind: 'manus', apiKey: 'key-x', createdAt: 5, enabled: false },
    { id: 'manus-nokey', kind: 'manus', apiKey: '', createdAt: 2 },
    { id: 'manus-blank', kind: 'manus', apiKey: '   ', createdAt: 3 },
    { id: 'openai-1', kind: 'openai_compat', apiKey: 'sk-1234', createdAt: 4 },
  ];
  const pool = manusKeyPool(providers);
  assert.deepEqual(pool.map((p) => p.id), ['manus-a', 'manus-b']);
});

test('manus pool: handles null/undefined input', () => {
  assert.deepEqual(manusKeyPool(null), []);
  assert.deepEqual(manusKeyPool(undefined), []);
  assert.deepEqual(manusKeyPool([]), []);
});

test('quota detection: the real Manus refusal text is recognized', () => {
  const real =
    "I couldn’t generate the edited image because today’s free image-generation limit has been reached (10/10). The limit resets at 2026-12-09 00:00 UTC; please ask me to retry after the reset or once your quota is restored.";
  assert.equal(isManusQuotaText(real), true);
  assert.equal(isManusQuotaText('The edit is rendering now.'), false);
  assert.equal(isManusQuotaError('Manus quota: daily image generation limit reached for this account'), true);
  assert.equal(isManusQuotaError('Manus HTTP 429: rate limited'), false);
});

test('quota detection: scans v2 task.listMessages payload shape', () => {
  const v2 = {
    has_more: false,
    messages: [
      { type: 'status_update', status_update: { brief: 'Manus finished working' } },
      {
        type: 'assistant_message',
        assistant_message: {
          content: 'I couldn’t generate the edited image because today’s free image-generation limit has been reached (10/10).',
          delivery_kind: 'result',
        },
      },
      { type: 'assistant_message', assistant_message: { content: 'The edit is rendering now.' } },
    ],
  };
  assert.equal(manusTaskHitQuota(v2), true);
  assert.equal(manusTaskHitQuota({ messages: [{ assistant_message: { content: 'done, image attached' } }] }), false);
  assert.equal(manusTaskHitQuota(null), false);
});

test('failover chain: assigned key first, dedup by key, manus-only', () => {
  const primary = { id: 'a', kind: 'manus', apiKey: 'key-a' };
  const pool = [
    { id: 'gem', kind: 'gemini', apiKey: 'AIza123' },
    { id: 'b', kind: 'manus', apiKey: 'key-b' },
    { id: 'dup', kind: 'manus', apiKey: 'key-a' },
    { id: 'nokey', kind: 'manus', apiKey: '  ' },
    { id: 'c', kind: 'manus', apiKey: 'key-c' },
  ];
  const chain = manusFailoverChain(primary, pool);
  assert.deepEqual(chain.map((p) => p.id), ['a', 'b', 'c']);
});

test('quota reset: next 00:00 UTC and Tehran clock formatting', () => {
  // 2026-12-08 10:00 UTC → next reset is 2026-12-09 00:00 UTC.
  const now = Date.UTC(2026, 11, 8, 10, 0, 0) / 1000;
  const reset = nextQuotaResetSec(now);
  assert.equal(reset, Date.UTC(2026, 11, 9, 0, 0, 0) / 1000);
  // 00:00 UTC == 03:30 Tehran (no DST in Iran).
  assert.equal(formatTehranClock(reset), '03:30');
  // Exactly at midnight UTC, the next reset is the following day.
  const atMidnight = Date.UTC(2026, 11, 9, 0, 0, 0) / 1000;
  assert.equal(nextQuotaResetSec(atMidnight), Date.UTC(2026, 11, 10, 0, 0, 0) / 1000);
});

test('drain: usableKeys skips exhausted keys in pool order, expired marks are usable again', () => {
  const pool = [
    { id: 'k1', kind: 'manus', apiKey: 'a' },
    { id: 'k2', kind: 'manus', apiKey: 'b' },
    { id: 'k3', kind: 'manus', apiKey: 'c' },
  ];
  const now = 1000;
  const exhausted = { k1: 2000, k2: 900 }; // k1 drained until 2000, k2 mark expired
  assert.deepEqual(usableKeys(pool, exhausted, now).map((p) => p.id), ['k2', 'k3']);
  assert.deepEqual(usableKeys(pool, {}, now).map((p) => p.id), ['k1', 'k2', 'k3']);
  assert.deepEqual(usableKeys(pool, { k1: 2000, k2: 2000, k3: 2000 }, now), []);
  assert.deepEqual(usableKeys(null, {}, now), []);
});

test('drain simulation: 10 renders on key1, then the key is marked and key2 takes over', () => {
  // Mirrors the dispatch logic: always usable[0] as primary, rest failover.
  const pool = [
    { id: 'k1', kind: 'manus', apiKey: 'a' },
    { id: 'k2', kind: 'manus', apiKey: 'b' },
    { id: 'k3', kind: 'manus', apiKey: 'c' },
  ];
  const exhausted = {};
  const now = 1000;
  const pick = () => usableKeys(pool, exhausted, now)[0]?.id || null;
  const renders = [];
  for (let i = 0; i < 12; i++) {
    const key = pick();
    renders.push(key);
    // After 10 successful renders, Manus refuses and markManusKey marks it.
    const usedCount = renders.filter((k) => k === key).length;
    if (usedCount >= 10) exhausted[key] = nextQuotaResetSec(now);
  }
  assert.deepEqual(renders, [
    'k1', 'k1', 'k1', 'k1', 'k1', 'k1', 'k1', 'k1', 'k1', 'k1',
    'k2', 'k2',
  ]);
});
