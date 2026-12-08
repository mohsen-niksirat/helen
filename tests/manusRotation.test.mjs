// Tests for the Manus key-pool rotation (tgcloud/lib/rotation.js).
// Manus free tier: ~10 image renders per day per ACCOUNT. Several keys are
// added (admin-only) and every NEW Manus chat uses the next key round-robin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  manusKeyPool,
  rotationActive,
  rotateIndex,
  poolAt,
  isManusQuotaText,
  isManusQuotaError,
  manusTaskHitQuota,
  manusFailoverChain,
} from '../tgcloud/lib/rotation.js';

test('manus pool: keeps only enabled manus providers with a key, oldest first', () => {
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

test('rotation: starts at 0 and wraps', () => {
  assert.equal(rotateIndex(3, -1), 0); // first render ever -> key 0
  assert.equal(rotateIndex(3, 0), 1);
  assert.equal(rotateIndex(3, 1), 2);
  assert.equal(rotateIndex(3, 2), 0);
  assert.equal(rotateIndex(1, 0), 0); // single key always 0
  assert.equal(rotateIndex(0, 0), -1); // empty pool
});

test('rotation: survives keys added/removed (modulo over pool size)', () => {
  assert.equal(rotateIndex(4, 6), 3); // (6+1)%4
  assert.equal(rotateIndex(2, 7), 0); // (7+1)%2
});

test('poolAt wraps negative and oversized indices', () => {
  const pool = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.equal(poolAt(pool, -1).id, 'c');
  assert.equal(poolAt(pool, 0).id, 'a');
  assert.equal(poolAt(pool, 3).id, 'a');
  assert.equal(poolAt(pool, 4).id, 'b');
  assert.equal(poolAt([], 0), null);
  assert.equal(poolAt(null, 0), null);
});

test('rotation needs at least 2 usable keys', () => {
  assert.equal(rotationActive([]), false);
  assert.equal(rotationActive([{ id: 'm', kind: 'manus', apiKey: 'k' }]), false);
  assert.equal(
    rotationActive([
      { id: 'm1', kind: 'manus', apiKey: 'k1' },
      { id: 'm2', kind: 'manus', apiKey: 'k2' },
    ]),
    true,
  );
});

test('30 renders over 3 accounts spread exactly 10 per account (daily quota)', () => {
  let prev = -1;
  const used = [0, 0, 0];
  for (let i = 0; i < 30; i++) {
    const idx = rotateIndex(3, prev);
    used[idx] += 1;
    prev = idx;
  }
  assert.deepEqual(used, [10, 10, 10]);
});

test('a batch of jobs gets consecutive distinct keys and the cursor lands on the last used one', () => {
  // Mirrors the listPending cron logic: start = (prev+1)%n, jobs use
  // start..start+n-1, cursor saved as the LAST used index.
  const pool = [{ id: 'k1' }, { id: 'k2' }, { id: 'k3' }];
  let prev = -1;
  const run = (batchSize) => {
    const start = rotateIndex(pool.length, prev);
    const picked = [];
    for (let i = 0; i < batchSize; i++) picked.push(poolAt(pool, start + i).id);
    prev = (start + batchSize - 1) % pool.length;
    return picked;
  };
  assert.deepEqual(run(2), ['k1', 'k2']);
  assert.deepEqual(run(2), ['k3', 'k1']);
  assert.deepEqual(run(1), ['k2']);
  assert.deepEqual(run(5), ['k3', 'k1', 'k2', 'k3', 'k1']); // wraps inside a batch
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
