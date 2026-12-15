import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildJob, isJobActive, userMayStart, pickClaimable, parseMarkArgs, validFinishStatus,
  parseSetWorkerArgs, buildWorkerPayload, triggerRenderWorker,
  sanitizeErrorText, formatWorkerTriggerError,
  MAX_PENDING_PER_CLAIM, ACTIVE_JOB_TTL_SEC,
} from '../tgcloud/lib/jobs.js';
import { isAdminId, ADMIN_ID } from '../tgcloud/lib/constants.js';

test('admin: only the exact admin id passes', () => {
  assert.equal(isAdminId(ADMIN_ID), true);
  assert.equal(isAdminId(ADMIN_ID + 1), false);
  assert.equal(isAdminId(0), false);
  assert.equal(isAdminId(12345), false);
});

test('jobs: buildJob caps sofa photos at 3 and starts pending', () => {
  const job = buildJob({
    userTgId: 1, chatId: 1, modelKey: 'zhino', modelName: 'ژینو',
    sofaFileIds: ['a', 'b', 'c', 'd'], roomFileId: 'r', statusMessageId: 9,
  });
  assert.equal(job.status, 'pending');
  assert.deepEqual(job.sofaFileIds, ['a', 'b', 'c']);
  assert.equal(job.attempts, 0);
});

test('jobs: one active job per user (expires stale >120s and ignores dispatched)', () => {
  const now = 1_700_000_000;
  assert.equal(userMayStart([], now), true);
  assert.equal(userMayStart([{ status: 'done', createdAt: now }], now), true);
  assert.equal(userMayStart([{ status: 'dispatched', createdAt: now }], now), true);
  assert.equal(userMayStart([{ status: 'pending', createdAt: now - 30 }], now), false);
  assert.equal(userMayStart([{ status: 'processing', updatedAt: now - 60 }], now), false);
  assert.equal(userMayStart([{ status: 'failed', createdAt: now }], now), true);
  // Stale pending/processing older than ACTIVE_JOB_TTL_SEC (120s) no longer blocks
  assert.equal(
    isJobActive({ status: 'pending', createdAt: now - ACTIVE_JOB_TTL_SEC - 1 }, now),
    false,
  );
  assert.equal(
    userMayStart([{ status: 'pending', createdAt: now - ACTIVE_JOB_TTL_SEC - 1 }], now),
    true,
  );
  assert.equal(
    userMayStart([{ status: 'processing', updatedAt: now - ACTIVE_JOB_TTL_SEC - 1 }], now),
    true,
  );
});

test('jobs: claim takes pending jobs, one per user, max 5', () => {
  const jobs = [
    { id: 1, userTgId: 1, status: 'pending', attempts: 0 },
    { id: 2, userTgId: 1, status: 'pending', attempts: 0 }, // same user: skipped
    { id: 3, userTgId: 2, status: 'pending', attempts: 0 },
    { id: 4, userTgId: 3, status: 'done', attempts: 1 },
  ];
  const { claim, requeue } = pickClaimable(jobs);
  assert.deepEqual(claim.map((j) => j.id), [1, 3]);
  assert.equal(claim[0].status, 'processing');
  assert.equal(claim[0].attempts, 1);
  assert.deepEqual(requeue, []);
  assert.ok(claim.length <= MAX_PENDING_PER_CLAIM);
});

test('jobs: stale processing jobs are re-queued, then failed after max attempts', () => {
  const old = Date.now() - 20 * 60 * 1000;
  const stale = { id: 7, userTgId: 9, status: 'processing', attempts: 1, updatedAt: Math.floor(old / 1000) };
  const { requeue } = pickClaimable([stale], Date.now());
  assert.equal(requeue[0].status, 'pending');
  const exhausted = { ...stale, attempts: 3 };
  const r2 = pickClaimable([exhausted], Date.now());
  assert.equal(r2.requeue[0].status, 'failed');
  const fresh = { ...stale, updatedAt: Math.floor(Date.now() / 1000) };
  assert.deepEqual(pickClaimable([fresh], Date.now()).requeue, []);
});

test('jobs: parseMarkArgs is flexible', () => {
  assert.deepEqual(parseMarkArgs({ jobId: 12, status: 'done' }), { jobId: 12, status: 'done', error: null });
  assert.deepEqual(parseMarkArgs('{"jobId": 5, "status": "failed", "error": "x"}'), { jobId: 5, status: 'failed', error: 'x' });
  assert.deepEqual(parseMarkArgs([7, 'done']), { jobId: 7, status: 'done' });
  assert.equal(parseMarkArgs(null), null);
  assert.equal(parseMarkArgs('not json'), null);
  assert.equal(validFinishStatus('done'), true);
  assert.equal(validFinishStatus('failed'), true);
  assert.equal(validFinishStatus('pending'), false);
});

test('worker trigger: parseSetWorkerArgs parses url and secret', () => {
  assert.deepEqual(
    parseSetWorkerArgs('/setworker https://w.example.workers.dev/render my-secret'),
    { url: 'https://w.example.workers.dev/render', secret: 'my-secret' },
  );
  assert.equal(parseSetWorkerArgs('/setworker https://w.example.workers.dev/render'), null);
  assert.equal(parseSetWorkerArgs('/setworker'), null);
  assert.equal(parseSetWorkerArgs('/other x y'), null);
});

test('worker trigger: buildWorkerPayload caps sofaFileIds at 3', () => {
  const payload = buildWorkerPayload({
    jobId: 42,
    chatId: 100,
    model: { key: 'zhino', nameFa: 'ژینو', telegramMessageId: 1600 },
    roomFileId: 'room1',
    sofaFileIds: ['s1', 's2', 's3', 's4'],
    provider: { kind: 'gemini', baseUrl: 'https://example.com', model: 'm', apiKey: 'k' },
    caption: 'cap',
    replyMarkup: { inline_keyboard: [] },
    statusMessageId: 555,
    isAdmin: true,
    manusTaskId: 'task_abc123',
    fallbackProviders: [1, 2, 3, 4, 5].map((i) => ({
      id: `p${i}`,
      kind: 'manus',
      baseUrl: 'https://api.manus.ai/v1',
      model: 'manus-1.6-lite',
      apiKey: `k${i}`,
      name: `Manus ${i}`,
    })),
  });
  assert.equal(payload.jobId, 42);
  assert.equal(payload.statusMessageId, 555);
  assert.equal(payload.isAdmin, true);
  assert.equal(payload.manusTaskId, 'task_abc123');
  assert.equal(payload.productUrl, 'https://mohsen-niksirat.github.io/helen-web/products/tg-1600/');
  assert.deepEqual(payload.sofaFileIds, ['s1', 's2', 's3']);
  assert.equal(payload.fallbackProviders.length, 4);
  assert.deepEqual(payload.fallbackProviders[0], {
    id: 'p1',
    name: 'Manus 1',
    kind: 'manus',
    baseUrl: 'https://api.manus.ai/v1',
    model: 'manus-1.6-lite',
    apiKey: 'k1',
  });
});

test('worker trigger: triggerRenderWorker sends Bearer secret and sanitizes errors', async () => {
  const calls = [];
  const okFetch = async (url, opts) => {
    calls.push({ url, opts });
    return { status: 202 };
  };
  const payload = { jobId: 7, chatId: 9, provider: { apiKey: 'AIzaSySecretKey9999' } };
  const res = await triggerRenderWorker(
    { url: 'https://w.example.workers.dev/render', secret: 'sec-123' },
    payload,
    okFetch,
  );
  assert.deepEqual(res, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://w.example.workers.dev/render');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer sec-123');
  assert.equal(JSON.parse(calls[0].opts.body).jobId, 7);

  const httpErr = await triggerRenderWorker(
    { url: 'https://w.example.workers.dev/render', secret: 'sec-123' },
    payload,
    async () => ({ status: 401, text: async () => 'bad Bearer sec-123 and AIzaSySecretKey9999' }),
  );
  assert.equal(httpErr.ok, false);
  assert.equal(httpErr.status, 401);
  assert.doesNotMatch(httpErr.error, /sec-123/);
  assert.doesNotMatch(httpErr.error, /AIzaSySecretKey9999/);
  assert.match(httpErr.error, /HTTP 401/);

  const failRes = await triggerRenderWorker(
    { url: 'https://w.example.workers.dev/render', secret: 'sec-123' },
    payload,
    async () => { throw new Error('network down sk-proj-secret1234567890'); },
  );
  assert.equal(failRes.ok, false);
  assert.doesNotMatch(failRes.error, /sk-proj-secret1234567890/);
});

test('worker trigger: sanitizeErrorText and formatWorkerTriggerError hide secrets and gate admin details', () => {
  const clean = sanitizeErrorText('err Bearer tok123 bot12345:AAbbCC_dd', ['my-secret']);
  assert.doesNotMatch(clean, /tok123|AAbbCC_dd|my-secret/);
  assert.equal(formatWorkerTriggerError('خطا', 'HTTP 500', false), 'خطا');
  assert.equal(
    formatWorkerTriggerError('خطا', 'HTTP 500', true),
    'خطا\n\nجزئیات فنی [worker_trigger]: HTTP 500',
  );
});

test('queue & contact: q_pos and admin limits/broadcast callback_data <= 64 bytes', () => {
  for (const cb of ['admin:limits', 'admin:set_daily_limit', 'admin:set_user_limit', 'admin:set_conc_limit', 'admin:broadcast', 'q_pos:999999']) {
    assert.ok(Buffer.byteLength(cb, 'utf8') <= 64, `too long: ${cb}`);
  }
});
