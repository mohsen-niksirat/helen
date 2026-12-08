import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildJob, userMayStart, pickClaimable, parseMarkArgs, validFinishStatus,
  MAX_PENDING_PER_CLAIM,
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

test('jobs: one active job per user', () => {
  assert.equal(userMayStart([]), true);
  assert.equal(userMayStart([{ status: 'done' }]), true);
  assert.equal(userMayStart([{ status: 'pending' }]), false);
  assert.equal(userMayStart([{ status: 'processing' }]), false);
  assert.equal(userMayStart([{ status: 'failed' }]), true);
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
