import test from 'node:test';
import assert from 'node:assert/strict';
import { entrySource, runJobModule, ENTRY_MODULE } from '../worker/tgcloudRun.mjs';

test('tgcloudRun: entrySource builds a valid synthetic entry', () => {
  const src = entrySource('lib/cron/markJob');
  assert.match(src, /import job from '\.\.\/lib\/cron\/markJob\.js'/);
  assert.match(src, /return job\(input\.args, input\.tick\)/);
  assert.throws(() => entrySource('handlers/message'), /must be a module name under lib/);
  assert.throws(() => entrySource('../escape'), /must be a module name under lib/);
  assert.equal(ENTRY_MODULE, 'endpoints/tgcron_entry');
});

test('tgcloudRun: runJobModule passes dynamic args through to the platform', async () => {
  const calls = [];
  const fakeClient = {
    async getDeployed() {
      return { revision: 7, modules: { 'lib/cron/markJob.js': 'export default async () => ({})' } };
    },
    async run(module, sources, args) {
      calls.push({ module, sources, args });
      return { ok: true, value: { ok: true, jobId: 12, status: 'done' }, logs: [] };
    },
  };
  const result = await runJobModule(fakeClient, 'lib/cron/markJob', { jobId: 12, status: 'done' });
  assert.equal(result.ok, true);
  assert.equal(result.value.jobId, 12);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.module, 'endpoints/tgcron_entry');
  assert.match(call.sources['endpoints/tgcron_entry'], /markJob/);
  assert.ok('lib/cron/markJob.js' in call.sources); // deployed modules preserved
  assert.deepEqual(call.args.args, { jobId: 12, status: 'done' });
  assert.equal(call.args.tick.job, 'markJob');
});
